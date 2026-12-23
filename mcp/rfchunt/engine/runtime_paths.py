"""Writable runtime path resolution for bundled RFCHunt / RAPTOR MCP servers."""

from __future__ import annotations

import os
from pathlib import Path
import tempfile
from typing import Optional


def get_default_writable_state_dir() -> Path:
    """Returns the per-user writable state directory for HugOS IDE RFCHunt runtime files."""
    if os.name == "nt":
        local_app = os.environ.get("LOCALAPPDATA", "").strip()
        base = Path(local_app) if local_app else (Path.home() / "AppData" / "Local")
        return base / "HugOS IDE" / "rfchunt"
    xdg_data = os.environ.get("XDG_DATA_HOME", "").strip()
    base = Path(xdg_data) if xdg_data else (Path.home() / ".local" / "share")
    return base / "hugos-ide" / "rfchunt"


def _is_protected_install_dir(path: Path) -> bool:
    norm = str(path).replace("/", "\\").lower()
    return "\\program files\\" in norm or "\\program files (x86)\\" in norm or "\\windows\\system32" in norm


def is_dir_writable(path: Path) -> bool:
    """Returns True if `path` exists (or can be created) and accepts file writes."""
    try:
        path.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=str(path), prefix=".rfchunt_write_probe_", delete=True):
            pass
        return True
    except OSError:
        return False


def resolve_writable_db_path(
    requested_db: Optional[str] = None,
    *,
    base_dir: Optional[Path] = None,
) -> str:
    """
    Resolves a writable SQLite path for `terminator.db`:
    1) Preserves `:memory:` and `file:` URIs verbatim.
    2) Honors `RFCHUNT_DB_PATH` when `requested_db` is omitted or default `"terminator.db"`.
    3) Falls back to `%LOCALAPPDATA%\\HugOS IDE\\rfchunt\\<filename>` if the target parent
       directory is read-only or resides under Program Files / System32.
    """
    raw = (requested_db or "terminator.db").strip()
    if raw in ("", ":memory:") or raw.startswith("file:") or "mode=memory" in raw.lower():
        return raw or ":memory:"

    env_db = os.environ.get("RFCHUNT_DB_PATH", "").strip()
    if env_db and raw == "terminator.db":
        raw = env_db

    cand = Path(raw)
    if not cand.is_absolute():
        anchor = base_dir if base_dir is not None else Path.cwd()
        cand = anchor / cand

    parent = cand.parent
    if _is_protected_install_dir(parent) or not is_dir_writable(parent):
        fallback_dir = get_default_writable_state_dir()
        fallback_dir.mkdir(parents=True, exist_ok=True)
        return str(fallback_dir / cand.name)

    return str(cand)
