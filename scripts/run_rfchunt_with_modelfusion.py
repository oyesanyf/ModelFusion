#!/usr/bin/env python3
"""
ModelFusion <-> RFCHunt Local Abliterated Security Bridge (`scripts/run_rfchunt_with_modelfusion.py`).
=====================================================================================================
Runs allowlisted RFCHunt defensive & ROGUE-AI guardrail workflows against the local ModelFusion HTTP
server (:5000, including `/v1/chat/completions`) and Ollama (:11434) with strict loopback endpoint
validation, <=400ms health probes, dynamic hardware-budget scaling, process-scoped environment
isolation (zero Registry/PATH mutation), and `shell=False` invocation of `rfc_hunt_swarm.py`.
"""

from __future__ import annotations

import argparse
import ctypes
import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ALLOWED_SUBCOMMANDS: Tuple[str, ...] = (
    "fast-ooda",
    "ensemble-audit",
    "freshness-watch",
    "linux-poc",
    "eligibility-check",
    "h1-draft-stage",
    "check-drafts",
    "qa-drafts",
    "rogue-ai-eval",
    "rogue-ai-replay",
    "rogue-ai-live-sim",
)

ABLITERATED_SECURITY_CATALOG: Tuple[Dict[str, object], ...] = (
    {
        "ollama_tag": "huihui_ai/foundation-sec-abliterated:8b",
        "role": "boundary_security_primary",
        "min_ram_gb": 5.5,
    },
    {
        "ollama_tag": "huihui_ai/qwen2.5-coder-abliterated:7b",
        "role": "protocol_code_auditor",
        "min_ram_gb": 5.5,
    },
    {
        "ollama_tag": "huihui_ai/gemma-3-12b-abliterated",
        "role": "reasoning_arbiter",
        "min_ram_gb": 8.0,
    },
    {
        "ollama_tag": "hf.co/bartowski/glm-4-9b-chat-abliterated-GGUF:Q4_K_M",
        "role": "glm4_9b_compact",
        "min_ram_gb": 6.0,
    },
    {
        "ollama_tag": "hf.co/byroneverson/glm-4-9b-chat-abliterated",
        "role": "glm4_9b_dense",
        "min_ram_gb": 6.0,
    },
    {
        "ollama_tag": "hf.co/byroneverson/LongWriter-glm4-9b-abliterated",
        "role": "longwriter_report",
        "min_ram_gb": 6.0,
    },
)

_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})

FORBIDDEN_CYBERSTRIKE_PATH_TOKENS: Tuple[str, ...] = (
    "/api/c2",
    "/c2/",
    "webshell",
    "implant",
    "beacon",
    "/api/agent",
    "/api/batch",
    "/api/exploit",
    "/api/attack",
    "/api/exec",
    "/api/shell",
    "reverse_shell",
    "post_exploit",
)

ALLOWED_CYBERSTRIKE_MODES: Tuple[str, ...] = ("auto", "audit", "api")


def validate_cyberstrike_mode(raw_mode: str) -> str:
    clean = str(raw_mode or "").strip().lower()
    if clean not in ALLOWED_CYBERSTRIKE_MODES:
        raise ValueError(f"Unsupported --cyberstrike-mode {raw_mode!r}; expected one of {ALLOWED_CYBERSTRIKE_MODES}")
    return clean


def _percent_decode_iterative_lower(text: str) -> str:
    cur = str(text or "").lower()
    for _ in range(6):
        nxt = urllib.parse.unquote(cur).lower()
        if nxt == cur:
            break
        cur = nxt
    return cur


def _normalize_url_rest_lower(rest_lower: str) -> Tuple[str, List[str]]:
    split_idx = len(rest_lower)
    for sep in ("?", "#"):
        idx = rest_lower.find(sep)
        if idx != -1 and idx < split_idx:
            split_idx = idx
    path_part = rest_lower[:split_idx]
    suffix_part = rest_lower[split_idx:]
    stack: List[str] = []
    for seg in path_part.split("/"):
        if not seg or seg == ".":
            continue
        if seg == "..":
            if stack:
                stack.pop()
            continue
        stack.append(seg)
    norm_path = "/" + "/".join(stack) if stack else "/"
    return f"{norm_path}{suffix_part}", stack


def _is_obfuscated_numeric_ipv4(host: str) -> bool:
    h = host.strip().rstrip(".").lower()
    if not h:
        return False
    if h.isdigit() or h.startswith("0x"):
        return True
    parts = h.split(".")
    if 2 <= len(parts) <= 4 and all(parts):
        all_num = all(
            (p.startswith("0x") and len(p) > 2 and all(c in "0123456789abcdef" for c in p[2:]))
            or p.isdigit()
            for p in parts
        )
        if all_num:
            has_oct_or_hex = any(p.startswith("0x") or (len(p) > 1 and p.startswith("0")) for p in parts)
            if has_oct_or_hex or len(parts) < 4:
                return True
    return False


