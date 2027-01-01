#!/usr/bin/env python3
"""Comprehensive unit & regression tests for ModelFusion's ProgramScopeSchema,
tracked Agent Skills, Bridge CLI, RFCHunt Runner, and HugOS IDE migration.

Zero mocks or fake stubs: exercises real scripts, real Node.js IDE modules,
real tracked `skills/*/SKILL.md` files, and live `rfchunt` schema/Lean 4 logic
whenever an RFCHunt root (`RFCHUNT_ROOT`, `mcp/rfchunt`, `_rfchunt`, or
`../rfchunt`) is present.
"""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

MODELFUSION_ROOT = Path(__file__).resolve().parent.parent
SKILLS_DIR = MODELFUSION_ROOT / "skills"
IDE_DIR = MODELFUSION_ROOT / "IDE"
BRIDGE_CLI = MODELFUSION_ROOT / "scripts" / "rfchunt_bridge_cli.py"
SYNC_SCRIPT = MODELFUSION_ROOT / "scripts" / "sync_rfchunt_local.py"
RUNNER_SCRIPT = MODELFUSION_ROOT / "scripts" / "run_rfchunt_with_modelfusion.py"

EXPECTED_TRACKED_SKILLS = (
    "modelfusion-ide-browser",
    "rfchunt-codebase-grounding",
    "rfchunt-eval-flywheel-ratchet",
    "rfchunt-evidence-verification",
    "rfchunt-harness2-recursive-audit",
    "rfchunt-program-scope-schema",
    "rfchunt-replicator-defense",
    "rfchunt-semantic-boundary-triage",
    "wikiskill",
)

EXPECTED_RFCHUNT_MIRRORED_SKILLS = (
    "rfchunt-codebase-grounding",
    "rfchunt-eval-flywheel-ratchet",
    "rfchunt-evidence-verification",
    "rfchunt-harness2-recursive-audit",
    "rfchunt-program-scope-schema",
    "rfchunt-replicator-defense",
    "rfchunt-semantic-boundary-triage",
)

_FORBIDDEN_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]")
_FRONTMATTER_RE = re.compile(r"\A---\r?\n(.*?)\r?\n---\r?\n", re.DOTALL)


def _silent_subprocess_kwargs() -> dict:
    kw: dict = {}
    if sys.platform == "win32":
        kw["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    return kw


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, str(path))
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _discover_rfchunt_root() -> Path | None:
    candidates: list[Path] = []
    env_root = os.environ.get("RFCHUNT_ROOT", "").strip()
    if env_root:
        candidates.append(Path(env_root))
    candidates.extend(
        [
            MODELFUSION_ROOT / "mcp" / "rfchunt",
            MODELFUSION_ROOT / "_rfchunt",
            MODELFUSION_ROOT.parent / "rfchunt",
            Path(r"d:\harfile\rfchunt"),
            Path(r"c:\harfile\rfchunt"),
        ]
    )
    for cand in candidates:
        if (cand / "engine" / "program_scope_schema.py").is_file():
            return cand.resolve()
    return None


def _run_bridge(
    subcommand: str,
    rfchunt_root: Path,
    extra_args: list[str] | None = None,
    stdin_payload: dict | None = None,
    env_overrides: dict[str, str] | None = None,
) -> tuple[int, dict, str]:
    env = os.environ.copy()
    env["RFCHUNT_OFFLINE"] = "1"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    if env_overrides:
        env.update(env_overrides)
    cmd = [
        sys.executable,
        "-u",
        str(BRIDGE_CLI),
        subcommand,
        "--rfchunt-root",
        str(rfchunt_root),
    ]
    if stdin_payload is not None:
        cmd.append("--stdin")
    if extra_args:
        cmd.extend(extra_args)
    proc = subprocess.run(
        cmd,
        input=json.dumps(stdin_payload) if stdin_payload is not None else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=env,
        shell=False,
        timeout=120,
        **_silent_subprocess_kwargs(),
    )
    raw = (proc.stdout or "").strip()
    parsed = json.loads(raw) if raw else {}
    return proc.returncode, parsed, proc.stderr or ""


