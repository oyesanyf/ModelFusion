#!/usr/bin/env python3
"""
ModelFusion RLM Engine (rlm_engine.py)

Autonomous REPL-driven Recursive Language Model (RLM) engine and execution sandbox.
Provides:
1. Path Containment Guard (resolve_safe_workspace_path)
2. Tool Injection Script Generator (make_ide_tools_script)
3. Win32 Job Object Process Confinement & Sub-8ms Preemption
4. Structured JSONL Trajectory Logger (ModelFusionRLMLogger)
5. Native OpenAI-compatible HTTP client with Ollama tag auto-discovery
6. NativeRLMRunner implementing the MIT CSAIL Recursive Language Model REPL loop
7. UnifiedRLMEngine routing between alexzhang13/rlm (Docker/Local) and NativeRLMRunner
"""

from __future__ import annotations

import ast
import difflib
import fnmatch
import hashlib
import http.client
import io
import ipaddress
import json
import logging
import math
import operator
import os
import re
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field, asdict
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable, Dict, List, Optional, Set, Tuple, Union

logger = logging.getLogger("rest_rl.rlm_engine")

# ---------------------------------------------------------------------------
# Virtualenv / site-packages Auto-Discovery (In-Memory sys.path Only)
# ---------------------------------------------------------------------------
_RLM_VENV_CANDIDATES = [
    Path(os.path.expandvars(r"%LOCALAPPDATA%\ModelFusion\rlm-venv\Lib\site-packages")),
    Path.home() / "AppData" / "Local" / "ModelFusion" / "rlm-venv" / "Lib" / "site-packages",
]
for _candidate in _RLM_VENV_CANDIDATES:
    if _candidate.is_dir() and str(_candidate) not in sys.path:
        sys.path.insert(0, str(_candidate))

# Check for alexzhang13/rlm availability
_HAS_RLMS = False
try:
    import rlm
    from rlm import RLM
    from rlm.logger import RLMLogger
    _HAS_RLMS = True
except Exception:
    _HAS_RLMS = False


# ---------------------------------------------------------------------------
# Win32 Job Object API for Sub-8ms Subprocess Preemption
# ---------------------------------------------------------------------------
_HAS_WIN32_JOBS = False
if sys.platform == "win32":
    try:
        import ctypes
        from ctypes import wintypes
        _kernel32 = ctypes.windll.kernel32
        _kernel32.CreateJobObjectW.restype = wintypes.HANDLE
        _kernel32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        _kernel32.AssignProcessToJobObject.restype = wintypes.BOOL
        _kernel32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        _kernel32.TerminateJobObject.restype = wintypes.BOOL
        _kernel32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
        _kernel32.CloseHandle.restype = wintypes.BOOL
        _kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        _HAS_WIN32_JOBS = True
    except Exception as _e:
        logger.debug("Win32 Job Object API unavailable: %s", _e)


