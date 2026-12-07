"""Run an installed release, preserve engineering data and supervise companion processes."""
from __future__ import annotations

import argparse
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager, contextmanager
from datetime import datetime, timezone
from hashlib import file_digest, sha256
from html.parser import HTMLParser
import hmac
import http.client
import importlib.util
from ipaddress import IPv4Address
import json
import os
from pathlib import Path, PurePosixPath
import secrets
import shutil
import signal
import socket
import ssl
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import _thread
from threading import Event, Thread
import time
from urllib.error import HTTPError, URLError
from urllib.parse import unquote, urljoin, urlsplit
from urllib.request import HTTPSHandler, ProxyHandler, Request, build_opener
from uuid import uuid4
import webbrowser

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts import release_node_runtime
from scripts.release_support import (InstallLock, MANIFEST, ROOT, agent_payload, atomic_json, config, digest,
                                    environment, installation, manifest, native_runtime_policy, node_runtime_policy,
                                    python_path, python_prefix, run_installed, safe_relative, utf8_output)

_BACKEND_STARTUP_TIMINGS: dict[str, float] = {}


class _EntryAssetsParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__()
        self.references: list[str] = []

    def handle_starttag(self, tag: str, attributes: list[tuple[str, str | None]]) -> None:
        values = dict(attributes)
        if tag == "script" and values.get("src"):
            self.references.append(values["src"] or "")
        elif tag == "link" and values.get("rel") in {"stylesheet", "modulepreload"} and values.get("href"):
            self.references.append(values["href"] or "")


class ReadyPipe:
    """Dedicated parent-child readiness pipe authenticating PID, launch nonce and bound port."""

    def __init__(self, service: str, nonce: str, port: int, *, pipe_env: str, fd_env: str) -> None:
        self.service = service
        self.nonce = nonce
        self.port = port
        self.pipe_env = pipe_env
        self.fd_env = fd_env
        self.done = Event()
        self.verified = False
        self.payload: dict | None = None
        self.error: str | None = None
        self._closing = False
        self._pipe_name: str | None = None
        self._win_handle: int | None = None
        self._read_fd: int | None = None
        self._write_fd: int | None = None
        self._reader: Thread | None = None

        if os.name == "nt":
            import ctypes
            from ctypes import wintypes

            api = ctypes.WinDLL("kernel32", use_last_error=True)
            api.CreateNamedPipeW.argtypes = [
                wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.DWORD,
                wintypes.DWORD, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p,
            ]
            api.CreateNamedPipeW.restype = wintypes.HANDLE
            name = r"\\.\pipe\CableSimPro.Ready." + secrets.token_hex(24)
            # PIPE_ACCESS_INBOUND (0x1) | FILE_FLAG_FIRST_PIPE_INSTANCE (0x80000),
            # PIPE_REJECT_REMOTE_CLIENTS (0x8), nMaxInstances=1.
            handle = api.CreateNamedPipeW(name, 0x00000001 | 0x00080000, 0x00000008, 1, 4096, 4096, 0, None)
            invalid = wintypes.HANDLE(-1).value
            if not handle or handle == invalid:
                raise ctypes.WinError(ctypes.get_last_error())
            self._pipe_name = name
            self._win_handle = int(handle)
        else:
            read_fd, write_fd = os.pipe()
            self._read_fd = read_fd
            self._write_fd = write_fd

    @property
    def child_env(self) -> dict[str, str]:
        if os.name == "nt":
            assert self._pipe_name is not None
            return {self.pipe_env: self._pipe_name}
        assert self._write_fd is not None
        return {self.fd_env: str(self._write_fd)}

    @property
    def pass_fds(self) -> tuple[int, ...]:
        if os.name == "nt" or self._write_fd is None:
            return ()
        return (self._write_fd,)

    def start_reader(self, expected_pid: int, *, redirector_job=None) -> None:
        if self._write_fd is not None:
            try:
                os.close(self._write_fd)
            except OSError:
                pass
            self._write_fd = None

        def worker() -> None:
            try:
                raw, sender = self._read_raw(expected_pid, redirector_job)
                if self._closing and not raw:
                    return
                if not raw:
                    self.error = f"{self.service} 子进程未通过专用管道回报启动身份即关闭管道。"
                    return
                data = json.loads(raw.decode("utf-8").strip().splitlines()[0])
                if not isinstance(data, dict):
                    self.error = f"{self.service} 启动身份格式无效。"
                    return
                given_nonce = str(data.get("nonce", ""))
                if (data.get("service") != self.service
                        or data.get("pid") != sender
                        or data.get("port") != self.port
                        or not hmac.compare_digest(given_nonce.encode(), self.nonce.encode())):
                    self.error = f"{self.service} 启动身份核对不匹配（端口 {self.port}）。"
                    return
                self.payload = data
                self.verified = True
            except BaseException as exc:
                if not self._closing:
                    self.error = f"{self.service} 启动管道读取失败：{exc}"
            finally:
                self.done.set()

        self._reader = Thread(target=worker, name=f"cablesim-ready-pipe-{self.service}", daemon=True)
        self._reader.start()

    def _read_raw(self, expected_pid: int, redirector_job) -> tuple[bytes, int]:
        if os.name == "nt":
            import ctypes
            from ctypes import wintypes

            api = ctypes.WinDLL("kernel32", use_last_error=True)
            api.ConnectNamedPipe.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
            api.ConnectNamedPipe.restype = wintypes.BOOL
            api.GetNamedPipeClientProcessId.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.ULONG)]
            api.GetNamedPipeClientProcessId.restype = wintypes.BOOL
            api.ReadFile.argtypes = [
                wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p
            ]
            api.ReadFile.restype = wintypes.BOOL
            api.CloseHandle.argtypes = [wintypes.HANDLE]
            api.CloseHandle.restype = wintypes.BOOL

            handle = self._win_handle
            self._win_handle = None
            if not handle:
                return b"", expected_pid
            try:
                connected = bool(api.ConnectNamedPipe(wintypes.HANDLE(handle), None))
                if not connected and ctypes.get_last_error() != 535:  # ERROR_PIPE_CONNECTED
                    if self._closing:
                        return b"", expected_pid
                    raise ctypes.WinError(ctypes.get_last_error())
                if self._closing:
                    return b"", expected_pid
                client_pid = wintypes.ULONG(0)
                if not api.GetNamedPipeClientProcessId(wintypes.HANDLE(handle), ctypes.byref(client_pid)):
                    raise ctypes.WinError(ctypes.get_last_error())
                sender = int(client_pid.value)
                if sender != expected_pid and not process_in_job(api, sender, redirector_job):
                    raise RuntimeError(f"管道连接进程 PID {client_pid.value} 与子进程 PID {expected_pid} 不一致。")
                chunks = bytearray()
                buf = ctypes.create_string_buffer(4096)
                while len(chunks) < 16384:
                    read_count = wintypes.DWORD(0)
                    ok = api.ReadFile(wintypes.HANDLE(handle), buf, 4096, ctypes.byref(read_count), None)
                    if read_count.value:
                        chunks.extend(buf.raw[:read_count.value])
                        if b"\n" in chunks:
                            break
                    if not ok:
                        err = ctypes.get_last_error()
                        if err == 109:  # ERROR_BROKEN_PIPE (writer closed after write)
                            break
                        raise ctypes.WinError(err)
                    if read_count.value == 0:
                        break
                return bytes(chunks), sender
            finally:
                api.CloseHandle(wintypes.HANDLE(handle))
        else:
            fd = self._read_fd
            self._read_fd = None
            if fd is None:
                return b"", expected_pid
            try:
                chunks = bytearray()
                while len(chunks) < 16384:
                    block = os.read(fd, 4096)
                    if not block:
                        break
                    chunks.extend(block)
                    if b"\n" in chunks:
                        break
                return bytes(chunks), expected_pid
            finally:
                try:
                    os.close(fd)
                except OSError:
                    pass

    def close(self) -> None:
        self._closing = True
        if self._write_fd is not None:
            try:
                os.close(self._write_fd)
            except OSError:
                pass
            self._write_fd = None
        if os.name == "nt":
            if not self.done.is_set() and self._pipe_name:
                try:
                    with open(self._pipe_name, "wb"):
                        pass
                except OSError:
                    pass
            if self._win_handle is not None:
                import ctypes
                from ctypes import wintypes

                api = ctypes.WinDLL("kernel32", use_last_error=True)
                api.CloseHandle.argtypes = [wintypes.HANDLE]
                api.CloseHandle.restype = wintypes.BOOL
                api.CloseHandle(wintypes.HANDLE(self._win_handle))
                self._win_handle = None
        elif self._read_fd is not None:
            try:
                os.close(self._read_fd)
            except OSError:
                pass
            self._read_fd = None