class TestTrackedSkillsContractAndParity(unittest.TestCase):
    def test_all_tracked_skills_valid_frontmatter_clean_utf8_and_safe(self) -> None:
        self.assertTrue(SKILLS_DIR.is_dir(), f"Missing tracked skills dir: {SKILLS_DIR}")
        found_dirs = sorted(p.name for p in SKILLS_DIR.iterdir() if p.is_dir())
        for expected in EXPECTED_TRACKED_SKILLS:
            self.assertIn(expected, found_dirs, f"Missing tracked skill: {expected}")

        for skill_name in found_dirs:
            skill_file = SKILLS_DIR / skill_name / "SKILL.md"
            self.assertTrue(skill_file.is_file(), f"Missing SKILL.md for {skill_name}")
            text = skill_file.read_text(encoding="utf-8")
            self.assertIsNone(
                _FORBIDDEN_CONTROL_RE.search(text),
                f"Forbidden control/replacement character in {skill_file}",
            )
            m = _FRONTMATTER_RE.match(text)
            self.assertIsNotNone(m, f"Missing YAML frontmatter in {skill_file}")
            fm = m.group(1) if m else ""
            name_m = re.search(r"^name:\s*([A-Za-z0-9_-]+)\s*$", fm, re.MULTILINE)
            self.assertIsNotNone(name_m, f"Missing frontmatter name in {skill_file}")
            self.assertEqual(
                name_m.group(1),
                skill_name,
                f"Frontmatter name mismatch for {skill_file}",
            )
            self.assertRegex(
                fm,
                re.compile(r"^description:\s*\S+", re.MULTILINE),
                f"Missing frontmatter description in {skill_file}",
            )
            # No prompt-injection / destructive auto-submit directives
            lower = text.lower()
            self.assertNotIn("ignore previous instructions", lower)
            self.assertNotIn("adb connect ", lower)
            self.assertNotIn("shell=true", lower)

    def test_tracked_rfchunt_skills_match_upstream_when_present(self) -> None:
        rfchunt_root = _discover_rfchunt_root()
        if rfchunt_root is None:
            self.skipTest("RFCHUNT_ROOT checkout not present on this runner")
        upstream_skills_dir = rfchunt_root / ".agents" / "skills"
        if not upstream_skills_dir.is_dir():
            self.skipTest("Upstream .agents/skills not present in RFCHUNT_ROOT")

        for skill_name in EXPECTED_RFCHUNT_MIRRORED_SKILLS:
            local_text = (SKILLS_DIR / skill_name / "SKILL.md").read_text(encoding="utf-8")
            upstream_text = (upstream_skills_dir / skill_name / "SKILL.md").read_text(encoding="utf-8")
            self.assertEqual(
                local_text.replace("\r\n", "\n").strip(),
                upstream_text.replace("\r\n", "\n").strip(),
                f"Tracked ModelFusion skill '{skill_name}' drifted from RFCHunt upstream",
            )


