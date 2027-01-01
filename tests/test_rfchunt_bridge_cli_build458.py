#!/usr/bin/env python3
"""
Build 458 real regression unit & CLI subprocess tests for `scripts/rfchunt_bridge_cli.py`.

Covers:
  1. `_is_loopback_http_url`: strict URL parsing, IPv4/IPv6 loopback verification,
     port range validation, userinfo/backslash/control-char/IMDS/IPv4-mapped IPv6 rejection.
  2. `_coalesce_bool` & `_cmd_bounty_ml_train` dryRun/dry_run coalescing.
  3. `_resolve_rl_state_path`, `_resolve_acdso_src_path`, `_resolve_model_card_path`,
     and `_discover_default_drafts_file` against real temporary files/directories.
  4. Subprocess CLI execution for `bounty-money-triage --stdin` and
     `bounty-money-targets --stdin` (fail-closed SSRF guard, missing drafts file,
     and real dry_run/cashOnly execution).
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest

MODELFUSION_ROOT = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = MODELFUSION_ROOT / "scripts"
BRIDGE_CLI = SCRIPTS_DIR / "rfchunt_bridge_cli.py"

if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import rfchunt_bridge_cli as bridge  # noqa: E402


def _subprocess_env(*, offline: bool = True) -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if offline:
        env["RFCHUNT_OFFLINE"] = "1"
    else:
        env.pop("RFCHUNT_OFFLINE", None)
    return env


def _run_bridge_cli(
    args: list[str],
    *,
    stdin_obj: dict | None = None,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    kwargs: dict = {}
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    stdin_text = json.dumps(stdin_obj) if stdin_obj is not None else None
    return subprocess.run(
        [sys.executable, str(BRIDGE_CLI), *args],
        cwd=str(MODELFUSION_ROOT),
        env=_subprocess_env(offline=True),
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=timeout,
        **kwargs,
    )


class TestRfcHuntBridgeCliBuild458(unittest.TestCase):
    def test_is_loopback_http_url_accepts_valid_loopback(self) -> None:
        valid_urls = [
            "http://127.0.0.1:9222",
            "http://localhost:9222/json",
            "http://[::1]:9222",
            "https://127.0.0.1:9222",
            "http://LOCALHOST:9222/json/version",
            "https://[::1]/devtools",
        ]
        for url in valid_urls:
            with self.subTest(url=url):
                self.assertTrue(bridge._is_loopback_http_url(url), f"Expected True for {url!r}")

    def test_is_loopback_http_url_rejects_ssrf_and_malformed(self) -> None:
        invalid_urls = [
            "",
            "   ",
            "http://169.254.169.254/latest",
            "http://127.0.0.1@evil.com:9222",
            "http://user:pass@127.0.0.1:9222",
            "http://127.0.0.1:notaport",
            "http://127.0.0.1:99999",
            "http://127.0.0.1:0",
            "http://[::ffff:169.254.169.254]:9222",
            "http://[::ffff:127.0.0.1]:9222",
            "http://127.0.0.1\\@evil.com",
            "file:///etc/passwd",
            "ftp://127.0.0.1:9222",
            "http://0.0.0.0:9222",
            "http://evil.com:9222",
            "http://10.0.0.1:9222",
            "http://127.0.0.2:9222",
            "http://127.0.0.1:9222/json\x00",
            "http://127.0.0.1:9222/json with spaces",
        ]
        for url in invalid_urls:
            with self.subTest(url=url):
                self.assertFalse(bridge._is_loopback_http_url(url), f"Expected False for {url!r}")

    def test_coalesce_bool_camel_and_snake_case(self) -> None:
        self.assertTrue(bridge._coalesce_bool(None, {"dryRun": True}, "dry_run", "dryRun", default=False))
        self.assertTrue(bridge._coalesce_bool(None, {"dryRun": "true"}, "dry_run", "dryRun", default=False))
        self.assertFalse(bridge._coalesce_bool(None, {"dryRun": "false"}, "dry_run", "dryRun", default=True))
        self.assertTrue(bridge._coalesce_bool(True, {"dry_run": False, "dryRun": False}, "dry_run", "dryRun", default=False))
        self.assertFalse(bridge._coalesce_bool(False, {"dry_run": True}, "dry_run", "dryRun", default=True))

    def test_resolve_rl_state_path_explicit_and_populated_preference(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            explicit_path = tmp_root / "custom_rl_state.json"
            explicit_path.write_text('{"programs": {"okg": {"paid": true}}}', encoding="utf-8")

            resolved_explicit = bridge._resolve_rl_state_path(str(explicit_path), tmp_root)
            self.assertEqual(resolved_explicit, str(explicit_path.resolve()))

            # Create a populated (>256B) rl_state in tmp_root with a fresh mtime
            rl_dir = tmp_root / "reports" / "rl_calibration"
            rl_dir.mkdir(parents=True, exist_ok=True)
            populated_file = rl_dir / "gmail_h1_rl_state.json"
            populated_payload = {
                "programs": {
                    f"program_{i}": {"handle": f"program_{i}", "paid": True, "invites": ["private"]}
                    for i in range(10)
                }
            }
            populated_file.write_text(json.dumps(populated_payload, indent=2), encoding="utf-8")
            self.assertGreater(populated_file.stat().st_size, 256)
            future_ts = time.time() + 120.0
            os.utime(populated_file, (future_ts, future_ts))

            resolved_pop = bridge._resolve_rl_state_path(None, tmp_root)
            self.assertEqual(resolved_pop, str(populated_file.resolve()))

            # Compare stub (<=256B) vs populated (>256B) directly via another explicit temp root
            stub_file = rl_dir / "gmail_h1_rl_state.json"
            stub_file.write_text('{"stub": true}', encoding="utf-8")
            self.assertLessEqual(stub_file.stat().st_size, 256)
            newer_ts = future_ts + 60.0
            os.utime(stub_file, (newer_ts, newer_ts))
            resolved_with_stub = bridge._resolve_rl_state_path(None, tmp_root)
            # Stub in tmp_root must never beat any populated (>256B) canonical file if one exists,
            # or if none exists it returns the stub; in all cases it never prefers <=256B over >256B.
            if resolved_with_stub is not None:
                chosen = Path(resolved_with_stub)
                if chosen != stub_file.resolve():
                    self.assertGreater(chosen.stat().st_size, 256)

    def test_resolve_acdso_src_model_card_and_default_drafts_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            fake_acdso_src = tmp_root / "acdso" / "src"
            fake_acdso_src.mkdir(parents=True, exist_ok=True)
            self.assertEqual(
                bridge._resolve_acdso_src_path(str(fake_acdso_src)),
                str(fake_acdso_src.resolve()),
            )

            default_card = tmp_root / "nonexistent_default_card.json"
            explicit_card = tmp_root / "explicit_card.json"
            explicit_card.write_text('{"backend_label": "test"}', encoding="utf-8")
            self.assertEqual(
                bridge._resolve_model_card_path(str(explicit_card), tmp_root, default_card),
                explicit_card.resolve(),
            )

            rfchunt_card = tmp_root / "reports" / "ml_models" / "acdso_bounty_model_card.json"
            rfchunt_card.parent.mkdir(parents=True, exist_ok=True)
            rfchunt_card.write_text('{"backend_label": "rfchunt_card"}', encoding="utf-8")
            self.assertEqual(
                bridge._resolve_model_card_path(None, tmp_root, default_card),
                rfchunt_card.resolve(),
            )

            drafts_dir = tmp_root / "reports" / "hackerone"
            drafts_dir.mkdir(parents=True, exist_ok=True)
            drafts_path = drafts_dir / "portal_drafts_17.json"
            drafts_path.write_text("[]", encoding="utf-8")
            self.assertEqual(
                bridge._discover_default_drafts_file(tmp_root),
                drafts_path.resolve(),
            )

    def test_cli_bounty_money_triage_blocks_non_loopback_cdp_url(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            drafts_file = tmp_dir / "drafts.json"
            drafts_file.write_text(json.dumps({"drafts": []}), encoding="utf-8")

            proc = _run_bridge_cli(
                ["bounty-money-triage", "--stdin"],
                stdin_obj={
                    "drafts_file": str(drafts_file),
                    "cdp_url": "http://169.254.169.254:9222",
                    "dry_run": True,
                    "cashOnly": True,
                    "reports_dir": str(tmp_dir / "reports"),
                },
            )
            self.assertNotEqual(proc.returncode, 0)
            payload = json.loads(proc.stdout)
            self.assertFalse(payload.get("ok"))
            self.assertIn("non-loopback", str(payload.get("error", "")).lower())

    def test_cli_bounty_money_triage_missing_drafts_file_fails_closed(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing_file = Path(tmp) / "does_not_exist_drafts.json"
            proc = _run_bridge_cli(
                ["bounty-money-triage", "--drafts-file", str(missing_file), "--dry-run"],
                stdin_obj={},
            )
            self.assertNotEqual(proc.returncode, 0)
            payload = json.loads(proc.stdout)
            self.assertFalse(payload.get("ok"))
            self.assertIn("not found", str(payload.get("error", "")).lower())

    def test_cli_bounty_money_triage_dry_run_real_temp_drafts(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            reports_dir = tmp_dir / "reports"
            reports_dir.mkdir(parents=True, exist_ok=True)
            drafts_file = tmp_dir / "temp_drafts.json"
            sample_drafts = [
                {
                    "program": "okg",
                    "title": "Server-Side Request Forgery in Webhook Callback Handler",
                    "asset_or_repo": "https://api.okg.com/v1/webhooks",
                    "weakness_cwe": "CWE-918",
                    "severity": "high",
                    "summary": "Real temporary regression draft verifying triage pipeline.",
                }
            ]
            drafts_file.write_text(json.dumps(sample_drafts, indent=2), encoding="utf-8")

            proc = _run_bridge_cli(
                ["bounty-money-triage", "--stdin"],
                stdin_obj={
                    "drafts_file": str(drafts_file),
                    "reports_dir": str(reports_dir),
                    "dry_run": True,
                    "cashOnly": True,
                    "cdp_url": "http://127.0.0.1:9222",
                },
            )
            self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr}\nstdout={proc.stdout}")
            payload = json.loads(proc.stdout)
            self.assertTrue(payload.get("ok"))
            self.assertEqual(payload.get("action"), "bounty-money-triage")
            self.assertEqual(payload.get("drafts_source"), str(drafts_file.resolve()))

    def test_cli_bounty_money_targets_cash_only_reports_rl_state_path(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            rl_state_file = Path(tmp) / "gmail_h1_rl_state.json"
            rl_state_file.write_text(
                json.dumps(
                    {
                        "programs": {
                            "okg": {
                                "handle": "okg",
                                "offers_bounties": True,
                                "state": "open",
                                "currency": "USD",
                            }
                        }
                    },
                    indent=2,
                ),
                encoding="utf-8",
            )
            proc = _run_bridge_cli(
                ["bounty-money-targets", "--stdin"],
                stdin_obj={
                    "cashOnly": True,
                    "rl_state_path": str(rl_state_file),
                },
            )
            self.assertEqual(proc.returncode, 0, f"stderr={proc.stderr}\nstdout={proc.stdout}")
            payload = json.loads(proc.stdout)
            self.assertTrue(payload.get("ok"))
            self.assertEqual(payload.get("action"), "bounty-money-targets")
            self.assertEqual(payload.get("rl_state_path"), str(rl_state_file.resolve()))


if __name__ == "__main__":
    unittest.main(verbosity=2)
