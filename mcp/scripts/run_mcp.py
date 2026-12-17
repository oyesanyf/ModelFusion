#!/usr/bin/env python3
"""ModelFusion Universal MCP Server Python Launcher.

Runs ModelFusion Master CLI in Model Context Protocol (MCP) stdio mode
following the MCP Component Binary Priority Law:
  climcp.exe -> cliide.exe -> clibrowser.exe -> cli.exe
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional


def _silent_kwargs() -> Dict[str, Any]:
    if sys.platform != "win32":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        "startupinfo": si,
    }


def resolve_cli_binary(repo_root: Path) -> Optional[str]:
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    candidates: List[Path] = [
        repo_root / "mcp" / "bin" / "climcp.exe",
        repo_root / "target" / "release" / "climcp.exe",
    ]
    if local_app:
        candidates.append(Path(local_app) / "HugOS MCP" / "bin" / "climcp.exe")

    candidates.extend([
        repo_root / "IDE" / "bin" / "cliide.exe",
    ])
    if local_app:
        candidates.append(Path(local_app) / "HugOS IDE" / "bin" / "cliide.exe")

    candidates.append(repo_root / "browser" / "bin" / "clibrowser.exe")
    if local_app:
        candidates.append(Path(local_app) / "HugOS Browser" / "bin" / "clibrowser.exe")

    candidates.extend([
        repo_root / "mcp" / "bin" / "cli.exe",
        repo_root / "target" / "release" / "cli.exe",
        repo_root / "IDE" / "bin" / "cli.exe",
        repo_root / "browser" / "bin" / "cli.exe",
    ])
    if local_app:
        candidates.extend([
            Path(local_app) / "HugOS MCP" / "bin" / "cli.exe",
            Path(local_app) / "HugOS IDE" / "bin" / "cli.exe",
            Path(local_app) / "HugOS Browser" / "bin" / "cli.exe",
            Path(local_app) / "Programs" / "ModelFusion" / "cli.exe",
        ])

    for cand in candidates:
        if cand.is_file():
            return str(cand)

    for exe_name in ("climcp.exe", "cliide.exe", "clibrowser.exe", "cli.exe", "climcp", "cli"):
        found = shutil.which(exe_name)
        if found:
            return found
    return None


def resolve_db_path(repo_root: Path) -> Optional[str]:
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    candidates: List[Path] = [
        repo_root / "IDE" / "db" / "hf_models.db",
    ]
    if local_app:
        candidates.append(Path(local_app) / "HugOS IDE" / "db" / "hf_models.db")
    candidates.append(repo_root / "db" / "hf_models.db")

    for cand in candidates:
        if cand.is_file():
            return str(cand)
    return None


def main(argv: Optional[List[str]] = None) -> int:
    script_dir = Path(__file__).resolve().parent
    repo_root = script_dir.parent.parent
    cli_bin = resolve_cli_binary(repo_root)
    if not cli_bin:
        sys.stderr.write(
            "[ERROR] ModelFusion Master CLI (climcp.exe / cliide.exe / clibrowser.exe / cli.exe) not found. "
            "Build via 'cargo build --release --bin cli' or install HugOS MCP / IDE.\n"
        )
        return 1

    mcp_args = ["--mcp"]
    db_path = resolve_db_path(repo_root)
    if db_path:
        mcp_args.extend(["--db-path", db_path])
    extra_args = list(sys.argv[1:] if argv is None else argv)
    if extra_args:
        mcp_args.extend(extra_args)

    proc = subprocess.run([cli_bin, *mcp_args], **_silent_kwargs())
    return int(proc.returncode)


if __name__ == "__main__":
    raise SystemExit(main())
