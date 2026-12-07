"""Windows desktop launcher for CableSimPro (run via pythonw.exe).

Responsibilities:
- Enforce a single-instance lock per user data directory (%LOCALAPPDATA%\\CableSimPro);
  repeated double-clicks focus the running window instead of starting another server.
- Immediately show a native borderless tkinter logo splash using design/brand/ assets.
- Supervise scripts/run_release.py (ports 8100 + 8111 Agent sidecar) inside a
  kill-on-close Windows Job Object with zero visible console windows.
- Open an isolated Microsoft Edge --app window (--user-data-dir inside user data);
  fall back to the default browser plus a native Windows system-tray exit icon when
  Microsoft Edge is unavailable.
- Monitor the window/browser lifecycle and reap the entire process tree via Job Object
  when closed so ports 8100 and 8111 leave zero residual listeners.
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
import socket
import struct
import subprocess
import sys
import threading
import time
import webbrowser

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from scripts.release_support import (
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
PROCESS_TERMINATE = 0x0001
PROCESS_SET_QUOTA = 0x0100
SYNCHRONIZE = 0x00100000
EVENT_MODIFY_STATE = 0x0002
JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
JOB_OBJECT_INFO_BASIC_ACCOUNTING = 1
JOB_OBJECT_INFO_BASIC_PROCESS_ID_LIST = 3
JOB_OBJECT_INFO_EXTENDED_LIMIT = 9

SW_SHOW = 5
SW_RESTORE = 9
GW_OWNER = 4
ASFW_ANY = 0xFFFFFFFF
MB_OK = 0x00000000
MB_ICONERROR = 0x00000010

WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_QUIT = 0x0012
WM_COMMAND = 0x0111
WM_TIMER = 0x0113
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
WM_CONTEXTMENU = 0x007B
WM_APP = 0x8000
WM_TRAYICON = WM_APP + 41

NIM_ADD = 0x00000000
NIM_MODIFY = 0x00000001
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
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


if os.name == "nt":
    LRESULT = ctypes.c_ssize_t
    ULONG_PTR = ctypes.c_size_t
    WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
    WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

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
        api = ctypes.WinDLL("kernel32", use_last_error=True)
        signatures = {
            "CreateJobObjectW": ([ctypes.c_void_p, wintypes.LPCWSTR], wintypes.HANDLE),
            "SetInformationJobObject": ([wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD], wintypes.BOOL),
            "QueryInformationJobObject": (
                [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p],
                wintypes.BOOL,
            ),
            "AssignProcessToJobObject": ([wintypes.HANDLE, wintypes.HANDLE], wintypes.BOOL),
            "TerminateJobObject": ([wintypes.HANDLE, wintypes.UINT], wintypes.BOOL),
            "CreateMutexW": ([ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
            "CreateEventW": ([ctypes.c_void_p, wintypes.BOOL, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
            "OpenEventW": ([wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR], wintypes.HANDLE),
            "SetEvent": ([wintypes.HANDLE], wintypes.BOOL),
            "WaitForSingleObject": ([wintypes.HANDLE, wintypes.DWORD], wintypes.DWORD),
            "OpenProcess": ([wintypes.DWORD, wintypes.BOOL, wintypes.DWORD], wintypes.HANDLE),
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
            "EnumWindows": ([WNDENUMPROC, wintypes.LPARAM], wintypes.BOOL),
            "GetWindowThreadProcessId": ([wintypes.HWND, ctypes.POINTER(wintypes.DWORD)], wintypes.DWORD),
            "MessageBoxW": ([wintypes.HWND, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.UINT], ctypes.c_int),
            "RegisterClassExW": ([ctypes.POINTER(WNDCLASSEXW)], wintypes.ATOM),
            "UnregisterClassW": ([wintypes.LPCWSTR, wintypes.HINSTANCE], wintypes.BOOL),
            "CreateWindowExW": (
                [
                    wintypes.DWORD,
                    wintypes.LPCWSTR,
                    wintypes.LPCWSTR,
                    wintypes.DWORD,
                    ctypes.c_int,
                    ctypes.c_int,
                    ctypes.c_int,
                    ctypes.c_int,
                    wintypes.HWND,
                    wintypes.HMENU,
                    wintypes.HINSTANCE,
                    wintypes.LPVOID,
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
    if os.name == "nt":
        _user32().MessageBoxW(None, message, APP_TITLE + " 启动失败", MB_OK | MB_ICONERROR)
    else:
        print(APP_TITLE + " 启动失败：" + message, file=sys.stderr, flush=True)


class WindowsJobTree:
    """Kill-on-close anonymous Windows Job Object owning an entire child tree."""

    def __init__(self) -> None:
        self._api = _kernel32() if os.name == "nt" else None
        self.handle = None
        if self._api is not None:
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

    def assign(self, process: subprocess.Popen) -> None:
        if self._api is None or not self.handle:
            return
        proc_handle = wintypes.HANDLE(int(process._handle))
        if not self._api.AssignProcessToJobObject(self.handle, proc_handle):
            if process.poll() is None:
                raise ctypes.WinError(ctypes.get_last_error())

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
                # JOBOBJECT_BASIC_PROCESS_ID_LIST: 2 DWORDs (8 bytes), followed by ULONG_PTR array.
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
    """Named Win32 Mutex + Focus Event + instance metadata file per user data_dir."""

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
        mutex = self._api.CreateMutexW(None, False, self.mutex_name)
        err = ctypes.get_last_error()
        if not mutex:
            raise ctypes.WinError(err)
        if err == ERROR_ALREADY_EXISTS:
            self._api.CloseHandle(mutex)
            self._focus_running_instance()
            return False
        self.mutex = mutex
        self.focus_event = self._api.CreateEventW(None, False, False, self.event_name)
        self.is_primary = True
        return True

    def _focus_running_instance(self) -> None:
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
        event = self._api.OpenEventW(EVENT_MODIFY_STATE, False, self.event_name)
        if event:
            try:
                self._api.SetEvent(event)
            finally:
                self._api.CloseHandle(event)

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
            self.state_file.unlink(missing_ok=True)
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
        try:
            return int(self.root.winfo_id())
        except Exception:
            return 0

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


def wait_agent_port(port: int, server_proc: subprocess.Popen, timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if server_proc.poll() is not None:
            return
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return
        except OSError:
            time.sleep(0.1)


def start_release_supervisor(
    app_root: Path,
    config_path: Path | None,
    data_dir: Path,
    server_job: WindowsJobTree,
    log_path: Path,
    events: queue.Queue,
) -> None:
    """Background worker: run install_release (if needed) then supervise run_release.py."""
    from scripts import install_release
    from scripts.release_python_runtime import clean_python_environment

    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_stream = log_path.open("a", encoding="utf-8", errors="replace")

    def write_log(line: str) -> None:
        timestamp = time.strftime("%Y-%m-%d %H:%M:%S")
        log_stream.write(f"[{timestamp}] {line.rstrip()}\n")
        log_stream.flush()

    try:
        resolved_config = config_path if config_path is not None else ensure_desktop_config(app_root, data_dir)
        settings = config(resolved_config)
        in_place = preinstalled_python(app_root)
        run_root = app_root
        if not in_place:
            events.put(("status", "首次初始化离线运行环境…"))
            write_log("Bundle is not preinstalled; running offline install_release.install()")
            run_root = install_release.install(app_root, settings)

        events.put(("status", "正在启动计算内核与 Agent 边车…"))
        interpreter = python_path(run_root)
        if not interpreter.is_file():
            raise RuntimeError("未找到随包 Python 解释器：" + str(interpreter))

        command = [
            str(interpreter),
            "-I",
            "-B",
            str(run_root / "scripts/run_release.py"),
            "--config",
            str(resolved_config),
            "--no-browser",
            "--stop-on-stdin-eof",
        ]
        if in_place:
            command.append("--in-place")

        env = clean_python_environment(environment(settings, run_root))
        creationflags = 0
        if os.name == "nt":
            creationflags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW

        proc = subprocess.Popen(
            command,
            cwd=run_root,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1,
            creationflags=creationflags,
        )
        server_job.assign(proc)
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
                    agent_info = payload.get("agent")
                    if isinstance(agent_info, dict) and agent_info.get("enabled") and agent_info.get("port"):
                        wait_agent_port(int(agent_info["port"]), proc, timeout=10.0)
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
        events.put(("error", str(error)))
    finally:
        log_stream.close()


def run_system_tray_fallback(
    app_root: Path,
    url: str,
    server_proc: subprocess.Popen,
    guard: SingleInstanceGuard,
    *,
    auto_close_seconds: float | None = None,
) -> None:
    """Fallback when Microsoft Edge is absent: open default browser + Win32 tray exit menu."""
    webbrowser.open(url)
    if os.name != "nt":
        deadline = (time.monotonic() + auto_close_seconds) if auto_close_seconds else None
        while server_proc.poll() is None:
            if deadline is not None and time.monotonic() >= deadline:
                break
            time.sleep(0.2)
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
                webbrowser.open(url)
                return 0
            if event in (WM_RBUTTONUP, WM_CONTEXTMENU):
                menu = user.CreatePopupMenu()
                if menu:
                    try:
                        user.AppendMenuW(menu, MF_STRING, MENU_OPEN_ID, "打开 CableSimPro 工作台")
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
                webbrowser.open(url)
                return 0
            if cmd_id == MENU_EXIT_ID:
                user.DestroyWindow(hwnd)
                return 0
        elif msg == WM_TIMER and int(wparam) == TRAY_TIMER_ID:
            if guard.wait_focus_signal(0):
                webbrowser.open(url)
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
        raise ctypes.WinError(ctypes.get_last_error())

    hwnd = user.CreateWindowExW(0, class_name, APP_TITLE, 0, 0, 0, 0, 0, None, None, hinstance, None)
    if not hwnd:
        user.UnregisterClassW(class_name, hinstance)
        raise ctypes.WinError(ctypes.get_last_error())

    try:
        guard.publish(mode="browser_tray", window_hwnd=int(hwnd), url=url)
        nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
        nid.hWnd = hwnd
        nid.uID = 1
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
        nid.uCallbackMessage = WM_TRAYICON
        nid.hIcon = hicon
        nid.szTip = "CableSimPro — 本机服务运行中（右键退出）"
        shell.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))
        user.SetTimer(hwnd, TRAY_TIMER_ID, 200, None)

        msg = wintypes.MSG()
        while user.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
            user.TranslateMessage(ctypes.byref(msg))
            user.DispatchMessageW(ctypes.byref(msg))
    finally:
        remove_tray_icon(hwnd)
        if own_icon and hicon:
            user.DestroyIcon(hicon)
        user.UnregisterClassW(class_name, hinstance)


def launch_and_monitor_edge_app(
    edge_exe: Path,
    url: str,
    data_dir: Path,
    splash: SplashWindow,
    server_proc: subprocess.Popen,
    guard: SingleInstanceGuard,
    browser_job: WindowsJobTree,
    *,
    auto_close_seconds: float | None = None,
) -> None:
    """Open Edge --app with an isolated --user-data-dir and return when the window closes."""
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
    edge_proc = subprocess.Popen(command, cwd=data_dir)
    browser_job.assign(edge_proc)

    def tracked_pids() -> set[int]:
        pids = browser_job.pids()
        if edge_proc.poll() is None:
            pids.add(edge_proc.pid)
        return pids

    primary_hwnd = 0
    appear_deadline = time.monotonic() + 12.0
    while time.monotonic() < appear_deadline:
        splash.step_animation()
        windows = find_visible_windows_for_pids(tracked_pids())
        if windows:
            primary_hwnd = windows[0]
            break
        if edge_proc.poll() is not None and not browser_job.pids():
            break
        time.sleep(0.04)

    splash.close()
    guard.publish(
        mode="edge_app",
        window_hwnd=primary_hwnd,
        browser_pid=edge_proc.pid,
        url=url,
    )
    if primary_hwnd:
        focus_hwnd(primary_hwnd)

    started = time.monotonic()
    window_seen = primary_hwnd != 0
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
            # Once the user closes the --app window, exit promptly even if Edge
            # attempts to linger a background helper in the isolated profile.
            if missing_window_streak >= 3:
                break
        elif edge_proc.poll() is not None:
            break


def shutdown_server_tree(server_proc: subprocess.Popen | None, server_job: WindowsJobTree) -> None:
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
    server_proc: subprocess.Popen | None = None
    startup_t0 = time.perf_counter()
    log_path = data_dir / "logs/desktop.log"

    try:
        if not args.no_splash:
            try:
                splash = SplashWindow(app_root)
            except Exception:
                splash = None
        guard.publish(mode="splash", window_hwnd=(splash.hwnd if splash else 0), url="")

        events: queue.Queue = queue.Queue()
        worker = threading.Thread(
            target=start_release_supervisor,
            args=(app_root, explicit_config, data_dir, server_job, log_path, events),
            name="cablesim-release-supervisor",
            daemon=True,
        )
        worker.start()

        ready_payload: dict | None = None
        startup_error: str | None = None
        while ready_payload is None and startup_error is None:
            if splash is not None:
                splash.step_animation()
            if guard.wait_focus_signal(0) and splash is not None and splash.hwnd:
                focus_hwnd(splash.hwnd)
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
            if ready_payload is None and startup_error is None:
                time.sleep(0.03)

        if startup_error is not None or ready_payload is None:
            if splash is not None:
                splash.close()
                splash = None
            show_error_dialog((startup_error or "服务启动失败。") + f"\n\n日志文件：{log_path}")
            return 1

        url = str(ready_payload["url"])
        elapsed_ms = round((time.perf_counter() - startup_t0) * 1000)
        with log_path.open("a", encoding="utf-8", errors="replace") as stream:
            stream.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] Ready in {elapsed_ms} ms -> {url}\n")

        if splash is not None:
            splash.set_status("正在打开工作台窗口…")
            splash.step_animation()

        edge_exe = find_edge_executable()
        if edge_exe is not None and server_proc is not None:
            launch_and_monitor_edge_app(
                edge_exe,
                url,
                data_dir,
                splash if splash is not None else _NullSplash(),
                server_proc,
                guard,
                browser_job,
                auto_close_seconds=args.auto_close_seconds,
            )
            splash = None
        elif server_proc is not None:
            if splash is not None:
                splash.close()
                splash = None
            run_system_tray_fallback(
                app_root,
                url,
                server_proc,
                guard,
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
