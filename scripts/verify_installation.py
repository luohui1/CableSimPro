"""Install an actual release archive, exercise its HTTP API and retain evidence.

Run this gate inside the CI operating system's network isolation. It never adds
engineering inputs, approves records, or imports a development database. Every
export consumes the installed release seed and real saved calculation runs.
"""
from __future__ import annotations

import argparse
from contextlib import ExitStack, contextmanager, nullcontext
import csv
from hashlib import file_digest, sha256
from html.parser import HTMLParser
import importlib.util
import io
import csv
import json
import os
from pathlib import Path, PurePosixPath
import signal
import shutil
import socket
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlencode, urljoin, urlsplit
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4
import zipfile

if __package__:
    from .verify_agent import listening_addresses, verify_agent
    from .verify_formal_batch import verify_formal_batches
    from .verify_formal_delivery import verify_formal_exports
    from .release_runtime_verification import (assert_no_system_interpreters, base_python, bundled_node,
                                               desktop_public_command, preinstalled_runtime_identity,
                                               public_command, runtime_identity)
else:
    from verify_agent import listening_addresses, verify_agent
    from verify_formal_batch import verify_formal_batches
    from verify_formal_delivery import verify_formal_exports
    from release_runtime_verification import (assert_no_system_interpreters, base_python, bundled_node,
                                              desktop_public_command, preinstalled_runtime_identity,
                                              public_command, runtime_identity)


PROBE_ADDRESSES = ("1.1.1.1", "8.8.8.8", "2606:4700:4700::1111")


def require(condition: bool, message: str) -> None:
    if not condition:
        raise RuntimeError(message)


def extract_release(archive: Path, destination: Path) -> Path:
    """Reject traversal and links before extracting an externally built bundle."""
    with zipfile.ZipFile(archive) as bundle:
        for entry in bundle.infolist():
            path = PurePosixPath(entry.filename)
            require(not path.is_absolute() and ".." not in path.parts
                    and "\\" not in entry.filename and ":" not in entry.filename,
                    "发行包包含不安全的路径：" + entry.filename)
            require(not stat.S_ISLNK(entry.external_attr >> 16), "发行包不允许符号链接。")
        bundle.extractall(destination)
    root = destination / "CableSimPro"
    require((root / "scripts/install_release.py").is_file(), "发行包缺少安装入口。")
    require((root / "frontend/dist/index.html").is_file(), "发行包缺少已构建的前端。")
    return root


def offline_probe(*, require_blocked: bool = True) -> list[dict]:
    """Actual sockets complement, but do not replace, the CI OS enforcement."""
    observations = []
    for address in PROBE_ADDRESSES:
        try:
            with socket.create_connection((address, 443), timeout=2):
                connected = True
        except OSError as error:
            connected = False
            reason = type(error).__name__
        observations.append({"address": address, "port": 443, "connected": connected,
                             "result": "外网连接成功" if connected else reason})
    if require_blocked:
        require(not any(item["connected"] for item in observations), "外网仍可连接，拒绝声称离线验证通过。")
    return observations


def installed_offline_probe(interpreter: Path, environment: dict, *, require_blocked: bool = True) -> list[dict]:
    """Exercise the installed interpreter as well as the gate's own Python."""
    script = """import json, socket
observations = []
for address in """ + repr(PROBE_ADDRESSES) + """:
    try:
        with socket.create_connection((address, 443), timeout=2):
            connected, result = True, 'connected'
    except OSError as error:
        connected, result = False, type(error).__name__
    observations.append({'address': address, 'port': 443, 'connected': connected, 'result': result})
print(json.dumps(observations))
"""
    response = subprocess.run([str(interpreter), "-c", script], env=environment,
                              capture_output=True, text=True, encoding="utf-8", check=True, timeout=15)
    observations = json.loads(response.stdout)
    require(len(observations) == len(PROBE_ADDRESSES)
            and (not require_blocked or not any(item["connected"] for item in observations)),
            "已安装 Python 仍可连接外网，离线验证失败。")
    return observations


def loopback_probe(interpreter: Path, environment: dict) -> dict:
    """Exchange real bytes between the gate and the declared child Python."""
    script = """import json, socket, sys
with socket.create_connection(('127.0.0.1', int(sys.argv[1])), timeout=5) as client:
    client.sendall(b'cablesim-preflight')
    if client.makefile('rb').read(len(b'loopback-verified')) != b'loopback-verified':
        raise RuntimeError('Loopback response did not match the request.')
print(json.dumps({'python_executable': sys.executable, 'address': '127.0.0.1', 'round_trip': True}))
"""
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(10)
        process = subprocess.Popen([str(interpreter), "-c", script, str(listener.getsockname()[1])],
                                   env=environment, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, encoding="utf-8", start_new_session=os.name != "nt",
                                   creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0)
        try:
            with listener.accept()[0] as connection:
                connection.settimeout(5)
                require(connection.makefile("rb").read(len(b"cablesim-preflight")) == b"cablesim-preflight",
                        "本机回环探测未收到预期数据。")
                connection.sendall(b"loopback-verified")
            stdout, stderr = process.communicate(timeout=10)
            require(process.returncode == 0, "本机回环探测子进程失败：" + stderr[-1800:])
            observation = json.loads(stdout)
            require(Path(observation["python_executable"]).absolute() == interpreter.absolute()
                    and observation.get("round_trip") is True, "回环探测未使用声明的 Python。")
            return observation
        except Exception as error:
            stop_process(process)
            _stdout, stderr = process.communicate(timeout=5)
            raise RuntimeError(f"双 Python 回环通信失败：{error}；子进程：{stderr[-1800:]}") from error
        finally:
            stop_process(process)


def linux_graphics_probe(interpreter: Path, configuration: Path, installed: Path, inherited: dict) -> dict:
    """Observe the CAD loader under the installed launcher's exact environment."""
    require(sys.platform == "linux", "Linux 图形运行库验收只能在 Linux 执行。")
    metadata = json.loads((installed / "runtime/native-manifest.json").read_text("utf-8"))
    require(metadata.get("format") == "cablesim.native-runtime/1" and metadata.get("libraries"),
            "发行包缺少原生运行库清单。")
    probe = """import ctypes, json, os, platform, sys
from pathlib import Path
import cadquery
ctypes.CDLL('libGL.so.1')
ctypes.CDLL('libXrender.so.1')
libraries = set()
for line in Path('/proc/self/maps').read_text().splitlines():
    fields = line.split(None, 5)
    if len(fields) == 6 and fields[5].startswith('/'):
        path = Path(fields[5]).resolve()
        if '.so' in path.name:
            libraries.add(path)
print(json.dumps({'cadquery_version': cadquery.__version__, 'python_executable': sys.executable,
    'plugin_python': sys.argv[1], 'glibc': platform.libc_ver(),
    'library_search_path': os.environ.get('LD_LIBRARY_PATH'),
    'mapped_libraries': [str(path) for path in sorted(libraries)]}))
"""
    # LD_LIBRARY_PATH is interpreted by the loader when a process starts. Use
    # the shipped environment builder and exec, rather than assigning it late
    # inside an already running CAD process or relying on runner system libs.
    bootstrap = """import os, sys
from pathlib import Path
sys.path.insert(0, sys.argv[1])
from scripts.release_support import config, environment
settings = environment(config(Path(sys.argv[2])), Path(sys.argv[1]))
plugin_python = settings['CABLESIM_PLUGIN_PYTHON']
os.environ.update(settings)
from backend.plugin_host.executor import minimal_environment
worker_environment = minimal_environment(Path(sys.argv[3]))
os.execve(plugin_python, [plugin_python, '-I', '-c', """ + repr(probe) + """, plugin_python], worker_environment)
"""
    with TemporaryDirectory(prefix="cablesim-cad-probe-") as job:
        response = subprocess.run([str(interpreter), "-c", bootstrap, str(installed), str(configuration), job],
                                  cwd=job, env=inherited, capture_output=True, text=True,
                                  encoding="utf-8", errors="replace", timeout=90)
    require(response.returncode == 0, "发行插件 Python 图形运行库探测失败：" + response.stderr[-6000:])
    observation = json.loads(response.stdout)
    private = (installed / "runtime/linux-libs").resolve()
    require(bool(observation.get("cadquery_version")), "发行解释器未导入 CAD 库。")
    require(Path(observation["python_executable"]).absolute() == interpreter.absolute(),
            "图形运行库探测未使用本次安装的 Python。")
    mapped = [Path(path) for path in observation.pop("mapped_libraries")]
    observation["libraries"] = []
    for record in metadata["libraries"]:
        observed = [path for path in mapped if path.name == record["soname"]
                    or path.name.startswith(record["soname"] + ".")]
        for path in observed:
            require(private in path.parents and path == (installed / record["path"]).resolve(),
                    "CAD 加载了发行包以外的图形运行库：" + str(path))
            with path.open("rb") as stream:
                actual = file_digest(stream, "sha256").hexdigest()
            require(actual == record["sha256"] and path.stat().st_size == record["size_bytes"],
                    "已加载图形运行库与原生发行清单不一致：" + str(path))
            observation["libraries"].append({"name": record["soname"], "path": str(path), "sha256": actual,
                "size_bytes": path.stat().st_size, "package": record["package"], "package_version": record["package_version"],
                "license_paths": record["license_paths"]})
        require(all((installed / name).is_file() for name in record["license_paths"]),
                "原生运行库缺少许可文件：" + record["soname"])
    for family in ("libGL.so", "libGLX.so", "libXrender.so", "libX11.so"):
        require(any(item["name"].startswith(family) for item in observation["libraries"]),
                "未观察到所需图形运行库：" + family)
    accounted = {item["path"] for item in observation["libraries"]}
    require(not any(path.name.startswith(("libGL", "libXrender", "libX11", "libxcb", "libXau", "libXdmcp"))
                    and str(path) not in accounted for path in mapped),
            "存在未列入原生发行清单的已加载图形运行库。")
    observation["system_runtime"] = [str(path) for path in mapped
        if path.name.startswith(("libc.so", "ld-linux", "libm.so", "libpthread.so", "libdl.so", "librt.so"))]
    observation["minimum_glibc"] = metadata["minimum_glibc"]
    observation["build_distribution"] = metadata["build_distribution"]
    observation["private_library_directory"] = str(private)
    observation["source"] = "installed plugin Python, real minimal worker environment, /proc/self/maps after CAD and GL/Xrender loads"
    return observation


