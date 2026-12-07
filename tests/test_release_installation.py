"""Real host routing, SQLite upgrade safety and immutable offline package validation."""
from contextlib import closing
import errno
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import subprocess
import sys
from textwrap import dedent
from threading import Thread
import time
from uuid import uuid4
import zipfile

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

from scripts import install_release, release_support, run_release


def package(root, identity="first"):
    """Minimal immutable payload for launcher route/upgrade tests; no fake calculations."""
    (root / "frontend/dist/assets").mkdir(parents=True)
    (root / "frontend/dist/index.html").write_text('<div id="root">' + identity + '</div>', encoding="utf-8")
    (root / "frontend/dist/assets/app.js").write_text('export const release = true;', encoding="utf-8")
    files = {path.relative_to(root).as_posix(): {"size_bytes": path.stat().st_size,
                                               "sha256": release_support.digest(path)}
             for path in root.rglob("*") if path.is_file()}
    value = {"format": release_support.FORMAT, "target": release_support.target(), "git_commit": identity, "files": files}
    value["build_id"] = sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    release_support.atomic_json(root / release_support.MANIFEST, value)
    return value


def host_database(directory, monkeypatch):
    database = directory / "engineering.sqlite"
    monkeypatch.setenv("CABLESIM_DB", str(database))
    monkeypatch.setenv("CABLESIM_DATASETS_DIR", str(directory / "datasets"))
    monkeypatch.setenv("CABLESIM_REPRODUCTION_LIBRARY", str(directory / "library"))
    from backend.main import create_app
    with TestClient(create_app(database)) as client:
        assert client.get("/api/health").status_code == 200
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("CREATE TABLE customer_records (name TEXT PRIMARY KEY, value TEXT)")
        db.execute("INSERT INTO customer_records VALUES ('订单', '保留的工程数据')")
    return database


def test_installed_frontend_release_identity_and_api_fallback(tmp_path, monkeypatch):
    root = tmp_path / "program"
    bundle = package(root)
    monkeypatch.setattr(run_release, "ROOT", root)
    directory = tmp_path / "data"
    directory.mkdir()
    monkeypatch.setenv("CABLESIM_DB", str(directory / "engineering.sqlite"))
    monkeypatch.setenv("CABLESIM_DATASETS_DIR", str(directory / "datasets"))
    monkeypatch.setenv("CABLESIM_REPRODUCTION_LIBRARY", str(directory / "library"))
    with TestClient(run_release.create_release_app()) as client:
        assert client.get("/api/release-info").json() == {"build_id": bundle["build_id"], "git_commit": "first"}
        assert client.get("/api/health").json()["status"] == "ok"
        assert client.get("/api/workspaces").json() == []
        for path in ("/", "/types/a/specification", "/plugins/cablesim.iec60287"):
            assert 'id="root"' in client.get(path).text
        assert client.get("/assets/app.js").status_code == 200
        for path in ("/api/missing", "/api", "/assets/missing.js", "/missing.css", "/gallery"):
            response = client.get(path)
            assert response.status_code == 404 and 'id="root"' not in response.text


def test_pending_release_rejects_engineering_access_until_activation_and_reopens_on_restart(tmp_path, monkeypatch):
    root = tmp_path / "program"
    bundle = package(root)
    monkeypatch.setattr(run_release, "ROOT", root)
    directory = tmp_path / "data"
    directory.mkdir()
    monkeypatch.setenv("CABLESIM_DB", str(directory / "engineering.sqlite"))
    monkeypatch.setenv("CABLESIM_DATASETS_DIR", str(directory / "datasets"))
    monkeypatch.setenv("CABLESIM_REPRODUCTION_LIBRARY", str(directory / "library"))
    pending = {"build_id": bundle["build_id"], "previous": None}
    release_support.atomic_json(directory / "release-pending.json", pending)
    with TestClient(run_release.create_release_app()) as client:
        assert client.get("/api/health").json()["status"] == "ok"
        assert client.get("/api/release-info").json()["build_id"] == bundle["build_id"]
        assert 'id="root"' in client.get("/").text
        for response in (client.get("/api/workspaces"), client.post("/api/workspaces", json={})):
            assert response.status_code == 503
            assert response.json()["detail"]["code"] == "RELEASE_STARTING"
            assert response.headers["Retry-After"] == "1"
        with client.app.state.workspace_store.db() as database:
            assert database.execute("SELECT COUNT(*) FROM workspaces").fetchone()[0] == 0
        run_release.activate(directory, bundle, pending)
        assert not (directory / "release-pending.json").exists()
        saved = client.post("/api/workspaces", json={})
        assert saved.status_code == 201, saved.text
        identifier = saved.json()["id"]
        assert [row["id"] for row in client.get("/api/workspaces").json()] == [identifier]
    # A normal restart of the activated release has no pending rollback window.
    with TestClient(run_release.create_release_app()) as client:
        assert [row["id"] for row in client.get("/api/workspaces").json()] == [identifier]
        assert client.post("/api/workspaces", json={}).status_code == 201


def loopback_address(host):
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family) as probe:
        try:
            probe.bind((host, 0))
        except OSError as error:
            if family == socket.AF_INET6 and error.errno in {
                errno.EAFNOSUPPORT, errno.EADDRNOTAVAIL, errno.EPROTONOSUPPORT, 10047, 10049,
            }:
                pytest.skip("IPv6 loopback is unavailable on this host")
            raise
        return family, probe.getsockname()[1]