def report_ready_to_parent(service: str, nonce: str, port: int, extra: dict | None = None) -> None:
    if not nonce:
        return
    payload = {"service": service, "nonce": nonce, "pid": os.getpid(), "port": port}
    if extra:
        payload.update(extra)
    encoded = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
    pipe_path = os.environ.get("CABLESIM_READY_PIPE", "").strip()
    fd_raw = os.environ.get("CABLESIM_READY_FD", "").strip()
    if pipe_path:
        with open(pipe_path, "wb") as stream:
            stream.write(encoded)
            stream.flush()
    elif fd_raw:
        fd = int(fd_raw)
        try:
            os.write(fd, encoded)
        finally:
            os.close(fd)


def process_in_job(api, pid: int, job) -> bool:
    if job is None:
        return False
    import ctypes
    from ctypes import wintypes

    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
    api.IsProcessInJob.restype = wintypes.BOOL
    process = api.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not process:
        return False
    try:
        member = wintypes.BOOL()
        return bool(api.IsProcessInJob(process, job, ctypes.byref(member)) and member.value)
    finally:
        api.CloseHandle(process)


def create_release_app():
    """Serve the built SPA; API paths and missing assets must retain their real 404."""
    t_import = time.perf_counter()
    from backend.main import create_app
    from starlette.exceptions import HTTPException
    from starlette.responses import JSONResponse
    from starlette.staticfiles import StaticFiles

    pending = Path(os.environ["CABLESIM_DB"]).resolve().parent / "release-pending.json"
    instance_nonce = os.environ.get("CABLESIM_RELEASE_INSTANCE_NONCE", "").strip()

    class StartupGate:
        """An uncommitted release cannot accept engineering writes before rollback ends."""

        def __init__(self, app):
            self.app = app

        async def __call__(self, scope, receive, send):
            path = scope.get("path", "")
            internal_gate = scope.get("method") == "POST" and path == "/internal/agent/sidecar-ready"
            health = scope.get("method") in {"GET", "HEAD"} and path in {"/api/health", "/api/release-info"}
            if scope["type"] == "http" and (path == "/api" or path.startswith("/api/")) and not health and not internal_gate:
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
    _BACKEND_STARTUP_TIMINGS["backend_import_ms"] = round((time.perf_counter() - t_import) * 1000, 1)

    original_lifespan = app.router.lifespan_context

    @asynccontextmanager
    async def timed_lifespan(target_app):
        t_db = time.perf_counter()
        async with original_lifespan(target_app) as state:
            _BACKEND_STARTUP_TIMINGS["db_init_ms"] = round((time.perf_counter() - t_db) * 1000, 1)
            yield state

    app.router.lifespan_context = timed_lifespan
    app.add_middleware(StartupGate)
    app.router.routes = [route for route in app.routes if getattr(route, "path", None) != "/"]

    @app.get("/api/release-info", response_model=dict[str, str])
    def release_info():
        headers = {"X-CableSim-Instance-Nonce": instance_nonce} if instance_nonce else None
        return JSONResponse({"build_id": value["build_id"], "git_commit": value["git_commit"]}, headers=headers)

    # create_app already installs an unknown-API catch-all. Keep this appended
    # release endpoint before it rather than accidentally returning its 404.
    route = app.router.routes.pop()
    position = next(index for index, item in enumerate(app.router.routes)
                    if getattr(item, "path", None) == "/api/{path:path}")
    app.router.routes.insert(position, route)
    app.mount("/", Frontend(directory=str(ROOT / "frontend/dist"), html=True), name="frontend")
    return app