@contextmanager
def windows_firewall(temporary: Path, interpreter: Path, gate, *, additional_programs: tuple[Path, ...] = ()):
    """Block only this gate's own executables, preserving runner connectivity.

    The acceptance configuration has no user-defined companion programs. pip, the host and all
    exercised method workers use the declared Python interpreter paths; the Agent sidecar runs
    on the release's bundled Node.js, which is blocked the same way.
    """
    require(os.name == "nt", "Windows 防火墙验收只能在 Windows 执行。")
    powershell = shutil.which("pwsh") or shutil.which("powershell")
    require(bool(powershell), "缺少用于启用和恢复防火墙规则的 PowerShell。")
    programs = sorted({str(Path(sys.executable).resolve()),
                       str(Path(getattr(sys, "_base_executable", sys.executable)).resolve()),
                       str(interpreter.resolve()), *(str(path.resolve()) for path in additional_programs)})
    group = "CableSimPro-offline-" + uuid4().hex
    configuration = temporary / "firewall.json"
    configuration.write_text(json.dumps({"group": group, "programs": programs,
                              "profiles": str(temporary / "firewall-profiles.json")}), encoding="utf-8")
    script = temporary / "firewall.ps1"
    script.write_text(r'''param([string]$Action, [string]$Configuration)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
if ($null -ne $PSStyle) { $PSStyle.OutputRendering = 'PlainText' }
$settings = Get-Content -LiteralPath $Configuration -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Action -eq 'enable') {
    $profiles = @(Get-NetFirewallProfile | Select-Object Name, @{Name='Enabled';Expression={$_.Enabled.ToString()}})
    ConvertTo-Json -InputObject $profiles | Set-Content -LiteralPath $settings.profiles -Encoding UTF8
    foreach ($profile in $profiles) {
        if ($profile.Enabled -ne 'True') {
            Set-NetFirewallProfile -Profile $profile.Name -Enabled True
        }
    }
    $number = 0
    foreach ($program in $settings.programs) {
        $number += 1
        New-NetFirewallRule -DisplayName ($settings.group + '-' + $number) -Group $settings.group `
            -Direction Outbound -Action Block -Program $program -Profile Any -Enabled True `
            -RemoteAddress Any | Out-Null
    }
    $rules = @(Get-NetFirewallRule -PolicyStore ActiveStore -Group $settings.group | ForEach-Object {
        $application = $_ | Get-NetFirewallApplicationFilter
        $addresses = $_ | Get-NetFirewallAddressFilter
        [pscustomobject]@{name=$_.DisplayName; program=$application.Program;
            enabled=$_.Enabled.ToString(); action=$_.Action.ToString(); direction=$_.Direction.ToString();
            profile=$_.Profile.ToString(); remote_addresses=@($addresses.RemoteAddress)}
    })
    ConvertTo-Json -InputObject $rules -Depth 5
} elseif ($Action -eq 'disable') {
    Get-NetFirewallRule -Group $settings.group -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    if (Test-Path -LiteralPath $settings.profiles) {
        $profiles = Get-Content -LiteralPath $settings.profiles -Raw -Encoding UTF8 | ConvertFrom-Json
        foreach ($profile in $profiles) {
            Set-NetFirewallProfile -Profile $profile.Name -Enabled $profile.Enabled
        }
    }
    $remaining = @(Get-NetFirewallRule -PolicyStore ActiveStore -Group $settings.group -ErrorAction SilentlyContinue)
    if ($remaining.Count -ne 0) { throw 'Offline firewall rules remain active after cleanup.' }
    $observed = @(Get-NetFirewallProfile | Select-Object Name, @{Name='Enabled';Expression={$_.Enabled.ToString()}})
    foreach ($profile in $profiles) {
        $actual = @($observed | Where-Object { $_.Name -eq $profile.Name })
        if ($actual.Count -ne 1 -or $actual[0].Enabled -ne $profile.Enabled) {
            throw ('Firewall profile was not restored: ' + $profile.Name)
        }
    }
    ConvertTo-Json -InputObject @{remaining_rule_count=$remaining.Count; restored_profiles=$observed} -Depth 5
} else { throw 'Unknown firewall action' }
''', encoding="utf-8")

    def apply(action):
        try:
            response = subprocess.run([powershell, "-NoProfile", "-NonInteractive", "-File", str(script),
                                       "-Action", action, "-Configuration", str(configuration)],
                                      capture_output=True, encoding="utf-8", errors="replace", timeout=90)
        except subprocess.TimeoutExpired as error:
            with (gate.output / "firewall.log").open("a", encoding="utf-8") as log:
                log.write(action + "\nPowerShell exceeded 90 seconds.\n")
            raise RuntimeError(f"Windows 防火墙 {action} 超过 90 秒；查看 firewall.log。") from error
        with (gate.output / "firewall.log").open("a", encoding="utf-8") as log:
            log.write(action + "\n" + response.stdout + response.stderr + "\n")
        details = (response.stderr.strip() or response.stdout.strip())[-1800:]
        require(response.returncode == 0,
                f"Windows 防火墙 {action} 失败（退出码 {response.returncode}）：{details}；查看 firewall.log。")
        return response.stdout

    failure = None
    try:
        rules = json.loads(apply("enable").lstrip("\ufeff"))
        require(len(rules) == len(programs) and all(rule["enabled"] == "True"
                and rule["action"] == "Block" and rule["direction"] == "Outbound"
                and rule["profile"] == "Any" and rule["remote_addresses"] == ["Any"] for rule in rules)
                and {os.path.normcase(str(Path(rule["program"]).resolve())) for rule in rules}
                == {os.path.normcase(program) for program in programs},
                "未启用全部应用 Python 的外网阻断规则。")
        gate.artifact("windows-firewall-rules.json", {"scope": "evidence driver, bundled installer, installed base, venv and method Python; no companion programs",
                                                    "policy_store": "ActiveStore", "programs": programs, "rules": rules})
        yield
    except BaseException as error:
        failure = error
        raise
    finally:
        try:
            cleanup = json.loads(apply("disable").lstrip("\ufeff"))
            gate.artifact("windows-firewall-cleanup.json", cleanup)
        except Exception as cleanup_error:
            if failure is not None:
                raise RuntimeError(f"原始失败：{failure}；防火墙清理也失败：{cleanup_error}") from cleanup_error
            raise