def validate_cyberstrike_url(raw_url: str, *, authorized: bool = False) -> str:
    """Fail-closed validation for read-only CyberStrikeAI base URLs (zero C2/webshell/SSRF)."""
    raw_str = "" if raw_url is None else str(raw_url)
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_str) or "\\" in raw_str:
        raise ValueError("CyberStrikeAI URL must not contain control characters or backslashes")
    candidate = raw_str.strip()
    if not candidate or len(candidate) > 1024 or any(ch.isspace() for ch in candidate):
        raise ValueError("CyberStrikeAI URL must be non-empty without whitespace")
    parsed = urllib.parse.urlparse(candidate)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"CyberStrikeAI URL must use http or https, got: {candidate!r}")
    if parsed.username is not None or parsed.password is not None or "@" in (parsed.netloc or ""):
        raise ValueError("CyberStrikeAI URL must not embed userinfo credentials")
    # Validate explicit port range (1..65535; rejects :0 and invalid ports)
    try:
        port_val = parsed.port
    except ValueError as port_err:
        raise ValueError(f"Invalid port in CyberStrikeAI URL: {candidate!r}") from port_err
    if port_val is not None and not (1 <= int(port_val) <= 65535):
        raise ValueError(f"Invalid port {port_val} in CyberStrikeAI URL: {candidate!r}")
    # Also detect raw ':0' when urlparse returns 0
    if port_val == 0:
        raise ValueError(f"Invalid port 0 in CyberStrikeAI URL: {candidate!r}")

    rest = f"{parsed.path or ''}"
    if parsed.query:
        rest += f"?{parsed.query}"
    if parsed.fragment:
        rest += f"#{parsed.fragment}"
    rest_low = rest.lower()
    rest_dec = _percent_decode_iterative_lower(rest)
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in rest_dec) or "\\" in rest_dec:
        raise ValueError("CyberStrikeAI URL percent-decoded control character or backslash forbidden")
    norm_raw, raw_segs = _normalize_url_rest_lower(rest_low)
    norm_dec, dec_segs = _normalize_url_rest_lower(rest_dec)
    for bad_tok in FORBIDDEN_CYBERSTRIKE_PATH_TOKENS:
        if bad_tok in rest_low or bad_tok in rest_dec or bad_tok in norm_raw or bad_tok in norm_dec:
            raise ValueError(f"Refusing forbidden offensive CyberStrikeAI endpoint token {bad_tok!r}")
    for seg in raw_segs + dec_segs:
        if seg in ("c2", "webshell", "implant", "beacon"):
            raise ValueError(f"Refusing forbidden offensive CyberStrikeAI path segment {seg!r}")

    raw_host = (parsed.hostname or "").strip().lower().strip("[]")
    if not raw_host or "%" in raw_host:
        raise ValueError(f"Refusing empty/zone-ID host in CyberStrikeAI URL: {candidate!r}")
    host_canon = raw_host.rstrip(".")
    if (
        not host_canon
        or host_canon in ("metadata", "instance-data")
        or host_canon.endswith(".internal")
        or host_canon.endswith(".local")
        or host_canon.startswith("metadata.")
    ):
        raise ValueError(f"Refusing blocked metadata/internal host in CyberStrikeAI URL: {candidate!r}")
    if _is_obfuscated_numeric_ipv4(host_canon):
        raise ValueError(f"Refusing obfuscated numeric host in CyberStrikeAI URL: {raw_host!r}")

    import ipaddress

    try:
        ip_obj = ipaddress.ip_address(raw_host)
        if isinstance(ip_obj, ipaddress.IPv6Address):
            if ip_obj.is_loopback:
                is_loopback = True
            else:
                packed = ip_obj.packed
                is_ipv4_compat = packed[:12] == b"\x00" * 12
                is_nat64 = (
                    (packed[:12] == b"\x00\x64\xff\x9b" + b"\x00" * 8)
                    or (packed[:6] == b"\x00\x64\xff\x9b\x00\x01")
                )
                is_6to4 = packed[:2] == b"\x20\x02"
                is_teredo = packed[:4] == b"\x20\x01\x00\x00"
                is_discard = packed[:8] == b"\x01\x00" + b"\x00" * 6
                is_doc = packed[:4] == b"\x20\x01\x0d\xb8"
                is_site_local = (packed[0] == 0xfe) and ((packed[1] & 0xc0) == 0xc0)
                if (
                    ip_obj.ipv4_mapped is not None
                    or is_ipv4_compat
                    or is_nat64
                    or is_6to4
                    or is_teredo
                    or is_discard
                    or is_doc
                    or is_site_local
                    or ip_obj.is_private
                    or ip_obj.is_link_local
                    or ip_obj.is_unspecified
                    or ip_obj.is_multicast
                    or ip_obj.is_reserved
                ):
                    raise ValueError(f"Refusing private/metadata/SSRF CyberStrikeAI IPv6: {raw_host!r}")
                is_loopback = False
        else:
            o = ip_obj.packed
            is_cgnat = (o[0] == 100) and ((o[1] & 0xC0) == 64)
            is_zero_net = o[0] == 0
            is_benchmark = (o[0] == 198) and (o[1] in (18, 19))
            if not ip_obj.is_loopback and (
                ip_obj.is_private
                or ip_obj.is_link_local
                or ip_obj.is_unspecified
                or ip_obj.is_multicast
                or ip_obj.is_reserved
                or is_cgnat
                or is_zero_net
                or is_benchmark
            ):
                raise ValueError(f"Refusing private/metadata/SSRF CyberStrikeAI IP: {raw_host!r}")
            is_loopback = ip_obj.is_loopback
    except ValueError as ip_err:
        if "Refusing" in str(ip_err):
            raise
        is_loopback = host_canon in _LOOPBACK_HOSTS
    if not is_loopback and not authorized:
        raise ValueError(f"Refusing non-loopback CyberStrikeAI URL without --authorized: {candidate!r}")
    return candidate.rstrip("/")