@pytest.mark.parametrize("host", ["127.0.0.1", "::1"])
def test_release_server_restarts_immediately_after_requests(tmp_path, monkeypatch, host):
    """Real Uvicorn + release app; the server closes first to leave TIME_WAIT."""
    import uvicorn

    family, port = loopback_address(host)
    root = tmp_path / "program"
    package(root)
    monkeypatch.setattr(run_release, "ROOT", root)
    directory = tmp_path / "data"
    directory.mkdir()
    monkeypatch.setenv("CABLESIM_DB", str(directory / "engineering.sqlite"))
    monkeypatch.setenv("CABLESIM_DATASETS_DIR", str(directory / "datasets"))
    monkeypatch.setenv("CABLESIM_REPRODUCTION_LIBRARY", str(directory / "library"))
    for _ in range(2):
        # This is the production preflight, immediately after the previous stop.
        # A plain bind fails on POSIX while the served connections are TIME_WAIT.
        run_release.check_server_port(host, port)
        server = uvicorn.Server(uvicorn.Config(run_release.create_release_app(),
            host=host, port=port, log_level="error", access_log=False))
        thread = Thread(target=server.run, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 15
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(.01)
            assert server.started and thread.is_alive(), "release HTTP server did not start"
            for _ in range(8):
                with socket.socket(family) as connection:
                    connection.settimeout(5)
                    connection.connect((host, port))
                    connection.sendall(b"GET /api/health HTTP/1.1\r\nHost: localhost\r\n"
                                       b"Connection: close\r\n\r\n")
                    chunks = []
                    # Read the server's FIN before closing the client: otherwise
                    # TIME_WAIT can be on the client and the regression is missed.
                    while chunk := connection.recv(65536):
                        chunks.append(chunk)
                headers, separator, body = b"".join(chunks).partition(b"\r\n\r\n")
                assert separator and headers.startswith(b"HTTP/1.1 200 ")
                assert json.loads(body)["status"] == "ok"
        finally:
            server.should_exit = True
            thread.join(timeout=15)
            assert not thread.is_alive(), "release server did not stop gracefully"


@pytest.mark.parametrize("host", ["127.0.0.1", "::1"])
def test_release_port_probe_rejects_live_listener(host):
    family, port = loopback_address(host)
    with socket.socket(family) as listener:
        # Uvicorn enables reuse too; Windows preflight must still be exclusive.
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((host, port))
        listener.listen()
        with pytest.raises(OSError):
            run_release.check_server_port(host, port)


def test_upgrade_backup_contains_wal_and_failure_restores_real_database(tmp_path, monkeypatch):
    from backend.kernel.database_ops import validate
    database = host_database(tmp_path, monkeypatch)
    state = {"active": {"build_id": "a" * 64, "app_dir": "previous", "git_commit": "previous"}}
    release_support.atomic_json(tmp_path / "release-state.json", state)
    # Keep committed values in WAL while the online backup is made.
    with closing(sqlite3.connect(database)) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO customer_records VALUES ('已提交WAL', '不能丢失')")
        writer.commit()
        assert Path(str(database) + "-wal").stat().st_size > 0
        pending = run_release.prepare_upgrade(tmp_path, {"build_id": "b" * 64})
        validate(pending["backup"], pending["sha256"])
        with closing(sqlite3.connect(pending["backup"])) as saved:
            assert dict(saved.execute("SELECT name,value FROM customer_records")) == {
                "订单": "保留的工程数据", "已提交WAL": "不能丢失"}
    with closing(sqlite3.connect(database)) as changed, changed:
        changed.execute("UPDATE customer_records SET value='未通过启动的变更'")
        changed.execute("CREATE TABLE interrupted_migration (value TEXT)")
    run_release.recover_pending(tmp_path)
    with closing(sqlite3.connect(database)) as restored:
        assert dict(restored.execute("SELECT name,value FROM customer_records")) == {
            "订单": "保留的工程数据", "已提交WAL": "不能丢失"}
        assert restored.execute("SELECT name FROM sqlite_master WHERE name='interrupted_migration'").fetchone() is None
    assert run_release.read_state(tmp_path) == state
    assert not (tmp_path / "release-pending.json").exists()
    assert list(Path(str(database) + ".snapshots").glob("before-restore-*.sqlite"))


def test_future_schema_and_live_owner_block_upgrade_before_any_write(tmp_path, monkeypatch):
    from backend.kernel.database_ops import SCHEMA_VERSION
    from backend.kernel.ownership import OwnerLock
    database = host_database(tmp_path, monkeypatch)
    with closing(sqlite3.connect(database)) as db, db:
        db.execute(f"PRAGMA user_version={SCHEMA_VERSION + 1}")
    before = database.read_bytes()
    with pytest.raises(HTTPException) as error:
        run_release.prepare_upgrade(tmp_path, {"build_id": "a" * 64})
    assert error.value.detail["code"] == "DATABASE_VERSION_TOO_NEW"
    assert database.read_bytes() == before
    assert not (tmp_path / "release-snapshots").exists()
    assert not (tmp_path / "release-pending.json").exists()
    owner = OwnerLock(database)
    owner.acquire()
    try:
        with pytest.raises(RuntimeError, match="另一个"):
            run_release.prepare_upgrade(tmp_path, {"build_id": "a" * 64})
    finally:
        owner.close()
    assert database.read_bytes() == before


def test_existing_product_database_is_never_reseeded(tmp_path, monkeypatch):
    database = host_database(tmp_path, monkeypatch)
    before = database.read_bytes()
    # No seed marker is present. Product upgrades must still preserve this DB.
    run_release.initialize_examples(tmp_path, {"initialization": {"seed_examples": True}})
    assert database.read_bytes() == before
    assert not database.with_suffix(".seed.json").exists()


def test_health_activation_preserves_later_user_writes_after_interruption(tmp_path, monkeypatch):
    database = host_database(tmp_path, monkeypatch)
    bundle = {"build_id": "b" * 64, "git_commit": "next"}
    pending = run_release.prepare_upgrade(tmp_path, bundle)
    run_release.activate(tmp_path, bundle, pending)
    # Model a crash between state activation and pending-file removal.
    release_support.atomic_json(tmp_path / "release-pending.json", pending)
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("INSERT INTO customer_records VALUES ('启动后保存', '必须保留')")
    run_release.recover_pending(tmp_path)
    with closing(sqlite3.connect(database)) as db:
        assert db.execute("SELECT value FROM customer_records WHERE name='启动后保存'").fetchone()[0] == "必须保留"


def test_failed_initialization_preserves_database_and_cannot_claim_a_healthy_restart(tmp_path, monkeypatch):
    database = host_database(tmp_path, monkeypatch)
    release_support.atomic_json(tmp_path / "release-pending.json", {"build_id": "a" * 64, "previous": None})
    before = database.read_bytes()
    run_release.recover_pending(tmp_path)
    assert database.read_bytes() == before
    assert (tmp_path / "release-initialization-failed.json").is_file()
    with pytest.raises(RuntimeError, match="首次启动未完成"):
        run_release.prepare_upgrade(tmp_path, {"build_id": "a" * 64})


def test_explicit_rollback_restores_previous_program_and_keeps_newer_data_snapshot(tmp_path, monkeypatch):
    from backend.kernel.database_ops import snapshot
    directory = tmp_path / "data"
    directory.mkdir()
    database = host_database(directory, monkeypatch)
    source = tmp_path / "previous-program"
    bundle = package(source)
    app = release_support.installation(directory, bundle["build_id"])
    app.parent.mkdir(parents=True)
    source.rename(app)
    python = release_support.python_path(app)
    python.parent.mkdir(parents=True)
    python.touch()
    saved = directory / "release-snapshots/before-upgrade.sqlite"
    receipt = snapshot(database, saved)
    with closing(sqlite3.connect(database)) as db, db:
        db.execute("INSERT INTO customer_records VALUES ('升级后工作', '回退前应备份')")
    release_support.atomic_json(directory / "release-state.json", {
        "active": {"build_id": "f" * 64, "app_dir": "next", "git_commit": "next"},
        "previous": {"build_id": bundle["build_id"], "app_dir": str(app), "git_commit": "first",
                     "backup": str(saved), "sha256": receipt["sha256"]}})
    assert run_release.rollback(directory) == app
    state = run_release.read_state(directory)
    assert state["active"]["build_id"] == bundle["build_id"]
    with closing(sqlite3.connect(database)) as db:
        assert db.execute("SELECT value FROM customer_records WHERE name='升级后工作'").fetchone() is None
    with closing(sqlite3.connect(state["rollback_safety_snapshot"])) as db:
        assert db.execute("SELECT value FROM customer_records WHERE name='升级后工作'").fetchone()[0] == "回退前应备份"


@pytest.mark.parametrize("conflict", ["release", "database"])
def test_rollback_refuses_queued_release_or_database_restore_without_changing_data(tmp_path, monkeypatch, conflict):
    from backend.kernel.database_ops import pending_path, snapshot
    directory = tmp_path / "data"
    directory.mkdir()
    database = host_database(directory, monkeypatch)
    source = tmp_path / "previous-program"
    bundle = package(source)
    app = release_support.installation(directory, bundle["build_id"])
    app.parent.mkdir(parents=True)
    source.rename(app)
    python = release_support.python_path(app)
    python.parent.mkdir(parents=True)
    python.touch()
    saved = directory / "release-snapshots/before-upgrade.sqlite"
    receipt = snapshot(database, saved)
    state_path = directory / "release-state.json"
    release_support.atomic_json(state_path, {
        "active": {"build_id": "f" * 64, "app_dir": "next", "git_commit": "next"},
        "previous": {"build_id": bundle["build_id"], "app_dir": str(app), "git_commit": "first",
                     "backup": str(saved), "sha256": receipt["sha256"]}})
    if conflict == "release":
        pending = directory / "release-pending.json"
        release_support.atomic_json(pending, {"build_id": "c" * 64, "backup": str(saved), "sha256": receipt["sha256"]})
    else:
        from backend.main import create_app
        with TestClient(create_app(database)) as client:
            backup = client.post("/api/database/backups", json={"request_id": str(uuid4())})
            assert backup.status_code == 201, backup.text
            backup = backup.json()
            queued = client.post("/api/database/restores", json={"request_id": str(uuid4()),
                "backup_id": backup["id"], "sha256": backup["sha256"], "confirm_replace": True})
            assert queued.status_code == 202, queued.text
        pending = pending_path(database)
    database_before, state_before, pending_before = database.read_bytes(), state_path.read_bytes(), pending.read_bytes()
    with pytest.raises(RuntimeError, match="恢复"):
        run_release.rollback(directory)
    assert database.read_bytes() == database_before
    assert state_path.read_bytes() == state_before
    assert pending.read_bytes() == pending_before
    assert not list(Path(str(database) + ".snapshots").glob("before-restore-*.sqlite"))


@pytest.mark.skipif(os.name == "nt", reason="POSIX process group lifecycle; Windows uses the owned Job Object")
def test_stop_reclaims_companion_descendants_after_parent_exit(tmp_path):
    ready = tmp_path / "ready"
    child_code = ("import socket,time;from pathlib import Path;"
                  "s=socket.socket();s.bind(('127.0.0.1',0));s.listen();"
                  f"Path({str(ready)!r}).write_text(str(s.getsockname()[1]));time.sleep(60)")
    parent_code = "import subprocess,sys;subprocess.Popen([sys.executable,'-c'," + repr(child_code) + "])"
    process = run_release.spawn([sys.executable, "-c", parent_code], cwd=tmp_path, env=os.environ.copy())
    try:
        process.wait(timeout=10)
        deadline = time.monotonic() + 10
        while not ready.is_file() and time.monotonic() < deadline:
            time.sleep(.05)
        assert ready.is_file()
        port = int(ready.read_text())
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            pass
        run_release.stop_process(process)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with socket.socket() as probe:
                if probe.connect_ex(("127.0.0.1", port)) != 0:
                    break
            time.sleep(.05)
        else:
            pytest.fail("companion descendant kept its listening socket after shutdown")
    finally:
        run_release.stop_process(process)


def test_edited_or_wrong_platform_bundle_never_creates_install_directory(tmp_path):
    root = tmp_path / "bundle"
    package(root)
    (root / "frontend/dist/assets/app.js").write_text("damaged", encoding="utf-8")
    directory = tmp_path / "user-data"
    with pytest.raises(RuntimeError, match="摘要"):
        install_release.install(root, {"data_dir": directory})
    assert not directory.exists()


def test_short_installation_directory_cannot_reuse_a_different_full_release_identity(tmp_path, monkeypatch):
    root = tmp_path / "bundle"
    bundle = package(root)
    directory = tmp_path / "data"
    app = release_support.installation(directory, bundle["build_id"])
    assert app.name == bundle["build_id"][:16]
    different = package(app, identity="different-complete-release")
    assert different["build_id"] != bundle["build_id"]
    with pytest.raises(RuntimeError, match="身份冲突"):
        install_release.install(root, {"data_dir": directory})
    assert release_support.manifest(app)["build_id"] == different["build_id"]
    python = release_support.python_path(app)
    python.parent.mkdir(parents=True)
    python.touch()
    configuration = tmp_path / "config.toml"
    configuration.write_text('[storage]\ndata_dir=' + json.dumps(str(directory)) + '\n', encoding="utf-8")
    monkeypatch.setattr(run_release, "ROOT", root)
    monkeypatch.setattr(sys, "argv", ["run_release.py", "--config", str(configuration)])
    with pytest.raises(RuntimeError, match="完整发行身份"):
        run_release.main()


def test_windows_path_preflight_uses_wheel_members_and_observed_policy(tmp_path):
    wheels = tmp_path / "wheelhouse"
    wheels.mkdir()
    with zipfile.ZipFile(wheels / "path_probe-1-py3-none-any.whl", "w") as archive:
        archive.writestr("package/" + "nested/" * 12 + "header.hpp", b"a real archive member")
        archive.writestr("package/module.py", b"value = 1\n")
    short = release_support.windows_path_policy(Path("C:/cs/programs/1234567890123456"), wheels, long_paths_enabled=False)
    assert short["longest_destination_characters"] + 16 <= 259
    long = Path("C:/Users") / ("long-project-" * 14) / "programs/1234567890123456"
    for enabled in (False, None):
        with pytest.raises(RuntimeError, match="较短路径"):
            release_support.windows_path_policy(long, wheels, long_paths_enabled=enabled)
    observed = release_support.windows_path_policy(long, wheels, long_paths_enabled=True)
    assert observed["long_paths_enabled"] is True
    assert observed["longest_destination_characters"] > 259


@pytest.mark.skipif(sys.platform != "linux", reason="Linux native loader and POSIX plugin interpreter")
def test_release_plugin_interpreter_restores_native_paths_after_environment_filtering(tmp_path, monkeypatch):
    app = tmp_path / "program"
    libraries = app / "runtime/linux-libs"
    libraries.mkdir(parents=True)
    shim = app / "scripts/release_python.sh"
    shim.parent.mkdir()
    shutil.copyfile(Path(release_support.__file__).with_name("release_python.sh"), shim)
    shim.chmod(0o755)
    python = release_support.python_path(app)
    python.parent.mkdir(parents=True)
    python.symlink_to(sys.executable)
    configuration = tmp_path / "release.toml"
    configuration.write_text('[storage]\ndata_dir="data"\n', encoding="utf-8")
    settings = release_support.config(configuration)
    monkeypatch.setenv("LD_LIBRARY_PATH", "/existing/library/path")
    environment = release_support.environment(settings, app)
    assert environment["LD_LIBRARY_PATH"] == str(libraries) + ":/existing/library/path"
    assert environment["CABLESIM_PLUGIN_PYTHON"] == str(shim)
    # The real plugin host intentionally strips LD_LIBRARY_PATH. The selected
    # executable must reestablish the fixed release path before Python starts.
    result = subprocess.run([str(shim), "-I", "-c", "import os;print(os.environ['LD_LIBRARY_PATH'])"],
                            env={"PATH": os.environ["PATH"]}, capture_output=True, text=True, check=True)
    assert result.stdout.strip() == str(libraries)


@pytest.mark.skipif(sys.platform != "linux", reason="Linux glibc compatibility contract")
def test_native_runtime_declared_glibc_requirement_is_checked_before_install(tmp_path):
    root = tmp_path / "bundle"
    package(root)
    (root / "runtime").mkdir()
    release_support.atomic_json(root / "runtime/native-manifest.json", {
        "format": "cablesim.native-runtime/1", "minimum_glibc": "999.0"})
    with pytest.raises(RuntimeError, match="glibc >= 999.0"):
        release_support.native_runtime_policy(root)


def test_shipped_default_keeps_data_outside_a_deep_extracted_archive(tmp_path):
    extracted = tmp_path / 'Downloads/CableSimPro-Windows/CableSimPro'
    extracted.mkdir(parents=True)
    configuration = extracted / 'release.toml'
    configuration.write_text(Path(release_support.__file__).with_name('release.toml').read_text('utf-8'), encoding='utf-8')
    assert release_support.config(configuration)['data_dir'] == (Path.home() / 'CableSimPro-data').resolve()
    configuration.write_text('', encoding='utf-8')
    assert release_support.config(configuration)['data_dir'] == (Path.home() / 'CableSimPro-data').resolve()
    configuration.write_text('[storage]\ndata_dir="../CableSimPro-data"\n', encoding='utf-8')
    assert release_support.config(configuration)['data_dir'] == extracted.parent / 'CableSimPro-data'


def test_config_resolves_paths_and_keeps_keys_only_in_environment(tmp_path, monkeypatch):
    config_path = tmp_path / "config/release.toml"
    config_path.parent.mkdir()
    config_path.write_text('[server]\nport=8310\n[storage]\ndata_dir="../工程数据"\n'
                           '[model]\nbase_url="http://127.0.0.1:9000/v1"\nmodel="local-model"\n'
                           'api_key_env="LOCAL_MODEL_SECRET"\n', encoding="utf-8")
    monkeypatch.setenv("LOCAL_MODEL_SECRET", "secret-not-written-to-config")
    monkeypatch.setenv("CABLESIM_DB", "/unrelated/developer.sqlite")
    settings = release_support.config(config_path)
    env = release_support.environment(settings, tmp_path / "app")
    assert settings["data_dir"] == (tmp_path / "工程数据").resolve()
    assert Path(env["CABLESIM_DB"]) == settings["data_dir"] / "engineering.sqlite"
    assert env["CABLESIM_LLM_API_KEY"] == "secret-not-written-to-config"
    assert "secret-not-written-to-config" not in config_path.read_text("utf-8")
    assert env["PIP_NO_INDEX"] == "1"
    config_path.write_text('[model]\nbase_url="https://user:secret@example.test/v1"\n', encoding="utf-8")
    with pytest.raises(RuntimeError, match="凭据"):
        release_support.config(config_path)


def test_release_sources_support_isolated_manufacturer_structure_preview(tmp_path):
    from scripts import build_release

    source = Path(__file__).resolve().parents[1]
    bundle, outside = tmp_path / "program", tmp_path / "outside"
    bundle.mkdir()
    outside.mkdir()
    build_release.copy_sources(source, bundle)
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "backend/kernel/catalogue_core"], cwd=source
    ).decode().split("\0")
    expected = {name for name in tracked if name}
    assert {
        "backend/kernel/catalogue_core/__init__.py",
        "backend/kernel/catalogue_core/structure.py",
        "backend/kernel/catalogue_core/catalogues/people_mv_xlpe.json",
        "backend/kernel/catalogue_core/catalogues/bahra_mv_lead_sheathed.json",
    } <= expected
    assert all(name.startswith("backend/kernel/catalogue_core/") for name in expected)
    # Every tracked module/data file must be copied; future modules cannot be omitted.
    assert {p.relative_to(bundle).as_posix()
            for p in (bundle / "backend/kernel/catalogue_core").rglob("*") if p.is_file()} == expected
    assert all((bundle / name).read_bytes() == (source / name).read_bytes() for name in expected)
    assert not (bundle / "studio").exists()
    code = dedent("""
        from copy import deepcopy
        import json
        from pathlib import Path
        import subprocess
        import sys

        bundle = Path(sys.argv[1]).resolve()
        assert Path.cwd() != bundle and not Path.cwd().is_relative_to(bundle)
        sys.path.insert(0, str(bundle))
        import backend.main as main
        from backend.kernel import factory_tables, public_catalogues, type_import_models
        from backend.kernel.catalogue_core import structure

        for module in (main, factory_tables, public_catalogues, type_import_models, structure):
            assert Path(module.__file__).resolve().is_relative_to(bundle), module.__file__
        assert structure.reference_modelling()
        calls = []
        allowed = {"lookup": "cablesim.standards-basis",
                   "model-completion": "cablesim.iec60287"}

        def audit(event, args):
            if event == "socket.connect":
                raise AssertionError("The packaged preview must remain offline")
            if event == "subprocess.Popen":
                _, command, cwd, _ = args
                request = json.loads((Path(cwd) / "input/request.json").read_text("utf-8"))
                plugin = allowed[request["capability"]]
                root = bundle / "plugins" / plugin
                manifest = json.loads((root / "plugin.json").read_text("utf-8"))
                expected = [sys.executable, "-I", str(root / manifest["runtime"]["entry"])]
                assert command == (subprocess.list2cmdline(expected)
                                   if isinstance(command, str) else expected)
                calls.append([plugin, request["capability"], len(request["cases"])])

        sys.addaudithook(audit)
        upload = factory_tables.read("people-mv.xlsx", public_catalogues.sample_bytes("people-mv"))
        declaration = next(item for item in public_catalogues.match_sample(upload["sha256"])
                           if item["table"] == "three-core")
        sheet = declaration["sheet"]
        inspected = next(item for item in factory_tables.inspect(upload)["sheets"]
                         if item["name"] == sheet)
        assert inspected["table"] and inspected["first_data_row"] == declaration["first_data_row"]
        rows, _ = factory_tables.mapped_rows(upload, sheet, declaration["first_data_row"],
                                              declaration["mapping"])
        series = type_import_models.SeriesDeclaration.model_validate(declaration["series"]).model_dump()
        assert len(rows) == 11 and all(not row["issues"] and "r20" not in row["values"] for row in rows)
        assert "r20" not in series["common"] and series["resistance_basis"] == "standard_limit"
        ready = type_import_models.build_rows(upload, sheet, rows, series, declaration["mapping"])
        assert len(ready) == 11
        for row in ready:
            assert row["status"] == "ready" and not row["missing"] and not row["issues"], row
            payload, method = row["payload"], row["derivation"]
            assert payload["confirmed"] is False and len(payload["cable_type"]["cores"]) == 3
            assert method["kind"] == "plugin" and method["plugin_id"] == "cablesim.iec60287"
            assert method["capability"] == "model-completion" and method["plugin_version"]
            assert len(method["request_sha256"]) == len(method["manifest_sha256"]) == 64
            source = payload["sources"]["/cable_type"]
            assert source["kind"] == "derived" and source["reviewed"] is False
            assert json.loads(source["reference"])["method"] == method
            assert json.loads(payload["sources"]["area"]["reference"])["file_sha256"] == upload["sha256"]

        stated = deepcopy(series)
        stated["resistance_basis"] = "stated"
        before = len(calls)
        incomplete = type_import_models.build_rows(upload, sheet, rows, stated, declaration["mapping"])
        assert len(incomplete) == 11 and len(calls) == before
        for row in incomplete:
            assert row["status"] == "incomplete" and not row["issues"], row
            assert factory_tables.FIELDS["r20"][0] in row["missing"]
            assert row["payload"].get("cable_type") is None
            assert "r20" not in row["payload"]["specification"]["values"]
        print(json.dumps({"ready": len(ready), "missing_r20": len(incomplete), "plugin_calls": calls}))
    """)
    environment = {key: os.environ[key] for key in ("PATH", "SYSTEMROOT", "WINDIR") if key in os.environ}
    environment.update(CABLESIM_DB=str(outside / "engineering.sqlite"),
                       CABLESIM_DATASETS_DIR=str(outside / "datasets"),
                       CABLESIM_REPRODUCTION_LIBRARY=str(outside / "library"),
                       CABLESIM_AGENT_KEY_STORE="memory")
    result = subprocess.run([sys.executable, "-I", "-B", "-c", code, str(bundle)],
                            cwd=outside, env=environment, capture_output=True,
                            text=True, encoding="utf-8", errors="replace", timeout=120)
    assert result.returncode == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == {
        "ready": 11, "missing_r20": 11,
        "plugin_calls": [["cablesim.standards-basis", "lookup", 11],
                         ["cablesim.iec60287", "model-completion", 11]],
    }