def no_node_environment(directory: Path) -> dict[str, str]:
    """Provide OS commands only: no system Python, py, pip, Node or npm."""
    commands = directory / "commands"
    commands.mkdir()
    paths = [str(commands)]
    if os.name == "nt":
        windows = Path(os.environ["SystemRoot"])
        paths.extend([str(windows / "System32"),
                      str(windows / "System32/WindowsPowerShell/v1.0")])
    else:
        # Do not inherit /usr/bin wholesale: some runners install Node there.
        for name in ("sh", "bash", "uname", "ldconfig", "chmod"):
            executable = shutil.which(name)
            if executable:
                (commands / name).symlink_to(executable)
    environment = {**os.environ, "PATH": os.pathsep.join(paths), "PYTHONUTF8": "1",
                   "PIP_NO_INDEX": "1", "PIP_DISABLE_PIP_VERSION_CHECK": "1"}
    for key in ("CABLESIM_DB", "CABLESIM_DATASETS_DIR", "CABLESIM_REPRODUCTION_LIBRARY",
                "CABLESIM_ENGINEERING_EVIDENCE", "CABLESIM_HPC_DIR",
                "CABLESIM_FRONTEND_DIST", "CABLESIM_PLUGIN_PYTHON", "PYTHONPATH"):
        environment.pop(key, None)
    # A developer's own model or Agent link variables must not leak into the isolated installation: the "no model
    # configured" step would fail and a real provider key would sit in the platform for the whole gate.
    for key in list(environment):
        if (key.upper().startswith(("CABLESIM_LLM_", "CABLE_STUDIO_MODEL_", "CABLESIM_AGENT_"))
                or key.upper() in {"DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"}):
            environment.pop(key)
    # The Agent check configures a model through the settings page: its key stays in process memory,
    # never in the CI runner's credential store.
    environment["CABLESIM_AGENT_KEY_STORE"] = "memory"
    require(shutil.which("node", path=environment["PATH"]) is None, "验收环境仍能找到 Node。")
    require(shutil.which("npm", path=environment["PATH"]) is None, "验收环境仍能找到 npm。")
    for key in list(environment):
        if key.upper().startswith("PYTHON") or key.upper() in {
            "VIRTUAL_ENV", "VIRTUAL_ENV_PROMPT", "__PYVENV_LAUNCHER__",
        }:
            environment.pop(key)
    environment.update(PYTHONUTF8="1", PYTHONDONTWRITEBYTECODE="1", PYTHONNOUSERSITE="1")
    assert_no_system_interpreters(environment)
    return environment


def validate_rating_values(table: dict) -> None:
    """Compare each published table value with the frozen run's actual output."""
    run = table["run"]
    require(run["integrity"] == "verified", "载流量运行完整性未通过。")
    cases = {case["case_id"]: case for case in run["output"]["cases"]}
    inputs = {case["case_id"]: case["input"] for case in run["snapshot"]["cases"]}
    for row in table["rows"]:
        if row["value_a"] is None:
            require(bool(row.get("reason")), "空载流量缺少拒算原因。")
            continue
        document = inputs[row["case_id"]]
        simultaneous = len(document["circuits"]) > 1 and row["condition"]["rating_basis"] == "simultaneous"
        condition = "rating-simultaneous" if simultaneous else "rating"
        entities = {item["id"] for item in document["circuits"]} if simultaneous else {document["circuits"][0]["id"]}
        values = {item["entity"]: item["value"] for item in cases[row["case_id"]]["results"]
                  if item["key"] == "ampacity" and item.get("unit") == "A"
                  and item.get("case", "rating") == condition and item["status"] == "available"
                  and item["entity"] in entities}
        require(set(values) == entities and row["value_a"] == min(values.values()),
                "载流量表的数字与保存运行不一致：" + row["case_id"])


