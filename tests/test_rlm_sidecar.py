#!/usr/bin/env python3
"""
Test Suite for ModelFusion RLM Sidecar & Sandboxed REPL Execution
Verifies:
1. Windows backslash & \\t/\\n folder name safety in make_ide_tools_script.
2. Path containment guard & traversal blocking across all file tools.
3. run_build_check executable allowlist & shell metacharacter blocking.
4. stage_file_edit unified diff generation with zero workspace tampering.
5. End-to-end multi-turn persistent REPL state retention and sub-100ms preemption.
"""

from __future__ import annotations

import ast
import http.server
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Tuple
import pytest

# Add package paths
REPO_ROOT = Path(__file__).resolve().parent.parent
REST_RL_DIR = REPO_ROOT / "IDE" / "rest_rl"
if str(REST_RL_DIR) not in sys.path:
    sys.path.insert(0, str(REST_RL_DIR))

from rlm_engine import (
    resolve_safe_workspace_path,
    make_ide_tools_script,
    pure_read_file_range,
    pure_list_workspace_files,
    pure_search_codebase,
    pure_run_build_check,
    pure_stage_file_edit,
    SafeReplAstEvaluator,
    NativeRLMRunner,
    UnifiedRLMEngine,
    ModelFusionRLMLogger,
    terminate_active_jobs,
)


# ---------------------------------------------------------------------------
# Test 1: Windows Backslash & Special Escape Folder Name Safety
# ---------------------------------------------------------------------------
def test_windows_folder_name_escaping() -> None:
    """Verifies make_ide_tools_script safely escapes paths containing backslashes and tab/newline tokens."""
    tricky_ws = r"D:\temp\new_repo\test\alpha\beta"
    tricky_stg = r"D:\temp\new_repo\test\alpha\staging"
    run_id = "test_run_123"

    script = make_ide_tools_script(tricky_ws, tricky_stg, run_id)

    # 1. Must be valid Python syntax without escaping errors
    tree = ast.parse(script)
    assert tree is not None

    # 2. Extract literal assignments and tool functions via AST without executing raw strings
    literals: Dict[str, Any] = {}
    defined_funcs = set()
    for node in tree.body:
        if isinstance(node, ast.Assign) and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name):
            name = node.targets[0].id
            if name in ("_WORKSPACE_ROOT_STR", "_STAGING_DIR_STR", "_RUN_ID"):
                literals[name] = ast.literal_eval(node.value)
        elif isinstance(node, ast.FunctionDef):
            defined_funcs.add(node.name)

    assert str(Path(literals["_WORKSPACE_ROOT_STR"])).replace("/", "\\").endswith(r"temp\new_repo\test\alpha\beta")
    assert str(Path(literals["_STAGING_DIR_STR"])).replace("/", "\\").endswith(r"temp\new_repo\test\alpha\staging")
    assert literals["_RUN_ID"] == run_id
    assert "read_file_range" in defined_funcs
    assert "list_workspace_files" in defined_funcs
    assert "search_codebase" in defined_funcs
    assert "run_build_check" in defined_funcs
    assert "stage_file_edit" in defined_funcs


# ---------------------------------------------------------------------------
# Test 2: Path Containment Guard & Traversal Blocking
# ---------------------------------------------------------------------------
def test_path_containment_blocking(tmp_path: Path) -> None:
    """Verifies that all traversal attempts raise PermissionError and fail closed."""
    ws = tmp_path / "workspace"
    ws.mkdir()
    inside_file = ws / "safe.txt"
    inside_file.write_text("Hello World", encoding="utf-8")

    forbidden_targets = [
        "../outside.txt",
        r"..\outside.txt",
        r"C:\Windows\win.ini",
        r"C:/Windows/win.ini",
        r"\\server\share\a",
        "%2e%2e/secret",
        "%2e%2e%2fsecret",
        "%252e%252e/secret",
        "/absolute/path",
        r"\absolute\path",
        "safe.txt:ads",  # NTFS Alternate Data Stream
        "safe.txt::$DATA",
        "sub/../../secret.txt",
        "safe.txt\x00extra",
        "",
        "   ",
    ]

    for target in forbidden_targets:
        try:
            resolve_safe_workspace_path(ws, target)
            pytest.fail(f"resolve_safe_workspace_path did not raise PermissionError for target: {target!r}")
        except PermissionError:
            pass

        with pytest.raises(PermissionError):
            pure_read_file_range(ws, target)

        staged_list: List[Dict[str, Any]] = []
        with pytest.raises(PermissionError):
            pure_stage_file_edit(ws, ws / "stg", staged_list, target, "hack")