class JobManager:
    """Tracks active Windows Job Objects and subprocesses for instant sub-8ms preemption."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active_jobs: Set[Any] = set()
        self._active_procs: Set[subprocess.Popen] = set()

    def register_proc(self, proc: subprocess.Popen) -> Optional[Any]:
        with self._lock:
            self._active_procs.add(proc)
        hJob = None
        if _HAS_WIN32_JOBS and sys.platform == "win32":
            try:
                from ctypes import wintypes
                hJob = _kernel32.CreateJobObjectW(None, None)
                if hJob:
                    _kernel32.AssignProcessToJobObject(hJob, wintypes.HANDLE(int(proc._handle)))
                    with self._lock:
                        self._active_jobs.add(hJob)
            except Exception as e:
                logger.debug("JobManager: Failed to assign process to Job Object: %s", e)
        return hJob

    def unregister(self, proc: Optional[subprocess.Popen], hJob: Optional[Any]) -> None:
        with self._lock:
            if proc:
                self._active_procs.discard(proc)
            if hJob and _HAS_WIN32_JOBS:
                self._active_jobs.discard(hJob)
                try:
                    _kernel32.CloseHandle(hJob)
                except Exception:
                    pass

    def terminate_all(self) -> int:
        count = 0
        with self._lock:
            jobs = list(self._active_jobs)
            self._active_jobs.clear()
            procs = list(self._active_procs)
            self._active_procs.clear()

        if _HAS_WIN32_JOBS:
            for hJob in jobs:
                try:
                    _kernel32.TerminateJobObject(hJob, 1)
                    _kernel32.CloseHandle(hJob)
                    count += 1
                except Exception:
                    pass

        for proc in procs:
            try:
                proc.kill()
                count += 1
            except Exception:
                pass

        return count


# Global JobManager instance for active jobs
_GLOBAL_JOB_MANAGER = JobManager()


def terminate_active_jobs() -> int:
    """Preempts and terminates all active child processes and Win32 Job Objects in <8ms."""
    return _GLOBAL_JOB_MANAGER.terminate_all()


# ---------------------------------------------------------------------------
# Path Containment Guard & Windows Extended Path Normalization
# ---------------------------------------------------------------------------
def normalize_workspace_path(path_input: Union[str, Path]) -> Path:
    """Strips Windows extended verbatim prefix (\\\\?\\) and resolves cleanly."""
    s = str(path_input)
    if s.startswith("\\\\?\\"):
        s = s[4:]
    p = Path(s).resolve()
    sp = str(p)
    if sp.startswith("\\\\?\\"):
        p = Path(sp[4:])
    return p


def resolve_safe_workspace_path(workspace_root: Union[str, Path], rel_path: str) -> Path:
    """
    Validates and resolves a workspace-relative path with fail-closed defenses against:
    - Empty paths and whitespace-only paths
    - Leading slashes or backslashes
    - Drive letters (e.g. C:) and NTFS Alternate Data Streams (colon anywhere in path)
    - UNC paths (e.g. \\\\server\\share)
    - NUL bytes (\x00)
    - URL-encoded traversal (%2e, %2f, %5c, %00, case-insensitive)
    - Parent directory traversal ('..')
    - Symlinks / escape beyond workspace_root

    Raises PermissionError on any containment boundary violation.
    """
    if not rel_path or not str(rel_path).strip():
        raise PermissionError("Path containment violation: path cannot be empty.")

    raw_str = str(rel_path).strip()

    # Iteratively unquote to catch nested / double URL encoding (e.g. %252e)
    curr = raw_str
    for _ in range(5):
        if "\x00" in curr:
            raise PermissionError("Path containment violation: NUL byte detected in path.")
        lower_curr = curr.lower()
        if any(seq in lower_curr for seq in ("%2e", "%2f", "%5c", "%00")):
            raise PermissionError(f"Path containment violation: URL-encoded traversal sequence detected in '{raw_str}'.")
        next_unquoted = urllib.parse.unquote(curr)
        if next_unquoted == curr:
            break
        curr = next_unquoted

    # Reject leading slashes / backslashes
    if raw_str.startswith("/") or raw_str.startswith("\\") or curr.startswith("/") or curr.startswith("\\"):
        raise PermissionError(f"Path containment violation: leading slash or backslash in '{raw_str}'.")

    # Reject drive letters and NTFS Alternate Data Streams (any colon in string)
    if ":" in raw_str or ":" in curr:
        raise PermissionError(f"Path containment violation: colon ':' (drive letter or NTFS stream) in '{raw_str}'.")

    # Reject UNC network paths
    if raw_str.startswith(r"\\") or curr.startswith(r"\\"):
        raise PermissionError(f"Path containment violation: UNC path detected in '{raw_str}'.")

    # Reject '..' components in both raw and unquoted paths
    for candidate_path_str in (raw_str, curr):
        p = Path(candidate_path_str)
        for part in p.parts:
            if part == "..":
                raise PermissionError(f"Path containment violation: parent traversal '..' detected in '{raw_str}'.")

    ws_root = normalize_workspace_path(workspace_root)
    target = (ws_root / p).resolve()

    # Verify containment within workspace_root
    try:
        if not target.is_relative_to(ws_root):
            raise PermissionError(f"Path containment violation: path '{raw_str}' resolves outside workspace '{ws_root}'.")
    except AttributeError:
        # Fallback for Python < 3.9
        try:
            target.relative_to(ws_root)
        except ValueError:
            raise PermissionError(f"Path containment violation: path '{raw_str}' resolves outside workspace '{ws_root}'.")

    return target


# ---------------------------------------------------------------------------
# Safe Pure-Python File Tools (Tested & Embedded in REPL)
# ---------------------------------------------------------------------------
_EXCLUDED_DIRS = {
    ".git",
    "target",
    "node_modules",
    ".rlm_logs",
    "VSCode-win32-x64",
    "win-unpacked",
    "dist",
    "__pycache__",
    ".venv",
    "venv",
}

_ALLOWED_EXECUTABLES = {
    "cargo",
    "rustc",
    "pytest",
    "python",
    "python3",
    "npm",
    "npx",
    "tsc",
    "node",
    "rg",
    "git",
}

_ALLOWED_GIT_SUBCOMMANDS = {
    "status",
    "diff",
    "log",
    "show",
    "rev-parse",
    "branch",
    "grep",
}

_SHELL_METACHRACTERS = {"&&", "||", ";", "|", ">", "<", "`"}


def pure_read_file_range(workspace_root: Path, rel_path: str, start_line: int = 1, end_line: int = 200) -> str:
    """Reads a line range from a workspace-contained file with line numbers (1-indexed)."""
    target = resolve_safe_workspace_path(workspace_root, rel_path)
    if not target.is_file():
        raise FileNotFoundError(f"File not found: {rel_path}")

    start_line = max(1, start_line)
    end_line = max(start_line, end_line)

    lines_out: List[str] = []
    with open(target, "r", encoding="utf-8", errors="replace") as fh:
        for idx, line in enumerate(fh, start=1):
            if idx > end_line:
                break
            if idx >= start_line:
                lines_out.append(f"{idx}: {line.rstrip('\\r\\n')}")

    return "\n".join(lines_out)


def pure_list_workspace_files(
    workspace_root: Path,
    subdir: str = ".",
    pattern: str = "*",
    max_results: int = 200,
) -> List[str]:
    """Lists files inside the workspace matching glob pattern, skipping build and cache folders."""
    target_dir = resolve_safe_workspace_path(workspace_root, subdir)
    if not target_dir.is_dir():
        return []

    matched: List[str] = []
    for root, dirs, files in os.walk(target_dir):
        # Prune excluded directories
        dirs[:] = [d for d in dirs if d not in _EXCLUDED_DIRS]
        for f in files:
            if fnmatch.fnmatch(f, pattern):
                full_path = Path(root) / f
                try:
                    rel = full_path.relative_to(workspace_root)
                    matched.append(str(rel).replace("\\", "/"))
                    if len(matched) >= max_results:
                        return matched
                except ValueError:
                    pass
    return matched


def pure_search_codebase(
    workspace_root: Path,
    pattern: str,
    glob_filter: str = "*",
    max_count: int = 50,
) -> str:
    """
    Searches workspace files for regex pattern.
    Tries rg first; falls back to fast multi-threaded pure-Python regex search.
    """
    # 1. Try ripgrep (rg)
    try:
        rg_cmd = [
            "rg",
            "--line-number",
            "--max-count",
            str(max_count),
            "-g",
            glob_filter,
            "--",
            pattern,
            str(workspace_root),
        ]
        res = subprocess.run(
            rg_cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
            shell=False,
            encoding="utf-8",
            errors="replace",
        )
        if res.returncode in (0, 1):
            lines = res.stdout.strip().splitlines()
            cleaned: List[str] = []
            for line in lines[:max_count]:
                # Make paths relative
                try:
                    cleaned.append(line.replace(str(workspace_root) + os.sep, "").replace(str(workspace_root) + "/", ""))
                except Exception:
                    cleaned.append(line)
            return "\n".join(cleaned)
    except (FileNotFoundError, OSError):
        pass
    except subprocess.TimeoutExpired:
        pass

    # 2. Pure-Python multi-threaded fallback
    try:
        rx = re.compile(pattern)
    except re.error as e:
        return f"Invalid regex pattern: {e}"

    all_files = pure_list_workspace_files(workspace_root, ".", pattern=glob_filter, max_results=1000)
    results: List[str] = []
    lock = threading.Lock()

    def _search_file(rel: str) -> None:
        try:
            abs_p = workspace_root / rel
            if not abs_p.is_file():
                return
            with open(abs_p, "r", encoding="utf-8", errors="replace") as fh:
                for line_idx, line in enumerate(fh, start=1):
                    if rx.search(line):
                        with lock:
                            if len(results) < max_count:
                                results.append(f"{rel}:{line_idx}: {line.strip()}")
                    if len(results) >= max_count:
                        return
        except Exception:
            pass

    with ThreadPoolExecutor(max_workers=8) as pool:
        futures = [pool.submit(_search_file, f) for f in all_files]
        for fut in as_completed(futures):
            fut.result()
            if len(results) >= max_count:
                break

    return "\n".join(results[:max_count])


def pure_run_build_check(
    workspace_root: Path,
    command: Union[str, List[str]],
    timeout_sec: int = 60,
    job_manager: Optional[JobManager] = None,
) -> Dict[str, Any]:
    """
    Executes a sandboxed build/test command with strict allowlist and argument validation.
    Confines execution in a Win32 Job Object for instant preemption.
    """
    if isinstance(command, str):
        cmd_parts = shlex.split(command, posix=(os.name != "nt"))
    else:
        cmd_parts = list(command)

    if not cmd_parts:
        return {"returncode": 1, "stdout": "", "stderr": "Error: Empty command."}

    # Reject shell metacharacters
    for part in cmd_parts:
        for meta in _SHELL_METACHRACTERS:
            if meta in part:
                return {
                    "returncode": 1,
                    "stdout": "",
                    "stderr": f"Security Error: Shell metacharacter '{meta}' is forbidden in arguments.",
                }

    raw_exe = cmd_parts[0]
    base_exe = Path(raw_exe).name.lower()
    for ext in (".exe", ".cmd", ".bat"):
        if base_exe.endswith(ext):
            base_exe = base_exe[:-len(ext)]
            break

    if base_exe not in _ALLOWED_EXECUTABLES:
        return {
            "returncode": 1,
            "stdout": "",
            "stderr": (
                f"Security Error: Executable '{base_exe}' is not in the approved allowlist: "
                f"{sorted(_ALLOWED_EXECUTABLES)}"
            ),
        }

    # For git, permit only read-only inspection subcommands
    if base_exe == "git":
        subcmds = [arg for arg in cmd_parts[1:] if not arg.startswith("-")]
        if not subcmds or subcmds[0].lower() not in _ALLOWED_GIT_SUBCOMMANDS:
            return {
                "returncode": 1,
                "stdout": "",
                "stderr": (
                    f"Security Error: Git subcommand '{subcmds[0] if subcmds else ''}' is forbidden. "
                    f"Only read-only subcommands are allowed: {sorted(_ALLOWED_GIT_SUBCOMMANDS)}"
                ),
            }

    mgr = job_manager or _GLOBAL_JOB_MANAGER
    proc = None
    hJob = None
    try:
        proc = subprocess.Popen(
            cmd_parts,
            cwd=str(workspace_root),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            shell=False,
            encoding="utf-8",
            errors="replace",
        )
        hJob = mgr.register_proc(proc)
        stdout, stderr = proc.communicate(timeout=timeout_sec)
        ret = proc.returncode
        return {
            "returncode": ret,
            "stdout": stdout[-4000:],
            "stderr": stderr[-4000:],
        }
    except subprocess.TimeoutExpired:
        if proc:
            proc.kill()
        return {
            "returncode": -1,
            "stdout": "",
            "stderr": f"Error: Command timed out after {timeout_sec}s.",
        }
    except Exception as e:
        return {"returncode": 1, "stdout": "", "stderr": f"Execution error: {e}"}
    finally:
        mgr.unregister(proc, hJob)


def pure_stage_file_edit(
    workspace_root: Path,
    staging_dir: Path,
    staged_patches_list: List[Dict[str, Any]],
    rel_path: str,
    new_content: str,
    summary: str = "",
) -> Dict[str, Any]:
    """
    Stages a proposed file edit into the staging directory without mutating the workspace.
    Computes base SHA256 and unified diff, writes candidate & diff files, and updates manifest.
    """
    target = resolve_safe_workspace_path(workspace_root, rel_path)
    staging_dir.mkdir(parents=True, exist_ok=True)

    if target.is_file():
        original_content = target.read_text(encoding="utf-8", errors="replace")
        base_sha256 = hashlib.sha256(original_content.encode("utf-8")).hexdigest()
    else:
        original_content = ""
        base_sha256 = "NEW_FILE"

    orig_lines = original_content.splitlines(keepends=True)
    new_lines = new_content.splitlines(keepends=True)

    diff_lines = list(
        difflib.unified_diff(
            orig_lines,
            new_lines,
            fromfile=f"a/{rel_path.replace(os.sep, '/')}",
            tofile=f"b/{rel_path.replace(os.sep, '/')}",
            lineterm="",
        )
    )
    diff_text = "\n".join(diff_lines)

    safe_name = rel_path.replace("/", "_").replace("\\", "_").replace(":", "_")
    candidate_path = staging_dir / f"{safe_name}.candidate"
    diff_path = staging_dir / f"{safe_name}.diff"

    candidate_path.write_text(new_content, encoding="utf-8")
    diff_path.write_text(diff_text, encoding="utf-8")

    meta: Dict[str, Any] = {
        "rel_path": str(rel_path).replace("\\", "/"),
        "abs_path": str(target),
        "candidate_path": str(candidate_path),
        "diff_path": str(diff_path),
        "diff": diff_text,
        "original_content": original_content,
        "candidate_content": new_content,
        "base_sha256": base_sha256,
        "summary": summary,
        "staged_at": time.time(),
    }

    # Update manifest
    staged_patches_list.append(meta)
    manifest_path = staging_dir / "patches_manifest.json"
    manifest_path.write_text(json.dumps(staged_patches_list, indent=2), encoding="utf-8")

    return meta


# ---------------------------------------------------------------------------
# Tool Script Generator for REPL Sandbox Injection
# ---------------------------------------------------------------------------
def make_ide_tools_script(workspace_root: str, staging_dir: str, run_id: str) -> str:
    """
    Generates deterministic Python setup code to inject into the REPL namespace.
    Uses json.dumps(...) for paths so Windows backslashes are never corrupted.
    """
    ws_json = json.dumps(str(workspace_root))
    stg_json = json.dumps(str(staging_dir))
    run_id_json = json.dumps(str(run_id))

    return f"""# Auto-generated ModelFusion RLM Environment Setup
import os
import sys
import json
import difflib
import fnmatch
import hashlib
import re
import shlex
import subprocess
import urllib.parse
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor, as_completed

_WORKSPACE_ROOT_STR = {ws_json}
_STAGING_DIR_STR = {stg_json}
_RUN_ID = {run_id_json}

WORKSPACE = Path(_WORKSPACE_ROOT_STR).resolve()
STAGING_DIR = Path(_STAGING_DIR_STR).resolve()
STAGING_DIR.mkdir(parents=True, exist_ok=True)

STAGED_PATCHES = []
_EXCLUDED_DIRS = {{".git", "target", "node_modules", ".rlm_logs", "VSCode-win32-x64", "win-unpacked", "dist", "__pycache__", ".venv", "venv"}}
_ALLOWED_EXECUTABLES = {{"cargo", "rustc", "pytest", "python", "python3", "npm", "npx", "tsc", "node", "rg", "git"}}
_ALLOWED_GIT_SUBCOMMANDS = {{"status", "diff", "log", "show", "rev-parse", "branch", "grep"}}
_SHELL_METACHRACTERS = {{"&&", "||", ";", "|", ">", "<", "`"}}

def _resolve_safe(rel_path: str) -> Path:
    if not rel_path or not str(rel_path).strip():
        raise PermissionError("Path containment violation: path cannot be empty.")
    raw = str(rel_path).strip()
    curr = raw
    for _ in range(5):
        if "\\x00" in curr:
            raise PermissionError("Path containment violation: NUL byte detected.")
        if any(s in curr.lower() for s in ("%2e", "%2f", "%5c", "%00")):
            raise PermissionError("Path containment violation: URL-encoded traversal detected.")
        next_unquoted = urllib.parse.unquote(curr)
        if next_unquoted == curr:
            break
        curr = next_unquoted
    if raw.startswith("/") or raw.startswith("\\\\") or curr.startswith("/") or curr.startswith("\\\\"):
        raise PermissionError("Path containment violation: leading slash or UNC.")
    if ":" in raw or ":" in curr:
        raise PermissionError("Path containment violation: drive letter or stream ':' detected.")
    for cand in (raw, curr):
        p = Path(cand)
        for part in p.parts:
            if part == "..":
                raise PermissionError("Path containment violation: '..' traversal detected.")
    target = (WORKSPACE / Path(raw)).resolve()
    try:
        if not target.is_relative_to(WORKSPACE):
            raise PermissionError(f"Path containment violation: resolves outside workspace.")
    except AttributeError:
        target.relative_to(WORKSPACE)
    return target

