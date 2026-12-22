#!/usr/bin/env python3
"""
ModelFusion RLM IDE Daemon (rlm_ide_daemon.py)

Autonomous stdio JSON-RPC daemon for IDE and background agents.
Features:
1. Duplicates original stdout FD for clean JSON-RPC protocol streaming.
2. Redirects sys.stdout to sys.stderr so print statements cannot corrupt RPC framing.
3. Non-blocking stdin reader loop for instant <8ms preemption on rlm/cancel.
4. Streams execution events (subcall, iteration, staged patches) via rlm/event notifications.
5. Single-shot CLI execution mode via --once --workspace <path> --request-json <json_or_file>.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import logging
import os
import re
import sys
import threading
import time
from pathlib import Path
from typing import Any, Dict, Optional

# Configure logging to stderr
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] [rlm_ide_daemon] %(message)s",
    stream=sys.stderr,
)
logger = logging.getLogger("rest_rl.rlm_ide_daemon")

# Ensure package importability
_pkg_dir = os.path.dirname(os.path.abspath(__file__))
if _pkg_dir not in sys.path:
    sys.path.insert(0, _pkg_dir)

from rlm_engine import (
    UnifiedRLMEngine,
    ModelFusionRLMLogger,
    terminate_active_jobs,
    _HAS_RLMS,
    _HAS_WIN32_JOBS,
)

# RPC Stream handles (initialized in main / daemon startup)
_rpc_out = None
_write_lock = threading.Lock()


def normalize_workspace_path(path_input: Any) -> Path:
    """Strips Windows extended verbatim prefix (\\\\?\\) and resolves cleanly."""
    s = str(path_input)
    if s.startswith("\\\\?\\"):
        s = s[4:]
    p = Path(s).resolve()
    sp = str(p)
    if sp.startswith("\\\\?\\"):
        p = Path(sp[4:])
    return p


_ALLOWED_RPC_METHODS = frozenset({"rlm/status", "rlm/cancel", "rlm/reset", "rlm/complete"})
_SAFE_ID_RE = re.compile(r"[^A-Za-z0-9_.-]")


def _sanitize_run_id(raw_id: Any) -> str:
    if not isinstance(raw_id, str) or not raw_id.strip():
        return f"run_{int(time.time() * 1000)}"
    cleaned = _SAFE_ID_RE.sub("_", raw_id.strip())[:128]
    return cleaned or f"run_{int(time.time() * 1000)}"


def _validate_model_name(raw_model: Any, label: str) -> str:
    if not isinstance(raw_model, str):
        raise ValueError(f"Invalid {label}: expected string.")
    cleaned = raw_model.strip()
    if not cleaned or len(cleaned) > 200 or any(ch in cleaned for ch in ("\r", "\n", "\x00")):
        raise ValueError(f"Invalid {label}: illegal characters or empty value.")
    return cleaned


def send_rpc(msg: Dict[str, Any]) -> None:
    """Thread-safe JSON-RPC message dispatcher to duplicated stdout with strict NDJSON framing."""
    global _rpc_out
    serialized = json.dumps(msg, ensure_ascii=True, allow_nan=False)
    line = serialized.replace("\r", "\\r").replace("\n", "\\n") + "\n"
    with _write_lock:
        if _rpc_out:
            _rpc_out.write(line)
            _rpc_out.flush()
        else:
            # Fallback for testing when stdout wasn't duplicated
            sys.stderr.write(line)
            sys.stderr.flush()


class RLMController:
    """Manages active RLM engine instance, task lifecycles, and cancellation."""

    def __init__(
        self,
        workspace_root: Path,
        sandbox_mode: str = "job",
        base_url: str = "http://127.0.0.1:11434/v1",
        root_model: str = "qwen2.5:7b",
        sub_model: Optional[str] = None,
        persistent: bool = True,
    ) -> None:
        self.workspace_root = normalize_workspace_path(workspace_root)
        self.sandbox_mode = sandbox_mode
        self.base_url = base_url
        self.root_model = root_model
        self.sub_model = sub_model or root_model
        self.persistent = persistent

        self.engine = UnifiedRLMEngine(
            workspace_root=self.workspace_root,
            sandbox_mode=self.sandbox_mode,
            base_url=self.base_url,
            root_model=self.root_model,
            sub_model=self.sub_model,
            persistent=self.persistent,
        )

        self._state_lock = threading.Lock()
        self._task_lock = threading.Lock()
        self.current_run_id: Optional[str] = None
        self.is_running: bool = False
        self.started_at: Optional[float] = None

    def status(self) -> Dict[str, Any]:
        """Returns the current daemon state."""
        with self._state_lock:
            return {
                "status": "busy" if self.is_running else "idle",
                "current_run_id": self.current_run_id,
                "workspace": str(self.workspace_root),
                "root_model": self.root_model,
                "sub_model": self.sub_model,
                "sandbox_mode": self.sandbox_mode,
                "has_rlms": _HAS_RLMS,
                "has_win32_jobs": _HAS_WIN32_JOBS,
                "uptime_sec": round(time.time() - self.started_at, 2) if self.started_at else 0.0,
            }

    def cancel(self, run_id: Optional[str] = None) -> Dict[str, Any]:
        """Cancels running RLM execution and terminates all active child jobs in <8ms."""
        with self._state_lock:
            self.is_running = False
        terminated = self.engine.cancel()
        extra_terminated = terminate_active_jobs()
        return {
            "cancelled": True,
            "run_id": run_id or self.current_run_id,
            "jobs_terminated": terminated + extra_terminated,
        }

    def reset(self) -> Dict[str, Any]:
        """Resets engine REPL environment state."""
        with self._state_lock:
            self.is_running = False
            self.current_run_id = None
        self.engine.reset()
        return {"reset": True}

    def dispatch_task(self, req_id: Any, params: Dict[str, Any]) -> None:
        """Executes a validated rlm/complete request and streams events."""
        if not isinstance(params, dict):
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": False,
                "error": {"code": -32602, "message": "Invalid params: expected JSON object."},
            })
            return

        run_id = _sanitize_run_id(params.get("run_id"))
        raw_prompt = params.get("prompt") if params.get("prompt") is not None else params.get("task")
        prompt = (raw_prompt if isinstance(raw_prompt, str) else (str(raw_prompt) if raw_prompt is not None else "")).replace("\x00", "")

        # Rich IDE / Browser context bundle support
        extra_keys = ("active_file", "selection", "open_buffers", "git_diff", "browser_tabs")
        if any(params.get(k) is not None for k in extra_keys):
            context: Any = {
                "context_payload": params.get("context") or params.get("context_payload") or "",
                "active_file": params.get("active_file"),
                "selection": params.get("selection"),
                "open_buffers": params.get("open_buffers"),
                "git_diff": params.get("git_diff"),
                "browser_tabs": params.get("browser_tabs"),
            }
        else:
            context = params.get("context") or params.get("context_payload") or ""

        raw_sys = params.get("custom_system_prompt")
        custom_system_prompt = raw_sys.replace("\x00", "") if isinstance(raw_sys, str) else None

        with self._task_lock:
            # Per-request validated overrides
            try:
                if params.get("root_model"):
                    rm = _validate_model_name(params["root_model"], "root_model")
                    self.engine.root_model = rm
                    self.engine.native_runner.root_model = rm
                if params.get("sub_model"):
                    sm = _validate_model_name(params["sub_model"], "sub_model")
                    self.engine.sub_model = sm
                    self.engine.native_runner.sub_model = sm
                if params.get("max_iterations") is not None:
                    iters = max(1, min(50, int(params["max_iterations"])))
                    self.engine.native_runner.max_iterations = iters
                if params.get("sandbox_mode"):
                    mode = str(params["sandbox_mode"]).strip().lower()
                    if mode == "auto":
                        mode = "job"
                    if mode not in ("job", "docker"):
                        raise ValueError(f"Unsupported sandbox_mode '{mode}'")
                    self.engine.sandbox_mode = mode
                    self.engine.native_runner.sandbox_mode = mode
                if "persistent" in params:
                    self.engine.persistent = bool(params["persistent"])
                    self.engine.native_runner.persistent = bool(params["persistent"])
            except (TypeError, ValueError) as ve:
                send_rpc({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "ok": False,
                    "error": {"code": -32602, "message": f"Invalid params: {ve}"},
                })
                return

            with self._state_lock:
                self.is_running = True
                self.current_run_id = run_id
                self.started_at = time.time()

            # Wire live event callback to stream rlm/event notifications
            def on_event(ev: Dict[str, Any]) -> None:
                send_rpc({
                    "jsonrpc": "2.0",
                    "method": "rlm/event",
                    "params": ev,
                })

            try:
                result = self.engine.complete(
                    task_prompt=prompt,
                    context_payload=context,
                    run_id=run_id,
                    custom_system_prompt=custom_system_prompt,
                    event_callback=on_event,
                )
                send_rpc({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "ok": True,
                    "result": result,
                })
            except Exception as e:
                logger.exception("Task execution failed: %s", e)
                send_rpc({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "ok": False,
                    "error": {
                        "code": -32603,
                        "message": f"Internal error during execution: {e}",
                    },
                })
            finally:
                with self._state_lock:
                    self.is_running = False
                    self.current_run_id = None


def run_daemon(controller: RLMController) -> None:
    """
    Non-blocking stdin line reader loop.
    Dispatches rlm/status, rlm/cancel, rlm/reset synchronously on the reader thread,
    and runs rlm/complete on a worker thread.
    """
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue

        try:
            req = json.loads(line)
        except Exception as e:
            send_rpc({
                "jsonrpc": "2.0",
                "id": None,
                "ok": False,
                "error": {"code": -32700, "message": f"JSON parse error: {e}"},
            })
            continue

        if not isinstance(req, dict):
            send_rpc({
                "jsonrpc": "2.0",
                "id": None,
                "ok": False,
                "error": {"code": -32600, "message": "Invalid Request: expected JSON object."},
            })
            continue

        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params", {})

        # Backward compatibility with legacy requests without method (e.g. {"id": 1, "prompt": "..."})
        if not method and "prompt" in req:
            method = "rlm/complete"
            params = req

        if not isinstance(method, str) or method not in _ALLOWED_RPC_METHODS:
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": False,
                "error": {"code": -32601, "message": f"Method '{method}' not found."},
            })
            continue

        if not isinstance(params, dict):
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": False,
                "error": {"code": -32602, "message": "Invalid params: expected object."},
            })
            continue

        if method == "rlm/status":
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": True,
                "result": controller.status(),
            })

        elif method == "rlm/cancel":
            res = controller.cancel(params.get("run_id"))
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": True,
                "result": res,
            })

        elif method == "rlm/reset":
            res = controller.reset()
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": True,
                "result": res,
            })

        elif method == "rlm/complete":
            worker = threading.Thread(
                target=controller.dispatch_task,
                args=(req_id, params),
                daemon=True,
            )
            worker.start()

        else:
            send_rpc({
                "jsonrpc": "2.0",
                "id": req_id,
                "ok": False,
                "error": {"code": -32601, "message": f"Method '{method}' not found."},
            })


def main() -> None:
    parser = argparse.ArgumentParser(description="ModelFusion RLM IDE Daemon")
    parser.add_argument("workspace", nargs="?", default=".", help="Workspace root directory")
    parser.add_argument("--workspace", dest="ws_flag", default=None, help="Workspace root flag")
    parser.add_argument("--once", action="store_true", help="Run once with given request and exit")
    parser.add_argument("--request-json", help="Path to JSON file or raw JSON payload for --once mode")
    parser.add_argument(
        "--sandbox-mode",
        default=os.getenv("RLM_SANDBOX_MODE", "job"),
        choices=["auto", "job", "docker"],
        help="Sandbox isolation mode",
    )
    default_base_url = os.getenv("RLM_BASE_URL") or os.getenv("OPENAI_BASE_URL") or "http://127.0.0.1:11434/v1"
    parser.add_argument("--base-url", default=default_base_url)
    parser.add_argument("--root-model", default=os.getenv("RLM_ROOT_MODEL", "qwen2.5:7b"))
    parser.add_argument("--sub-model", default=os.getenv("RLM_SUB_MODEL", None))
    parser.add_argument("--non-persistent", action="store_true", help="Do not persist REPL variables across turns")

    args = parser.parse_args()
    ws_path = normalize_workspace_path(args.ws_flag or args.workspace)
    sandbox_mode = "job" if args.sandbox_mode == "auto" else args.sandbox_mode

    controller = RLMController(
        workspace_root=ws_path,
        sandbox_mode=sandbox_mode,
        base_url=args.base_url,
        root_model=args.root_model,
        sub_model=args.sub_model,
        persistent=not args.non_persistent,
    )

    # 1. Single-shot CLI mode
    if args.once:
        req_data: Dict[str, Any] = {}
        if args.request_json:
            if os.path.isfile(args.request_json):
                with open(args.request_json, "r", encoding="utf-8") as f:
                    req_data = json.load(f)
            else:
                req_data = json.loads(args.request_json)

        prompt = req_data.get("prompt", "Analyze workspace structure.")
        context = req_data.get("context", "")
        run_id = req_data.get("run_id", f"once_{int(time.time() * 1000)}")

        result = controller.engine.complete(
            task_prompt=prompt,
            context_payload=context,
            run_id=run_id,
        )
        print(json.dumps(result, indent=2))
        return

    # 2. Daemon JSON-RPC stdio mode
    global _rpc_out
    try:
        _rpc_fd = os.dup(sys.stdout.fileno())
        _rpc_out = os.fdopen(_rpc_fd, "w", encoding="utf-8", buffering=1)
    except Exception as e:
        logger.warning("Could not dup stdout (%s); using default stdout", e)
        _rpc_out = sys.stdout

    logger.info("RLM IDE Daemon online for workspace: %s (PID %d)", ws_path, os.getpid())
    with contextlib.redirect_stdout(sys.stderr):
        run_daemon(controller)


if __name__ == "__main__":
    main()