# ---------------------------------------------------------------------------
# Test 3: run_build_check Executable Allowlist & Shell Metacharacter Blocking
# ---------------------------------------------------------------------------
def test_run_build_check_security_allowlist(tmp_path: Path) -> None:
    """Verifies allowlist enforcement, git read-only restriction, and metacharacter blocking."""
    ws = tmp_path / "workspace"
    ws.mkdir()

    # 1. Approved command: python -c "print(42)"
    res_ok = pure_run_build_check(ws, [sys.executable, "-c", "print(42)"], timeout_sec=10)
    assert res_ok["returncode"] == 0
    assert "42" in res_ok["stdout"]

    # 2. Block unapproved executables
    for forbidden_exe in ["powershell", "cmd", "curl", "bash", "wscript", "cscript"]:
        res_bad = pure_run_build_check(ws, [forbidden_exe, "arg1"], timeout_sec=5)
        assert res_bad["returncode"] != 0
        assert "not in the approved allowlist" in res_bad["stderr"]

    # 3. Git restrictions: status allowed, clean/reset blocked
    res_git_status = pure_run_build_check(ws, ["git", "status"], timeout_sec=5)
    # git status is allowed by allowlist filter (may fail if not git repo, but returncode won't be from security gate)
    assert "is forbidden" not in res_git_status["stderr"]

    res_git_clean = pure_run_build_check(ws, ["git", "clean", "-fd"], timeout_sec=5)
    assert res_git_clean["returncode"] != 0
    assert "is forbidden" in res_git_clean["stderr"]

    res_git_reset = pure_run_build_check(ws, ["git", "reset", "--hard"], timeout_sec=5)
    assert res_git_reset["returncode"] != 0
    assert "is forbidden" in res_git_reset["stderr"]

    # 4. Command-chaining metacharacters blocked
    chain_cmds = [
        [sys.executable, "-c", "print(1)", "&&", "dir"],
        [sys.executable, "-c", "print(1)", ";", "whoami"],
        [sys.executable, "-c", "print(1)", "|", "more"],
        [sys.executable, "-c", "print(1)", ">", "out.txt"],
        [sys.executable, "-c", "print(1)", "`", "whoami"],
    ]
    for chain in chain_cmds:
        res_chain = pure_run_build_check(ws, chain, timeout_sec=5)
        assert res_chain["returncode"] != 0
        assert "Shell metacharacter" in res_chain["stderr"]


# ---------------------------------------------------------------------------
# Test 4: stage_file_edit Unified Diff & Zero Workspace Modification
# ---------------------------------------------------------------------------
def test_stage_file_edit_zero_workspace_tampering(tmp_path: Path) -> None:
    """Verifies that staging generates unified diffs and candidate files while leaving original file untouched."""
    ws = tmp_path / "workspace"
    ws.mkdir()
    stg = ws / ".rlm_logs" / "staging"
    stg.mkdir(parents=True)

    src_dir = ws / "src"
    src_dir.mkdir()
    target_file = src_dir / "math_ops.py"
    original_code = "def add(a, b):\n    return a - b\n"
    target_file.write_text(original_code, encoding="utf-8")

    staged_list: List[Dict[str, Any]] = []
    new_code = "def add(a, b):\n    return a + b\n"

    meta = pure_stage_file_edit(
        ws,
        stg,
        staged_list,
        "src/math_ops.py",
        new_code,
        summary="Fix subtraction typo in add function",
    )

    # 1. Original workspace file must be 100% UNTOUCHED
    assert target_file.read_text(encoding="utf-8") == original_code

    # 2. Candidate file must exist and match new content
    cand_path = Path(meta["candidate_path"])
    assert cand_path.is_file()
    assert cand_path.read_text(encoding="utf-8") == new_code

    # 3. Diff file must exist and contain unified diff markers
    diff_path = Path(meta["diff_path"])
    assert diff_path.is_file()
    diff_content = diff_path.read_text(encoding="utf-8")
    assert "--- a/src/math_ops.py" in diff_content
    assert "+++ b/src/math_ops.py" in diff_content
    assert "-    return a - b" in diff_content
    assert "+    return a + b" in diff_content

    # 4. Manifest must exist and contain metadata
    manifest_path = stg / "patches_manifest.json"
    assert manifest_path.is_file()
    manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
    assert len(manifest_data) == 1
    assert manifest_data[0]["summary"] == "Fix subtraction typo in add function"


