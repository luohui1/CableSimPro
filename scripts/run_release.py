"""Run an installed release, preserve engineering data and supervise companion processes."""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import importlib.util
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import _thread
from threading import Thread
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener
from uuid import uuid4
import webbrowser

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import release_node_runtime
from scripts.release_support import (InstallLock, MANIFEST, ROOT, agent_payload, atomic_json, config, digest,
                                    environment, installation, manifest, native_runtime_policy, node_runtime_policy,
                                    python_path, python_prefix, run_installed, safe_relative, utf8_output)


def create_release_app():
    """Serve the built SPA; API paths and missing assets must retain their real 404."""
    from backend.main import create_app
    from starlette.exceptions import HTTPException
    from starlette.responses import JSONResponse
    from starlette.staticfiles import StaticFiles

    pending = Path(os.environ["CABLESIM_DB"]).resolve().parent / "release-pending.json"

    class StartupGate:
        """An uncommitted release cannot accept engineering writes before rollback ends."""

        def __init__(self, app):
            self.app = app

        async def __call__(self, scope, receive, send):
            path = scope.get("path", "")
            health = scope.get("method") in {"GET", "HEAD"} and path in {"/api/health", "/api/release-info"}
            if scope["type"] == "http" and (path == "/api" or path.startswith("/api/")) and not health:
                try:
                    pending.stat()
                    starting = True
                except FileNotFoundError:
                    starting = False
                except OSError:
                    starting = True  # Cannot authenticate release readiness: fail closed.
                if starting:
                    response = JSONResponse({"detail": {"code": "RELEASE_STARTING", "message":
                        "发行版本正在启动并核验数据，请等待启动检查完成后重试。"}},
                        status_code=503, headers={"Retry-After": "1"})
                    await response(scope, receive, send)
                    return
            await self.app(scope, receive, send)

    class Frontend(StaticFiles):
        async def get_response(self, path, scope):
            path = path.replace("\\", "/")
            if path in {"api", "gallery"} or path.startswith(("api/", "gallery/")):
                raise HTTPException(404)
            try:
                return await super().get_response(path, scope)
            except HTTPException as error:
                suffix = Path(path).suffix.lower()
                assets = {".js", ".mjs", ".css", ".map", ".json", ".svg", ".png", ".jpg", ".jpeg",
                          ".webp", ".gif", ".ico", ".woff", ".woff2", ".ttf", ".wasm", ".mp4", ".txt", ".pdf"}
                if error.status_code != 404 or suffix in assets or path.startswith("assets/"):
                    raise
                return await super().get_response("index.html", scope)

    value = manifest(ROOT, check_files=False)
    app = create_app(os.environ["CABLESIM_DB"])
    app.add_middleware(StartupGate)
    app.router.routes = [route for route in app.routes if getattr(route, "path", None) != "/"]

    @app.get("/api/release-info", response_model=dict[str, str])
    def release_info():
        return {"build_id": value["build_id"], "git_commit": value["git_commit"]}

    # create_app already installs an unknown-API catch-all. Keep this appended
    # release endpoint before it rather than accidentally returning its 404.
    route = app.router.routes.pop()
    position = next(index for index, item in enumerate(app.router.routes)
                    if getattr(item, "path", None) == "/api/{path:path}")
    app.router.routes.insert(position, route)
    app.mount("/", Frontend(directory=str(ROOT / "frontend/dist"), html=True), name="frontend")
    return app


@contextmanager
def database_owner(database: Path):
    from backend.kernel.ownership import OwnerLock
    owner = OwnerLock(database)
    try:
        owner.acquire()
        yield
    finally:
        owner.close()


def read_state(directory: Path) -> dict:
    path = directory / "release-state.json"
    return json.loads(path.read_text("utf-8")) if path.is_file() else {}