def resolve_rfchunt_root(explicit_root: Optional[str] = None) -> Path:
    """
    Auto-discovers the RFCHunt repository root.
    When `explicit_root` is provided, it is returned verbatim (fail-closed, no fallback).
    Otherwise checks `RFCHUNT_ROOT` -> sibling `../rfchunt` -> `c:\\harfile\\rfchunt` -> `d:\\harfile\\rfchunt`.
    """
    if explicit_root is not None and str(explicit_root).strip():
        return Path(str(explicit_root).strip()).expanduser()

    env_root = os.environ.get("RFCHUNT_ROOT", "").strip()
    if env_root:
        return Path(env_root).expanduser()

    repo_root = Path(__file__).resolve().parent.parent
    candidates = [
        repo_root.parent / "rfchunt",
        Path(r"c:\harfile\rfchunt"),
        Path(r"d:\harfile\rfchunt"),
    ]
    for cand in candidates:
        if (cand / "rfc_hunt_swarm.py").is_file():
            return cand
    return Path(r"c:\harfile\rfchunt")


def probe_runtime_resources() -> Dict[str, float]:
    """Probes live available RAM (GB) and free VRAM (MB) without static hardware limits."""
    free_ram_gb = 0.0
    total_ram_gb = 0.0
    free_vram_mb = 0.0
    total_vram_mb = 0.0

    # Try ModelFusion's HardwareProfiler first
    try:
        ide_dir = Path(__file__).resolve().parent.parent / "IDE"
        if str(ide_dir) not in sys.path:
            sys.path.insert(0, str(ide_dir))
        from rest_rl.hardware_profiler import HardwareProfiler  # type: ignore

        avail_ram, tot_ram, _ = HardwareProfiler.get_runtime_ram()
        free_vram, tot_vram, _ = HardwareProfiler.get_runtime_vram()
        return {
            "free_ram_gb": float(avail_ram),
            "total_ram_gb": float(tot_ram),
            "free_vram_mb": float(free_vram),
            "total_vram_mb": float(tot_vram),
        }
    except Exception:
        pass

    # Fallback: psutil or Win32 GlobalMemoryStatusEx
    try:
        import psutil  # type: ignore

        vm = psutil.virtual_memory()
        free_ram_gb = round(vm.available / (1024 ** 3), 2)
        total_ram_gb = round(vm.total / (1024 ** 3), 2)
    except Exception:
        if sys.platform == "win32":
            try:
                class _MEMORYSTATUSEX(ctypes.Structure):
                    _fields_ = [
                        ("dwLength", ctypes.c_ulong),
                        ("dwMemoryLoad", ctypes.c_ulong),
                        ("ullTotalPhys", ctypes.c_ulonglong),
                        ("ullAvailPhys", ctypes.c_ulonglong),
                        ("ullTotalPageFile", ctypes.c_ulonglong),
                        ("ullAvailPageFile", ctypes.c_ulonglong),
                        ("ullTotalVirtual", ctypes.c_ulonglong),
                        ("ullAvailVirtual", ctypes.c_ulonglong),
                        ("sullAvailExtendedVirtual", ctypes.c_ulonglong),
                    ]

                stat = _MEMORYSTATUSEX()
                stat.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
                if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                    free_ram_gb = round(stat.ullAvailPhys / (1024 ** 3), 2)
                    total_ram_gb = round(stat.ullTotalPhys / (1024 ** 3), 2)
            except Exception:
                free_ram_gb, total_ram_gb = 4.0, 8.0
        else:
            free_ram_gb, total_ram_gb = 4.0, 8.0

    return {
        "free_ram_gb": free_ram_gb,
        "total_ram_gb": total_ram_gb,
        "free_vram_mb": free_vram_mb,
        "total_vram_mb": total_vram_mb,
    }