def test_preinstalled_runtime_paths_and_relocatability_guard(tmp_path):
    from scripts import release_python_runtime

    app = tmp_path / "CableSimPro"
    runtime_dir = app / "runtime/python"
    runtime_dir.mkdir(parents=True)
    exe = runtime_dir / ("python.exe" if os.name == "nt" else "bin/python3.12")
    exe.parent.mkdir(parents=True, exist_ok=True)
    exe.write_bytes(b"stub")
    if os.name == "nt":
        (runtime_dir / "pythonw.exe").write_bytes(b"stubw")

    # Without preinstalled metadata, python_path still points to .venv.
    assert release_support.preinstalled_python(app) is False
    assert release_support.python_prefix(app) == app / ".venv"

    release_support.atomic_json(app / "runtime/python-runtime.json", {"preinstalled": True})
    assert release_support.preinstalled_python(app) is True
    assert release_support.python_prefix(app) == runtime_dir
    assert release_support.python_path(app) == exe
    if os.name == "nt":
        assert release_support.pythonw_path(app) == runtime_dir / "pythonw.exe"

    # Embedded builder paths inside the runtime tree must be rejected.
    leaked = runtime_dir / "Lib/site-packages/leaked.txt"
    leaked.parent.mkdir(parents=True, exist_ok=True)
    leaked.write_text("installed at " + str(app.resolve()), encoding="utf-8")
    with pytest.raises(RuntimeError, match="embeds builder path"):
        release_python_runtime.assert_relocatable_tree(runtime_dir, (app,))
    leaked.write_text("clean relocatable metadata", encoding="utf-8")
    release_python_runtime.assert_relocatable_tree(runtime_dir, (app,))