def recover_pending(directory: Path) -> None:
    """An interrupted pre-health upgrade is recovered before another host is started."""
    pending = directory / "release-pending.json"
    if not pending.is_file():
        return
    record = json.loads(pending.read_text("utf-8"))
    state = read_state(directory)
    if state.get("active", {}).get("build_id") == record["build_id"]:
        pending.unlink()
        return
    if record.get("backup"):
        from backend.kernel.database_ops import apply_restore
        with database_owner(directory / "engineering.sqlite"):
            apply_restore(directory / "engineering.sqlite", Path(record["backup"]), record["sha256"])
        print("已恢复未完成升级之前的工程库快照。", flush=True)
    elif (directory / "engineering.sqlite").exists():
        # No earlier snapshot exists for a failed first boot. Preserve every byte
        # and refuse to silently treat a partial initial DB as a healthy product DB.
        atomic_json(directory / "release-initialization-failed.json", {
            "build_id": record["build_id"], "database": str(directory / "engineering.sqlite"),
            "reason": "首次启动未通过健康检查；工程库已保留，须检查并恢复后再启动。"})
    pending.unlink()


def prepare_upgrade(directory: Path, bundle: dict) -> dict | None:
    """Use the existing read-only version gate before any schema write."""
    from backend.kernel.database_ops import check_existing, pending_path, snapshot
    database = directory / "engineering.sqlite"
    if (directory / "release-initialization-failed.json").exists():
        raise RuntimeError("首次启动未完成，已保留工程库与 release-initialization-failed.json；"
                           "请检查日志和数据库，完成恢复后再移除该失败标记。")
    previous = read_state(directory)
    with database_owner(database):
        check_existing(database)
        if previous.get("active", {}).get("build_id") == bundle["build_id"]:
            return None
        if pending_path(database).exists():
            raise RuntimeError("工程库有待重启恢复请求；请先用当前版本完成或取消恢复，再升级。")
        record = {"build_id": bundle["build_id"], "previous": previous.get("active")}
        if database.exists():
            name = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex + ".sqlite"
            backup = directory / "release-snapshots" / name
            receipt = snapshot(database, backup)
            record.update(backup=str(backup), sha256=receipt["sha256"])
            print("升级前工程库已通过 SQLite 在线备份与 SHA256 校验：" + str(backup), flush=True)
        atomic_json(directory / "release-pending.json", record)
        return record


def install_prebuilt_seed(app_root: Path, directory: Path) -> bool:
    """Copy a build-time preseeded engineering DB after verifying its manifest digests and SQLite integrity."""
    seed_root = app_root / "seed"
    source_db = seed_root / "engineering.sqlite"
    source_marker = seed_root / "engineering.seed.json"
    if not source_db.is_file() or not source_marker.is_file():
        return False
    if (app_root / MANIFEST).is_file():
        bundle = manifest(app_root, check_files=False)
        seed_entries = {name: record for name, record in bundle["files"].items() if name.startswith("seed/")}
        if "seed/engineering.sqlite" not in seed_entries or "seed/engineering.seed.json" not in seed_entries:
            raise RuntimeError("发行清单未声明随包预置种子库文件。")
        for name, record in seed_entries.items():
            path = app_root / safe_relative(name)
            if (path.is_symlink() or not path.is_file()
                    or path.stat().st_size != record["size_bytes"] or digest(path) != record["sha256"]):
                raise RuntimeError("随包预置种子库缺失或摘要不一致：" + name)
    from backend.kernel.database_ops import validate
    database = directory / "engineering.sqlite"
    with database_owner(database):
        if database.exists():
            return True
        for folder_name in ("library", "datasets"):
            source_dir = seed_root / folder_name
            if not source_dir.is_dir():
                continue
            for item in sorted(source_dir.rglob("*")):
                if not item.is_file():
                    continue
                target_file = directory / folder_name / item.relative_to(source_dir)
                if target_file.is_file() and target_file.read_bytes() == item.read_bytes():
                    continue
                target_file.parent.mkdir(parents=True, exist_ok=True)
                partial_aux = target_file.with_name(target_file.name + "." + uuid4().hex + ".partial")
                try:
                    with item.open("rb") as src_stream, partial_aux.open("xb") as dst_stream:
                        shutil.copyfileobj(src_stream, dst_stream, length=1024 * 1024)
                        dst_stream.flush()
                        os.fsync(dst_stream.fileno())
                    os.replace(partial_aux, target_file)
                finally:
                    partial_aux.unlink(missing_ok=True)
        directory.mkdir(parents=True, exist_ok=True)
        partial_db = directory / ("engineering.sqlite." + uuid4().hex + ".partial")
        try:
            with source_db.open("rb") as src_stream, partial_db.open("xb") as dst_stream:
                shutil.copyfileobj(src_stream, dst_stream, length=1024 * 1024)
                dst_stream.flush()
                os.fsync(dst_stream.fileno())
            validate(partial_db)
            os.replace(partial_db, database)
        finally:
            partial_db.unlink(missing_ok=True)
        marker_data = json.loads(source_marker.read_text("utf-8"))
        marker_data["database"] = str(database)
        marker_data["complete"] = True
        atomic_json(database.with_suffix(".seed.json"), marker_data)
    print("已加载预置发布工程示例：" + str(database), flush=True)
    return True


