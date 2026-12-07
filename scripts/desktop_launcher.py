"""Windows desktop launcher for CableSimPro (run via pythonw.exe).

Responsibilities:
- Enforce a single-instance lock per user data directory (%LOCALAPPDATA%\\CableSimPro);
  repeated double-clicks focus the running window instead of starting another server.
- Immediately show a native borderless tkinter logo splash using design/brand/ assets.
- Atomically assign scripts/run_release.py (ports 8100 + 8111 Agent sidecar) and
  Microsoft Edge (--app with isolated --user-data-dir) into dedicated kill-on-close
  Windows Job Objects during CreateProcessW via PROC_THREAD_ATTRIBUTE_JOB_LIST.
- Degrade cleanly when Edge is absent, fails to launch, or times out creating a window:
  open the default browser, verify browser and system-tray registration results, show
  the local URL and exit instructions, and retain a visible Exit control window if tray
  registration or browser launch fails.
- Reap the entire process tree when closed so ports 8100 and 8111 leave zero listeners.
"""
from __future__ import annotations

import argparse
import base64
import ctypes
from ctypes import wintypes
from hashlib import sha256
import json
import os
from pathlib import Path
import queue
import re
import shutil
import struct
import subprocess
import sys
import threading
import time
import webbrowser

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.release_support import (
    MANIFEST,
    ROOT,
    atomic_json,
    config,
    environment,
    preinstalled_python,
    python_path,
    utf8_output,
)

APP_TITLE = "CableSimPro"
APP_SUBTITLE = "电缆型号与载流量工作台"
ERROR_ALREADY_EXISTS = 183
WAIT_OBJECT_0 = 0
WAIT_TIMEOUT = 0x00000102
EVENT_MODIFY_STATE = 0x0002
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_INFO_BASIC_ACCOUNTING = 1
JOB_OBJECT_INFO_BASIC_PROCESS_ID_LIST = 3
JOB_OBJECT_INFO_EXTENDED_LIMIT = 9

PROC_THREAD_ATTRIBUTE_HANDLE_LIST = 0x00020002
PROC_THREAD_ATTRIBUTE_JOB_LIST = 0x0002000D
STARTF_USESTDHANDLES = 0x00000100
CREATE_NEW_PROCESS_GROUP = 0x00000200
CREATE_UNICODE_ENVIRONMENT = 0x00000400
EXTENDED_STARTUPINFO_PRESENT = 0x00080000
CREATE_NO_WINDOW = 0x08000000

SW_SHOW = 5
SW_RESTORE = 9
GW_OWNER = 4
GA_ROOT = 2
ASFW_ANY = 0xFFFFFFFF
MB_OK = 0x00000000
MB_ICONERROR = 0x00000010

WS_OVERLAPPED = 0x00000000
WS_CAPTION = 0x00C00000
WS_SYSMENU = 0x00080000
WS_MINIMIZEBOX = 0x00020000
WS_VISIBLE = 0x10000000
WS_CHILD = 0x40000000
WS_TABSTOP = 0x00010000
BS_DEFPUSHBUTTON = 0x00000001

WM_CREATE = 0x0001
WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_COMMAND = 0x0111
WM_TIMER = 0x0113
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_CONTEXTMENU = 0x007B
WM_APP = 0x8000
WM_TRAYICON = WM_APP + 41

NIM_ADD = 0x00000000
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
NIF_INFO = 0x00000010
NIIF_INFO = 0x00000001
IMAGE_ICON = 1
LR_LOADFROMFILE = 0x00000010
LR_DEFAULTSIZE = 0x00000040
IDI_APPLICATION = 32512
MF_STRING = 0x00000000
MF_SEPARATOR = 0x00000800
TPM_RIGHTBUTTON = 0x0002
TPM_BOTTOMALIGN = 0x0020
MENU_OPEN_ID = 1001
MENU_EXIT_ID = 1002
TRAY_TIMER_ID = 1


def default_user_data_dir() -> Path:
    """Resolve %LOCALAPPDATA%\\CableSimPro (or XDG/home fallback outside Windows)."""
    if os.name == "nt":
        local_app_data = os.environ.get("LOCALAPPDATA")
        base = Path(local_app_data) if local_app_data else (Path.home() / "AppData/Local")
        return (base / "CableSimPro").resolve()
    xdg = os.environ.get("XDG_DATA_HOME")
    base = Path(xdg) if xdg else (Path.home() / ".local/share")
    return (base / "CableSimPro").resolve()


def scope_hash(data_dir: Path) -> str:
    normalized = os.path.normcase(str(data_dir.resolve()))
    return sha256(normalized.encode("utf-8")).hexdigest()[:16]


def ensure_desktop_config(app_root: Path, data_dir: Path) -> Path:
    """Create or load %LOCALAPPDATA%\\CableSimPro\\release.toml with data_dir bound there."""
    data_dir.mkdir(parents=True, exist_ok=True)
    target = data_dir / "release.toml"
    if not target.is_file():
        template_path = app_root / "release.toml"
        if template_path.is_file():
            text = template_path.read_text("utf-8")
            text = re.sub(r'(?m)^(\s*open_browser\s*=\s*)(?:true|false)\b', r"\1false", text)
            text = re.sub(r'(?m)^(\s*data_dir\s*=\s*).*$', r'\1"."', text)
        else:
            text = (
                '[server]\nhost = "127.0.0.1"\nport = 8100\nopen_browser = false\n'
                'startup_timeout_seconds = 300\ntrusted_hosts = []\n\n'
                '[storage]\ndata_dir = "."\n\n'
                '[initialization]\nseed_examples = true\n\n'
                '[model]\nbase_url = ""\nmodel = ""\napi_key_env = "CABLESIM_LLM_API_KEY"\n\n'
                '[agent]\nenabled = true\nport = 8111\n'
            )
        target.write_text(text, encoding="utf-8", newline="\n")
    return target


def extract_ico_png(ico_path: Path) -> bytes | None:
    """Extract the largest embedded PNG frame from a Windows .ico file without Pillow."""
    if not ico_path.is_file():
        return None
    raw = ico_path.read_bytes()
    if len(raw) < 6:
        return None
    reserved, kind, count = struct.unpack_from("<HHH", raw, 0)
    if reserved != 0 or kind != 1 or count < 1 or len(raw) < 6 + count * 16:
        return None
    best_bytes: bytes | None = None
    best_area = -1
    for index in range(count):
        width, height, _, _, _, _, size, offset = struct.unpack_from("<BBBBHHII", raw, 6 + index * 16)
        real_w = 256 if width == 0 else width
        real_h = 256 if height == 0 else height
        end = offset + size
        if end <= len(raw) and raw[offset:offset + 8] == b"\x89PNG\r\n\x1a\n":
            area = real_w * real_h
            if area > best_area:
                best_area = area
                best_bytes = raw[offset:end]
    return best_bytes


def find_edge_executable() -> Path | None:
    """Locate Microsoft Edge (msedge.exe) on Windows x64; respect test overrides."""
    if os.environ.get("CABLESIM_DISABLE_EDGE") == "1":
        return None
    override = os.environ.get("CABLESIM_EDGE_PATH")
    if override is not None:
        candidate = Path(override)
        return candidate if override and candidate.is_file() else None
    if os.name != "nt":
        for name in ("microsoft-edge", "microsoft-edge-stable", "msedge"):
            found = shutil.which(name)
            if found:
                return Path(found)
        return None
    import winreg

    for hive in (winreg.HKEY_LOCAL_MACHINE, winreg.HKEY_CURRENT_USER):
        for subkey in (
            r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe",
            r"SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe",
        ):
            try:
                with winreg.OpenKey(hive, subkey) as key:
                    value, _ = winreg.QueryValueEx(key, "")
                    if isinstance(value, str) and value and Path(value).is_file():
                        return Path(value)
            except OSError:
                pass
    roots = [
        os.environ.get("ProgramFiles(x86)"),
        os.environ.get("ProgramFiles"),
        os.environ.get("LOCALAPPDATA"),
    ]
    for root in roots:
        if not root:
            continue
        candidate = Path(root) / "Microsoft/Edge/Application/msedge.exe"
        if candidate.is_file():
            return candidate
    found = shutil.which("msedge.exe") or shutil.which("msedge")
    return Path(found) if found else None