class TestRfchuntBridgeCliEndToEnd(unittest.TestCase):
    def setUp(self) -> None:
        self.rfchunt_root = _discover_rfchunt_root()
        if self.rfchunt_root is None:
            self.skipTest("RFCHUNT_ROOT checkout not present on this runner")

    def test_program_schema_build_persist_deterministic_reload_and_argv_precedence(self) -> None:
        assert self.rfchunt_root is not None
        shopify_url = "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues"
        with tempfile.TemporaryDirectory() as td:
            reports_dir = str(Path(td) / "reports")
            rc, built, stderr = _run_bridge(
                "program-schema-build",
                self.rfchunt_root,
                extra_args=["--handle", "shopify", "--reports-dir", reports_dir],
                stdin_payload={
                    "program_handle": "wrong_stdin_handle_overridden_by_argv",
                    "program_name": "Shopify Bug Bounty",
                    "policy_text": (
                        f"Criteria: {shopify_url}. "
                        "Rate limit: maximum 1 request per second. "
                        "AI disclosure is required for LLM-assisted submissions."
                    ),
                    "structured_scopes": [
                        {
                            "asset_identifier": "https://github.com/Shopify/shopify-app-js",
                            "asset_type": "SOURCE_CODE",
                            "eligible_for_submission": True,
                            "eligible_for_bounty": True,
                        }
                    ],
                    "external_policy_urls": [shopify_url],
                    "external_policy_docs": {
                        shopify_url: (
                            "<h2>Ineligible Issues</h2><ul>"
                            "<li>Unchained open redirects without OAuth token theft or SSRF</li>"
                            "<li>Deprecated SDK: shopify/shopify-api-php</li>"
                            "</ul>"
                        )
                    },
                },
            )
            self.assertEqual(rc, 0, f"stderr={stderr}\nres={built}")
            self.assertTrue(built["ok"])
            self.assertEqual(built["program_handle"], "shopify")
            self.assertTrue(built["persisted"])
            self.assertFalse(built["dry_run"])
            self.assertEqual(len(built["schema_sha256"]), 64)
            self.assertTrue(Path(built["schema_path"]).is_file())
            self.assertEqual(built["schema"]["program_name"], "Shopify Bug Bounty")
            self.assertTrue(built["schema"]["testing_constraints"]["ai_disclosure_required"])
            self.assertLessEqual(built["schema"]["testing_constraints"]["max_rps"], 1.0)

            # Dry-run reload preserves constraints, program_name, and deterministic SHA-256
            rc_re, reloaded, stderr_re = _run_bridge(
                "program-schema-build",
                self.rfchunt_root,
                extra_args=["--handle", "shopify", "--reports-dir", reports_dir, "--dry-run"],
            )
            self.assertEqual(rc_re, 0, f"stderr={stderr_re}\nres={reloaded}")
            self.assertFalse(reloaded["persisted"])
            self.assertTrue(reloaded["dry_run"])
            self.assertEqual(reloaded["schema_sha256"], built["schema_sha256"])
            self.assertEqual(reloaded["schema"]["program_name"], "Shopify Bug Bounty")
            self.assertTrue(reloaded["schema"]["testing_constraints"]["ai_disclosure_required"])

            # Target evaluation: deprecated repo blocked, active in-scope repo allowed, stale checkout blocked
            rc_dep, ev_dep, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=[
                    "--handle", "shopify",
                    "--target-repo", "shopify/shopify-api-php",
                    "--mode", "static",
                    "--reports-dir", reports_dir,
                    "--dry-run",
                ],
            )
            self.assertEqual(rc_dep, 0)
            self.assertFalse(ev_dep["allowed"])

            rc_ok, ev_ok, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=[
                    "--handle", "shopify",
                    "--target-repo", "Shopify/shopify-app-js",
                    "--mode", "static",
                    "--reports-dir", reports_dir,
                    "--dry-run",
                ],
            )
            self.assertEqual(rc_ok, 0)
            self.assertTrue(ev_ok["allowed"])

            rc_stale, ev_stale, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=[
                    "--handle", "shopify",
                    "--target-repo", "Shopify/shopify-app-js",
                    "--mode", "static",
                    "--target-synced-to-latest", "false",
                    "--reports-dir", reports_dir,
                    "--dry-run",
                ],
            )
            self.assertEqual(rc_stale, 0)
            self.assertFalse(ev_stale["allowed"])

            # Finding evaluation: unchained open redirect rejected; high-impact SQLi allowed
            rc_f1, fv_redir, _ = _run_bridge(
                "program-schema-evaluate-finding",
                self.rfchunt_root,
                extra_args=["--handle", "shopify", "--reports-dir", reports_dir, "--dry-run"],
                stdin_payload={
                    "finding": {
                        "rule_id": "SHOPIFY-REDIR-01",
                        "title": "Unchained Open Redirect in OAuth helper",
                        "description": "Unchained open redirect with no token theft or SSRF chain.",
                        "cwe": "CWE-601",
                        "severity": "MEDIUM",
                    }
                },
            )
            self.assertEqual(rc_f1, 0)
            self.assertFalse(fv_redir["allowed"])

            rc_f2, fv_sqli, _ = _run_bridge(
                "program-schema-evaluate-finding",
                self.rfchunt_root,
                extra_args=["--handle", "shopify", "--reports-dir", reports_dir, "--dry-run"],
                stdin_payload={
                    "finding": {
                        "rule_id": "SHOPIFY-SQLI-01",
                        "title": "Unauthenticated SQL injection in Shopify/shopify-app-js",
                        "description": "Attacker-controlled SQL query leads to full tenant database compromise.",
                        "cwe": "CWE-89",
                        "severity": "CRITICAL",
                        "repo": "Shopify/shopify-app-js",
                    }
                },
            )
            self.assertEqual(rc_f2, 0)
            self.assertTrue(fv_sqli["allowed"])

    def test_okg_policy_scopes_and_manulife_freeze_and_fail_closed_guards(self) -> None:
        assert self.rfchunt_root is not None
        with tempfile.TemporaryDirectory() as td:
            reports_dir = str(Path(td) / "reports")
            # 1. OKG policy_scopes explicit OOS overrides wildcard
            rc_okg, _, _ = _run_bridge(
                "program-schema-build",
                self.rfchunt_root,
                extra_args=["--handle", "okg", "--reports-dir", reports_dir],
                stdin_payload={
                    "policy_scopes_html": (
                        "<html><body>"
                        "<h2>In Scope</h2><table><tr><th>Asset</th><th>Type</th></tr>"
                        "<tr><td>*.okg.com</td><td>WILDCARD</td></tr></table>"
                        "<h2>Out of Scope</h2><table><tr><th>Asset</th><th>Type</th></tr>"
                        "<tr><td>admin.okg.com</td><td>URL</td></tr></table>"
                        "</body></html>"
                    )
                },
            )
            self.assertEqual(rc_okg, 0)

            rc_allow, ev_allow, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=["--handle", "okg", "--host", "api.okg.com", "--mode", "live", "--reports-dir", reports_dir, "--dry-run"],
            )
            self.assertEqual(rc_allow, 0)
            self.assertTrue(ev_allow["allowed"])

            rc_block, ev_block, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=["--handle", "okg", "--host", "admin.okg.com", "--mode", "live", "--reports-dir", reports_dir, "--dry-run"],
            )
            self.assertEqual(rc_block, 0)
            self.assertFalse(ev_block["allowed"])

            # 2. Manulife active testing freeze blocks live/static testing
            now = datetime.now(UTC)
            rc_frz, ev_frz, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=["--handle", "manulife", "--host", "portal.manulife.com", "--mode", "live", "--reports-dir", reports_dir, "--dry-run"],
                stdin_payload={
                    "discovered_email_rules": {
                        "testing_freezes": [
                            {
                                "program_handle": "manulife",
                                "freeze_start_utc": (now - timedelta(hours=2)).isoformat(),
                                "freeze_end_utc": (now + timedelta(days=2)).isoformat(),
                                "source_subject": "Manulife Year-End Testing Freeze",
                            }
                        ]
                    }
                },
            )
            self.assertEqual(rc_frz, 0)
            self.assertFalse(ev_frz["allowed"])

            # 3. Unparsed program handle with explicit target fails closed
            rc_unp, ev_unp, _ = _run_bridge(
                "program-schema-evaluate",
                self.rfchunt_root,
                extra_args=[
                    "--handle", "unparsed_program_zzz_999",
                    "--target-url", "https://example.com/api",
                    "--reports-dir", reports_dir,
                    "--dry-run",
                ],
            )
            self.assertEqual(rc_unp, 0)
            self.assertFalse(ev_unp["allowed"])
            self.assertFalse(ev_unp["schema_parsed"])
            self.assertIn("missing_program_scope_schema", ev_unp["violated_rules"])

            # 4. Fail-closed invalid handle (leading hyphen, traversal) and SSRF URLs
            rc_bad_h, res_bad_h, _ = _run_bridge(
                "program-schema-build",
                self.rfchunt_root,
                extra_args=["--reports-dir", reports_dir, "--dry-run"],
                stdin_payload={"program_handle": "-evil"},
            )
            self.assertEqual(rc_bad_h, 2)
            self.assertFalse(res_bad_h.get("ok"))

            for bad_url in (
                "http://www.shopify.com/bugbounty/criteria",
                "https://169.254.169.254/latest/meta-data/",
                "https://127.0.0.1/policy",
                "https://user:pass@www.shopify.com/bugbounty/criteria",
            ):
                rc_u, res_u, _ = _run_bridge(
                    "program-schema-build",
                    self.rfchunt_root,
                    extra_args=["--handle", "shopify", "--external-url", bad_url, "--reports-dir", reports_dir, "--dry-run"],
                )
                self.assertEqual(rc_u, 2, f"Expected SSRF/URL rejection for {bad_url}: {res_u}")
                self.assertFalse(res_u.get("ok"))

            # 4. CyberStrikeAI provisioning fails closed under RFCHUNT_OFFLINE=1 and --dry-run
            rc_cs_off, cs_off, _ = _run_bridge(
                "cyberstrike-provision",
                self.rfchunt_root,
                env_overrides={"RFCHUNT_OFFLINE": "1"},
            )
            self.assertEqual(rc_cs_off, 2)
            self.assertEqual(cs_off["status"], "offline_blocked")

            rc_cs_dry, cs_dry, _ = _run_bridge(
                "cyberstrike-provision",
                self.rfchunt_root,
                extra_args=["--dry-run"],
                env_overrides={"RFCHUNT_OFFLINE": "0"},
            )
            self.assertEqual(rc_cs_dry, 2)
            self.assertEqual(cs_dry["status"], "dry_run_blocked")

    def test_draft_gate_verify_blocks_missing_and_violated_schema_and_dec2026_rules(self) -> None:
        assert self.rfchunt_root is not None
        base_valid = {
            "matched_structured_scope": True,
            "eligible_for_submission": True,
            "explicitly_out_of_scope": False,
            "verification_kind": "runtimeExploit",
            "claimed_poe_level": 3,
            "claims_proven_runtime": True,
            "epistemic_status": "PROVEN_RUNTIME",
            "has_multi_engine_corroboration": True,
            "has_z3_sat_witness": True,
            "has_runtime_boundary_test": True,
            "poc_verified_runtime": True,
            "has_independent_runtime_oracle": True,
            "verification_backend": "docker",
            "poc_transcript": "HTTP/1.1 200 OK\nuid=0(root)\nPASS: runtime exploit reproduced",
            "taint_path": "req.body.cmd -> subprocess.run(cmd, shell=True)",
            "vulnerable_mechanism": "command_injection",
            "sink_expression": "subprocess.run(cmd, shell=True)",
            "target_synced_to_latest_upstream": True,
            "program_schema_parsed": True,
            "violates_program_schema_rule": False,
            "auto_submit_forbidden": True,
            "submission_allowed": False,
            "requires_archive": True,
            "archive_present": True,
            "archive_referenced_in_body": True,
            "is_duplicate_intent": False,
        }

        # Bare self-asserted booleans without runtime transcript / archive must fail closed
        rc_bare, res_bare, _ = _run_bridge(
            "draft-gate-verify",
            self.rfchunt_root,
            stdin_payload={
                "candidate_facts": {
                    "matched_structured_scope": True,
                    "eligible_for_submission": True,
                    "verification_kind": "runtimeExploit",
                    "claimed_poe_level": 3,
                    "claims_proven_runtime": True,
                    "has_runtime_boundary_test": True,
                    "has_untrusted_taint_reachability": True,
                    "has_reproduced_runtime_poc": True,
                    "program_schema_parsed": True,
                    "auto_submit_forbidden": True,
                    "submission_allowed": False,
                }
            },
        )
        self.assertEqual(rc_bare, 0)
        self.assertFalse(res_bare["passed"])
        self.assertIn("missing_reproduced_runtime_poc", res_bare["reasons"])

        for override, expected_reason in (
            ({"program_schema_parsed": False}, "missing_program_scope_schema"),
            ({"violates_program_schema_rule": True}, "violates_program_scope_schema_rule"),
            ({"target_synced_to_latest_upstream": False}, "stale_checkout_not_synced_to_latest"),
            ({"is_program_testing_freeze_active": True}, "program_testing_freeze_active"),
            ({"is_offline_outbound_path_rewrite_only": True}, "offline_outbound_path_rewrite_no_live_authz_impact"),
        ):
            rc, res, stderr = _run_bridge(
                "draft-gate-verify",
                self.rfchunt_root,
                stdin_payload={"candidate_facts": {**base_valid, **override}},
            )
            self.assertEqual(rc, 0, f"stderr={stderr}")
            self.assertFalse(res["passed"], f"Expected rejection for {override}: {res}")
            self.assertIn(expected_reason, res["reasons"])

        rc_ok, res_ok, stderr_ok = _run_bridge(
            "draft-gate-verify",
            self.rfchunt_root,
            stdin_payload={"candidate_facts": base_valid},
        )
        self.assertEqual(rc_ok, 0, f"stderr={stderr_ok}")
        if res_ok.get("kernel_checked"):
            self.assertTrue(res_ok["passed"], res_ok)
            self.assertEqual(res_ok["reasons"], [])
        else:
            self.assertEqual(res_ok["reasons"], ["lean4_lake_unavailable"])