def read_file_range(rel_path: str, start_line: int = 1, end_line: int = 200) -> str:
    target = _resolve_safe(rel_path)
    if not target.is_file():
        raise FileNotFoundError(f"File not found: {{rel_path}}")
    start_line = max(1, start_line)
    end_line = max(start_line, end_line)
    lines_out = []
    with open(target, "r", encoding="utf-8", errors="replace") as fh:
        for idx, line in enumerate(fh, start=1):
            if idx > end_line:
                break
            if idx >= start_line:
                lines_out.append(f"{{idx}}: {{line.rstrip('\\r\\n')}}")
    return "\\n".join(lines_out)

def list_workspace_files(subdir: str = ".", pattern: str = "*", max_results: int = 200) -> list:
    target_dir = _resolve_safe(subdir)
    if not target_dir.is_dir():
        return []
    matched = []
    for root, dirs, files in os.walk(target_dir):
        dirs[:] = [d for d in dirs if d not in _EXCLUDED_DIRS]
        for f in files:
            if fnmatch.fnmatch(f, pattern):
                full_path = Path(root) / f
                try:
                    rel = full_path.relative_to(WORKSPACE)
                    matched.append(str(rel).replace("\\\\", "/"))
                    if len(matched) >= max_results:
                        return matched
                except ValueError:
                    pass
    return matched

def search_codebase(pattern: str, glob_filter: str = "*", max_count: int = 50) -> str:
    try:
        res = subprocess.run(
            ["rg", "--line-number", "--max-count", str(max_count), "-g", glob_filter, "--", pattern, str(WORKSPACE)],
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=15, shell=False, encoding="utf-8", errors="replace"
        )
        if res.returncode in (0, 1) and res.stdout.strip():
            lines = res.stdout.strip().splitlines()
            cleaned = [l.replace(str(WORKSPACE) + os.sep, "").replace(str(WORKSPACE) + "/", "") for l in lines[:max_count]]
            return "\\n".join(cleaned)
    except Exception:
        pass

    try:
        rx = re.compile(pattern)
    except re.error as e:
        return f"Invalid regex: {{e}}"

    all_files = list_workspace_files(".", pattern=glob_filter, max_results=1000)
    results = []
    for f in all_files:
        try:
            abs_p = WORKSPACE / f
            if not abs_p.is_file():
                continue
            with open(abs_p, "r", encoding="utf-8", errors="replace") as fh:
                for line_idx, line in enumerate(fh, start=1):
                    if rx.search(line):
                        results.append(f"{{f}}:{{line_idx}}: {{line.strip()}}")
                    if len(results) >= max_count:
                        return "\\n".join(results)
        except Exception:
            pass
    return "\\n".join(results)

def run_build_check(command, timeout_sec: int = 60) -> dict:
    if isinstance(command, str):
        cmd_parts = shlex.split(command, posix=(os.name != "nt"))
    else:
        cmd_parts = list(command)
    if not cmd_parts:
        return {{"returncode": 1, "stdout": "", "stderr": "Empty command."}}
    for part in cmd_parts:
        for m in _SHELL_METACHRACTERS:
            if m in part:
                return {{"returncode": 1, "stdout": "", "stderr": f"Forbidden shell metacharacter: {{m}}"}}
    base_exe = Path(cmd_parts[0]).name.lower()
    for ext in (".exe", ".cmd", ".bat"):
        if base_exe.endswith(ext):
            base_exe = base_exe[:-len(ext)]
            break
    if base_exe not in _ALLOWED_EXECUTABLES:
        return {{"returncode": 1, "stdout": "", "stderr": f"Executable '{{base_exe}}' not allowed."}}
    if base_exe == "git":
        subcmds = [a for a in cmd_parts[1:] if not a.startswith("-")]
        if not subcmds or subcmds[0].lower() not in _ALLOWED_GIT_SUBCOMMANDS:
            return {{"returncode": 1, "stdout": "", "stderr": f"Git subcommand not allowed."}}
    try:
        proc = subprocess.Popen(
            cmd_parts, cwd=str(WORKSPACE), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, shell=False, encoding="utf-8", errors="replace"
        )
        out, err = proc.communicate(timeout=timeout_sec)
        return {{"returncode": proc.returncode, "stdout": out[-4000:], "stderr": err[-4000:]}}
    except Exception as e:
        return {{"returncode": 1, "stdout": "", "stderr": str(e)}}

def stage_file_edit(rel_path: str, new_content: str, summary: str = "") -> dict:
    target = _resolve_safe(rel_path)
    STAGING_DIR.mkdir(parents=True, exist_ok=True)
    if target.is_file():
        orig = target.read_text(encoding="utf-8", errors="replace")
        sha = hashlib.sha256(orig.encode("utf-8")).hexdigest()
    else:
        orig = ""
        sha = "NEW_FILE"
    diff_lines = list(difflib.unified_diff(
        orig.splitlines(keepends=True), new_content.splitlines(keepends=True),
        fromfile=f"a/{{rel_path}}", tofile=f"b/{{rel_path}}", lineterm=""
    ))
    diff_text = "\\n".join(diff_lines)
    safe_name = rel_path.replace("/", "_").replace("\\\\", "_").replace(":", "_")
    cand_path = STAGING_DIR / f"{{safe_name}}.candidate"
    diff_path = STAGING_DIR / f"{{safe_name}}.diff"
    cand_path.write_text(new_content, encoding="utf-8")
    diff_path.write_text(diff_text, encoding="utf-8")
    meta = {{
        "rel_path": rel_path.replace("\\\\", "/"),
        "abs_path": str(target),
        "candidate_path": str(cand_path),
        "diff_path": str(diff_path),
        "diff": diff_text,
        "original_content": orig,
        "candidate_content": new_content,
        "base_sha256": sha,
        "summary": summary
    }}
    STAGED_PATCHES.append(meta)
    (STAGING_DIR / "patches_manifest.json").write_text(json.dumps(STAGED_PATCHES, indent=2), encoding="utf-8")
    return meta
