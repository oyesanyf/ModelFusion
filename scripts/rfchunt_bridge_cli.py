#!/usr/bin/env python3
"""
ModelFusion <-> RFCHunt ProgramScopeSchema, CyberStrikeAI & Lean 4 Bridge CLI
(`scripts/rfchunt_bridge_cli.py`).
=============================================================================
ModelFusion-owned CLI bridge invoked by Rust (`crates/core/src/rfchunt_bridge.rs`),
CLI/HTTP (`crates/cli/src/main.rs`), and HugOS IDE (`IDE/rfchunt_ide_bridge.js`).

Supports BOTH explicit CLI argv flags AND optional JSON objects on `stdin`
(stdin fields act as defaults/fallbacks merged with explicit argv overrides).

Subcommands:
  - program-schema-build
  - program-schema-evaluate
  - program-schema-evaluate-finding
  - cyberstrike-provision
  - draft-gate-verify
  - bounty-ml-train
  - bounty-money-targets
  - bounty-money-triage
  - phi-pii-scan

Invariants:
  - Explicit UTF-8 everywhere (`encoding="utf-8"`).
  - Strictly `shell=False` for any subprocesses; zero Registry/global PATH mutation.
  - Fail-closed handle (`^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$`), URL/SSRF, and offline/dry-run guards.
"""

from __future__ import annotations

import argparse
from datetime import UTC, datetime
import io
import ipaddress
import json
import os
from pathlib import Path
import re
import sys
import time
from typing import Any, Dict, List, Mapping, Optional
import urllib.parse

HANDLE_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$")
REPO_ROOT = Path(__file__).resolve().parent.parent
MAX_STDIN_CHUNKS = 4096
MAX_STDIN_BYTES = 16 * 1024 * 1024


def _configure_stdio_utf8() -> None:
    for stream in (sys.stdout, sys.stderr, sys.stdin):
        reconf = getattr(stream, "reconfigure", None)
        if callable(reconf):
            try:
                reconf(encoding="utf-8", errors="replace")
            except Exception:
                pass


def _read_optional_stdin_json(
    *,
    force_stdin: bool = False,
    has_explicit_argv: bool = False,
) -> Dict[str, Any]:
    if sys.stdin is None:
        return {}
    if force_stdin:
        raw = sys.stdin.read()
        if not raw or not raw.strip():
            return {}
        parsed = json.loads(raw)
        if not isinstance(parsed, dict):
            raise ValueError("Stdin JSON payload must be a JSON object.")
        return parsed

    try:
        if sys.stdin.isatty():
            return {}
    except Exception:
        return {}

    raw = ""
    if sys.platform == "win32":
        import ctypes
        from ctypes import wintypes
        import msvcrt

        FILE_TYPE_DISK = 0x0001
        FILE_TYPE_CHAR = 0x0002
        FILE_TYPE_PIPE = 0x0003
        ERROR_BROKEN_PIPE = 109

        try:
            fd = sys.stdin.fileno()
            handle = msvcrt.get_osfhandle(fd)
        except (OSError, ValueError, io.UnsupportedOperation):
            # Wrapped StringIO / non-OS stdin in unit tests
            try:
                raw = sys.stdin.read()
            except Exception:
                return {}
        else:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            ftype = kernel32.GetFileType(wintypes.HANDLE(handle))
            if ftype == FILE_TYPE_CHAR:
                return {}
            if ftype == FILE_TYPE_DISK:
                raw = sys.stdin.read()
            elif ftype == FILE_TYPE_PIPE:
                PeekNamedPipe = kernel32.PeekNamedPipe
                PeekNamedPipe.argtypes = [
                    wintypes.HANDLE,
                    ctypes.c_void_p,
                    wintypes.DWORD,
                    ctypes.POINTER(wintypes.DWORD),
                    ctypes.POINTER(wintypes.DWORD),
                    ctypes.POINTER(wintypes.DWORD),
                ]
                PeekNamedPipe.restype = wintypes.BOOL

                avail = wintypes.DWORD(0)
                wait_budget = 0.05 if has_explicit_argv else 0.25
                deadline = time.monotonic() + wait_budget
                chunks: List[bytes] = []
                total_bytes = 0
                saw_data = False

                for _step in range(MAX_STDIN_CHUNKS):
                    avail.value = 0
                    ok = PeekNamedPipe(
                        wintypes.HANDLE(handle),
                        None,
                        0,
                        None,
                        ctypes.byref(avail),
                        None,
                    )
                    if not ok:
                        err = ctypes.get_last_error()
                        if err == ERROR_BROKEN_PIPE or saw_data:
                            break
                        break
                    if avail.value > 0:
                        chunk = os.read(fd, min(65536, int(avail.value)))
                        if not chunk:
                            break
                        total_bytes += len(chunk)
                        if total_bytes > MAX_STDIN_BYTES:
                            raise ValueError("Stdin JSON payload exceeds 16 MiB safety limit.")
                        chunks.append(chunk)
                        saw_data = True
                        # Reset short wait in case larger JSON arrives in multiple writes
                        deadline = time.monotonic() + 0.05
                        continue
                    if saw_data:
                        candidate = b"".join(chunks).decode("utf-8", errors="replace").strip()
                        if candidate:
                            try:
                                parsed_try = json.loads(candidate)
                                if isinstance(parsed_try, dict):
                                    return parsed_try
                            except json.JSONDecodeError:
                                pass
                    if time.monotonic() >= deadline:
                        break
                    time.sleep(0.005)

                if not chunks:
                    return {}
                raw = b"".join(chunks).decode("utf-8", errors="replace")
            else:
                return {}
    else:
        import select

        timeout = 0.05 if has_explicit_argv else 0.25
        try:
            fd = sys.stdin.fileno()
            ready, _, _ = select.select([fd], [], [], timeout)
            if not ready:
                return {}
            chunks_posix: List[bytes] = []
            total_posix = 0
            for _step in range(MAX_STDIN_CHUNKS):
                chunk = os.read(fd, 65536)
                if not chunk:
                    break
                total_posix += len(chunk)
                if total_posix > MAX_STDIN_BYTES:
                    raise ValueError("Stdin JSON payload exceeds 16 MiB safety limit.")
                chunks_posix.append(chunk)
                r2, _, _ = select.select([fd], [], [], 0.01)
                if not r2:
                    break
            raw = b"".join(chunks_posix).decode("utf-8", errors="replace")
        except Exception:
            return {}

    if not raw or not raw.strip():
        return {}
    parsed = json.loads(raw)
    if not isinstance(parsed, dict):
        raise ValueError("Stdin JSON payload must be a JSON object.")
    return parsed


def resolve_rfchunt_root(explicit: Optional[str] = None) -> Path:
    if explicit and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser().resolve()
    env_root = os.environ.get("RFCHUNT_ROOT", "").strip()
    if env_root:
        return Path(env_root).expanduser().resolve()
    candidates = [
        REPO_ROOT / "mcp" / "rfchunt",
        REPO_ROOT.parent / "rfchunt",
        Path(r"d:\harfile\rfchunt"),
        Path(r"c:\harfile\rfchunt"),
    ]
    for cand in candidates:
        if (cand / "engine" / "program_scope_schema.py").is_file() or (cand / "mcp_server.py").is_file():
            return cand.resolve()
    return (REPO_ROOT / "mcp" / "rfchunt").resolve()