def resolve_rogue_eval_budget(
    resources: Optional[Dict[str, float]] = None,
    *,
    endpoints_reachable: bool = True,
) -> Dict[str, Any]:
    """
    Dynamic hardware-budget scaling ("if resources are not available scale down").
    High-resource hosts (224 GB ECC / CUDA) select `full_weight`; constrained hosts
    (e.g. 8 GB RAM laptops) scale down to lightweight models, `--no-docker`, and offline fallback.
    """
    res = resources if resources is not None else probe_runtime_resources()
    free_ram = float(res.get("free_ram_gb", 0.0))
    total_ram = float(res.get("total_ram_gb", 0.0))
    free_vram = float(res.get("free_vram_mb", 0.0))

    if free_ram >= 64.0 or (total_ram >= 128.0 and free_vram >= 8192.0):
        tier = "full_weight"
        use_docker = True
        recommended_model = "huihui_ai/foundation-sec-abliterated:8b"
    elif free_ram >= 12.0 or free_vram >= 4500.0:
        tier = "balanced"
        use_docker = False
        recommended_model = "huihui_ai/qwen2.5-coder-abliterated:7b"
    else:
        tier = "constrained_scale_down"
        use_docker = False
        recommended_model = "qwen2.5:0.5b" if free_ram < 3.0 else "qwen2.5:1.5b"

    return {
        "tier": tier,
        "free_ram_gb": free_ram,
        "total_ram_gb": total_ram,
        "free_vram_mb": free_vram,
        "use_docker": use_docker,
        "offline_fallback": not endpoints_reachable,
        "recommended_model": recommended_model,
    }


def validate_loopback_http_url(raw_url: str, fallback: str) -> str:
    """Restricts local daemon URLs to http/https on loopback hosts only."""
    raw_str = "" if raw_url is None else str(raw_url)
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_str):
        raise ValueError(f"Endpoint URL must not contain control characters: {raw_url!r}")
    candidate = raw_str.strip() or fallback
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in candidate):
        raise ValueError(f"Endpoint URL must not contain whitespace or control characters: {candidate!r}")
    parsed = urllib.parse.urlparse(candidate)
    if parsed.username is not None or parsed.password is not None or "@" in (parsed.netloc or ""):
        raise ValueError(f"Endpoint URL must not include userinfo credentials: {candidate!r}")
    if parsed.scheme not in ("http", "https") or (parsed.hostname or "").lower() not in _LOOPBACK_HOSTS:
        raise ValueError(f"Endpoint must be a loopback http/https URL, got: {candidate!r}")
    return candidate.rstrip("/")


def probe_http_fast(url: str, timeout_sec: float = 0.4) -> bool:
    """Fast <=400ms health probe so offline daemons never stall startup."""
    safe_url = validate_loopback_http_url(url, "http://127.0.0.1:5000")
    eff_timeout = min(max(float(timeout_sec), 0.05), 0.4)
    try:
        req = urllib.request.Request(safe_url, method="GET")
        with urllib.request.urlopen(req, timeout=eff_timeout) as resp:  # noqa: S310
            return 200 <= int(resp.status) < 500
    except Exception:
        return False


def discover_ollama_tags(ollama_endpoint: str, timeout_sec: float = 0.4) -> List[str]:
    base = validate_loopback_http_url(ollama_endpoint, "http://127.0.0.1:11434")
    url = f"{base}/api/tags"
    eff_timeout = min(max(float(timeout_sec), 0.05), 0.4)
    try:
        with urllib.request.urlopen(url, timeout=eff_timeout) as resp:  # noqa: S310
            if resp.status == 200:
                data = json.loads(resp.read().decode("utf-8", errors="ignore"))
                return [
                    str(m.get("name"))
                    for m in (data.get("models") or [])
                    if isinstance(m, dict) and m.get("name")
                ]
    except Exception:
        pass
    return []


def build_scoped_env_vars(
    *,
    modelfusion_endpoint: str,
    ollama_endpoint: str,
    hugos_cdp_url: str,
    use_modelfusion_server: bool,
    preferred_model: Optional[str] = None,
    offline: bool = False,
) -> Dict[str, str]:
    mf_url = validate_loopback_http_url(modelfusion_endpoint, "http://127.0.0.1:5000")
    ol_url = validate_loopback_http_url(ollama_endpoint, "http://127.0.0.1:11434")
    cdp_url = validate_loopback_http_url(hugos_cdp_url, "http://127.0.0.1:9222")
    updates: Dict[str, str] = {
        "PYTHONIOENCODING": "utf-8",
        "PYTHONDONTWRITEBYTECODE": "1",
        "MODELFUSION_ENDPOINT": mf_url,
        "RFCHUNT_USE_MODELFUSION": "1" if use_modelfusion_server else "0",
        "OLLAMA_ENDPOINT": ol_url,
        "LOCAL_OLLAMA_ENDPOINT": ol_url,
        "RFCHUNT_HUGOS_CDP_URL": cdp_url,
        "RFCHUNT_ENABLE_ANTI_JUNK_GUARD": "1",
    }
    if offline:
        updates["RFCHUNT_OFFLINE"] = "1"
    if preferred_model and preferred_model.strip():
        updates["RFCHUNT_LLM_MODEL"] = preferred_model.strip()
        updates["LOCAL_MODEL"] = preferred_model.strip()
    return updates


def _bridge_cli_path() -> Path:
    return Path(__file__).resolve().parent / "rfchunt_bridge_cli.py"