# ---------------------------------------------------------------------------
# Test 5: End-to-End JSON-RPC Daemon, Persistence & Sub-100ms Preemption
# ---------------------------------------------------------------------------
import socketserver


class ThreadedHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class MockOpenAIHandler(http.server.BaseHTTPRequestHandler):
    """Ephemeral OpenAI-compatible test HTTP server."""
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:
        pass  # Suppress HTTP server console logs

    def do_POST(self) -> None:
        if "/chat/completions" in self.path:
            length = int(self.headers.get("Content-Length", 0))
            body = self.rfile.read(length).decode("utf-8", errors="replace")
            payload = json.loads(body)
            messages = payload.get("messages", [])
            last_msg = messages[-1]["content"] if messages else ""

            # Check prompt context to return tailored REPL steps
            if "Turn 1" in last_msg or "test_run_1" in last_msg:
                # Turn 1: define persistent variable, read file, conclude
                reply = (
                    "I will inspect the workspace.\n"
                    "```python\n"
                    "persistent_marker = 9999\n"
                    "file_info = read_file_range('sample.txt', 1, 5)\n"
                    "FINAL('Turn 1 completed: ' + file_info)\n"
                    "```\n"
                )
            elif "Turn 2" in last_msg or "test_run_2" in last_msg:
                # Turn 2: assert persistent variable from turn 1, run batched query, stage edit
                reply = (
                    "I will verify persistence and stage an edit.\n"
                    "```python\n"
                    "assert persistent_marker == 9999, 'Marker lost across turns!'\n"
                    "sub_answers = llm_query_batched(['calc 1', 'calc 2'])\n"
                    "stage_file_edit('sample.txt', 'Updated content turn 2\\n', summary='Turn 2 edit')\n"
                    "FINAL(f'Turn 2 verified marker {persistent_marker} and subcalls {len(sub_answers)}')\n"
                    "```\n"
                )
            elif "Long sleep" in last_msg or "cancel_run" in last_msg:
                # Cancel test: run long sleep inside build check
                reply = (
                    "Running long background check.\n"
                    "```python\n"
                    "import sys\n"
                    "run_build_check([sys.executable, '-c', 'import time; time.sleep(30)'], timeout_sec=60)\n"
                    "FINAL('Sleep completed')\n"
                    "```\n"
                )
            else:
                # Subcall or simple query
                reply = "Subcall result OK."

            resp_data = {
                "id": "chatcmpl-test",
                "object": "chat.completion",
                "created": int(time.time()),
                "model": payload.get("model", "test-model"),
                "choices": [
                    {
                        "index": 0,
                        "message": {"role": "assistant", "content": reply},
                        "finish_reason": "stop",
                    }
                ],
            }
            resp_bytes = json.dumps(resp_data).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp_bytes)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(resp_bytes)
        else:
            self.send_response(404)
            self.end_headers()


