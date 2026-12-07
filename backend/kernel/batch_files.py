"""Portable atomic JSON, hashing and process-scoped locks for dataset artifacts."""
from contextlib import contextmanager
from functools import lru_cache
from hashlib import sha256
import json
import os
import time
from pathlib import Path
from uuid import uuid4


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False).encode('utf-8')


def digest(value):
    return sha256(encoded(value)).hexdigest()


def read(path):
    return json.loads(Path(path).read_text('utf-8'), parse_constant=lambda s: (_ for _ in ()).throw(ValueError(s)))


def atomic(path, value):
    path=Path(path)
    path.parent.mkdir(parents=True,exist_ok=True)
    temporary=path.with_name(path.name+'.'+uuid4().hex+'.part')
    try:
        with temporary.open('xb') as stream:
            stream.write(encoded(value));stream.flush();os.fsync(stream.fileno())
        # Windows readers/antivirus can briefly hold a handle without DELETE
        # sharing. Keep the old complete file until replacement succeeds; do not
        # turn a transient progress-file collision into a failed Slurm run.
        deadline=time.monotonic()+2
        while True:
            try:
                os.replace(temporary,path);break
            except PermissionError as exc:
                if getattr(exc,'winerror',None) not in (5,32,33) or time.monotonic()>=deadline:raise
                time.sleep(.02)
    finally:
        temporary.unlink(missing_ok=True)


@lru_cache(maxsize=1)
def _nt_current_user_sid() -> str:
    import ctypes
    import ctypes.wintypes as wt

    advapi32 = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.GetCurrentProcess.restype = wt.HANDLE
    advapi32.OpenProcessToken.argtypes = [wt.HANDLE, wt.DWORD, ctypes.POINTER(wt.HANDLE)]
    advapi32.OpenProcessToken.restype = wt.BOOL
    advapi32.GetTokenInformation.argtypes = [wt.HANDLE, ctypes.c_int, wt.LPVOID, wt.DWORD, ctypes.POINTER(wt.DWORD)]
    advapi32.GetTokenInformation.restype = wt.BOOL
    advapi32.ConvertSidToStringSidW.argtypes = [wt.LPVOID, ctypes.POINTER(wt.LPWSTR)]
    advapi32.ConvertSidToStringSidW.restype = wt.BOOL
    kernel32.CloseHandle.argtypes = [wt.HANDLE]
    kernel32.CloseHandle.restype = wt.BOOL
    kernel32.LocalFree.argtypes = [wt.HLOCAL]
    kernel32.LocalFree.restype = wt.HLOCAL

    token = wt.HANDLE()
    if not advapi32.OpenProcessToken(kernel32.GetCurrentProcess(), 0x0008, ctypes.byref(token)):
        raise OSError(ctypes.get_last_error(), 'OpenProcessToken failed')
    try:
        needed = wt.DWORD(0)
        advapi32.GetTokenInformation(token, 1, None, 0, ctypes.byref(needed))
        buf = ctypes.create_string_buffer(needed.value)
        if not advapi32.GetTokenInformation(token, 1, buf, needed.value, ctypes.byref(needed)):
            raise OSError(ctypes.get_last_error(), 'GetTokenInformation failed')
        sid_ptr = ctypes.cast(buf, ctypes.POINTER(wt.LPVOID))[0]
        str_sid = wt.LPWSTR()
        if not advapi32.ConvertSidToStringSidW(sid_ptr, ctypes.byref(str_sid)):
            raise OSError(ctypes.get_last_error(), 'ConvertSidToStringSidW failed')
        try:
            return str(str_sid.value)
        finally:
            kernel32.LocalFree(str_sid)
    finally:
        kernel32.CloseHandle(token)