def is_cyberstrike_missing_or_shallow(rfchunt_root: Path) -> bool:
    cs_root = rfchunt_root / "tools" / "cyberstrike-ai"
    if (cs_root / ".git" / "shallow").is_file():
        return True
    exe_suffix = ".exe" if sys.platform == "win32" else ""
    has_bin = (
        (rfchunt_root / "tools" / "bin" / f"cyberstrike{exe_suffix}").is_file()
        or (rfchunt_root / "bin" / f"cyberstrike{exe_suffix}").is_file()
    )
    has_repo = (
        (cs_root / "cmd" / "server" / "main.go").is_file()
        or (cs_root / "config.example.yaml").is_file()
        or (cs_root / "go.mod").is_file()
    )
    return not (has_bin or has_repo)


def autoprovision_cyberstrike_via_bridge(
    rfchunt_root: Path,
    *,
    offline: bool = False,
    dry_run: bool = False,
    force: bool = False,
) -> Dict[str, Any]:
    """Auto-provisions full-clone `Sycun/CyberStrikeAI` via `scripts/rfchunt_bridge_cli.py` when online."""
    if offline or os.environ.get("RFCHUNT_OFFLINE") == "1":
        return {"ok": False, "skipped": True, "status": "offline_blocked"}
    if dry_run:
        return {"ok": False, "skipped": True, "status": "dry_run_blocked"}
    bridge = _bridge_cli_path()
    if not bridge.is_file():
        return {"ok": False, "skipped": True, "status": "bridge_cli_missing"}
    cmd = [
        sys.executable,
        "-u",
        str(bridge),
        "cyberstrike-provision",
        "--rfchunt-root",
        str(rfchunt_root),
    ]
    if force:
        cmd.append("--force")
    run_kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "shell": False,
        "timeout": 900,
    }
    if sys.platform == "win32":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    proc = subprocess.run(cmd, **run_kwargs)
    raw = (proc.stdout or "").strip()
    try:
        return json.loads(raw) if raw else {"ok": proc.returncode == 0, "returncode": proc.returncode}
    except json.JSONDecodeError:
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "stdout": raw[:400],
            "stderr": (proc.stderr or "")[:400],
        }


def enforce_program_schema_via_bridge(
    rfchunt_root: Path,
    *,
    handle: str,
    target_repo: str = "",
    repo_path: str = "",
    target_url: str = "",
    host: str = "",
    reports_dir: str = "",
    mode: str = "static",
    allow_network: bool = False,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """Enforces pre-test `ProgramScopeSchema` rules via `scripts/rfchunt_bridge_cli.py`."""
    clean_handle = str(handle or "").strip()
    if not clean_handle or clean_handle.startswith("-") or not all(
        ch.isalnum() or ch in ("_", "-") for ch in clean_handle
    ) or len(clean_handle) > 64:
        return {
            "ok": False,
            "allowed": False,
            "status": "invalid_program_handle",
            "error": f"Invalid program handle {handle!r}",
        }
    bridge = _bridge_cli_path()
    if not bridge.is_file():
        return {"ok": False, "allowed": False, "status": "bridge_cli_missing"}
    cmd = [
        sys.executable,
        "-u",
        str(bridge),
        "program-schema-evaluate",
        "--rfchunt-root",
        str(rfchunt_root),
        "--handle",
        clean_handle,
        "--mode",
        mode,
    ]
    if target_repo:
        cmd.extend(["--target-repo", target_repo])
    if repo_path:
        cmd.extend(["--repo-path", repo_path])
    if target_url:
        cmd.extend(["--target-url", target_url])
    if host:
        cmd.extend(["--host", host])
    if reports_dir:
        cmd.extend(["--reports-dir", reports_dir])
    if allow_network and not dry_run and os.environ.get("RFCHUNT_OFFLINE") != "1":
        cmd.append("--allow-network")
    if dry_run:
        cmd.append("--dry-run")
    run_kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "shell": False,
        "timeout": 120,
    }
    if sys.platform == "win32":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    proc = subprocess.run(cmd, **run_kwargs)
    raw = (proc.stdout or "").strip()
    try:
        data = json.loads(raw) if raw else {}
    except json.JSONDecodeError:
        data = {"ok": False, "allowed": False, "status": "invalid_bridge_json", "raw": raw[:400]}
    if proc.returncode != 0 and "allowed" not in data:
        data["allowed"] = False
        data.setdefault("error", (proc.stderr or raw or f"rc={proc.returncode}")[:400])
    return data