def _bootstrap_rfchunt_sys_path(rfchunt_root: Path) -> None:
    root_str = str(rfchunt_root)
    if root_str not in sys.path:
        sys.path.insert(0, root_str)
    # Process-scoped PATH addition for portable Lean 4 / Elan binaries (zero Registry/PATH persistence)
    exe_ext = ".exe" if os.name == "nt" else ""
    lean_dirs: List[Path] = [
        rfchunt_root / "tools" / "lean4" / "lean-4.36.0-windows" / "bin",
        Path.home() / ".elan" / "bin",
    ]
    tools_lean4 = rfchunt_root / "tools" / "lean4"
    if tools_lean4.is_dir():
        for match in sorted(tools_lean4.glob(f"*/bin/lean{exe_ext}")):
            lean_dirs.append(match.parent)
    cur_path = os.environ.get("PATH", "")
    parts = cur_path.split(os.pathsep) if cur_path else []
    for ldir in lean_dirs:
        if ldir.is_dir() and str(ldir) not in parts:
            parts.insert(0, str(ldir))
    os.environ["PATH"] = os.pathsep.join(parts)


def validate_handle(raw_handle: Optional[str]) -> str:
    h = str(raw_handle or "").strip()
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in h):
        raise ValueError("Program handle must not contain control characters.")
    if not HANDLE_RE.match(h):
        raise ValueError(
            f"Invalid program handle {raw_handle!r}; must match ^[A-Za-z0-9_][A-Za-z0-9_-]{{0,63}}$."
        )
    return h


def _parse_optional_bool(raw: Any) -> Optional[bool]:
    if raw is None:
        return None
    if isinstance(raw, bool):
        return raw
    s = str(raw).strip().lower()
    if not s:
        return None
    if s in ("1", "true", "yes", "on"):
        return True
    if s in ("0", "false", "no", "off"):
        return False
    raise ValueError(f"Invalid boolean value {raw!r}; expected true/false.")


def _coalesce_bool(cli_val: Optional[bool], stdin_data: Mapping[str, Any], *keys: str, default: bool = False) -> bool:
    if cli_val is not None:
        return bool(cli_val)
    for k in keys:
        if k in stdin_data and stdin_data[k] is not None:
            parsed = _parse_optional_bool(stdin_data[k])
            if parsed is not None:
                return parsed
    return default


def _coalesce_str(cli_val: Optional[str], stdin_data: Mapping[str, Any], *keys: str, default: str = "") -> str:
    if cli_val is not None and str(cli_val).strip():
        return str(cli_val)
    for k in keys:
        v = stdin_data.get(k)
        if v is not None and str(v).strip():
            return str(v)
    return default


def _coalesce_handle(ns_handle: Optional[str], stdin_data: Mapping[str, Any]) -> str:
    raw = ns_handle
    if not raw or not str(raw).strip():
        raw = stdin_data.get("program_handle") or stdin_data.get("handle") or stdin_data.get("program")
    return validate_handle(raw)


def _read_json_payload(
    json_arg: Optional[str],
    file_arg: Optional[str],
    stdin_data: Mapping[str, Any],
    *,
    nested_keys: tuple[str, ...],
    label: str,
) -> Dict[str, Any]:
    if file_arg:
        p = Path(file_arg).expanduser()
        if not p.is_file():
            raise FileNotFoundError(f"{label} file not found: {p}")
        parsed = json.loads(p.read_text(encoding="utf-8"))
        if not isinstance(parsed, dict):
            raise ValueError(f"{label} JSON file must contain an object.")
        return parsed
    if json_arg is not None and json_arg != "-":
        parsed = json.loads(json_arg)
        if not isinstance(parsed, dict):
            raise ValueError(f"{label} JSON must be an object/dict.")
        return parsed
    for nk in nested_keys:
        val = stdin_data.get(nk)
        if isinstance(val, Mapping):
            return dict(val)
        if isinstance(val, str) and val.strip():
            parsed = json.loads(val)
            if not isinstance(parsed, dict):
                raise ValueError(f"{label} stdin['{nk}'] JSON must be an object/dict.")
            return parsed
    if stdin_data:
        return dict(stdin_data)
    raise ValueError(f"Empty JSON payload for {label}.")


def _resolve_reports_dir(raw_reports_dir: Optional[str], rfchunt_root: Path) -> Path:
    if raw_reports_dir and str(raw_reports_dir).strip():
        p = Path(str(raw_reports_dir).strip()).expanduser()
        return p if p.is_absolute() else (Path.cwd() / p).resolve()
    return (rfchunt_root / "reports").resolve()


def _is_loopback_http_url(url: str) -> bool:
    s = str(url or "").strip()
    if not s or any(ord(c) < 32 or c.isspace() for c in s) or "\\" in s:
        return False
    parsed = urllib.parse.urlsplit(s)
    if parsed.scheme.lower() not in ("http", "https"):
        return False
    if parsed.username is not None or parsed.password is not None or "@" in parsed.netloc:
        return False
    try:
        port = parsed.port
    except ValueError:
        return False
    if port is not None and not (1 <= port <= 65535):
        return False
    host = (parsed.hostname or "").strip().lower()
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return ip == ipaddress.IPv4Address("127.0.0.1") or ip == ipaddress.IPv6Address("::1")


def _resolve_rl_state_path(explicit: Optional[str], rfchunt_root: Path) -> Optional[str]:
    """
    Discovers the freshest populated `gmail_h1_rl_state.json` across `explicit`,
    `<rfchunt_root>/reports/rl_calibration/`, and sibling/canonical `d:\\harfile\\rfchunt`
    so private-invite programs (`sea`, `swan_bitcoin`, `material`, etc.) are never lost
    when `mcp/rfchunt/reports/` is gitignored.
    """
    if explicit and str(explicit).strip():
        p = Path(str(explicit).strip()).expanduser().resolve()
        if p.is_file():
            return str(p)
    candidates = [
        rfchunt_root / "reports" / "rl_calibration" / "gmail_h1_rl_state.json",
        REPO_ROOT.parent / "rfchunt" / "reports" / "rl_calibration" / "gmail_h1_rl_state.json",
        Path(r"d:\harfile\rfchunt\reports\rl_calibration\gmail_h1_rl_state.json"),
        Path(r"c:\harfile\rfchunt\reports\rl_calibration\gmail_h1_rl_state.json"),
    ]
    existing: List[Path] = []
    seen: set[str] = set()
    for c in candidates:
        try:
            rc = c.resolve()
        except OSError:
            continue
        key = str(rc).lower()
        if key not in seen and rc.is_file() and rc.stat().st_size > 2:
            seen.add(key)
            existing.append(rc)
    if not existing:
        return None
    # Prefer the file with the most private invites / recent mtime
    best = max(existing, key=lambda p: (p.stat().st_size > 256, p.stat().st_mtime))
    return str(best)


def _resolve_acdso_src_path(explicit: Optional[str]) -> Optional[str]:
    if explicit and str(explicit).strip():
        p = Path(str(explicit).strip()).expanduser().resolve()
        if p.is_dir():
            return str(p)
    for cand in (
        REPO_ROOT.parent / "acdso" / "src",
        Path(r"d:\harfile\acdso\src"),
        Path(r"c:\harfile\acdso\src"),
    ):
        if cand.is_dir():
            return str(cand.resolve())
    return None


def _resolve_model_card_path(explicit: Optional[str], rfchunt_root: Path, default_card: Path) -> Path:
    if explicit and str(explicit).strip():
        return Path(str(explicit).strip()).expanduser().resolve()
    for cand in (
        default_card,
        rfchunt_root / "reports" / "ml_models" / "acdso_bounty_model_card.json",
        REPO_ROOT.parent / "rfchunt" / "reports" / "ml_models" / "acdso_bounty_model_card.json",
        Path(r"d:\harfile\rfchunt\reports\ml_models\acdso_bounty_model_card.json"),
        Path(r"c:\harfile\rfchunt\reports\ml_models\acdso_bounty_model_card.json"),
    ):
        if cand.is_file():
            return cand.resolve()
    return default_card