class InstallationGate:
    def __init__(self, output: Path, timeout: int):
        self.output, self.timeout = output, timeout
        self.base_url = ""
        self.http = build_opener(ProxyHandler({}))  # Local API only; never use an external proxy.
        self.result = {"status": "running", "steps": [], "artifacts": [],
                       "transport": "HTTP / installed archive", "node_available": False}

    @contextmanager
    def step(self, title: str):
        row = {"step": title, "status": "running"}
        self.result["steps"].append(row)
        started = time.monotonic()
        try:
            yield row
            row["status"] = "passed"
        except Exception as error:
            row.update(status="failed", error=str(error))
            raise
        finally:
            row["elapsed_s"] = round(time.monotonic() - started, 3)
            print(json.dumps(row, ensure_ascii=False), flush=True)

    def artifact(self, name: str, value) -> Path:
        path = self.output / name
        path.parent.mkdir(parents=True, exist_ok=True)
        data = value if isinstance(value, bytes) else json.dumps(value, ensure_ascii=False, indent=2).encode("utf-8")
        path.write_bytes(data)
        self.result["artifacts"].append({"name": name, "sha256": sha256(data).hexdigest(), "bytes": len(data)})
        return path

    def api(self, method: str, path: str, body=None, *, binary=False, include_headers=False):
        with self.step(method + " " + path.split("?")[0]) as row:
            data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
            request = Request(self.base_url + path, data=data, method=method,
                              headers={"Content-Type": "application/json"})
            try:
                with self.http.open(request, timeout=self.timeout) as response:
                    raw = response.read()
                    row["http_status"] = response.status
                    headers = {key.lower(): value for key, value in response.headers.items()}
            except HTTPError as error:
                raise RuntimeError(f"HTTP {error.code}: {error.read().decode('utf-8', errors='replace')[:6000]}") from error
            content = raw if binary else json.loads(raw)
            return (content, headers) if include_headers else content

    def pdf(self, name: str, raw: bytes, expected: tuple[str, ...]) -> None:
        import fitz

        with self.step("逐页渲染 " + name) as row:
            require(raw.startswith(b"%PDF-"), "接口没有返回 PDF。")
            self.artifact(name, raw)
            with fitz.open(stream=raw, filetype="pdf") as document:
                text = "".join(page.get_text() for page in document)
                compact = "".join(text.split())
                require(all("".join(item.split()) in compact for item in expected), "PDF 缺少所选型号或报告内容。")
                require("\ufffd" not in text, "PDF 包含无法解码的文字。")
                row["pages"] = len(document)
                for number, page in enumerate(document, 1):
                    self.artifact(f"pages/{Path(name).stem}-{number:02}.png",
                                  page.get_pixmap(matrix=fitz.Matrix(1.5, 1.5), alpha=False).tobytes("png"))
            self.artifact(name.replace(".pdf", ".txt"), text.encode("utf-8"))

    def wait_ready(self, process: subprocess.Popen) -> None:
        # One public command now performs both installation and startup; keep
        # the former two phase budgets rather than timing out during offline pip.
        deadline = time.monotonic() + 2 * self.timeout
        with self.step("安装包启动、健康检查及升级写保护解除") as row:
            pending_checks = 0
            while time.monotonic() < deadline:
                require(process.poll() is None, "发行启动进程提前退出；查看 startup.log。")
                try:
                    with self.http.open(self.base_url + "/api/health", timeout=1) as response:
                        if json.load(response).get("status") == "ok":
                            # Health remains available while the launcher is
                            # validating an upgrade. An engineering read must
                            # succeed before this gate starts any calculation.
                            with self.http.open(self.base_url + "/api/workspaces", timeout=5) as unlocked:
                                require(unlocked.status == 200 and isinstance(json.load(unlocked), list),
                                        "工程 API 未返回可用的工作区列表。")
                            break
                except HTTPError as error:
                    if error.code != 503:
                        raise
                    pending_checks += 1
                except (URLError, TimeoutError, OSError, ValueError):
                    pass
                time.sleep(.25)
            else:
                raise RuntimeError("发行启动超过等待时限；查看 startup.log。")
            row["engineering_api_status"] = 200
            row["pending_503_retries"] = pending_checks
        self.artifact("health.json", self.api("GET", "/api/health"))
        release = self.api("GET", "/api/release-info")
        require(release["build_id"] == self.result["build_id"], "健康服务不是刚安装的发行版本。")
        self.artifact("running-release.json", release)

    def frontend_assets(self, manifest: dict) -> None:
        """Fetch production entry assets and every shipped WASM over real HTTP."""
        observations = []

        def fetch(path: str, expected_type: set[str], *, keep_body=False) -> bytes:
            relative = unquote(urlsplit(path).path).lstrip("/") or "index.html"
            expected = manifest["files"].get("frontend/dist/" + relative)
            require(expected is not None, "前端引用的文件不在发行清单中：" + path)
            with self.step("前端资源 HTTP GET " + path) as row:
                with self.http.open(self.base_url + path, timeout=self.timeout) as response:
                    media_type = response.headers.get_content_type().lower()
                    require(response.status == 200 and media_type in expected_type,
                            f"前端资源类型不正确：{path} ({media_type})")
                    digest = sha256()
                    size = 0
                    body = bytearray()
                    while chunk := response.read(1024 * 1024):
                        digest.update(chunk)
                        size += len(chunk)
                        if keep_body:
                            body.extend(chunk)
                require(size == expected["size_bytes"] and digest.hexdigest() == expected["sha256"],
                        "HTTP 前端资源与发行清单摘要不一致：" + path)
                row.update(http_status=200, content_type=media_type, bytes=size, sha256=digest.hexdigest())
                observations.append({"path": path, "content_type": media_type, "bytes": size,
                                     "sha256": digest.hexdigest(), "manifest_verified": True})
                return bytes(body)

        raw = fetch("/", {"text/html"}, keep_body=True)
        require(b'id="root"' in raw, "已构建前端没有应用挂载点。")

        class EntryAssets(HTMLParser):
            def __init__(self):
                super().__init__()
                self.references = set()

            def handle_starttag(self, tag, attributes):
                values = dict(attributes)
                if tag == "script" and values.get("src"):
                    self.references.add(values["src"])
                elif tag == "link" and values.get("rel") in {"stylesheet", "modulepreload"} and values.get("href"):
                    self.references.add(values["href"])

        parsed = EntryAssets()
        parsed.feed(raw.decode("utf-8"))
        types = {".js": {"text/javascript", "application/javascript"}, ".mjs": {"text/javascript", "application/javascript"},
                 ".css": {"text/css"}, ".wasm": {"application/wasm"}}
        assets = set()
        for reference in parsed.references:
            url = urlsplit(urljoin(self.base_url + "/", reference))
            require((url.scheme, url.netloc) == ("http", urlsplit(self.base_url).netloc),
                    "前端依赖外部资源，不能作为内网发行包：" + reference)
            path = url.path + ("?" + url.query if url.query else "")
            require(PurePosixPath(url.path).suffix in types, "无法核验前端入口资源类型：" + reference)
            assets.add(path)
        require(any(urlsplit(path).path.endswith((".js", ".mjs")) for path in assets), "前端入口没有实际脚本。")
        require(any(urlsplit(path).path.endswith(".css") for path in assets), "前端入口没有实际样式。")
        wasm = {"/" + quote(name.removeprefix("frontend/dist/"), safe="/")
                for name in manifest["files"] if name.startswith("frontend/dist/") and name.endswith(".wasm")}
        require(bool(wasm), "发行清单没有 WASM 资产。")
        for path in sorted(assets | wasm):
            fetch(path, types[PurePosixPath(urlsplit(path).path).suffix])
        self.artifact("frontend-assets.json", {"assets": observations, "external_resources": [],
                                               "scope": "index entry JS/CSS and every shipped WASM; HTTP bytes, type and SHA-256"})

    def exports(self) -> None:
        selected = []
        workspaces = self.api("GET", "/api/workspaces")
        for summary in workspaces:
            if summary.get("name") != "YJV22-8.7/15 3×300":
                continue
            workspace = self.api("GET", "/api/workspaces/" + summary["id"])
            if not workspace.get("study_cable_reference"):
                selected.append(workspace)
        require(len(selected) == 1, "发布种子缺少唯一的 YJV22-8.7/15 3×300 型号草稿。")
        workspace = selected[0]
        wid = workspace["id"]
        # Resolve the seed's declared standard basis through the normal public
        # generation service. This is an explicit user-equivalent API action;
        # never repair inputs or insert fabricated evidence into the seed.
        generation = self.api("POST", f"/api/types/{wid}/specification/generate", {
            "expected_revision": workspace["revision"], "request_id": str(uuid4()),
            "scope_acknowledged": True})
        self.artifact("specification-generation.json", generation)
        require(generation["status"] == "generated", "规格书生成服务拒绝导出：" + json.dumps(generation, ensure_ascii=False))
        workspace = self.api("GET", "/api/workspaces/" + wid)
        self.artifact("workspace.json", workspace)
        specification = self.api("GET", f"/api/types/{wid}/specification")
        self.artifact("specification.json", specification)
        query = urlencode({"expected_revision": workspace["revision"], "specification_digest": specification["digest"], "audience": "customer"})
        self.pdf("specification.pdf", self.api("GET", f"/api/types/{wid}/specification/file?{query}", binary=True), ("YJV22", "300"))

        studies = self.api("GET", f"/api/workspaces/{wid}/studies")
        tables = [study for study in studies if study["definition"]["driver"]["kind"] == "batch"
                  and study["definition"]["driver"].get("cases") and all(
                      case.get("metadata", {}).get("kind") == "type-rating-table"
                      for case in study["definition"]["driver"]["cases"])]
        require(bool(tables), "发布种子没有载流量表研究；禁止补造验收输入。")
        study = tables[-1]
        prefix = f"/api/workspaces/{wid}/studies/{study['id']}"
        parameters = urlencode({"expected_revision": workspace["revision"], "expected_study_revision": study["revision"]})
        preflight = self.api("GET", prefix + "/preflight?" + parameters)
        require(preflight["ready"], "已保存载流量表预检未通过。")
        run = self.api("POST", prefix + "/runs", {"request_id": str(uuid4()), "expected_revision": workspace["revision"],
                       "expected_study_revision": study["revision"], "scope_acknowledged": True, "lock_digest": preflight["lock_digest"]})
        deadline = time.monotonic() + self.timeout
        while run["status"] in ("accepted", "running", "validating"):
            require(time.monotonic() < deadline, "离线载流量计算超时。")
            time.sleep(.25)
            run = self.api("GET", prefix + "/runs/" + run["id"])
        require(run["status"] in ("succeeded", "partial") and run["integrity"] == "verified", "离线计算未产生通过完整性核验的记录。")
        self.artifact("rating-run.json", run)
        table = self.api("GET", f"/api/design/workspaces/{wid}/rating-table-runs/{run['id']}")
        with self.step("载流量表逐行对照保存运行"):
            validate_rating_values(table)
            require(any(row["value_a"] is not None for row in table["rows"]), "载流量表没有任何已计算结果。")
        self.artifact("ampacity-table.json", table)
        # Retain this independent CSV data comparison alongside the formal API
        # workbook; it remains evidence rather than a server Excel export.
        stream = io.StringIO(newline="")
        writer = csv.writer(stream)
        writer.writerow(["工况", "允许电流 / A", "埋深 / m", "土壤热阻率 / K·m/W", "环境温度 / °C", "状态", "运行记录"])
        for row in table["rows"]:
            condition = row["condition"]
            writer.writerow([row["name"], row["value_a"], condition["depth_m"], condition["soil_rho_k_m_w"],
                             condition["ambient_temperature_c"], row["status"], run["id"]])
        self.artifact("ampacity-values.csv", stream.getvalue().encode("utf-8-sig"))
        # The existing type-table delivery is HTML-only. Exercise the real
        # research PDF endpoint with the separately seeded, single-run study.
        projects = [item for item in workspaces if item.get("name") == "城南线路 · 110 kV 直埋单回"]
        require(len(projects) == 1, "发布种子缺少唯一的直埋单回研究工程。")
        project = projects[0]
        calculation_studies = self.api("GET", f"/api/workspaces/{project['id']}/studies")
        calculation_studies = [item for item in calculation_studies
                               if item["definition"]["method"]["plugin_id"] == "cablesim.iec60287"
                               and item["definition"]["driver"]["kind"] == "single"]
        require(len(calculation_studies) == 1, "发布种子缺少唯一的标准代数直埋校核研究。")
        calculation_study = calculation_studies[0]
        calculation_runs = self.api("GET", f"/api/workspaces/{project['id']}/studies/{calculation_study['id']}/runs")["items"]
        calculation = next((item for item in calculation_runs if item["status"] == "succeeded"
                            and item["integrity"] == "verified" and item["freshness"] == "current"), None)
        require(calculation is not None, "直埋校核缺少通过完整性核验的当前保存运行。")
        self.artifact("calculation-run.json", calculation)
        delivery = self.api("POST", f"/api/workspaces/{project['id']}/deliveries/current",
                            {"run_ids": [calculation["id"]], "request_id": str(uuid4())})
        self.artifact("delivery.json", delivery)
        raw = self.api("GET", f"/api/workspaces/{project['id']}/deliveries/{delivery['id']}/pdf?audience=customer", binary=True)
        self.pdf("calculation.pdf", raw, ("载流量",))
        self.result["engineering_sources"] = {"workspace": wid, "study": study["id"], "run": run["id"],
                                               "specification_sha256": specification["digest"],
                                               "calculation_workspace": project["id"], "calculation_study": calculation_study["id"],
                                               "calculation_run": calculation["id"]}
        requests = verify_formal_exports(self, self.result["engineering_sources"])
        verify_formal_batches(self, requests)


def stop_process(process: subprocess.Popen) -> None:
    if process.poll() is not None:
        return
    if os.name == "nt":
        subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    else:
        os.killpg(process.pid, signal.SIGTERM)
    try:
        process.wait(timeout=15)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