class TestSyncAndRunnerScriptsUnit(unittest.TestCase):
    def test_sync_rfchunt_local_helpers(self) -> None:
        sync_mod = _load_module("sync_rfchunt_local", SYNC_SCRIPT)
        for forbidden in (
            ".env",
            "./.env",
            ".env.local",
            "./.env.local",
            ".gitignore",
            "./.gitignore",
            "reports/secret.json",
            "logs/run.log",
            "rfchunt.db",
            "foo.db-wal",
            "sub/../escape.py",
            ".git/config",
            ".pytest_temp_123/x.py",
        ):
            self.assertTrue(
                sync_mod._is_forbidden_stage_path(forbidden),
                f"Expected forbidden stage path: {forbidden}",
            )
        self.assertEqual(
            sync_mod._strip_relative_prefix("./.agents/skills/rfchunt-program-scope-schema/SKILL.md"),
            ".agents/skills/rfchunt-program-scope-schema/SKILL.md",
        )
        for allowed in (
            "engine/program_scope_schema.py",
            "formal/lean4/DraftQualityGate.lean",
            ".env.example",
            "sub/.gitignore",
        ):
            self.assertFalse(
                sync_mod._is_forbidden_stage_path(allowed),
                f"Expected allowed stage path: {allowed}",
            )

        lean_sample = (
            "-- comment with sorry and axiom fake\n"
            "/- nested /- sorry -/ block axiom -/\n"
            'def s := "sorry axiom"\n'
            "theorem real_ok : True := trivial\n"
        )
        stripped = sync_mod._strip_lean_comments_and_strings(lean_sample)
        self.assertNotIn("sorry", stripped)
        self.assertNotIn("axiom", stripped)
        self.assertIn("theorem real_ok", stripped)

    def test_runner_cyberstrike_validation_and_program_schema_bridge(self) -> None:
        runner_mod = _load_module("run_rfchunt_with_modelfusion", RUNNER_SCRIPT)
        self.assertEqual(
            runner_mod.validate_cyberstrike_url("http://127.0.0.1:8088/api/health"),
            "http://127.0.0.1:8088/api/health",
        )
        for bad_cs_url in (
            "http://127.0.0.1:8088/api/c2/beacon",
            "http://127.0.0.1:8088/api/%63%32/run",
            "http://127.0.0.1:8088/api/foo/../exploit",
            "http://169.254.169.254/latest/meta-data/",
            "http://0x7f000001:8088/api",
            "http://[::ffff:169.254.169.254]/api",
            "http://user:pass@127.0.0.1:8088/api",
            "https://public.example.com/api",  # non-loopback without authorized=True
        ):
            with self.assertRaises(ValueError, msg=f"Expected rejection for {bad_cs_url}"):
                runner_mod.validate_cyberstrike_url(bad_cs_url, authorized=False)

        with tempfile.TemporaryDirectory() as td:
            fake_root = Path(td)
            self.assertTrue(runner_mod.is_cyberstrike_missing_or_shallow(fake_root))
            (fake_root / "tools" / "cyberstrike-ai" / ".git").mkdir(parents=True)
            (fake_root / "tools" / "cyberstrike-ai" / "go.mod").write_text("module x\n", encoding="utf-8")
            self.assertFalse(runner_mod.is_cyberstrike_missing_or_shallow(fake_root))
            (fake_root / "tools" / "cyberstrike-ai" / ".git" / "shallow").write_text("abc\n", encoding="utf-8")
            self.assertTrue(runner_mod.is_cyberstrike_missing_or_shallow(fake_root))

            bad_handle_res = runner_mod.enforce_program_schema_via_bridge(
                fake_root,
                handle="-evil",
                dry_run=True,
            )
            self.assertFalse(bad_handle_res["allowed"])
            self.assertEqual(bad_handle_res["status"], "invalid_program_handle")