def open_default_browser(url: str) -> bool:
    """Open URL in the user's default browser and report whether launch succeeded."""
    if os.environ.get("CABLESIM_DISABLE_DEFAULT_BROWSER") == "1":
        return False
    if os.name == "nt" and hasattr(os, "startfile"):
        try:
            os.startfile(url)  # type: ignore[attr-defined]
            return True
        except OSError:
            pass
    try:
        return bool(webbrowser.open(url))
    except Exception:
        return False


def append_log_safe(log_path: Path, line: str) -> None:
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        with log_path.open("a", encoding="utf-8", errors="replace") as stream:
            stream.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {line.rstrip()}\n")
    except OSError:
        pass


if os.name == "nt":
    LRESULT = ctypes.c_ssize_t
    ULONG_PTR = ctypes.c_size_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

    try:
        # Reuse backend/plugin_host/process.py's PROC_THREAD_ATTRIBUTE_JOB_LIST structs directly
        # whenever backend dependencies are installed, without modifying sealed plugin_host files.
        from backend.plugin_host.process import (
            Accounting as BasicAccounting,
            ExtendedLimits,
            ExtendedStartup,
            ProcessInfo,
            StartupInfo,
            checked as _checked_win32,
            kernel_api as _plugin_host_kernel_api,
        )
    except Exception:
        class BasicLimits(ctypes.Structure):
            _fields_ = [
                ("process_time", ctypes.c_longlong),
                ("job_time", ctypes.c_longlong),
                ("flags", wintypes.DWORD),
                ("minimum_working_set", ctypes.c_size_t),
                ("maximum_working_set", ctypes.c_size_t),
                ("active_process_limit", wintypes.DWORD),
                ("affinity", ctypes.c_size_t),
                ("priority", wintypes.DWORD),
                ("scheduling", wintypes.DWORD),
            ]

        class ExtendedLimits(ctypes.Structure):
            _fields_ = [
                ("basic", BasicLimits),
                ("io_counters", ctypes.c_ulonglong * 6),
                ("process_memory", ctypes.c_size_t),
                ("job_memory", ctypes.c_size_t),
                ("peak_process_memory", ctypes.c_size_t),
                ("peak_job_memory", ctypes.c_size_t),
            ]

        class BasicAccounting(ctypes.Structure):
            _fields_ = [
                ("times", ctypes.c_longlong * 4),
                ("page_faults", wintypes.DWORD),
                ("total_processes", wintypes.DWORD),
                ("active_processes", wintypes.DWORD),
                ("terminated_processes", wintypes.DWORD),
            ]

        class StartupInfo(ctypes.Structure):
            _fields_ = [
                ("size", wintypes.DWORD), ("reserved", wintypes.LPWSTR), ("desktop", wintypes.LPWSTR),
                ("title", wintypes.LPWSTR), ("x", wintypes.DWORD), ("y", wintypes.DWORD),
                ("width", wintypes.DWORD), ("height", wintypes.DWORD), ("x_chars", wintypes.DWORD),
                ("y_chars", wintypes.DWORD), ("fill", wintypes.DWORD), ("flags", wintypes.DWORD),
                ("show", wintypes.WORD), ("reserved_size", wintypes.WORD), ("reserved_data", ctypes.c_void_p),
                ("stdin", wintypes.HANDLE), ("stdout", wintypes.HANDLE), ("stderr", wintypes.HANDLE),
            ]

        class ExtendedStartup(ctypes.Structure):
            _fields_ = [("info", StartupInfo), ("attributes", ctypes.c_void_p)]

        class ProcessInfo(ctypes.Structure):
            _fields_ = [
                ("process", wintypes.HANDLE), ("thread", wintypes.HANDLE),
                ("pid", wintypes.DWORD), ("tid", wintypes.DWORD),
            ]

        def _checked_win32(value):
            if not value:
                raise ctypes.WinError(ctypes.get_last_error())
            return value

        _plugin_host_kernel_api = None

    class WNDCLASSEXW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.UINT),
            ("style", wintypes.UINT),
            ("lpfnWndProc", WNDPROC),
            ("cbClsExtra", ctypes.c_int),
            ("cbWndExtra", ctypes.c_int),
            ("hInstance", wintypes.HINSTANCE),
            ("hIcon", wintypes.HICON),
            ("hCursor", wintypes.HANDLE),
            ("hbrBackground", wintypes.HBRUSH),
            ("lpszMenuName", wintypes.LPCWSTR),
            ("lpszClassName", wintypes.LPCWSTR),
            ("hIconSm", wintypes.HICON),
        ]

    class NOTIFYICONDATAW(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("hWnd", wintypes.HWND),
            ("uID", wintypes.UINT),
            ("uFlags", wintypes.UINT),
            ("uCallbackMessage", wintypes.UINT),
            ("hIcon", wintypes.HICON),
            ("szTip", wintypes.WCHAR * 128),
            ("dwState", wintypes.DWORD),
            ("dwStateMask", wintypes.DWORD),
            ("szInfo", wintypes.WCHAR * 256),
            ("uTimeoutOrVersion", wintypes.UINT),
            ("szInfoTitle", wintypes.WCHAR * 64),
            ("dwInfoFlags", wintypes.DWORD),
        ]

    def _kernel32():
        api = _plugin_host_kernel_api() if _plugin_host_kernel_api is not None else ctypes.WinDLL("kernel32", use_last_error=True)
        signatures = {
            "CreateJobObjectW": ([ctypes.c_void_p, wintypes.LPCWSTR], wintypes.HANDLE),
            "SetInformationJobObject": ([wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD], wintypes.BOOL),
            "QueryInformationJobObject": (
                [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p],
                wintypes.BOOL,
            ),
            "AssignProcessToJobObject": ([wintypes.HANDLE, wintypes.HANDLE], wintypes.BOOL),
            "TerminateJobObject": ([wintypes.HANDLE, wintypes.UINT], wintypes.BOOL),
            "TerminateProcess": ([wintypes.HANDLE, wintypes.UINT], wintypes.BOOL),
            "InitializeProcThreadAttributeList": (
                [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, ctypes.POINTER(ctypes.c_size_t)],
                wintypes.BOOL,
            ),
            "UpdateProcThreadAttribute": (
                [ctypes.c_void_p, wintypes.DWORD, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p],
                wintypes.BOOL,
            ),
            "DeleteProcThreadAttributeList": ([ctypes.c_void_p], None),
            "CreateProcessW": (
                [
                    wintypes.LPCWSTR, wintypes.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, wintypes.BOOL,
                    wintypes.DWORD, ctypes.c_void_p, wintypes.LPCWSTR,
                    ctypes.POINTER(ExtendedStartup), ctypes.POINTER(ProcessInfo),
                ],
                wintypes.BOOL,
            ),
            "CreateMutexW": ([ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
            "CreateEventW": ([ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
            "OpenEventW": ([wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
            "SetEvent": ([wintypes.HANDLE], wintypes.BOOL),
            "WaitForSingleObject": ([wintypes.HANDLE, wintypes.DWORD], wintypes.DWORD),
            "GetExitCodeProcess": ([wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)], wintypes.BOOL),
            "GetModuleHandleW": ([wintypes.LPCWSTR], wintypes.HMODULE),
            "CloseHandle": ([wintypes.HANDLE], wintypes.BOOL),
        }
        for name, (argtypes, restype) in signatures.items():
            fn = getattr(api, name)
            fn.argtypes, fn.restype = argtypes, restype
        return api

    def _user32():
        api = ctypes.WinDLL("user32", use_last_error=True)
        signatures = {
            "AllowSetForegroundWindow": ([wintypes.DWORD], wintypes.BOOL),
            "IsWindow": ([wintypes.HWND], wintypes.BOOL),
            "IsWindowVisible": ([wintypes.HWND], wintypes.BOOL),
            "IsIconic": ([wintypes.HWND], wintypes.BOOL),
            "ShowWindow": ([wintypes.HWND, ctypes.c_int], wintypes.BOOL),
            "SetForegroundWindow": ([wintypes.HWND], wintypes.BOOL),
            "BringWindowToTop": ([wintypes.HWND], wintypes.BOOL),
            "GetWindow": ([wintypes.HWND, wintypes.UINT], wintypes.HWND),
            "GetAncestor": ([wintypes.HWND, wintypes.UINT], wintypes.HWND),
            "EnumWindows": ([WNDENUMPROC, wintypes.LPARAM], wintypes.BOOL),
            "GetWindowThreadProcessId": ([wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], wintypes.DWORD),
            "MessageBoxW": ([wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT], ctypes.c_int),
            "RegisterClassExW": ([ctypes.POINTER(WNDCLASSEXW)], wintypes.ATOM),
            "UnregisterClassW": ([wintypes.LPCWSTR, wintypes.HINSTANCE], wintypes.BOOL),
            "CreateWindowExW": (
                [
                    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
                ],
                wintypes.HWND,
            ),
            "DestroyWindow": ([wintypes.HWND], wintypes.BOOL),
            "DefWindowProcW": ([wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM], LRESULT),
            "GetMessageW": ([ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT], wintypes.BOOL),
            "TranslateMessage": ([ctypes.POINTER(wintypes.MSG)], wintypes.BOOL),
            "DispatchMessageW": ([ctypes.POINTER(wintypes.MSG)], LRESULT),
            "PostMessageW": ([wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM], wintypes.BOOL),
            "PostQuitMessage": ([ctypes.c_int], None),
            "LoadImageW": (
                [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.UINT],
                wintypes.HANDLE,
            ),
            "LoadIconW": ([wintypes.HINSTANCE, wintypes.LPCWSTR], wintypes.HICON),
            "DestroyIcon": ([wintypes.HICON], wintypes.BOOL),
            "CreatePopupMenu": ([], wintypes.HMENU),
            "AppendMenuW": ([wintypes.HMENU, wintypes.UINT, ULONG_PTR, wintypes.LPCWSTR], wintypes.BOOL),
            "TrackPopupMenu": (
                [wintypes.HMENU, wintypes.UINT, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND, ctypes.c_void_p],
                wintypes.BOOL,
            ),
            "DestroyMenu": ([wintypes.HMENU], wintypes.BOOL),
            "GetCursorPos": ([ctypes.POINTER(wintypes.POINT)], wintypes.BOOL),
            "SetTimer": ([wintypes.HWND, ULONG_PTR, wintypes.UINT, ctypes.c_void_p], ULONG_PTR),
            "KillTimer": ([wintypes.HWND, ULONG_PTR], wintypes.BOOL),
        }
        for name, (argtypes, restype) in signatures.items():
            fn = getattr(api, name)
            fn.argtypes, fn.restype = argtypes, restype
        return api

    def _shell32():
        api = ctypes.WinDLL("shell32", use_last_error=True)
        api.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
        api.Shell_NotifyIconW.restype = wintypes.BOOL
        return api


def enable_hidpi() -> None:
    if os.name != "nt":
        return
    try:
        ctypes.WinDLL("shcore").SetProcessDpiAwareness(2)
        return
    except (OSError, AttributeError):
        pass
    try:
        ctypes.WinDLL("user32").SetProcessDPIAware()
    except (OSError, AttributeError):
        pass


def show_error_dialog(message: str) -> None:
    if os.name == "nt" and os.environ.get("CABLESIM_SUPPRESS_ERROR_MODAL") != "1":
        _user32().MessageBoxW(None, message, APP_TITLE + " 启动失败", MB_OK | MB_ICONERROR)
    else:
        print(APP_TITLE + " 启动失败：" + message, file=sys.stderr, flush=True)


def top_level_tk_hwnd(widget) -> int:
    try:
        inner = int(widget.winfo_id())
    except Exception:
        return 0
    if os.name == "nt" and inner:
        root = int(_user32().GetAncestor(wintypes.HWND(inner), GA_ROOT) or 0)
        return root or inner
    return inner


class JobProcess:
    """Popen-compatible process wrapper created atomically inside a Windows Job Object."""

    def __init__(self, api, process_handle, pid: int, *, stdin=None, stdout=None) -> None:
        self._api = api
        self._handle = process_handle
        self.pid = pid
        self.stdin = stdin
        self.stdout = stdout
        self.returncode: int | None = None

    def poll(self) -> int | None:
        if self.returncode is not None:
            return self.returncode
        if not self._handle:
            self.returncode = 0
            return 0
        wait = self._api.WaitForSingleObject(self._handle, 0)
        if wait == WAIT_TIMEOUT:
            return None
        code = wintypes.DWORD(0)
        if self._api.GetExitCodeProcess(self._handle, ctypes.byref(code)):
            self.returncode = int(code.value)
        else:
            self.returncode = 1
        self.close_handle()
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        if self.returncode is not None:
            return self.returncode
        if not self._handle:
            self.returncode = 0
            return 0
        ms = 0xFFFFFFFF if timeout is None else max(0, int(timeout * 1000))
        wait = self._api.WaitForSingleObject(self._handle, ms)
        if wait == WAIT_TIMEOUT:
            raise subprocess.TimeoutExpired(cmd=f"pid={self.pid}", timeout=timeout or 0)
        code = wintypes.DWORD(0)
        if self._api.GetExitCodeProcess(self._handle, ctypes.byref(code)):
            self.returncode = int(code.value)
        else:
            self.returncode = 1
        self.close_handle()
        return self.returncode

    def kill(self) -> None:
        if self._handle and self.returncode is None:
            self._api.TerminateProcess(self._handle, 1)

    def close_handle(self) -> None:
        if self._handle:
            handle, self._handle = self._handle, None
            self._api.CloseHandle(handle)

    def __del__(self) -> None:
        try:
            self.close_handle()
        except Exception:
            pass


class WindowsJobTree:
    """Kill-on-close anonymous Windows Job Object with atomic CreateProcessW assignment."""

    def __init__(self) -> None:
        self._api = _kernel32() if os.name == "nt" else None
        self.handle = None
        self._allocate()

    def _allocate(self) -> None:
        if self._api is None or self.handle:
            return
        job = self._api.CreateJobObjectW(None, None)
        if not job:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimits()
        limits.basic.flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self._api.SetInformationJobObject(
            job, JOB_OBJECT_INFO_EXTENDED_LIMIT, ctypes.byref(limits), ctypes.sizeof(limits)
        ):
            self._api.CloseHandle(job)
            raise ctypes.WinError(ctypes.get_last_error())
        self.handle = job

    def spawn(
        self,
        command: list[str],
        *,
        cwd: Path,
        env: dict[str, str] | None = None,
        pipe_stdio: bool = False,
        no_window: bool = False,
    ) -> JobProcess | subprocess.Popen:
        """Launch a child process atomically inside this Job Object via PROC_THREAD_ATTRIBUTE_JOB_LIST."""
        if self._api is None:
            if pipe_stdio:
                return subprocess.Popen(
                    command, cwd=cwd, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT, text=True, encoding="utf-8", errors="replace", bufsize=1,
                )
            return subprocess.Popen(command, cwd=cwd, env=env)

        import msvcrt

        self._allocate()
        assert self.handle is not None

        stdin_r = stdin_w = out_r = out_w = None
        stdin_stream = stdout_stream = None
        attributes = None
        initialized = False
        process_info = ProcessInfo()
        handed_off = False
        try:
            attr_count = 2 if pipe_stdio else 1
            size = ctypes.c_size_t()
            self._api.InitializeProcThreadAttributeList(None, attr_count, 0, ctypes.byref(size))
            attributes = ctypes.create_string_buffer(size.value)
            _checked_win32(self._api.InitializeProcThreadAttributeList(attributes, attr_count, 0, ctypes.byref(size)))
            initialized = True

            jobs = (wintypes.HANDLE * 1)(self.handle)
            handle_array = None
            _checked_win32(self._api.UpdateProcThreadAttribute(
                attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs, ctypes.sizeof(jobs), None, None
            ))

            startup = ExtendedStartup()
            startup.info.size = ctypes.sizeof(startup)
            startup.attributes = ctypes.cast(attributes, ctypes.c_void_p)
            inherit_handles = False

            if pipe_stdio:
                stdin_r, stdin_w = os.pipe()
                out_r, out_w = os.pipe()
                os.set_inheritable(stdin_w, False)
                os.set_inheritable(out_r, False)
                raw_stdin = msvcrt.get_osfhandle(stdin_r)
                raw_out = msvcrt.get_osfhandle(out_w)
                os.set_handle_inheritable(raw_stdin, True)
                os.set_handle_inheritable(raw_out, True)

                h_stdin = wintypes.HANDLE(raw_stdin)
                h_out = wintypes.HANDLE(raw_out)
                unique_raw = list(dict.fromkeys([int(raw_stdin), int(raw_out)]))
                handle_array = (wintypes.HANDLE * len(unique_raw))(*(wintypes.HANDLE(v) for v in unique_raw))
                _checked_win32(self._api.UpdateProcThreadAttribute(
                    attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                    handle_array, ctypes.sizeof(handle_array), None, None,
                ))
                startup.info.flags = STARTF_USESTDHANDLES
                startup.info.stdin = h_stdin
                startup.info.stdout = h_out
                startup.info.stderr = h_out
                inherit_handles = True

            exe_path = str(command[0]) if Path(command[0]).is_file() else None
            cmdline = ctypes.create_unicode_buffer(subprocess.list2cmdline([str(c) for c in command]))
            flags = EXTENDED_STARTUPINFO_PRESENT
            env_buffer = None
            if env is not None:
                flags |= CREATE_UNICODE_ENVIRONMENT
                clean_items = [(str(k), str(v)) for k, v in env.items() if k and "\0" not in str(k) and "\0" not in str(v)]
                env_block = "\0".join(f"{k}={v}" for k, v in sorted(clean_items, key=lambda item: item[0].upper())) + "\0\0"
                env_buffer = ctypes.create_unicode_buffer(env_block)
            if no_window:
                flags |= CREATE_NEW_PROCESS_GROUP | CREATE_NO_WINDOW

            _checked_win32(self._api.CreateProcessW(
                exe_path,
                cmdline,
                None,
                None,
                inherit_handles,
                flags,
                env_buffer,
                str(cwd),
                ctypes.byref(startup),
                ctypes.byref(process_info),
            ))
            if process_info.thread:
                self._api.CloseHandle(process_info.thread)
                process_info.thread = None

            if pipe_stdio:
                os.close(stdin_r)
                stdin_r = None
                os.close(out_w)
                out_w = None
                stdin_stream = os.fdopen(stdin_w, "w", encoding="utf-8", errors="replace")
                stdin_w = None
                stdout_stream = os.fdopen(out_r, "r", encoding="utf-8", errors="replace", buffering=1)
                out_r = None

            wrapper = JobProcess(
                self._api,
                process_info.process,
                int(process_info.pid),
                stdin=stdin_stream,
                stdout=stdout_stream,
            )
            handed_off = True
            return wrapper
        finally:
            if not handed_off:
                if process_info.thread:
                    self._api.CloseHandle(process_info.thread)
                if process_info.process:
                    self._api.TerminateProcess(process_info.process, 1)
                    self._api.WaitForSingleObject(process_info.process, 3000)
                    self._api.CloseHandle(process_info.process)
                for stream in (stdin_stream, stdout_stream):
                    if stream is not None:
                        try:
                            stream.close()
                        except OSError:
                            pass
                for fd in (stdin_r, stdin_w, out_r, out_w):
                    if fd is not None:
                        try:
                            os.close(fd)
                        except OSError:
                            pass
            if initialized and attributes is not None:
                self._api.DeleteProcThreadAttributeList(attributes)

    def assign(self, process: subprocess.Popen | JobProcess) -> None:
        """Assign an existing process; reliably reap the process tree if assignment fails."""
        if self._api is None or not self.handle or isinstance(process, JobProcess):
            return
        proc_handle = wintypes.HANDLE(int(process._handle))
        if not self._api.AssignProcessToJobObject(self.handle, proc_handle):
            err = ctypes.get_last_error()
            if process.poll() is None:
                try:
                    process.kill()
                except OSError:
                    pass
                subprocess.run(
                    ["taskkill", "/PID", str(process.pid), "/T", "/F"],
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    check=False,
                )
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
                raise ctypes.WinError(err)

    def active_count(self) -> int:
        if self._api is None or not self.handle:
            return 0
        accounting = BasicAccounting()
        if not self._api.QueryInformationJobObject(
            self.handle, JOB_OBJECT_INFO_BASIC_ACCOUNTING, ctypes.byref(accounting), ctypes.sizeof(accounting), None
        ):
            return 0
        return int(accounting.active_processes)

    def pids(self) -> set[int]:
        if self._api is None or not self.handle:
            return set()
        capacity = 64
        for _ in range(4):
            raw_size = ctypes.sizeof(wintypes.DWORD) * 2 + ctypes.sizeof(ULONG_PTR) * capacity
            buffer = ctypes.create_string_buffer(raw_size)
            if self._api.QueryInformationJobObject(
                self.handle, JOB_OBJECT_INFO_BASIC_PROCESS_ID_LIST, buffer, raw_size, None
            ):
                assigned, returned = struct.unpack_from("<II", buffer.raw, 0)
                fmt = f"<{returned}{'Q' if ctypes.sizeof(ULONG_PTR) == 8 else 'I'}"
                values = struct.unpack_from(fmt, buffer.raw, 8)
                if assigned <= returned:
                    return {int(v) for v in values if v}
                capacity = max(capacity * 2, assigned + 16)
                continue
            err = ctypes.get_last_error()
            if err == 234:  # ERROR_MORE_DATA
                capacity *= 2
                continue
            return set()
        return set()

    def open_member(self, pid: int) -> JobProcess | None:
        """Hold a process handle only if the process belongs to this Job."""
        if not self.handle or self._api is None:
            return None
        api = self._api
        api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        api.OpenProcess.restype = wintypes.HANDLE
        api.IsProcessInJob.argtypes = [wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL)]
        api.IsProcessInJob.restype = wintypes.BOOL
        process = api.OpenProcess(0x101000, False, pid)  # Synchronize and query limited information.
        if not process:
            return None
        member = wintypes.BOOL()
        if api.IsProcessInJob(process, self.handle, ctypes.byref(member)) and member.value:
            return JobProcess(api, process, pid)
        api.CloseHandle(process)
        return None

    def contains(self, pid: int) -> bool:
        process = self.open_member(pid)
        if process is None:
            return False
        process.close_handle()
        return True

    def terminate_and_close(self, timeout: float = 5.0) -> None:
        if self._api is None or not self.handle:
            return
        job, self.handle = self.handle, None
        try:
            self._api.TerminateJobObject(job, 0)
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                accounting = BasicAccounting()
                if not self._api.QueryInformationJobObject(
                    job, JOB_OBJECT_INFO_BASIC_ACCOUNTING, ctypes.byref(accounting), ctypes.sizeof(accounting), None
                ):
                    break
                if accounting.active_processes == 0:
                    break
                time.sleep(0.02)
        finally:
            self._api.CloseHandle(job)


def find_visible_windows_for_pids(target_pids: set[int]) -> list[int]:
    """Return unowned visible top-level HWNDs owned by any process in target_pids."""
    if os.name != "nt" or not target_pids:
        return []
    user = _user32()
    matched: list[int] = []

    @WNDENUMPROC
    def callback(hwnd, _lparam):
        if not user.IsWindowVisible(hwnd):
            return True
        if user.GetWindow(hwnd, GW_OWNER):
            return True
        pid = wintypes.DWORD(0)
        user.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
        if int(pid.value) in target_pids:
            matched.append(int(hwnd))
        return True

    user.EnumWindows(callback, 0)
    return matched


def focus_hwnd(hwnd: int) -> bool:
    if os.name != "nt" or not hwnd:
        return False
    user = _user32()
    handle = wintypes.HWND(hwnd)
    if not user.IsWindow(handle):
        return False
    if user.IsIconic(handle):
        user.ShowWindow(handle, SW_RESTORE)
    else:
        user.ShowWindow(handle, SW_SHOW)
    user.BringWindowToTop(handle)
    user.SetForegroundWindow(handle)
    return True


class SingleInstanceGuard:
    """Named Win32 Focus Event + Mutex + instance metadata file per user data_dir."""

    def __init__(self, data_dir: Path) -> None:
        self.data_dir = data_dir
        self.state_file = data_dir / "desktop-instance.json"
        ident = scope_hash(data_dir)
        self.mutex_name = f"Local\\CableSimPro.Desktop.Mutex.{ident}"
        self.event_name = f"Local\\CableSimPro.Desktop.Focus.{ident}"
        self._api = _kernel32() if os.name == "nt" else None
        self.mutex = None
        self.focus_event = None
        self.is_primary = False

    def acquire_or_signal_existing(self) -> bool:
        self.data_dir.mkdir(parents=True, exist_ok=True)
        if self._api is None:
            self.is_primary = True
            return True
        # Create/open the named focus event BEFORE the mutex so a rapid second click
        # immediately after mutex creation never misses the event object.
        event = self._api.CreateEventW(None, False, False, self.event_name)
        if not event:
            raise ctypes.WinError(ctypes.get_last_error())
        mutex = self._api.CreateMutexW(None, False, self.mutex_name)
        err = ctypes.get_last_error()
        if not mutex:
            self._api.CloseHandle(event)
            raise ctypes.WinError(err)
        if err == ERROR_ALREADY_EXISTS:
            self._api.CloseHandle(mutex)
            try:
                self._focus_running_instance(event)
            finally:
                self._api.CloseHandle(event)
            return False
        self.mutex = mutex
        self.focus_event = event
        self.is_primary = True
        return True

    def _focus_running_instance(self, event_handle=None) -> None:
        user = _user32()
        user.AllowSetForegroundWindow(ASFW_ANY)
        record = {}
        if self.state_file.is_file():
            try:
                record = json.loads(self.state_file.read_text("utf-8"))
            except (OSError, ValueError):
                record = {}
        launcher_pid = record.get("launcher_pid")
        if isinstance(launcher_pid, int) and launcher_pid > 0:
            user.AllowSetForegroundWindow(launcher_pid)
        hwnd = record.get("window_hwnd")
        focused = False
        if isinstance(hwnd, int) and hwnd > 0:
            focused = focus_hwnd(hwnd)
        if not focused and isinstance(record.get("browser_pid"), int):
            candidates = find_visible_windows_for_pids({int(record["browser_pid"])})
            if candidates:
                focused = focus_hwnd(candidates[0])
        if event_handle:
            self._api.SetEvent(event_handle)
            return
        opened = self._api.CreateEventW(None, False, False, self.event_name)
        if opened:
            try:
                self._api.SetEvent(opened)
            finally:
                self._api.CloseHandle(opened)

    def publish(self, **fields) -> None:
        if not self.is_primary:
            return
        payload = {"launcher_pid": os.getpid(), **fields}
        atomic_json(self.state_file, payload)

    def wait_focus_signal(self, timeout_ms: int) -> bool:
        if self._api is None or not self.focus_event:
            time.sleep(timeout_ms / 1000.0)
            return False
        result = self._api.WaitForSingleObject(self.focus_event, max(0, int(timeout_ms)))
        return result == WAIT_OBJECT_0

    def close(self) -> None:
        if self.is_primary:
            try:
                self.state_file.unlink(missing_ok=True)
            except OSError:
                pass
        if self._api is not None:
            for handle in (self.focus_event, self.mutex):
                if handle:
                    self._api.CloseHandle(handle)
        self.focus_event = None
        self.mutex = None
        self.is_primary = False


class SplashWindow:
    """Native borderless tkinter splash screen using design/brand/ logo and tokens.css palette."""

    def __init__(self, app_root: Path) -> None:
        import tkinter as tk

        self._tk = tk
        self.root = tk.Tk()
        self.root.withdraw()
        self.root.title(APP_TITLE)
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", True)
        self.root.configure(bg="#D9D9D9")

        width, height = 360, 224
        screen_w = self.root.winfo_screenwidth()
        screen_h = self.root.winfo_screenheight()
        pos_x = max(0, (screen_w - width) // 2)
        pos_y = max(0, (screen_h - height) // 2)
        self.root.geometry(f"{width}x{height}+{pos_x}+{pos_y}")

        panel = tk.Frame(self.root, bg="#FFFFFF", bd=0, highlightthickness=0)
        panel.place(x=1, y=1, width=width - 2, height=height - 2)

        self._logo_image = self._load_logo(app_root)
        if self._logo_image is not None:
            logo_label = tk.Label(panel, image=self._logo_image, bg="#FFFFFF", bd=0)
            logo_label.pack(pady=(24, 10))
        else:
            spacer = tk.Frame(panel, bg="#FFFFFF", height=40)
            spacer.pack()

        title_label = tk.Label(
            panel,
            text=APP_TITLE,
            bg="#FFFFFF",
            fg="#0D0D0D",
            font=("Microsoft YaHei UI", 15, "bold"),
        )
        title_label.pack()

        subtitle_label = tk.Label(
            panel,
            text=APP_SUBTITLE,
            bg="#FFFFFF",
            fg="#5D5D5D",
            font=("Microsoft YaHei UI", 9),
        )
        subtitle_label.pack(pady=(2, 14))

        self._status_var = tk.StringVar(value="正在启动本机服务…")
        status_label = tk.Label(
            panel,
            textvariable=self._status_var,
            bg="#FFFFFF",
            fg="#8F8F8F",
            font=("Microsoft YaHei UI", 9),
        )
        status_label.pack(pady=(0, 8))

        self._bar_width = 220
        self._bar_canvas = tk.Canvas(
            panel, width=self._bar_width, height=3, bg="#ECECEC", bd=0, highlightthickness=0
        )
        self._bar_canvas.pack()
        self._bar_offset = 0
        self._bar_segment = 68
        self._bar_rect = self._bar_canvas.create_rectangle(
            0, 0, self._bar_segment, 3, fill="#AA5827", width=0
        )
        self._closed = False

        self.root.deiconify()
        self.root.update_idletasks()
        self.root.update()

    def _load_logo(self, app_root: Path):
        logo_png = app_root / "design/brand/logo.png"
        if logo_png.is_file():
            try:
                img = self._tk.PhotoImage(file=str(logo_png))
                if img.width() > 96:
                    factor = max(1, round(img.width() / 72))
                    img = img.subsample(factor, factor)
                return img
            except self._tk.TclError:
                pass
        png_bytes = extract_ico_png(app_root / "design/brand/app.ico")
        if png_bytes:
            try:
                encoded = base64.b64encode(png_bytes).decode("ascii")
                img = self._tk.PhotoImage(data=encoded)
                if img.width() > 96:
                    factor = max(1, round(img.width() / 72))
                    img = img.subsample(factor, factor)
                return img
            except self._tk.TclError:
                pass
        return None

    @property
    def hwnd(self) -> int:
        return top_level_tk_hwnd(self.root)

    def set_status(self, text: str) -> None:
        if not self._closed:
            self._status_var.set(text)

    def step_animation(self) -> None:
        if self._closed:
            return
        span = self._bar_width + self._bar_segment
        self._bar_offset = (self._bar_offset + 7) % span
        left = self._bar_offset - self._bar_segment
        right = left + self._bar_segment
        self._bar_canvas.coords(self._bar_rect, max(0, left), 0, min(self._bar_width, right), 3)
        self.root.update_idletasks()
        self.root.update()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.root.withdraw()
            self.root.destroy()
        except Exception:
            pass


def start_release_supervisor(
    app_root: Path,
    config_path: Path | None,
    data_dir: Path,
    server_job: WindowsJobTree,
    log_path: Path,
    events: queue.Queue,
) -> None:
    """Background worker: initialize log inside try, verify preinstalled mode, and supervise run_release.py."""
    from scripts import install_release
    from scripts.release_python_runtime import clean_python_environment

    log_stream = None

    def write_log(line: str) -> None:
        if log_stream is None:
            return
        try:
            timestamp = time.strftime("%Y-%m-%d %H:%M:%S")
            log_stream.write(f"[{timestamp}] {line.rstrip()}\n")
            log_stream.flush()
        except OSError:
            pass

    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_stream = log_path.open("a", encoding="utf-8", errors="replace")

        resolved_config = config_path if config_path is not None else ensure_desktop_config(app_root, data_dir)
        settings = config(resolved_config)
        in_place = preinstalled_python(app_root)
        manifest_file = app_root / MANIFEST
        declared_preinstalled = False
        if not in_place and manifest_file.is_file():
            try:
                declared_preinstalled = json.loads(manifest_file.read_text("utf-8")).get("preinstalled") is True
            except (OSError, ValueError):
                declared_preinstalled = False
        if declared_preinstalled and not in_place:
            raise RuntimeError("预装桌面发行包运行环境元数据损坏，拒绝回退到现场 pip 安装。")

        run_root = app_root
        if not in_place:
            events.put(("status", "首次初始化离线运行环境…"))
            write_log("Bundle is not preinstalled; running offline install_release.install()")
            run_root = install_release.install(app_root, settings)

        events.put(("status", "正在启动计算内核与 Agent 边车…"))
        interpreter = python_path(run_root)
        if not interpreter.is_file():
            raise RuntimeError("未找到随包 Python 解释器：" + str(interpreter))

        pycache_dir = settings["data_dir"] / "runtime/pycache"
        command = [
            str(interpreter),
            "-I",
            "-X",
            f"pycache_prefix={pycache_dir}",
            str(run_root / "scripts/run_release.py"),
            "--config",
            str(resolved_config),
            "--no-browser",
            "--stop-on-stdin-eof",
        ]
        if in_place:
            command.append("--in-place")

        env = clean_python_environment(environment(settings, run_root))
        proc = server_job.spawn(
            command,
            cwd=run_root,
            env=env,
            pipe_stdio=True,
            no_window=True,
        )
        events.put(("process", proc))

        tail: list[str] = []
        ready_sent = False
        assert proc.stdout is not None
        for raw_line in proc.stdout:
            line = raw_line.strip()
            if not line:
                continue
            write_log(line)
            tail.append(line)
            if len(tail) > 25:
                tail.pop(0)
            if not ready_sent and line.startswith("{") and '"status"' in line:
                try:
                    payload = json.loads(line)
                except ValueError:
                    payload = None
                if isinstance(payload, dict) and payload.get("status") == "ready":
                    # Do not block opening the workbench on optional sidecar port 8111;
                    # 8100 unlocks /agent-sidecar/* once 8111 proves pipe nonce ownership.
                    ready_sent = True
                    events.put(("ready", payload))

        rc = proc.wait()
        if not ready_sent:
            detail = "\n".join(tail[-8:]) or f"服务进程提前退出（退出码 {rc}）。"
            events.put(("error", detail))
        else:
            events.put(("exited", rc))
    except BaseException as error:
        write_log("Launcher startup error: " + str(error))
        events.put(("error", f"启动准备失败：{error}"))
    finally:
        if log_stream is not None:
            try:
                log_stream.close()
            except OSError:
                pass


def run_fallback_control_window(
    app_root: Path,
    url: str,
    server_proc: subprocess.Popen | JobProcess,
    guard: SingleInstanceGuard,
    *,
    browser_opened: bool,
    tray_failed: bool,
    auto_close_seconds: float | None = None,
) -> None:
    """Visible small control window with local URL and Exit button when tray or default browser fails."""
    note = (
        "未能自动拉起默认浏览器；请复制下方本机地址访问工作台，使用完毕点击“退出”释放端口。"
        if not browser_opened
        else "已在浏览器启动工作台（系统托盘不可用）；关闭此窗口或点击“退出”即停止本机服务。"
        if tray_failed
        else "已在浏览器启动工作台；关闭此窗口或点击“退出”即停止本机服务。"
    )
    started = time.monotonic()

    try:
        import tkinter as tk

        win = tk.Tk()
        win.title(f"{APP_TITLE} 本机服务")
        win.configure(bg="#FFFFFF")
        win.resizable(False, False)
        ico_path = app_root / "design/brand/app.ico"
        if os.name == "nt" and ico_path.is_file():
            try:
                win.iconbitmap(default=str(ico_path))
            except tk.TclError:
                pass

        width, height = 420, 184
        pos_x = max(24, (win.winfo_screenwidth() - width) // 2)
        pos_y = max(24, (win.winfo_screenheight() - height) // 2)
        win.geometry(f"{width}x{height}+{pos_x}+{pos_y}")

        container = tk.Frame(win, bg="#FFFFFF", padx=18, pady=14)
        container.pack(fill="both", expand=True)

        tk.Label(
            container,
            text=f"{APP_TITLE} 本机服务运行中",
            bg="#FFFFFF",
            fg="#0D0D0D",
            font=("Microsoft YaHei UI", 11, "bold"),
            anchor="w",
        ).pack(fill="x")

        tk.Label(
            container,
            text=note,
            bg="#FFFFFF",
            fg="#5D5D5D",
            font=("Microsoft YaHei UI", 9),
            wraplength=380,
            justify="left",
            anchor="w",
        ).pack(fill="x", pady=(4, 8))

        addr_entry = tk.Entry(
            container,
            font=("Consolas", 10),
            fg="#0D0D0D",
            readonlybackground="#F5F5F5",
            relief="solid",
            bd=1,
        )
        addr_entry.insert(0, url)
        addr_entry.configure(state="readonly")
        addr_entry.pack(fill="x", ipady=3)

        actions = tk.Frame(container, bg="#FFFFFF")
        actions.pack(fill="x", pady=(12, 0))

        closed = False

        def request_exit() -> None:
            nonlocal closed
            if closed:
                return
            closed = True
            try:
                win.destroy()
            except Exception:
                pass

        def copy_url() -> None:
            try:
                win.clipboard_clear()
                win.clipboard_append(url)
                win.update()
            except Exception:
                pass

        tk.Button(
            actions,
            text="打开工作台",
            command=lambda: open_default_browser(url),
            bg="#F5F5F5",
            fg="#0D0D0D",
            relief="groove",
            padx=10,
            font=("Microsoft YaHei UI", 9),
        ).pack(side="left")

        tk.Button(
            actions,
            text="复制地址",
            command=copy_url,
            bg="#F5F5F5",
            fg="#0D0D0D",
            relief="groove",
            padx=10,
            font=("Microsoft YaHei UI", 9),
        ).pack(side="left", padx=(8, 0))

        tk.Button(
            actions,
            text="退出 CableSimPro",
            command=request_exit,
            bg="#AA5827",
            fg="#FFFFFF",
            activebackground="#8F481E",
            activeforeground="#FFFFFF",
            relief="flat",
            padx=12,
            font=("Microsoft YaHei UI", 9, "bold"),
        ).pack(side="right")

        win.protocol("WM_DELETE_WINDOW", request_exit)
        win.update_idletasks()
        win.update()

        hwnd = top_level_tk_hwnd(win)
        guard.publish(
            mode="fallback_window",
            window_hwnd=hwnd,
            url=url,
            browser_opened=browser_opened,
            tray_available=not tray_failed,
        )

        def poll_lifecycle() -> None:
            if closed:
                return
            if guard.wait_focus_signal(0):
                if hwnd:
                    focus_hwnd(hwnd)
                open_default_browser(url)
            if server_proc.poll() is not None:
                request_exit()
                return
            if auto_close_seconds is not None and (time.monotonic() - started) >= auto_close_seconds:
                request_exit()
                return
            win.after(150, poll_lifecycle)

        win.after(150, poll_lifecycle)
        win.mainloop()
        return
    except Exception:
        pass

    if os.name != "nt":
        deadline = (time.monotonic() + auto_close_seconds) if auto_close_seconds else None
        while server_proc.poll() is None:
            if deadline is not None and time.monotonic() >= deadline:
                break
            time.sleep(0.2)
        return

    # Pure Win32 visible fallback window if Tcl/Tk is unavailable.
    kernel = _kernel32()
    user = _user32()
    hinstance = kernel.GetModuleHandleW(None)
    class_name = f"CableSimProExitWnd_{os.getpid()}"

    @WNDPROC
    def wndproc(hwnd, msg, wparam, lparam):
        if msg == WM_CREATE:
            user.CreateWindowExW(
                0, "STATIC", f"工作台地址：{url}\r\n关闭此窗口或点击下方按钮停止服务。",
                WS_CHILD | WS_VISIBLE, 16, 16, 360, 44, hwnd, None, hinstance, None,
            )
            user.CreateWindowExW(
                0, "BUTTON", "退出 CableSimPro",
                WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON,
                220, 74, 156, 32, hwnd, wintypes.HMENU(MENU_EXIT_ID), hinstance, None,
            )
            return 0
        if msg == WM_COMMAND and (int(wparam) & 0xFFFF) == MENU_EXIT_ID:
            user.DestroyWindow(hwnd)
            return 0
        if msg == WM_TIMER and int(wparam) == TRAY_TIMER_ID:
            if guard.wait_focus_signal(0):
                focus_hwnd(int(hwnd))
            if server_proc.poll() is not None:
                user.DestroyWindow(hwnd)
                return 0
            if auto_close_seconds is not None and (time.monotonic() - started) >= auto_close_seconds:
                user.DestroyWindow(hwnd)
                return 0
            return 0
        if msg == WM_CLOSE:
            user.DestroyWindow(hwnd)
            return 0
        if msg == WM_DESTROY:
            user.KillTimer(hwnd, TRAY_TIMER_ID)
            user.PostQuitMessage(0)
            return 0
        return user.DefWindowProcW(hwnd, msg, wparam, lparam)

    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    wc.lpfnWndProc = wndproc
    wc.hInstance = hinstance
    wc.hbrBackground = wintypes.HBRUSH(6)
    wc.lpszClassName = class_name
    if not user.RegisterClassExW(ctypes.byref(wc)):
        raise ctypes.WinError(ctypes.get_last_error())
    hwnd = user.CreateWindowExW(
        0, class_name, f"{APP_TITLE} 本机服务",
        WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX | WS_VISIBLE,
        120, 120, 408, 160, None, None, hinstance, None,
    )
    if not hwnd:
        user.UnregisterClassW(class_name, hinstance)
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        guard.publish(mode="fallback_window", window_hwnd=int(hwnd), url=url, browser_opened=browser_opened, tray_available=False)
        user.SetTimer(hwnd, TRAY_TIMER_ID, 200, None)
        msg = wintypes.MSG()
        while user.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user.TranslateMessage(ctypes.byref(msg))
            user.DispatchMessageW(ctypes.byref(msg))
    finally:
        user.UnregisterClassW(class_name, hinstance)


def run_system_tray_fallback(
    app_root: Path,
    url: str,
    server_proc: subprocess.Popen | JobProcess,
    guard: SingleInstanceGuard,
    log_path: Path,
    *,
    auto_close_seconds: float | None = None,
) -> None:
    """Fallback when Edge is absent or failed: open default browser, check tray/browser return values."""
    browser_opened = open_default_browser(url)
    append_log_safe(log_path, f"Entering browser fallback -> {url} (default_browser_opened={browser_opened})")
    if os.name != "nt":
        run_fallback_control_window(
            app_root, url, server_proc, guard,
            browser_opened=browser_opened, tray_failed=True, auto_close_seconds=auto_close_seconds,
        )
        return

    if not browser_opened or os.environ.get("CABLESIM_FORCE_TRAY_FAILURE") == "1":
        run_fallback_control_window(
            app_root, url, server_proc, guard,
            browser_opened=browser_opened,
            tray_failed=os.environ.get("CABLESIM_FORCE_TRAY_FAILURE") == "1",
            auto_close_seconds=auto_close_seconds,
        )
        return

    kernel = _kernel32()
    user = _user32()
    shell = _shell32()
    hinstance = kernel.GetModuleHandleW(None)
    class_name = f"CableSimProTrayWnd_{os.getpid()}"
    ico_path = app_root / "design/brand/app.ico"
    hicon = None
    if ico_path.is_file():
        loaded = user.LoadImageW(None, str(ico_path), IMAGE_ICON, 0, 0, LR_LOADFROMFILE | LR_DEFAULTSIZE)
        if loaded:
            hicon = wintypes.HICON(loaded)
    own_icon = hicon is not None
    if hicon is None:
        hicon = user.LoadIconW(None, ctypes.cast(IDI_APPLICATION, wintypes.LPCWSTR))

    started = time.monotonic()
    nid = NOTIFYICONDATAW()

    def remove_tray_icon(hwnd) -> None:
        nid.hWnd = hwnd
        nid.uID = 1
        shell.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))

    @WNDPROC
    def wndproc(hwnd, msg, wparam, lparam):
        if msg == WM_TRAYICON:
            event = int(lparam) & 0xFFFF
            if event == WM_LBUTTONDBLCLK:
                open_default_browser(url)
                return 0
            if event in (WM_RBUTTONUP, WM_CONTEXTMENU):
                menu = user.CreatePopupMenu()
                if menu:
                    try:
                        user.AppendMenuW(menu, MF_STRING, MENU_OPEN_ID, f"打开工作台 ({url})")
                        user.AppendMenuW(menu, MF_SEPARATOR, 0, None)
                        user.AppendMenuW(menu, MF_STRING, MENU_EXIT_ID, "退出 CableSimPro")
                        pt = wintypes.POINT()
                        user.GetCursorPos(ctypes.byref(pt))
                        user.SetForegroundWindow(hwnd)
                        user.TrackPopupMenu(menu, TPM_RIGHTBUTTON | TPM_BOTTOMALIGN, pt.x, pt.y, 0, hwnd, None)
                    finally:
                        user.DestroyMenu(menu)
                return 0
        elif msg == WM_COMMAND:
            cmd_id = int(wparam) & 0xFFFF
            if cmd_id == MENU_OPEN_ID:
                open_default_browser(url)
                return 0
            if cmd_id == MENU_EXIT_ID:
                user.DestroyWindow(hwnd)
                return 0
        elif msg == WM_TIMER and int(wparam) == TRAY_TIMER_ID:
            if guard.wait_focus_signal(0):
                open_default_browser(url)
            if server_proc.poll() is not None:
                user.DestroyWindow(hwnd)
                return 0
            if auto_close_seconds is not None and (time.monotonic() - started) >= auto_close_seconds:
                user.DestroyWindow(hwnd)
                return 0
            return 0
        elif msg == WM_CLOSE:
            user.DestroyWindow(hwnd)
            return 0
        elif msg == WM_DESTROY:
            user.KillTimer(hwnd, TRAY_TIMER_ID)
            remove_tray_icon(hwnd)
            if tray_registered:
                user.PostQuitMessage(0)
            return 0
        return user.DefWindowProcW(hwnd, msg, wparam, lparam)

    wc = WNDCLASSEXW()
    wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
    wc.lpfnWndProc = wndproc
    wc.hInstance = hinstance
    wc.hIcon = hicon
    wc.lpszClassName = class_name
    if not user.RegisterClassExW(ctypes.byref(wc)):
        if own_icon and hicon:
            user.DestroyIcon(hicon)
        run_fallback_control_window(
            app_root, url, server_proc, guard,
            browser_opened=browser_opened, tray_failed=True, auto_close_seconds=auto_close_seconds,
        )
        return

    hwnd = user.CreateWindowExW(0, class_name, APP_TITLE, 0, 0, 0, 0, 0, None, None, hinstance, None)
    if not hwnd:
        user.UnregisterClassW(class_name, hinstance)
        if own_icon and hicon:
            user.DestroyIcon(hicon)
        run_fallback_control_window(
            app_root, url, server_proc, guard,
            browser_opened=browser_opened, tray_failed=True, auto_close_seconds=auto_close_seconds,
        )
        return

    tray_registered = False
    try:
        nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
        nid.hWnd = hwnd
        nid.uID = 1
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP | NIF_INFO
        nid.uCallbackMessage = WM_TRAYICON
        nid.hIcon = hicon
        nid.szTip = f"CableSimPro ({url}) — 右键退出"[:127]
        nid.szInfoTitle = "CableSimPro 已启动"
        nid.szInfo = f"本机地址：{url}\n右键系统托盘图标可重新打开或退出并释放端口。"[:255]
        nid.dwInfoFlags = NIIF_INFO
        tray_registered = bool(shell.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid)))
        if not tray_registered:
            append_log_safe(log_path, "Shell_NotifyIconW(NIM_ADD) failed; opening visible fallback control window")
            user.DestroyWindow(hwnd)
            hwnd = None
        else:
            guard.publish(mode="browser_tray", window_hwnd=int(hwnd), url=url, browser_opened=browser_opened, tray_available=True)
            user.SetTimer(hwnd, TRAY_TIMER_ID, 200, None)
            msg = wintypes.MSG()
            while user.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user.TranslateMessage(ctypes.byref(msg))
                user.DispatchMessageW(ctypes.byref(msg))
    finally:
        if hwnd:
            remove_tray_icon(hwnd)
        if own_icon and hicon:
            user.DestroyIcon(hicon)
        user.UnregisterClassW(class_name, hinstance)

    if not tray_registered and server_proc.poll() is None:
        run_fallback_control_window(
            app_root, url, server_proc, guard,
            browser_opened=browser_opened, tray_failed=True, auto_close_seconds=auto_close_seconds,
        )


def launch_and_monitor_edge_app(
    edge_exe: Path,
    url: str,
    data_dir: Path,
    splash: SplashWindow | _NullSplash,
    server_proc: subprocess.Popen | JobProcess,
    guard: SingleInstanceGuard,
    browser_job: WindowsJobTree,
    log_path: Path,
    startup_t0: float,
    server_timings: dict,
    *,
    auto_close_seconds: float | None = None,
) -> bool:
    """Open Edge --app atomically inside browser_job; return False to trigger fallback if launch or window creation fails."""
    profile_dir = data_dir / "edge-profile"
    profile_dir.mkdir(parents=True, exist_ok=True)
    command = [
        str(edge_exe),
        f"--user-data-dir={profile_dir}",
        f"--app={url}",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-mode",
        "--disable-sync",
        "--disable-features=msEdgeSidebarV2,msHubApps,msWelcomePage,msImplicitSignin,Translate",
        "--window-size=1440,900",
    ]
    try:
        edge_proc = browser_job.spawn(command, cwd=data_dir)
    except OSError as error:
        append_log_safe(log_path, f"Edge launch failed ({error}); degrading to browser fallback")
        return False

    def tracked_pids() -> set[int]:
        pids = browser_job.pids()
        if edge_proc.poll() is None:
            pids.add(edge_proc.pid)
        return pids

    timeout_override = os.environ.get("CABLESIM_EDGE_WINDOW_TIMEOUT_S", "").strip()
    try:
        window_timeout = max(0.2, float(timeout_override)) if timeout_override else 12.0
    except ValueError:
        window_timeout = 12.0

    primary_hwnd = 0
    appear_deadline = time.monotonic() + window_timeout
    while time.monotonic() < appear_deadline:
        splash.step_animation()
        windows = find_visible_windows_for_pids(tracked_pids())
        if windows:
            primary_hwnd = windows[0]
            break
        if edge_proc.poll() is not None and not browser_job.pids():
            break
        time.sleep(0.03)

    if not primary_hwnd:
        append_log_safe(
            log_path,
            f"Edge did not create a visible window within {window_timeout:.1f}s; reaping browser job and entering fallback",
        )
        browser_job.terminate_and_close(timeout=2.0)
        return False

    window_ready_ms = round((time.perf_counter() - startup_t0) * 1000, 1)
    splash.close()
    append_log_safe(
        log_path,
        "Startup timings: " + json.dumps({**server_timings, "window_ready_ms": window_ready_ms, "mode": "edge_app"}, ensure_ascii=False),
    )
    guard.publish(
        mode="edge_app",
        window_hwnd=primary_hwnd,
        browser_pid=edge_proc.pid,
        url=url,
        window_ready_ms=window_ready_ms,
    )
    focus_hwnd(primary_hwnd)

    started = time.monotonic()
    window_seen = True
    missing_window_streak = 0
    while True:
        if guard.wait_focus_signal(150):
            windows = find_visible_windows_for_pids(tracked_pids())
            if windows:
                primary_hwnd = windows[0]
                window_seen = True
                guard.publish(mode="edge_app", window_hwnd=primary_hwnd, browser_pid=edge_proc.pid, url=url)
                focus_hwnd(primary_hwnd)
            elif primary_hwnd:
                focus_hwnd(primary_hwnd)

        if server_proc.poll() is not None:
            break

        if auto_close_seconds is not None and (time.monotonic() - started) >= auto_close_seconds:
            if primary_hwnd and os.name == "nt":
                _user32().PostMessageW(wintypes.HWND(primary_hwnd), WM_CLOSE, 0, 0)
                auto_close_seconds = None
                continue
            break

        pids = tracked_pids()
        if not pids and edge_proc.poll() is not None:
            break

        windows = find_visible_windows_for_pids(pids)
        if windows:
            if windows[0] != primary_hwnd:
                primary_hwnd = windows[0]
                guard.publish(mode="edge_app", window_hwnd=primary_hwnd, browser_pid=edge_proc.pid, url=url)
            window_seen = True
            missing_window_streak = 0
        elif window_seen:
            missing_window_streak += 1
            if missing_window_streak >= 3:
                break
        elif edge_proc.poll() is not None:
            break
    return True


def shutdown_server_tree(server_proc: subprocess.Popen | JobProcess | None, server_job: WindowsJobTree) -> None:
    """Close stdin for graceful SQLite/sidecar shutdown, then hard-reap via Job Object."""
    if server_proc is not None and server_proc.poll() is None:
        if server_proc.stdin is not None:
            try:
                server_proc.stdin.close()
            except OSError:
                pass
        try:
            server_proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            pass
    server_job.terminate_and_close(timeout=5.0)


def main() -> int:
    utf8_output()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app-root", type=Path, default=ROOT, help="Application bundle root directory")
    parser.add_argument("--data-dir", type=Path, default=None, help="Override %LOCALAPPDATA%\\CableSimPro")
    parser.add_argument("--config", type=Path, default=None, help="Explicit release.toml path")
    parser.add_argument("--no-splash", action="store_true", help="Disable tkinter splash window")
    parser.add_argument(
        "--auto-close-seconds",
        type=float,
        default=None,
        help="Automatically close the app window after N seconds (for automated verification)",
    )
    args = parser.parse_args()

    app_root = args.app_root.expanduser().resolve()
    explicit_config = args.config.expanduser().resolve() if args.config is not None else None
    if explicit_config is not None:
        data_dir = config(explicit_config)["data_dir"]
    else:
        data_dir = args.data_dir.expanduser().resolve() if args.data_dir else default_user_data_dir()

    enable_hidpi()
    guard = SingleInstanceGuard(data_dir)
    if not guard.acquire_or_signal_existing():
        return 0

    splash: SplashWindow | None = None
    server_job = WindowsJobTree()
    browser_job = WindowsJobTree()
    server_proc: subprocess.Popen | JobProcess | None = None
    startup_t0 = time.perf_counter()
    log_path = data_dir / "logs/desktop.log"

    try:
        events: queue.Queue = queue.Queue()
        worker = threading.Thread(
            target=start_release_supervisor,
            args=(app_root, explicit_config, data_dir, server_job, log_path, events),
            name="cablesim-release-supervisor",
            daemon=True,
        )
        worker.start()

        if not args.no_splash:
            try:
                splash = SplashWindow(app_root)
            except Exception:
                splash = None
        guard.publish(mode="splash", window_hwnd=(splash.hwnd if splash else 0), url="")

        ready_payload: dict | None = None
        startup_error: str | None = None

        def drain_events() -> None:
            nonlocal server_proc, ready_payload, startup_error
            while True:
                try:
                    kind, value = events.get_nowait()
                except queue.Empty:
                    break
                if kind == "status" and splash is not None:
                    splash.set_status(str(value))
                elif kind == "process":
                    server_proc = value
                elif kind == "ready":
                    ready_payload = value
                elif kind == "error":
                    startup_error = str(value)
                elif kind == "exited" and ready_payload is None:
                    startup_error = f"本机服务未能完成启动（退出码 {value}）。详见 {log_path}"

        while ready_payload is None and startup_error is None:
            if splash is not None:
                splash.step_animation()
            if guard.wait_focus_signal(0) and splash is not None and splash.hwnd:
                focus_hwnd(splash.hwnd)
            drain_events()
            if ready_payload is None and startup_error is None and not worker.is_alive():
                drain_events()
                if ready_payload is None and startup_error is None:
                    startup_error = f"后台启动线程意外退出且未返回状态。请检查数据目录权限与日志：{log_path}"
            if ready_payload is None and startup_error is None:
                time.sleep(0.025)

        if startup_error is not None or ready_payload is None:
            if splash is not None:
                splash.close()
                splash = None
            show_error_dialog((startup_error or "服务启动失败。") + f"\n\n日志文件：{log_path}")
            return 1

        url = str(ready_payload["url"])
        server_ready_ms = round((time.perf_counter() - startup_t0) * 1000, 1)
        server_timings = dict(ready_payload.get("timings") or {})
        server_timings["server_ready_ms"] = server_ready_ms
        append_log_safe(log_path, f"Ready in {round(server_ready_ms)} ms -> {url}")

        if splash is not None:
            splash.set_status("正在打开工作台窗口…")
            splash.step_animation()

        edge_exe = find_edge_executable()
        edge_succeeded = False
        if edge_exe is not None and server_proc is not None:
            edge_succeeded = launch_and_monitor_edge_app(
                edge_exe,
                url,
                data_dir,
                splash if splash is not None else _NullSplash(),
                server_proc,
                guard,
                browser_job,
                log_path,
                startup_t0,
                server_timings,
                auto_close_seconds=args.auto_close_seconds,
            )
            if edge_succeeded:
                splash = None

        if not edge_succeeded and server_proc is not None and server_proc.poll() is None:
            if splash is not None:
                splash.close()
                splash = None
            fallback_ready_ms = round((time.perf_counter() - startup_t0) * 1000, 1)
            append_log_safe(
                log_path,
                "Startup timings: "
                + json.dumps({**server_timings, "window_ready_ms": fallback_ready_ms, "mode": "fallback"}, ensure_ascii=False),
            )
            run_system_tray_fallback(
                app_root,
                url,
                server_proc,
                guard,
                log_path,
                auto_close_seconds=args.auto_close_seconds,
            )
        return 0
    finally:
        if splash is not None:
            splash.close()
        browser_job.terminate_and_close(timeout=3.0)
        shutdown_server_tree(server_proc, server_job)
        guard.close()


class _NullSplash:
    hwnd = 0

    def set_status(self, _text: str) -> None:
        pass

    def step_animation(self) -> None:
        pass

    def close(self) -> None:
        pass


if __name__ == "__main__":
    raise SystemExit(main())