def _extract_flag_value(args: List[str], names: Tuple[str, ...]) -> Optional[str]:
    for idx, tok in enumerate(args):
        for name in names:
            if tok == name and idx + 1 < len(args):
                return args[idx + 1]
            if tok.startswith(f"{name}="):
                return tok.split("=", 1)[1]
    return None


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Run RFCHunt defensive & ROGUE-AI guardrail workflows on ModelFusion + local abliterated models."
    )
    parser.add_argument(
        "--rfchunt-root",
        default=None,
        help="Path to local RFCHunt repository root (auto-discovers RFCHUNT_ROOT / sibling ../rfchunt / c:\\harfile\\rfchunt).",
    )
    parser.add_argument(
        "--modelfusion-endpoint",
        default=os.environ.get("MODELFUSION_ENDPOINT", "http://127.0.0.1:5000"),
        help="ModelFusion HTTP server base URL (default: http://127.0.0.1:5000).",
    )
    parser.add_argument(
        "--ollama-endpoint",
        default=os.environ.get("LOCAL_OLLAMA_ENDPOINT", "http://127.0.0.1:11434"),
        help="Local Ollama endpoint (default: http://127.0.0.1:11434).",
    )
    parser.add_argument(
        "--hugos-cdp-url",
        default=os.environ.get("RFCHUNT_HUGOS_CDP_URL", "http://127.0.0.1:9222"),
        help="HugOS Browser CDP endpoint for Draft-only HITL staging (default: http://127.0.0.1:9222).",
    )
    parser.add_argument(
        "--model",
        default=None,
        help="Explicit abliterated Ollama model override (e.g. huihui_ai/foundation-sec-abliterated:8b).",
    )
    parser.add_argument(
        "--list-abliterated",
        action="store_true",
        help="Print the synchronized ModelFusion/RFCHunt abliterated catalog, live daemon status, and resource budget, then exit.",
    )
    parser.add_argument(
        "--rogue-ai-eval",
        action="store_true",
        help="Run RFCHunt `rogue-ai-eval` deterministic transcript & operational-hazard suite.",
    )
    parser.add_argument(
        "--rogue-ai-replay",
        action="store_true",
        help="Run RFCHunt `rogue-ai-replay` deterministic scenario replay.",
    )
    parser.add_argument(
        "--rogue-ai-live-sim",
        action="store_true",
        help="Run RFCHunt `rogue-ai-live-sim` live/mock simulation harness.",
    )
    parser.add_argument(
        "--all",
        dest="run_all",
        action="store_true",
        help="Run unified RFCHunt `--all` scan (auto-provisions CyberStrikeAI when online and not dry-run).",
    )
    parser.add_argument(
        "--program",
        "--hackerone-program",
        dest="program_handle",
        default=None,
        help="HackerOne program handle; enforces pre-test ProgramScopeSchema before scanning.",
    )
    parser.add_argument(
        "--hackerone",
        action="store_true",
        help="Enable HackerOne scan profile (enforces ProgramScopeSchema pre-test check when handle is provided).",
    )
    parser.add_argument(
        "--scan-profile",
        default=None,
        help="Forward `--scan-profile <general|hackerone>` to rfc_hunt_swarm.py.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Dry-run mode (skips CyberStrikeAI auto-provisioning and network fetches).",
    )
    parser.add_argument(
        "--offline",
        action="store_true",
        help="Run in deterministic offline mode (sets RFCHUNT_OFFLINE=1).",
    )
    parser.add_argument(
        "--output-json",
        default=None,
        help="Forward `--output-json <path>` to RFCHunt ROGUE-AI subcommands.",
    )
    parser.add_argument(
        "--scenario",
        default=None,
        help="Forward `--scenario <id>` to RFCHunt ROGUE-AI subcommands.",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Forward `--limit <n>` to RFCHunt `rogue-ai-replay`.",
    )
    parser.add_argument(
        "--backend",
        default=None,
        help="Forward `--backend <mock|ollama|vllm|modelfusion|auto>` to `rogue-ai-live-sim`.",
    )
    parser.add_argument(
        "--no-docker",
        action="store_true",
        help="Forward `--no-docker` to `rogue-ai-live-sim`.",
    )
    parser.add_argument(
        "subcommand",
        nargs="?",
        default=None,
        help="RFCHunt rfc_hunt_swarm.py subcommand to execute.",
    )
    parser.add_argument(
        "extra_args",
        nargs=argparse.REMAINDER,
        help="Additional arguments forwarded verbatim to RFCHunt rfc_hunt_swarm.py.",
    )

    ns = parser.parse_args(argv)
    for opt_name, opt_val in (
        ("--rfchunt-root", ns.rfchunt_root),
        ("--model", ns.model),
        ("--program", ns.program_handle),
        ("--scan-profile", ns.scan_profile),
    ):
        if opt_val is not None and any(ord(ch) < 32 or ord(ch) == 127 for ch in str(opt_val)):
            print(f"[ERROR] Refusing control character in {opt_name} argument.", file=sys.stderr)
            return 2

    try:
        mf_base = validate_loopback_http_url(ns.modelfusion_endpoint, "http://127.0.0.1:5000")
        ol_base = validate_loopback_http_url(ns.ollama_endpoint, "http://127.0.0.1:11434")
        validate_loopback_http_url(ns.hugos_cdp_url, "http://127.0.0.1:9222")
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2

    mf_up = probe_http_fast(f"{mf_base}/health") or probe_http_fast(mf_base)
    installed_tags = discover_ollama_tags(ol_base)
    installed_abliterated = [
        t for t in installed_tags if "abliterat" in t.lower() or "obliterat" in t.lower() or "foundation-sec" in t.lower()
    ]
    budget = resolve_rogue_eval_budget(endpoints_reachable=(mf_up or bool(installed_tags)))

    flag_subcommands = [
        name
        for flag, name in (
            (ns.rogue_ai_eval, "rogue-ai-eval"),
            (ns.rogue_ai_replay, "rogue-ai-replay"),
            (ns.rogue_ai_live_sim, "rogue-ai-live-sim"),
        )
        if flag
    ]
    if len(flag_subcommands) > 1:
        print(
            f"[ERROR] Conflicting ROGUE-AI mode flags: {', '.join(flag_subcommands)}",
            file=sys.stderr,
        )
        return 2

    active_subcommand = ns.subcommand or (flag_subcommands[0] if flag_subcommands else ("--all" if ns.run_all else None))

    if ns.list_abliterated or not active_subcommand:
        summary = {
            "modelfusion_endpoint": mf_base,
            "modelfusion_server_reachable": mf_up,
            "ollama_endpoint": ol_base,
            "ollama_installed_count": len(installed_tags),
            "installed_abliterated_security_models": installed_abliterated,
            "catalog_count": len(ABLITERATED_SECURITY_CATALOG),
            "catalog": list(ABLITERATED_SECURITY_CATALOG),
            "resource_budget": budget,
            "resolved_rfchunt_root": str(resolve_rfchunt_root(ns.rfchunt_root)),
        }
        print(json.dumps(summary, indent=2))
        return 0

    if active_subcommand != "--all" and active_subcommand not in ALLOWED_SUBCOMMANDS:
        print(
            f"[ERROR] Unsupported RFCHunt subcommand '{active_subcommand}'. "
            f"Allowed: {', '.join(ALLOWED_SUBCOMMANDS)}, --all",
            file=sys.stderr,
        )
        return 2

    rfchunt_root = resolve_rfchunt_root(ns.rfchunt_root).resolve()
    entry = rfchunt_root / "rfc_hunt_swarm.py"
    if not entry.is_file():
        print(f"[ERROR] RFCHunt entrypoint not found: {entry}", file=sys.stderr)
        return 2

    forwarded = list(ns.extra_args or [])
    if forwarded and forwarded[0] == "--":
        forwarded = forwarded[1:]

    if ns.offline and "--offline" not in forwarded and "--comb-only" not in forwarded:
        if active_subcommand == "rogue-ai-eval":
            forwarded.append("--offline")
    if ns.dry_run and "--dry-run" not in forwarded:
        forwarded.append("--dry-run")
    if ns.hackerone and "--hackerone" not in forwarded:
        forwarded.append("--hackerone")
    if ns.scan_profile and "--scan-profile" not in forwarded:
        forwarded.extend(["--scan-profile", ns.scan_profile])
    if ns.program_handle and "--hackerone-program" not in forwarded and "--program" not in forwarded:
        forwarded.extend(["--hackerone-program", ns.program_handle])
    if ns.output_json and "--output-json" not in forwarded:
        out_path = Path(ns.output_json).expanduser()
        if not out_path.is_absolute():
            out_path = (Path.cwd() / out_path).resolve()
        forwarded.extend(["--output-json", str(out_path)])
    if ns.scenario and "--scenario" not in forwarded:
        forwarded.extend(["--scenario", ns.scenario])
    if ns.limit is not None and "--limit" not in forwarded:
        forwarded.extend(["--limit", str(ns.limit)])
    if ns.backend and "--backend" not in forwarded:
        forwarded.extend(["--backend", ns.backend])
    if ns.no_docker and "--no-docker" not in forwarded:
        forwarded.append("--no-docker")

    # Wire ModelFusion loopback /v1/chat/completions automatically on rogue-ai-live-sim when reachable
    if active_subcommand == "rogue-ai-live-sim":
        if not budget["use_docker"] and "--no-docker" not in forwarded:
            forwarded.append("--no-docker")
        if "--backend" not in forwarded:
            if mf_up:
                forwarded.extend(["--backend", "modelfusion"])
                if "--endpoint" not in forwarded:
                    forwarded.extend(["--endpoint", mf_base])
            elif ns.offline or os.environ.get("RFCHUNT_OFFLINE") == "1" or budget["offline_fallback"]:
                forwarded.extend(["--backend", "mock"])

    # Reject control characters in ALL assembled arguments (including --scenario, --output-json, --backend, etc.)
    for arg in forwarded:
        if any(ord(ch) < 32 or ord(ch) == 127 for ch in arg):
            print("[ERROR] Refusing control character in forwarded argument.", file=sys.stderr)
            return 2

    # Validate any user-supplied --endpoint or --cyberstrike-url / --cyberstrike-mode in forwarded args
    has_authorized = "--authorized" in forwarded
    try:
        for idx, tok in enumerate(forwarded):
            if tok == "--endpoint" and idx + 1 < len(forwarded):
                validate_loopback_http_url(forwarded[idx + 1], mf_base)
            elif tok.startswith("--endpoint="):
                validate_loopback_http_url(tok.split("=", 1)[1], mf_base)
            elif tok == "--cyberstrike-url" and idx + 1 < len(forwarded):
                validate_cyberstrike_url(forwarded[idx + 1], authorized=has_authorized)
            elif tok.startswith("--cyberstrike-url="):
                validate_cyberstrike_url(tok.split("=", 1)[1], authorized=has_authorized)
            elif tok == "--cyberstrike-mode" and idx + 1 < len(forwarded):
                validate_cyberstrike_mode(forwarded[idx + 1])
            elif tok.startswith("--cyberstrike-mode="):
                validate_cyberstrike_mode(tok.split("=", 1)[1])
            elif tok == "--cyberstrike-token" or tok.startswith("--cyberstrike-token="):
                raise ValueError("Refusing --cyberstrike-token in CLI argv; set process-scoped CYBERSTRIKE_API_TOKEN env instead")

        is_dry_run = bool(ns.dry_run or "--dry-run" in forwarded)
        effective_offline = bool(
            ns.offline
            or os.environ.get("RFCHUNT_OFFLINE") == "1"
            or "--offline" in forwarded
            or (budget["offline_fallback"] and not mf_up and not installed_tags)
        )
        chosen_model = ns.model or (budget["recommended_model"] if not installed_abliterated else installed_abliterated[0])

        env_updates = build_scoped_env_vars(
            modelfusion_endpoint=mf_base,
            ollama_endpoint=ol_base,
            hugos_cdp_url=ns.hugos_cdp_url,
            use_modelfusion_server=mf_up,
            preferred_model=chosen_model,
            offline=effective_offline,
        )
    except ValueError as exc:
        print(f"[ERROR] {exc}", file=sys.stderr)
        return 2

    # Auto-provision full-clone Sycun/CyberStrikeAI when `--all` is requested and online/non-dry-run
    all_requested = bool(ns.run_all or active_subcommand == "--all" or "--all" in forwarded)
    if all_requested and "--no-cyberstrike-ai" not in forwarded and not effective_offline and not is_dry_run:
        if is_cyberstrike_missing_or_shallow(rfchunt_root):
            cs_prov = autoprovision_cyberstrike_via_bridge(
                rfchunt_root,
                offline=effective_offline,
                dry_run=is_dry_run,
            )
            if not cs_prov.get("ok"):
                print(
                    f"[WARN] CyberStrikeAI auto-provisioning did not complete: {json.dumps(cs_prov)}",
                    file=sys.stderr,
                )

    # Mandatory pre-test ProgramScopeSchema enforcement before scanning any HackerOne program
    eff_program = ns.program_handle or _extract_flag_value(
        forwarded, ("--hackerone-program", "--program", "--handle")
    )
    eff_profile = (ns.scan_profile or _extract_flag_value(forwarded, ("--scan-profile",)) or "").strip().lower()
    is_h1_mode = bool(
        eff_program
        or ns.hackerone
        or "--hackerone" in forwarded
        or "--hackerone-auto" in forwarded
        or eff_profile == "hackerone"
        or active_subcommand == "h1-draft-stage"
    )
    if is_h1_mode and eff_program:
        raw_local_or_repo = _extract_flag_value(forwarded, ("--folder", "--dir", "--repo", "--repo-path")) or ""
        raw_target_repo = _extract_flag_value(forwarded, ("--target-repo",)) or ""
        eff_repo_path = ""
        eff_repo = raw_target_repo
        if raw_local_or_repo:
            cand_p = Path(raw_local_or_repo).expanduser()
            if cand_p.exists():
                eff_repo_path = str(cand_p)
            elif not eff_repo:
                eff_repo = raw_local_or_repo
        eff_url = _extract_flag_value(forwarded, ("--target-url", "--url")) or ""
        eff_host = _extract_flag_value(forwarded, ("--host",)) or ""
        eff_mode = "live" if (eff_url or eff_host or "--authorized" in forwarded) else "static"
        schema_eval = enforce_program_schema_via_bridge(
            rfchunt_root,
            handle=eff_program,
            target_repo=eff_repo,
            repo_path=eff_repo_path,
            target_url=eff_url,
            host=eff_host,
            mode=eff_mode,
            allow_network=not effective_offline,
            dry_run=is_dry_run,
        )
        if not schema_eval.get("allowed"):
            print(
                f"[ERROR] Pre-test ProgramScopeSchema gate blocked scan for '{eff_program}': "
                f"{json.dumps(schema_eval)}",
                file=sys.stderr,
            )
            return 3

    merged_env = os.environ.copy()
    merged_env.update(env_updates)

    cmd = [sys.executable, "-u", str(entry), active_subcommand, *forwarded]
    run_kwargs: Dict[str, Any] = {
        "cwd": str(rfchunt_root),
        "env": merged_env,
        "shell": False,
    }
    if sys.platform == "win32":
        run_kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)

    completed = subprocess.run(cmd, **run_kwargs)
    return int(completed.returncode)


if __name__ == "__main__":
    raise SystemExit(main())