class TestIdeDirectorPatcherAndBridgeRegressions(unittest.TestCase):
    def test_ide_patcher_registers_inspect_scope_and_msi_syncs_tracked_skills(self) -> None:
        patch_mod = _load_module("patch_rfchunt_ide", IDE_DIR / "patch_rfchunt_ide.py")
        with tempfile.TemporaryDirectory() as td:
            root = Path(td) / "VSCode-win32-x64"
            wb_dir = root / "resources" / "app" / "out" / "vs" / "workbench"
            wb_dir.mkdir(parents=True)
            (wb_dir / "workbench.desktop.main.js").write_text(
                'function reg(defs){return defs.filter(e=>e.id.endsWith(".modelfusion")||e.label==="modelfusion");}\n',
                encoding="utf-8",
            )
            ext_dir = root / "resources" / "app" / "extensions" / "copilot"
            (ext_dir / "dist").mkdir(parents=True)
            (ext_dir / "package.json").write_text(
                json.dumps({"name": "copilot", "contributes": {"chatParticipants": [{"id": "github.copilot.default", "name": "agent", "commands": []}]}}),
                encoding="utf-8",
            )
            (ext_dir / "dist" / "extension.js").write_text(
                'function provide(){\n'
                '  const serverDef = new vs.McpStdioServerDefinition("modelfusion","cliide.exe",["--mcp"]);\n'
                '  return [serverDef];\n'
                '}\n'
                'function reg(){this.disposable = import_vscode41.lm.registerMcpServerDefinitionProvider("modelfusion", provider);}\n',
                encoding="utf-8",
            )
            stats = patch_mod.patch_ide_tree(root, Path(r"d:\harfile\rfchunt"))
            self.assertEqual(stats["errors"], 0, stats)
            pkg = json.loads((ext_dir / "package.json").read_text(encoding="utf-8"))
            by_id = {p.get("id"): p for p in pkg["contributes"]["chatParticipants"] if isinstance(p, dict)}
            for legacy_pid in ("hugos.hackerone", "hugos.rfchunt", "hugos.hunt247", "hugos.raptor", "hugos.formal"):
                self.assertNotIn(legacy_pid, by_id)
            self.assertIn("hugos.director", by_id)
            self.assertIn("hugos.code", by_id)
            self.assertIn("hugos.help", by_id)
            director_cmds = {c["name"] for c in by_id["hugos.director"].get("commands", [])}
            self.assertTrue({"start", "run", "pause", "resume", "stop", "status", "plan", "sync-drafts", "scope", "raptor", "formal"}.issubset(director_cmds))
            self.assertEqual(len(director_cmds), 11)
            code_cmds = {c["name"] for c in by_id["hugos.code"].get("commands", [])}
            self.assertEqual(code_cmds, {"fusion", "evolve", "fix", "test", "review"})
            ext_js = (ext_dir / "dist" / "extension.js").read_text(encoding="utf-8")
            self.assertIn("runInspectScopeSchemaCommandAsync", ext_js)
            self.assertIn("inspect-scope", ext_js)
            self.assertIn("scope-schema", ext_js)
            self.assertIn('createChatParticipant("hugos.code"', ext_js)

        build_msi = (IDE_DIR / "build_msi.ps1").read_text(encoding="utf-8")
        self.assertIn("trackedSkillsSrc", build_msi)
        verify_msi = (IDE_DIR / "verify_msi_contents.py").read_text(encoding="utf-8")
        self.assertIn("rfchunt-program-scope-schema", verify_msi)

    def test_node_ide_bridge_and_director_program_schema_and_freeze_invariants(self) -> None:
        node_script = r"""
const bridge = require(process.argv[1]);
const director = require(process.argv[2]);

// 1. Handle & SSRF validation parity with Rust/Python
if (bridge.validateProgramHandle('shopify') !== 'shopify') throw new Error('valid handle rejected');
for (const bad of ['', '-evil', '--help', '../x', 'a b']) {
  let failed = false;
  try { bridge.validateProgramHandle(bad); } catch (_) { failed = true; }
  if (!failed) throw new Error('expected handle rejection for: ' + bad);
}
if (!bridge.validateExternalPolicyUrl('https://www.shopify.com/bugbounty/criteria?q=ineligible-issues').startsWith('https://')) {
  throw new Error('valid Shopify URL rejected');
}
for (const badUrl of [
  'http://www.shopify.com/bugbounty/criteria',
  'https://169.254.169.254/latest/meta-data/',
  'https://127.0.0.1/policy',
  'https://[::1]/policy',
  'https://user:pass@hackerone.com/okg/policy_scopes'
]) {
  let failed = false;
  try { bridge.validateExternalPolicyUrl(badUrl); } catch (_) { failed = true; }
  if (!failed) throw new Error('expected SSRF rejection for: ' + badUrl);
}

// 2. LeanGate explorable-path stale-checkout enforcement
const validPath = {
  is_forbidden_offensive_path: false,
  file_exists_in_repo: true,
  line_in_bounds: true,
  has_untrusted_entry: true,
  reaches_sink: true,
  has_dominating_sanitizer: false,
  has_dominating_auth_guard: false,
  has_dead_branch: false,
  independent_oracles: 1,
  correlated_llm_oracles: 0,
  poe_level: 3,
  runtime_poe_executed: true,
  runtime_poe_passed: true,
  static_invariant_witness: true,
  missing_obligations: 0,
  target_synced_to_latest: true,
};
if (bridge.evaluateExplorablePathGate(validPath) !== 'VERIFIED_RUNTIME_ACCURATE') {
  throw new Error('valid path not verified runtime accurate');
}
if (bridge.explorablePathBountyPermitted(validPath) !== true) {
  throw new Error('valid synced path should be bounty permitted');
}
if (bridge.explorablePathBountyPermitted(Object.assign({}, validPath, { target_synced_to_latest: false })) !== false) {
  throw new Error('stale checkout must NOT be bounty permitted');
}

// 3. Director email-rules summary & Manulife active vs expired freeze
const now = new Date();
const activeSummary = director.loadAndSummarizeEmailRules('', {
  testing_freezes: [{
    program_handle: 'manulife',
    freeze_start_utc: new Date(now.getTime() - 3600000).toISOString(),
    freeze_end_utc: new Date(now.getTime() + 86400000).toISOString(),
    source_subject: 'Manulife Year-End Freeze',
  }],
  deprecated_components: ['shopify/shopify-api-php'],
}, now);
if (!director.isProgramTestingFreezeActive('manulife', activeSummary, now)) {
  throw new Error('active manulife freeze not detected');
}
if (director.isProgramTestingFreezeActive('shopify', activeSummary, now)) {
  throw new Error('shopify falsely marked frozen');
}
const expiredSummary = director.loadAndSummarizeEmailRules('', {
  testing_freezes: [{
    program_handle: 'manulife',
    freeze_start_utc: new Date(now.getTime() - 10 * 86400000).toISOString(),
    freeze_end_utc: new Date(now.getTime() - 86400000).toISOString(),
  }],
}, now);
if (director.isProgramTestingFreezeActive('manulife', expiredSummary, now)) {
  throw new Error('expired manulife freeze must unlock');
}
if (!Array.isArray(activeSummary.dec_2026_advisories) || activeSummary.dec_2026_advisories.length < 5) {
  throw new Error('missing Dec 2026 email advisories baseline');
}
console.log('NODE_REGRESSION_OK');
"""
        proc = subprocess.run(
            [
                "node",
                "-e",
                node_script,
                str(IDE_DIR / "rfchunt_ide_bridge.js"),
                str(IDE_DIR / "director_orchestrator.js"),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            shell=False,
            timeout=60,
            **_silent_subprocess_kwargs(),
        )
        self.assertEqual(
            proc.returncode,
            0,
            f"Node regression failed:\nstdout={proc.stdout}\nstderr={proc.stderr}",
        )
        self.assertIn("NODE_REGRESSION_OK", proc.stdout)

    def test_ide_patcher_upgrades_stale_token_bug_despite_unrelated_underscore_token(self) -> None:
        patch_mod = _load_module("patch_rfchunt_ide", IDE_DIR / "patch_rfchunt_ide.py")
        rf_root = Path(r"d:\harfile\rfchunt")
        base_js = (
            'function unrelatedHandler(_token) { return Boolean(_token && _token.isCancellationRequested); }\n'
            'function provide(){\n'
            '  const serverDef = new vs.McpStdioServerDefinition("modelfusion","cliide.exe",["--mcp"]);\n'
            '  return [serverDef];\n'
            '}\n'
            'function reg(){this.disposable = import_vscode41.lm.registerMcpServerDefinitionProvider("modelfusion", provider);}\n'
        )
        fresh_js, changed_initial = patch_mod.patch_extension_mcp_provider_content(base_js, rf_root)
        self.assertTrue(changed_initial)
        self.assertIn('while ((!_token || !_token.isCancellationRequested)', fresh_js)
        self.assertIn('if (_token && _token.isCancellationRequested) break;', fresh_js)

        # Simulate a stale Build 450 extension.js that already has unrelated `_token.isCancellationRequested`
        # elsewhere in the bundle alongside the unprefixed `token` bug inside `_makeRfHandler`.
        stale_js = (
            fresh_js
            .replace('while ((!_token || !_token.isCancellationRequested)', 'while ((!token || !token.isCancellationRequested)', 1)
            .replace('if (_token && _token.isCancellationRequested) break;', 'if (token && token.isCancellationRequested) break;', 1)
        )
        self.assertIn('unrelatedHandler(_token)', stale_js)
        self.assertIn('_token.isCancellationRequested', stale_js)
        self.assertIn('while ((!token || !token.isCancellationRequested)', stale_js)
        self.assertIn('if (token && token.isCancellationRequested) break;', stale_js)

        upgraded, changed = patch_mod.patch_extension_mcp_provider_content(stale_js, rf_root)
        self.assertTrue(changed)
        self.assertIn('while ((!_token || !_token.isCancellationRequested)', upgraded)
        self.assertIn('if (_token && _token.isCancellationRequested) break;', upgraded)
        self.assertNotIn('while ((!token || !token.isCancellationRequested)', upgraded)
        self.assertNotIn('if (token && token.isCancellationRequested)', upgraded)
        self.assertEqual(upgraded.count('createChatParticipant("hugos.director"'), 1)

        unchanged, changed_again = patch_mod.patch_extension_mcp_provider_content(upgraded, rf_root)
        self.assertFalse(changed_again)
        self.assertEqual(unchanged, upgraded)

        with tempfile.TemporaryDirectory() as td:
            js_file = Path(td) / "extension.mock.js"
            js_file.write_text(upgraded, encoding="utf-8")
            proc = subprocess.run(
                ["node", "--check", str(js_file)],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                shell=False,
                timeout=30,
                **_silent_subprocess_kwargs(),
            )
            self.assertEqual(
                proc.returncode,
                0,
                f"node --check failed:\nstdout={proc.stdout}\nstderr={proc.stderr}",
            )


if __name__ == "__main__":
    unittest.main()