def _open_private_temporary(temporary: Path):
    if os.name != 'nt':
        fd = os.open(str(temporary), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.fchmod(fd, 0o600)
        except OSError:
            os.close(fd)
            raise
        return os.fdopen(fd, 'wb')

    import ctypes
    import ctypes.wintypes as wt
    import msvcrt

    advapi32 = ctypes.WinDLL('advapi32', use_last_error=True)
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.argtypes = [
        wt.LPCWSTR,
        wt.DWORD,
        ctypes.POINTER(wt.LPVOID),
        ctypes.POINTER(wt.ULONG),
    ]
    advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW.restype = wt.BOOL
    kernel32.LocalFree.argtypes = [wt.HLOCAL]
    kernel32.LocalFree.restype = wt.HLOCAL

    class SECURITY_ATTRIBUTES(ctypes.Structure):
        _fields_ = [
            ('nLength', wt.DWORD),
            ('lpSecurityDescriptor', wt.LPVOID),
            ('bInheritHandle', wt.BOOL),
        ]

    kernel32.CreateFileW.argtypes = [
        wt.LPCWSTR,
        wt.DWORD,
        wt.DWORD,
        ctypes.POINTER(SECURITY_ATTRIBUTES),
        wt.DWORD,
        wt.DWORD,
        wt.HANDLE,
    ]
    kernel32.CreateFileW.restype = wt.HANDLE

    sddl = f'D:P(A;;FA;;;{_nt_current_user_sid()})'
    sd = wt.LPVOID()
    if not advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, ctypes.byref(sd), None):
        raise OSError(ctypes.get_last_error(), 'ConvertStringSecurityDescriptorToSecurityDescriptorW failed')
    try:
        sa = SECURITY_ATTRIBUTES(ctypes.sizeof(SECURITY_ATTRIBUTES), sd, False)
        raw_path = str(temporary.resolve())
        if len(raw_path) >= 248 and not raw_path.startswith('\\\\'):
            raw_path = '\\\\?\\' + raw_path
        handle = kernel32.CreateFileW(raw_path, 0x40000000, 0, ctypes.byref(sa), 1, 0x80, None)
        if handle == wt.HANDLE(-1).value:
            err = ctypes.get_last_error()
            raise OSError(err, f'CreateFileW private file failed: {temporary}')
    finally:
        kernel32.LocalFree(sd)
    fd = msvcrt.open_osfhandle(handle, os.O_WRONLY)
    return os.fdopen(fd, 'wb')


def atomic_private_bytes(path, raw_bytes: bytes) -> None:
    """Atomically write bytes with owner-only permissions/DACL from temporary file creation."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + '.' + uuid4().hex + '.part')
    try:
        with _open_private_temporary(temporary) as stream:
            stream.write(raw_bytes)
            stream.flush()
            os.fsync(stream.fileno())
        deadline = time.monotonic() + 2
        while True:
            try:
                os.replace(temporary, path)
                break
            except PermissionError as exc:
                if getattr(exc, 'winerror', None) not in (5, 32, 33) or time.monotonic() >= deadline:
                    raise
                time.sleep(0.02)
        if os.name != 'nt':
            os.chmod(path, 0o600)
    finally:
        temporary.unlink(missing_ok=True)


def atomic_private(path, value) -> None:
    """Atomically write canonical JSON restricted to the current OS user from creation."""
    atomic_private_bytes(path, encoded(value))


@contextmanager
def locked(path, blocking=False):
    path=Path(path);path.parent.mkdir(parents=True,exist_ok=True)
    with path.open('a+b') as stream:
        stream.seek(0,2)
        if stream.tell()==0:
            stream.write(b'0');stream.flush()
        stream.seek(0)
        if os.name=='nt':
            import msvcrt
            deadline=time.monotonic()+120
            while True:
                try:msvcrt.locking(stream.fileno(),msvcrt.LK_NBLCK,1);break
                except OSError as exc:
                    if not blocking or time.monotonic()>=deadline:raise BlockingIOError('Another execution owns this dataset/sample') from exc
                    time.sleep(.05)
        else:
            import fcntl
            fcntl.flock(stream.fileno(),fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
        try:yield
        finally:
            stream.seek(0)
            if os.name=='nt':msvcrt.locking(stream.fileno(),msvcrt.LK_UNLCK,1)
            else:fcntl.flock(stream.fileno(),fcntl.LOCK_UN)