def initialize_examples(directory: Path, settings: dict) -> None:
    database = directory / "engineering.sqlite"
    # seed_release deliberately replaces changed demo identities. That behavior
    # remains unchanged for run_demo, and is NEVER applied to an existing product DB.
    if database.exists() or not settings["initialization"]["seed_examples"]:
        return
    if install_prebuilt_seed(ROOT, directory):
        return
    spec = importlib.util.spec_from_file_location("release_seed", ROOT / "frontend/scripts/seed-engineering-demo.py")
    seed = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(seed)
    seed.seed_release(database)


def activate(directory: Path, bundle: dict, pending: dict | None) -> None:
    previous = read_state(directory)
    active = {"build_id": bundle["build_id"], "app_dir": str(ROOT), "git_commit": bundle["git_commit"]}
    state = {**previous, "active": active}
    if pending:
        state["previous"] = ({**pending["previous"], "backup": pending.get("backup"),
                               "sha256": pending.get("sha256")} if pending.get("previous") else None)
    atomic_json(directory / "release-state.json", state)
    (directory / "release-pending.json").unlink(missing_ok=True)


def rollback(directory: Path) -> Path:
    """Explicitly restore both the previous immutable program and its database snapshot."""
    from backend.kernel.database_ops import apply_restore, pending_path
    state = read_state(directory)
    previous = state.get("previous")
    if not previous or not previous.get("backup"):
        raise RuntimeError("没有可回退的已运行版本和升级前快照。")
    app = installation(directory, previous["build_id"])
    # Retain read/rollback compatibility with earlier 64-character directories;
    # all newly installed releases use the shorter, fully authenticated identity.
    if not app.exists():
        older_layout = directory / "programs" / previous["build_id"]
        if older_layout.is_dir():
            app = older_layout
    bundle = manifest(app)
    if bundle["build_id"] != previous["build_id"]:
        raise RuntimeError("回退程序目录与记录的完整发行身份不一致；工程库未改动。")
    if not python_path(app).is_file():
        raise RuntimeError("上一发行环境缺失；工程库未改动。")
    with database_owner(directory / "engineering.sqlite"):
        if (directory / "release-pending.json").exists():
            raise RuntimeError("有尚未完成的发行升级；请先正常启动完成恢复，再执行版本回退。")
        if pending_path(directory / "engineering.sqlite").exists():
            raise RuntimeError("工程库有已排队的恢复请求；请先完成或取消该请求，再执行版本回退。")
        result = apply_restore(directory / "engineering.sqlite", previous["backup"], previous["sha256"])
    atomic_json(directory / "release-state.json", {
        "active": {"build_id": bundle["build_id"], "app_dir": str(app), "git_commit": bundle["git_commit"]},
        "previous": None,
        "rollback_safety_snapshot": result["safety_snapshot"],
    })
    # The rescued post-upgrade data are preserved for manual recovery. Do not
    # offer a second automatic rollback without a recorded matching digest.
    return app


def spawn(command: list[str], *, cwd: Path, env: dict) -> subprocess.Popen:
    options = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt" else {"start_new_session": True}
    return subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, **options)


_windows_job = None