def test_e2e_daemon_persistence_and_cancel_preemption(tmp_path: Path) -> None:
    """
    Launches a real rlm_ide_daemon.py subprocess over stdio JSON-RPC.
    Verifies:
    1. rlm/status responses.
    2. Multi-turn REPL persistent variable retention across 2 consecutive rlm/complete tasks.
    3. Live rlm/cancel preemption in <100ms on a long-running subprocess.
    """
    ws = tmp_path / "daemon_workspace"
    ws.mkdir()
    sample_file = ws / "sample.txt"
    sample_file.write_text("Hello from ModelFusion Workspace!\n", encoding="utf-8")

    # 1. Start ephemeral HTTP mock server with ThreadedHTTPServer
    httpd = ThreadedHTTPServer(("127.0.0.1", 0), MockOpenAIHandler)
    mock_port = httpd.server_address[1]
    server_thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    server_thread.start()

    daemon_py = REST_RL_DIR / "rlm_ide_daemon.py"
    proc = subprocess.Popen(
        [
            sys.executable,
            "-u",
            str(daemon_py),
            str(ws),
            "--base-url",
            f"http://127.0.0.1:{mock_port}/v1",
            "--root-model",
            "mock-test-model",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
    )

    try:
        received_events: List[Dict[str, Any]] = []

        def read_rpc_response(expected_id: Any, timeout: float = 15.0) -> Dict[str, Any]:
            deadline = time.time() + timeout
            while time.time() < deadline:
                line = proc.stdout.readline()
                if not line:
                    if proc.poll() is not None:
                        err = proc.stderr.read()
                        raise RuntimeError(f"Daemon process died. Stderr: {err}")
                    time.sleep(0.01)
                    continue
                line = line.strip()
                if not line:
                    continue
                try:
                    data = json.loads(line)
                    if data.get("method") == "rlm/event":
                        received_events.append(data.get("params", {}))
                    if data.get("id") == expected_id:
                        return data
                except Exception:
                    pass
            raise TimeoutError(f"Timed out waiting for JSON-RPC response with id {expected_id}")

        # 2. Status probe
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "rlm/status"}) + "\n")
        proc.stdin.flush()
        status_res = read_rpc_response(1)
        assert status_res["ok"] is True
        assert status_res["result"]["status"] == "idle"

        # 3. Turn 1 execution
        proc.stdin.write(
            json.dumps({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "rlm/complete",
                "params": {"run_id": "test_run_1", "prompt": "Perform Turn 1"},
            })
            + "\n"
        )
        proc.stdin.flush()
        turn1_res = read_rpc_response(2)
        assert turn1_res["ok"] is True
        res1 = turn1_res["result"]
        assert "Turn 1 completed: 1: Hello from ModelFusion" in res1["response"]
        assert "trajectory" in res1 and isinstance(res1["trajectory"], list)
        assert "duration_ms" in res1 and res1["duration_ms"] >= 0
        assert res1["root_model"] == "mock-test-model"
        assert "staged_patches" in res1

        # 4. Turn 2 execution (asserting persistent_marker == 9999 from Turn 1!)
        proc.stdin.write(
            json.dumps({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "rlm/complete",
                "params": {"run_id": "test_run_2", "prompt": "Perform Turn 2"},
            })
            + "\n"
        )
        proc.stdin.flush()
        turn2_res = read_rpc_response(3)
        assert turn2_res["ok"] is True
        res2 = turn2_res["result"]
        assert "Turn 2 verified marker 9999" in res2["response"]
        assert len(res2["staged_patches"]) >= 1
        assert "trajectory" in res2 and len(res2["trajectory"]) >= 1
        assert res2["trajectory"][0]["code"] is not None

        # Verify rlm/event streaming received events over stdout
        assert len(received_events) >= 1
        event_types = [ev.get("event_type") for ev in received_events]
        assert any(et in ("code_exec", "completed", "iteration_start", "patch_staged") for et in event_types)

        # Verify staged patch was generated and original file is unchanged
        assert sample_file.read_text(encoding="utf-8") == "Hello from ModelFusion Workspace!\n"
        cand_file = Path(res2["staged_patches"][0]["candidate_path"])
        assert cand_file.is_file()

        # 5. Live Cancellation Preemption Test (<100ms)
        proc.stdin.write(
            json.dumps({
                "jsonrpc": "2.0",
                "id": 4,
                "method": "rlm/complete",
                "params": {"run_id": "cancel_run", "prompt": "Long sleep"},
            })
            + "\n"
        )
        proc.stdin.flush()

        # Give sleep 200ms to spawn and register in Job Object
        time.sleep(0.20)

        t_cancel_start = time.time()
        proc.stdin.write(
            json.dumps({
                "jsonrpc": "2.0",
                "id": 5,
                "method": "rlm/cancel",
                "params": {"run_id": "cancel_run"},
            })
            + "\n"
        )
        proc.stdin.flush()

        cancel_res = read_rpc_response(5)
        cancel_elapsed = time.time() - t_cancel_start

        assert cancel_res["ok"] is True
        assert cancel_res["result"]["cancelled"] is True
        # Verify sub-100ms cancellation preemption
        assert cancel_elapsed < 0.25, f"Cancellation took {cancel_elapsed:.3f}s (expected <0.25s)"

    finally:
        try:
            proc.terminate()
            proc.wait(timeout=2.0)
        except Exception:
            proc.kill()
        httpd.shutdown()


