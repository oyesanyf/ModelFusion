"""
HugOS AutoResearch Local Execution Daemon (Stream 2).

Production-grade local loopback server implementing the full Karpathy AutoResearch
protocol (`program.md`, immutable `prepare.py` oracle, `train.py` AST-validated
mutation & git ratchet, 9-metric telemetry, `results.tsv` + `analysis.ipynb`
analytics, Matplotlib `progress.png` rendering, and live SSE streaming).

Security & Reliability Invariants:
- Strict loopback bind ONLY (`127.0.0.1`, default port 5015, never 0.0.0.0 or 5050).
- Strict fail-closed Win32 Job Object confinement (`CREATE_SUSPENDED` ->
  `AssignProcessToJobObject` -> `IsProcessInJob == TRUE` -> `ResumeThread`, with
  `<8ms` `TerminateJobObject` tree termination on Stop/Abort/Timeout).
- `shell=False` on every subprocess call.
- Strict workspace path containment rejecting `..` traversal, UNC `\\`, null bytes,
  and NTFS Alternate Data Streams.
- Explicit `encoding="utf-8"` on all file and subprocess I/O.
- Zero Windows Registry or User/System PATH mutations.
- Zero third-party Python dependencies (Python 3 stdlib only).
"""

from __future__ import annotations

import argparse
import ast
import csv
import ctypes
from ctypes import wintypes
from datetime import datetime, timezone
import hashlib
from http import HTTPStatus
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import math
import os
from pathlib import Path
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
from typing import Any
import urllib.parse

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover - Python 3.10 fallback
    tomllib = None  # type: ignore[assignment]


SERVER_VERSION = "1.0.0"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 5015
OLLAMA_BASE_URL = "http://127.0.0.1:11434"
OLLAMA_PROBE_TIMEOUT_SEC = 0.4
OLLAMA_GENERATE_TIMEOUT_SEC = 240.0

RESULTS_HEADER = "commit\tval_bpb\tmemory_gb\tstatus\tdescription\n"
STATE_FILENAME = ".autoresearch_state.json"
METRICS_FILENAME = ".autoresearch_metrics.jsonl"
IGNORED_RUNTIME_FILES = (
    "results.tsv",
    "run.log",
    "progress.png",
    STATE_FILENAME,
    METRICS_FILENAME,
)

TAG_RE = re.compile(r"^[a-zA-Z0-9._-]{1,48}$")
COMMIT_RE = re.compile(r"^[0-9a-fA-F]{4,40}$")
GITHUB_URL_RE = re.compile(
    r"^https://github\.com/[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+(?:\.git)?/?$"
)
GITHUB_SLUG_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
ORIGIN_ALLOW_RE = re.compile(
    r"^(?:null|https?://(?:127\.0\.0\.1|localhost)(?::\d{1,5})?|chrome-extension://[a-z]{32})$",
    re.IGNORECASE,
)

KARPATHY_METRIC_KEYS = (
    "val_bpb",
    "training_seconds",
    "total_seconds",
    "peak_vram_mb",
    "mfu_percent",
    "total_tokens_M",
    "num_steps",
    "num_params_M",
    "depth",
)

METRIC_LINE_RE = re.compile(
    r"^(val_bpb|training_seconds|total_seconds|peak_vram_mb|mfu_percent|"
    r"total_tokens_M|num_steps|num_params_M|depth):\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|nan|inf|-inf)\s*$",
    re.IGNORECASE,
)
STEP_LINE_RE = re.compile(
    r"^step\s+(\d+)\s*\|\s*loss:\s*([0-9.]+)\s*\|\s*lrm:\s*([0-9.]+)\s*\|\s*"
    r"dt:\s*([0-9.]+)ms\s*\|\s*tok/s:\s*([0-9.]+)\s*\|\s*rem:\s*([0-9.]+)s"
)


class OracleViolationError(RuntimeError):
    """Raised when the immutable prepare.py oracle or repo boundary is violated."""


class PathSecurityError(ValueError):
    """Raised when a path violates workspace containment or safety checks."""


# ---------------------------------------------------------------------------
# Path Safety & Containment Helpers
# ---------------------------------------------------------------------------

def _validate_raw_path_tokens(raw_path: str) -> None:
    """Reject null bytes, UNC paths, and NTFS Alternate Data Streams."""
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise PathSecurityError("Path must be a non-empty string.")
    if "\x00" in raw_path:
        raise PathSecurityError("Null bytes are forbidden in paths.")
    stripped = raw_path.strip()
    if stripped.startswith("\\\\") or stripped.startswith("//"):
        raise PathSecurityError("UNC network paths are forbidden.")
    # Allow single Windows drive colon only at index 1 (e.g. D:\...)
    if sys.platform == "win32":
        colon_idx = stripped.find(":")
        if colon_idx != -1:
            if colon_idx != 1 or not stripped[0].isalpha():
                raise PathSecurityError("Invalid colon or NTFS Alternate Data Stream in path.")
            if ":" in stripped[2:]:
                raise PathSecurityError("NTFS Alternate Data Streams are forbidden.")
    elif ":" in stripped:
        raise PathSecurityError("Colons are forbidden in path.")


def validate_directory_path(raw_dir: str) -> Path:
    """Validate an absolute/local workspace or corpus directory path safely."""
    _validate_raw_path_tokens(raw_dir)
    parts = Path(raw_dir.strip()).parts
    if ".." in parts:
        raise PathSecurityError("Parent traversal ('..') is forbidden in directory paths.")
    return Path(raw_dir.strip()).resolve()


def safe_resolve_inside(workspace_dir: Path, rel_path: str) -> Path:
    """Strictly resolve a relative path inside workspace_dir (fail closed)."""
    _validate_raw_path_tokens(rel_path)
    cleaned = rel_path.strip()
    p = Path(cleaned)
    if p.is_absolute() or p.drive:
        raise PathSecurityError("Relative path required inside workspace.")
    if ".." in p.parts:
        raise PathSecurityError("Parent traversal ('..') is forbidden.")
    base_resolved = workspace_dir.resolve()
    target = (base_resolved / p).resolve()
    try:
        target.relative_to(base_resolved)
    except ValueError as exc:
        raise PathSecurityError(f"Path escapes workspace boundary: {rel_path}") from exc
    return target


def sha256_file(path: Path) -> str:
    """Compute hex SHA-256 of a file using bounded buffered binary reads."""
    resolved = validate_directory_path(str(path))
    if not resolved.is_file():
        raise FileNotFoundError(f"File not found for hashing: {resolved}")
    h = hashlib.sha256()
    max_chunks = 65536  # 4 GiB upper bound at 64 KiB chunks
    with resolved.open("rb") as f:
        for _ in range(max_chunks):
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def sanitize_tsv_text(text: str, max_len: int = 160) -> str:
    """Strip tabs, newlines, and control chars for safe 5-column TSV logging."""
    cleaned = re.sub(r"[\t\r\n\x00-\x1f\x7f]+", " ", str(text or "")).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3].rstrip() + "..."
    return cleaned or "experiment"


# ---------------------------------------------------------------------------
# Fail-Closed Win32 Job Object & POSIX Process Group Confinement
# ---------------------------------------------------------------------------

if sys.platform == "win32":
    _kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

    _CREATE_SUSPENDED = 0x00000004
    _CREATE_UNICODE_ENVIRONMENT = 0x00000400
    _CREATE_NO_WINDOW = 0x08000000
    _STARTF_USESHOWWINDOW = 0x00000001
    _STARTF_USESTDHANDLES = 0x00000100
    _SW_HIDE = 0
    _HANDLE_FLAG_INHERIT = 0x00000001
    _JOB_OBJECT_EXTENDED_LIMIT_INFO = 9
    _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000
    _GENERIC_READ = 0x80000000
    _FILE_SHARE_READ = 0x00000001
    _FILE_SHARE_WRITE = 0x00000002
    _OPEN_EXISTING = 3
    _STILL_ACTIVE = 259
    _INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

    class _SECURITY_ATTRIBUTES(ctypes.Structure):
        _fields_ = [
            ("nLength", wintypes.DWORD),
            ("lpSecurityDescriptor", ctypes.c_void_p),
            ("bInheritHandle", wintypes.BOOL),
        ]

    class _STARTUPINFOW(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("lpReserved", wintypes.LPWSTR),
            ("lpDesktop", wintypes.LPWSTR),
            ("lpTitle", wintypes.LPWSTR),
            ("dwX", wintypes.DWORD),
            ("dwY", wintypes.DWORD),
            ("dwXSize", wintypes.DWORD),
            ("dwYSize", wintypes.DWORD),
            ("dwXCountChars", wintypes.DWORD),
            ("dwYCountChars", wintypes.DWORD),
            ("dwFillAttribute", wintypes.DWORD),
            ("dwFlags", wintypes.DWORD),
            ("wShowWindow", wintypes.WORD),
            ("cbReserved2", wintypes.WORD),
            ("lpReserved2", ctypes.c_void_p),
            ("hStdInput", ctypes.c_void_p),
            ("hStdOutput", ctypes.c_void_p),
            ("hStdError", ctypes.c_void_p),
        ]

    class _PROCESS_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("hProcess", ctypes.c_void_p),
            ("hThread", ctypes.c_void_p),
            ("dwProcessId", wintypes.DWORD),
            ("dwThreadId", wintypes.DWORD),
        ]

    class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _IO_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("ReadOperationCount", ctypes.c_uint64),
            ("WriteOperationCount", ctypes.c_uint64),
            ("OtherOperationCount", ctypes.c_uint64),
            ("ReadTransferCount", ctypes.c_uint64),
            ("WriteTransferCount", ctypes.c_uint64),
            ("OtherTransferCount", ctypes.c_uint64),
        ]

    class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
            ("IoInfo", _IO_COUNTERS),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    _kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    _kernel32.CreateJobObjectW.restype = ctypes.c_void_p
    _kernel32.SetInformationJobObject.argtypes = [
        ctypes.c_void_p,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    _kernel32.SetInformationJobObject.restype = wintypes.BOOL
    _kernel32.AssignProcessToJobObject.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
    _kernel32.IsProcessInJob.argtypes = [
        ctypes.c_void_p,
        ctypes.c_void_p,
        ctypes.POINTER(wintypes.BOOL),
    ]
    _kernel32.IsProcessInJob.restype = wintypes.BOOL
    _kernel32.TerminateJobObject.argtypes = [ctypes.c_void_p, wintypes.UINT]
    _kernel32.TerminateJobObject.restype = wintypes.BOOL
    _kernel32.CreatePipe.argtypes = [
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(ctypes.c_void_p),
        ctypes.POINTER(_SECURITY_ATTRIBUTES),
        wintypes.DWORD,
    ]
    _kernel32.CreatePipe.restype = wintypes.BOOL
    _kernel32.SetHandleInformation.argtypes = [
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.DWORD,
    ]
    _kernel32.SetHandleInformation.restype = wintypes.BOOL
    _kernel32.CreateFileW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.POINTER(_SECURITY_ATTRIBUTES),
        wintypes.DWORD,
        wintypes.DWORD,
        ctypes.c_void_p,
    ]
    _kernel32.CreateFileW.restype = ctypes.c_void_p
    _kernel32.CreateProcessW.argtypes = [
        wintypes.LPCWSTR,
        wintypes.LPWSTR,
        ctypes.c_void_p,
        ctypes.c_void_p,
        wintypes.BOOL,
        wintypes.DWORD,
        ctypes.c_void_p,
        wintypes.LPCWSTR,
        ctypes.POINTER(_STARTUPINFOW),
        ctypes.POINTER(_PROCESS_INFORMATION),
    ]
    _kernel32.CreateProcessW.restype = wintypes.BOOL
    _kernel32.ResumeThread.argtypes = [ctypes.c_void_p]
    _kernel32.ResumeThread.restype = wintypes.DWORD
    _kernel32.TerminateProcess.argtypes = [ctypes.c_void_p, wintypes.UINT]
    _kernel32.TerminateProcess.restype = wintypes.BOOL
    _kernel32.WaitForSingleObject.argtypes = [ctypes.c_void_p, wintypes.DWORD]
    _kernel32.WaitForSingleObject.restype = wintypes.DWORD
    _kernel32.GetExitCodeProcess.argtypes = [
        ctypes.c_void_p,
        ctypes.POINTER(wintypes.DWORD),
    ]
    _kernel32.GetExitCodeProcess.restype = wintypes.BOOL
    _kernel32.CloseHandle.argtypes = [ctypes.c_void_p]
    _kernel32.CloseHandle.restype = wintypes.BOOL