def firewall_preflight(output: Path, timeout: int) -> int:
    """Fail before expensive builds if Windows cannot enforce the real guard."""
    gate = InstallationGate(output, timeout)
    gate.result.update(transport="Windows firewall preflight / actual Python sockets", preflight_only=True)
    started = time.monotonic()
    try:
        require(os.name == "nt", "Windows 防火墙预检只能在 Windows 执行。")
        with TemporaryDirectory(prefix="cablesim-firewall-") as directory:
            temporary = Path(directory)
            environment = no_node_environment(temporary)
            virtualenv = temporary / "program/.venv"
            with gate.step("创建实际临时 Python 环境用于防火墙预检"):
                with (output / "preflight-python.log").open("wb") as log:
                    subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(virtualenv)],
                                   env=environment, stdout=log, stderr=subprocess.STDOUT,
                                   check=True, timeout=min(timeout, 90))
            interpreter = virtualenv / "Scripts/python.exe"
            require(interpreter.is_file(), "预检没有生成实际的临时 Python。")
            with gate.step("记录加规则前双 Python 的真实外网连通性"):
                baseline = {"gate_python": offline_probe(require_blocked=False),
                    "temporary_python": installed_offline_probe(interpreter, environment, require_blocked=False)}
                gate.artifact("external-baseline.json", baseline)
                require(all(any(probe["connected"] for probe in probes) for probes in baseline.values()),
                        "预检端点在加规则前已全部不可达，无法实证防火墙阻断；查看 external-baseline.json。")
            with windows_firewall(temporary, interpreter, gate):
                with gate.step("有效防火墙下双 Python 外网连接必须失败"):
                    gate.result["offline"] = {"enforcement": "windows-firewall",
                        "probes": offline_probe(),
                        "temporary_python_probes": installed_offline_probe(interpreter, environment)}
                    gate.result["offline"]["previously_connected_endpoints"] = {
                        name: [probe["address"] for probe in probes if probe["connected"]]
                        for name, probes in baseline.items()}
                with gate.step("有效防火墙下实际双 Python 回环通信必须成功"):
                    gate.artifact("loopback.json", loopback_probe(interpreter, environment))
        gate.result["status"] = "passed"
    except Exception as error:
        gate.result.update(status="failed", error=str(error), error_type=type(error).__name__)
    finally:
        gate.result["elapsed_s"] = round(time.monotonic() - started, 3)
        (output / "result.json").write_text(json.dumps(gate.result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"status": gate.result["status"], "report": str(output / "result.json"),
                      "error": gate.result.get("error")}, ensure_ascii=False), flush=True)
    return 0 if gate.result["status"] == "passed" else 1


def _snapshot_tree(root: Path) -> dict[str, tuple[int, int]]:
    return {
        path.relative_to(root).as_posix(): (path.stat().st_size, path.stat().st_mtime_ns)
        for path in sorted(root.rglob("*"))
        if path.is_file() or path.is_dir()
    }


@contextmanager
def readonly_windows_installation(root: Path):
    system = Path(os.environ["SystemRoot"]) / "System32"
    output = subprocess.check_output([str(system / "whoami.exe"), "/user", "/fo", "csv", "/nh"])
    sid = "*" + next(csv.reader([output.decode("oem").strip()]))[1]
    acl = [str(system / "icacls.exe"), str(root)]
    subprocess.run([*acl, "/deny", sid + ":(OI)(CI)(WD,AD,WEA,WA,DC,DE)"],
                   check=True, stdout=subprocess.DEVNULL)
    try:
        for path, mode in ((root / ".write-probe", "xb"), (root / "CableSimPro.cmd", "ab")):
            try:
                with path.open(mode):
                    pass
            except PermissionError:
                continue
            raise RuntimeError("Windows ACL 未阻止安装目录写入：" + str(path))
        yield
    finally:
        subprocess.run([*acl, "/remove:d", sid], check=True, stdout=subprocess.DEVNULL)


class PipProcessMonitor:
    """Observe Python startup arguments only for this desktop Job."""

    def __init__(self, job) -> None:
        import threading

        self.violations: list[dict] = []
        self.observed_python: list[dict] = []
        self.error: str | None = None
        self.job = job
        self._stop = threading.Event()
        self._seen_pids: set[int] = set()
        self._thread = threading.Thread(target=self._loop, name="cablesim-pip-monitor", daemon=True)

    @staticmethod
    def _current_processes() -> dict[int, str]:
        if os.name != "nt":
            return {}
        import ctypes
        from ctypes import wintypes

        TH32CS_SNAPPROCESS = 0x00000002

        class PROCESSENTRY32W(ctypes.Structure):
            _fields_ = [
                ("dwSize", wintypes.DWORD),
                ("cntUsage", wintypes.DWORD),
                ("th32ProcessID", wintypes.DWORD),
                ("th32DefaultHeapID", ctypes.c_size_t),
                ("th32ModuleID", wintypes.DWORD),
                ("cntThreads", wintypes.DWORD),
                ("th32ParentProcessID", wintypes.DWORD),
                ("pcPriClassBase", wintypes.LONG),
                ("dwFlags", wintypes.DWORD),
                ("szExeFile", wintypes.WCHAR * 260),
            ]

        api = ctypes.WinDLL("kernel32", use_last_error=True)
        api.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
        api.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
        api.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
        api.Process32FirstW.restype = wintypes.BOOL
        api.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
        api.Process32NextW.restype = wintypes.BOOL
        api.CloseHandle.argtypes = [wintypes.HANDLE]
        api.CloseHandle.restype = wintypes.BOOL

        snap = api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        invalid = wintypes.HANDLE(-1).value
        if not snap or snap == invalid:
            raise ctypes.WinError(ctypes.get_last_error())
        result: dict[int, str] = {}
        try:
            entry = PROCESSENTRY32W()
            entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
            if not api.Process32FirstW(snap, ctypes.byref(entry)):
                raise ctypes.WinError(ctypes.get_last_error())
            while True:
                result[int(entry.th32ProcessID)] = str(entry.szExeFile)
                if not api.Process32NextW(snap, ctypes.byref(entry)):
                    if ctypes.get_last_error() != 18:  # ERROR_NO_MORE_FILES
                        raise ctypes.WinError(ctypes.get_last_error())
                    break
        finally:
            api.CloseHandle(snap)
        return result

    @staticmethod
    def _inspect_command_lines(pids: list[int]) -> list[dict]:
        if os.name != "nt" or not pids:
            return []
        powershell = shutil.which("pwsh") or shutil.which("powershell")
        if not powershell:
            raise RuntimeError("Windows 进程观测需要 PowerShell。")
        filter_clause = " OR ".join(f"ProcessId={pid}" for pid in pids)
        cmd = (
            "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
            "$ErrorActionPreference = 'Stop'; "
            f"ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process -Filter '{filter_clause}' | "
            "ForEach-Object { @{ pid = $_.ProcessId; name = $_.Name; "
            "readable = [bool]$_.CommandLine; "
            r"pip = [bool]($_.CommandLine -match '(?:-m\s+pip|pip\s+install|install_release\.py)') } })"
        )
        res = subprocess.run(
            [powershell, "-NoProfile", "-NonInteractive", "-Command", cmd],
            capture_output=True, text=True, encoding="utf-8", check=True, timeout=15,
        )
        raw = (res.stdout or "").strip().lstrip("\ufeff")
        parsed = json.loads(raw)
        require(isinstance(parsed, list) and all(row["readable"] for row in parsed),
                "无法读取本次桌面 Job 的 Python 进程参数。")
        return parsed

    def _loop(self) -> None:
        try:
            while not self._stop.is_set():
                current = self._current_processes()
                new_python_pids = []
                for pid, name in current.items():
                    lowered = name.lower()
                    if pid in self._seen_pids or not lowered.startswith(("python", "pip")):
                        continue
                    if not self.job.contains(pid):
                        continue
                    if lowered.startswith("pip"):
                        self.violations.append({"pid": pid, "name": name, "pip": True})
                    else:
                        new_python_pids.append(pid)
                    self._seen_pids.add(pid)
                if new_python_pids:
                    rows = self._inspect_command_lines(new_python_pids)
                    missing = set(new_python_pids) - {row["pid"] for row in rows}
                    require(not any(self.job.contains(pid) for pid in missing),
                            "Windows 取证漏掉仍在运行的桌面 Job 进程。")
                    for row in rows:
                        record = {key: row[key] for key in ("pid", "name", "pip")}
                        self.observed_python.append(record)
                        if record["pip"]:
                            self.violations.append(record)
                self._stop.wait(0.025)
        except Exception as error:
            self.error = f"Windows 进程观测失败（{type(error).__name__}）。"

    def __enter__(self) -> PipProcessMonitor:
        self._thread.start()
        return self

    def __exit__(self, *_args) -> None:
        self._stop.set()
        self._thread.join(timeout=5)

    def assert_clean(self) -> None:
        require(self.error is None, self.error or "")
        require(not self.violations, "检测到首启或运行期间拉起了 pip / 现场安装子进程：" + json.dumps(self.violations, ensure_ascii=False))


