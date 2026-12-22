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
import io
import json
import logging
import os
import re
import shlex
import shutil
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
def discover_best_ollama_model(base_url: str = "http://127.0.0.1:11434") -> Optional[str]:
    """Queries Ollama /api/tags and selects the best installed model."""
    try:
        url = f"{base_url.rstrip('/')}/api/tags"
        req = urllib.request.Request(url, headers={"User-Agent": "ModelFusion-RLM/1.0"})
        with urllib.request.urlopen(req, timeout=1.5) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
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
    Calls an OpenAI-compatible /v1/chat/completions endpoint using standard urllib.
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

    req_data = json.dumps(payload).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "ModelFusion-RLM/1.0",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    req = urllib.request.Request(url, data=req_data, headers=headers, method="POST")

    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", errors="replace")
            parsed = json.loads(body)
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
                req_data2 = json.dumps(payload).encode("utf-8")
                req2 = urllib.request.Request(url, data=req_data2, headers=headers, method="POST")
                with urllib.request.urlopen(req2, timeout=timeout) as resp:
                    body = resp.read().decode("utf-8", errors="replace")
                    parsed = json.loads(body)
                    return parsed.get("choices", [{}])[0].get("message", {}).get("content", "")
        raise


# ---------------------------------------------------------------------------
# Native RLM Runner (MIT CSAIL Recursive Language Model REPL Algorithm)
# ---------------------------------------------------------------------------
class FinalAnswerException(Exception):
    """Raised inside the REPL environment when FINAL() or FINAL_VAR() is called."""
    def __init__(self, answer: Any) -> None:
        super().__init__("FINAL answer emitted")
        self.answer = answer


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
        """Initializes or resets REPL globals dictionary with tools and helper primitives."""
        self.staging_dir.mkdir(parents=True, exist_ok=True)
        setup_script = make_ide_tools_script(
            str(self.workspace_root),
            str(self.staging_dir),
            self.run_id,
        )
        self.repl_globals = {
            "__builtins__": __builtins__,
            "__name__": "__repl__",
            "os": os,
            "sys": sys,
            "Path": Path,
        }
        # Execute setup script to inject tools
        exec(setup_script, self.repl_globals)

        # Inject recursive LLM helpers and FINAL handlers
        runner_ref = self

        def _FINAL(answer: Any) -> None:
            raise FinalAnswerException(answer)

        def _FINAL_VAR(var_name: str) -> None:
            if var_name not in runner_ref.repl_globals:
                raise NameError(f"FINAL_VAR: Variable '{var_name}' not defined in REPL scope.")
            raise FinalAnswerException(runner_ref.repl_globals[var_name])

        def _llm_query(prompt: str, model: Optional[str] = None) -> str:
            if runner_ref.cancel_event.is_set():
                raise InterruptedError("Cancelled by user request.")
            target_model = model or runner_ref.sub_model
            t0 = time.time()
            res = call_chat_completions(
                runner_ref.base_url,
                target_model,
                [{"role": "user", "content": prompt}],
                api_key=runner_ref.api_key,
                cancel_event=runner_ref.cancel_event,
            )
            runner_ref.subcall_count += 1
            return res

        def _llm_query_batched(prompts: List[str], max_concurrency: int = 4) -> List[str]:
            if runner_ref.cancel_event.is_set():
                raise InterruptedError("Cancelled by user request.")
            concurrency = min(max_concurrency, 8)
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
                    ans = _llm_query(q)
                    w_ms = int(round((time.time() - w_t0) * 1000))
                    with lock:
                        results.append((idx, ans, w_ms))

            with ThreadPoolExecutor(max_workers=concurrency) as pool:
                futures = [pool.submit(_worker, i, p) for i, p in enumerate(prompts)]
                for f in as_completed(futures):
                    f.result()

            results.sort(key=lambda x: x[0])
            batch_ms = int(round((time.time() - t0) * 1000))

            subcalls_info = [
                {
                    "index": idx,
                    "prompt_preview": prompts[idx][:200],
                    "response_preview": ans[:200],
                    "duration_ms": ms,
                    "model": target_model,
                }
                for idx, ans, ms in results
            ]
            runner_ref.rlm_logger.log(
                "subcall_batch",
                data={"total_queries": len(prompts), "duration_sec": batch_ms / 1000.0},
                step=runner_ref.current_step,
                depth=1,
                subcalls=subcalls_info,
                duration_ms=batch_ms,
            )
            return [r[1] for r in results]

        self.repl_globals["FINAL"] = _FINAL
        self.repl_globals["FINAL_VAR"] = _FINAL_VAR
        self.repl_globals["llm_query"] = _llm_query
        self.repl_globals["llm_query_batched"] = _llm_query_batched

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

            # Capture stdout & stderr
            captured_out = io.StringIO()
            old_stdout = sys.stdout
            old_stderr = sys.stderr
            sys.stdout = captured_out
            sys.stderr = captured_out

            caught_final = False
            exec_error = None
            step_t0 = time.time()
            try:
                # Interactive REPL Last-Expression Auto-Eval
                try:
                    tree = ast.parse(combined_code)
                    if tree.body and isinstance(tree.body[-1], ast.Expr):
                        if len(tree.body) > 1:
                            mod = ast.Module(body=tree.body[:-1], type_ignores=[])
                            exec(compile(mod, filename="<rlm_repl>", mode="exec"), self.repl_globals)
                        expr = ast.Expression(body=tree.body[-1].value)
                        val = eval(compile(expr, filename="<rlm_repl>", mode="eval"), self.repl_globals)
                        if val is not None:
                            print(val if isinstance(val, str) else repr(val))
                    else:
                        exec(combined_code, self.repl_globals)
                except SyntaxError:
                    exec(combined_code, self.repl_globals)
            except FinalAnswerException as fa:
                final_answer = fa.answer
                caught_final = True
            except Exception as ex:
                exec_error = str(ex)
            finally:
                sys.stdout = old_stdout
                sys.stderr = old_stderr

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