def test_prebuilt_seed_database_loads_without_live_seeding_and_rejects_tampering(tmp_path, monkeypatch):
    app = tmp_path / "bundle"
    seed_source_dir = tmp_path / "donor"
    seed_source_dir.mkdir()
    donor_db = host_database(seed_source_dir, monkeypatch)

    # Switch donor DB out of WAL into single-file DELETE mode like build_release.preseed_database.
    with closing(sqlite3.connect(donor_db)) as db:
        db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        db.execute("PRAGMA journal_mode=DELETE")

    (app / "seed/library").mkdir(parents=True)
    shutil.copy2(donor_db, app / "seed/engineering.sqlite")
    release_support.atomic_json(
        app / "seed/engineering.seed.json",
        {"database": "seed/engineering.sqlite", "complete": True, "types": [], "studies": []},
    )
    (app / "seed/library/sample.json").write_text('{"verified": true}\n', encoding="utf-8")
    package(app, identity="preseeded-release")

    user_data = tmp_path / "user-data"
    monkeypatch.setattr(run_release, "ROOT", app)
    run_release.initialize_examples(user_data, {"initialization": {"seed_examples": True}})

    installed_db = user_data / "engineering.sqlite"
    assert installed_db.is_file()
    assert (user_data / "engineering.seed.json").is_file()
    assert (user_data / "library/sample.json").is_file()
    with closing(sqlite3.connect(installed_db)) as db:
        assert db.execute("SELECT value FROM customer_records WHERE name='订单'").fetchone()[0] == "保留的工程数据"

    # Tampered prebuilt seed must be rejected before copying to a fresh user data directory.
    (app / "seed/engineering.sqlite").write_bytes(b"corrupted")
    with pytest.raises(RuntimeError, match="摘要不一致"):
        run_release.initialize_examples(tmp_path / "fresh-data", {"initialization": {"seed_examples": True}})
    assert not (tmp_path / "fresh-data/engineering.sqlite").exists()
    assert not (tmp_path / "fresh-data/library/sample.json").exists()

    donor = app / "seed/engineering.sqlite"
    shutil.copy2(donor_db, donor)
    extra = app / "seed/library/unlisted.json"
    extra.write_text("{}", encoding="utf-8")
    with pytest.raises(RuntimeError, match="未声明"):
        run_release.install_prebuilt_seed(app, tmp_path / "unlisted-data")
    assert not (tmp_path / "unlisted-data/library").exists()
    extra.unlink()
    (app / "seed/library/sample.json").unlink()
    with pytest.raises(RuntimeError, match="缺失"):
        run_release.install_prebuilt_seed(app, tmp_path / "missing-data")