def _pid_alive_windows(pid: int) -> bool:
    if os.name != "nt" or pid <= 0:
        return False
    import ctypes
    from ctypes import wintypes

    SYNCHRONIZE = 0x00100000
    WAIT_TIMEOUT = 0x00000102
    api = ctypes.WinDLL("kernel32", use_last_error=True)
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    api.WaitForSingleObject.restype = wintypes.DWORD
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    api.CloseHandle.restype = wintypes.BOOL
    handle = api.OpenProcess(SYNCHRONIZE, False, pid)
    if not handle:
        return False
    try:
        return api.WaitForSingleObject(handle, 0) == WAIT_TIMEOUT
    finally:
        api.CloseHandle(handle)


def _close_desktop_window_and_verify_reaped(
    gate: InstallationGate,
    data_dir: Path,
    instance: dict,
    *,
    ports: tuple[int, int] = (8100, 8111),
    launcher=None,
) -> dict:
    import ctypes
    from ctypes import wintypes

    WM_CLOSE = 0x0010
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostMessageW.restype = wintypes.BOOL
    user32.IsWindow.argtypes = [wintypes.HWND]
    user32.IsWindow.restype = wintypes.BOOL

    hwnd = int(instance.get("window_hwnd") or 0)
    launcher_pid = int(instance.get("launcher_pid") or 0)
    require(hwnd > 0 and user32.IsWindow(wintypes.HWND(hwnd)), f"桌面启动器未登记有效窗口句柄：{instance!r}")
    require(launcher_pid > 0, f"桌面启动器未登记有效 PID：{instance!r}")
    require(bool(user32.PostMessageW(wintypes.HWND(hwnd), WM_CLOSE, 0, 0)), "发送 WM_CLOSE 关窗消息失败。")

    deadline = time.monotonic() + 25
    def launcher_alive():
        return launcher.poll() is None if launcher is not None else _pid_alive_windows(launcher_pid)

    while launcher_alive() and time.monotonic() < deadline:
        time.sleep(0.05)
    require(not launcher_alive(), f"关窗后桌面启动器进程（PID {launcher_pid}）未在时限内退出。")

    port_deadline = time.monotonic() + 10
    while time.monotonic() < port_deadline:
        occupied = {p: sorted(listening_addresses(p)) for p in ports if listening_addresses(p)}
        if not occupied:
            break
        time.sleep(0.1)
    else:
        raise RuntimeError(f"关窗后端口仍有残留监听：{occupied!r}")
    require(not (data_dir / "desktop-instance.json").exists(), "关窗退出后单实例状态文件未清理。")
    return {
        "closed_hwnd": hwnd,
        "launcher_pid": launcher_pid,
        "mode": instance.get("mode"),
        "released_ports": list(ports),
        "listeners_after_close": {str(p): sorted(listening_addresses(p)) for p in ports},
    }


def desktop_cad_preview(gate: InstallationGate) -> dict:
    workspaces = gate.api("GET", "/api/workspaces")
    methods = gate.api("GET", "/api/methods")
    method = next(row["method"] for row in methods if row["method"]["plugin_id"] == "cablesim.cable-geometry")
    for row in workspaces:
        workspace = gate.api("GET", f"/api/workspaces/{row['id']}")
        document = workspace["domain"]
        cable_types = (document or {}).get("cable_types", [])
        if cable_types:
            break
    else:
        raise RuntimeError("随包工程没有可预览的电缆型号。")
    result = gate.api("POST", f"/api/workspaces/{workspace['id']}/geometry-preview", {
        "expected_revision": workspace["revision"], "document": document,
        "method": {**method, "capability": "concentric-model"},
        "parameters": {"cable_type_id": cable_types[0]["id"], "include_exact": False},
    })
    require(result["status"] == "ready" and result["artifacts"], "未生成 CAD 预览工件。")
    return {"workspace": row["name"], "method": result["method"], "artifacts": sorted(result["artifacts"]),
            "request_sha256": result["request_sha256"]}