def own_windows_tree() -> None:
    """Own descendants in a kill-on-close job even after their immediate parent exits."""
    global _windows_job
    if os.name != "nt" or _windows_job is not None:
        return
    import ctypes
    from ctypes import wintypes
    from backend.plugin_host.process import ExtendedLimits, checked, kernel_api
    api = kernel_api()
    api.GetCurrentProcess.argtypes, api.GetCurrentProcess.restype = [], wintypes.HANDLE
    api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    api.AssignProcessToJobObject.restype = wintypes.BOOL
    job = checked(api.CreateJobObjectW(None, None))
    try:
        limits = ExtendedLimits()
        limits.basic.flags = 0x2000
        checked(api.SetInformationJobObject(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)))
        checked(api.AssignProcessToJobObject(job, api.GetCurrentProcess()))
    except BaseException:
        api.CloseHandle(job)
        raise
    # The non-inherited handle remains alive until launcher exit, when the OS
    # closes it and also terminates any orphaned grandchildren.
    _windows_job = job


def stop_process(process: subprocess.Popen) -> None:
    """Terminate the whole owned process group, including companion child processes."""
    if os.name == "nt":
        if process.poll() is None:
            try:
                process.send_signal(signal.CTRL_BREAK_EVENT)
                process.wait(timeout=10)
            except (OSError, subprocess.TimeoutExpired):
                subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    else:
        try:
            os.killpg(process.pid, signal.SIGTERM)
        except ProcessLookupError:
            return
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            pass
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
    if process.poll() is None:
        process.wait(timeout=10)


def companions(settings: dict, env: dict) -> list[tuple[subprocess.Popen, bool, str]]:
    substitutions = {"{python}": str(python_path(ROOT)), "{app_dir}": str(ROOT), "{data_dir}": str(settings["data_dir"])}

    def expand(value):
        for token, replacement in substitutions.items():
            value = value.replace(token, replacement)
        return value

    result = []
    try:
        for item in settings["processes"]:
            cwd = Path(expand(item.get("cwd", ".")))
            if not cwd.is_absolute():
                cwd = settings["path"].parent / cwd
            command = [expand(arg) for arg in item["command"]]
            process_env = {**env, **{key: expand(value) for key, value in item.get("env", {}).items()}}
            result.append((spawn(command, cwd=cwd, env=process_env), item.get("required", True), item["name"]))
        return result
    except BaseException:
        for process, _, _ in reversed(result):
            stop_process(process)
        raise


def connect_host(host: str) -> str:
    """The address a local client uses to reach a server bound to ``host``, as it appears in a URL."""
    if host in {"0.0.0.0", "localhost"}:
        return "127.0.0.1"
    if host in {"::", "::1"}:
        return "[::1]"
    return "[" + host + "]" if ":" in host else host


def agent_link(settings: dict, env: dict, app: Path) -> dict | None:
    """The Agent sidecar of this launch: command, isolated environment, and what the platform needs to find it.

    The link token is made here, once per launch, and exists only in the environment of the two processes that
    share it: never in a file, a log or the configuration. The sidecar receives no model credential at all (an
    allow-list environment); the platform keeps the key and relays model requests, which is why configuring the
    model in one place (settings page, release.toml or the environment) is enough.
    """
    agent = settings["agent"]
    if not agent["enabled"]:
        return None
    try:
        payload = agent_payload(app)
        if payload is None:
            print("此发行包不含 Agent 运行时；Agent 对话不可用。", file=sys.stderr, flush=True)
            return None
        node_runtime_policy(app)
        node = release_node_runtime.installed_node(app)
        history = settings["data_dir"] / "agent"
        history.mkdir(parents=True, exist_ok=True)
    except (OSError, RuntimeError, ValueError) as error:
        # An Agent that cannot be prepared never stops the workbench: say why and carry on without it.
        print(f"Agent 对话不可用：{error}。工作台其余功能不受影响；可在 release.toml 的 [agent] 设 enabled = false 隐藏此提示。",
              file=sys.stderr, flush=True)
        return None
    token, port = secrets.token_urlsafe(32), agent["port"]
    backend = f"http://{connect_host(settings['server']['host'])}:{settings['server']['port']}"
    return {"port": port, "command": [str(node), payload["entry"]], "cwd": app / "agent",
            "backend_env": {"CABLESIM_AGENT_SIDECAR_TOKEN": token, "CABLESIM_AGENT_SIDECAR_URL": f"http://127.0.0.1:{port}",
                            "CABLESIM_AGENT_UI": str(app / "agent" / payload["ui"])},
            "env": release_node_runtime.isolated_environment(env, {
                "CABLESIM_AGENT_SIDECAR_TOKEN": token, "FUSION_PORT": str(port),
                "FUSION_BACKEND_URL": backend, "FUSION_HOME": str(history)})}