class JobControlledProcess:
    """
    Fail-closed confined child process wrapper.

    On Windows:
      1. Creates Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE.
      2. Spawns child with CREATE_SUSPENDED (0x00000004) + CREATE_NO_WINDOW.
      3. Calls AssignProcessToJobObject.
      4. Asserts IsProcessInJob == TRUE BEFORE calling ResumeThread.
         Terminates immediately if assignment or assertion fails!
      5. On terminate(): invokes TerminateJobObject(hJob, 1) to kill the
         entire process tree in <8ms.
    On POSIX:
      Spawns with start_new_session=True (os.setsid) and kills via os.killpg.
    """

    def __init__(
        self,
        cmd: list[str],
        cwd: Path,
        env: dict[str, str],
    ) -> None:
        if not cmd:
            raise ValueError("Command cannot be empty.")
        self.cmd = list(cmd)
        self.cwd = cwd
        self.env = dict(env)
        self.pid: int | None = None
        self.stdout_stream: io.TextIOWrapper | None = None
        self._lock = threading.Lock()
        self._terminated = False
        self._closed = False
        self._returncode: int | None = None

        # Windows handles
        self._h_job: Any = None
        self._h_process: Any = None
        self._posix_proc: subprocess.Popen[str] | None = None

        if sys.platform == "win32":
            self._spawn_win32_suspended_job()
        else:
            self._spawn_posix_session()

    def _spawn_win32_suspended_job(self) -> None:
        import msvcrt

        exe_path = self.cmd[0]
        if not os.path.isabs(exe_path) or not os.path.exists(exe_path):
            resolved = shutil.which(exe_path, path=self.env.get("PATH"))
            if not resolved:
                raise FileNotFoundError(f"Executable not found: {exe_path}")
            exe_path = resolved

        h_job = _kernel32.CreateJobObjectW(None, None)
        if not h_job:
            err = ctypes.get_last_error()
            raise OSError(err, f"CreateJobObjectW failed (err={err})")

        h_read: Any = None
        h_write: Any = None
        h_nul: Any = None
        h_process: Any = None
        h_thread: Any = None

        try:
            job_info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
            job_info.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not _kernel32.SetInformationJobObject(
                h_job,
                _JOB_OBJECT_EXTENDED_LIMIT_INFO,
                ctypes.byref(job_info),
                ctypes.sizeof(job_info),
            ):
                err = ctypes.get_last_error()
                raise OSError(err, f"SetInformationJobObject failed (err={err})")

            sa = _SECURITY_ATTRIBUTES()
            sa.nLength = ctypes.sizeof(_SECURITY_ATTRIBUTES)
            sa.lpSecurityDescriptor = None
            sa.bInheritHandle = True

            read_ptr = ctypes.c_void_p()
            write_ptr = ctypes.c_void_p()
            if not _kernel32.CreatePipe(
                ctypes.byref(read_ptr), ctypes.byref(write_ptr), ctypes.byref(sa), 0
            ):
                err = ctypes.get_last_error()
                raise OSError(err, f"CreatePipe failed (err={err})")
            h_read = read_ptr.value
            h_write = write_ptr.value

            if not _kernel32.SetHandleInformation(h_read, _HANDLE_FLAG_INHERIT, 0):
                err = ctypes.get_last_error()
                raise OSError(err, f"SetHandleInformation failed (err={err})")

            h_nul = _kernel32.CreateFileW(
                "NUL",
                _GENERIC_READ,
                _FILE_SHARE_READ | _FILE_SHARE_WRITE,
                ctypes.byref(sa),
                _OPEN_EXISTING,
                0,
                None,
            )
            if not h_nul or h_nul == _INVALID_HANDLE_VALUE:
                h_nul = None

            si = _STARTUPINFOW()
            si.cb = ctypes.sizeof(_STARTUPINFOW)
            si.dwFlags = _STARTF_USESTDHANDLES | _STARTF_USESHOWWINDOW
            si.wShowWindow = _SW_HIDE
            si.hStdInput = h_nul
            si.hStdOutput = h_write
            si.hStdError = h_write

            pi = _PROCESS_INFORMATION()

            cmdline_str = subprocess.list2cmdline([exe_path, *self.cmd[1:]])
            cmdline_buf = ctypes.create_unicode_buffer(cmdline_str)
            env_str = "".join(f"{k}={v}\0" for k, v in self.env.items()) + "\0"
            env_buf = ctypes.create_unicode_buffer(env_str)

            flags = _CREATE_SUSPENDED | _CREATE_UNICODE_ENVIRONMENT | _CREATE_NO_WINDOW
            ok = _kernel32.CreateProcessW(
                exe_path,
                cmdline_buf,
                None,
                None,
                True,
                flags,
                ctypes.cast(env_buf, ctypes.c_void_p),
                str(self.cwd),
                ctypes.byref(si),
                ctypes.byref(pi),
            )
            if not ok:
                err = ctypes.get_last_error()
                raise OSError(err, f"CreateProcessW failed for {exe_path} (err={err})")

            h_process = pi.hProcess
            h_thread = pi.hThread
            self.pid = int(pi.dwProcessId)

            # Parent does not need write end or NUL once inherited by child.
            if h_write:
                _kernel32.CloseHandle(h_write)
                h_write = None
            if h_nul:
                _kernel32.CloseHandle(h_nul)
                h_nul = None

            # Fail-closed Job Object assignment BEFORE ResumeThread.
            if not _kernel32.AssignProcessToJobObject(h_job, h_process):
                err = ctypes.get_last_error()
                _kernel32.TerminateProcess(h_process, 1)
                raise RuntimeError(
                    f"AssignProcessToJobObject failed (err={err}); terminated suspended child."
                )

            in_job = wintypes.BOOL(False)
            if not _kernel32.IsProcessInJob(h_process, h_job, ctypes.byref(in_job)) or not bool(
                in_job.value
            ):
                _kernel32.TerminateProcess(h_process, 1)
                raise RuntimeError(
                    "IsProcessInJob assertion failed; terminated suspended child before ResumeThread."
                )

            if _kernel32.ResumeThread(h_thread) == 0xFFFFFFFF:
                err = ctypes.get_last_error()
                _kernel32.TerminateJobObject(h_job, 1)
                raise OSError(err, f"ResumeThread failed (err={err})")

            _kernel32.CloseHandle(h_thread)
            h_thread = None

            fd = msvcrt.open_osfhandle(int(h_read), os.O_RDONLY)
            h_read = None  # Owned by fd/TextIOWrapper now
            raw_stream = os.fdopen(fd, "rb", buffering=0)
            self.stdout_stream = io.TextIOWrapper(
                raw_stream, encoding="utf-8", errors="replace", newline=""
            )
            self._h_job = h_job
            self._h_process = h_process
            h_job = None
            h_process = None
        finally:
            if h_thread:
                _kernel32.CloseHandle(h_thread)
            if h_write:
                _kernel32.CloseHandle(h_write)
            if h_nul:
                _kernel32.CloseHandle(h_nul)
            if h_read:
                _kernel32.CloseHandle(h_read)
            if h_process:
                _kernel32.TerminateProcess(h_process, 1)
                _kernel32.CloseHandle(h_process)
            if h_job:
                _kernel32.CloseHandle(h_job)

    def _spawn_posix_session(self) -> None:
        proc = subprocess.Popen(
            self.cmd,
            cwd=str(self.cwd),
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            shell=False,
            start_new_session=True,
            encoding="utf-8",
            errors="replace",
        )
        self._posix_proc = proc
        self.pid = proc.pid
        self.stdout_stream = proc.stdout  # type: ignore[assignment]

    def terminate(self) -> float:
        """Kill the entire process tree immediately; return termination latency in ms."""
        t0 = time.perf_counter()
        with self._lock:
            if self._closed:
                return 0.0
            self._terminated = True
            if sys.platform == "win32":
                if self._h_job:
                    _kernel32.TerminateJobObject(self._h_job, 1)
                elif self._h_process:
                    _kernel32.TerminateProcess(self._h_process, 1)
            else:
                if self._posix_proc and self._posix_proc.poll() is None:
                    try:
                        os.killpg(os.getpgid(self._posix_proc.pid), signal.SIGKILL)
                    except ProcessLookupError:
                        pass
        return (time.perf_counter() - t0) * 1000.0

    def wait(self, timeout_sec: float | None = None) -> int:
        """Wait for child exit and return its exit code."""
        if self._returncode is not None:
            return self._returncode
        if sys.platform == "win32":
            if not self._h_process:
                return -1
            ms = 0xFFFFFFFF
            if timeout_sec is not None:
                ms = max(0, int(timeout_sec * 1000))
            res = _kernel32.WaitForSingleObject(self._h_process, ms)
            if res != 0:
                raise TimeoutError("Child process wait timed out.")
            code = wintypes.DWORD(0)
            if _kernel32.GetExitCodeProcess(self._h_process, ctypes.byref(code)):
                raw_code = int(code.value)
                # Convert signed 32-bit if needed
                if raw_code >= 0x80000000:
                    raw_code -= 0x100000000
                self._returncode = raw_code
            else:
                self._returncode = -1
            return self._returncode
        assert self._posix_proc is not None
        self._returncode = self._posix_proc.wait(timeout=timeout_sec)
        return self._returncode

    def poll(self) -> int | None:
        if self._returncode is not None:
            return self._returncode
        if sys.platform == "win32":
            if not self._h_process:
                return -1
            res = _kernel32.WaitForSingleObject(self._h_process, 0)
            if res == 0:
                return self.wait(timeout_sec=0)
            return None
        assert self._posix_proc is not None
        rc = self._posix_proc.poll()
        if rc is not None:
            self._returncode = rc
        return rc

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            if self.stdout_stream is not None:
                try:
                    self.stdout_stream.close()
                except Exception:
                    pass
                self.stdout_stream = None
            if sys.platform == "win32":
                if self._h_process:
                    _kernel32.CloseHandle(self._h_process)
                    self._h_process = None
                if self._h_job:
                    _kernel32.CloseHandle(self._h_job)
                    self._h_job = None


# ---------------------------------------------------------------------------
# Subprocess Helper (Always shell=False, UTF-8)
# ---------------------------------------------------------------------------