def run_desktop_entry_acceptance(args, gate: InstallationGate, output: Path) -> int:
    """Verify the final preinstalled Windows ZIP offline via its real CableSimPro.cmd desktop entry."""
    require(os.name == "nt", "Windows 桌面入口断网验收只能在 Windows 执行。")
    for fixed_port in (8100, 8111):
        require(not listening_addresses(fixed_port),
                f"验收开始前端口 {fixed_port} 已被占用（{sorted(listening_addresses(fixed_port))}），拒绝混用已有监听。")

    if __package__:
        from .desktop_launcher import WindowsJobTree
    else:
        from desktop_launcher import WindowsJobTree

    started = time.monotonic()
    try:
        if not args.require_offline:
            gate.result["offline"] = {"status": "云端无法验证", "reason": "此次运行没有启用操作系统禁网。"}
        with TemporaryDirectory(prefix="cs-", dir=args.temp_dir) as directory, ExitStack() as cleanup:
            temporary = Path(directory)
            with gate.step("从最终预装 ZIP 解压到全新目录并校验预装清单"):
                archive = args.archive.resolve()
                root = extract_release(archive, temporary / "只读 安装")
                with archive.open("rb") as stream:
                    gate.result["archive"] = {"name": archive.name, "sha256": file_digest(stream, "sha256").hexdigest()}
                manifest = json.loads((root / "release-manifest.json").read_text("utf-8"))
                require(isinstance(manifest.get("build_id"), str) and len(manifest["build_id"]) == 64
                        and all(value in "0123456789abcdef" for value in manifest["build_id"]), "发行标识无效。")
                require(manifest.get("preinstalled") is True, "Windows 桌面发行包未启用 --preinstall 预装模式。")
                require(not (root / "wheelhouse").exists() and not any(k.startswith("wheelhouse/") for k in manifest["files"]),
                        "预装桌面包不应再携带离线 pip wheelhouse。")
                require((root / "CableSimPro.cmd").is_file() and (root / "install-shortcuts.cmd").is_file(),
                        "预装桌面包缺少根目录桌面启动或快捷方式脚本。")
                require((root / "seed/engineering.sqlite").is_file() and (root / "seed/engineering.seed.json").is_file(),
                        "预装桌面包缺少构建期预生成的种子库。")
                gate.result["build_id"] = manifest["build_id"]
                gate.artifact("release-manifest.json", manifest)

            environment = no_node_environment(temporary)
            local_app_data = temporary / "LocalAppData"
            data_dir = local_app_data / "CableSimPro"
            environment["LOCALAPPDATA"] = str(local_app_data)
            environment["CABLESIM_SUPPRESS_ERROR_MODAL"] = "1"
            gate.base_url = "http://127.0.0.1:8100"

            release_spec = importlib.util.spec_from_file_location("cablesim_bundle_release_support", root / "scripts/release_support.py")
            release_support = importlib.util.module_from_spec(release_spec)
            release_spec.loader.exec_module(release_support)

            with gate.step("预装载荷路径满足 Windows 默认长度限制"):
                payload_names = list(manifest["files"])
                policy = release_support.windows_path_policy(root, root / "wheelhouse",
                                                             long_paths_enabled=False, payload=payload_names)
                gate.artifact("windows-default-paths.json", {
                    "actual_registry_long_paths_enabled": release_support.windows_long_paths_enabled(),
                    "extracted_app_dir": str(root),
                    "user_data_dir": str(data_dir),
                    "path_policy": policy,
                    "registry_changed": False,
                })

            bundled_py = base_python(root)
            bundled_pyw = root / "runtime/python/pythonw.exe"
            bundled_node_exe = bundled_node(root)
            require(bundled_pyw.is_file(), "预装桌面包缺少 runtime/python/pythonw.exe。")

            cleanup.enter_context(readonly_windows_installation(root))
            tree_before = _snapshot_tree(root)
            desktop_log = data_dir / "logs/desktop.log"
            def collect_desktop_log():
                if desktop_log.is_file():
                    gate.artifact("desktop.log", desktop_log.read_bytes())

            cleanup.callback(collect_desktop_log)
            launch_job = WindowsJobTree()
            cleanup.callback(launch_job.terminate_and_close)
            guard = (windows_firewall(temporary, bundled_py, gate,
                                      additional_programs=(bundled_pyw, bundled_node_exe))
                     if args.require_offline == "windows-firewall" else nullcontext())
            with guard, PipProcessMonitor(launch_job) as pip_monitor:
                if args.require_offline:
                    with gate.step("操作系统禁网及实际外网连接探测"):
                        gate.result["offline"] = {"enforcement": args.require_offline, "probes": offline_probe()}

                command = desktop_public_command(root)
                gate.artifact("installation-command.json", {
                    "argv": command,
                    "desktop_entry": True,
                    "node_available": False,
                    "system_python_available": False,
                    "cwd": str(root),
                    "localappdata": str(local_app_data),
                    "discovery": assert_no_system_interpreters(environment),
                })

                def launch_desktop() -> None:
                    wrapper = launch_job.spawn([*command, "1>NUL", "2>&1"], cwd=root, env=environment, no_window=True)
                    require(wrapper.wait(timeout=30) == 0, "调用 CableSimPro.cmd 失败。")

                def wait_desktop_instance_ready(phase_label: str):
                    launch_desktop()
                    instance_file = data_dir / "desktop-instance.json"
                    log_file = data_dir / "logs/desktop.log"
                    deadline = time.monotonic() + gate.timeout
                    active_instance: dict | None = None
                    launcher = None
                    api_ready = False
                    while time.monotonic() < deadline:
                        pip_monitor.assert_clean()
                        if instance_file.is_file():
                            try:
                                candidate = json.loads(instance_file.read_text("utf-8"))
                            except (OSError, ValueError):
                                candidate = None
                            if isinstance(candidate, dict):
                                pid_val = int(candidate.get("launcher_pid") or 0)
                                if launcher is None and pid_val > 0:
                                    launcher = launch_job.open_member(pid_val)
                                if (candidate.get("mode") in {"edge_app", "browser_tray", "fallback_window"}
                                        and int(candidate.get("window_hwnd") or 0) > 0):
                                    active_instance = candidate
                        if not api_ready:
                            try:
                                with gate.http.open(gate.base_url + "/api/health", timeout=1) as resp:
                                    if json.load(resp).get("status") == "ok":
                                        with gate.http.open(gate.base_url + "/api/workspaces", timeout=5) as ws_resp:
                                            if ws_resp.status == 200 and isinstance(json.load(ws_resp), list):
                                                api_ready = True
                            except (HTTPError, URLError, TimeoutError, OSError, ValueError):
                                pass
                        if active_instance is not None and api_ready and launcher is not None:
                            require(launcher.pid == active_instance["launcher_pid"], "桌面启动进程身份已变化。")
                            return active_instance, launcher
                        if launcher is not None and launcher.poll() is not None:
                            tail = log_file.read_text("utf-8", errors="replace")[-3000:] if log_file.is_file() else ""
                            raise RuntimeError(f"{phase_label} 桌面启动器提前退出：{tail}")
                        time.sleep(0.15)
                    tail = log_file.read_text("utf-8", errors="replace")[-3000:] if log_file.is_file() else ""
                    raise RuntimeError(f"{phase_label} 超过等待时限（api_ready={api_ready}, instance={active_instance}）：{tail}")

                first_phase = "断网首启" if args.require_offline else "首启"
                with gate.step(f"桌面入口 CableSimPro.cmd {first_phase}：零 pip 子进程、预置种子库加载"):
                    first_instance, first_launcher = wait_desktop_instance_ready(first_phase)
                    pip_monitor.assert_clean()
                    require(not (data_dir / "programs").exists() and not (root / ".venv").exists(),
                            "桌面预装包首启不应创建 programs/ 离线副本或 .venv。")
                    require((data_dir / "engineering.sqlite").is_file() and (data_dir / "engineering.seed.json").is_file(),
                            "用户数据目录未加载预置种子数据库。")
                    log_text = desktop_log.read_text("utf-8", errors="replace") if desktop_log.is_file() else ""
                    require("已加载预置发布工程示例" in log_text, "desktop.log 未记录预置种子库加载完成。")
                    require("install_release" not in log_text and "pip install" not in log_text.lower(),
                            "desktop.log 出现了离线安装或 pip 记录。")
                    receipt_path = data_dir / "installations" / (manifest["build_id"] + ".json")
                    require(receipt_path.is_file(), "首启未写入完整载荷校验收据。")
                    receipt = json.loads(receipt_path.read_text("utf-8"))
                    require(receipt.get("in_place") is True and receipt.get("preinstalled") is True
                            and receipt.get("complete_payload_verified") is True,
                            "首启收据内容不符合预装完整载荷契约：" + json.dumps(receipt, ensure_ascii=False))
                    gate.artifact("installation-receipt.json", receipt)
                    gate.artifact("desktop-first-instance.json", first_instance)
                    gate.artifact("python-runtime-verification.json", preinstalled_runtime_identity(root, environment))
                    release = gate.api("GET", "/api/release-info")
                    require(release["build_id"] == manifest["build_id"], "健康服务不是刚解压的发行版本。")
                    gate.artifact("running-release.json", release)
                    if args.require_offline:
                        gate.result["offline"]["installed_after_start_probes"] = installed_offline_probe(bundled_py, environment)

                gate.frontend_assets(manifest)
                with gate.step("只读安装目录完成已保存型号的 CAD 预览"):
                    gate.artifact("desktop-cad-preview.json", desktop_cad_preview(gate))
                with gate.step("重复运行桌面入口仍使用本次工作台窗口"):
                    launch_desktop()
                    time.sleep(.5)
                    repeated = json.loads((data_dir / "desktop-instance.json").read_text("utf-8"))
                    require(all(repeated[key] == first_instance[key] for key in ("launcher_pid", "window_hwnd")),
                            "重复启动改变了桌面实例或窗口。")
                    gate.artifact("desktop-single-instance.json", {"same_launcher": True, "same_window": True})
                gate.result["agent"] = verify_agent(gate, agent_port=8111, manifest=manifest,
                                                    log=data_dir / "logs/desktop.log", data_dir=data_dir)
                gate.result["agent"]["node"] = {
                    "executable": str(bundled_node_exe),
                    "system_node_on_path": False,
                    "runtime": manifest["node_runtime"]["version"],
                }
                gate.exports()
                pip_monitor.assert_clean()
                if args.require_offline:
                    gate.result["offline"]["after_export_probes"] = offline_probe()
                    gate.result["offline"]["installed_after_export_probes"] = installed_offline_probe(bundled_py, environment)

                with gate.step("发送 WM_CLOSE 关闭桌面窗口并断言 8100/8111 监听全部释放与解压目录零写入"):
                    close_report = _close_desktop_window_and_verify_reaped(gate, data_dir, first_instance,
                                                                          launcher=first_launcher)
                    close_report["active_job_processes"] = launch_job.active_count()
                    require(close_report["active_job_processes"] == 0, "首次关窗后桌面 Job 仍有运行中的进程。")
                    tree_after = _snapshot_tree(root)
                    require(tree_after == tree_before, "首启与运行期间修改了解压安装目录文件。")
                    gate.artifact("desktop-close-verification.json", {**close_report, "install_dir_untouched": True})

                with gate.step("桌面入口热启动并再次关窗释放 8100/8111"):
                    warm_t0 = time.perf_counter()
                    second_instance, second_launcher = wait_desktop_instance_ready("热启动")
                    warm_elapsed_s = round(time.perf_counter() - warm_t0, 3)
                    workspaces_after = gate.api("GET", "/api/workspaces")
                    require(len(workspaces_after) >= 2, "热启动后已有工程库未能正常读取。")
                    warm_close = _close_desktop_window_and_verify_reaped(gate, data_dir, second_instance,
                                                                        launcher=second_launcher)
                    warm_close["active_job_processes"] = launch_job.active_count()
                    require(warm_close["active_job_processes"] == 0, "热启动关窗后桌面 Job 仍有运行中的进程。")
                    pip_monitor.assert_clean()
                    gate.artifact("desktop-warm-restart.json", {
                        "warm_ready_elapsed_s": warm_elapsed_s,
                        "instance": second_instance,
                        "close": warm_close,
                        "observed_python_processes": pip_monitor.observed_python,
                    })

        gate.result["status"] = "passed"
    except Exception as error:
        gate.result.update(status="failed", error=str(error), error_type=type(error).__name__)
    finally:
        gate.result["elapsed_s"] = round(time.monotonic() - started, 3)
        (output / "result.json").write_text(json.dumps(gate.result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"status": gate.result["status"], "report": str(output / "result.json"),
                      "error": gate.result.get("error")}, ensure_ascii=False), flush=True)
    return 0 if gate.result["status"] == "passed" else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--archive", type=Path)
    mode.add_argument("--windows-firewall-preflight", action="store_true",
                      help="Verify the actual Windows guard before building a release; no installation claim.")
    parser.add_argument("--output", type=Path, required=True, help="New evidence directory; no generated files are committed.")
    parser.add_argument("--timeout-seconds", type=int, default=900)
    parser.add_argument("--temp-dir", type=Path, help="Parent directory for temporary desktop verification files.")
    parser.add_argument("--require-offline", choices=("linux-network-namespace", "windows-firewall"))
    parser.add_argument("--desktop-entry", action="store_true",
                        help="Verify preinstalled Windows archive via CableSimPro.cmd desktop launcher, zero pip, and WM_CLOSE port reaping.")
    args = parser.parse_args()
    require(args.timeout_seconds > 0, "等待时限须为正数。")
    output = args.output.resolve()
    require(not output.exists(), "验收输出目录已存在，拒绝覆盖。")
    output.mkdir(parents=True)
    if args.windows_firewall_preflight:
        return firewall_preflight(output, args.timeout_seconds)
    gate = InstallationGate(output, args.timeout_seconds)
    if args.desktop_entry:
        return run_desktop_entry_acceptance(args, gate, output)
    process = None
    started = time.monotonic()
    try:
        if not args.require_offline:
            gate.result["offline"] = {"status": "云端无法验证", "reason": "此次运行没有启用操作系统禁网。"}
        # A fresh short Windows path exercises ordinary MAX_PATH-compatible
        # destinations even when the hosted runner enables long paths globally.
        with TemporaryDirectory(prefix="cs-" if os.name == "nt" else "cablesim-install-",
                                dir=Path.home() if os.name == "nt" else None) as directory:
            temporary = Path(directory)
            with gate.step("从发行压缩包解压到全新目录"):
                archive = args.archive.resolve()
                root = extract_release(archive, temporary)
                with archive.open("rb") as stream:
                    gate.result["archive"] = {"name": archive.name, "sha256": file_digest(stream, "sha256").hexdigest()}
                manifest = json.loads((root / "release-manifest.json").read_text("utf-8"))
                require(isinstance(manifest.get("build_id"), str) and len(manifest["build_id"]) == 64
                        and all(value in "0123456789abcdef" for value in manifest["build_id"]), "发行标识无效。")
                gate.result["build_id"] = manifest["build_id"]
                gate.artifact("release-manifest.json", manifest)
            environment = no_node_environment(temporary)
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
                with socket.socket() as second:
                    second.bind(("127.0.0.1", 0))
                    agent_port = second.getsockname()[1]
            gate.base_url = f"http://127.0.0.1:{port}"
            configuration = root / "acceptance.toml"
            configuration.write_text("[server]\nhost = \"127.0.0.1\"\nport = " + str(port)
                                     + "\nopen_browser = false\nstartup_timeout_seconds = " + str(min(args.timeout_seconds, 1800))
                                     + "\n[storage]\ndata_dir = "
                                     + json.dumps(str(temporary / "data"))
                                     + "\n[initialization]\nseed_examples = true\n[model]\nbase_url = \"\"\nmodel = \"\"\napi_key_env = \"CABLESIM_LLM_API_KEY\"\n"
                                     + "[agent]\nenabled = true\nport = " + str(agent_port) + "\n", encoding="utf-8")
            release_spec = importlib.util.spec_from_file_location("cablesim_bundle_release_support", root / "scripts/release_support.py")
            release_support = importlib.util.module_from_spec(release_spec)
            release_spec.loader.exec_module(release_support)
            installed = release_support.installation(temporary / "data", manifest["build_id"])
            interpreter = installed / ".venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
            if os.name == "nt":
                with gate.step("真实 wheel 路径满足 Windows 默认长度限制"):
                    defaults = release_support.config(root / "release.toml")
                    default_app = release_support.installation(defaults["data_dir"], manifest["build_id"])
                    # This is a conservative path calculation, not a registry
                    # change or a claim that this runner disables long paths.
                    sidecar_files = [name for name in manifest["files"] if name.startswith(("agent/", "runtime/node/"))]
                    require(bool(sidecar_files), "发行清单没有 Agent 边车与 Node.js 文件。")
                    default_policy = release_support.windows_path_policy(default_app, root / "wheelhouse",
                                                                          long_paths_enabled=False, payload=sidecar_files)
                    actual_policy = release_support.windows_path_policy(installed, root / "wheelhouse",
                                                                         long_paths_enabled=False, payload=sidecar_files)
                    gate.artifact("windows-default-paths.json", {
                        "actual_registry_long_paths_enabled": release_support.windows_long_paths_enabled(),
                        "default_data_dir": str(defaults["data_dir"]), "default_path_policy": default_policy,
                        "acceptance_data_dir": str(temporary / "data"), "acceptance_path_policy": actual_policy,
                        "registry_changed": False})
            # Include both actual base executables: a Windows venv may delegate
            # to its base interpreter, which must not bypass the firewall.
            source_python = base_python(root)
            installed_python = installed / source_python.relative_to(root)
            source_node = bundled_node(root)
            installed_node = installed / source_node.relative_to(root)
            guard = (windows_firewall(temporary, interpreter, gate,
                                      additional_programs=(source_python, installed_python, source_node, installed_node))
                     if args.require_offline == "windows-firewall" else nullcontext())
            with guard:
                if args.require_offline:
                    with gate.step("操作系统禁网及实际外网连接探测"):
                        gate.result["offline"] = {"enforcement": args.require_offline, "probes": offline_probe()}
                command = public_command(root, configuration)
                gate.artifact("installation-command.json", {"argv": command, "default_start": True,
                                                            "node_available": False, "system_python_available": False,
                                                            "cwd": str(root), "discovery": assert_no_system_interpreters(environment),
                                                            "combined_log": "startup.log"})
                with (output / "startup.log").open("wb") as log:
                    process = subprocess.Popen(command,
                                               cwd=root, env=environment, stdout=log, stderr=subprocess.STDOUT,
                                               start_new_session=os.name != "nt",
                                               creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0)
                    try:
                        with gate.step("发行包默认一条命令：无 Node、离线安装并启动"):
                            gate.wait_ready(process)
                            receipt = json.loads((temporary / "data/installations" / (manifest["build_id"] + ".json")).read_text("utf-8"))
                            require(Path(receipt["app_dir"]).resolve() == installed.resolve() and interpreter.is_file(),
                                    "安装回执未指向预期的发行环境。")
                            gate.artifact("installation-receipt.json", receipt)
                            gate.artifact("python-runtime-verification.json", runtime_identity(installed, environment))
                            if args.require_offline:
                                gate.result["offline"]["installed_after_start_probes"] = installed_offline_probe(interpreter, environment)
                        gate.frontend_assets(manifest)
                        gate.result["agent"] = verify_agent(gate, agent_port=agent_port, manifest=manifest,
                                                            log=output / "startup.log", data_dir=temporary / "data")
                        gate.result["agent"]["node"] = {"executable": str(installed_node), "system_node_on_path": False,
                                                        "runtime": manifest["node_runtime"]["version"]}
                        if sys.platform == "linux":
                            with gate.step("实际 CAD 插件进程加载发行包私有图形运行库"):
                                gate.artifact("native-runtime-manifest.json", json.loads(
                                    (installed / "runtime/native-manifest.json").read_text("utf-8")))
                                gate.artifact("linux-graphics-runtime.json", linux_graphics_probe(
                                    interpreter, configuration, installed, environment))
                        gate.exports()
                        if args.require_offline:
                            gate.result["offline"]["after_export_probes"] = offline_probe()
                            gate.result["offline"]["installed_after_export_probes"] = installed_offline_probe(interpreter, environment)
                    finally:
                        stop_process(process)
                        process = None
                # Remove the entire original extraction, not just its launcher.
                # The installed base and stdlib must survive independently.
                saved_configuration = temporary / "restart.toml"
                shutil.copy2(configuration, saved_configuration)
                shutil.rmtree(root)
                require(not root.exists(), "Original extraction was not removed")
                restart_command = public_command(installed, saved_configuration)
                with (output / "restart.log").open("wb") as log:
                    process = subprocess.Popen(restart_command, cwd=installed, env=environment,
                                               stdout=log, stderr=subprocess.STDOUT,
                                               start_new_session=os.name != "nt",
                                               creationflags=subprocess.CREATE_NEW_PROCESS_GROUP if os.name == "nt" else 0)
                    try:
                        with gate.step("Restart public launcher after removing the original extraction"):
                            gate.wait_ready(process)
                            identity = runtime_identity(installed, environment)
                            identity.update(original_extraction_removed=True, argv=restart_command)
                            gate.artifact("python-runtime-relocation.json", identity)
                            if args.require_offline:
                                gate.result["offline"]["after_relocation_probes"] = installed_offline_probe(interpreter, environment)
                    finally:
                        stop_process(process)
                        process = None
        gate.result["status"] = "passed"
    except Exception as error:
        gate.result.update(status="failed", error=str(error), error_type=type(error).__name__)
    finally:
        if process is not None:
            stop_process(process)
        gate.result["elapsed_s"] = round(time.monotonic() - started, 3)
        (output / "result.json").write_text(json.dumps(gate.result, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"status": gate.result["status"], "report": str(output / "result.json"), "error": gate.result.get("error")}, ensure_ascii=False), flush=True)
    return 0 if gate.result["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