def bind_exclusive_server_socket(host: str, port: int) -> socket.socket:
    """Bind the actual listening socket exclusively before handing it to Uvicorn."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    listener = socket.socket(family, socket.SOCK_STREAM)
    try:
        if os.name == "nt":
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        else:
            listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((host, port))
        listener.listen(2048)
        listener.set_inheritable(False)
        return listener
    except BaseException:
        listener.close()
        raise


def write_agent_certificate(directory: Path) -> tuple[Path, Path]:
    """Issue a short-lived loopback certificate pinned by this launch only."""
    from datetime import timedelta
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import ec

    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "CableSimPro loopback")])
    now = datetime.now(timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(now - timedelta(minutes=5))
            .not_valid_after(now + timedelta(days=7))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(IPv4Address("127.0.0.1"))]), critical=False)
            .sign(key, hashes.SHA256()))
    cert_path, key_path = directory / "loopback.pem", directory / "loopback-key.pem"
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                           serialization.NoEncryption()))
    return cert_path, key_path


def serve_backend_child(host: str, port: int) -> int:
    """Run Uvicorn on an exclusively bound socket and report launch nonce over the parent pipe."""
    import uvicorn

    nonce = os.environ.get("CABLESIM_RELEASE_INSTANCE_NONCE", "").strip()
    listener = bind_exclusive_server_socket(host, port)
    actual_port = int(listener.getsockname()[1])
    certificate = os.environ.get("CABLESIM_AGENT_TLS_CERT")
    private_listener = bind_exclusive_server_socket("127.0.0.1", 0) if certificate else None

    class _OwnedServer(uvicorn.Server):
        async def startup(self, sockets=None):
            await super().startup(sockets)
            if not self.started:
                return
            report = {"timings": dict(_BACKEND_STARTUP_TIMINGS)}
            if private_listener is not None:
                context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                context.load_cert_chain(certificate, os.environ["CABLESIM_AGENT_TLS_KEY"])
                loop = asyncio.get_running_loop()
                def protocol():
                    return self.config.http_protocol_class(config=self.config, server_state=self.server_state,
                                                           app_state=self.lifespan.state, _loop=loop)
                server = await loop.create_server(protocol, sock=private_listener, ssl=context)
                self.servers.append(server)
                report["agent_tls_port"] = private_listener.getsockname()[1]
            report_ready_to_parent("backend", nonce, actual_port, report)

    try:
        server = _OwnedServer(uvicorn.Config(create_release_app, factory=True, host=host, port=actual_port,
                                             proxy_headers=False))
        server.run(sockets=[listener])
        return 0
    finally:
        if private_listener is not None:
            private_listener.close()
        try:
            listener.close()
        except OSError:
            pass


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


def _copy_and_verify_stream(source: Path, target: Path, expected: dict | None, label: str) -> None:
    """Copy source to an atomic temporary sibling while computing SHA-256 in one pass."""
    if source.is_symlink() or not source.is_file():
        raise RuntimeError("随包预置种子库缺失或摘要不一致：" + label)
    target.parent.mkdir(parents=True, exist_ok=True)
    partial = target.with_name(target.name + "." + uuid4().hex + ".partial")
    hasher = sha256()
    size = 0
    try:
        with source.open("rb") as src_stream, partial.open("xb") as dst_stream:
            while chunk := src_stream.read(1024 * 1024):
                hasher.update(chunk)
                size += len(chunk)
                dst_stream.write(chunk)
            dst_stream.flush()
            os.fsync(dst_stream.fileno())
        if expected is not None and (size != expected["size_bytes"] or hasher.hexdigest() != expected["sha256"]):
            raise RuntimeError("随包预置种子库缺失或摘要不一致：" + label)
        os.replace(partial, target)
    finally:
        partial.unlink(missing_ok=True)


def _verify_file_entry(resolved_root: Path, root: Path, name: str, record: dict, *, error_prefix: str) -> None:
    path = root / safe_relative(name)
    if resolved_root not in path.resolve().parents or path.is_symlink() or not path.is_file():
        raise RuntimeError(error_prefix + name)
    if path.stat().st_size != record["size_bytes"]:
        raise RuntimeError(error_prefix + name)
    with path.open("rb") as stream:
        actual = file_digest(stream, "sha256").hexdigest()
    if actual != record["sha256"]:
        raise RuntimeError(error_prefix + name)


def install_prebuilt_seed(app_root: Path, directory: Path, *, bundle: dict | None = None) -> bool:
    """Copy a build-time preseeded engineering DB while hashing in a single streaming pass."""
    seed_root = app_root / "seed"
    source_db = seed_root / "engineering.sqlite"
    source_marker = seed_root / "engineering.seed.json"
    seed_entries: dict[str, dict] = {}
    if bundle is not None or (app_root / MANIFEST).is_file():
        loaded = bundle if bundle is not None else manifest(app_root, check_files=False)
        seed_entries = {name: record for name, record in loaded["files"].items() if name.startswith("seed/")}
    actual = set()
    for item in seed_root.rglob("*"):
        if item.is_symlink() or (hasattr(item, "is_junction") and item.is_junction()):
            raise RuntimeError("发行种子目录不能包含链接：" + str(item))
        if item.is_file():
            actual.add(item.relative_to(app_root).as_posix())
    if actual != seed_entries.keys() or seed_root.is_symlink():
        raise RuntimeError(f"发行种子文件与清单不一致：缺失 {sorted(seed_entries.keys() - actual)}，"
                           f"未声明 {sorted(actual - seed_entries.keys())}")
    if not seed_entries:
        return False
    if not source_db.is_file() or not source_marker.is_file():
        raise RuntimeError("发行清单未声明随包预置种子库文件。")

    resolved_app = app_root.resolve()
    from backend.kernel.database_ops import validate
    database = directory / "engineering.sqlite"
    with database_owner(database):
        if database.exists():
            for name, record in seed_entries.items():
                _verify_file_entry(resolved_app, app_root, name, record, error_prefix="随包预置种子库缺失或摘要不一致：")
            return True

        with TemporaryDirectory(prefix="seed-", dir=directory) as scratch:
            staging = Path(scratch)
            assets = []
            for name, record in sorted(seed_entries.items()):
                relative = safe_relative(name).relative_to("seed")
                if len(relative.parts) > 1 and relative.parts[0] in {"library", "datasets"}:
                    assets.append(relative)
                elif relative.as_posix() not in {"engineering.sqlite", "engineering.seed.json"}:
                    raise RuntimeError("发行种子文件用途无效：" + name)
                source = app_root / name
                if resolved_app not in source.resolve().parents:
                    raise RuntimeError("发行种子文件超出安装目录：" + name)
                _copy_and_verify_stream(source, staging / relative, record, name)
            validate(staging / database.name)
            marker = staging / source_marker.name
            marker_data = json.loads(marker.read_text("utf-8"))
            marker_data.update(database=str(database), complete=True)
            atomic_json(marker, marker_data)
            for relative in assets:
                target = directory / relative
                target.parent.mkdir(parents=True, exist_ok=True)
                os.replace(staging / relative, target)
            os.replace(marker, database.with_suffix(".seed.json"))
            os.replace(staging / database.name, database)
    print("已加载预置发布工程示例：" + str(database), flush=True)
    return True


def initialize_examples(directory: Path, settings: dict, *, bundle: dict | None = None) -> None:
    database = directory / "engineering.sqlite"
    # seed_release deliberately replaces changed demo identities. That behavior
    # remains unchanged for run_demo, and is NEVER applied to an existing product DB.
    if database.exists() or not settings["initialization"]["seed_examples"]:
        return
    if install_prebuilt_seed(ROOT, directory, bundle=bundle):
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


def spawn(command: list[str], *, cwd: Path, env: dict, pass_fds: tuple[int, ...] = ()) -> subprocess.Popen:
    if os.name == "nt":
        options: dict = {"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP}
    else:
        options = {"start_new_session": True}
        if pass_fds:
            options["pass_fds"] = pass_fds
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


def verify_entry_assets(opener, base_url: str, html_bytes: bytes, bundle: dict) -> None:
    """Verify the actual JS and CSS referenced by index.html over HTTP before declaring ready."""
    parser = _EntryAssetsParser()
    parser.feed(html_bytes.decode("utf-8", errors="strict"))
    allowed_types = {
        ".js": {"text/javascript", "application/javascript"},
        ".mjs": {"text/javascript", "application/javascript"},
        ".css": {"text/css"},
    }
    manifest_files = bundle.get("files") if isinstance(bundle.get("files"), dict) else {}
    checked_paths: list[str] = []
    base_netloc = urlsplit(base_url).netloc

    for reference in dict.fromkeys(parser.references):
        resolved = urlsplit(urljoin(base_url + "/", reference))
        if (resolved.scheme, resolved.netloc) != ("http", base_netloc):
            raise RuntimeError("前端入口引用了外部资源：" + reference)
        suffix = PurePosixPath(resolved.path).suffix.lower()
        if suffix not in allowed_types:
            continue
        req_path = resolved.path + ("?" + resolved.query if resolved.query else "")
        checked_paths.append(resolved.path)
        relative = "frontend/dist/" + unquote(resolved.path).lstrip("/")
        expected = manifest_files.get(relative)
        if bundle.get("includes_prebuilt_frontend") and expected is None:
            raise RuntimeError("前端入口资源未在发行清单中声明：" + relative)
        with opener.open(base_url + req_path, timeout=2) as response:
            media_type = response.headers.get_content_type().lower()
            if response.status != 200 or media_type not in allowed_types[suffix]:
                raise RuntimeError(f"前端入口资源不可用或类型错误：{req_path} ({media_type})")
            raw = response.read()
        if not raw:
            raise RuntimeError("前端入口资源为空：" + req_path)
        if expected is not None and (len(raw) != expected["size_bytes"] or sha256(raw).hexdigest() != expected["sha256"]):
            raise RuntimeError("前端入口资源与发行清单摘要不一致：" + relative)

    if bundle.get("includes_prebuilt_frontend"):
        if not any(path.lower().endswith((".js", ".mjs")) for path in checked_paths):
            raise RuntimeError("前端入口 HTML 缺少主脚本引用。")
        if not any(path.lower().endswith(".css") for path in checked_paths):
            raise RuntimeError("前端入口 HTML 缺少主样式引用。")
    elif not checked_paths:
        # Synthetic minimal test bundles may omit <script> tags in index.html; still verify declared dist JS/CSS.
        for name, expected in manifest_files.items():
            if not name.startswith("frontend/dist/") or not name.lower().endswith((".js", ".mjs", ".css")):
                continue
            suffix = PurePosixPath(name).suffix.lower()
            rel_url = "/" + name.removeprefix("frontend/dist/")
            with opener.open(base_url + rel_url, timeout=2) as response:
                media_type = response.headers.get_content_type().lower()
                raw = response.read()
            if (response.status != 200 or media_type not in allowed_types[suffix]
                    or len(raw) != expected["size_bytes"] or sha256(raw).hexdigest() != expected["sha256"]):
                raise RuntimeError("前端静态资源缺失或摘要不一致：" + name)


def verify_sidecar_http_nonce(opener, port: int, expected_nonce: str) -> bool:
    """Confirm TCP listener identity on 8111 without sending the shared sidecar token."""
    request = Request(f"https://127.0.0.1:{port}/api/ready")
    try:
        with opener.open(request, timeout=2) as response:
            if response.status != 200:
                return False
            payload = json.load(response)
    except (HTTPError, URLError, TimeoutError, OSError, ValueError):
        return False
    given = str(payload.get("nonce", "")) if isinstance(payload, dict) else ""
    return bool(given) and hmac.compare_digest(given.encode(), expected_nonce.encode())


def notify_sidecar_gate(port: int, context: ssl.SSLContext, credential: str, state: str) -> None:
    """Update the gate over a connection authenticated before sending the private credential."""
    connection = http.client.HTTPSConnection("127.0.0.1", port, context=context, timeout=3)
    try:
        connection.request("POST", "/internal/agent/sidecar-ready", json.dumps({"state": state}),
                           {"Content-Type": "application/json", "X-CableSim-Gate-Token": credential})
        response = connection.getresponse()
        if response.status != 200:
            raise RuntimeError(f"更新边车代理门禁失败（HTTP {response.status}）。")
    finally:
        connection.close()


def serve(settings: dict, bundle: dict, no_browser: bool, *, stop_on_stdin_eof: bool = False,
          on_healthy=None, pre_timings: dict | None = None) -> int:
    directory = settings["data_dir"]
    server = settings["server"]
    timings: dict[str, float | bool] = dict(pre_timings or {})
    existing_db = (directory / "engineering.sqlite").is_file()
    timings["existing_database"] = existing_db

    env = environment(settings, ROOT)
    link = agent_link(settings, env, ROOT)
    backend_nonce = secrets.token_urlsafe(32)
    gate_token = secrets.token_urlsafe(32) if link else ""
    backend_pipe = ReadyPipe(
        "backend", backend_nonce, server["port"],
        pipe_env="CABLESIM_READY_PIPE", fd_env="CABLESIM_READY_FD",
    )
    sidecar_nonce = secrets.token_urlsafe(32) if link else ""
    sidecar_pipe = (
        ReadyPipe("agent", sidecar_nonce, link["port"], pipe_env="FUSION_READY_PIPE", fd_env="FUSION_READY_FD")
        if link else None
    )

    # The launcher and every process it starts except the platform inherit `env`; the link token is made for the
    # platform and the sidecar alone, so it never enters `env` or this process's environment.
    backend_env = {
        **env,
        **(link["backend_env"] if link else {}),
        "CABLESIM_RELEASE_INSTANCE_NONCE": backend_nonce,
        **({"CABLESIM_AGENT_SIDECAR_GATE": "1", "CABLESIM_AGENT_GATE_TOKEN": gate_token,
            "CABLESIM_AGENT_SIDECAR_URL": f"https://127.0.0.1:{link['port']}"} if link else {}),
        **backend_pipe.child_env,
    }
    os.environ.update(env)
    own_windows_tree()
    try:
        check_server_port(server["host"], server["port"])
        if link:
            try:
                check_server_port("127.0.0.1", link["port"])
            except OSError as error:
                raise RuntimeError(f"Agent 边车端口 {link['port']} 已被占用：请先停止占用它的程序，或在 release.toml 的 [agent] "
                                   "里改 port，或设 enabled = false（其余功能不受影响）。") from error
    except BaseException:
        backend_pipe.close()
        if sidecar_pipe is not None:
            sidecar_pipe.close()
        raise

    recover_pending(directory)
    pending = prepare_upgrade(directory, bundle)
    processes = []
    healthy = False
    certificate_files = None
    previous_handlers = {}

    def interrupted(_signum, _frame):
        raise KeyboardInterrupt

    for signum in (signal.SIGINT, signal.SIGTERM, *((signal.SIGBREAK,) if os.name == "nt" else ())):
        previous_handlers[signum] = signal.signal(signum, interrupted)
    if stop_on_stdin_eof:
        watch_stdin_eof()
    try:
        t_seed = time.perf_counter()
        initialize_examples(directory, settings, bundle=bundle)
        timings["seed_copy_ms"] = round((time.perf_counter() - t_seed) * 1000, 1)

        url = f"http://{connect_host(server['host'])}:{server['port']}"
        opener = build_opener(ProxyHandler({}))
        if link:
            runtime = directory / "runtime"
            runtime.mkdir(parents=True, exist_ok=True)
            certificate_files = TemporaryDirectory(prefix="agent-tls-", dir=runtime)
            cert, key = write_agent_certificate(Path(certificate_files.name))
            backend_env.update(CABLESIM_AGENT_TLS_CERT=str(cert), CABLESIM_AGENT_TLS_KEY=str(key))
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            tls.load_verify_locations(cafile=str(cert))
            sidecar_opener = build_opener(ProxyHandler({}), HTTPSHandler(context=tls))

        backend_env.pop("PYTHONDONTWRITEBYTECODE", None)
        process = spawn(
            [str(python_path(ROOT)), "-X", f"pycache_prefix={directory / 'runtime/pycache'}",
             str(ROOT / "scripts/run_release.py"),
             "--serve-backend", "--host", server["host"], "--port", str(server["port"])],
            cwd=ROOT, env=backend_env, pass_fds=backend_pipe.pass_fds,
        )
        processes.append((process, True, "CableSimPro"))
        redirector_job = _windows_job if os.name == "nt" and python_prefix(ROOT).name == ".venv" else None
        backend_pipe.start_reader(process.pid, redirector_job=redirector_job)
        processes.extend(companions(settings, env))

        deadline = time.monotonic() + server["startup_timeout_seconds"]
        ready = False
        last_check_error: str | None = None
        while time.monotonic() < deadline:
            failed = next((name for child, required, name in processes if required and child.poll() is not None), None)
            if failed:
                detail = f"（{backend_pipe.error}）" if backend_pipe.error else ""
                raise RuntimeError("必需进程在健康检查前退出：" + failed + detail)
            if backend_pipe.done.is_set() and not backend_pipe.verified:
                raise RuntimeError("主服务端口归属核验失败：" + (backend_pipe.error or "未知管道错误"))
            if backend_pipe.verified:
                try:
                    with opener.open(url + "/api/health", timeout=1) as response:
                        ok = json.load(response).get("status") == "ok"
                    with opener.open(url + "/api/release-info", timeout=1) as response:
                        header_nonce = response.headers.get("X-CableSim-Instance-Nonce", "").strip()
                        info = json.load(response)
                    if not hmac.compare_digest(header_nonce.encode(), backend_nonce.encode()):
                        raise RuntimeError(f"端口 {server['port']} 响应的启动身份与当前子进程不一致，拒绝激活升级。")
                    ok = ok and info.get("build_id") == bundle["build_id"]
                    with opener.open(url + "/", timeout=1) as response:
                        html_bytes = response.read()
                        ok = ok and response.status == 200 and b'id="root"' in html_bytes
                    if ok:
                        verify_entry_assets(opener, url, html_bytes, bundle)
                        ready = True
                        break
                except RuntimeError:
                    raise
                except (URLError, TimeoutError, OSError, ValueError) as exc:
                    last_check_error = str(exc)
            time.sleep(.05)
        if not ready:
            extra = f"（{last_check_error}）" if last_check_error else ""
            raise RuntimeError("发行服务未在配置时间内通过端口归属、API 与前端入口资源检查。" + extra)

        if isinstance(backend_pipe.payload, dict) and isinstance(backend_pipe.payload.get("timings"), dict):
            timings.update(backend_pipe.payload["timings"])
        activate(directory, bundle, pending)
        if on_healthy is not None:
            on_healthy()
        healthy = True

        print(json.dumps({"status": "ready", "url": url + "/", "build_id": bundle["build_id"],
                          "data_dir": str(directory), "timings": timings,
                          **({"agent": {"enabled": True, "port": link["port"]}} if link else {})},
                         ensure_ascii=False), flush=True)

        sidecar = None
        agent_state = "starting"
        if link and sidecar_pipe is not None:
            tls_port = backend_pipe.payload["agent_tls_port"]
            print(f"主服务就绪管道已核验（PID {backend_pipe.payload['pid']}）。", flush=True)
            sidecar_env = {
                **link["env"], **sidecar_pipe.child_env, "FUSION_LAUNCH_NONCE": sidecar_nonce,
                "FUSION_BACKEND_URL": f"https://127.0.0.1:{tls_port}",
                "FUSION_TLS_CERT": str(cert), "FUSION_TLS_KEY": str(key),
            }
            try:
                sidecar = spawn(link["command"], cwd=link["cwd"], env=sidecar_env, pass_fds=sidecar_pipe.pass_fds)
                processes.append((sidecar, False, "Agent"))
                sidecar_pipe.start_reader(sidecar.pid)
            except OSError as error:
                notify_sidecar_gate(tls_port, tls, gate_token, "failed")
                print(f"Agent 边车未能启动：{error}", file=sys.stderr, flush=True)
        if server["open_browser"] and not no_browser:
            webbrowser.open(url + "/")
        reported = set()
        agent_until = time.monotonic() + 90
        while True:
            if sidecar is not None and agent_state != "failed" and process.poll() is None:
                next_state = agent_state
                if sidecar.poll() is not None:
                    next_state = "failed"
                elif agent_state == "starting":
                    if sidecar_pipe.done.is_set():
                        next_state = ("ready" if sidecar_pipe.verified and verify_sidecar_http_nonce(
                            sidecar_opener, link["port"], sidecar_nonce) else "failed")
                    elif time.monotonic() >= agent_until:
                        next_state = "failed"
                if next_state != agent_state:
                    try:
                        notify_sidecar_gate(tls_port, tls, gate_token, next_state)
                    except (OSError, RuntimeError, http.client.HTTPException) as error:
                        print(f"更新 Agent 门禁失败：{error}", file=sys.stderr, flush=True)
                        next_state = "failed"
                    agent_state = next_state
                    if agent_state == "ready":
                        print(f"Agent 对话服务已就绪，启动管道已核验（PID {sidecar.pid}）。", flush=True)
                    else:
                        stop_process(sidecar)
                        print(f"Agent 对话服务不可用：{sidecar_pipe.error or '进程已退出或身份核验失败'}。",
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
        backend_pipe.close()
        if sidecar_pipe is not None:
            sidecar_pipe.close()
        for child, _, _ in reversed(processes):
            stop_process(child)
        if certificate_files is not None:
            certificate_files.cleanup()
        # Only pre-health startup may roll back. After healthy, the app can
        # accept user writes and must never discard them because a process exits.
        if not healthy and pending:
            recover_pending(directory)
        for signum, handler in previous_handlers.items():
            signal.signal(signum, handler)


_JUNCTION_TAG = getattr(stat, "IO_REPARSE_TAG_MOUNT_POINT", 0)


def _is_reparse_link(entry: os.DirEntry[str], info: os.stat_result | None = None) -> bool:
    if entry.is_symlink():
        return True
    if _JUNCTION_TAG:
        st = info if info is not None else entry.stat(follow_symlinks=False)
        if getattr(st, "st_reparse_tag", 0) == _JUNCTION_TAG:
            return True
    return False


def verify_in_place_payload(root: Path, *, bundle: dict | None = None,
                            skip_prefixes: tuple[str, ...] = ()) -> dict:
    """Verify the complete manifest payload (backend, site-packages, frontend JS/CSS/WASM, agent) before writing a receipt."""
    loaded = bundle if bundle is not None else manifest(root, check_files=False)
    files = loaded["files"]
    target_records: dict[str, dict] = {}
    needed_dirs: set[str] = set()
    for name, record in files.items():
        if skip_prefixes and name.startswith(skip_prefixes):
            continue
        rel = safe_relative(name)
        if rel.as_posix() != name:
            raise RuntimeError("发行文件缺失或摘要不一致：" + name)
        target_records[name] = record
        parent = rel.parent
        while parent != Path("."):
            parent_posix = parent.as_posix()
            if parent_posix in needed_dirs:
                break
            needed_dirs.add(parent_posix)
            parent = parent.parent

    if not target_records:
        return loaded
    if (not root.exists() or root.is_symlink()
            or (hasattr(root, "is_junction") and root.is_junction())
            or not root.is_dir()):
        raise RuntimeError("发行文件缺失或摘要不一致：" + next(iter(target_records)))

    resolved_root = str(root.resolve())
    large_files: list[tuple[str, str, str]] = []
    small_files: list[tuple[str, str, str]] = []
    seen: set[str] = set()
    stack: list[tuple[str, str]] = [(resolved_root, "")]
    while stack:
        dir_fs, dir_rel = stack.pop()
        try:
            scanner = os.scandir(dir_fs)
        except OSError as exc:
            prefix = (dir_rel + "/") if dir_rel else ""
            missing = next((n for n in target_records if n.startswith(prefix)), next(iter(target_records)))
            raise RuntimeError("发行文件缺失或摘要不一致：" + missing) from exc
        with scanner as entries:
            for entry in entries:
                child_rel = f"{dir_rel}/{entry.name}" if dir_rel else entry.name
                record = target_records.get(child_rel)
                if record is not None:
                    st = entry.stat(follow_symlinks=False)
                    if (_is_reparse_link(entry, st)
                            or not entry.is_file(follow_symlinks=False)
                            or st.st_size != record["size_bytes"]):
                        raise RuntimeError("发行文件缺失或摘要不一致：" + child_rel)
                    seen.add(child_rel)
                    work_item = (child_rel, entry.path, record["sha256"])
                    if st.st_size >= 1024 * 1024:
                        large_files.append(work_item)
                    else:
                        small_files.append(work_item)
                elif child_rel in needed_dirs:
                    if _is_reparse_link(entry) or not entry.is_dir(follow_symlinks=False):
                        prefix = child_rel + "/"
                        missing = next((n for n in target_records if n.startswith(prefix)), child_rel)
                        raise RuntimeError("发行文件缺失或摘要不一致：" + missing)
                    stack.append((entry.path, child_rel))

    if len(seen) != len(target_records):
        missing = next(n for n in target_records if n not in seen)
        raise RuntimeError("发行文件缺失或摘要不一致：" + missing)

    def hash_one(item: tuple[str, str, str]) -> None:
        rel_name, fs_path, expected_sha = item
        with open(fs_path, "rb") as stream:
            actual = file_digest(stream, "sha256").hexdigest()
        if actual != expected_sha:
            raise RuntimeError("发行文件缺失或摘要不一致：" + rel_name)

    total = len(large_files) + len(small_files)
    workers = min(8, max(2, os.cpu_count() or 4))
    if total <= 32:
        for entry_item in large_files:
            hash_one(entry_item)
        for entry_item in small_files:
            hash_one(entry_item)
    else:
        with ThreadPoolExecutor(max_workers=workers, thread_name_prefix="release-verify") as pool:
            large_futures = [pool.submit(hash_one, item) for item in large_files]
            if small_files:
                for _ in pool.map(hash_one, small_files, chunksize=128):
                    pass
            for future in large_futures:
                future.result()
    return loaded


def main() -> int:
    utf8_output()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--no-browser", action="store_true")
    parser.add_argument("--in-place", action="store_true",
                        help="Run a preinstalled release directly from its extracted directory")
    parser.add_argument("--stop-on-stdin-eof", action="store_true",
                        help="Stop cleanly when the parent desktop launcher closes stdin")
    parser.add_argument("--rollback", action="store_true", help="Restore the previous release and its pre-upgrade database snapshot")
    parser.add_argument("--serve-backend", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--host", type=str, default="127.0.0.1", help=argparse.SUPPRESS)
    parser.add_argument("--port", type=int, default=8100, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.serve_backend:
        return serve_backend_child(args.host, args.port)
    if args.config is None:
        parser.error("the following arguments are required: --config")
    settings = config(args.config)
    if args.in_place:
        if args.rollback:
            raise RuntimeError("原地桌面启动模式不支持程序目录回退；请使用 workspace_db.py 恢复数据库快照。")
        if settings["data_dir"] == ROOT or ROOT in settings["data_dir"].parents:
            raise RuntimeError("data_dir 必须位于程序目录之外，以便升级时保留工程数据。")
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
        native_runtime_policy(ROOT)
        with InstallLock(settings["data_dir"] / "release.lock"):
            t_verify = time.perf_counter()
            header = manifest(ROOT, check_files=False)
            stamp = settings["data_dir"] / "installations" / (header["build_id"] + ".json")
            manifest_sha = digest(ROOT / MANIFEST)
            verified = False
            if stamp.is_file():
                try:
                    saved = json.loads(stamp.read_text("utf-8"))
                    verified = (saved.get("build_id") == header["build_id"]
                                and saved.get("app_dir") == str(ROOT.resolve())
                                and saved.get("manifest_sha256") == manifest_sha
                                and saved.get("complete_payload_verified") is True)
                except (OSError, ValueError):
                    verified = False
            will_seed = (not (settings["data_dir"] / "engineering.sqlite").exists()
                         and bool(settings["initialization"]["seed_examples"])
                         and (ROOT / "seed/engineering.sqlite").is_file()
                         and (ROOT / "seed/engineering.seed.json").is_file())
            if not verified:
                # Seed files are hashed in a single streaming pass during copy when will_seed is True.
                verify_in_place_payload(ROOT, bundle=header, skip_prefixes=("seed/",) if will_seed else ())
            manifest_verify_ms = round((time.perf_counter() - t_verify) * 1000, 1)

            def write_verified_receipt() -> None:
                if not verified:
                    atomic_json(stamp, {"build_id": header["build_id"], "app_dir": str(ROOT.resolve()),
                                        "manifest_sha256": manifest_sha, "in_place": True,
                                        "complete_payload_verified": True,
                                        "preinstalled": bool(header.get("preinstalled"))})

            return serve(settings, header, args.no_browser, stop_on_stdin_eof=args.stop_on_stdin_eof,
                         on_healthy=write_verified_receipt,
                         pre_timings={"manifest_cached": verified, "manifest_verify_ms": manifest_verify_ms})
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