def run_cmd(
    cmd: list[str],
    cwd: Path | None = None,
    timeout: float = 30.0,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run a quick command synchronously with shell=False and explicit UTF-8."""
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        shell=False,
    )


# ---------------------------------------------------------------------------
# Hardware, Python Interpreter & Ollama Discovery
# ---------------------------------------------------------------------------

def _get_memory_info_gb() -> tuple[float, float]:
    """Return (total_ram_gb, free_ram_gb) using OS-native runtime APIs."""
    if sys.platform == "win32":
        class MEMORYSTATUSEX(ctypes.Structure):
            _fields_ = [
                ("dwLength", wintypes.DWORD),
                ("dwMemoryLoad", wintypes.DWORD),
                ("ullTotalPhys", ctypes.c_uint64),
                ("ullAvailPhys", ctypes.c_uint64),
                ("ullTotalPageFile", ctypes.c_uint64),
                ("ullAvailPageFile", ctypes.c_uint64),
                ("ullTotalVirtual", ctypes.c_uint64),
                ("ullAvailVirtual", ctypes.c_uint64),
                ("sullAvailExtendedVirtual", ctypes.c_uint64),
            ]

        ms = MEMORYSTATUSEX()
        ms.dwLength = ctypes.sizeof(MEMORYSTATUSEX)
        if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(ms)):
            total_gb = ms.ullTotalPhys / (1024.0 ** 3)
            free_gb = ms.ullAvailPhys / (1024.0 ** 3)
            return round(total_gb, 2), round(free_gb, 2)
        return 0.0, 0.0

    mem_total_kb = 0
    mem_avail_kb = 0
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("MemTotal:"):
                    mem_total_kb = int(line.split()[1])
                elif line.startswith("MemAvailable:"):
                    mem_avail_kb = int(line.split()[1])
    except Exception:
        pass
    return round(mem_total_kb / (1024.0 ** 2), 2), round(mem_avail_kb / (1024.0 ** 2), 2)


def _probe_nvidia_smi() -> list[dict[str, Any]]:
    """Probe nvidia-smi for GPU name, total/free VRAM (MB), and compute capability."""
    exe = shutil.which("nvidia-smi")
    if not exe:
        return []
    try:
        res = run_cmd(
            [
                exe,
                "--query-gpu=name,memory.total,memory.free,compute_cap",
                "--format=csv,noheader,nounits",
            ],
            timeout=4.0,
        )
        if res.returncode != 0:
            return []
        gpus: list[dict[str, Any]] = []
        for idx, raw_line in enumerate(res.stdout.splitlines()):
            line = raw_line.strip()
            if not line:
                continue
            parts = [p.strip() for p in line.split(",")]
            if len(parts) < 4:
                continue
            try:
                mem_total = float(parts[1])
            except ValueError:
                mem_total = 0.0
            try:
                mem_free = float(parts[2])
            except ValueError:
                mem_free = 0.0
            gpus.append(
                {
                    "index": idx,
                    "name": parts[0],
                    "memory_total_mb": round(mem_total, 1),
                    "memory_free_mb": round(mem_free, 1),
                    "compute_cap": parts[3],
                }
            )
        return gpus
    except Exception:
        return []


def _candidate_python_paths(workspace_dir: Path | None = None) -> list[str]:
    """Collect candidate Python interpreter executables in priority order."""
    seen: set[str] = set()
    candidates: list[str] = []

    def add(path_str: str | None) -> None:
        if not path_str:
            return
        cleaned = path_str.strip().strip('"')
        if not cleaned:
            return
        p = Path(cleaned)
        if not p.exists() or not p.is_file():
            return
        norm = str(p.resolve()).lower() if sys.platform == "win32" else str(p.resolve())
        if norm not in seen:
            seen.add(norm)
            candidates.append(str(p.resolve()))

    if workspace_dir:
        add(str(workspace_dir / ".venv" / "Scripts" / "python.exe"))
        add(str(workspace_dir / ".venv" / "bin" / "python"))

    # Prioritize explicit CUDA Python 3.12 installation on Windows
    add(r"C:\Users\oyesanyf\AppData\Local\Programs\Python\Python312\python.exe")
    user_profile = os.environ.get("USERPROFILE") or str(Path.home())
    add(str(Path(user_profile) / "AppData" / "Local" / "Programs" / "Python" / "Python312" / "python.exe"))

    # Discover via Windows `py -0p`
    py_launcher = shutil.which("py")
    if py_launcher:
        try:
            res = run_cmd([py_launcher, "-0p"], timeout=3.0)
            if res.returncode == 0:
                for line in res.stdout.splitlines():
                    # Format: " -V:3.12          C:\...\python.exe"
                    m = re.search(r"([A-Za-z]:\\[^\r\n]+?\.exe)\s*$", line.strip())
                    if m:
                        add(m.group(1))
        except Exception:
            pass

    add(sys.executable)
    add(shutil.which("python"))
    add(shutil.which("python3"))
    return candidates


_PROBE_PY_SCRIPT = """
import json, platform, importlib.util
out = {
    "version": platform.python_version(),
    "torch_installed": False,
    "torch_version": None,
    "cuda_available": False,
    "cuda_device_name": None,
    "matplotlib_installed": False,
    "pandas_installed": importlib.util.find_spec("pandas") is not None,
    "pyarrow_installed": importlib.util.find_spec("pyarrow") is not None,
    "tiktoken_installed": importlib.util.find_spec("tiktoken") is not None,
    "requests_installed": importlib.util.find_spec("requests") is not None,
}
try:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot  # noqa: F401
    out["matplotlib_installed"] = True
except Exception:
    out["matplotlib_installed"] = False
try:
    import torch
    out["torch_installed"] = True
    out["torch_version"] = getattr(torch, "__version__", None)
    out["cuda_available"] = bool(torch.cuda.is_available())
    if out["cuda_available"]:
        out["cuda_device_name"] = torch.cuda.get_device_name(0)
except Exception:
    pass
print(json.dumps(out))
""".strip()


def _probe_single_python(exe: str) -> dict[str, Any]:
    info: dict[str, Any] = {
        "path": exe,
        "version": None,
        "torch_installed": False,
        "torch_version": None,
        "cuda_available": False,
        "cuda_device_name": None,
        "matplotlib_installed": False,
        "pandas_installed": False,
        "pyarrow_installed": False,
        "tiktoken_installed": False,
        "requests_installed": False,
        "healthy": False,
    }
    try:
        res = run_cmd([exe, "-c", _PROBE_PY_SCRIPT], timeout=25.0)
        if res.returncode == 0 and res.stdout.strip():
            parsed = json.loads(res.stdout.strip().splitlines()[-1])
            info.update(parsed)
            info["healthy"] = True
    except Exception:
        pass
    return info


def discover_python_interpreters(workspace_dir: Path | None = None) -> dict[str, Any]:
    """Probe local Python interpreters and select optimal train & plot runtimes."""
    candidates = _candidate_python_paths(workspace_dir)
    results: list[dict[str, Any]] = []
    threads: list[threading.Thread] = []
    slot: dict[int, dict[str, Any]] = {}

    def worker(idx: int, exe: str) -> None:
        slot[idx] = _probe_single_python(exe)

    for idx, exe in enumerate(candidates):
        t = threading.Thread(target=worker, args=(idx, exe), daemon=True)
        threads.append(t)
        t.start()
    for t in threads:
        t.join(timeout=26.0)
    for idx in range(len(candidates)):
        if idx in slot:
            results.append(slot[idx])

    def _cuda_rank(item: dict[str, Any]) -> tuple[int, int, int, int, str]:
        ver = str(item.get("version") or "")
        path_lower = str(item.get("path") or "").lower()
        is_free_threaded = 1 if re.search(r"python\d+(?:\.\d+)?t\.exe$", path_lower) else 0
        is_312 = 0 if ver.startswith("3.12.") else 1
        has_cuda = 0 if item.get("cuda_available") else 1
        has_torch = 0 if item.get("torch_installed") else 1
        return (has_cuda, is_312, has_torch, is_free_threaded, path_lower)

    def _plot_rank(item: dict[str, Any]) -> tuple[int, int, int, str]:
        path_lower = str(item.get("path") or "").lower()
        is_free_threaded = 1 if re.search(r"python\d+(?:\.\d+)?t\.exe$", path_lower) else 0
        has_pandas = 0 if item.get("pandas_installed") else 1
        has_mpl = 0 if item.get("matplotlib_installed") else 1
        return (has_mpl, is_free_threaded, has_pandas, path_lower)

    healthy = [r for r in results if r.get("healthy")]
    recommended_train = None
    if healthy:
        best_train = sorted(healthy, key=_cuda_rank)[0]
        recommended_train = best_train["path"]
    else:
        recommended_train = sys.executable

    recommended_plot = None
    mpl_healthy = [r for r in healthy if r.get("matplotlib_installed")]
    if mpl_healthy:
        recommended_plot = sorted(mpl_healthy, key=_plot_rank)[0]["path"]

    return {
        "interpreters": results,
        "recommended_train_python": recommended_train,
        "recommended_plot_python": recommended_plot,
    }


def select_ollama_model_tier(free_ram_gb: float, free_vram_gb: float) -> str:
    """
    Dynamic Hardware-to-Model Scaling Matrix based strictly on runtime
    available/free RAM and free VRAM (NEVER total physical RAM).
    """
    if free_ram_gb >= 48.0 or free_vram_gb >= 24.0:
        return "qwen2.5:32b"
    if free_ram_gb >= 24.0 or free_vram_gb >= 14.0:
        return "qwen2.5:14b"
    if free_ram_gb >= 12.0 or free_vram_gb >= 4.5:
        return "qwen2.5:7b"
    if free_ram_gb >= 6.0 or free_vram_gb >= 2.0:
        return "qwen2.5:3b"
    return "qwen2.5:1.5b"


def probe_ollama(free_ram_gb: float, free_vram_gb: float) -> dict[str, Any]:
    """Probe Ollama /api/tags with a strict 400ms timeout and match hardware tier."""
    tier_model = select_ollama_model_tier(free_ram_gb, free_vram_gb)
    installed: list[str] = []
    online = False
    error_msg: str | None = None

    conn = http.client.HTTPConnection("127.0.0.1", 11434, timeout=OLLAMA_PROBE_TIMEOUT_SEC)
    try:
        conn.request("GET", "/api/tags")
        resp = conn.getresponse()
        if resp.status == 200:
            payload = json.loads(resp.read().decode("utf-8", errors="replace"))
            installed = [
                str(m.get("name"))
                for m in payload.get("models", [])
                if isinstance(m, dict) and m.get("name")
            ]
            online = True
    except Exception as exc:
        error_msg = str(exc)
    finally:
        conn.close()

    # Match installed tags dynamically without hardcoding -coder suffixes.
    tier_priority = [
        tier_model,
        "qwen2.5:32b",
        "qwen2.5:14b",
        "qwen2.5:7b",
        "qwen2.5:3b",
        "qwen2.5:1.5b",
    ]
    # Only consider tiers at or below hardware capacity first, then any installed non-embedding model
    try:
        start_idx = tier_priority.index(tier_model)
    except ValueError:
        start_idx = 0

    selected = tier_model
    matched_installed = False
    for cand in tier_priority[start_idx:]:
        for tag in installed:
            if tag == cand or tag.startswith(cand + "-"):
                selected = tag
                matched_installed = True
                break
        if matched_installed:
            break

    if not matched_installed and installed:
        non_embed = [
            t for t in installed if "embed" not in t.lower() and "nomic" not in t.lower()
        ]
        if non_embed:
            selected = non_embed[0]
            matched_installed = True

    return {
        "online": online,
        "endpoint": OLLAMA_BASE_URL,
        "installed_models": installed,
        "recommended_tier_model": tier_model,
        "selected_proposer_model": selected,
        "selected_model_installed": matched_installed,
        "error": error_msg,
    }


def get_cache_status(cache_dir: str | None = None) -> dict[str, Any]:
    """Inspect ~/.cache/autoresearch/ (or AUTORESEARCH_CACHE_DIR) readiness."""
    resolved_str = os.path.expanduser(
        cache_dir or os.environ.get("AUTORESEARCH_CACHE_DIR", "~/.cache/autoresearch")
    )
    root = Path(resolved_str)
    data_dir = root / "data"
    tok_dir = root / "tokenizer"
    shards = []
    if data_dir.exists() and data_dir.is_dir():
        shards = [
            p.name
            for p in data_dir.iterdir()
            if p.is_file() and p.name.startswith("shard_") and p.name.endswith(".parquet") and p.stat().st_size > 0
        ]
    has_val = "shard_06542.parquet" in shards
    train_shards = [s for s in shards if s != "shard_06542.parquet"]
    has_tok = (tok_dir / "tokenizer.json").is_file()
    has_tok_bytes = (tok_dir / "token_bytes.pt").is_file()
    return {
        "cache_dir": str(root),
        "shards_count": len(train_shards),
        "total_parquet_count": len(shards),
        "has_val_shard": has_val,
        "has_tokenizer": has_tok,
        "has_token_bytes": has_tok_bytes,
        "ready": bool(len(train_shards) >= 1 and has_val and has_tok and has_tok_bytes),
    }


def _probe_tool_version(tool_name: str) -> dict[str, Any]:
    exe = shutil.which(tool_name)
    if not exe:
        return {"installed": False, "path": None, "version": None}
    version = None
    try:
        res = run_cmd([exe, "--version"], timeout=3.0)
        if res.returncode == 0:
            version = res.stdout.strip().splitlines()[0]
    except Exception:
        pass
    return {"installed": True, "path": exe, "version": version}


# ---------------------------------------------------------------------------
# SSE Event Broker
# ---------------------------------------------------------------------------

class SSEBroker:
    """Thread-safe fan-out queue broker for Server-Sent Events."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._clients: list[queue.Queue[str]] = []

    def subscribe(self) -> queue.Queue[str]:
        q: queue.Queue[str] = queue.Queue(maxsize=256)
        with self._lock:
            self._clients.append(q)
        return q

    def unsubscribe(self, q: queue.Queue[str]) -> None:
        with self._lock:
            if q in self._clients:
                self._clients.remove(q)

    def publish(self, event_type: str, data: dict[str, Any]) -> None:
        payload = json.dumps(data, ensure_ascii=False)
        msg = f"event: {event_type}\ndata: {payload}\n\n"
        with self._lock:
            dead: list[queue.Queue[str]] = []
            for q in self._clients:
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    # Drop oldest item so fast streams don't stall slow consumers
                    try:
                        q.get_nowait()
                        q.put_nowait(msg)
                    except Exception:
                        dead.append(q)
            for q in dead:
                if q in self._clients:
                    self._clients.remove(q)


# ---------------------------------------------------------------------------
# AutoResearch Core Engine & State Manager
# ---------------------------------------------------------------------------

class AutoResearchEngine:
    """Authoritative controller for workspace lifecycle, oracle guard, proposer, and ratchet."""

    def __init__(self, initial_workspace: str | None = None) -> None:
        self.lock = threading.RLock()
        self.sse = SSEBroker()
        self.template_dir = Path(__file__).resolve().parent / "autoresearch_template"

        self.workspace_dir: Path | None = None
        self.profile: str = "auto"
        self.cache_dir: str | None = None
        self.prepare_sha256: str | None = None
        self.last_kept_commit: str | None = None
        self.best_val_bpb: float | None = None
        self.baseline_val_bpb: float | None = None
        self.last_crash_tail: str | None = None

        self.loop_state: str = "idle"
        self.stop_requested: bool = False
        self.pause_requested: bool = False
        self._active_job: JobControlledProcess | None = None
        self._worker_thread: threading.Thread | None = None
        self.active_trial: dict[str, Any] | None = None

        self._hw_cache: dict[str, Any] | None = None
        self._hw_cache_ts: float = 0.0

        if initial_workspace:
            self.open_workspace(initial_workspace)

    # ---- Hardware & Discovery ----

    def get_hardware(self, force_refresh: bool = False) -> dict[str, Any]:
        with self.lock:
            now = time.time()
            if not force_refresh and self._hw_cache and (now - self._hw_cache_ts) < 10.0:
                # Always refresh fast dynamic metrics (RAM, Ollama 400ms, cache status)
                cached = dict(self._hw_cache)
                total_ram_gb, free_ram_gb = _get_memory_info_gb()
                gpus = _probe_nvidia_smi()
                free_vram_mb = gpus[0]["memory_free_mb"] if gpus else 0.0
                total_vram_mb = gpus[0]["memory_total_mb"] if gpus else 0.0
                cached["ram"] = {
                    "total_gb": total_ram_gb,
                    "free_gb": free_ram_gb,
                }
                cached["gpus"] = gpus
                cached["ollama"] = probe_ollama(free_ram_gb, free_vram_mb / 1024.0)
                cached["cache"] = get_cache_status(self.cache_dir)
                cached["recommended_profile"] = self._compute_recommended_profile(
                    gpus,
                    total_vram_mb / 1024.0,
                    free_vram_mb / 1024.0,
                    cached["python"],
                )
                return cached
            ws = self.workspace_dir

        total_ram_gb, free_ram_gb = _get_memory_info_gb()
        gpus = _probe_nvidia_smi()
        free_vram_mb = gpus[0]["memory_free_mb"] if gpus else 0.0
        total_vram_mb = gpus[0]["memory_total_mb"] if gpus else 0.0
        py_info = discover_python_interpreters(ws)
        git_info = _probe_tool_version("git")
        uv_info = _probe_tool_version("uv")
        ollama_info = probe_ollama(free_ram_gb, free_vram_mb / 1024.0)
        cache_info = get_cache_status(self.cache_dir)
        rec_profile = self._compute_recommended_profile(
            gpus, total_vram_mb / 1024.0, free_vram_mb / 1024.0, py_info
        )

        payload = {
            "cpu_count": os.cpu_count() or 1,
            "ram": {
                "total_gb": total_ram_gb,
                "free_gb": free_ram_gb,
            },
            "gpus": gpus,
            "python": py_info,
            "tools": {
                "git": git_info,
                "uv": uv_info,
            },
            "ollama": ollama_info,
            "recommended_profile": rec_profile,
            "cache": cache_info,
        }
        with self.lock:
            self._hw_cache = payload
            self._hw_cache_ts = time.time()
        return payload

    @staticmethod
    def _compute_recommended_profile(
        gpus: list[dict[str, Any]],
        total_vram_gb: float,
        free_vram_gb: float,
        py_info: dict[str, Any],
    ) -> str:
        has_cuda_py = any(
            item.get("cuda_available") for item in py_info.get("interpreters", [])
        )
        if (gpus or has_cuda_py) and (free_vram_gb >= 40.0 or total_vram_gb >= 40.0):
            return "h100"
        if gpus and has_cuda_py:
            return "rtx8gb"
        return "cpu"

    # ---- Persistence (.autoresearch_state.json & results.tsv) ----

    def _state_file(self, ws: Path) -> Path:
        return ws / STATE_FILENAME

    def _metrics_file(self, ws: Path) -> Path:
        return ws / METRICS_FILENAME

    def _save_state(self) -> None:
        with self.lock:
            if not self.workspace_dir:
                return
            data = {
                "workspace_dir": str(self.workspace_dir),
                "profile": self.profile,
                "cache_dir": self.cache_dir,
                "prepare_sha256": self.prepare_sha256,
                "last_kept_commit": self.last_kept_commit,
                "best_val_bpb": self.best_val_bpb,
                "baseline_val_bpb": self.baseline_val_bpb,
                "last_crash_tail": self.last_crash_tail,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            }
            self._state_file(self.workspace_dir).write_text(
                json.dumps(data, indent=2), encoding="utf-8"
            )

    def _load_state_from_disk(self, ws: Path) -> dict[str, Any]:
        sf = self._state_file(ws)
        if not sf.is_file():
            return {}
        try:
            return json.loads(sf.read_text(encoding="utf-8"))
        except Exception:
            return {}

    def _ensure_gitignore_entries(self, ws: Path, commit_if_tracked: bool = True) -> None:
        gi_path = ws / ".gitignore"
        existing = gi_path.read_text(encoding="utf-8") if gi_path.is_file() else ""
        lines = existing.splitlines()
        needed = [
            "results.tsv",
            "run.log",
            "progress.png",
            STATE_FILENAME,
            METRICS_FILENAME,
        ]
        added = False
        for entry in needed:
            if entry not in lines:
                lines.append(entry)
                added = True
        if added or not gi_path.is_file():
            content = "\n".join(lines).rstrip("\n") + "\n"
            gi_path.write_text(content, encoding="utf-8")
            if commit_if_tracked and (ws / ".git").exists():
                tracked = run_cmd(["git", "ls-files", "--error-unmatch", ".gitignore"], cwd=ws)
                if tracked.returncode == 0:
                    run_cmd(["git", "add", ".gitignore"], cwd=ws)
                    run_cmd(
                        ["git", "commit", "--only", ".gitignore", "-m", "autoresearch: ignore runtime logs"],
                        cwd=ws,
                    )

    def _ensure_results_header(self, ws: Path, reset: bool = False) -> None:
        res_path = ws / "results.tsv"
        if reset or not res_path.is_file() or res_path.stat().st_size == 0:
            res_path.write_text(RESULTS_HEADER, encoding="utf-8")
            if reset:
                mf = self._metrics_file(ws)
                if mf.is_file():
                    mf.unlink()

    def _read_results_rows(self, ws: Path) -> list[dict[str, Any]]:
        res_path = ws / "results.tsv"
        if not res_path.is_file():
            return []
        rows: list[dict[str, Any]] = []
        with open(res_path, "r", encoding="utf-8", errors="replace", newline="") as f:
            reader = csv.DictReader(f, delimiter="\t")
            for idx, raw in enumerate(reader):
                if not raw:
                    continue
                commit = (raw.get("commit") or "").strip()
                if not commit:
                    continue
                try:
                    val_bpb = float(raw.get("val_bpb") or 0.0)
                except ValueError:
                    val_bpb = 0.0
                try:
                    mem_gb = float(raw.get("memory_gb") or 0.0)
                except ValueError:
                    mem_gb = 0.0
                status = (raw.get("status") or "").strip().lower()
                desc = (raw.get("description") or "").strip()
                rows.append(
                    {
                        "index": idx,
                        "commit": commit,
                        "val_bpb": val_bpb,
                        "memory_gb": mem_gb,
                        "status": status,
                        "description": desc,
                    }
                )
        return rows

    def _read_metrics_jsonl(self, ws: Path) -> list[dict[str, Any]]:
        mf = self._metrics_file(ws)
        if not mf.is_file():
            return []
        items: list[dict[str, Any]] = []
        with open(mf, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                s = line.strip()
                if not s:
                    continue
                try:
                    items.append(json.loads(s))
                except Exception:
                    continue
        return items

    def _recompute_best_from_results(self, ws: Path) -> None:
        rows = self._read_results_rows(ws)
        kept = [r for r in rows if r["status"] == "keep" and r["val_bpb"] > 0]
        if kept:
            self.baseline_val_bpb = kept[0]["val_bpb"]
            best_row = min(kept, key=lambda r: r["val_bpb"])
            self.best_val_bpb = best_row["val_bpb"]
            self.last_kept_commit = kept[-1]["commit"]
        else:
            self.baseline_val_bpb = None
            self.best_val_bpb = None

    # ---- Git Helpers ----

    def _git_head_short(self, ws: Path) -> str:
        res = run_cmd(["git", "rev-parse", "--short=7", "HEAD"], cwd=ws)
        if res.returncode != 0:
            raise RuntimeError(f"git rev-parse HEAD failed: {res.stderr.strip()}")
        return res.stdout.strip()

    def _git_branch(self, ws: Path) -> str:
        res = run_cmd(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=ws)
        return res.stdout.strip() if res.returncode == 0 else ""

    def _ensure_local_git_identity(self, ws: Path) -> None:
        name = run_cmd(["git", "config", "user.name"], cwd=ws)
        if name.returncode != 0 or not name.stdout.strip():
            run_cmd(["git", "config", "--local", "user.name", "AutoResearch Agent"], cwd=ws)
        email = run_cmd(["git", "config", "user.email"], cwd=ws)
        if email.returncode != 0 or not email.stdout.strip():
            run_cmd(["git", "config", "--local", "user.email", "autoresearch@localhost"], cwd=ws)

    # ---- Workspace Lifecycle ----

    def clone_workspace(self, dest_dir: str, url: str = "https://github.com/karpathy/autoresearch") -> dict[str, Any]:
        self._assert_idle()
        dest = validate_directory_path(dest_dir)
        raw_url = (url or "").strip()
        if GITHUB_SLUG_RE.match(raw_url):
            raw_url = f"https://github.com/{raw_url}.git"
        if not GITHUB_URL_RE.match(raw_url):
            raise ValueError(
                "URL must be an HTTPS GitHub repository URL (e.g. https://github.com/karpathy/autoresearch)."
            )
        if dest.exists() and any(dest.iterdir()):
            raise FileExistsError(f"Destination directory already exists and is non-empty: {dest}")
        dest.parent.mkdir(parents=True, exist_ok=True)

        with self.lock:
            self.loop_state = "cloning"
        self.sse.publish("state_changed", {"loop_state": "cloning", "dest_dir": str(dest)})

        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"
        job = JobControlledProcess(["git", "clone", "--progress", raw_url, str(dest)], cwd=dest.parent, env=env)
        with self.lock:
            self._active_job = job
        try:
            assert job.stdout_stream is not None
            lines: list[str] = []
            for line in iter(job.stdout_stream.readline, ""):
                clean = line.rstrip("\r\n")
                if clean:
                    lines.append(clean)
                    self.sse.publish("workspace_clone_log", {"line": clean})
            rc = job.wait()
            if rc != 0:
                tail = "\n".join(lines[-20:])
                raise RuntimeError(f"git clone failed (exit {rc}): {tail}")
        finally:
            job.close()
            with self.lock:
                self._active_job = None
                if self.loop_state == "cloning":
                    self.loop_state = "idle"

        return self.open_workspace(str(dest))

    def init_workspace(
        self,
        dest_dir: str,
        profile: str = "auto",
        tag: str | None = None,
    ) -> dict[str, Any]:
        self._assert_idle()
        if not self.template_dir.is_dir():
            raise FileNotFoundError(f"Template directory missing: {self.template_dir}")
        dest = validate_directory_path(dest_dir)
        if profile not in ("auto", "h100", "rtx8gb", "cpu"):
            raise ValueError(f"Invalid profile '{profile}'. Must be auto, h100, rtx8gb, or cpu.")
        if tag:
            if not TAG_RE.match(tag):
                raise ValueError("Invalid branch tag. Must match ^[a-zA-Z0-9._-]{1,48}$.")

        dest.mkdir(parents=True, exist_ok=True)
        for item in self.template_dir.iterdir():
            if item.name in ("__pycache__", ".git"):
                continue
            target = dest / item.name
            if item.is_dir():
                shutil.copytree(item, target, dirs_exist_ok=True)
            else:
                shutil.copy2(item, target)

        self._ensure_gitignore_entries(dest, commit_if_tracked=False)

        if not (dest / ".git").exists():
            init_res = run_cmd(["git", "init"], cwd=dest)
            if init_res.returncode != 0:
                raise RuntimeError(f"git init failed: {init_res.stderr.strip()}")
        self._ensure_local_git_identity(dest)

        # Create initial commit if repo has no commits yet
        has_head = run_cmd(["git", "rev-parse", "--verify", "HEAD"], cwd=dest)
        if has_head.returncode != 0:
            run_cmd(["git", "add", "program.md", "prepare.py", "train.py", ".gitignore", "pyproject.toml", "README.md", "analysis.ipynb", ".python-version"], cwd=dest)
            # Add any remaining template files cleanly while respecting .gitignore
            run_cmd(["git", "add", "."], cwd=dest)
            commit_res = run_cmd(
                ["git", "commit", "-m", "Initialize Karpathy AutoResearch workspace"],
                cwd=dest,
            )
            if commit_res.returncode != 0:
                raise RuntimeError(f"Initial git commit failed: {commit_res.stderr.strip()}")

        state = self.open_workspace(str(dest))
        with self.lock:
            self.profile = profile
            self._save_state()

        if tag:
            return self.create_branch(tag, force_checkout=False)
        return self.get_workspace_summary()

    def open_workspace(self, workspace_dir: str) -> dict[str, Any]:
        self._assert_idle()
        ws = validate_directory_path(workspace_dir)
        if not ws.is_dir():
            raise FileNotFoundError(f"Workspace directory not found: {ws}")
        for req_file in ("program.md", "prepare.py", "train.py"):
            if not (ws / req_file).is_file():
                raise FileNotFoundError(
                    f"Workspace missing required Karpathy file '{req_file}' in {ws}"
                )

        if not (ws / ".git").exists():
            run_cmd(["git", "init"], cwd=ws)
            self._ensure_local_git_identity(ws)
            self._ensure_gitignore_entries(ws, commit_if_tracked=False)
            run_cmd(["git", "add", "."], cwd=ws)
            run_cmd(["git", "commit", "-m", "Initialize AutoResearch workspace"], cwd=ws)
        else:
            self._ensure_local_git_identity(ws)

        disk_state = self._load_state_from_disk(ws)
        current_prepare_hash = sha256_file(ws / "prepare.py")
        locked_hash = disk_state.get("prepare_sha256") or current_prepare_hash
        oracle_valid = current_prepare_hash == locked_hash

        with self.lock:
            self.workspace_dir = ws
            self.profile = disk_state.get("profile") or "auto"
            self.cache_dir = disk_state.get("cache_dir")
            self.prepare_sha256 = locked_hash
            self.last_kept_commit = disk_state.get("last_kept_commit")
            self.best_val_bpb = disk_state.get("best_val_bpb")
            self.baseline_val_bpb = disk_state.get("baseline_val_bpb")
            self.last_crash_tail = disk_state.get("last_crash_tail")

            self._recompute_best_from_results(ws)
            if not self.last_kept_commit:
                try:
                    self.last_kept_commit = self._git_head_short(ws)
                except Exception:
                    self.last_kept_commit = None
            self._save_state()

        summary = self.get_workspace_summary()
        summary["oracle_valid"] = oracle_valid
        if not oracle_valid:
            summary["oracle_warning"] = (
                "prepare.py SHA-256 differs from previously locked hash!"
            )
        self.sse.publish("workspace_opened", summary)
        return summary

    def get_workspace_summary(self) -> dict[str, Any]:
        ws = self._require_workspace()
        prepare_path = ws / "prepare.py"
        current_hash = sha256_file(prepare_path)
        return {
            "workspace_dir": str(ws),
            "profile": self.profile,
            "git_branch": self._git_branch(ws),
            "git_head": self._git_head_short(ws),
            "last_kept_commit": self.last_kept_commit,
            "best_val_bpb": self.best_val_bpb,
            "baseline_val_bpb": self.baseline_val_bpb,
            "prepare_sha256": current_hash,
            "locked_prepare_sha256": self.prepare_sha256,
            "oracle_valid": current_hash == self.prepare_sha256,
            "loop_state": self.loop_state,
            "cache_status": get_cache_status(self.cache_dir),
            "results_count": len(self._read_results_rows(ws)),
        }

    # ---- Setup Protocol & Immutable Oracle Guard ----

    def create_branch(self, tag: str, force_checkout: bool = False) -> dict[str, Any]:
        self._assert_idle()
        ws = self._require_workspace()
        if not TAG_RE.match(tag or ""):
            raise ValueError("Invalid tag. Must match ^[a-zA-Z0-9._-]{1,48}$.")
        branch = f"autoresearch/{tag}"

        ref_check = run_cmd(
            ["git", "show-ref", "--verify", "--quiet", f"refs/heads/{branch}"],
            cwd=ws,
        )
        exists = ref_check.returncode == 0
        if exists and not force_checkout:
            raise FileExistsError(f"Branch '{branch}' already exists.")

        if exists:
            res = run_cmd(["git", "checkout", branch], cwd=ws)
        else:
            res = run_cmd(["git", "checkout", "-b", branch], cwd=ws)
        if res.returncode != 0:
            raise RuntimeError(f"git checkout failed: {res.stderr.strip()}")

        self._ensure_gitignore_entries(ws, commit_if_tracked=True)
        self._ensure_results_header(ws, reset=(not exists))

        with self.lock:
            self.prepare_sha256 = sha256_file(ws / "prepare.py")
            self.last_kept_commit = self._git_head_short(ws)
            self._recompute_best_from_results(ws)
            self._save_state()

        summary = self.get_workspace_summary()
        self.sse.publish("branch_created", summary)
        return summary

    def verify_immutable_oracle(self) -> None:
        """
        Fail-closed verification BEFORE every trial and every git commit:
        1. `prepare.py` SHA-256 matches locked hash.
        2. `git status --porcelain` shows NO modified tracked files other than `train.py`.
        """
        ws = self._require_workspace()
        prepare_path = ws / "prepare.py"
        if not prepare_path.is_file():
            raise OracleViolationError("prepare.py is missing from workspace.")
        if not self.prepare_sha256:
            raise OracleViolationError("prepare.py SHA-256 lock is not initialized.")

        actual_hash = sha256_file(prepare_path)
        if actual_hash != self.prepare_sha256:
            raise OracleViolationError(
                f"Immutable oracle violation: prepare.py SHA-256 changed "
                f"(expected {self.prepare_sha256[:12]}..., got {actual_hash[:12]}...)."
            )

        status_res = run_cmd(["git", "status", "--porcelain"], cwd=ws)
        if status_res.returncode != 0:
            raise OracleViolationError(f"git status failed: {status_res.stderr.strip()}")

        violations: list[str] = []
        for raw_line in status_res.stdout.splitlines():
            if not raw_line.strip():
                continue
            code = raw_line[:2]
            rel = raw_line[3:].strip().strip('"')
            if " -> " in rel:
                rel = rel.split(" -> ")[-1].strip().strip('"')
            if code == "??":
                # Untracked files are allowed (e.g., results.tsv, run.log, progress.png, state)
                continue
            if rel != "train.py":
                violations.append(f"{code} {rel}")

        if violations:
            raise OracleViolationError(
                "Immutable oracle violation: tracked files other than train.py have uncommitted modifications: "
                + ", ".join(violations)
            )

    def start_prepare(
        self,
        num_shards: int = 2,
        local_corpus: str | None = None,
        vocab_size: int = 8192,
        python_exe: str | None = None,
    ) -> dict[str, Any]:
        ws = self._require_workspace()
        self.verify_immutable_oracle()

        if not isinstance(num_shards, int) or num_shards < 1 or num_shards > 6542:
            raise ValueError("num_shards must be an integer between 1 and 6542.")
        if not isinstance(vocab_size, int) or vocab_size < 256 or vocab_size > 131072:
            raise ValueError("vocab_size must be between 256 and 131072.")

        corpus_resolved: str | None = None
        if local_corpus:
            corpus_path = validate_directory_path(local_corpus)
            if not corpus_path.exists():
                raise FileNotFoundError(f"local_corpus does not exist: {corpus_path}")
            corpus_resolved = str(corpus_path)

        selected_python = self._resolve_train_python(python_exe)

        with self.lock:
            if self._is_worker_busy_locked():
                raise RuntimeError("BUSY: Another AutoResearch task is currently running.")
            self.stop_requested = False
            self.pause_requested = False
            self.loop_state = "preparing"

        def runner() -> None:
            cmd = [
                selected_python,
                "-u",
                "prepare.py",
                "--num-shards",
                str(num_shards),
                "--vocab-size",
                str(vocab_size),
            ]
            if corpus_resolved:
                cmd.extend(["--local-corpus", corpus_resolved])

            env = self._build_child_env(time_budget_sec=None)
            job = JobControlledProcess(cmd, cwd=ws, env=env)
            with self.lock:
                self._active_job = job
            self.sse.publish(
                "prepare_started",
                {"cmd": cmd, "python_exe": selected_python, "num_shards": num_shards},
            )
            exit_code = -1
            try:
                assert job.stdout_stream is not None
                for line in iter(job.stdout_stream.readline, ""):
                    clean = line.rstrip("\r\n")
                    if clean:
                        self.sse.publish("prepare_log", {"line": clean})
                    if self.stop_requested:
                        job.terminate()
                        break
                exit_code = job.wait()
            except Exception as exc:
                self.sse.publish("prepare_error", {"error": str(exc)})
            finally:
                job.close()
                with self.lock:
                    self._active_job = None
                    self.loop_state = "stopped" if self.stop_requested else "idle"
                cache = get_cache_status(self.cache_dir)
                self.sse.publish(
                    "prepare_completed",
                    {
                        "exit_code": exit_code,
                        "aborted": self.stop_requested,
                        "cache_status": cache,
                    },
                )

        t = threading.Thread(target=runner, daemon=True)
        with self.lock:
            self._worker_thread = t
        t.start()
        return {
            "status": "started",
            "loop_state": "preparing",
            "python_exe": selected_python,
            "num_shards": num_shards,
            "vocab_size": vocab_size,
        }

    # ---- Workspace Files & Git Operations ----

    def get_files_payload(self) -> dict[str, Any]:
        ws = self._require_workspace()
        program_md = (ws / "program.md").read_text(encoding="utf-8", errors="replace")
        prepare_py = (ws / "prepare.py").read_text(encoding="utf-8", errors="replace")
        train_py = (ws / "train.py").read_text(encoding="utf-8", errors="replace")

        run_log_path = ws / "run.log"
        if run_log_path.is_file():
            full_text = run_log_path.read_text(encoding="utf-8", errors="replace")
            lines = full_text.splitlines()
            tail = "\n".join(lines[-120:])
            full_len = len(full_text)
            line_count = len(lines)
        else:
            tail = ""
            full_len = 0
            line_count = 0

        git_diff = ""
        head_short = self._git_head_short(ws)
        if self.last_kept_commit and self.last_kept_commit != head_short:
            diff_res = run_cmd(["git", "diff", self.last_kept_commit, "--", "train.py"], cwd=ws)
            if diff_res.returncode == 0:
                git_diff = diff_res.stdout
        if not git_diff:
            diff_res = run_cmd(["git", "diff", "--", "train.py"], cwd=ws)
            if diff_res.returncode == 0 and diff_res.stdout.strip():
                git_diff = diff_res.stdout
            else:
                prev_diff = run_cmd(["git", "diff", "HEAD~1", "HEAD", "--", "train.py"], cwd=ws)
                if prev_diff.returncode == 0:
                    git_diff = prev_diff.stdout

        prepare_hash = sha256_file(ws / "prepare.py")
        return {
            "workspace_dir": str(ws),
            "program_md": program_md,
            "prepare_py": {
                "content": prepare_py,
                "readonly": True,
                "sha256": prepare_hash,
                "locked_sha256": self.prepare_sha256,
                "oracle_valid": prepare_hash == self.prepare_sha256,
            },
            "train_py": train_py,
            "run_log": {
                "tail": tail,
                "full_length": full_len,
                "line_count": line_count,
            },
            "git_diff": git_diff,
            "git_branch": self._git_branch(ws),
            "git_head": self._git_head_short(ws),
            "last_kept_commit": self.last_kept_commit,
            "cache_status": get_cache_status(self.cache_dir),
        }

    def save_program_md(self, content: str) -> dict[str, Any]:
        ws = self._require_workspace()
        if not isinstance(content, str):
            raise ValueError("content must be a string.")
        prog_path = safe_resolve_inside(ws, "program.md")
        prog_path.write_text(content, encoding="utf-8")

        head_before = self._git_head_short(ws)
        status = run_cmd(["git", "status", "--porcelain", "--", "program.md"], cwd=ws)
        if status.returncode == 0 and status.stdout.strip():
            run_cmd(["git", "add", "program.md"], cwd=ws)
            c_res = run_cmd(
                ["git", "commit", "--only", "program.md", "-m", "autoresearch: update program.md"],
                cwd=ws,
            )
            if c_res.returncode == 0:
                head_after = self._git_head_short(ws)
                with self.lock:
                    if self.last_kept_commit == head_before:
                        self.last_kept_commit = head_after
                        self._save_state()

        self.sse.publish("file_saved", {"file": "program.md", "git_head": self._git_head_short(ws)})
        return {"ok": True, "file": "program.md", "bytes": len(content.encode("utf-8"))}

    def save_train_py(self, content: str) -> dict[str, Any]:
        ws = self._require_workspace()
        if not isinstance(content, str):
            raise ValueError("content must be a string.")
        ast.parse(content, filename="train.py")
        train_path = safe_resolve_inside(ws, "train.py")
        train_path.write_text(content, encoding="utf-8")
        self.sse.publish("file_saved", {"file": "train.py", "bytes": len(content.encode("utf-8"))})
        return {"ok": True, "file": "train.py", "bytes": len(content.encode("utf-8"))}

    def get_git_log(self, limit: int = 50) -> list[dict[str, Any]]:
        ws = self._require_workspace()
        limit = max(1, min(int(limit), 200))
        res = run_cmd(
            ["git", "log", f"-n{limit}", "--format=%H%x09%h%x09%at%x09%cI%x09%s"],
            cwd=ws,
        )
        if res.returncode != 0:
            return []
        head_short = self._git_head_short(ws)
        commits: list[dict[str, Any]] = []
        for line in res.stdout.splitlines():
            parts = line.split("\t", 4)
            if len(parts) < 5:
                continue
            commits.append(
                {
                    "hash": parts[0],
                    "short_hash": parts[1],
                    "timestamp": int(parts[2]) if parts[2].isdigit() else 0,
                    "iso_date": parts[3],
                    "message": parts[4],
                    "is_head": parts[1] == head_short,
                    "is_kept": parts[1] == self.last_kept_commit,
                }
            )
        return commits

    def git_rollback(self, commit: str) -> dict[str, Any]:
        self._assert_idle()
        ws = self._require_workspace()
        if not COMMIT_RE.match((commit or "").strip()):
            raise ValueError("Invalid commit hash format.")
        target = commit.strip()

        verify = run_cmd(["git", "rev-parse", "--verify", f"{target}^{{commit}}"], cwd=ws)
        if verify.returncode != 0:
            raise FileNotFoundError(f"Commit '{target}' not found.")
        full_hash = verify.stdout.strip()

        on_branch = run_cmd(["git", "merge-base", "--is-ancestor", full_hash, "HEAD"], cwd=ws)
        if on_branch.returncode != 0:
            raise ValueError(f"Commit '{target}' is not an ancestor of active branch HEAD.")

        reset = run_cmd(["git", "reset", "--hard", full_hash], cwd=ws)
        if reset.returncode != 0:
            raise RuntimeError(f"git reset --hard failed: {reset.stderr.strip()}")

        short_hash = self._git_head_short(ws)
        # Recompute best_val_bpb from kept commits still present in git log
        log_hashes_res = run_cmd(["git", "log", "--format=%h"], cwd=ws)
        ancestor_shorts = set(log_hashes_res.stdout.splitlines()) if log_hashes_res.returncode == 0 else set()

        rows = self._read_results_rows(ws)
        kept_ancestors = [
            r
            for r in rows
            if r["status"] == "keep"
            and r["val_bpb"] > 0
            and any(a.startswith(r["commit"]) or r["commit"].startswith(a) for a in ancestor_shorts)
        ]

        with self.lock:
            self.last_kept_commit = short_hash
            if kept_ancestors:
                self.baseline_val_bpb = kept_ancestors[0]["val_bpb"]
                self.best_val_bpb = min(r["val_bpb"] for r in kept_ancestors)
            else:
                self.baseline_val_bpb = None
                self.best_val_bpb = None
            self._save_state()

        summary = self.get_workspace_summary()
        self.sse.publish("git_rollback", summary)
        return summary

    # ---- Autonomous Proposer (Ollama / ModelFusion) ----

    def _extract_prepare_api_summary(self, prepare_text: str) -> str:
        """Extract exported constants, classes, and function signatures from prepare.py."""
        lines: list[str] = []
        try:
            tree = ast.parse(prepare_text, filename="prepare.py")
            for node in tree.body:
                if isinstance(node, ast.Assign):
                    for target in node.targets:
                        if isinstance(target, ast.Name) and target.id.isupper():
                            seg = ast.get_source_segment(prepare_text, node)
                            if seg:
                                lines.append(seg)
                elif isinstance(node, ast.ClassDef):
                    methods = [
                        f"  def {m.name}({', '.join(a.arg for a in m.args.args)})"
                        for m in node.body
                        if isinstance(m, ast.FunctionDef) and not m.name.startswith("_")
                    ]
                    lines.append(f"class {node.name}:\n" + ("\n".join(methods) if methods else "  pass"))
                elif isinstance(node, ast.FunctionDef) and not node.name.startswith("_"):
                    args = [a.arg for a in node.args.args]
                    lines.append(f"def {node.name}({', '.join(args)})")
        except Exception:
            return prepare_text[:3000]
        return "\n".join(lines)

    def _allowed_packages(self, ws: Path, current_train_py: str) -> set[str]:
        """Compute permitted top-level import names from stdlib + pyproject.toml + existing train.py."""
        allowed: set[str] = set(getattr(sys, "stdlib_module_names", set()))
        allowed.update({"prepare", "train", "triton", "torch", "numpy", "pandas", "requests", "tiktoken", "pyarrow", "matplotlib"})

        # Local .py modules in workspace
        for p in ws.glob("*.py"):
            allowed.add(p.stem)

        # Parse pyproject.toml dependencies + optional-dependencies
        pp = ws / "pyproject.toml"
        if pp.is_file():
            raw = pp.read_text(encoding="utf-8", errors="replace")
            dep_strings: list[str] = []
            if tomllib is not None:
                try:
                    data = tomllib.loads(raw)
                    proj = data.get("project", {})
                    dep_strings.extend(proj.get("dependencies", []))
                    for opt_list in proj.get("optional-dependencies", {}).values():
                        dep_strings.extend(opt_list)
                except Exception:
                    pass
            else:
                dep_strings = re.findall(r'"([a-zA-Z0-9_.-]+)[><=!~]', raw)
            for dep in dep_strings:
                pkg = re.split(r"[><=!~\[\]\s]", dep.strip())[0].lower().replace("-", "_")
                if pkg:
                    allowed.add(pkg)

        # Preserve any existing top-level modules already present in baseline train.py
        try:
            tree = ast.parse(current_train_py)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        allowed.add(alias.name.split(".")[0])
                elif isinstance(node, ast.ImportFrom) and node.module:
                    allowed.add(node.module.split(".")[0])
        except Exception:
            pass
        return allowed

    def _validate_candidate_train_py(
        self,
        ws: Path,
        current_train_py: str,
        candidate_train_py: str,
    ) -> None:
        if candidate_train_py.strip() == current_train_py.strip():
            raise ValueError("Proposed train.py is identical to current train.py.")
        tree = ast.parse(candidate_train_py, filename="train.py")
        allowed = self._allowed_packages(ws, current_train_py)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    top = alias.name.split(".")[0]
                    if top not in allowed:
                        raise ValueError(
                            f"Forbidden external import '{top}' (not in pyproject.toml / stdlib)."
                        )
            elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
                top = node.module.split(".")[0]
                if top not in allowed:
                    raise ValueError(
                        f"Forbidden external import '{top}' (not in pyproject.toml / stdlib)."
                    )

    @staticmethod
    def _unload_ollama_model(model: str) -> None:
        """Explicitly instruct Ollama to release GPU VRAM before training starts."""
        body = json.dumps({"model": model, "keep_alive": 0}).encode("utf-8")
        conn = http.client.HTTPConnection("127.0.0.1", 11434, timeout=2.0)
        try:
            conn.request(
                "POST",
                "/api/generate",
                body=body,
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            resp.read()
        except Exception:
            pass
        finally:
            conn.close()

    @staticmethod
    def _parse_proposer_response(raw_text: str, current_train_py: str) -> tuple[str, str]:
        """Parse DESCRIPTION + search/replace patch blocks or full python code block."""
        desc = "autonomous architecture/hyperparameter mutation"
        m_desc = re.search(r"^\s*DESCRIPTION:\s*(.+)$", raw_text, re.MULTILINE | re.IGNORECASE)
        if m_desc:
            desc = sanitize_tsv_text(m_desc.group(1), max_len=120)

        # 1. Try <<<SEARCH ... === ... >>>REPLACE blocks
        patch_pattern = re.compile(
            r"<<<SEARCH\r?\n(.*?)\r?\n===\r?\n(.*?)\r?\n>>>REPLACE",
            re.DOTALL,
        )
        patches = patch_pattern.findall(raw_text)
        if patches:
            updated = current_train_py
            applied = 0
            for search_block, replace_block in patches:
                if search_block in updated:
                    updated = updated.replace(search_block, replace_block, 1)
                    applied += 1
                else:
                    # Try whitespace-normalized line matching fallback
                    s_norm = search_block.replace("\r\n", "\n")
                    u_norm = updated.replace("\r\n", "\n")
                    if s_norm in u_norm:
                        updated = u_norm.replace(s_norm, replace_block.replace("\r\n", "\n"), 1)
                        applied += 1
            if applied == len(patches) and applied > 0:
                return desc, updated

        # 2. Try fenced ```python ... ``` full-file replacement
        code_blocks = re.findall(r"```(?:python|py)?\r?\n(.*?)```", raw_text, re.DOTALL | re.IGNORECASE)
        if code_blocks:
            # Prefer the largest python block containing main / model training logic
            best_block = max(code_blocks, key=len).strip() + "\n"
            if len(best_block.splitlines()) >= 20 and "def " in best_block:
                return desc, best_block

        raise ValueError(
            "Proposer response did not contain valid <<<SEARCH/===/>>>REPLACE patches or a complete Python train.py block."
        )

    def propose_train_py_mutation(self, model: str | None = None) -> tuple[str, str]:
        """Use local Ollama model to propose a single concrete train.py mutation, then free VRAM."""
        ws = self._require_workspace()
        hw = self.get_hardware()
        ollama = hw["ollama"]
        if not ollama.get("online"):
            raise RuntimeError(
                f"Ollama is offline at {OLLAMA_BASE_URL} ({ollama.get('error')}). Start Ollama to run autonomous mutations."
            )
        chosen_model = (model or ollama.get("selected_proposer_model") or "qwen2.5:7b").strip()

        program_md = (ws / "program.md").read_text(encoding="utf-8", errors="replace")
        prepare_text = (ws / "prepare.py").read_text(encoding="utf-8", errors="replace")
        prepare_api = self._extract_prepare_api_summary(prepare_text)
        current_train = (ws / "train.py").read_text(encoding="utf-8", errors="replace")

        rows = self._read_results_rows(ws)
        recent_rows = rows[-25:]
        history_lines = [RESULTS_HEADER.strip()] + [
            f"{r['commit']}\t{r['val_bpb']:.6f}\t{r['memory_gb']:.1f}\t{r['status']}\t{r['description']}"
            for r in recent_rows
        ]
        history_text = "\n".join(history_lines)

        crash_section = ""
        if self.last_crash_tail:
            crash_section = f"\n## Last Crash Traceback (tail -n 50 run.log)\n```\n{self.last_crash_tail}\n```\n"

        system_prompt = (
            "You are an autonomous ML researcher executing Karpathy's AutoResearch loop. "
            "Your ONLY goal is to lower `val_bpb` within the fixed TIME_BUDGET by proposing ONE "
            "focused, valid Python edit to `train.py`. Do NOT add new external packages outside pyproject.toml. "
            "Prefer surgical <<<SEARCH / === / >>>REPLACE blocks over rewriting the entire file.\n"
            "Output format MUST be:\n"
            "DESCRIPTION: <short 5-12 word description of the single hypothesis>\n"
            "<<<SEARCH\n"
            "<exact existing lines from train.py>\n"
            "===\n"
            "<exact replacement lines>\n"
            ">>>REPLACE\n"
        )
        user_prompt = (
            f"## program.md\n{program_md}\n\n"
            f"## prepare.py Exported Constants & API (Read-Only)\n```python\n{prepare_api}\n```\n\n"
            f"## Experiment History (results.tsv)\n```tsv\n{history_text}\n```\n"
            f"{crash_section}\n"
            f"## Current Best val_bpb: {self.best_val_bpb}\n"
            f"## Current train.py\n```python\n{current_train}\n```\n\n"
            "Propose ONE concrete, high-conviction improvement to `train.py` that has not just been discarded."
        )

        self.sse.publish(
            "proposer_started",
            {"model": chosen_model, "best_val_bpb": self.best_val_bpb},
        )

        payload = {
            "model": chosen_model,
            "messages": [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            "stream": True,
            "keep_alive": 0,
            "options": {
                "temperature": 0.4,
            },
        }
        conn = http.client.HTTPConnection("127.0.0.1", 11434, timeout=OLLAMA_GENERATE_TIMEOUT_SEC)
        chunks: list[str] = []
        try:
            conn.request(
                "POST",
                "/api/chat",
                body=json.dumps(payload).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            resp = conn.getresponse()
            if resp.status != 200:
                err_body = resp.read().decode("utf-8", errors="replace")
                raise RuntimeError(f"Ollama /api/chat returned HTTP {resp.status}: {err_body[:300]}")
            for _ in range(1_000_000):
                if self.stop_requested:
                    raise InterruptedError("Stop requested during Ollama proposal.")
                raw_line = resp.readline()
                if not raw_line:
                    break
                text_line = raw_line.decode("utf-8", errors="replace").strip()
                if not text_line:
                    continue
                try:
                    obj = json.loads(text_line)
                except Exception:
                    continue
                delta = (obj.get("message") or {}).get("content") or ""
                if delta:
                    chunks.append(delta)
                    self.sse.publish("proposer_chunk", {"chunk": delta})
                if obj.get("done"):
                    break
        finally:
            conn.close()
            # Guarantee GPU VRAM is freed before train.py starts!
            self._unload_ollama_model(chosen_model)

        full_response = "".join(chunks)
        desc, candidate_code = self._parse_proposer_response(full_response, current_train)
        self._validate_candidate_train_py(ws, current_train, candidate_code)
        self.sse.publish(
            "proposer_completed",
            {"model": chosen_model, "description": desc},
        )
        return desc, candidate_code

    # ---- Trial Execution & Git Ratchet ----

    def _resolve_train_python(self, requested: str | None = None) -> str:
        if requested:
            p = Path(requested)
            if p.is_file():
                return str(p.resolve())
        hw = self.get_hardware()
        return str(hw["python"]["recommended_train_python"] or sys.executable)

    def _build_child_env(
        self,
        time_budget_sec: int | None = None,
        profile_override: str | None = None,
    ) -> dict[str, str]:
        env = os.environ.copy()
        eff_profile = (profile_override or self.profile or "auto").strip().lower()
        env["AUTORESEARCH_PROFILE"] = eff_profile
        if time_budget_sec is not None and int(time_budget_sec) > 0:
            env["AUTORESEARCH_TIME_BUDGET"] = str(int(time_budget_sec))
        if self.cache_dir:
            env["AUTORESEARCH_CACHE_DIR"] = self.cache_dir
        env["PYTHONUNBUFFERED"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        return env

    @staticmethod
    def parse_karpathy_metrics(log_text: str) -> dict[str, Any]:
        metrics: dict[str, Any] = {k: None for k in KARPATHY_METRIC_KEYS}
        for raw_line in log_text.splitlines():
            m = METRIC_LINE_RE.match(raw_line.strip())
            if not m:
                continue
            key, val_str = m.group(1), m.group(2)
            try:
                num = float(val_str)
            except ValueError:
                continue
            if key in ("num_steps", "depth"):
                if math.isfinite(num):
                    metrics[key] = int(num)
            else:
                metrics[key] = num
        return metrics

    def _count_train_lines_at(self, ws: Path, ref: str) -> int | None:
        res = run_cmd(["git", "show", f"{ref}:train.py"], cwd=ws)
        if res.returncode != 0:
            return None
        return len(res.stdout.splitlines())

    def _append_metrics_jsonl(self, ws: Path, record: dict[str, Any]) -> None:
        with safe_resolve_inside(ws, METRICS_FILENAME).open("a", encoding="utf-8") as f:
            f.write(json.dumps(record, ensure_ascii=False) + "\n")

    def run_single_trial(
        self,
        description: str,
        is_baseline: bool = False,
        time_budget_sec: int | None = None,
        hard_timeout_sec: int | None = None,
        profile_override: str | None = None,
        use_uv: bool = False,
        python_exe: str | None = None,
    ) -> dict[str, Any]:
        """Execute one complete Karpathy AutoResearch trial with Win32 Job confinement & git ratchet."""
        ws = self._require_workspace()
        self.verify_immutable_oracle()
        self._ensure_results_header(ws, reset=False)

        clean_desc = sanitize_tsv_text(description or ("baseline" if is_baseline else "experiment"))
        pre_trial_head = self._git_head_short(ws)
        prev_kept = self.last_kept_commit or pre_trial_head

        # Validate syntax before committing
        train_text = (ws / "train.py").read_text(encoding="utf-8", errors="replace")
        ast.parse(train_text, filename="train.py")

        # Git commit train.py if modified
        st = run_cmd(["git", "status", "--porcelain", "--", "train.py"], cwd=ws)
        created_commit = False
        if st.returncode == 0 and st.stdout.strip():
            add_res = run_cmd(["git", "add", "train.py"], cwd=ws)
            if add_res.returncode != 0:
                raise RuntimeError(f"git add train.py failed: {add_res.stderr.strip()}")
            cm_res = run_cmd(
                ["git", "commit", "--only", "train.py", "-m", f"autoresearch: {clean_desc}"],
                cwd=ws,
            )
            if cm_res.returncode != 0:
                raise RuntimeError(f"git commit failed: {cm_res.stderr.strip()}")
            created_commit = True
        commit_short = self._git_head_short(ws)

        # Select runtime command
        uv_exe = shutil.which("uv")
        if use_uv and uv_exe and (ws / ".venv").is_dir():
            cmd = [uv_exe, "run", "train.py"]
            runner_label = f"{uv_exe} run train.py"
        else:
            sel_py = self._resolve_train_python(python_exe)
            cmd = [sel_py, "-u", "train.py"]
            runner_label = sel_py

        eff_budget = int(time_budget_sec) if (time_budget_sec and int(time_budget_sec) > 0) else (
            120 if (profile_override or self.profile) == "cpu" else 300
        )
        eff_hard_timeout = (
            int(hard_timeout_sec)
            if (hard_timeout_sec and int(hard_timeout_sec) > 0)
            else max(eff_budget * 2, eff_budget + 300)
        )

        env = self._build_child_env(
            time_budget_sec=time_budget_sec,
            profile_override=profile_override,
        )

        with self.lock:
            self.active_trial = {
                "commit": commit_short,
                "description": clean_desc,
                "started_at": datetime.now(timezone.utc).isoformat(),
                "runner": runner_label,
                "step": 0,
                "loss": None,
                "tok_per_sec": None,
                "remaining_s": eff_budget,
            }

        self.sse.publish(
            "trial_started",
            {
                "commit": commit_short,
                "description": clean_desc,
                "is_baseline": is_baseline,
                "runner": runner_label,
                "hard_timeout_sec": eff_hard_timeout,
            },
        )

        run_log_path = ws / "run.log"
        log_lines: list[str] = []
        timed_out = False
        aborted = False
        exit_code = -1

        job = JobControlledProcess(cmd, cwd=ws, env=env)
        with self.lock:
            self._active_job = job

        start_mono = time.monotonic()
        watchdog_stop = threading.Event()

        def watchdog() -> None:
            nonlocal timed_out, aborted
            while not watchdog_stop.wait(0.25):
                if self.stop_requested:
                    aborted = True
                    job.terminate()
                    return
                if (time.monotonic() - start_mono) >= eff_hard_timeout:
                    timed_out = True
                    job.terminate()
                    return

        wd_thread = threading.Thread(target=watchdog, daemon=True)
        wd_thread.start()

        try:
            assert job.stdout_stream is not None
            with open(run_log_path, "w", encoding="utf-8") as log_f:
                for line in iter(job.stdout_stream.readline, ""):
                    log_f.write(line)
                    log_f.flush()
                    clean = line.rstrip("\r\n")
                    if clean:
                        log_lines.append(clean)
                        self.sse.publish("trial_log", {"commit": commit_short, "line": clean})
                        m_step = STEP_LINE_RE.match(clean)
                        if m_step:
                            step_num = int(m_step.group(1))
                            loss_val = float(m_step.group(2))
                            tok_s = float(m_step.group(5))
                            rem_s = float(m_step.group(6))
                            with self.lock:
                                if self.active_trial:
                                    self.active_trial.update(
                                        {
                                            "step": step_num,
                                            "loss": loss_val,
                                            "tok_per_sec": tok_s,
                                            "remaining_s": rem_s,
                                        }
                                    )
                            self.sse.publish(
                                "trial_progress",
                                {
                                    "commit": commit_short,
                                    "step": step_num,
                                    "loss": loss_val,
                                    "tok_per_sec": tok_s,
                                    "remaining_s": rem_s,
                                },
                            )
            exit_code = job.wait(timeout_sec=5.0)
        finally:
            watchdog_stop.set()
            wd_thread.join(timeout=1.0)
            job.close()
            with self.lock:
                self._active_job = None

        full_log = "\n".join(log_lines)
        metrics = self.parse_karpathy_metrics(full_log)
        raw_val_bpb = metrics.get("val_bpb")
        raw_peak_vram = metrics.get("peak_vram_mb")

        crashed = (
            aborted
            or timed_out
            or exit_code != 0
            or raw_val_bpb is None
            or not math.isfinite(float(raw_val_bpb))
            or float(raw_val_bpb) <= 0.0
        )

        rollback_target = pre_trial_head if is_baseline else prev_kept
        net_line_delta = 0
        if not is_baseline and prev_kept:
            prev_lines = self._count_train_lines_at(ws, prev_kept)
            cur_lines = len(train_text.splitlines())
            if prev_lines is not None:
                net_line_delta = cur_lines - prev_lines

        if crashed:
            status = "crash"
            val_bpb = 0.0
            memory_gb = 0.0
            if aborted:
                clean_desc = sanitize_tsv_text(f"{clean_desc} (aborted)")
            elif timed_out:
                clean_desc = sanitize_tsv_text(f"{clean_desc} (timeout)")
            crash_tail = "\n".join(log_lines[-50:])
            with self.lock:
                self.last_crash_tail = crash_tail
            if (not is_baseline or created_commit) and rollback_target:
                run_cmd(["git", "reset", "--hard", rollback_target], cwd=ws)
        else:
            val_bpb = float(raw_val_bpb)
            memory_gb = (
                round(float(raw_peak_vram) / 1024.0, 1)
                if raw_peak_vram is not None and math.isfinite(float(raw_peak_vram))
                else 0.0
            )
            with self.lock:
                self.last_crash_tail = None
                if self.best_val_bpb is None:
                    status = "keep"
                    self.best_val_bpb = val_bpb
                    self.baseline_val_bpb = val_bpb
                    self.last_kept_commit = commit_short
                else:
                    improved = val_bpb < self.best_val_bpb
                    simplicity_win = (val_bpb <= self.best_val_bpb + 1e-4) and (net_line_delta <= -10)
                    if improved or simplicity_win:
                        status = "keep"
                        self.best_val_bpb = min(self.best_val_bpb, val_bpb)
                        self.last_kept_commit = commit_short
                    else:
                        status = "discard"
                        if rollback_target:
                            run_cmd(["git", "reset", "--hard", rollback_target], cwd=ws)

        # Append exact 5-column Karpathy TSV row
        tsv_line = f"{commit_short}\t{val_bpb:.6f}\t{memory_gb:.1f}\t{status}\t{clean_desc}\n"
        with open(ws / "results.tsv", "a", encoding="utf-8") as f:
            f.write(tsv_line)

        extended_record = {
            "commit": commit_short,
            "status": status,
            "description": clean_desc,
            "val_bpb": val_bpb,
            "memory_gb": memory_gb,
            "net_line_delta": net_line_delta,
            "exit_code": exit_code,
            "timed_out": timed_out,
            "aborted": aborted,
            "timestamp": datetime.now(timezone.utc).isoformat(),
            "metrics": metrics,
        }
        self._append_metrics_jsonl(ws, extended_record)

        with self.lock:
            self.active_trial = None
            self._save_state()

        if status == "keep":
            threading.Thread(target=self._safe_bg_render_png, daemon=True).start()

        self.sse.publish("trial_completed", extended_record)
        return extended_record

    def _safe_bg_render_png(self) -> None:
        try:
            self.render_progress_png()
        except Exception as exc:
            self.sse.publish("analysis_error", {"error": f"Auto-render progress.png failed: {exc}"})

    # ---- Loop Endpoints ----

    def _assert_idle(self) -> None:
        with self.lock:
            if self._is_worker_busy_locked():
                raise RuntimeError("BUSY: Another AutoResearch task is currently running.")

    def _is_worker_busy_locked(self) -> bool:
        return self._worker_thread is not None and self._worker_thread.is_alive()

    def start_baseline(
        self,
        time_budget_sec: int | None = None,
        profile: str | None = None,
        python_exe: str | None = None,
    ) -> dict[str, Any]:
        self._require_workspace()
        self.verify_immutable_oracle()
        with self.lock:
            if self._is_worker_busy_locked():
                raise RuntimeError("BUSY: Loop is already active.")
            self.stop_requested = False
            self.pause_requested = False
            self.loop_state = "running_baseline"

        def worker() -> None:
            try:
                self.run_single_trial(
                    description="baseline",
                    is_baseline=True,
                    time_budget_sec=time_budget_sec,
                    profile_override=profile,
                    python_exe=python_exe,
                )
            except Exception as exc:
                self.sse.publish("loop_error", {"error": str(exc)})
                with self.lock:
                    self.loop_state = "error"
            finally:
                with self.lock:
                    if self.loop_state == "running_baseline":
                        self.loop_state = "stopped" if self.stop_requested else "idle"
                self.sse.publish("state_changed", {"loop_state": self.loop_state})

        t = threading.Thread(target=worker, daemon=True)
        with self.lock:
            self._worker_thread = t
        t.start()
        return {"status": "started", "loop_state": "running_baseline"}

    def start_single_step(
        self,
        model: str | None = None,
        time_budget_sec: int | None = None,
        profile: str | None = None,
        python_exe: str | None = None,
    ) -> dict[str, Any]:
        ws = self._require_workspace()
        self.verify_immutable_oracle()
        with self.lock:
            if self._is_worker_busy_locked():
                raise RuntimeError("BUSY: Loop is already active.")
            self.stop_requested = False
            self.pause_requested = False
            self.loop_state = "running_step"

        def worker() -> None:
            try:
                if self.best_val_bpb is None:
                    self.run_single_trial(
                        description="baseline",
                        is_baseline=True,
                        time_budget_sec=time_budget_sec,
                        profile_override=profile,
                        python_exe=python_exe,
                    )
                else:
                    desc, candidate_code = self.propose_train_py_mutation(model=model)
                    if not self.stop_requested:
                        (ws / "train.py").write_text(candidate_code, encoding="utf-8")
                        self.run_single_trial(
                            description=desc,
                            is_baseline=False,
                            time_budget_sec=time_budget_sec,
                            profile_override=profile,
                            python_exe=python_exe,
                        )
            except Exception as exc:
                self.sse.publish("loop_error", {"error": str(exc)})
                with self.lock:
                    self.loop_state = "error"
            finally:
                with self.lock:
                    if self.loop_state in ("running_step", "pausing"):
                        self.loop_state = (
                            "stopped"
                            if self.stop_requested
                            else ("paused" if self.pause_requested else "idle")
                        )
                self.sse.publish("state_changed", {"loop_state": self.loop_state})

        t = threading.Thread(target=worker, daemon=True)
        with self.lock:
            self._worker_thread = t
        t.start()
        return {"status": "started", "loop_state": "running_step"}

    def start_loop(
        self,
        max_experiments: int = 0,
        time_budget_sec: int | None = None,
        model: str | None = None,
        profile: str | None = None,
        python_exe: str | None = None,
    ) -> dict[str, Any]:
        ws = self._require_workspace()
        self.verify_immutable_oracle()
        max_exp = int(max_experiments)
        if max_exp < 0:
            raise ValueError("max_experiments must be >= 0 (0 means LOOP FOREVER).")

        with self.lock:
            if self._is_worker_busy_locked():
                raise RuntimeError("BUSY: Loop is already active.")
            self.stop_requested = False
            self.pause_requested = False
            self.loop_state = "running_loop"

        self.sse.publish(
            "loop_started",
            {
                "max_experiments": max_exp,
                "mode": "LOOP_FOREVER" if max_exp == 0 else f"BOUNDED_{max_exp}",
                "model": model,
                "profile": profile or self.profile,
            },
        )

        def worker() -> None:
            completed = 0
            consecutive_proposer_failures = 0
            try:
                while not self.stop_requested and not self.pause_requested:
                    if max_exp > 0 and completed >= max_exp:
                        break
                    self.verify_immutable_oracle()
                    if self.best_val_bpb is None:
                        self.run_single_trial(
                            description="baseline",
                            is_baseline=True,
                            time_budget_sec=time_budget_sec,
                            profile_override=profile,
                            python_exe=python_exe,
                        )
                        completed += 1
                        continue

                    try:
                        desc, candidate_code = self.propose_train_py_mutation(model=model)
                        consecutive_proposer_failures = 0
                    except InterruptedError:
                        break
                    except Exception as prop_exc:
                        consecutive_proposer_failures += 1
                        self.sse.publish(
                            "proposer_error",
                            {
                                "attempt": consecutive_proposer_failures,
                                "error": str(prop_exc),
                            },
                        )
                        if consecutive_proposer_failures >= 5 or self.stop_requested or self.pause_requested:
                            raise
                        time.sleep(1.5)
                        continue

                    if self.stop_requested:
                        break
                    (ws / "train.py").write_text(candidate_code, encoding="utf-8")
                    self.run_single_trial(
                        description=desc,
                        is_baseline=False,
                        time_budget_sec=time_budget_sec,
                        profile_override=profile,
                        python_exe=python_exe,
                    )
                    completed += 1
            except Exception as exc:
                self.sse.publish("loop_error", {"error": str(exc)})
                with self.lock:
                    self.loop_state = "error"
            finally:
                with self.lock:
                    if self.stop_requested:
                        self.loop_state = "stopped"
                    elif self.pause_requested:
                        self.loop_state = "paused"
                    elif self.loop_state != "error":
                        self.loop_state = "idle"
                self.sse.publish(
                    "loop_finished",
                    {"completed": completed, "loop_state": self.loop_state},
                )

        t = threading.Thread(target=worker, daemon=True)
        with self.lock:
            self._worker_thread = t
        t.start()
        return {
            "status": "started",
            "loop_state": "running_loop",
            "max_experiments": max_exp,
        }

    def start_manual_trial(
        self,
        description: str = "manual edit",
        time_budget_sec: int | None = None,
        profile: str | None = None,
        python_exe: str | None = None,
    ) -> dict[str, Any]:
        self._require_workspace()
        self.verify_immutable_oracle()
        with self.lock:
            if self._is_worker_busy_locked():
                raise RuntimeError("BUSY: Loop is already active.")
            self.stop_requested = False
            self.pause_requested = False
            self.loop_state = "running_manual"

        def worker() -> None:
            try:
                self.run_single_trial(
                    description=description,
                    is_baseline=(self.best_val_bpb is None),
                    time_budget_sec=time_budget_sec,
                    profile_override=profile,
                    python_exe=python_exe,
                )
            except Exception as exc:
                self.sse.publish("loop_error", {"error": str(exc)})
                with self.lock:
                    self.loop_state = "error"
            finally:
                with self.lock:
                    if self.loop_state == "running_manual":
                        self.loop_state = "stopped" if self.stop_requested else "idle"
                self.sse.publish("state_changed", {"loop_state": self.loop_state})

        t = threading.Thread(target=worker, daemon=True)
        with self.lock:
            self._worker_thread = t
        t.start()
        return {"status": "started", "loop_state": "running_manual"}

    def pause_loop(self) -> dict[str, Any]:
        with self.lock:
            self.pause_requested = True
            if self._is_worker_busy_locked():
                self.loop_state = "pausing"
            else:
                self.loop_state = "paused"
            state = self.loop_state
        self.sse.publish("state_changed", {"loop_state": state})
        return {"ok": True, "loop_state": state}

    def stop_loop(self) -> dict[str, Any]:
        """Immediately kill active Job Object (<8ms), wait for cleanup, and roll back cleanly."""
        termination_ms = 0.0
        with self.lock:
            self.stop_requested = True
            self.pause_requested = False
            job = self._active_job
            worker = self._worker_thread
        if job is not None:
            termination_ms = job.terminate()
        if worker is not None and worker.is_alive():
            worker.join(timeout=3.0)

        # Ensure working tree has no uncommitted/failed trial state left behind
        if self.workspace_dir:
            target_commit = self.last_kept_commit
            if target_commit:
                run_cmd(["git", "reset", "--hard", target_commit], cwd=self.workspace_dir)
            else:
                run_cmd(["git", "checkout", "--", "train.py"], cwd=self.workspace_dir)

        with self.lock:
            self.active_trial = None
            self.loop_state = "stopped"
        self.sse.publish(
            "loop_stopped",
            {"loop_state": "stopped", "termination_ms": round(termination_ms, 3)},
        )
        return {
            "ok": True,
            "loop_state": "stopped",
            "termination_ms": round(termination_ms, 3),
        }

    # ---- Results & Full `analysis.ipynb` Analytics ----

    def get_results_payload(self) -> dict[str, Any]:
        ws = self._require_workspace()
        rows = self._read_results_rows(ws)
        ext = self._read_metrics_jsonl(ws)
        joined: list[dict[str, Any]] = []
        for i, row in enumerate(rows):
            item = dict(row)
            if i < len(ext) and ext[i].get("commit") == row["commit"]:
                item["metrics"] = ext[i].get("metrics", {})
                item["timestamp"] = ext[i].get("timestamp")
                item["net_line_delta"] = ext[i].get("net_line_delta")
            else:
                # Fallback match by commit
                matched = next((e for e in ext if e.get("commit") == row["commit"]), None)
                item["metrics"] = matched.get("metrics", {}) if matched else {}
                item["timestamp"] = matched.get("timestamp") if matched else None
            joined.append(item)

        return {
            "rows": joined,
            "loop_state": self.loop_state,
            "best_val_bpb": self.best_val_bpb,
            "baseline_val_bpb": self.baseline_val_bpb,
            "last_kept_commit": self.last_kept_commit,
            "active_trial": self.active_trial,
        }

    def get_analysis_payload(self) -> dict[str, Any]:
        """Exact server-side mirror of all `analysis.ipynb` cells."""
        ws = self._require_workspace()
        rows = self._read_results_rows(ws)

        total = len(rows)
        keep_count = sum(1 for r in rows if r["status"] == "keep")
        discard_count = sum(1 for r in rows if r["status"] == "discard")
        crash_count = sum(1 for r in rows if r["status"] == "crash")
        denom = keep_count + discard_count
        keep_rate_pct = round((100.0 * keep_count / denom), 2) if denom > 0 else 0.0

        valid_rows = [r for r in rows if r["status"] != "crash" and r["val_bpb"] > 0]
        kept_valid = [r for r in valid_rows if r["status"] == "keep"]

        baseline_bpb = None
        best_bpb = None
        improvement_bpb = None
        improvement_pct = None
        best_description = None
        best_commit = None
        best_memory_gb = None

        if valid_rows:
            baseline_bpb = valid_rows[0]["val_bpb"]
            best_row = min(valid_rows, key=lambda r: r["val_bpb"])
            best_bpb = best_row["val_bpb"]
            improvement_bpb = round(baseline_bpb - best_bpb, 6)
            improvement_pct = (
                round(100.0 * improvement_bpb / baseline_bpb, 4) if baseline_bpb > 0 else 0.0
            )
            best_description = best_row["description"]
            best_commit = best_row["commit"]
            best_memory_gb = best_row["memory_gb"]

        frontier: list[dict[str, Any]] = []
        running_min: float | None = None
        for r in valid_rows:
            if r["status"] == "keep":
                running_min = r["val_bpb"] if running_min is None else min(running_min, r["val_bpb"])
            frontier.append(
                {
                    "index": r["index"],
                    "commit": r["commit"],
                    "val_bpb": r["val_bpb"],
                    "cummin_bpb": running_min,
                    "memory_gb": r["memory_gb"],
                    "status": r["status"],
                    "description": r["description"],
                }
            )

        top_hits_raw: list[dict[str, Any]] = []
        for idx in range(1, len(kept_valid)):
            prev_row = kept_valid[idx - 1]
            cur_row = kept_valid[idx]
            delta = round(prev_row["val_bpb"] - cur_row["val_bpb"], 6)
            top_hits_raw.append(
                {
                    "commit": cur_row["commit"],
                    "prev_bpb": prev_row["val_bpb"],
                    "val_bpb": cur_row["val_bpb"],
                    "delta": delta,
                    "description": cur_row["description"],
                }
            )
        top_hits_raw.sort(key=lambda h: h["delta"], reverse=True)
        top_hits = [
            {"rank": i + 1, **item} for i, item in enumerate(top_hits_raw[:15])
        ]

        png_path = ws / "progress.png"
        png_exists = png_path.is_file()
        png_url = (
            f"/api/autoresearch/progress.png?t={int(png_path.stat().st_mtime * 1000)}"
            if png_exists
            else None
        )

        return {
            "counts": {
                "total": total,
                "keep": keep_count,
                "discard": discard_count,
                "crash": crash_count,
            },
            "keep_rate_pct": keep_rate_pct,
            "baseline_bpb": baseline_bpb,
            "best_bpb": best_bpb,
            "improvement_bpb": improvement_bpb,
            "improvement_pct": improvement_pct,
            "best_description": best_description,
            "best_commit": best_commit,
            "best_memory_gb": best_memory_gb,
            "frontier": frontier,
            "top_hits": top_hits,
            "progress_png_exists": png_exists,
            "progress_png_url": png_url,
        }

    def render_progress_png(self) -> dict[str, Any]:
        """Render exact analysis.ipynb Cell 5 16x8 150 DPI progress.png using a local Matplotlib Python."""
        ws = self._require_workspace()
        hw = self.get_hardware()
        plot_py = hw["python"].get("recommended_plot_python")
        if not plot_py:
            raise RuntimeError("No local Python interpreter with matplotlib installed was found.")

        res_path = ws / "results.tsv"
        if not res_path.is_file():
            raise FileNotFoundError("results.tsv not found in workspace.")

        render_script = """
import csv, sys
from pathlib import Path
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

results_path = Path("results.tsv")
rows = []
with open(results_path, "r", encoding="utf-8", errors="replace", newline="") as f:
    reader = csv.DictReader(f, delimiter="\\t")
    for idx, r in enumerate(reader):
        try:
            bpb = float(r.get("val_bpb") or 0.0)
        except ValueError:
            bpb = 0.0
        status = (r.get("status") or "").strip().lower()
        if status != "crash" and bpb > 0:
            rows.append((idx, bpb, status, (r.get("description") or "").strip()))

kept = [r for r in rows if r[2] == "keep"]
discards = [r for r in rows if r[2] == "discard"]

fig, ax = plt.subplots(figsize=(16, 8), dpi=150)

if discards:
    ax.scatter(
        [r[0] for r in discards],
        [r[1] for r in discards],
        color="#9aa0a6",
        alpha=0.55,
        s=42,
        label="discard",
        zorder=2,
    )

if kept:
    frontier_y = []
    cur_min = None
    for r in kept:
        cur_min = r[1] if cur_min is None else min(cur_min, r[1])
        frontier_y.append(cur_min)
    ax.step(
        [r[0] for r in kept],
        frontier_y,
        where="post",
        color="#1a73e8",
        linewidth=2.4,
        label="best frontier (cummin)",
        zorder=3,
    )
    ax.scatter(
        [r[0] for r in kept],
        [r[1] for r in kept],
        color="#188038",
        s=72,
        edgecolor="white",
        linewidth=1.0,
        label="keep",
        zorder=4,
    )
    all_bpbs = [r[1] for r in rows]
    y_span = max(max(all_bpbs) - min(all_bpbs), 1e-3)
    for i, r in enumerate(kept):
        desc = r[3][:38]
        y_off = 0.015 * y_span if i % 2 == 0 else -0.025 * y_span
        ax.annotate(
            desc,
            xy=(r[0], r[1]),
            xytext=(r[0], r[1] + y_off),
            rotation=35,
            fontsize=8,
            ha="left",
            va="bottom" if y_off > 0 else "top",
            color="#202124",
            arrowprops=dict(arrowstyle="-", color="#5f6368", lw=0.6, alpha=0.6),
        )

if rows:
    vals = sorted(r[1] for r in rows)
    q_idx = min(len(vals) - 1, max(0, int(0.98 * (len(vals) - 1))))
    q98 = vals[q_idx]
    y_min = vals[0]
    pad = max((q98 - y_min) * 0.15, 0.005)
    ax.set_ylim(y_min - pad, q98 + pad)

ax.set_title("AutoResearch Progress: Validation Bits-Per-Byte (val_bpb)", fontsize=14, fontweight="bold")
ax.set_xlabel("Experiment #", fontsize=12)
ax.set_ylabel("val_bpb (lower is better)", fontsize=12)
ax.grid(True, linestyle="--", alpha=0.35)
ax.legend(loc="upper right")
plt.tight_layout()
plt.savefig("progress.png", dpi=150)
plt.close(fig)
""".strip()

        res = run_cmd([plot_py, "-c", render_script], cwd=ws, timeout=30.0)
        if res.returncode != 0:
            raise RuntimeError(f"Matplotlib render failed: {res.stderr.strip()}")

        png_path = ws / "progress.png"
        url = f"/api/autoresearch/progress.png?t={int(png_path.stat().st_mtime * 1000)}"
        self.sse.publish("progress_png_rendered", {"url": url})
        return {"ok": True, "path": str(png_path), "progress_png_url": url, "python_exe": plot_py}

    def get_progress_png_bytes(self) -> bytes:
        ws = self._require_workspace()
        png_path = ws / "progress.png"
        if not png_path.is_file():
            raise FileNotFoundError("progress.png has not been rendered yet.")
        return png_path.read_bytes()

    def _require_workspace(self) -> Path:
        if not self.workspace_dir:
            raise ValueError("No AutoResearch workspace is currently open.")
        return self.workspace_dir


# ---------------------------------------------------------------------------
# HTTP Request Handler & Server
# ---------------------------------------------------------------------------

class AutoResearchHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int], engine: AutoResearchEngine) -> None:
        self.engine = engine
        self.bound_port = server_address[1]
        super().__init__(server_address, AutoResearchHandler)


class AutoResearchHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A003
        # Keep console output clean; structured logs go through SSE
        pass

    @property
    def engine(self) -> AutoResearchEngine:
        return self.server.engine  # type: ignore[attr-defined]

    def _cors_headers(self) -> dict[str, str]:
        origin = self.headers.get("Origin")
        headers: dict[str, str] = {
            "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Requested-With, Cache-Control",
            "Vary": "Origin",
        }
        if origin is not None and ORIGIN_ALLOW_RE.match(origin.strip()):
            headers["Access-Control-Allow-Origin"] = origin.strip()
        return headers

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        for k, v in self._cors_headers().items():
            self.send_header(k, v)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(self, status: int, content_type: str, data: bytes) -> None:
        self.send_response(status)
        for k, v in self._cors_headers().items():
            self.send_header(k, v)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _read_json_body(self) -> dict[str, Any]:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            return {}
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Invalid Content-Length header.") from exc
        if length <= 0:
            return {}
        if length > 16 * 1024 * 1024:
            raise ValueError("Request body exceeds 16 MB limit.")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object.")
        return data

    def _handle_error(self, exc: Exception) -> None:
        if isinstance(exc, OracleViolationError):
            self._send_json(HTTPStatus.FORBIDDEN, {"error": str(exc), "code": "ORACLE_VIOLATION"})
        elif isinstance(exc, SyntaxError):
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {
                    "error": f"SyntaxError at line {exc.lineno}: {exc.msg}",
                    "lineno": exc.lineno,
                    "offset": exc.offset,
                    "msg": exc.msg,
                },
            )
        elif isinstance(exc, FileExistsError):
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        elif isinstance(exc, FileNotFoundError):
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
        elif isinstance(exc, (PathSecurityError, ValueError, json.JSONDecodeError)):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        elif isinstance(exc, RuntimeError) and str(exc).startswith("BUSY:"):
            self._send_json(HTTPStatus.CONFLICT, {"error": str(exc)})
        else:
            self._send_json(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": str(exc)})

    def do_OPTIONS(self) -> None:  # noqa: N802
        self.send_response(HTTPStatus.NO_CONTENT)
        for k, v in self._cors_headers().items():
            self.send_header(k, v)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)
        try:
            if path == "/health":
                self._send_json(
                    HTTPStatus.OK,
                    {
                        "service": "hugos-autoresearch",
                        "status": "ok",
                        "port": self.server.bound_port,  # type: ignore[attr-defined]
                        "version": SERVER_VERSION,
                        "loop_state": self.engine.loop_state,
                        "workspace_dir": str(self.engine.workspace_dir) if self.engine.workspace_dir else None,
                    },
                )
            elif path == "/api/autoresearch/hardware":
                refresh = (qs.get("refresh", ["0"])[0] == "1")
                self._send_json(HTTPStatus.OK, self.engine.get_hardware(force_refresh=refresh))
            elif path == "/api/autoresearch/files":
                self._send_json(HTTPStatus.OK, self.engine.get_files_payload())
            elif path == "/api/autoresearch/git/log":
                limit = int(qs.get("limit", ["50"])[0])
                self._send_json(HTTPStatus.OK, {"commits": self.engine.get_git_log(limit=limit)})
            elif path == "/api/autoresearch/results":
                self._send_json(HTTPStatus.OK, self.engine.get_results_payload())
            elif path == "/api/autoresearch/analysis":
                self._send_json(HTTPStatus.OK, self.engine.get_analysis_payload())
            elif path == "/api/autoresearch/progress.png":
                data = self.engine.get_progress_png_bytes()
                self._send_bytes(HTTPStatus.OK, "image/png", data)
            elif path == "/api/autoresearch/events":
                self._serve_sse()
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown GET endpoint: {path}"})
        except Exception as exc:
            self._handle_error(exc)

    def do_PUT(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        try:
            if path == "/api/autoresearch/files/prepare.py":
                self._send_json(
                    HTTPStatus.FORBIDDEN,
                    {"error": "prepare.py is the immutable ground-truth oracle and cannot be modified"},
                )
                return
            body = self._read_json_body()
            content = body.get("content")
            if not isinstance(content, str):
                raise ValueError("Missing 'content' string field.")
            if path == "/api/autoresearch/files/program.md":
                self._send_json(HTTPStatus.OK, self.engine.save_program_md(content))
            elif path == "/api/autoresearch/files/train.py":
                self._send_json(HTTPStatus.OK, self.engine.save_train_py(content))
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown PUT endpoint: {path}"})
        except Exception as exc:
            self._handle_error(exc)

    def do_POST(self) -> None:  # noqa: N802
        path = urllib.parse.urlparse(self.path).path
        try:
            body = self._read_json_body()
            if path == "/api/autoresearch/workspace/clone":
                res = self.engine.clone_workspace(
                    dest_dir=body.get("dest_dir", ""),
                    url=body.get("url", "https://github.com/karpathy/autoresearch"),
                )
                self._send_json(HTTPStatus.OK, res)
            elif path == "/api/autoresearch/workspace/init":
                res = self.engine.init_workspace(
                    dest_dir=body.get("dest_dir", ""),
                    profile=body.get("profile", "auto"),
                    tag=body.get("tag"),
                )
                self._send_json(HTTPStatus.OK, res)
            elif path == "/api/autoresearch/workspace/open":
                res = self.engine.open_workspace(body.get("workspace_dir", ""))
                self._send_json(HTTPStatus.OK, res)
            elif path == "/api/autoresearch/branch/create":
                res = self.engine.create_branch(
                    tag=body.get("tag", ""),
                    force_checkout=bool(body.get("force_checkout", False)),
                )
                self._send_json(HTTPStatus.OK, res)
            elif path == "/api/autoresearch/prepare/run":
                res = self.engine.start_prepare(
                    num_shards=int(body.get("num_shards", 2)),
                    local_corpus=body.get("local_corpus"),
                    vocab_size=int(body.get("vocab_size", 8192)),
                    python_exe=body.get("python_exe"),
                )
                self._send_json(HTTPStatus.ACCEPTED, res)
            elif path == "/api/autoresearch/git/rollback":
                res = self.engine.git_rollback(body.get("commit", ""))
                self._send_json(HTTPStatus.OK, res)
            elif path == "/api/autoresearch/loop/baseline":
                res = self.engine.start_baseline(
                    time_budget_sec=body.get("time_budget_sec"),
                    profile=body.get("profile"),
                    python_exe=body.get("python_exe"),
                )
                self._send_json(HTTPStatus.ACCEPTED, res)
            elif path == "/api/autoresearch/loop/step":
                res = self.engine.start_single_step(
                    model=body.get("model"),
                    time_budget_sec=body.get("time_budget_sec"),
                    profile=body.get("profile"),
                    python_exe=body.get("python_exe"),
                )
                self._send_json(HTTPStatus.ACCEPTED, res)
            elif path == "/api/autoresearch/loop/start":
                res = self.engine.start_loop(
                    max_experiments=int(body.get("max_experiments", 0)),
                    time_budget_sec=body.get("time_budget_sec"),
                    model=body.get("model"),
                    profile=body.get("profile"),
                    python_exe=body.get("python_exe"),
                )
                self._send_json(HTTPStatus.ACCEPTED, res)
            elif path == "/api/autoresearch/loop/manual-trial":
                res = self.engine.start_manual_trial(
                    description=body.get("description", "manual edit"),
                    time_budget_sec=body.get("time_budget_sec"),
                    profile=body.get("profile"),
                    python_exe=body.get("python_exe"),
                )
                self._send_json(HTTPStatus.ACCEPTED, res)
            elif path == "/api/autoresearch/loop/pause":
                self._send_json(HTTPStatus.OK, self.engine.pause_loop())
            elif path == "/api/autoresearch/loop/stop":
                self._send_json(HTTPStatus.OK, self.engine.stop_loop())
            elif path == "/api/autoresearch/analysis/render-png":
                self._send_json(HTTPStatus.OK, self.engine.render_progress_png())
            else:
                self._send_json(HTTPStatus.NOT_FOUND, {"error": f"Unknown POST endpoint: {path}"})
        except Exception as exc:
            self._handle_error(exc)

    def _serve_sse(self) -> None:
        self.send_response(HTTPStatus.OK)
        for k, v in self._cors_headers().items():
            self.send_header(k, v)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "keep-alive")
        self.end_headers()

        q = self.engine.sse.subscribe()
        try:
            hello = json.dumps(
                {
                    "loop_state": self.engine.loop_state,
                    "workspace_dir": str(self.engine.workspace_dir) if self.engine.workspace_dir else None,
                    "best_val_bpb": self.engine.best_val_bpb,
                },
                ensure_ascii=False,
            )
            self.wfile.write(f"event: connected\ndata: {hello}\n\n".encode("utf-8"))
            self.wfile.flush()

            while True:
                try:
                    msg = q.get(timeout=10.0)
                    self.wfile.write(msg.encode("utf-8"))
                    self.wfile.flush()
                except queue.Empty:
                    # 10s heartbeat comment keeps Chromium EventSource alive
                    self.wfile.write(b": heartbeat\n\n")
                    self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            self.engine.sse.unsubscribe(q)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="HugOS AutoResearch Local Execution Daemon (127.0.0.1 loopback only)"
    )
    parser.add_argument(
        "--port",
        type=int,
        default=DEFAULT_PORT,
        help=f"Loopback TCP port (default: {DEFAULT_PORT}; port 5050 is forbidden)",
    )
    parser.add_argument(
        "--workspace",
        type=str,
        default=None,
        help="Optional AutoResearch workspace directory to open on startup",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    if args.port <= 0 or args.port > 65535:
        raise ValueError(f"Invalid port: {args.port}")
    if args.port == 5050:
        raise ValueError("Port 5050 is forbidden; use 5015 or another dedicated loopback port.")

    engine = AutoResearchEngine(initial_workspace=args.workspace)
    server = AutoResearchHTTPServer((DEFAULT_HOST, args.port), engine)
    print(
        f"HugOS AutoResearch daemon v{SERVER_VERSION} listening on http://{DEFAULT_HOST}:{args.port}",
        flush=True,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        engine.stop_loop()
        server.server_close()


if __name__ == "__main__":
    main()
