#!/usr/bin/env python3
"""
Deterministic Committed-HEAD Local Sync & Integrity Verifier (`scripts/sync_rfchunt_local.py`).
=================================================================================================
Syncs committed `HEAD` from read-only `d:\\harfile\\rfchunt` into local gitignored staging
`d:\\harfile\\ModelFusion\\mcp\\rfchunt` via `git archive HEAD` (never copying dirty working-tree
files), stages `rfchunt-lean-oracle.exe` and `tools/lean4/` when present, preserves
`mcp/rfchunt/.gitignore`, verifies SHA-256 parity against `HEAD`, and runs `lean.exe` proof
audits (`sorry_count == 0`, `custom_axiom_count == 0`) on `DraftQualityGate.lean` and
`ExplorablePathAccuracyInvariants.lean`.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_SOURCE = Path(r"d:\harfile\rfchunt")
REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DEST = REPO_ROOT / "mcp" / "rfchunt"

KEY_PARITY_FILES: Tuple[str, ...] = (
    "engine/program_scope_schema.py",
    "engine/gmail_h1_rl_ingester.py",
    "engine/autonomous_24x7_hunter.py",
    "engine/cyberstrike_ai_bridge.py",
    "engine/scan_accuracy_gate.py",
    "engine/runtime_fidelity_gate.py",
    "formal/lean4/DraftQualityGate.lean",
    "formal/lean4/EvidenceVerifierInvariants.lean",
    "formal/lean4/ExplorablePathAccuracyInvariants.lean",
    "mcp_server.py",
)

LEAN_AUDIT_TARGETS: Tuple[str, ...] = (
    "formal/lean4/DraftQualityGate.lean",
    "formal/lean4/EvidenceVerifierInvariants.lean",
    "formal/lean4/ExplorablePathAccuracyInvariants.lean",
)

_THEOREM_RE = re.compile(
    r"^\s*(?:(?:private|protected|unsafe|noncomputable|partial)\s+)*theorem\s+(«[^»\n]+»'*|[A-Za-z0-9_']+)",
    re.MULTILINE,
)
_SORRY_RE = re.compile(r"\bsorry\b")
_AXIOM_RE = re.compile(
    r"^\s*(?:(?:private|protected|unsafe|noncomputable|partial)\s+)*axiom(?:[ \t]+(«[^»\n]+»'*|[A-Za-z0-9_']+)|(?=\s|$))",
    re.MULTILINE,
)


def _silent_subprocess_kwargs() -> Dict[str, Any]:
    kwargs: Dict[str, Any] = {}
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return kwargs


def _run_git(source: Path, args: List[str], *, text: bool = True) -> subprocess.CompletedProcess[Any]:
    cmd = ["git", "-c", "core.autocrlf=false", "-c", "core.eol=lf", "-C", str(source), *args]
    if text:
        return subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=False,
            **_silent_subprocess_kwargs(),
        )
    return subprocess.run(
        cmd,
        capture_output=True,
        shell=False,
        **_silent_subprocess_kwargs(),
    )


def _strip_relative_prefix(rel_posix: str) -> str:
    """Strips leading `./` and `/` prefixes WITHOUT stripping dotfiles like `.env` or `.agents/`."""
    s = str(rel_posix or "").replace("\\", "/")
    while s.startswith("./"):
        s = s[2:]
    return s.lstrip("/")


def _is_forbidden_stage_path(rel_posix: str) -> bool:
    norm = _strip_relative_prefix(rel_posix)
    if not norm or norm in (".", ".."):
        return True
    parts = norm.split("/")
    if any(p in ("..", ".git") for p in parts):
        return True
    if parts[0] in ("reports", "logs") or any(p.startswith(".pytest_temp") for p in parts):
        return True
    base = parts[-1]
    if base.startswith(".env") and not base.endswith(".example"):
        return True
    if base == ".gitignore" and len(parts) == 1:
        # Root .gitignore in rfchunt must never overwrite ModelFusion's mcp/rfchunt/.gitignore
        return True
    lower_base = base.lower()
    if lower_base.endswith(".db") or ".db-" in lower_base or lower_base.endswith(".sqlite") or lower_base.endswith(".sqlite3"):
        return True
    return False


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str:
    with path.open("rb") as fh:
        return hashlib.file_digest(fh, "sha256").hexdigest()


def _strip_lean_comments_and_strings(source: str) -> str:
    out: List[str] = []
    i = 0
    n = len(source)
    block_depth = 0
    in_line = False
    in_string = False
    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        if in_line:
            if ch in ("\n", "\r"):
                in_line = False
                out.append(ch)
            else:
                out.append(" ")
            i += 1
            continue
        if block_depth > 0:
            if ch == "/" and nxt == "-":
                block_depth += 1
                out.extend((" ", " "))
                i += 2
            elif ch == "-" and nxt == "/":
                block_depth -= 1
                out.extend((" ", " "))
                i += 2
            elif ch in ("\n", "\r"):
                out.append(ch)
                i += 1
            else:
                out.append(" ")
                i += 1
            continue
        if in_string:
            if ch == "\\":
                out.append(" ")
                if i + 1 < n:
                    out.append(source[i + 1] if source[i + 1] in ("\n", "\r") else " ")
                    i += 2
                else:
                    i += 1
            elif ch == '"':
                out.append('"')
                in_string = False
                i += 1
            else:
                out.append(ch if ch in ("\n", "\r") else " ")
                i += 1
            continue
        if ch == "-" and nxt == "-":
            in_line = True
            out.extend((" ", " "))
            i += 2
        elif ch == "/" and nxt == "-":
            block_depth = 1
            out.extend((" ", " "))
            i += 2
        elif ch == '"':
            in_string = True
            out.append('"')
            i += 1
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def discover_lean_binaries(source: Path, dest: Path) -> Tuple[Optional[Path], Optional[Path]]:
    """Dynamically discovers `lean.exe` and `lake.exe` without mutating Registry or PATH."""
    exe_ext = ".exe" if os.name == "nt" else ""
    lean_candidates: List[Path] = [
        dest / "tools" / "lean4" / "lean-4.36.0-windows" / "bin" / f"lean{exe_ext}",
        source / "tools" / "lean4" / "lean-4.36.0-windows" / "bin" / f"lean{exe_ext}",
        Path.home() / ".elan" / "bin" / f"lean{exe_ext}",
    ]
    lake_candidates: List[Path] = [
        dest / "tools" / "lean4" / "lean-4.36.0-windows" / "bin" / f"lake{exe_ext}",
        source / "tools" / "lean4" / "lean-4.36.0-windows" / "bin" / f"lake{exe_ext}",
        Path.home() / ".elan" / "bin" / f"lake{exe_ext}",
    ]
    for base_tools in (dest / "tools" / "lean4", source / "tools" / "lean4"):
        if base_tools.is_dir():
            for match in sorted(base_tools.glob(f"*/bin/lean{exe_ext}")):
                lean_candidates.append(match)
            for match in sorted(base_tools.glob(f"*/bin/lake{exe_ext}")):
                lake_candidates.append(match)

    which_lean = shutil.which("lean")
    if which_lean:
        lean_candidates.append(Path(which_lean))
    which_lake = shutil.which("lake")
    if which_lake:
        lake_candidates.append(Path(which_lake))

    lean_bin = next((p.resolve() for p in lean_candidates if p.is_file()), None)
    lake_bin = next((p.resolve() for p in lake_candidates if p.is_file()), None)
    return lean_bin, lake_bin


def _audit_lean_targets(dest: Path, source: Path) -> Dict[str, Any]:
    lean_bin, lake_bin = discover_lean_binaries(source, dest)
    lean_dir = dest / "formal" / "lean4"
    results: List[Dict[str, Any]] = []
    all_ok = True

    for rel_path in LEAN_AUDIT_TARGETS:
        fpath = dest / rel_path
        if not fpath.is_file():
            all_ok = False
            results.append(
                {
                    "file": rel_path,
                    "exists": False,
                    "sorry_count": -1,
                    "custom_axiom_count": -1,
                    "theorem_count": 0,
                    "kernel_checked": False,
                    "ok": False,
                    "error": f"Missing Lean file: {fpath}",
                }
            )
            continue

        raw_text = fpath.read_text(encoding="utf-8", errors="replace")
        code = _strip_lean_comments_and_strings(raw_text)
        theorems = _THEOREM_RE.findall(code)
        sorry_count = len(_SORRY_RE.findall(code))
        custom_axiom_count = len(_AXIOM_RE.findall(code))

        kernel_checked = False
        kernel_error: Optional[str] = None
        if lean_bin is not None:
            # Prefer `lake env lean <file>` if lakefile exists so imports resolve cleanly,
            # falling back to direct `lean.exe <file>` check.
            if lake_bin is not None and (lean_dir / "lakefile.toml").is_file():
                cmd = [str(lake_bin), "env", str(lean_bin), str(fpath)]
                cwd = str(lean_dir)
            else:
                cmd = [str(lean_bin), str(fpath)]
                cwd = str(lean_dir if lean_dir.is_dir() else dest)
            proc = subprocess.run(
                cmd,
                cwd=cwd,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                shell=False,
                timeout=180,
                **_silent_subprocess_kwargs(),
            )
            combined_out = "\n".join(part for part in (proc.stdout, proc.stderr) if part).strip()
            has_sorry_warn = "uses 'sorry'" in combined_out.lower()
            if proc.returncode == 0 and not has_sorry_warn:
                kernel_checked = True
            else:
                kernel_checked = False
                kernel_error = combined_out[:500] or f"lean exited {proc.returncode}"
                if has_sorry_warn:
                    sorry_count = max(sorry_count, 1)

        file_ok = (
            sorry_count == 0
            and custom_axiom_count == 0
            and len(theorems) > 0
            and (kernel_checked if lean_bin is not None else True)
        )
        if not file_ok:
            all_ok = False
        results.append(
            {
                "file": rel_path,
                "exists": True,
                "sorry_count": sorry_count,
                "custom_axiom_count": custom_axiom_count,
                "theorem_count": len(theorems),
                "kernel_checked": kernel_checked,
                "kernel_error": kernel_error,
                "ok": file_ok,
            }
        )

    return {
        "lean_binary": str(lean_bin) if lean_bin else None,
        "lake_binary": str(lake_bin) if lake_bin else None,
        "all_ok": all_ok,
        "targets": results,
    }


def _build_lean_oracle_if_requested(dest: Path, source: Path) -> Dict[str, Any]:
    lean_bin, lake_bin = discover_lean_binaries(source, dest)
    lean_dir = dest / "formal" / "lean4"
    if lake_bin is None or not (lean_dir / "lakefile.toml").is_file():
        return {
            "built": False,
            "skipped": True,
            "reason": "lake binary or lakefile.toml not found",
        }
    env = os.environ.copy()
    if lean_bin is not None:
        env["PATH"] = f"{lean_bin.parent}{os.pathsep}{env.get('PATH', '')}"
    proc = subprocess.run(
        [str(lake_bin), "build", "DraftQualityGate", "ExplorablePathAccuracyInvariants", "rfchunt-lean-oracle"],
        cwd=str(lean_dir),
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=300,
        **_silent_subprocess_kwargs(),
    )
    return {
        "built": proc.returncode == 0,
        "skipped": False,
        "returncode": proc.returncode,
        "stdout": (proc.stdout or "")[-1000:],
        "stderr": (proc.stderr or "")[-1000:],
    }


def _sync_from_head(source: Path, dest: Path) -> Dict[str, Any]:
    dest.mkdir(parents=True, exist_ok=True)
    gitignore_path = dest / ".gitignore"
    preserved_gitignore: Optional[bytes] = (
        gitignore_path.read_bytes() if gitignore_path.is_file() else None
    )

    readme_path = dest / "README.md"
    existing_readme_bytes: Optional[bytes] = (
        readme_path.read_bytes() if readme_path.is_file() else None
    )

    arch_proc = _run_git(source, ["archive", "--format=tar", "HEAD"], text=False)
    if arch_proc.returncode != 0:
        err_txt = (arch_proc.stderr or b"").decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"git archive HEAD failed: {err_txt}")

    dest_resolved = dest.resolve()
    extracted_count = 0
    skipped_forbidden = 0
    readme_updated = False

    with tarfile.open(fileobj=io.BytesIO(arch_proc.stdout), mode="r:") as tf:
        for member in tf.getmembers():
            norm = _strip_relative_prefix(member.name)
            if not norm or norm == "pax_global_header":
                continue
            if member.issym() or member.islnk():
                continue
            if _is_forbidden_stage_path(norm):
                skipped_forbidden += 1
                continue

            out_path = (dest_resolved / norm).resolve()
            if not (out_path == dest_resolved or out_path.is_relative_to(dest_resolved)):
                raise ValueError(f"Tar member escapes destination directory: {member.name!r}")

            if member.isdir():
                out_path.mkdir(parents=True, exist_ok=True)
                continue
            if not member.isfile():
                continue

            fobj = tf.extractfile(member)
            if fobj is None:
                continue
            with fobj:
                data = fobj.read()

            if norm == "README.md":
                if existing_readme_bytes is not None and (
                    existing_readme_bytes == data
                    or existing_readme_bytes.replace(b"\r\n", b"\n") == data.replace(b"\r\n", b"\n")
                ):
                    continue
                readme_updated = True

            out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_bytes(data)
            extracted_count += 1

    if preserved_gitignore is not None:
        gitignore_path.write_bytes(preserved_gitignore)

    # Stage prebuilt LeanGate oracle binary if present in --source
    oracle_copied = False
    src_oracle = source / "formal" / "lean4" / ".lake" / "build" / "bin" / "rfchunt-lean-oracle.exe"
    if src_oracle.is_file():
        for dst_oracle in (
            dest / "formal" / "lean4" / ".lake" / "build" / "bin" / "rfchunt-lean-oracle.exe",
            dest / "tools" / "bin" / "rfchunt-lean-oracle.exe",
        ):
            dst_oracle.parent.mkdir(parents=True, exist_ok=True)
            if not dst_oracle.is_file() or _sha256_file(dst_oracle) != _sha256_file(src_oracle):
                shutil.copy2(src_oracle, dst_oracle)
            oracle_copied = True

    # Copy tools/lean4/ from --source if missing in --dest
    lean4_tools_copied = False
    src_lean4 = source / "tools" / "lean4"
    dst_lean4 = dest / "tools" / "lean4"
    if src_lean4.is_dir() and not dst_lean4.exists():
        shutil.copytree(src_lean4, dst_lean4, dirs_exist_ok=True)
        lean4_tools_copied = True

    return {
        "extracted_count": extracted_count,
        "skipped_forbidden": skipped_forbidden,
        "readme_updated": readme_updated,
        "gitignore_preserved": gitignore_path.is_file(),
        "oracle_copied": oracle_copied,
        "lean4_tools_copied": lean4_tools_copied,
    }


def _verify_parity_against_head(source: Path, dest: Path) -> Dict[str, Any]:
    entries: List[Dict[str, Any]] = []
    all_match = True

    for rel_path in KEY_PARITY_FILES:
        show_proc = _run_git(source, ["show", f"HEAD:{rel_path}"], text=False)
        if show_proc.returncode != 0:
            all_match = False
            entries.append(
                {
                    "path": rel_path,
                    "ok": False,
                    "error": f"Missing in source HEAD: {rel_path}",
                }
            )
            continue
        head_sha = _sha256_bytes(show_proc.stdout)
        dest_file = dest / rel_path
        if not dest_file.is_file():
            all_match = False
            entries.append(
                {
                    "path": rel_path,
                    "ok": False,
                    "head_sha256": head_sha,
                    "dest_sha256": None,
                    "error": f"Missing in dest: {dest_file}",
                }
            )
            continue
        dest_sha = _sha256_file(dest_file)
        ok = head_sha == dest_sha
        if not ok:
            all_match = False
        entries.append(
            {
                "path": rel_path,
                "ok": ok,
                "head_sha256": head_sha,
                "dest_sha256": dest_sha,
            }
        )

    # Verify LeanGate oracle parity if built in source
    src_oracle = source / "formal" / "lean4" / ".lake" / "build" / "bin" / "rfchunt-lean-oracle.exe"
    dst_oracle = dest / "formal" / "lean4" / ".lake" / "build" / "bin" / "rfchunt-lean-oracle.exe"
    if src_oracle.is_file():
        src_sha = _sha256_file(src_oracle)
        dst_sha = _sha256_file(dst_oracle) if dst_oracle.is_file() else None
        ok = dst_sha == src_sha
        if not ok:
            all_match = False
        entries.append(
            {
                "path": "formal/lean4/.lake/build/bin/rfchunt-lean-oracle.exe",
                "ok": ok,
                "head_sha256": src_sha,
                "dest_sha256": dst_sha,
            }
        )

    gitignore_ok = (dest / ".gitignore").is_file()
    if not gitignore_ok:
        all_match = False

    return {
        "all_match": all_match,
        "gitignore_preserved": gitignore_ok,
        "files": entries,
    }


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        description="Sync committed HEAD of read-only RFCHunt repo into local gitignored mcp/rfchunt staging."
    )
    parser.add_argument(
        "--source",
        default=str(DEFAULT_SOURCE),
        help="Read-only source RFCHunt git repository (default: d:\\harfile\\rfchunt).",
    )
    parser.add_argument(
        "--dest",
        default=str(DEFAULT_DEST),
        help="Local gitignored destination staging directory (default: mcp/rfchunt).",
    )
    parser.add_argument(
        "--verify-only",
        action="store_true",
        help="Only verify SHA-256 parity against HEAD and Lean 4 proof invariants without modifying --dest.",
    )
    parser.add_argument(
        "--build-lean",
        action="store_true",
        help="Run `lake build` in --dest/formal/lean4 before auditing proofs.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit structured JSON summary to stdout.",
    )
    ns = parser.parse_args(argv)

    source = Path(ns.source).expanduser().resolve()
    dest = Path(ns.dest).expanduser().resolve()

    if not (source / ".git").exists():
        err_payload = {
            "ok": False,
            "error": f"Source is not a git repository: {source}",
            "source": str(source),
            "dest": str(dest),
        }
        print(json.dumps(err_payload, indent=2) if ns.json else err_payload["error"], file=sys.stderr if not ns.json else sys.stdout)
        return 2

    rev_proc = _run_git(source, ["rev-parse", "--short", "HEAD"])
    full_rev_proc = _run_git(source, ["rev-parse", "HEAD"])
    if rev_proc.returncode != 0 or full_rev_proc.returncode != 0:
        err_payload = {
            "ok": False,
            "error": f"Failed to resolve HEAD in {source}: {rev_proc.stderr.strip()}",
        }
        print(json.dumps(err_payload, indent=2) if ns.json else err_payload["error"], file=sys.stderr if not ns.json else sys.stdout)
        return 2

    head_short = rev_proc.stdout.strip()
    head_full = full_rev_proc.stdout.strip()

    sync_info: Optional[Dict[str, Any]] = None
    if not ns.verify_only:
        sync_info = _sync_from_head(source, dest)

    build_info: Optional[Dict[str, Any]] = None
    if ns.build_lean and not ns.verify_only:
        build_info = _build_lean_oracle_if_requested(dest, source)

    parity = _verify_parity_against_head(source, dest)
    lean_audit = _audit_lean_targets(dest, source)

    overall_ok = bool(parity["all_match"] and lean_audit["all_ok"])
    if build_info is not None and not build_info.get("skipped") and not build_info.get("built"):
        overall_ok = False

    summary: Dict[str, Any] = {
        "ok": overall_ok,
        "verify_only": bool(ns.verify_only),
        "source": str(source),
        "dest": str(dest),
        "head_commit": head_short,
        "head_commit_full": head_full,
        "sync": sync_info,
        "lean_build": build_info,
        "parity": parity,
        "lean_audit": lean_audit,
    }

    if ns.json:
        print(json.dumps(summary, indent=2))
    else:
        status_str = "PASS" if overall_ok else "FAIL"
        print(f"[{status_str}] RFCHunt HEAD={head_short} -> {dest}")
        if sync_info is not None:
            print(
                f"  Synced {sync_info['extracted_count']} files "
                f"(oracle_copied={sync_info['oracle_copied']}, gitignore_preserved={sync_info['gitignore_preserved']})"
            )
        print(f"  Parity: {sum(1 for f in parity['files'] if f['ok'])}/{len(parity['files'])} files match HEAD")
        print(f"  Lean audit: all_ok={lean_audit['all_ok']} (lean={lean_audit['lean_binary']})")

    return 0 if overall_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