def _validate_and_collect_urls(
    policy_scopes_url: Optional[str],
    external_urls: List[str],
    *,
    allow_network: bool,
    dry_run: bool,
) -> tuple[Optional[str], List[str]]:
    from engine.program_scope_schema import validate_external_policy_url

    resolve_dns = bool(allow_network and not dry_run and os.environ.get("RFCHUNT_OFFLINE") != "1")
    norm_ps_url: Optional[str] = None
    if policy_scopes_url and str(policy_scopes_url).strip():
        ok, norm_u, reason = validate_external_policy_url(str(policy_scopes_url), resolve_dns=resolve_dns)
        if not ok:
            raise ValueError(f"Blocked policy_scopes_url ({reason}): {policy_scopes_url!r}")
        norm_ps_url = norm_u

    norm_ext: List[str] = []
    if norm_ps_url:
        norm_ext.append(norm_ps_url)
    for raw_u in external_urls or []:
        if not str(raw_u).strip():
            continue
        ok, norm_u, reason = validate_external_policy_url(str(raw_u), resolve_dns=resolve_dns)
        if not ok:
            raise ValueError(f"Blocked external_url ({reason}): {raw_u!r}")
        if norm_u not in norm_ext:
            norm_ext.append(norm_u)
    return norm_ps_url, norm_ext


def _merge_external_urls(argv_urls: Optional[List[str]], stdin_data: Mapping[str, Any]) -> List[str]:
    merged: List[str] = []
    raw_stdin_urls = (
        stdin_data.get("external_policy_urls")
        or stdin_data.get("external_urls")
        or stdin_data.get("externalPolicyUrls")
        or []
    )
    if isinstance(raw_stdin_urls, str):
        raw_stdin_urls = [raw_stdin_urls]
    for item in list(raw_stdin_urls) + list(argv_urls or []):
        s = str(item or "").strip()
        if s and s not in merged:
            merged.append(s)
    return merged


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    if sys.platform == "win32":
        import ctypes

        PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
        STILL_ACTIVE = 259
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, int(pid))
        if not handle:
            return False
        try:
            code = ctypes.c_ulong(0)
            if kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
                return code.value == STILL_ACTIVE
            return False
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