def test_desktop_launcher_config_and_brand_icon_extraction(tmp_path, monkeypatch):
    from scripts import desktop_launcher

    repo_root = Path(__file__).resolve().parents[1]
    png_bytes = desktop_launcher.extract_ico_png(repo_root / "design/brand/app.ico")
    assert png_bytes is not None and png_bytes.startswith(b"\x89PNG\r\n\x1a\n")
    assert (repo_root / "design/brand/logo.png").is_file()

    if os.name == "nt":
        monkeypatch.setenv("LOCALAPPDATA", str(tmp_path / "LocalAppData"))
        assert desktop_launcher.default_user_data_dir() == (tmp_path / "LocalAppData/CableSimPro").resolve()

    app_root = tmp_path / "app"
    app_root.mkdir()
    shutil.copy2(repo_root / "scripts/release.toml", app_root / "release.toml")
    data_dir = tmp_path / "user-cablesim"
    cfg_path = desktop_launcher.ensure_desktop_config(app_root, data_dir)
    parsed = release_support.config(cfg_path)
    assert parsed["data_dir"] == data_dir.resolve()
    assert parsed["server"]["open_browser"] is False


@pytest.mark.skipif(os.name != "nt", reason="Windows single-instance mutex, Job Object and shortcut scripts")
def test_windows_desktop_single_instance_job_tree_and_shortcuts(tmp_path):
    from scripts import desktop_launcher

    # 1. Single-instance lock signals focus event on repeated launch.
    data_dir = tmp_path / "instance-data"
    primary = desktop_launcher.SingleInstanceGuard(data_dir)
    secondary = desktop_launcher.SingleInstanceGuard(data_dir)
    assert primary.acquire_or_signal_existing() is True
    try:
        primary.publish(mode="splash", window_hwnd=0, url="http://127.0.0.1:8100/")
        assert secondary.acquire_or_signal_existing() is False
        assert primary.wait_focus_signal(500) is True
    finally:
        secondary.close()
        primary.close()

    # 2. Windows Job Object atomically owns child + immediate grandchild at CreateProcessW.
    ready = tmp_path / "grandchild-port.txt"
    grandchild = (
        "import socket, time; from pathlib import Path; "
        "s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(1); "
        f"Path({str(ready)!r}).write_text(str(s.getsockname()[1])); time.sleep(60)"
    )
    parent = "import subprocess, sys; subprocess.Popen([sys.executable, '-c', " + repr(grandchild) + "])"
    job = desktop_launcher.WindowsJobTree()
    proc = job.spawn(
        [sys.executable, "-c", parent],
        cwd=tmp_path,
        pipe_stdio=True,
        no_window=True,
    )
    try:
        proc.wait(timeout=10)
        deadline = time.monotonic() + 10
        while not ready.is_file() and time.monotonic() < deadline:
            time.sleep(0.05)
        assert ready.is_file()
        port = int(ready.read_text("utf-8"))
        with socket.create_connection(("127.0.0.1", port), timeout=1):
            pass
        assert len(job.pids()) >= 1
        job.terminate_and_close(timeout=5.0)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            with socket.socket() as probe:
                if probe.connect_ex(("127.0.0.1", port)) != 0:
                    break
            time.sleep(0.05)
        else:
            pytest.fail("Orphan grandchild socket remained open after Job Object close")
    finally:
        job.terminate_and_close(timeout=2.0)

    # 3. PowerShell shortcut installer creates and removes Desktop & Start Menu .lnk items.
    repo_root = Path(__file__).resolve().parents[1]
    fake_app = tmp_path / "CableSimPro"
    (fake_app / "runtime/python").mkdir(parents=True)
    (fake_app / "scripts").mkdir(parents=True)
    (fake_app / "design/brand").mkdir(parents=True)
    shutil.copy2(sys.executable, fake_app / "runtime/python/pythonw.exe")
    shutil.copy2(repo_root / "scripts/desktop_launcher.py", fake_app / "scripts/desktop_launcher.py")
    shutil.copy2(repo_root / "scripts/install_desktop.ps1", fake_app / "scripts/install_desktop.ps1")
    shutil.copy2(repo_root / "design/brand/app.ico", fake_app / "design/brand/app.ico")

    desktop_dir = tmp_path / "Desktop"
    programs_dir = tmp_path / "StartMenuPrograms"
    powershell = shutil.which("powershell.exe") or shutil.which("pwsh")
    assert powershell is not None
    install_res = subprocess.run(
        [
            powershell,
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(fake_app / "scripts/install_desktop.ps1"),
            "-AppRoot",
            str(fake_app),
            "-DesktopDir",
            str(desktop_dir),
            "-StartMenuDir",
            str(programs_dir),
            "-Json",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    report = json.loads(install_res.stdout)
    desktop_lnk = desktop_dir / "CableSimPro.lnk"
    start_lnk = programs_dir / "CableSimPro/CableSimPro.lnk"
    assert desktop_lnk.is_file() and start_lnk.is_file()
    assert Path(report["target"]).resolve() == (fake_app / "runtime/python/pythonw.exe").resolve()
    assert str((fake_app / "design/brand/app.ico").resolve()) in report["icon"]

    inspect_code = (
        "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
        "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:CABLESIM_TEST_LNK); "
        "@{target=$s.TargetPath; arguments=$s.Arguments; icon=$s.IconLocation; cwd=$s.WorkingDirectory} | ConvertTo-Json"
    )
    inspected = json.loads(
        subprocess.run(
            [powershell, "-NoProfile", "-Command", inspect_code],
            env={**os.environ, "CABLESIM_TEST_LNK": str(desktop_lnk)},
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        ).stdout
    )
    assert Path(inspected["target"]).resolve() == (fake_app / "runtime/python/pythonw.exe").resolve()
    assert "desktop_launcher.py" in inspected["arguments"]
    assert inspected["icon"].lower().endswith("app.ico,0")

    subprocess.run(
        [
            powershell,
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(fake_app / "scripts/install_desktop.ps1"),
            "-DesktopDir",
            str(desktop_dir),
            "-StartMenuDir",
            str(programs_dir),
            "-Remove",
            "-Json",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        check=True,
    )
    assert not desktop_lnk.exists() and not start_lnk.exists()


def test_runtime_and_hpc_writable_paths_follow_user_data_dir(tmp_path, monkeypatch):
    user_data = tmp_path / "LocalAppData/CableSimPro"
    database = user_data / "engineering.sqlite"
    monkeypatch.setenv("CABLESIM_DB", str(database))
    monkeypatch.setenv("CABLESIM_DATASETS_DIR", str(user_data / "datasets"))
    monkeypatch.setenv("CABLESIM_REPRODUCTION_LIBRARY", str(user_data / "library"))
    monkeypatch.setenv("CABLESIM_HPC_DIR", str(user_data / "hpc"))

    from backend.main import create_app

    app = create_app(database)
    research = app.state.research
    previews = app.state.previews
    batches = app.state.batches

    assert research.runtime_root == (user_data / "runtime").resolve()
    assert previews.jobs == (user_data / "runtime/cad-jobs").resolve()
    assert research.hpc_root == (user_data / "hpc").resolve()
    assert research.executor.profile == (user_data / "hpc/config.json").resolve()
    assert research.executor.root == (user_data / "hpc/research-runs").resolve()
    assert research.executor.ledger == (user_data / "hpc/budget.sqlite").resolve()
    assert batches.profile == (user_data / "hpc/config.json").resolve()
    assert batches.ledger_path == (user_data / "hpc/budget.sqlite").resolve()

    with TestClient(app) as client:
        cfg = client.get("/api/hpc/profile/configuration")
        assert cfg.status_code == 200
        assert cfg.json()["editable"] is True
        status = client.get("/api/hpc/profile")
        assert status.status_code == 200
        assert status.json()["configuration_file"] == "hpc/config.json"


def test_ready_pipe_authenticates_child_pid_and_nonce_and_rejects_mismatch(tmp_path):
    pipe = run_release.ReadyPipe(
        "backend", "expected-launch-nonce", 8100,
        pipe_env="CABLESIM_READY_PIPE", fd_env="CABLESIM_READY_FD",
    )
    child_code = (
        "import sys; from pathlib import Path; "
        f"sys.path.insert(0, {str(Path(__file__).resolve().parents[1])!r}); "
        "from scripts.run_release import report_ready_to_parent; "
        "report_ready_to_parent('backend', 'expected-launch-nonce', 8100, {'timings': {'db_init_ms': 12.5}})"
    )
    env = {**os.environ, **pipe.child_env}
    proc = run_release.spawn([sys.executable, "-c", child_code], cwd=tmp_path, env=env, pass_fds=pipe.pass_fds)
    try:
        pipe.start_reader(proc.pid)
        assert pipe.done.wait(timeout=10) is True
        assert pipe.verified is True and pipe.error is None
        assert pipe.payload["timings"] == {"db_init_ms": 12.5}
    finally:
        pipe.close()
        run_release.stop_process(proc)

    bad_pipe = run_release.ReadyPipe(
        "backend", "expected-nonce", 8100,
        pipe_env="CABLESIM_READY_PIPE", fd_env="CABLESIM_READY_FD",
    )
    bad_code = (
        "import sys; from pathlib import Path; "
        f"sys.path.insert(0, {str(Path(__file__).resolve().parents[1])!r}); "
        "from scripts.run_release import report_ready_to_parent; "
        "report_ready_to_parent('backend', 'forged-nonce', 8100)"
    )
    bad_proc = run_release.spawn(
        [sys.executable, "-c", bad_code], cwd=tmp_path,
        env={**os.environ, **bad_pipe.child_env}, pass_fds=bad_pipe.pass_fds,
    )
    try:
        bad_pipe.start_reader(bad_proc.pid)
        assert bad_pipe.done.wait(timeout=10) is True
        assert bad_pipe.verified is False and "不匹配" in (bad_pipe.error or "")
    finally:
        bad_pipe.close()
        run_release.stop_process(bad_proc)


@pytest.mark.skipif(os.name != "nt", reason="Windows venv redirector and Job")
def test_ready_pipe_accepts_a_venv_redirector_child_in_the_owned_job(tmp_path):
    import venv
    from scripts.desktop_launcher import WindowsJobTree

    venv.EnvBuilder(with_pip=False).create(tmp_path / "venv")
    pipe = run_release.ReadyPipe("backend", "private-launch-nonce", 8100,
                                 pipe_env="CABLESIM_READY_PIPE", fd_env="CABLESIM_READY_FD")
    job = WindowsJobTree()
    try:
        code = (
            "import sys; "
            f"sys.path.insert(0, {str(run_release.ROOT)!r}); "
            "from scripts.run_release import report_ready_to_parent; "
            "report_ready_to_parent('backend', 'private-launch-nonce', 8100)"
        )
        process = job.spawn([str(tmp_path / "venv/Scripts/python.exe"), "-c", code], cwd=tmp_path,
                            env={**os.environ, **pipe.child_env})
        pipe.start_reader(process.pid, redirector_job=job.handle)
        assert pipe.done.wait(10)
        assert pipe.verified, pipe.error
        assert pipe.payload["pid"] != process.pid
        assert process.wait(timeout=5) == 0
    finally:
        pipe.close()
        job.terminate_and_close()


@pytest.mark.skipif(os.name != "nt", reason="Windows tray and message queue")
def test_tray_add_failure_leaves_native_fallback_message_loop_running(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from scripts import desktop_launcher as desktop

    notifications = []
    windows = []
    monkeypatch.delenv("CABLESIM_FORCE_TRAY_FAILURE", raising=False)
    monkeypatch.setattr(desktop, "open_default_browser", lambda _url: True)
    monkeypatch.setattr(desktop, "_shell32", lambda: SimpleNamespace(
        Shell_NotifyIconW=lambda operation, _data: notifications.append(operation) or False))
    monkeypatch.setitem(sys.modules, "tkinter", None)
    guard = SimpleNamespace(publish=lambda **window: windows.append(window), wait_focus_signal=lambda _ms: False)
    started = time.monotonic()
    desktop.run_system_tray_fallback(tmp_path, "http://127.0.0.1:8100/", SimpleNamespace(poll=lambda: None),
                                     guard, tmp_path / "desktop.log", auto_close_seconds=.25)
    assert desktop.NIM_ADD in notifications
    assert windows[-1]["mode"] == "fallback_window"
    assert time.monotonic() - started >= .25


def test_sidecar_proxy_withholds_token_until_pipe_ownership_is_confirmed(tmp_path, monkeypatch):
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    import ssl

    received_headers: list[str] = []

    class Listener(BaseHTTPRequestHandler):
        def do_GET(self):
            received_headers.append(self.headers.get("Authorization", ""))
            raw = b'{"agent":{"configured":false,"hint":"verified-sidecar"}}'
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *_args):
            pass

    cert, key = run_release.write_agent_certificate(tmp_path)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    sidecar_srv = ThreadingHTTPServer(("127.0.0.1", 0), Listener)
    sidecar_srv.socket = context.wrap_socket(sidecar_srv.socket, server_side=True)
    port = sidecar_srv.server_port
    sidecar_thread = Thread(target=sidecar_srv.serve_forever, daemon=True)
    sidecar_thread.start()

    try:
        root = tmp_path / "program"
        package(root)
        monkeypatch.setattr(run_release, "ROOT", root)
        data_dir = tmp_path / "data"
        data_dir.mkdir()
        monkeypatch.setenv("CABLESIM_DB", str(data_dir / "engineering.sqlite"))
        monkeypatch.setenv("CABLESIM_DATASETS_DIR", str(data_dir / "datasets"))
        monkeypatch.setenv("CABLESIM_REPRODUCTION_LIBRARY", str(data_dir / "library"))
        monkeypatch.setenv("CABLESIM_HPC_DIR", str(data_dir / "hpc"))
        monkeypatch.setenv("CABLESIM_AGENT_SIDECAR_TOKEN", "secret-per-launch-token")
        monkeypatch.setenv("CABLESIM_AGENT_SIDECAR_URL", f"https://127.0.0.1:{port}")
        monkeypatch.setenv("CABLESIM_AGENT_SIDECAR_GATE", "1")
        monkeypatch.setenv("CABLESIM_RELEASE_INSTANCE_NONCE", "backend-launch-nonce-123")
        monkeypatch.setenv("CABLESIM_AGENT_TLS_CERT", str(cert))
        monkeypatch.setenv("CABLESIM_AGENT_GATE_TOKEN", "private-supervisor-control")

        with TestClient(run_release.create_release_app(), base_url="https://testserver") as client:
            rel = client.get("/api/release-info")
            assert rel.headers.get("X-CableSim-Instance-Nonce") == "backend-launch-nonce-123"

            # Before supervisor confirms 8111 ownership, 8100 must NOT contact 8111 or send the token.
            starting = client.get("/agent-sidecar/api/status")
            assert starting.status_code == 503
            assert starting.json()["error"]["code"] == "SIDECAR_STARTING"
            assert received_headers == []

            # A value returned by the public endpoint cannot open the gate.
            denied = client.post(
                "/internal/agent/sidecar-ready",
                json={"state": "ready"},
                headers={"X-CableSim-Gate-Token": rel.headers["X-CableSim-Instance-Nonce"]},
            )
            assert denied.status_code == 401
            assert received_headers == []

            # If ownership fails (e.g. squatter port), gate fails closed without sending token.
            failed = client.post(
                "/internal/agent/sidecar-ready",
                json={"state": "failed"},
                headers={"X-CableSim-Gate-Token": "private-supervisor-control"},
            )
            assert failed.status_code == 200
            unreachable = client.get("/agent-sidecar/api/status")
            assert unreachable.status_code == 502
            assert unreachable.json()["error"]["code"] == "SIDECAR_UNREACHABLE"
            assert received_headers == []

            # Once ownership is verified, proxy opens and forwards the shared bearer token.
            unlocked = client.post(
                "/internal/agent/sidecar-ready",
                json={"state": "ready"},
                headers={"X-CableSim-Gate-Token": "private-supervisor-control"},
            )
            assert unlocked.status_code == 200
            ok = client.get("/agent-sidecar/api/status")
            assert ok.status_code == 200
            assert ok.json()["agent"]["hint"] == "verified-sidecar"
            assert received_headers == ["Bearer secret-per-launch-token"]
            sidecar_srv.shutdown()
            sidecar_srv.server_close()

            replacement = tmp_path / "replacement"
            replacement.mkdir()
            wrong_cert, wrong_key = run_release.write_agent_certificate(replacement)
            wrong_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            wrong_context.load_cert_chain(wrong_cert, wrong_key)
            sidecar_srv = ThreadingHTTPServer(("127.0.0.1", port), Listener)
            sidecar_srv.socket = wrong_context.wrap_socket(sidecar_srv.socket, server_side=True)
            Thread(target=sidecar_srv.serve_forever, daemon=True).start()
            assert client.get("/agent-sidecar/api/status").status_code == 502
            assert received_headers == ["Bearer secret-per-launch-token"]
    finally:
        sidecar_srv.shutdown()
        sidecar_srv.server_close()


def test_complete_in_place_payload_and_entry_asset_readiness_checks(tmp_path):
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
    from urllib.request import ProxyHandler, build_opener

    root = tmp_path / "bundle"
    (root / "backend").mkdir(parents=True)
    (root / "backend/core.py").write_text("VALUE = 1\n", encoding="utf-8")
    (root / "runtime/python/Lib/site-packages/pkg").mkdir(parents=True)
    (root / "runtime/python/Lib/site-packages/pkg/__init__.py").write_text("OK = True\n", encoding="utf-8")
    (root / "frontend/dist/assets").mkdir(parents=True)
    (root / "frontend/dist/index.html").write_text(
        '<!doctype html><link rel="stylesheet" href="/assets/app.css">'
        '<div id="root"></div><script type="module" src="/assets/app.js"></script>',
        encoding="utf-8",
    )
    (root / "frontend/dist/assets/app.js").write_text("export const boot = 1;\n", encoding="utf-8")
    (root / "frontend/dist/assets/app.css").write_text("body{margin:0}\n", encoding="utf-8")

    files = {
        path.relative_to(root).as_posix(): {
            "size_bytes": path.stat().st_size,
            "sha256": release_support.digest(path),
        }
        for path in sorted(root.rglob("*"))
        if path.is_file()
    }
    manifest_data = {
        "format": release_support.FORMAT,
        "target": release_support.target(),
        "git_commit": "complete-check",
        "includes_prebuilt_frontend": True,
        "files": files,
    }
    manifest_data["build_id"] = sha256(
        json.dumps(manifest_data, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()
    release_support.atomic_json(root / release_support.MANIFEST, manifest_data)

    # Full verification passes on intact bundle and catches backend / site-packages / JS tampering.
    verified = run_release.verify_in_place_payload(root)
    assert verified["build_id"] == manifest_data["build_id"]

    for rel_target in (
        "backend/core.py",
        "runtime/python/Lib/site-packages/pkg/__init__.py",
        "frontend/dist/assets/app.js",
    ):
        target_file = root / rel_target
        original = target_file.read_bytes()
        target_file.write_bytes(original + b"# tampered\n")
        try:
            with pytest.raises(RuntimeError, match="缺失或摘要不一致"):
                run_release.verify_in_place_payload(root)
        finally:
            target_file.write_bytes(original)

    # Entry HTML readiness check fetches referenced JS and CSS and rejects missing JS even when index.html returns 200.
    class QuietHandler(SimpleHTTPRequestHandler):
        def log_message(self, *_args):
            pass

    httpd = ThreadingHTTPServer(("127.0.0.1", 0), partial(QuietHandler, directory=str(root / "frontend/dist")))
    Thread(target=httpd.serve_forever, daemon=True).start()
    opener = build_opener(ProxyHandler({}))
    base_url = f"http://127.0.0.1:{httpd.server_port}"
    try:
        html_bytes = (root / "frontend/dist/index.html").read_bytes()
        run_release.verify_entry_assets(opener, base_url, html_bytes, manifest_data)
        js_path = root / "frontend/dist/assets/app.js"
        saved_js = js_path.read_bytes()
        js_path.unlink()
        try:
            with pytest.raises(Exception):
                run_release.verify_entry_assets(opener, base_url, html_bytes, manifest_data)
        finally:
            js_path.write_bytes(saved_js)
    finally:
        httpd.shutdown()
        httpd.server_close()


def test_desktop_launcher_reports_log_failure_and_degrades_on_edge_timeout(tmp_path, monkeypatch):
    import queue as queue_mod
    from scripts import desktop_launcher

    # 1. Unwritable log path (parent is a regular file) reports error through queue instead of hanging splash.
    blocked_parent = tmp_path / "blocked-logs-file"
    blocked_parent.write_text("not a directory", encoding="utf-8")
    events: queue_mod.Queue = queue_mod.Queue()
    job = desktop_launcher.WindowsJobTree()
    try:
        desktop_launcher.start_release_supervisor(
            tmp_path, None, tmp_path / "data", job, blocked_parent / "desktop.log", events
        )
        kind, message = events.get(timeout=5)
        assert kind == "error" and "启动准备失败" in str(message)
    finally:
        job.terminate_and_close(timeout=1.0)

    # 2. On Windows, an Edge process that runs without creating a visible window times out, is reaped, and returns False.
    if os.name == "nt":
        sleeper = tmp_path / "fake-headless-edge.cmd"
        sleeper.write_text("@echo off\nping -n 30 127.0.0.1 >nul\n", encoding="utf-8")
        monkeypatch.setenv("CABLESIM_EDGE_WINDOW_TIMEOUT_S", "0.4")
        guard = desktop_launcher.SingleInstanceGuard(tmp_path / "edge-timeout-data")
        assert guard.acquire_or_signal_existing() is True
        browser_job = desktop_launcher.WindowsJobTree()
        dummy_server = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        try:
            ok = desktop_launcher.launch_and_monitor_edge_app(
                sleeper,
                "http://127.0.0.1:8100/",
                tmp_path / "edge-timeout-data",
                desktop_launcher._NullSplash(),
                dummy_server,
                guard,
                browser_job,
                tmp_path / "edge-timeout-data/logs/desktop.log",
                time.perf_counter(),
                {},
            )
            assert ok is False
            assert browser_job.active_count() == 0
        finally:
            dummy_server.kill()
            dummy_server.wait(timeout=5)
            browser_job.terminate_and_close(timeout=1.0)
            guard.close()