def agent_listening(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=0.3):
            return True
    except OSError:
        return False


def check_server_port(host: str, port: int) -> None:
    """Reject a live listener before preparing an upgrade or touching the DB."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family) as probe:
        if os.name == "nt":
            # Windows SO_REUSEADDR can also admit an occupied listening port.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            # Match Uvicorn's bind policy after graceful shutdown: completed
            # requests can leave server-side TIME_WAIT on this same port.
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind((host, port))


def watch_stdin_eof() -> None:
    """Interrupt the supervisor cleanly when the desktop GUI launcher closes stdin."""
    def reader():
        try:
            while sys.stdin.buffer.read(4096):
                pass
        except (OSError, ValueError):
            pass
        _thread.interrupt_main()

    Thread(target=reader, name="cablesim-parent-eof", daemon=True).start()


def serve(settings: dict, bundle: dict, no_browser: bool, *, stop_on_stdin_eof: bool = False) -> int:
    directory = settings["data_dir"]
    server = settings["server"]
    env = environment(settings, ROOT)
    link = agent_link(settings, env, ROOT)
    # The launcher and every process it starts except the platform inherit `env`; the link token is made for the
    # platform and the sidecar alone, so it never enters `env` or this process's environment.
    backend_env = {**env, **(link["backend_env"] if link else {})}
    os.environ.update(env)
    own_windows_tree()
    check_server_port(server["host"], server["port"])
    if link:
        try:
            check_server_port("127.0.0.1", link["port"])
        except OSError as error:
            raise RuntimeError(f"Agent 边车端口 {link['port']} 已被占用：请先停止占用它的程序，或在 release.toml 的 [agent] "
                               "里改 port，或设 enabled = false（其余功能不受影响）。") from error
    recover_pending(directory)
    pending = prepare_upgrade(directory, bundle)
    processes = []
    healthy = False
    previous_handlers = {}

    def interrupted(_signum, _frame):
        raise KeyboardInterrupt

    for signum in (signal.SIGINT, signal.SIGTERM, *((signal.SIGBREAK,) if os.name == "nt" else ())):
        previous_handlers[signum] = signal.signal(signum, interrupted)
    if stop_on_stdin_eof:
        watch_stdin_eof()
    try:
        initialize_examples(directory, settings)
        process = spawn([str(python_path(ROOT)), "-m", "uvicorn", "scripts.run_release:create_release_app", "--factory",
                         "--host", server["host"], "--port", str(server["port"])], cwd=ROOT, env=backend_env)
        processes.append((process, True, "CableSimPro"))
        sidecar = None
        if link:
            try:
                sidecar = spawn(link["command"], cwd=link["cwd"], env=link["env"])
                processes.append((sidecar, False, "Agent"))
            except OSError as error:
                print(f"Agent 边车未能启动（{error}）。工作台其余功能不受影响；请查看杀毒软件是否拦截了 runtime/node，"
                      "或在 release.toml 的 [agent] 设 enabled = false。", file=sys.stderr, flush=True)
        processes.extend(companions(settings, env))
        url = f"http://{connect_host(server['host'])}:{server['port']}"
        opener = build_opener(ProxyHandler({}))
        deadline = time.monotonic() + server["startup_timeout_seconds"]
        ready = False
        while time.monotonic() < deadline:
            failed = next((name for child, required, name in processes if required and child.poll() is not None), None)
            if failed:
                raise RuntimeError("必需进程在健康检查前退出：" + failed)
            try:
                with opener.open(url + "/api/health", timeout=1) as response:
                    ok = json.load(response).get("status") == "ok"
                with opener.open(url + "/api/release-info", timeout=1) as response:
                    ok = ok and json.load(response).get("build_id") == bundle["build_id"]
                with opener.open(url + "/", timeout=1) as response:
                    ok = ok and response.status == 200 and b'id="root"' in response.read()
                if ok:
                    ready = True
                    break
            except (URLError, TimeoutError, OSError, ValueError):
                pass
            time.sleep(.2)
        if not ready:
            raise RuntimeError("发行服务未在配置时间内通过 API 与前端健康检查。")
        activate(directory, bundle, pending)
        healthy = True
        print(json.dumps({"status": "ready", "url": url + "/", "build_id": bundle["build_id"],
                          "data_dir": str(directory), **({"agent": {"enabled": True, "port": link["port"]}} if link else {})},
                         ensure_ascii=False), flush=True)
        if server["open_browser"] and not no_browser:
            webbrowser.open(url + "/")
        reported = set()
        # The sidecar is checked without holding the browser back; a slow first start of Node.js is not a failure.
        agent_until = time.monotonic() + 90 if sidecar is not None else None
        while True:
            if agent_until is not None:
                if agent_listening(link["port"]):
                    agent_until = None
                    print("Agent 对话服务已就绪。", flush=True)
                elif sidecar.poll() is not None or time.monotonic() > agent_until:
                    agent_until = None
                    print("Agent 对话服务没有起来：工作台其余功能可用，Agent 页会显示原因。请查看上面的边车输出。",
                          file=sys.stderr, flush=True)
            for child, required, name in processes:
                if child.poll() is None:
                    continue
                if required:
                    if child is process:
                        return child.returncode or 0
                    raise RuntimeError("必需伴随进程已退出：" + name)
                if name not in reported:
                    reported.add(name)
                    print(f"可选伴随进程 {name} 已退出（退出码 {child.returncode}）；工作台其余功能不受影响。",
                          file=sys.stderr, flush=True)
            time.sleep(.2)
    except KeyboardInterrupt:
        return 0
    finally:
        for child, _, _ in reversed(processes):
            stop_process(child)
        # Only pre-health startup may roll back. After healthy, the app can
        # accept user writes and must never discard them because a process exits.
        if not healthy and pending:
            recover_pending(directory)
        for signum, handler in previous_handlers.items():
            signal.signal(signum, handler)


def verify_in_place_payload(root: Path) -> dict:
    """Verify manifest signature and critical runtime/UI/seed digests without scanning 37k library files."""
    bundle = manifest(root, check_files=False)
    files = bundle["files"]
    critical = [
        name for name in files
        if name in {
            "requirements.lock",
            "runtime/python-runtime.json",
            "runtime/python/python.exe",
            "runtime/python/pythonw.exe",
            "runtime/python/bin/python3.12",
            "runtime/node-runtime.json",
            "runtime/node/node.exe",
            "runtime/node/bin/node",
            "agent/agent.json",
            "agent/fusion/server.ts",
            "frontend/dist/index.html",
        }
        or name.startswith(("scripts/", "seed/"))
        or (name.startswith("frontend/dist/") and name.endswith(".wasm"))
    ]
    resolved_root = root.resolve()
    for name in critical:
        record = files[name]
        path = root / safe_relative(name)
        if (resolved_root not in path.resolve().parents or path.is_symlink() or not path.is_file()
                or path.stat().st_size != record["size_bytes"] or digest(path) != record["sha256"]):
            raise RuntimeError("发行关键文件缺失或摘要不一致：" + name)
    return bundle


def main() -> int:
    utf8_output()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--in-place", action="store_true",
                        help="Run a preinstalled release directly from its extracted directory")
    parser.add_argument("--stop-on-stdin-eof", action="store_true",
                        help="Stop cleanly when the parent desktop launcher closes stdin")
    parser.add_argument("--rollback", action="store_true", help="Restore the previous release and its pre-upgrade database snapshot")
    args = parser.parse_args()
    settings = config(args.config)
    if args.in_place:
        if args.rollback:
            raise RuntimeError("原地桌面启动模式不支持程序目录回退；请使用 workspace_db.py 恢复数据库快照。")
        if settings["data_dir"] == ROOT or ROOT in settings["data_dir"].parents:
            raise RuntimeError("data_dir 必须位于程序目录之外，以便升级时保留工程数据。")
        native_runtime_policy(ROOT)
        header = manifest(ROOT, check_files=False)
        stamp = settings["data_dir"] / "installations" / (header["build_id"] + ".json")
        manifest_sha = digest(ROOT / MANIFEST)
        verified = False
        if stamp.is_file():
            try:
                saved = json.loads(stamp.read_text("utf-8"))
                verified = (saved.get("build_id") == header["build_id"]
                            and saved.get("app_dir") == str(ROOT.resolve())
                            and saved.get("manifest_sha256") == manifest_sha)
            except (OSError, ValueError):
                verified = False
        bundle = header if verified else verify_in_place_payload(ROOT)
        python = python_path(ROOT)
        if not python.is_file():
            raise RuntimeError("预装发行环境缺少 Python 解释器：" + str(python))
        if not (ROOT / "frontend/dist/index.html").is_file():
            raise RuntimeError("发行前端构建文件缺失。")
        if Path(sys.prefix).resolve() != python_prefix(ROOT).resolve():
            command = [str(python), str(ROOT / "scripts/run_release.py"), "--config", str(settings["path"]), "--in-place"]
            if args.no_browser:
                command.append("--no-browser")
            if args.stop_on_stdin_eof:
                command.append("--stop-on-stdin-eof")
            return run_installed(command, app=ROOT, env=environment(settings, ROOT))
        with InstallLock(settings["data_dir"] / "release.lock"):
            if not verified:
                atomic_json(stamp, {"build_id": bundle["build_id"], "app_dir": str(ROOT.resolve()),
                                    "manifest_sha256": manifest_sha, "in_place": True,
                                    "preinstalled": bool(bundle.get("preinstalled"))})
            return serve(settings, bundle, args.no_browser, stop_on_stdin_eof=args.stop_on_stdin_eof)
    bundle = manifest(ROOT)
    native_runtime_policy(ROOT)
    app = installation(settings["data_dir"], bundle["build_id"])
    if not app.exists() and ROOT == settings["data_dir"] / "programs" / bundle["build_id"]:
        app = ROOT  # A retained older-layout program can still be restarted.
    python = python_path(app)
    if not python.is_file():
        raise RuntimeError("发行环境尚未安装；请先运行 scripts/install_release.py。")
    if manifest(app, check_files=False)["build_id"] != bundle["build_id"]:
        raise RuntimeError("安装目录与请求的完整发行身份不一致；已拒绝启动。")
    if app != ROOT or Path(sys.prefix).resolve() != python_prefix(app).resolve():
        command = [str(python), str(app / "scripts/run_release.py"), "--config", str(settings["path"])]
        command.extend(flag for flag, enabled in (
            ("--no-browser", args.no_browser),
            ("--stop-on-stdin-eof", args.stop_on_stdin_eof),
            ("--rollback", args.rollback),
        ) if enabled)
        return run_installed(command, app=app, env=environment(settings, app))
    with InstallLock(settings["data_dir"] / "release.lock"):
        if args.rollback:
            previous = rollback(settings["data_dir"])
        else:
            return serve(settings, bundle, args.no_browser, stop_on_stdin_eof=args.stop_on_stdin_eof)
    command = [str(python_path(previous)), str(previous / "scripts/run_release.py"), "--config", str(settings["path"])]
    if args.no_browser:
        command.append("--no-browser")
    return run_installed(command, app=previous, env=environment(settings, previous))


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except KeyboardInterrupt:
        raise SystemExit(0)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError) as error:
        print("发行启动失败：" + str(error), file=sys.stderr)
        raise SystemExit(1)