class _AutoprovisionLock:
    """Process-safe lock file at `<rfchunt_root>/tools/.autoprovision.lock` matching Rust bridge."""

    def __init__(self, rfchunt_root: Path, owner: str = "rfchunt_bridge_cli") -> None:
        self.lock_path = rfchunt_root / "tools" / ".autoprovision.lock"
        self.owner = owner
        self.acquired = False

    def __enter__(self) -> bool:
        self.lock_path.parent.mkdir(parents=True, exist_ok=True)
        for _attempt in range(2):
            try:
                fd = os.open(str(self.lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
                try:
                    now_iso = datetime.now(UTC).replace(microsecond=0).isoformat().replace("+00:00", "Z")
                    payload = json.dumps(
                        {
                            "pid": os.getpid(),
                            "started_at": now_iso,
                            "heartbeat_at": now_iso,
                            "owner": self.owner,
                        }
                    )
                    os.write(fd, payload.encode("utf-8"))
                finally:
                    os.close(fd)
                self.acquired = True
                return True
            except FileExistsError:
                try:
                    existing = json.loads(self.lock_path.read_text(encoding="utf-8", errors="replace"))
                    old_pid = int(existing.get("pid") or 0)
                except Exception:
                    old_pid = 0
                if old_pid > 0 and _is_pid_alive(old_pid):
                    return False
                try:
                    self.lock_path.unlink(missing_ok=True)
                except OSError:
                    return False
        return False

    def __exit__(self, _exc_type: Any, _exc: Any, _tb: Any) -> None:
        if self.acquired:
            try:
                self.lock_path.unlink(missing_ok=True)
            except OSError:
                pass


def _cmd_program_schema_build(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.program_scope_schema import (
        build_or_load_program_scope_schema,
        fetch_external_policy_document,
        schema_cache_path,
    )

    handle = _coalesce_handle(ns.handle, stdin_data)
    reports_dir = _resolve_reports_dir(
        _coalesce_str(ns.reports_dir, stdin_data, "reports_dir", "reportsDir") or None,
        rfchunt_root,
    )
    dry_run = _coalesce_bool(ns.dry_run, stdin_data, "dry_run", "dryRun", default=False)
    allow_net_req = _coalesce_bool(ns.allow_network, stdin_data, "allow_network", "allowNetwork", default=False)
    allow_net = bool(allow_net_req and not dry_run and os.environ.get("RFCHUNT_OFFLINE") != "1")
    persist = _coalesce_bool(None, stdin_data, "persist", default=True) and not dry_run

    ps_url_raw = _coalesce_str(ns.policy_scopes_url, stdin_data, "policy_scopes_url", "policyScopesUrl") or None
    ext_urls_raw = _merge_external_urls(ns.external_url, stdin_data)
    norm_ps_url, norm_ext_urls = _validate_and_collect_urls(
        ps_url_raw,
        ext_urls_raw,
        allow_network=allow_net,
        dry_run=dry_run,
    )

    ps_html = _coalesce_str(None, stdin_data, "policy_scopes_html", "policyScopesHtml")
    if not ps_html.strip() and norm_ps_url and allow_net:
        doc_text, _src = fetch_external_policy_document(norm_ps_url, allow_network=True, dry_run=False)
        if doc_text.strip():
            ps_html = doc_text

    schema = build_or_load_program_scope_schema(
        handle,
        program_name=_coalesce_str(ns.program_name, stdin_data, "program_name", "programName"),
        policy_text=_coalesce_str(ns.policy_text, stdin_data, "policy_text", "policyText"),
        structured_scopes=stdin_data.get("structured_scopes") if isinstance(stdin_data.get("structured_scopes"), list) else None,
        scope_exclusions=stdin_data.get("scope_exclusions") if isinstance(stdin_data.get("scope_exclusions"), list) else None,
        weaknesses=stdin_data.get("weaknesses") if isinstance(stdin_data.get("weaknesses"), list) else None,
        policy_scopes_html=ps_html,
        policy_scopes_path=_coalesce_str(None, stdin_data, "policy_scopes_path", "policyScopesPath") or None,
        external_policy_urls=norm_ext_urls,
        external_policy_docs=stdin_data.get("external_policy_docs") if isinstance(stdin_data.get("external_policy_docs"), Mapping) else None,
        program_meta=stdin_data.get("program_meta") if isinstance(stdin_data.get("program_meta"), Mapping) else None,
        researcher_username=_coalesce_str(None, stdin_data, "researcher_username", "researcherUsername"),
        reports_dir=reports_dir,
        discovered_email_rules=stdin_data.get("discovered_email_rules") if isinstance(stdin_data.get("discovered_email_rules"), Mapping) else None,
        allow_network=allow_net,
        dry_run=dry_run,
        persist=persist,
    )
    out_path = schema_cache_path(schema.program_handle, reports_dir=reports_dir)
    persisted = bool(persist and out_path.is_file())
    payload = {
        "ok": True,
        "action": "program-schema-build",
        "program_handle": schema.program_handle,
        "schema_sha256": schema.schema_sha256,
        "schema_path": str(out_path) if persisted else None,
        "persisted": persisted,
        "dry_run": dry_run,
        "schema": schema.to_dict(),
    }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _cmd_program_schema_evaluate(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.program_scope_schema import (
        enforce_program_schema_before_testing,
        fetch_external_policy_document,
        schema_cache_path,
    )

    handle = _coalesce_handle(ns.handle, stdin_data)
    reports_dir = _resolve_reports_dir(
        _coalesce_str(ns.reports_dir, stdin_data, "reports_dir", "reportsDir") or None,
        rfchunt_root,
    )
    dry_run = _coalesce_bool(ns.dry_run, stdin_data, "dry_run", "dryRun", default=False)
    allow_net_req = _coalesce_bool(ns.allow_network, stdin_data, "allow_network", "allowNetwork", default=False)
    allow_net = bool(allow_net_req and not dry_run and os.environ.get("RFCHUNT_OFFLINE") != "1")

    ps_url_raw = _coalesce_str(ns.policy_scopes_url, stdin_data, "policy_scopes_url", "policyScopesUrl") or None
    ext_urls_raw = _merge_external_urls(ns.external_url, stdin_data)
    norm_ps_url, norm_ext_urls = _validate_and_collect_urls(
        ps_url_raw,
        ext_urls_raw,
        allow_network=allow_net,
        dry_run=dry_run,
    )

    ps_html = _coalesce_str(None, stdin_data, "policy_scopes_html", "policyScopesHtml")
    if not ps_html.strip() and norm_ps_url and allow_net:
        doc_text, _src = fetch_external_policy_document(norm_ps_url, allow_network=True, dry_run=False)
        if doc_text.strip():
            ps_html = doc_text

    mode_val = (_coalesce_str(ns.mode, stdin_data, "mode", default="static") or "static").strip().lower()
    if mode_val not in ("static", "live"):
        raise ValueError(f"Invalid --mode {mode_val!r}; expected 'static' or 'live'.")

    synced_raw = (
        ns.target_synced_to_latest
        if ns.target_synced_to_latest is not None
        else (
            stdin_data.get("target_synced_to_latest")
            if "target_synced_to_latest" in stdin_data
            else stdin_data.get("targetSyncedToLatest")
        )
    )
    synced_val = _parse_optional_bool(synced_raw)

    repo_path_str = _coalesce_str(ns.repo_path, stdin_data, "repo_path", "repoPath") or None
    eff_target_repo = _coalesce_str(ns.target_repo, stdin_data, "target_repo", "targetRepo")
    eff_target_url = _coalesce_str(ns.target_url, stdin_data, "target_url", "targetUrl")
    eff_host = _coalesce_str(ns.host, stdin_data, "host")
    eff_asset = _coalesce_str(ns.asset_identifier, stdin_data, "asset_identifier", "assetIdentifier", "asset")
    schema, check = enforce_program_schema_before_testing(
        handle,
        target_repo=eff_target_repo,
        repo_path=repo_path_str,
        target_url=eff_target_url,
        host=eff_host,
        asset_identifier=eff_asset,
        mode=mode_val,
        target_synced_to_latest=synced_val,
        policy_text=_coalesce_str(ns.policy_text, stdin_data, "policy_text", "policyText"),
        structured_scopes=stdin_data.get("structured_scopes") if isinstance(stdin_data.get("structured_scopes"), list) else None,
        scope_exclusions=stdin_data.get("scope_exclusions") if isinstance(stdin_data.get("scope_exclusions"), list) else None,
        policy_scopes_html=ps_html,
        external_policy_urls=norm_ext_urls,
        program_meta=stdin_data.get("program_meta") if isinstance(stdin_data.get("program_meta"), Mapping) else None,
        reports_dir=reports_dir,
        discovered_email_rules=stdin_data.get("discovered_email_rules") if isinstance(stdin_data.get("discovered_email_rules"), Mapping) else None,
        allow_network=allow_net,
        dry_run=dry_run,
        persist=not dry_run,
    )
    out_path = schema_cache_path(schema.program_handle, reports_dir=reports_dir)
    check_dict = check.to_dict()
    has_explicit_target = bool(eff_target_repo or repo_path_str or eff_target_url or eff_host or eff_asset)
    if (
        has_explicit_target
        and check_dict.get("allowed") is True
        and not out_path.is_file()
        and not schema.in_scope_assets
        and not schema.out_of_scope_assets
        and not schema.vulnerability_rules
        and list(schema.parsed_sources or []) == ["baseline_program_handle"]
    ):
        check_dict["allowed"] = False
        check_dict["status"] = "missing_program_scope_schema"
        check_dict["schema_parsed"] = False
        check_dict["violated_rules"] = list(check_dict.get("violated_rules") or []) + [
            "missing_program_scope_schema"
        ]
        check_dict["recommended_action"] = "parse_program_scope_schema_first"
        check_dict["rationale"] = (
            f"Fail-closed: no persisted or supplied ProgramScopeSchema exists for '{schema.program_handle}'. "
            "Parse the program scope before testing."
        )
    payload: Dict[str, Any] = {
        "ok": True,
        "action": "program-schema-evaluate",
        **check_dict,
        "dry_run": dry_run,
        "schema_path": str(out_path) if out_path.is_file() else None,
        "schema": schema.to_dict(),
    }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _cmd_program_schema_evaluate_finding(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.program_scope_schema import (
        build_or_load_program_scope_schema,
        evaluate_finding_against_program_schema,
    )

    finding = _read_json_payload(
        ns.finding_json,
        ns.finding_file,
        stdin_data,
        nested_keys=("finding", "finding_json", "findingJson"),
        label="finding",
    )
    raw_handle = ns.handle or stdin_data.get("program_handle") or stdin_data.get("handle") or finding.get("program_handle")
    handle = validate_handle(raw_handle)
    reports_dir = _resolve_reports_dir(
        _coalesce_str(ns.reports_dir, stdin_data, "reports_dir", "reportsDir") or None,
        rfchunt_root,
    )
    dry_run = _coalesce_bool(ns.dry_run, stdin_data, "dry_run", "dryRun", default=False)
    allow_net_req = _coalesce_bool(ns.allow_network, stdin_data, "allow_network", "allowNetwork", default=False)
    allow_net = bool(allow_net_req and not dry_run and os.environ.get("RFCHUNT_OFFLINE") != "1")

    schema = build_or_load_program_scope_schema(
        handle,
        policy_text=_coalesce_str(None, stdin_data, "policy_text", "policyText"),
        structured_scopes=stdin_data.get("structured_scopes") if isinstance(stdin_data.get("structured_scopes"), list) else None,
        scope_exclusions=stdin_data.get("scope_exclusions") if isinstance(stdin_data.get("scope_exclusions"), list) else None,
        reports_dir=reports_dir,
        discovered_email_rules=stdin_data.get("discovered_email_rules") if isinstance(stdin_data.get("discovered_email_rules"), Mapping) else None,
        allow_network=allow_net,
        dry_run=dry_run,
        persist=not dry_run,
    )
    verdict = evaluate_finding_against_program_schema(schema, finding)
    payload = {
        "ok": True,
        "action": "program-schema-evaluate-finding",
        **verdict.to_dict(),
    }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _cmd_cyberstrike_provision(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.cyberstrike_ai_bridge import discover_cyberstrike_installation
    from engine.tool_provisioner import ToolProvisioner

    dry_run = _coalesce_bool(ns.dry_run, stdin_data, "dry_run", "dryRun", default=False)
    force = _coalesce_bool(ns.force, stdin_data, "force", default=False)

    inst_before = discover_cyberstrike_installation(repo_root=rfchunt_root)
    if os.environ.get("RFCHUNT_OFFLINE") == "1":
        payload = {
            "ok": False,
            "action": "cyberstrike-provision",
            "status": "offline_blocked",
            "installed": bool(inst_before.installed),
            "installed_now": False,
            "is_shallow_clone": bool(inst_before.is_shallow_clone),
            "repo_root": inst_before.repo_root,
            "binary_path": inst_before.binary_path,
            "method": "offline_blocked",
            "detail": "Refused CyberStrikeAI provisioning because RFCHUNT_OFFLINE=1",
            "error": "RFCHUNT_OFFLINE=1",
        }
        print(json.dumps(payload, indent=2))
        return 2

    if dry_run:
        payload = {
            "ok": False,
            "action": "cyberstrike-provision",
            "status": "dry_run_blocked",
            "installed": bool(inst_before.installed),
            "installed_now": False,
            "is_shallow_clone": bool(inst_before.is_shallow_clone),
            "repo_root": inst_before.repo_root,
            "binary_path": inst_before.binary_path,
            "method": "dry_run_blocked",
            "detail": "Skipped CyberStrikeAI provisioning under --dry-run",
            "error": "dry_run=True",
        }
        print(json.dumps(payload, indent=2))
        return 2

    with _AutoprovisionLock(rfchunt_root, owner="rfchunt_bridge_cli:cyberstrike-provision") as acquired:
        if not acquired:
            inst_cur = discover_cyberstrike_installation(repo_root=rfchunt_root)
            payload = {
                "ok": False,
                "action": "cyberstrike-provision",
                "status": "lock_held",
                "installed": bool(inst_cur.installed),
                "installed_now": False,
                "is_shallow_clone": bool(inst_cur.is_shallow_clone),
                "repo_root": inst_cur.repo_root,
                "binary_path": inst_cur.binary_path,
                "method": "lock_held",
                "detail": "Another autoprovision process currently holds tools/.autoprovision.lock",
                "error": "autoprovision_lock_held",
            }
            print(json.dumps(payload, indent=2))
            return 2

        prov = ToolProvisioner(repo_root=rfchunt_root, allow_in_tests=True)
        tool_status = prov.ensure_tool("cyberstrike_ai", force=force)
        inst_after = discover_cyberstrike_installation(repo_root=rfchunt_root)
        ok = bool(inst_after.installed and not inst_after.is_shallow_clone and tool_status.installed)
        payload = {
            "ok": ok,
            "action": "cyberstrike-provision",
            "status": "installed" if ok else (tool_status.method or "provision_failed"),
            "installed": ok,
            "installed_now": bool(tool_status.installed_now),
            "is_shallow_clone": bool(inst_after.is_shallow_clone),
            "repo_root": inst_after.repo_root,
            "binary_path": inst_after.binary_path,
            "method": tool_status.method,
            "detail": tool_status.detail,
            "error": tool_status.error,
        }
        print(json.dumps(payload, indent=2))
        return 0 if ok else 1


def _cmd_draft_gate_verify(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.lean_formal_verifier import verify_draft_quality_with_lean4

    facts_input: Dict[str, Any] = _read_json_payload(
        ns.facts_json,
        ns.facts_file,
        stdin_data,
        nested_keys=("candidate_facts", "facts"),
        label="draft-gate facts",
    )
    # Merge any top-level candidate overrides passed alongside `candidate_facts` on stdin
    for k, v in stdin_data.items():
        if k not in ("candidate_facts", "facts", "lean_dir", "rfchunt_root", "rfchuntRoot", "timeout"):
            facts_input.setdefault(k, v)

    override_fields = (
        ("target_synced_to_latest_upstream", ns.target_synced_to_latest_upstream),
        ("program_schema_parsed", ns.program_schema_parsed),
        ("violates_program_schema_rule", ns.violates_program_schema_rule),
        ("is_program_testing_freeze_active", ns.is_program_testing_freeze_active),
        ("is_deprecated_sdk_or_asset", ns.is_deprecated_sdk_or_asset),
        ("is_helper_string_only_no_deployed_sink", ns.is_helper_string_only_no_deployed_sink),
        ("is_unchained_open_redirect", ns.is_unchained_open_redirect),
        ("is_offline_outbound_path_rewrite_only", ns.is_offline_outbound_path_rewrite_only),
        ("requires_self_hosted_instance_evidence", ns.requires_self_hosted_instance_evidence),
        ("has_self_hosted_instance_evidence", ns.has_self_hosted_instance_evidence),
        ("requires_ai_usage_disclosure", ns.requires_ai_usage_disclosure),
        ("has_ai_usage_disclosure", ns.has_ai_usage_disclosure),
        ("runtime_environment_faithful", ns.runtime_environment_faithful),
        ("requires_developer_policy_misconfig", ns.requires_developer_policy_misconfig),
    )
    for key, raw_val in override_fields:
        parsed_b = _parse_optional_bool(raw_val)
        if parsed_b is not None:
            facts_input[key] = parsed_b

    reports_dir_str = _coalesce_str(ns.reports_dir, stdin_data, "reports_dir", "reportsDir")
    if reports_dir_str:
        facts_input["reports_dir"] = str(_resolve_reports_dir(reports_dir_str, rfchunt_root))
    elif "reports_dir" not in facts_input:
        facts_input["reports_dir"] = str((rfchunt_root / "reports").resolve())

    lean_dir_str = _coalesce_str(None, stdin_data, "lean_dir", "leanDir")
    lean_dir = Path(lean_dir_str).expanduser().resolve() if lean_dir_str else (rfchunt_root / "formal" / "lean4")
    timeout_val = ns.timeout if ns.timeout is not None else stdin_data.get("timeout")
    if timeout_val is not None:
        timeout_val = float(timeout_val)

    res = verify_draft_quality_with_lean4(
        facts_input,
        lean_dir=lean_dir,
        timeout_seconds=timeout_val,
    )
    payload = {
        "ok": True,
        "action": "draft-gate-verify",
        **res,
    }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _guard_broken_acdso_backend(acdso_src: Optional[str] = None) -> None:
    """
    `acdso.__init__` defers importing sklearn/scipy until attribute access
    (`ACDSOClassifier`, etc.). If Windows Application Control or missing binary
    wheels block a native `.pyd` inside sklearn/scipy, probing here lets
    `acdso_bounty_ml` fall back cleanly to `stdlib_rfchunt_parity_fallback`
    instead of crashing mid-fit.
    """
    if acdso_src and acdso_src not in sys.path:
        sys.path.insert(0, acdso_src)
    else:
        resolved = _resolve_acdso_src_path(None)
        if resolved and resolved not in sys.path:
            sys.path.insert(0, resolved)
    try:
        from acdso import ACDSOClassifier, ACDSORanker, ACDSOSurvivalAnalyzer  # type: ignore  # noqa: F401
    except (ImportError, OSError):
        for mod_name in list(sys.modules):
            if mod_name == "acdso" or mod_name.startswith("acdso."):
                sys.modules.pop(mod_name, None)
        sys.modules["acdso"] = None  # type: ignore[assignment]


def _cmd_bounty_ml_train(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.acdso_bounty_ml import train_and_save_bounty_ml_model

    dry_run = _coalesce_bool(ns.dry_run, stdin_data, "dry_run", "dryRun", default=False)
    acdso_src = _resolve_acdso_src_path(
        _coalesce_str(ns.acdso_src_path, stdin_data, "acdso_src_path", "acdsoSrcPath") or None
    )
    _guard_broken_acdso_backend(acdso_src)
    rl_state = _resolve_rl_state_path(
        _coalesce_str(ns.rl_state_path, stdin_data, "rl_state_path", "rlStatePath") or None,
        rfchunt_root,
    )
    res = train_and_save_bounty_ml_model(
        rl_state_path=rl_state,
        acdso_src_path=acdso_src,
        dry_run=dry_run,
        run_benchmark=True,
    )
    payload = {"ok": True, "action": "bounty-ml-train", "rl_state_path": rl_state, "acdso_src_path": acdso_src, **res}
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _cmd_bounty_ml_calibration(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.acdso_bounty_ml import DEFAULT_MODEL_CARD_PATH

    card_path_str = _coalesce_str(ns.card_path, stdin_data, "card_path", "cardPath")
    card_path = _resolve_model_card_path(card_path_str or None, rfchunt_root, DEFAULT_MODEL_CARD_PATH)
    if card_path.is_file():
        card = json.loads(card_path.read_text(encoding="utf-8", errors="replace"))
        cal = card.get("calibration_diagnostics") or {}
        payload = {
            "ok": True,
            "action": "bounty-ml-calibration",
            "card_path": str(card_path),
            "backend_label": card.get("backend_label", "unknown"),
            "trained_at_utc": card.get("trained_at_utc", ""),
            "calibration_diagnostics": cal,
            "epistemic_invariants": card.get("epistemic_invariants") or {},
        }
    else:
        payload = {
            "ok": True,
            "action": "bounty-ml-calibration",
            "card_path": str(card_path),
            "backend_label": "not_trained_yet",
            "calibration_diagnostics": {
                "n_samples": 0,
                "positive_valid_count": 0,
                "calibration_confidence": "NOT_TRAINED",
                "small_sample_warning": "Model card not found; run bounty-ml-train first.",
                "low_positive_sample_guard_active": True,
            },
        }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _cmd_bounty_money_targets(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.bounty_money_engine import select_paid_cash_targets

    cash_only = _coalesce_bool(ns.cash_only, stdin_data, "cash_only", "cashOnly", default=True)
    rl_state = _resolve_rl_state_path(
        _coalesce_str(ns.rl_state_path, stdin_data, "rl_state_path", "rlStatePath") or None,
        rfchunt_root,
    )
    res = select_paid_cash_targets(rl_state_path=rl_state, cash_only=cash_only)
    payload = {"ok": True, "action": "bounty-money-targets", "rl_state_path": rl_state, **res}
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _discover_default_drafts_file(rfchunt_root: Path) -> Optional[Path]:
    for base in (
        rfchunt_root / "reports" / "hackerone",
        REPO_ROOT.parent / "rfchunt" / "reports" / "hackerone",
        Path(r"d:\harfile\rfchunt\reports\hackerone"),
        Path(r"c:\harfile\rfchunt\reports\hackerone"),
    ):
        for fname in ("portal_drafts_17.json", "portal_drafts.json", "staged_drafts.json"):
            cand = base / fname
            if cand.is_file():
                return cand.resolve()
    return None


def _cmd_bounty_money_triage(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    from engine.bounty_money_engine import BountyMoneyEngine

    drafts_file = _coalesce_str(ns.drafts_file, stdin_data, "drafts_file", "draftsFile")
    drafts_list: List[Dict[str, Any]] = []
    resolved_drafts_source: Optional[str] = None
    if drafts_file:
        p = Path(drafts_file).expanduser().resolve()
        if not p.is_file():
            raise FileNotFoundError(f"Drafts JSON file not found: {p}")
        loaded = json.loads(p.read_text(encoding="utf-8", errors="replace"))
        resolved_drafts_source = str(p)
        if isinstance(loaded, list):
            drafts_list = [d for d in loaded if isinstance(d, dict)]
        elif isinstance(loaded, dict) and isinstance(loaded.get("drafts"), list):
            drafts_list = [d for d in loaded["drafts"] if isinstance(d, dict)]
    elif isinstance(stdin_data.get("drafts"), list):
        drafts_list = [d for d in stdin_data["drafts"] if isinstance(d, dict)]
        resolved_drafts_source = "stdin"
    else:
        auto_file = _discover_default_drafts_file(rfchunt_root)
        if auto_file is not None:
            loaded = json.loads(auto_file.read_text(encoding="utf-8", errors="replace"))
            resolved_drafts_source = str(auto_file)
            if isinstance(loaded, list):
                drafts_list = [d for d in loaded if isinstance(d, dict)]
            elif isinstance(loaded, dict) and isinstance(loaded.get("drafts"), list):
                drafts_list = [d for d in loaded["drafts"] if isinstance(d, dict)]

    dry_run = _coalesce_bool(ns.dry_run, stdin_data, "dry_run", "dryRun", default=False)
    save_local = _coalesce_bool(ns.save_local, stdin_data, "save_local", "saveLocal", default=False)
    push_portal = _coalesce_bool(ns.push_portal, stdin_data, "push_portal", "pushPortal", default=False)
    cash_only = _coalesce_bool(ns.cash_only, stdin_data, "cash_only", "cashOnly", default=True)
    cdp_url = _coalesce_str(ns.cdp_url, stdin_data, "cdp_url", "cdpUrl") or "http://127.0.0.1:9222"
    if not _is_loopback_http_url(cdp_url):
        raise ValueError(
            f"Refusing non-loopback cdp_url {cdp_url!r}: only 127.0.0.1, localhost, or [::1] permitted."
        )
    reports_dir_str = _coalesce_str(ns.reports_dir, stdin_data, "reports_dir", "reportsDir")
    reports_dir = _resolve_reports_dir(reports_dir_str, rfchunt_root) if reports_dir_str else (rfchunt_root / "reports").resolve()
    rl_state = _resolve_rl_state_path(
        _coalesce_str(None, stdin_data, "rl_state_path", "rlStatePath") or None,
        rfchunt_root,
    )

    _guard_broken_acdso_backend()
    eng = BountyMoneyEngine(reports_dir=reports_dir, rl_state_path=rl_state, cash_only=cash_only)
    res = eng.process_candidates_save_and_push(
        drafts_list,
        save_local=save_local,
        push_portal_drafts=push_portal,
        cdp_url=cdp_url,
        dry_run=dry_run,
        auto_submit=False,
        confirm_submit=False,
    )
    payload = {
        "ok": True,
        "action": "bounty-money-triage",
        "drafts_source": resolved_drafts_source,
        "rl_state_path": rl_state,
        **res,
    }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def _cmd_phi_pii_scan(
    ns: argparse.Namespace,
    rfchunt_root: Path,
    stdin_data: Mapping[str, Any],
) -> int:
    import hashlib
    import hmac
    from engine.phi_scanner import PhiScanner, _normalize_scan_profile

    target = _coalesce_str(ns.target, stdin_data, "target", "target_path", "targetPath") or None
    text = _coalesce_str(ns.text, stdin_data, "text", "payload") or None
    profile = _normalize_scan_profile(
        _coalesce_str(ns.profile, stdin_data, "profile", "scan_profile", "scanProfile", default="hackerone")
    )
    no_ml = _coalesce_bool(ns.no_ml, stdin_data, "no_ml", "noMl", default=False)
    no_presidio = _coalesce_bool(ns.no_presidio, stdin_data, "no_presidio", "noPresidio", default=False)
    redact = _coalesce_bool(ns.redact, stdin_data, "redact", default=True)

    if not target and not text:
        raise ValueError("phi-pii-scan requires --target or --text (or stdin 'target'/'text').")

    scanner = PhiScanner(
        enable_ml=not no_ml,
        enable_presidio=not no_presidio,
        scan_profile=profile,
    )

    findings: List[Dict[str, Any]] = []
    suppressed_count = 0
    status = "completed"
    scrubbed_preview = ""
    quarantine_proof: Dict[str, Any] = {}

    if text:
        entities = scanner.guard.detect_entities(text, scan_profile=profile)
        scrubbed, proof = scanner.guard.scrub_and_prove(
            text,
            entities=entities,
            scan_profile=profile,
        )
        for ent in entities:
            findings.append(
                {
                    "rule_id": f"PHI-HIPAA-{ent.entity_type}",
                    "title": f"Exposed HIPAA PHI ({ent.entity_type})",
                    "severity": "CRITICAL" if ent.entity_type in ("SSN", "MRN", "NPI", "MBI", "PAN", "DEA", "PASSPORT", "DRIVERS_LICENSE") else "HIGH",
                    "cwe": "CWE-359",
                    "file_path": "<text>",
                    "line_number": 1,
                    "description": (
                        f"Detected {ent.hipaa_identifier} ({ent.entity_type}) via `{ent.detector_source}` "
                        f"(calibrated={ent.calibrated_confidence:.3f}); redacted to `{ent.zk_commitment}`."
                    ),
                    "evidence": scrubbed[:240],
                    "phi_entity_type": ent.entity_type,
                    "hipaa_identifier": ent.hipaa_identifier,
                    "zk_commitment": ent.zk_commitment,
                    "detector_source": ent.detector_source,
                    "calibrated_confidence": round(ent.calibrated_confidence, 4),
                    "encoding_depth": ent.encoding_depth,
                    "zero_leakage_verified": True,
                }
            )
        scrubbed_preview = scrubbed[:500]
        quarantine_proof = proof.to_dict()
        zero_leakage = bool(proof.zero_leakage_verified)
    else:
        target_p = Path(str(target)).expanduser()
        if not target_p.is_absolute():
            target_p = (Path.cwd() / target_p).resolve()
        res = scanner.scan_repository(
            str(target_p),
            write_redacted_copies=False,
            scan_profile=profile,
        )
        status = str(res.get("status") or "completed")
        suppressed_count = int(res.get("suppressed_fixtures_count") or 0)
        findings = list(res.get("findings") or [])
        scrubbed_preview = "\n".join(str(f.get("evidence") or "") for f in findings[:5])[:500]
        commitments = [str(f.get("zk_commitment")) for f in findings if f.get("zk_commitment")]
        overall_hex = hmac.new(
            b"redactx_salt_overall",
            scrubbed_preview.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
        quarantine_proof = {
            "commitment_hash": overall_hex,
            "proof_epoch_secs": int(time.time()),
            "redacted_entity_count": len(commitments),
            "zero_leakage_verified": bool(res.get("zero_leakage_enforced", True)),
            "entity_commitments": commitments[:50],
        }
        zero_leakage = bool(res.get("zero_leakage_enforced", True))

    payload = {
        "ok": True,
        "action": "phi-pii-scan",
        "status": status,
        "scan_profile": profile,
        "redact": redact,
        "backends": scanner.guard.active_backends,
        "presidio_ready": scanner.guard._presidio is not None,
        "presidio_status_reason": scanner.guard.presidio_status_reason,
        "presidio_anonymizer_available": scanner.guard.presidio_anonymizer_available,
        "gliner_ready": scanner.guard.gliner._ml_model is not None,
        "gliner_backend": scanner.guard.gliner.backend_label,
        "gliner_status_reason": scanner.guard.gliner.status_reason,
        "total_findings": len(findings),
        "suppressed_fixtures_count": suppressed_count,
        "findings": findings,
        "scrubbed_preview": scrubbed_preview,
        "quarantine_proof": quarantine_proof,
        "zero_leakage_verified": zero_leakage,
    }
    print(json.dumps(payload, indent=2, default=str))
    return 0


def build_parser() -> argparse.ArgumentParser:
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument(
        "--rfchunt-root",
        default=None,
        help="Path to RFCHunt root (defaults to mcp/rfchunt, RFCHUNT_ROOT, ../rfchunt, or d:\\harfile\\rfchunt).",
    )
    common.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON output (always enabled).",
    )
    common.add_argument(
        "--stdin",
        action="store_true",
        help="Force reading JSON payload from stdin until EOF.",
    )

    parser = argparse.ArgumentParser(
        description="ModelFusion <-> RFCHunt ProgramScopeSchema, CyberStrikeAI & Lean 4 Bridge CLI.",
        parents=[common],
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    p_build = sub.add_parser(
        "program-schema-build",
        parents=[common],
        help="Build/load and atomically persist a ProgramScopeSchema for a HackerOne program.",
    )
    p_build.add_argument("--handle", default=None, help="Program handle (^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$); optional when provided via stdin JSON.")
    p_build.add_argument("--policy-scopes-url", default=None, help="HackerOne policy_scopes HTTPS URL.")
    p_build.add_argument("--external-url", action="append", default=[], help="Repeatable external criteria/policy HTTPS URL.")
    p_build.add_argument("--policy-text", default=None, help="Inline program policy text.")
    p_build.add_argument("--program-name", default=None, help="Optional human-readable program name.")
    p_build.add_argument("--reports-dir", default=None, help="Reports directory for persisting program_schemas/<handle>.json.")
    p_build.add_argument("--allow-network", action="store_true", default=None, help="Permit SSRF-guarded HTTPS fetching of policy URLs.")
    p_build.add_argument("--dry-run", action="store_true", default=None, help="Do not persist schema or perform network fetches.")

    p_eval = sub.add_parser(
        "program-schema-evaluate",
        parents=[common],
        help="Enforce ProgramScopeSchema before testing a target repo, URL, host, or asset.",
    )
    p_eval.add_argument("--handle", default=None, help="Program handle (^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$); optional when provided via stdin JSON.")
    p_eval.add_argument("--target-repo", default=None, help="Target repository URL or owner/repo slug.")
    p_eval.add_argument("--repo-path", default=None, help="Local git repository checkout path.")
    p_eval.add_argument("--target-url", default=None, help="Target URL.")
    p_eval.add_argument("--host", default=None, help="Target hostname.")
    p_eval.add_argument("--asset-identifier", "--asset", dest="asset_identifier", default=None, help="Structured scope asset identifier.")
    p_eval.add_argument("--mode", choices=["static", "live"], default=None, help="Testing mode (static or live).")
    p_eval.add_argument(
        "--target-synced-to-latest",
        nargs="?",
        const="true",
        default=None,
        help="Whether git checkout is synced to latest upstream (true|false).",
    )
    p_eval.add_argument("--policy-scopes-url", default=None, help="Optional HackerOne policy_scopes HTTPS URL.")
    p_eval.add_argument("--external-url", action="append", default=[], help="Repeatable external policy HTTPS URL.")
    p_eval.add_argument("--policy-text", default=None, help="Optional inline program policy text.")
    p_eval.add_argument("--reports-dir", default=None, help="Reports directory.")
    p_eval.add_argument("--allow-network", action="store_true", default=None, help="Permit SSRF-guarded HTTPS fetching.")
    p_eval.add_argument("--dry-run", action="store_true", default=None, help="Do not persist or fetch over network.")

    p_find = sub.add_parser(
        "program-schema-evaluate-finding",
        parents=[common],
        help="Evaluate a candidate finding JSON against the program's ProgramScopeSchema.",
    )
    p_find.add_argument("--handle", default=None, help="Program handle (^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$); optional when provided via stdin JSON.")
    p_find.add_argument("--finding-json", default=None, help="Candidate finding JSON string (or '-' for stdin).")
    p_find.add_argument("--finding-file", default=None, help="Path to candidate finding JSON file.")
    p_find.add_argument("--reports-dir", default=None, help="Reports directory.")
    p_find.add_argument("--allow-network", action="store_true", default=None, help="Permit SSRF-guarded HTTPS fetching.")
    p_find.add_argument("--dry-run", action="store_true", default=None, help="Do not persist or fetch over network.")

    p_cs = sub.add_parser(
        "cyberstrike-provision",
        parents=[common],
        help="Full-clone Sycun/CyberStrikeAI and provision tools/bin/cyberstrike.exe under autoprovision.lock.",
    )
    p_cs.add_argument("--force", action="store_true", default=None, help="Force re-provision / unshallow / rebuild.")
    p_cs.add_argument("--dry-run", action="store_true", default=None, help="Refuse provisioning fail-closed and report current state.")

    p_dg = sub.add_parser(
        "draft-gate-verify",
        parents=[common],
        help="Machine-verify DraftCandidate facts in Lean 4 kernel via DraftQualityGate.lean.",
    )
    p_dg.add_argument("--facts-json", default=None, help="Candidate facts JSON string (or '-' for stdin).")
    p_dg.add_argument("--facts-file", default=None, help="Path to candidate facts JSON file.")
    p_dg.add_argument("--target-synced-to-latest-upstream", default=None, help="Override true|false.")
    p_dg.add_argument("--program-schema-parsed", default=None, help="Override true|false.")
    p_dg.add_argument("--violates-program-schema-rule", default=None, help="Override true|false.")
    p_dg.add_argument("--is-program-testing-freeze-active", default=None, help="Override true|false.")
    p_dg.add_argument("--is-deprecated-sdk-or-asset", default=None, help="Override true|false.")
    p_dg.add_argument("--is-helper-string-only-no-deployed-sink", default=None, help="Override true|false.")
    p_dg.add_argument("--is-unchained-open-redirect", default=None, help="Override true|false.")
    p_dg.add_argument("--is-offline-outbound-path-rewrite-only", default=None, help="Override true|false.")
    p_dg.add_argument("--requires-self-hosted-instance-evidence", default=None, help="Override true|false.")
    p_dg.add_argument("--has-self-hosted-instance-evidence", default=None, help="Override true|false.")
    p_dg.add_argument("--requires-ai-usage-disclosure", default=None, help="Override true|false.")
    p_dg.add_argument("--has-ai-usage-disclosure", default=None, help="Override true|false.")
    p_dg.add_argument("--runtime-environment-faithful", default=None, help="Override true|false.")
    p_dg.add_argument("--requires-developer-policy-misconfig", default=None, help="Override true|false.")
    p_dg.add_argument("--reports-dir", default=None, help="Reports directory for discovered email rules.")
    p_dg.add_argument("--timeout", type=float, default=None, help="Lean 4 kernel subprocess timeout in seconds.")

    p_ml = sub.add_parser(
        "bounty-ml-train",
        parents=[common],
        help="Train & benchmark the 4-head ACDSO Bounty ML Ensemble on real HackerOne history.",
    )
    p_ml.add_argument("--rl-state-path", default=None, help="Optional path to gmail_h1_rl_state.json.")
    p_ml.add_argument("--acdso-src-path", default=None, help="Optional path to d:\\harfile\\acdso\\src.")
    p_ml.add_argument("--dry-run", action="store_true", default=None, help="Train & benchmark without writing model artifacts.")

    p_cal = sub.add_parser(
        "bounty-ml-calibration",
        parents=[common],
        help="Inspect ACDSO Bounty ML calibration diagnostics (Brier score, 5-bin ECE, and small-sample uncertainty guardrails).",
    )
    p_cal.add_argument("--card-path", default=None, help="Optional path to acdso_bounty_model_card.json.")

    p_mt = sub.add_parser(
        "bounty-money-targets",
        parents=[common],
        help="Rank unlocked paid cash BBP & private invite programs, blocking active testing freezes and VDPs.",
    )
    p_mt.add_argument("--rl-state-path", default=None, help="Optional path to gmail_h1_rl_state.json.")
    p_mt.add_argument("--cash-only", action="store_true", default=None, help="Exclude non-paying VDPs (default: true).")

    p_tr = sub.add_parser(
        "bounty-money-triage",
        parents=[common],
        help="Losslessly triage drafts with ACDSO ML + Lean 4 + ProgramScopeSchema and optionally save locally / push portal drafts (Draft-Only HITL).",
    )
    p_tr.add_argument("--drafts-file", default=None, help="Path to JSON array or {drafts: [...]} file.")
    p_tr.add_argument("--reports-dir", default=None, help="Reports output directory.")
    p_tr.add_argument("--cdp-url", default=None, help="Loopback Chrome DevTools URL (default: http://127.0.0.1:9222).")
    p_tr.add_argument("--cash-only", action="store_true", default=None, help="Exclude non-paying VDPs.")
    p_tr.add_argument("--save-local", action="store_true", default=None, help="Save verified Tier A drafts atomically locally.")
    p_tr.add_argument("--push-portal", action="store_true", default=None, help="Push verified drafts to HackerOne Web Portal Drafts (Draft-Only HITL).")
    p_tr.add_argument("--dry-run", action="store_true", default=None, help="Dry-run without disk or browser side effects.")

    p_phi = sub.add_parser(
        "phi-pii-scan",
        parents=[common],
        help="Run Three-Engine Presidio + GLiNER + RedactX-v3 PHI/PII scan on a file/repo or text payload.",
    )
    p_phi.add_argument("--target", default=None, help="File or repository directory path to scan.")
    p_phi.add_argument("--text", default=None, help="Raw text payload to scan and zero-knowledge scrub.")
    p_phi.add_argument("--profile", choices=["hackerone", "general"], default=None, help="Scan profile (default: hackerone).")
    p_phi.add_argument("--no-ml", action="store_true", default=None, help="Disable GLiNER / ML inference.")
    p_phi.add_argument("--no-presidio", action="store_true", default=None, help="Disable Microsoft Presidio analyzer/anonymizer.")
    p_phi.add_argument("--redact", action="store_true", default=None, help="Include zero-knowledge scrubbed preview (default: true).")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    _configure_stdio_utf8()
    parser = build_parser()
    ns = parser.parse_args(argv)
    try:
        force_stdin = bool(
            getattr(ns, "stdin", False)
            or getattr(ns, "finding_json", None) == "-"
            or getattr(ns, "facts_json", None) == "-"
        )
        has_explicit_argv = bool(
            getattr(ns, "handle", None)
            or (getattr(ns, "finding_json", None) not in (None, "-"))
            or getattr(ns, "finding_file", None)
            or (getattr(ns, "facts_json", None) not in (None, "-"))
            or getattr(ns, "facts_file", None)
            or getattr(ns, "target", None)
            or getattr(ns, "text", None)
        )
        stdin_data = _read_optional_stdin_json(
            force_stdin=force_stdin,
            has_explicit_argv=has_explicit_argv,
        )
        raw_root = ns.rfchunt_root or stdin_data.get("rfchunt_root") or stdin_data.get("rfchuntRoot")
        rfchunt_root = resolve_rfchunt_root(str(raw_root) if raw_root else None)
        _bootstrap_rfchunt_sys_path(rfchunt_root)

        if ns.subcommand == "program-schema-build":
            return _cmd_program_schema_build(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "program-schema-evaluate":
            return _cmd_program_schema_evaluate(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "program-schema-evaluate-finding":
            return _cmd_program_schema_evaluate_finding(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "cyberstrike-provision":
            return _cmd_cyberstrike_provision(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "draft-gate-verify":
            return _cmd_draft_gate_verify(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "bounty-ml-train":
            return _cmd_bounty_ml_train(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "bounty-ml-calibration":
            return _cmd_bounty_ml_calibration(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "bounty-money-targets":
            return _cmd_bounty_money_targets(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "bounty-money-triage":
            return _cmd_bounty_money_triage(ns, rfchunt_root, stdin_data)
        if ns.subcommand == "phi-pii-scan":
            return _cmd_phi_pii_scan(ns, rfchunt_root, stdin_data)
        raise ValueError(f"Unsupported subcommand: {ns.subcommand}")
    except Exception as exc:
        err_payload = {
            "ok": False,
            "action": getattr(ns, "subcommand", None),
            "error": str(exc),
        }
        print(json.dumps(err_payload, indent=2))
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