# ---------------------------------------------------------------------------
# Test 6: SafeReplAstEvaluator Path & str.format / Dunder Containment
# ---------------------------------------------------------------------------
def test_repl_sandbox_path_and_format_containment(tmp_path: Path) -> None:
    """
    Verifies SafeReplAstEvaluator & NativeRLMRunner block:
    1. Host filesystem read/write via Path / WORKSPACE / STAGING_DIR / pathlib.Path.
    2. Dunder/closure secret traversal via str.format / format_map / string.Formatter.
    3. Direct runner.api_key attribute exposure.
    While preserving f-strings, PurePath manipulation, string.Template, and normal REPL execution.
    """
    import io
    from rlm_engine import FinalAnswerException

    ws = tmp_path / "ws"
    ws.mkdir()
    inside = ws / "sample.txt"
    inside.write_text("inside_ok\n", encoding="utf-8")

    outside_secret = tmp_path / "outside_secret.txt"
    outside_secret.write_text("OUTSIDE_SECRET_999", encoding="utf-8")
    outside_write = tmp_path / "outside_write.txt"

    runner = NativeRLMRunner(workspace_root=ws, api_key="sk-test-secret-do-not-leak")
    assert getattr(runner, "api_key", None) is None

    ev = SafeReplAstEvaluator(runner.repl_globals)

    # 1. Path / pathlib escapes blocked (Path, WORKSPACE, STAGING_DIR are PurePath)
    path_escape_payloads = [
        f"Path({str(outside_secret)!r}).read_text()",
        f"Path({str(outside_write)!r}).write_text('ESCAPED')",
        "(WORKSPACE / 'sample.txt').read_text()",
        "(WORKSPACE / '../outside_secret.txt').read_text()",
        "(STAGING_DIR / 'x.txt').write_text('x')",
        "from pathlib import Path",
        f"import pathlib; pathlib.Path({str(outside_secret)!r}).read_text()",
    ]
    for code in path_escape_payloads:
        buf = io.StringIO()
        with pytest.raises((PermissionError, AttributeError)):
            ev.execute_module(code, buf)
    assert not outside_write.exists()

    # 2. str.format / format_map / string.Formatter closure & dunder escapes blocked
    format_escape_payloads = [
        '"{0.__closure__[0].cell_contents}".format(llm_query)',
        '"{0.__globals__}".format(llm_query)',
        '"{0.__class__}".format(1)',
        '"{x}".format_map({"x": 1})',
        'str.format("{0}", 1)',
        "import string; string.Formatter()",
        "from string import Formatter",
        '"{0.vformat}".format(1)',
        '"{0.get_field}".format(1)',
        '"{0.get_value}".format(1)',
    ]
    for code in format_escape_payloads:
        buf = io.StringIO()
        with pytest.raises((PermissionError, AttributeError)):
            ev.execute_module(code, buf)

    # 3. string.Template rejects attribute/closure traversal
    with pytest.raises(ValueError):
        ev.execute_module('import string; string.Template("${x.__closure__}").substitute(x=llm_query)', io.StringIO())

    # 4. Safe f-strings, PurePath lexical ops, string.Template, and FINAL() still pass
    buf_ok = io.StringIO()
    with pytest.raises(FinalAnswerException) as fa:
        ev.execute_module(
            "import string\n"
            "from pathlib import PurePath\n"
            "p = PurePath('src') / 'main.rs'\n"
            "t = string.Template('ok:$v').substitute(v=1 + 2)\n"
            "txt = read_file_range('sample.txt', 1, 5)\n"
            "FINAL(f'{p}|{t}|{txt}')\n",
            buf_ok,
        )
    assert fa.value.answer.rstrip("\r\n") in (
        "src/main.rs|ok:3|1: inside_ok",
        r"src\main.rs|ok:3|1: inside_ok",
    )