"""


# ---------------------------------------------------------------------------
# Structured JSONL Trajectory Logger
# ---------------------------------------------------------------------------
class ModelFusionRLMLogger:
    """
    Logs structured JSONL execution records to <workspace>/.rlm_logs/<run_id>.jsonl
    and calls an optional event_callback(dict) on every event.
    Flattens core event fields for direct consumption by Rust SSE and IDE/Browser Webviews.
    """

    def __init__(
        self,
        workspace_root: Union[str, Path],
        run_id: str,
        event_callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> None:
        self.workspace_root = normalize_workspace_path(workspace_root)
        self.run_id = run_id
        self.event_callback = event_callback
        self._lock = threading.Lock()

        log_dir = self.workspace_root / ".rlm_logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        self.log_file = log_dir / f"{run_id}.jsonl"

    def log(
        self,
        event_type: str,
        data: Optional[Dict[str, Any]] = None,
        step: int = 0,
        depth: int = 0,
        code: Optional[str] = None,
        stdout: Optional[str] = None,
        stderr: Optional[str] = None,
        subcalls: Optional[List[Dict[str, Any]]] = None,
        patch: Optional[Dict[str, Any]] = None,
        duration_ms: Optional[int] = None,
    ) -> Dict[str, Any]:
        d = dict(data) if data else {}
        s = step if step != 0 else d.get("step", d.get("iteration", 0))
        dep = depth if depth != 0 else d.get("depth", 0)
        c = code or d.get("code")
        out = stdout or d.get("stdout")
        err = stderr or d.get("stderr")
        subs = subcalls or d.get("subcalls")
        pch = patch or d.get("patch")
        dur = duration_ms if duration_ms is not None else d.get("duration_ms")

        record: Dict[str, Any] = {
            "run_id": self.run_id,
            "timestamp": time.time(),
            "event_type": event_type,
            "step": s,
            "depth": dep,
            "code": c,
            "stdout": out,
            "stderr": err,
            "subcalls": subs,
            "patch": pch,
            "duration_ms": dur,
            "data": d,
        }
        line = json.dumps(record) + "\n"
        with self._lock:
            with open(self.log_file, "a", encoding="utf-8") as f:
                f.write(line)
                f.flush()

        if self.event_callback:
            try:
                self.event_callback(record)
            except Exception as e:
                logger.debug("event_callback exception: %s", e)

        return record


# ---------------------------------------------------------------------------
# OpenAI-Compatible HTTP Client with Ollama Auto-Discovery
# ---------------------------------------------------------------------------
ALLOWED_HOSTS = frozenset({
    "api.openai.com",
    "openrouter.ai",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.groq.com",
    "api.together.xyz",
    "api.mistral.ai",
})

_BLOCKED_HTTP_METHODS = frozenset({"TRACE", "TRACK", "CONNECT"})
_ALLOWED_HTTP_METHODS = frozenset({"GET", "POST"})


def is_allowed_host(host: str) -> bool:
    return host.strip().lower() in ALLOWED_HOSTS


def _is_loopback_host(host: str) -> bool:
    h = host.strip().lower().strip("[]")
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def _validate_http_endpoint(url: str, method: str = "GET") -> Tuple[str, str, int, str, str, bool]:
    """
    Validates outbound HTTP URL and method against SSRF, private/metadata IPs,
    redirect smuggling, and unsafe TRACE/TRACK methods.
    Returns (validated_url, scheme, port, host_lower, request_target, is_loopback).
    """
    norm_method = method.strip().upper()
    if norm_method in _BLOCKED_HTTP_METHODS or norm_method not in _ALLOWED_HTTP_METHODS:
        raise PermissionError(f"HTTP method '{norm_method}' rejected by endpoint security policy.")

    clean_url = url.strip()
    if any(ch in clean_url for ch in ("\r", "\n", "\x00")):
        raise PermissionError("Control characters forbidden in endpoint URL.")

    parsed = urllib.parse.urlparse(clean_url)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise PermissionError(f"Unsupported URL scheme '{scheme}'.")
    if parsed.username is not None or parsed.password is not None:
        raise PermissionError("Embedded URL credentials are forbidden.")

    hostname = parsed.hostname
    if not hostname:
        raise PermissionError("Missing hostname in endpoint URL.")
    host_lower = hostname.lower()
    is_loopback = _is_loopback_host(host_lower)
    port = parsed.port or (443 if scheme == "https" else 80)

    if not is_loopback:
        try:
            addr_infos = socket.getaddrinfo(host_lower, port, type=socket.SOCK_STREAM)
        except OSError as exc:
            raise PermissionError(f"DNS resolution failed for host '{host_lower}': {exc}") from exc
        if not addr_infos:
            raise PermissionError(f"No IP addresses resolved for host '{host_lower}'.")

        for info in addr_infos:
            raw_ip = info[4][0].split("%")[0]
            ip_obj = ipaddress.ip_address(raw_ip)
            mapped_v4 = getattr(ip_obj, "ipv4_mapped", None)
            if mapped_v4 is not None:
                ip_obj = mapped_v4
            if (
                ip_obj.is_private
                or ip_obj.is_loopback
                or ip_obj.is_link_local
                or ip_obj.is_multicast
                or ip_obj.is_unspecified
                or ip_obj.is_reserved
                or not ip_obj.is_global
            ):
                raise PermissionError(f"SSRF blocked non-public address {ip_obj} for host '{host_lower}'.")

    path_part = parsed.path or "/"
    request_target = f"{path_part}?{parsed.query}" if parsed.query else path_part
    rebuilt = urllib.parse.urlunparse((scheme, parsed.netloc, path_part, "", parsed.query, ""))
    return rebuilt, scheme, port, host_lower, request_target, is_loopback


def _safe_http_request_json(
    url: str,
    method: str = "GET",
    payload: Optional[Dict[str, Any]] = None,
    api_key: Optional[str] = None,
    timeout: float = 60.0,
) -> Dict[str, Any]:
    norm_method = method.strip().upper()
    if norm_method in ("TRACE", "TRACK", "CONNECT") or norm_method not in ("GET", "POST"):
        raise PermissionError(f"HTTP method '{norm_method}' rejected by endpoint policy.")

    validated_url, scheme, port, host_lower, request_target, is_loopback = _validate_http_endpoint(
        url, method=norm_method
    )
    req_data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers: Dict[str, str] = {
        "Content-Type": "application/json",
        "User-Agent": "ModelFusion-RLM/1.0",
        "Connection": "close",
    }
    if req_data is not None:
        headers["Content-Length"] = str(len(req_data))

    if api_key:
        if scheme == "https" and not is_loopback and is_allowed_host(host_lower) and host_lower in ALLOWED_HOSTS:
            headers["Authorization"] = f"Bearer {api_key}"
        elif not is_loopback:
            raise PermissionError(
                f"Refusing Authorization injection for unallowlisted or non-HTTPS host '{host_lower}'."
            )

    if scheme == "https":
        conn: http.client.HTTPConnection = http.client.HTTPSConnection(host_lower, port=port, timeout=timeout)
    elif is_loopback:
        conn = http.client.HTTPConnection(host_lower, port=port, timeout=timeout)
    else:
        raise PermissionError(f"Plaintext HTTP forbidden for non-loopback host '{host_lower}'.")

    try:
        conn.request(norm_method, request_target, body=req_data, headers=headers)
        resp = conn.getresponse()
        raw_body = resp.read().decode("utf-8", errors="replace")
        if resp.status >= 400:
            raise urllib.error.HTTPError(validated_url, resp.status, resp.reason or "", resp.headers, None)
        return json.loads(raw_body)
    finally:
        conn.close()


def discover_best_ollama_model(base_url: str = "http://127.0.0.1:11434") -> Optional[str]:
    """Queries Ollama /api/tags and selects the best installed model."""
    try:
        url = f"{base_url.rstrip('/')}/api/tags"
        data = _safe_http_request_json(url, method="GET", timeout=1.5)
        models = [m.get("name", "") for m in data.get("models", [])]
        if not models:
            return None

        # Priority list of preferred reasoning models
        priorities = [
            "qwen2.5:32b",
            "qwen2.5:14b",
            "qwen2.5:7b",
            "qwen2.5:3b",
            "qwen2.5:1.5b",
            "llama3.1",
            "mistral",
        ]
        for p in priorities:
            for m in models:
                if p in m:
                    return m
        return models[0]
    except Exception:
        return None


def call_chat_completions(
    base_url: str,
    model: str,
    messages: List[Dict[str, str]],
    sampling_args: Optional[Dict[str, Any]] = None,
    api_key: Optional[str] = None,
    timeout: float = 60.0,
    cancel_event: Optional[threading.Event] = None,
) -> str:
    """
    Calls an OpenAI-compatible /v1/chat/completions endpoint using validated SSRF-safe HTTP client.
    Supports timeout, cancellation check, and Ollama auto-recovery.
    """
    if cancel_event and cancel_event.is_set():
        raise InterruptedError("Cancelled by user request.")

    endpoint = base_url.rstrip("/")
    if not endpoint.endswith("/v1"):
        endpoint = f"{endpoint}/v1"
    url = f"{endpoint}/chat/completions"

    payload: Dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": 0.2,
    }
    if sampling_args:
        payload.update(sampling_args)

    try:
        parsed = _safe_http_request_json(url, method="POST", payload=payload, api_key=api_key, timeout=timeout)
        choices = parsed.get("choices", [])
        if choices:
            return choices[0].get("message", {}).get("content", "")
        return ""
    except urllib.error.HTTPError as e:
        # Check if model is missing or 404 in Ollama
        if e.code == 404 or "not found" in str(e).lower():
            ollama_base = base_url.replace("/v1", "").rstrip("/")
            alt_model = discover_best_ollama_model(ollama_base)
            if alt_model and alt_model != model:
                logger.info("Ollama model '%s' unavailable, auto-falling back to '%s'", model, alt_model)
                payload["model"] = alt_model
                parsed2 = _safe_http_request_json(url, method="POST", payload=payload, api_key=api_key, timeout=timeout)
                return parsed2.get("choices", [{}])[0].get("message", {}).get("content", "")
        raise


# ---------------------------------------------------------------------------
# Native RLM Runner (MIT CSAIL Recursive Language Model REPL Algorithm)
# ---------------------------------------------------------------------------
class FinalAnswerException(Exception):
    """Raised inside the REPL environment when FINAL() or FINAL_VAR() is called."""
    def __init__(self, answer: Any) -> None:
        super().__init__("FINAL answer emitted")
        self.answer = answer


class _LoopBreak(Exception):
    pass


class _LoopContinue(Exception):
    pass


class _FuncReturn(Exception):
    def __init__(self, value: Any) -> None:
        super().__init__()
        self.value = value


_BLOCKED_REPL_ATTR_EXACT = frozenset({
    "gi_frame",
    "gi_code",
    "cr_frame",
    "cr_code",
    "ag_frame",
    "ag_code",
    "f_back",
    "f_globals",
    "f_locals",
    "f_builtins",
    "func_globals",
    "func_code",
    "func_closure",
    "mro",
})

_ALLOWED_REPL_BUILTIN_CALLABLES = frozenset({
    "len", "range", "enumerate", "zip", "map", "filter", "sorted", "reversed",
    "min", "max", "sum", "any", "all", "abs", "round", "pow", "divmod",
    "int", "float", "str", "bool", "list", "dict", "set", "tuple", "frozenset",
    "bytes", "bytearray", "chr", "ord", "repr", "isinstance", "issubclass",
    "hasattr", "type", "print",
    "Exception", "ValueError", "TypeError", "KeyError", "IndexError",
    "AssertionError", "RuntimeError", "PermissionError", "FileNotFoundError",
    "NameError", "ZeroDivisionError",
})

_SAFE_REPL_MODULES: Optional[Dict[str, Any]] = None


def _get_safe_repl_modules() -> Dict[str, Any]:
    global _SAFE_REPL_MODULES
    if _SAFE_REPL_MODULES is None:
        import collections
        import datetime
        import functools
        import itertools
        import pathlib as _pathlib
        import statistics
        import string
        import typing

        _SAFE_REPL_MODULES = {
            "sys": SimpleNamespace(
                executable=sys.executable,
                platform=sys.platform,
                version=sys.version,
                version_info=sys.version_info,
            ),
            "math": math,
            "json": json,
            "re": re,
            "difflib": difflib,
            "fnmatch": fnmatch,
            "hashlib": hashlib,
            "datetime": datetime,
            "collections": collections,
            "itertools": itertools,
            "functools": functools,
            "string": string,
            "typing": typing,
            "statistics": statistics,
            "pathlib": SimpleNamespace(
                Path=_pathlib.Path,
                PurePath=_pathlib.PurePath,
                PurePosixPath=_pathlib.PurePosixPath,
                PureWindowsPath=_pathlib.PureWindowsPath,
            ),
        }
    return _SAFE_REPL_MODULES


def _check_safe_attr(name: str) -> None:
    if name.startswith("_") or name in _BLOCKED_REPL_ATTR_EXACT:
        raise PermissionError(f"Access to protected attribute '{name}' is blocked in RLM REPL.")


class SafeReplAstEvaluator:
    """
    Pure-Python AST interpreter for ModelFusion RLM REPL blocks.
    Replaces dynamic code strings and global sys.stdout redirection with explicit,
    fail-closed AST dispatch, import allowlisting, and isolated output capture.
    """

    _BIN_OPS = {
        ast.Add: operator.add,
        ast.Sub: operator.sub,
        ast.Mult: operator.mul,
        ast.Div: operator.truediv,
        ast.FloorDiv: operator.floordiv,
        ast.Mod: operator.mod,
        ast.Pow: operator.pow,
        ast.LShift: operator.lshift,
        ast.RShift: operator.rshift,
        ast.BitOr: operator.or_,
        ast.BitXor: operator.xor,
        ast.BitAnd: operator.and_,
        ast.MatMult: operator.matmul,
    }

    _UNARY_OPS = {
        ast.UAdd: operator.pos,
        ast.USub: operator.neg,
        ast.Not: operator.not_,
        ast.Invert: operator.invert,
    }

    _CMP_OPS = {
        ast.Eq: operator.eq,
        ast.NotEq: operator.ne,
        ast.Lt: operator.lt,
        ast.LtE: operator.le,
        ast.Gt: operator.gt,
        ast.GtE: operator.ge,
        ast.Is: operator.is_,
        ast.IsNot: operator.is_not,
        ast.In: lambda a, b: a in b,
        ast.NotIn: lambda a, b: a not in b,
    }

    def __init__(self, globals_env: Dict[str, Any], max_ops: int = 200_000) -> None:
        self.globals_env = globals_env
        self.max_ops = max_ops
        self._ops = 0

    def _tick(self) -> None:
        self._ops += 1
        if self._ops > self.max_ops:
            raise RuntimeError("REPL operation budget exceeded.")

    def execute_module(self, code: str, stdout_buf: io.StringIO) -> Optional[Any]:
        """Parses and evaluates a code block cleanly, returning trailing Expr value if any."""
        tree = ast.parse(code)
        self._ops = 0

        def _repl_print(*args: Any, sep: str = " ", end: str = "\n", **_kw: Any) -> None:
            stdout_buf.write(sep.join(str(a) for a in args) + end)

        prev_print = self.globals_env.get("print")
        self.globals_env["print"] = _repl_print
        try:
            body = tree.body
            if not body:
                return None
            if isinstance(body[-1], ast.Expr):
                for stmt in body[:-1]:
                    self._exec_stmt(stmt, self.globals_env)
                return self._eval_expr(body[-1].value, self.globals_env)
            for stmt in body:
                self._exec_stmt(stmt, self.globals_env)
            return None
        finally:
            if prev_print is not None:
                self.globals_env["print"] = prev_print

    def _lookup(self, name: str, env: Dict[str, Any]) -> Any:
        if name in env:
            return env[name]
        if name in self.globals_env:
            return self.globals_env[name]
        safe_b = self.globals_env.get("_SAFE_BUILTINS", {})
        if name in safe_b:
            return safe_b[name]
        raise NameError(f"name '{name}' is not defined")

    def _assign_target(self, target: ast.AST, value: Any, env: Dict[str, Any]) -> None:
        if isinstance(target, ast.Name):
            env[target.id] = value
        elif isinstance(target, (ast.Tuple, ast.List)):
            seq = list(value)
            starred_idx = None
            for i, elt in enumerate(target.elts):
                if isinstance(elt, ast.Starred):
                    starred_idx = i
                    break
            if starred_idx is None:
                if len(seq) != len(target.elts):
                    raise ValueError(f"Expected {len(target.elts)} values to unpack, got {len(seq)}.")
                for elt, val in zip(target.elts, seq):
                    self._assign_target(elt, val, env)
            else:
                before = starred_idx
                after = len(target.elts) - starred_idx - 1
                if len(seq) < before + after:
                    raise ValueError("Not enough values to unpack.")
                for i in range(before):
                    self._assign_target(target.elts[i], seq[i], env)
                mid_end = len(seq) - after if after else len(seq)
                self._assign_target(target.elts[starred_idx].value, seq[before:mid_end], env)
                for j in range(after):
                    self._assign_target(target.elts[starred_idx + 1 + j], seq[mid_end + j], env)
        elif isinstance(target, ast.Subscript):
            container = self._eval_expr(target.value, env)
            idx = self._eval_expr(target.slice, env)
            container[idx] = value
        elif isinstance(target, ast.Attribute):
            _check_safe_attr(target.attr)
            obj = self._eval_expr(target.value, env)
            setattr(obj, target.attr, value)
        else:
            raise PermissionError(f"Unsupported assignment target AST node: {type(target).__name__}")

    def _exec_block(self, stmts: List[ast.stmt], env: Dict[str, Any]) -> None:
        for stmt in stmts:
            self._exec_stmt(stmt, env)

    def _exec_stmt(self, stmt: ast.stmt, env: Dict[str, Any]) -> None:
        self._tick()
        if isinstance(stmt, ast.Expr):
            self._eval_expr(stmt.value, env)
        elif isinstance(stmt, ast.Assign):
            val = self._eval_expr(stmt.value, env)
            for tgt in stmt.targets:
                self._assign_target(tgt, val, env)
        elif isinstance(stmt, ast.AugAssign):
            cur = self._eval_expr(stmt.target, env)
            rhs = self._eval_expr(stmt.value, env)
            op_fn = self._BIN_OPS.get(type(stmt.op))
            if op_fn is None:
                raise PermissionError(f"Unsupported AugAssign operator: {type(stmt.op).__name__}")
            self._assign_target(stmt.target, op_fn(cur, rhs), env)
        elif isinstance(stmt, ast.AnnAssign):
            if stmt.value is not None:
                val = self._eval_expr(stmt.value, env)
                self._assign_target(stmt.target, val, env)
        elif isinstance(stmt, ast.Delete):
            for tgt in stmt.targets:
                if isinstance(tgt, ast.Name):
                    env.pop(tgt.id, None)
                elif isinstance(tgt, ast.Subscript):
                    container = self._eval_expr(tgt.value, env)
                    idx = self._eval_expr(tgt.slice, env)
                    del container[idx]
                else:
                    raise PermissionError(f"Unsupported del target: {type(tgt).__name__}")
        elif isinstance(stmt, ast.Pass):
            return
        elif isinstance(stmt, ast.Break):
            raise _LoopBreak()
        elif isinstance(stmt, ast.Continue):
            raise _LoopContinue()
        elif isinstance(stmt, ast.Return):
            val = self._eval_expr(stmt.value, env) if stmt.value is not None else None
            raise _FuncReturn(val)
        elif isinstance(stmt, ast.Raise):
            if stmt.exc is None:
                raise
            exc_val = self._eval_expr(stmt.exc, env)
            raise exc_val
        elif isinstance(stmt, ast.Assert):
            cond = self._eval_expr(stmt.test, env)
            if not cond:
                msg = self._eval_expr(stmt.msg, env) if stmt.msg is not None else "Assertion failed"
                raise AssertionError(msg)
        elif isinstance(stmt, ast.If):
            if self._eval_expr(stmt.test, env):
                self._exec_block(stmt.body, env)
            else:
                self._exec_block(stmt.orelse, env)
        elif isinstance(stmt, ast.For):
            iterable = self._eval_expr(stmt.iter, env)
            completed_cleanly = True
            for item in iterable:
                self._tick()
                self._assign_target(stmt.target, item, env)
                try:
                    self._exec_block(stmt.body, env)
                except _LoopContinue:
                    continue
                except _LoopBreak:
                    completed_cleanly = False
                    break
            if completed_cleanly:
                self._exec_block(stmt.orelse, env)
        elif isinstance(stmt, ast.While):
            completed_cleanly = True
            while self._eval_expr(stmt.test, env):
                self._tick()
                try:
                    self._exec_block(stmt.body, env)
                except _LoopContinue:
                    continue
                except _LoopBreak:
                    completed_cleanly = False
                    break
            if completed_cleanly:
                self._exec_block(stmt.orelse, env)
        elif isinstance(stmt, ast.Try):
            handled = False
            try:
                self._exec_block(stmt.body, env)
            except (_LoopBreak, _LoopContinue, _FuncReturn, FinalAnswerException):
                raise
            except Exception as exc:
                for h in stmt.handlers:
                    matches = False
                    if h.type is None:
                        matches = True
                    else:
                        exc_t = self._eval_expr(h.type, env)
                        matches = isinstance(exc, exc_t)
                    if matches:
                        handled = True
                        if h.name:
                            env[h.name] = exc
                        try:
                            self._exec_block(h.body, env)
                        finally:
                            if h.name:
                                env.pop(h.name, None)
                        break
                if not handled:
                    raise
            else:
                self._exec_block(stmt.orelse, env)
            finally:
                self._exec_block(stmt.finalbody, env)
        elif isinstance(stmt, ast.With):
            managers: List[Any] = []
            try:
                for item in stmt.items:
                    ctx = self._eval_expr(item.context_expr, env)
                    entered = ctx.__enter__()
                    managers.append(ctx)
                    if item.optional_vars is not None:
                        self._assign_target(item.optional_vars, entered, env)
                self._exec_block(stmt.body, env)
            except BaseException as exc:
                suppressed = False
                for ctx in reversed(managers):
                    if ctx.__exit__(type(exc), exc, exc.__traceback__):
                        suppressed = True
                if not suppressed:
                    raise
            else:
                for ctx in reversed(managers):
                    ctx.__exit__(None, None, None)
        elif isinstance(stmt, ast.FunctionDef):
            evaluator = self
            closure_env = env

            def _user_fn(*args: Any, **kwargs: Any) -> Any:
                local_env = dict(closure_env)
                pos_args = [a.arg for a in stmt.args.posonlyargs] + [a.arg for a in stmt.args.args]
                defaults = list(stmt.args.defaults)
                default_offset = len(pos_args) - len(defaults)
                for idx, arg_name in enumerate(pos_args):
                    if idx < len(args):
                        local_env[arg_name] = args[idx]
                    elif arg_name in kwargs:
                        local_env[arg_name] = kwargs.pop(arg_name)
                    elif idx >= default_offset:
                        local_env[arg_name] = evaluator._eval_expr(defaults[idx - default_offset], closure_env)
                    else:
                        raise TypeError(f"{stmt.name}() missing required argument: '{arg_name}'")
                if stmt.args.vararg:
                    local_env[stmt.args.vararg.arg] = args[len(pos_args):]
                for kw_arg, kw_def in zip(stmt.args.kwonlyargs, stmt.args.kw_defaults):
                    if kw_arg.arg in kwargs:
                        local_env[kw_arg.arg] = kwargs.pop(kw_arg.arg)
                    elif kw_def is not None:
                        local_env[kw_arg.arg] = evaluator._eval_expr(kw_def, closure_env)
                    else:
                        raise TypeError(f"{stmt.name}() missing required keyword argument: '{kw_arg.arg}'")
                if stmt.args.kwarg:
                    local_env[stmt.args.kwarg.arg] = kwargs
                try:
                    evaluator._exec_block(stmt.body, local_env)
                except _FuncReturn as ret:
                    return ret.value
                return None

            env[stmt.name] = _user_fn
        elif isinstance(stmt, ast.Import):
            safe_mods = _get_safe_repl_modules()
            for alias in stmt.names:
                top_name = alias.name.split(".", 1)[0]
                if top_name not in safe_mods:
                    raise PermissionError(f"Module '{alias.name}' is blocked in RLM REPL sandbox.")
                bound_name = alias.asname or top_name
                env[bound_name] = safe_mods[top_name]
        elif isinstance(stmt, ast.ImportFrom):
            safe_mods = _get_safe_repl_modules()
            mod_name = (stmt.module or "").split(".", 1)[0]
            if mod_name not in safe_mods:
                raise PermissionError(f"Module '{stmt.module}' is blocked in RLM REPL sandbox.")
            mod_obj = safe_mods[mod_name]
            for alias in stmt.names:
                if alias.name == "*":
                    raise PermissionError("Wildcard imports are forbidden in RLM REPL sandbox.")
                _check_safe_attr(alias.name)
                env[alias.asname or alias.name] = getattr(mod_obj, alias.name)
        else:
            raise PermissionError(f"Unsupported statement AST node '{type(stmt).__name__}' in RLM REPL.")

    def _eval_expr(self, node: ast.AST, env: Dict[str, Any]) -> Any:
        self._tick()
        if isinstance(node, ast.Constant):
            return node.value
        if isinstance(node, ast.Name):
            return self._lookup(node.id, env)
        if isinstance(node, ast.JoinedStr):
            parts = [str(self._eval_expr(v, env)) for v in node.values]
            return "".join(parts)
        if isinstance(node, ast.FormattedValue):
            val = self._eval_expr(node.value, env)
            if node.conversion == 114:
                val = repr(val)
            elif node.conversion == 115:
                val = str(val)
            elif node.conversion == 97:
                val = ascii(val)
            if node.format_spec is not None:
                spec = str(self._eval_expr(node.format_spec, env))
                return format(val, spec)
            return str(val)
        if isinstance(node, ast.BinOp):
            fn = self._BIN_OPS.get(type(node.op))
            if fn is None:
                raise PermissionError(f"Unsupported binary operator: {type(node.op).__name__}")
            return fn(self._eval_expr(node.left, env), self._eval_expr(node.right, env))
        if isinstance(node, ast.UnaryOp):
            fn = self._UNARY_OPS.get(type(node.op))
            if fn is None:
                raise PermissionError(f"Unsupported unary operator: {type(node.op).__name__}")
            return fn(self._eval_expr(node.operand, env))
        if isinstance(node, ast.BoolOp):
            if isinstance(node.op, ast.And):
                res: Any = True
                for val_node in node.values:
                    res = self._eval_expr(val_node, env)
                    if not res:
                        return res
                return res
            res = False
            for val_node in node.values:
                res = self._eval_expr(val_node, env)
                if res:
                    return res
            return res
        if isinstance(node, ast.Compare):
            left = self._eval_expr(node.left, env)
            for op, comp in zip(node.ops, node.comparators):
                fn = self._CMP_OPS.get(type(op))
                if fn is None:
                    raise PermissionError(f"Unsupported comparison operator: {type(op).__name__}")
                right = self._eval_expr(comp, env)
                if not fn(left, right):
                    return False
                left = right
            return True
        if isinstance(node, ast.IfExp):
            return self._eval_expr(node.body, env) if self._eval_expr(node.test, env) else self._eval_expr(node.orelse, env)
        if isinstance(node, ast.NamedExpr):
            val = self._eval_expr(node.value, env)
            self._assign_target(node.target, val, env)
            return val
        if isinstance(node, ast.Attribute):
            _check_safe_attr(node.attr)
            obj = self._eval_expr(node.value, env)
            return getattr(obj, node.attr)
        if isinstance(node, ast.Subscript):
            container = self._eval_expr(node.value, env)
            idx = self._eval_expr(node.slice, env)
            return container[idx]
        if isinstance(node, ast.Slice):
            lo = self._eval_expr(node.lower, env) if node.lower is not None else None
            hi = self._eval_expr(node.upper, env) if node.upper is not None else None
            st = self._eval_expr(node.step, env) if node.step is not None else None
            return slice(lo, hi, st)
        if isinstance(node, ast.List):
            out: List[Any] = []
            for elt in node.elts:
                if isinstance(elt, ast.Starred):
                    out.extend(self._eval_expr(elt.value, env))
                else:
                    out.append(self._eval_expr(elt, env))
            return out
        if isinstance(node, ast.Tuple):
            out_t: List[Any] = []
            for elt in node.elts:
                if isinstance(elt, ast.Starred):
                    out_t.extend(self._eval_expr(elt.value, env))
                else:
                    out_t.append(self._eval_expr(elt, env))
            return tuple(out_t)
        if isinstance(node, ast.Set):
            return {self._eval_expr(elt, env) for elt in node.elts}
        if isinstance(node, ast.Dict):
            d_out: Dict[Any, Any] = {}
            for k_node, v_node in zip(node.keys, node.values):
                if k_node is None:
                    d_out.update(self._eval_expr(v_node, env))
                else:
                    d_out[self._eval_expr(k_node, env)] = self._eval_expr(v_node, env)
            return d_out
        if isinstance(node, ast.ListComp):
            return list(self._eval_comp(node.elt, node.generators, 0, env))
        if isinstance(node, ast.SetComp):
            return set(self._eval_comp(node.elt, node.generators, 0, env))
        if isinstance(node, ast.GeneratorExp):
            return list(self._eval_comp(node.elt, node.generators, 0, env))
        if isinstance(node, ast.DictComp):
            return dict(self._eval_dictcomp(node.key, node.value, node.generators, 0, env))
        if isinstance(node, ast.Lambda):
            evaluator = self
            closure_env = env
            pos_names = [a.arg for a in node.args.posonlyargs] + [a.arg for a in node.args.args]
            defaults = list(node.args.defaults)
            def_off = len(pos_names) - len(defaults)

            def _lam(*args: Any, **kwargs: Any) -> Any:
                local_env = dict(closure_env)
                for idx, arg_name in enumerate(pos_names):
                    if idx < len(args):
                        local_env[arg_name] = args[idx]
                    elif arg_name in kwargs:
                        local_env[arg_name] = kwargs.pop(arg_name)
                    elif idx >= def_off:
                        local_env[arg_name] = evaluator._eval_expr(defaults[idx - def_off], closure_env)
                    else:
                        raise TypeError(f"lambda missing required argument '{arg_name}'")
                return evaluator._eval_expr(node.body, local_env)

            return _lam
        if isinstance(node, ast.Call):
            fn = self._eval_expr(node.func, env)
            pos_args: List[Any] = []
            for a in node.args:
                if isinstance(a, ast.Starred):
                    pos_args.extend(self._eval_expr(a.value, env))
                else:
                    pos_args.append(self._eval_expr(a, env))
            kw_args: Dict[str, Any] = {}
            for kw in node.keywords:
                if kw.arg is None:
                    kw_args.update(self._eval_expr(kw.value, env))
                else:
                    kw_args[kw.arg] = self._eval_expr(kw.value, env)
            return fn(*pos_args, **kw_args)
        raise PermissionError(f"Unsupported expression AST node '{type(node).__name__}' in RLM REPL.")

    def _eval_comp(
        self,
        elt: ast.AST,
        generators: List[ast.comprehension],
        idx: int,
        env: Dict[str, Any],
    ) -> List[Any]:
        if idx >= len(generators):
            return [self._eval_expr(elt, env)]
        gen = generators[idx]
        iterable = self._eval_expr(gen.iter, env)
        results: List[Any] = []
        for item in iterable:
            comp_env = dict(env)
            self._assign_target(gen.target, item, comp_env)
            if all(self._eval_expr(cond, comp_env) for cond in gen.ifs):
                results.extend(self._eval_comp(elt, generators, idx + 1, comp_env))
        return results

    def _eval_dictcomp(
        self,
        key_node: ast.AST,
        val_node: ast.AST,
        generators: List[ast.comprehension],
        idx: int,
        env: Dict[str, Any],
    ) -> List[Tuple[Any, Any]]:
        if idx >= len(generators):
            return [(self._eval_expr(key_node, env), self._eval_expr(val_node, env))]
        gen = generators[idx]
        iterable = self._eval_expr(gen.iter, env)
        results: List[Tuple[Any, Any]] = []
        for item in iterable:
            comp_env = dict(env)
            self._assign_target(gen.target, item, comp_env)
            if all(self._eval_expr(cond, comp_env) for cond in gen.ifs):
                results.extend(self._eval_dictcomp(key_node, val_node, generators, idx + 1, comp_env))
        return results


class NativeRLMRunner:
    """
    Full native implementation of the MIT CSAIL Recursive Language Model (RLM).
    Executes a multi-turn REPL loop:
    1. Shows Root LM context metadata and tool signatures (without dumping massive context into prompt).
    2. Executes generated Python/REPL blocks in a persistent or ephemeral namespace.
    3. Exposes llm_query and llm_query_batched for recursive sub-queries.
    4. Confines subprocesses in Win32 Job Objects.
    5. Performs history compaction when accumulated trajectory exceeds 24,000 characters.
    """

    def __init__(
        self,
        workspace_root: Union[str, Path],
        staging_dir: Optional[Union[str, Path]] = None,
        base_url: str = "http://127.0.0.1:11434/v1",
        root_model: str = "qwen2.5:7b",
        sub_model: Optional[str] = None,
        api_key: Optional[str] = None,
        max_iterations: int = 15,
        persistent: bool = False,
        compaction: bool = True,
        logger: Optional[ModelFusionRLMLogger] = None,
        sandbox_mode: str = "job",
    ) -> None:
        self.workspace_root = normalize_workspace_path(workspace_root)
        self.run_id = f"rlm_{int(time.time() * 1000)}"
        self.staging_dir = Path(staging_dir or (self.workspace_root / ".rlm_logs" / "staging" / self.run_id)).resolve()
        self.base_url = base_url
        self.root_model = root_model
        self.sub_model = sub_model or root_model
        self.api_key = api_key or os.getenv("OPENAI_API_KEY")
        self.max_iterations = max_iterations
        self.persistent = persistent
        self.compaction = compaction
        self.sandbox_mode = sandbox_mode
        self.rlm_logger = logger or ModelFusionRLMLogger(self.workspace_root, self.run_id)

        self.repl_globals: Dict[str, Any] = {}
        self.cancel_event = threading.Event()
        self.job_manager = JobManager()
        self.turn_count: int = 0
        self.subcall_count: int = 0
        self.current_step: int = 0

        self._init_repl_environment()

    def _init_repl_environment(self) -> None:
        """Initializes or resets REPL globals dictionary with safe builtins and workspace-confined tools."""
        self.staging_dir.mkdir(parents=True, exist_ok=True)
        import builtins as _py_builtins

        safe_builtins: Dict[str, Any] = {
            name: getattr(_py_builtins, name)
            for name in _ALLOWED_REPL_BUILTIN_CALLABLES
            if hasattr(_py_builtins, name)
        }
        safe_builtins["True"] = True
        safe_builtins["False"] = False
        safe_builtins["None"] = None

        self.repl_globals = {
            "__name__": "__repl__",
            "_SAFE_BUILTINS": safe_builtins,
            "WORKSPACE": self.workspace_root,
            "STAGING_DIR": self.staging_dir,
            "_RUN_ID": self.run_id,
            "STAGED_PATCHES": [],
            "Path": Path,
        }

        runner_ref = self

        def _FINAL(answer: Any) -> None:
            raise FinalAnswerException(answer)

        def _FINAL_VAR(var_name: str) -> None:
            if var_name not in runner_ref.repl_globals:
                raise NameError(f"FINAL_VAR: Variable '{var_name}' not defined in REPL scope.")
            raise FinalAnswerException(runner_ref.repl_globals[var_name])

        subcall_lock = threading.Lock()

        def _subcall_lm(prompt: str, model: Optional[str] = None) -> str:
            if runner_ref.cancel_event.is_set():
                raise InterruptedError("Cancelled by user request.")
            clean_prompt = str(prompt) if not isinstance(prompt, str) else prompt
            clean_prompt = clean_prompt.replace("\x00", "")
            raw_model = model if model is not None else runner_ref.sub_model
            if not isinstance(raw_model, str) or any(ch in raw_model for ch in ("\r", "\n", "\x00")):
                raise ValueError("Invalid sub-model identifier.")
            res = call_chat_completions(
                runner_ref.base_url,
                raw_model.strip(),
                [{"role": "user", "content": clean_prompt}],
                api_key=runner_ref.api_key,
                cancel_event=runner_ref.cancel_event,
            )
            with subcall_lock:
                runner_ref.subcall_count += 1
            return res

        def _subcall_lm_batch(prompts: List[str], max_concurrency: int = 4) -> List[str]:
            if runner_ref.cancel_event.is_set():
                raise InterruptedError("Cancelled by user request.")
            prompt_list = [str(p).replace("\x00", "") for p in prompts[:64]]
            concurrency = max(1, min(int(max_concurrency), 8))
            sem = threading.Semaphore(concurrency)
            t0 = time.time()
            results: List[Tuple[int, str, int]] = []
            lock = threading.Lock()
            target_model = runner_ref.sub_model

            def _worker(idx: int, q: str) -> None:
                if runner_ref.cancel_event.is_set():
                    return
                with sem:
                    w_t0 = time.time()
                    ans = _subcall_lm(q)
                    w_ms = int(round((time.time() - w_t0) * 1000))
                    with lock:
                        results.append((idx, ans, w_ms))

            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                futures = [pool.submit(_worker, i, p) for i, p in enumerate(prompt_list)]
                for f in as_completed(futures):
                    f.result()

            results.sort(key=lambda x: x[0])
            batch_ms = int(round((time.time() - t0) * 1000))

            subcalls_info = [
                {
                    "index": idx,
                    "prompt_preview": prompt_list[idx][:200],
                    "response_preview": ans[:200],
                    "duration_ms": ms,
                    "model": target_model,
                }
                for idx, ans, ms in results
            ]
            runner_ref.rlm_logger.log(
                "subcall_batch",
                data={"total_queries": len(prompt_list), "duration_sec": batch_ms / 1000.0},
                step=runner_ref.current_step,
                depth=1,
                subcalls=subcalls_info,
                duration_ms=batch_ms,
            )
            return [r[1] for r in results]

        def _wrapped_read_file_range(rel_path: str, start_line: int = 1, end_line: int = 200) -> str:
            return pure_read_file_range(runner_ref.workspace_root, rel_path, start_line=start_line, end_line=end_line)

        def _wrapped_list_workspace_files(subdir: str = ".", pattern: str = "*", max_results: int = 200) -> List[str]:
            return pure_list_workspace_files(runner_ref.workspace_root, subdir=subdir, pattern=pattern, max_results=max_results)

        def _wrapped_search_codebase(pattern: str, glob_filter: str = "*", max_count: int = 50) -> str:
            return pure_search_codebase(runner_ref.workspace_root, pattern=pattern, glob_filter=glob_filter, max_count=max_count)

        self.repl_globals["FINAL"] = _FINAL
        self.repl_globals["FINAL_VAR"] = _FINAL_VAR
        self.repl_globals["llm_query"] = _subcall_lm
        self.repl_globals["llm_query_batched"] = _subcall_lm_batch
        self.repl_globals["read_file_range"] = _wrapped_read_file_range
        self.repl_globals["list_workspace_files"] = _wrapped_list_workspace_files
        self.repl_globals["search_codebase"] = _wrapped_search_codebase

        def _wrapped_run_build_check(command: Union[str, List[str]], timeout_sec: int = 60) -> Dict[str, Any]:
            return pure_run_build_check(
                runner_ref.workspace_root,
                command,
                timeout_sec=timeout_sec,
                job_manager=runner_ref.job_manager,
            )

        def _wrapped_stage_file_edit(rel_path: str, new_content: str, summary: str = "") -> Dict[str, Any]:
            staged = runner_ref.repl_globals.setdefault("STAGED_PATCHES", [])
            meta = pure_stage_file_edit(
                runner_ref.workspace_root,
                runner_ref.staging_dir,
                staged,
                rel_path,
                new_content,
                summary=summary,
            )
            runner_ref.rlm_logger.log(
                "patch_staged",
                data={"rel_path": meta["rel_path"], "summary": summary},
                step=runner_ref.current_step,
                depth=0,
                patch=meta,
            )
            return meta

        self.repl_globals["run_build_check"] = _wrapped_run_build_check
        self.repl_globals["stage_file_edit"] = _wrapped_stage_file_edit

    def reset(self) -> None:
        """Clears state and reinitializes REPL environment."""
        self.job_manager.terminate_all()
        self.cancel_event.clear()
        self.subcall_count = 0
        self.turn_count = 0
        self.current_step = 0
        self._init_repl_environment()

    def cancel(self) -> int:
        """Sets cancellation event and kills all active Win32 Job Objects immediately."""
        self.cancel_event.set()
        return self.job_manager.terminate_all()

    def _compact_history(self, messages: List[Dict[str, str]]) -> List[Dict[str, str]]:
        """Compacts older REPL conversation turns into a succinct summary to keep prompt tokens bounded."""
        if len(messages) <= 4:
            return messages

        self.rlm_logger.log("compaction", step=self.current_step, depth=0)
        system_msg = messages[0]
        recent_turns = messages[-3:]
        older_turns = messages[1:-3]

        summary_parts = []
        for turn in older_turns:
            role = turn["role"]
            content = turn["content"]
            summary_parts.append(f"[{role}]: {content[:300]}...")

        compacted_turn = {
            "role": "user",
            "content": (
                "[Compacted History Summary]\nEarlier REPL exploration and tool execution summary:\n"
                + "\n".join(summary_parts)
            ),
        }
        return [system_msg, compacted_turn] + recent_turns

    def run(
        self,
        task_prompt: str,
        context_payload: Optional[Union[str, Dict[str, Any], List[Any]]] = None,
        custom_system_prompt: Optional[str] = None,
    ) -> Dict[str, Any]:
        """
        Executes the RLM root planning and code execution loop.
        """
        start_time = time.time()
        self.cancel_event.clear()
        self.subcall_count = 0
        self.turn_count += 1

        # Isolate staging directory per run
        self.staging_dir = (self.workspace_root / ".rlm_logs" / "staging" / self.run_id).resolve()
        self.staging_dir.mkdir(parents=True, exist_ok=True)

        # Update context in REPL globals
        if not self.persistent:
            self._init_repl_environment()

        context_val = context_payload if context_payload is not None else ""
        self.repl_globals["context"] = context_val
        self.repl_globals[f"context_{self.turn_count}"] = context_val
        self.repl_globals["STAGED_PATCHES"] = []

        trajectory_steps: List[Dict[str, Any]] = []

        # Metadata for prompt
        ctx_type = type(context_val).__name__
        ctx_len = len(context_val) if hasattr(context_val, "__len__") else 0
        ctx_meta = f"type={ctx_type}, length={ctx_len}"
        if isinstance(context_val, dict):
            ctx_meta += f", keys={list(context_val.keys())[:10]}"

        system_prompt = custom_system_prompt or (
            "You are an expert AI software engineer operating inside an interactive Python REPL sandbox.\n"
            "You have access to a large context object in the variable `context` (" f"{ctx_meta}" ").\n"
            "You can interact with the workspace and inspect `context` using Python code blocks.\n\n"
            "Available tools in your REPL:\n"
            "- read_file_range(rel_path: str, start_line: int = 1, end_line: int = 200) -> str\n"
            "- list_workspace_files(subdir: str = '.', pattern: str = '*', max_results: int = 200) -> list[str]\n"
            "- search_codebase(pattern: str, glob_filter: str = '*', max_count: int = 50) -> str\n"
            "- run_build_check(command: str | list[str], timeout_sec: int = 60) -> dict\n"
            "- stage_file_edit(rel_path: str, new_content: str, summary: str = '') -> dict\n"
            "- llm_query(prompt: str, model: str = None) -> str\n"
            "- llm_query_batched(prompts: list[str], max_concurrency: int = 4) -> list[str]\n"
            "- FINAL(answer: Any) -> Conclude and return final answer\n"
            "- FINAL_VAR(var_name: str) -> Conclude and return variable value\n\n"
            "Rules:\n"
            "1. Output Python code inside ```python ... ``` to explore or verify.\n"
            "2. When your analysis or patch is complete, call FINAL(answer) or output FINAL(answer).\n"
            "3. If no code execution is required, return your clear final answer directly."
        )

        user_content = (
            f"Task: {task_prompt}\n\n"
            f"Context Summary: {ctx_meta}\n"
            "Begin by inspecting `context` or the codebase, or provide your direct solution."
        )

        messages = [
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_content},
        ]

        final_answer: Optional[Any] = None
        iterations = 0

        self.rlm_logger.log("iteration_start", step=1, depth=0, data={"task": task_prompt, "root_model": self.root_model})

        for it in range(1, self.max_iterations + 1):
            self.current_step = it
            if self.cancel_event.is_set():
                elapsed_ms = int(round((time.time() - start_time) * 1000))
                self.rlm_logger.log("cancelled", step=it, depth=0, duration_ms=elapsed_ms)
                return {
                    "ok": False,
                    "cancelled": True,
                    "run_id": self.run_id,
                    "error": "Cancelled by user request.",
                    "engine": "native_rlm",
                    "rlms_installed": _HAS_RLMS,
                    "sandbox_mode": self.sandbox_mode,
                    "root_model": self.root_model,
                    "sub_model": self.sub_model,
                    "iterations": it,
                    "subcall_count": self.subcall_count,
                    "duration_ms": elapsed_ms,
                    "execution_time_sec": round(time.time() - start_time, 3),
                    "log_file": str(self.rlm_logger.log_file),
                    "trajectory": trajectory_steps,
                    "staged_patches": self.repl_globals.get("STAGED_PATCHES", []),
                }

            iterations = it
            if it > 1:
                self.rlm_logger.log("iteration_start", step=it, depth=0)

            # Check history size and compact if needed
            total_chars = sum(len(m["content"]) for m in messages)
            if self.compaction and total_chars > 24000:
                messages = self._compact_history(messages)

            # Call Root LM
            try:
                response = call_chat_completions(
                    self.base_url,
                    self.root_model,
                    messages,
                    api_key=self.api_key,
                    cancel_event=self.cancel_event,
                )
            except Exception as e:
                self.rlm_logger.log("error", step=it, depth=0, data={"error": str(e)})
                elapsed_ms = int(round((time.time() - start_time) * 1000))
                return {
                    "ok": False,
                    "error": f"Root LLM query failed: {e}",
                    "run_id": self.run_id,
                    "engine": "native_rlm",
                    "rlms_installed": _HAS_RLMS,
                    "sandbox_mode": self.sandbox_mode,
                    "root_model": self.root_model,
                    "sub_model": self.sub_model,
                    "iterations": it,
                    "subcall_count": self.subcall_count,
                    "duration_ms": elapsed_ms,
                    "execution_time_sec": round(time.time() - start_time, 3),
                    "log_file": str(self.rlm_logger.log_file),
                    "trajectory": trajectory_steps,
                    "staged_patches": self.repl_globals.get("STAGED_PATCHES", []),
                }

            # Check if text contains FINAL(...) directly
            final_match = re.search(r"FINAL\s*\(([\s\S]*?)\)\s*$", response.strip())
            if final_match and "```python" not in response and "```repl" not in response:
                final_answer = final_match.group(1).strip()
                messages.append({"role": "assistant", "content": response})
                break

            # Extract python code blocks
            code_blocks = re.findall(r"```(?:python|repl)\s*\n([\s\S]*?)```", response)
            if not code_blocks:
                # Direct answer from LM without code block
                final_answer = response.strip()
                messages.append({"role": "assistant", "content": response})
                break

            # Execute code blocks sequentially
            combined_code = "\n".join(code_blocks)
            messages.append({"role": "assistant", "content": response})

            # Evaluate code blocks via isolated AST interpreter without touching global sys.stdout
            captured_out = io.StringIO()
            caught_final = False
            exec_error = None
            step_t0 = time.time()
            try:
                evaluator = SafeReplAstEvaluator(self.repl_globals)
                val = evaluator.execute_module(combined_code, captured_out)
                if val is not None:
                    captured_out.write((val if isinstance(val, str) else repr(val)) + "\n")
            except FinalAnswerException as fa:
                final_answer = fa.answer
                caught_final = True
            except Exception as ex:
                exec_error = str(ex)

            step_ms = int(round((time.time() - step_t0) * 1000))
            stdout_str = captured_out.getvalue()

            # Emit code_exec event
            self.rlm_logger.log(
                "code_exec",
                step=it,
                depth=0,
                code=combined_code,
                stdout=stdout_str[:4000],
                stderr=exec_error or "",
                duration_ms=step_ms,
            )
            trajectory_steps.append({
                "step": it,
                "depth": 0,
                "code": combined_code,
                "stdout": stdout_str[:4000],
                "stderr": exec_error or "",
                "duration_ms": step_ms,
            })

            feedback_parts = []
            if stdout_str:
                feedback_parts.append(f"[Output]:\n{stdout_str[:6000]}")
            if exec_error:
                feedback_parts.append(f"[Error]:\n{exec_error[:2000]}")
            if not feedback_parts and not caught_final:
                feedback_parts.append("[Success: Code executed cleanly with 0 console output.]")

            feedback_text = "\n\n".join(feedback_parts)

            if caught_final:
                break

            messages.append({
                "role": "user",
                "content": f"{feedback_text}\n\nReview this result and proceed to next step or call FINAL(answer).",
            })

        # Post-loop Final Synthesis Pass (Eliminate bare "Analysis complete.")
        if final_answer is None and not self.cancel_event.is_set():
            messages.append({
                "role": "user",
                "content": "The REPL exploration budget has concluded. Based strictly on the workspace outputs gathered above, provide your complete, clear final answer in Markdown now (do not emit Python code blocks)."
            })
            try:
                synth_resp = call_chat_completions(
                    self.base_url,
                    self.root_model,
                    messages,
                    api_key=self.api_key,
                    cancel_event=self.cancel_event,
                )
                m = re.search(r"FINAL\s*\(([\s\S]*?)\)\s*$", synth_resp.strip())
                if m:
                    final_answer = m.group(1).strip()
                else:
                    final_answer = synth_resp.strip()
            except Exception as se:
                logger.warning("Post-loop final synthesis pass error: %s", se)
                for step in reversed(trajectory_steps):
                    if step.get("stdout") and step["stdout"].strip():
                        final_answer = step["stdout"].strip()
                        break
                if final_answer is None:
                    for msg in reversed(messages):
                        if msg.get("role") == "assistant" and msg.get("content", "").strip():
                            final_answer = msg["content"].strip()
                            break

        total_duration_ms = int(round((time.time() - start_time) * 1000))
        execution_time = round(time.time() - start_time, 3)
        staged_patches = self.repl_globals.get("STAGED_PATCHES", [])

        self.rlm_logger.log(
            "completed",
            step=iterations,
            depth=0,
            duration_ms=total_duration_ms,
            data={"patches_count": len(staged_patches), "subcalls": self.subcall_count},
        )

        return {
            "ok": True,
            "run_id": self.run_id,
            "response": str(final_answer) if final_answer is not None else "Analysis complete.",
            "engine": "native_rlm",
            "rlms_installed": _HAS_RLMS,
            "sandbox_mode": self.sandbox_mode,
            "root_model": self.root_model,
            "sub_model": self.sub_model,
            "iterations": iterations,
            "subcall_count": self.subcall_count,
            "duration_ms": total_duration_ms,
            "execution_time_sec": execution_time,
            "log_file": str(self.rlm_logger.log_file),
            "trajectory": trajectory_steps,
            "staged_patches": staged_patches,
        }


# ---------------------------------------------------------------------------
# Unified RLM Engine
# ---------------------------------------------------------------------------
class UnifiedRLMEngine:
    """
    Coordinates execution across alexzhang13/rlm (Docker/Local) and NativeRLMRunner.
    Ensures safe workspace path resolution and instant job preemption.
    """

    def __init__(
        self,
        workspace_root: Union[str, Path],
        sandbox_mode: str = "job",  # "job" or "docker"
        base_url: str = "http://127.0.0.1:11434/v1",
        root_model: str = "qwen2.5:7b",
        sub_model: Optional[str] = None,
        force_native: bool = False,
        persistent: bool = False,
    ) -> None:
        self.workspace_root = normalize_workspace_path(workspace_root)
        self.sandbox_mode = sandbox_mode
        self.base_url = base_url
        self.root_model = root_model
        self.sub_model = sub_model or root_model
        self.force_native = force_native
        self.persistent = persistent
        self.native_runner = NativeRLMRunner(
            workspace_root=self.workspace_root,
            base_url=self.base_url,
            root_model=self.root_model,
            sub_model=self.sub_model,
            persistent=self.persistent,
            sandbox_mode=self.sandbox_mode,
        )

    def cancel(self) -> int:
        return self.native_runner.cancel()

    def reset(self) -> None:
        self.native_runner.reset()

    @staticmethod
    def _is_docker_available() -> bool:
        try:
            res = subprocess.run(
                ["docker", "info"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=1.0,
                shell=False,
            )
            return res.returncode == 0
        except Exception:
            return False

    def complete(
        self,
        task_prompt: str,
        context_payload: Optional[Union[str, Dict[str, Any], List[Any]]] = None,
        run_id: Optional[str] = None,
        custom_system_prompt: Optional[str] = None,
        event_callback: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> Dict[str, Any]:
        """Executes RLM completion using Docker RLM, Local RLM, or NativeRLMRunner."""
        t0 = time.time()
        effective_run_id = run_id or f"run_{int(time.time() * 1000)}"
        self.native_runner.run_id = effective_run_id
        self.native_runner.sandbox_mode = self.sandbox_mode
        self.native_runner.rlm_logger = ModelFusionRLMLogger(
            self.workspace_root,
            effective_run_id,
            event_callback=event_callback,
        )

        # Check if alexzhang13/rlm with Docker should be invoked
        if not self.force_native and _HAS_RLMS and self.sandbox_mode == "docker":
            if self._is_docker_available():
                try:
                    staging_dir = self.workspace_root / ".rlm_logs" / "staging" / effective_run_id
                    staging_dir.mkdir(parents=True, exist_ok=True)
                    setup_code = make_ide_tools_script("/workspace", "/patch_out", effective_run_id)
                    docker_img = os.getenv("RLM_DOCKER_IMAGE", "python:3.11-slim")
                    api_key = os.getenv("RLM_API_KEY", "ollama")

                    rlm_inst = RLM(
                        backend="openai",
                        backend_kwargs={
                            "model_name": self.root_model,
                            "base_url": self.base_url,
                            "api_key": api_key,
                        },
                        environment="docker",
                        environment_kwargs={
                            "image": docker_img,
                            "volumes": {
                                str(self.workspace_root): {"bind": "/workspace", "mode": "ro"},
                                str(staging_dir): {"bind": "/patch_out", "mode": "rw"},
                            },
                            "working_dir": "/workspace",
                            "setup_code": setup_code,
                        },
                        other_backends=["openai"],
                        other_backend_kwargs=[{
                            "model_name": self.sub_model,
                            "base_url": os.getenv("RLM_SUB_BASE_URL", self.base_url),
                            "api_key": api_key,
                        }],
                        persistent=self.persistent,
                        compaction=True,
                    )
                    res = rlm_inst.completion(prompt=context_payload or "", root_prompt=task_prompt)

                    # Read back manifest from staging directory if patches were staged
                    staged_patches = []
                    manifest_file = staging_dir / "patches_manifest.json"
                    if manifest_file.is_file():
                        try:
                            staged_patches = json.loads(manifest_file.read_text(encoding="utf-8"))
                        except Exception:
                            pass

                    dur_ms = int(round((time.time() - t0) * 1000))
                    return {
                        "ok": True,
                        "run_id": effective_run_id,
                        "response": getattr(res, "response", str(res)),
                        "engine": "rlms",
                        "rlms_installed": True,
                        "sandbox_mode": "docker",
                        "root_model": self.root_model,
                        "sub_model": self.sub_model,
                        "iterations": 1,
                        "subcall_count": 0,
                        "duration_ms": dur_ms,
                        "execution_time_sec": round(time.time() - t0, 3),
                        "log_file": str(self.workspace_root / ".rlm_logs" / f"{effective_run_id}.jsonl"),
                        "trajectory": [],
                        "staged_patches": staged_patches,
                    }
                except Exception as e:
                    logger.warning("Docker RLM execution failed, falling back to NativeRLMRunner: %s", e)

        # Default fast & robust NativeRLMRunner
        return self.native_runner.run(
            task_prompt=task_prompt,
            context_payload=context_payload,
            custom_system_prompt=custom_system_prompt,
        )
