#!/usr/bin/env python3
"""
Black-box acceptance & regression tests for ModelFusion <-> RFCHunt R1-R3 parity:
  1. `scripts/sync_rfchunt_local.py --verify-only --json` against `d:\\harfile\\rfchunt` HEAD
     (`8fa8d34523c7324e9f898ec303e73562f6089ed3`), `mcp/rfchunt/.gitignore` isolation
     (`git status --short mcp/rfchunt` empty), and Lean 4 kernel checks (`DraftQualityGate.lean`
     and `ExplorablePathAccuracyInvariants.lean` with 0 sorry / 0 custom axioms).
  2. `scripts/rfchunt_bridge_cli.py` in BOTH argv-only AND stdin-JSON modes:
     - Builds/loads `ProgramScopeSchema` from offline fixture mirrors of
       `https://hackerone.com/okg/policy_scopes` and
       `https://www.shopify.com/bugbounty/criteria?q=ineligible-issues`
     - Blocks SSRF / IMDS / private URLs and malformed program handles
     - Verifies `draft-gate-verify` rejects `target_synced_to_latest_upstream=false`
       (`stale_checkout_not_synced_to_latest`)
     - Verifies `cyberstrike-provision --dry-run` fails closed under `RFCHUNT_OFFLINE=1`
  3. All 8 Agent Skills (`7` `rfchunt-*` + `modelfusion-ide-browser`) exist in both
     `.agents/skills/` and `IDE/vscode/extensions/copilot/assets/prompts/skills/`,
     have valid YAML frontmatter, zero control/replacement chars, match `mcp/rfchunt/.agents/skills/`,
     and are registered in `IDE/vscode/extensions/copilot/package.json`.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest

MODELFUSION_ROOT = Path(__file__).resolve().parent.parent
SYNC_SCRIPT = MODELFUSION_ROOT / "scripts" / "sync_rfchunt_local.py"
BRIDGE_CLI = MODELFUSION_ROOT / "scripts" / "rfchunt_bridge_cli.py"
RFCHUNT_SOURCE = Path(r"d:\harfile\rfchunt")
MCP_RFCHUNT = MODELFUSION_ROOT / "mcp" / "rfchunt"
EXPECTED_RFCHUNT_HEAD = "8fa8d34523c7324e9f898ec303e73562f6089ed3"

EXPECTED_RFCHUNT_SKILLS = (
    "rfchunt-program-scope-schema",
    "rfchunt-codebase-grounding",
    "rfchunt-evidence-verification",
    "rfchunt-semantic-boundary-triage",
    "rfchunt-eval-flywheel-ratchet",
    "rfchunt-harness2-recursive-audit",
    "rfchunt-replicator-defense",
)
ALL_EXPECTED_SKILLS = EXPECTED_RFCHUNT_SKILLS + ("modelfusion-ide-browser",)

OKG_POLICY_SCOPES_HTML = """
<!doctype html>
<html>
  <head><title>OKG Policy Scopes</title></head>
  <body>
    <h2>In Scope</h2>
    <table>
      <thead>
        <tr><th>Asset</th><th>Type</th><th>Max Severity</th><th>Eligible for Submission</th><th>Bounty</th></tr>
      </thead>
      <tbody>
        <tr><td>*.okg.com</td><td>WILDCARD</td><td>Critical</td><td>Yes</td><td>Eligible</td></tr>
        <tr><td>api.okg.com</td><td>URL</td><td>Critical</td><td>Yes</td><td>Eligible</td></tr>
      </tbody>
    </table>
    <h2>Out of Scope</h2>
    <table>
      <thead>
        <tr><th>Asset</th><th>Type</th><th>Max Severity</th><th>Eligible for Submission</th><th>Bounty</th></tr>
      </thead>
      <tbody>
        <tr><td>admin.okg.com</td><td>URL</td><td>None</td><td>Out of scope</td><td>Ineligible</td></tr>
        <tr><td>legacy-staging.okg.com</td><td>DOMAIN</td><td>None</td><td>No</td><td>Ineligible</td></tr>
      </tbody>
    </table>
  </body>
</html>
"""

SHOPIFY_INELIGIBLE_HTML = """
<!doctype html>
<html>
  <head><title>Shopify Bug Bounty Criteria</title></head>
  <body>
    <h1>Ineligible Issues</h1>
    <ul>
      <li>Any issue that allows a user to be redirected to an arbitrary URL without user interaction (open redirect), unless it is chained with another vulnerability such as OAuth token theft or account takeover</li>
      <li>Self-XSS that cannot be used to attack other users</li>
      <li>Missing security headers (CSP, HSTS, X-Frame-Options)</li>
      <li>Reports against deprecated SDK shopify/shopify-api-php</li>
      <li>Automated scanning with sqlmap or nikto is strictly prohibited</li>
    </ul>
    <h2>Eligible Issues</h2>
    <ul>
      <li>Remote Code Execution (RCE) and Server-Side Request Forgery (SSRF)</li>
      <li>SQL Injection (CWE-89)</li>
    </ul>
  </body>
</html>
"""


def _subprocess_env(*, offline: bool = True) -> dict[str, str]:
    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    if offline:
        env["RFCHUNT_OFFLINE"] = "1"
    else:
        env.pop("RFCHUNT_OFFLINE", None)
    return env


def _run_py(
    script: Path,
    args: list[str],
    *,
    stdin_obj: dict | None = None,
    offline: bool = True,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    kwargs = {}
    if sys.platform == "win32":
        kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
    stdin_text = json.dumps(stdin_obj) if stdin_obj is not None else None
    return subprocess.run(
        [sys.executable, str(script), *args],
        cwd=str(MODELFUSION_ROOT),
        env=_subprocess_env(offline=offline),
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        shell=False,
        timeout=timeout,
        **kwargs,
    )


def _parse_json_stdout(proc: subprocess.CompletedProcess[str]) -> dict:
    raw = (proc.stdout or "").strip()
    assert raw, f"Expected JSON stdout, got empty stdout. stderr={proc.stderr!r}"
    return json.loads(raw)


def _parse_yaml_frontmatter(text: str) -> dict[str, str]:
    lines = text.splitlines()
    assert lines and lines[0].strip() == "---", "Missing opening YAML frontmatter '---'"
    end_idx = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() == "---":
            end_idx = idx
            break
    assert end_idx is not None, "Missing closing YAML frontmatter '---'"
    meta: dict[str, str] = {}
    cur_key: str | None = None
    cur_vals: list[str] = []
    for line in lines[1:end_idx]:
        if re.match(r"^[A-Za-z0-9_-]+\s*:", line):
            if cur_key is not None:
                meta[cur_key] = " ".join(cur_vals).strip()
            k, v = line.split(":", 1)
            cur_key = k.strip()
            v_clean = v.strip()
            cur_vals = [] if v_clean in (">-", "|", ">", "|-") else [v_clean]
        elif cur_key is not None and (line.startswith(" ") or line.startswith("\t")):
            cur_vals.append(line.strip())
    if cur_key is not None:
        meta[cur_key] = " ".join(cur_vals).strip()
    return meta


def _find_control_or_replacement_chars(text: str) -> list[tuple[int, str]]:
    bad: list[tuple[int, str]] = []
    for idx, ch in enumerate(text):
        code = ord(ch)
        if code == 0xFFFD or (code < 0x20 and ch not in ("\n", "\r", "\t")) or code == 0x7F:
            bad.append((idx, repr(ch)))
    return bad


class TestRfcHuntSyncAndR1R3Parity(unittest.TestCase):
    def test_sync_verify_only_lean4_and_gitignore_isolation(self) -> None:
        self.assertTrue(SYNC_SCRIPT.is_file(), f"Missing {SYNC_SCRIPT}")
        self.assertTrue(RFCHUNT_SOURCE.is_dir(), f"Missing read-only RFCHunt source {RFCHUNT_SOURCE}")
        self.assertTrue((MCP_RFCHUNT / ".gitignore").is_file(), "mcp/rfchunt/.gitignore missing")

        head_proc = subprocess.run(
            ["git", "-C", str(RFCHUNT_SOURCE), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            shell=False,
            timeout=20,
        )
        self.assertEqual(head_proc.returncode, 0, head_proc.stderr)
        actual_head = head_proc.stdout.strip()
        self.assertRegex(actual_head, r"^[0-9a-f]{40}$", f"Unexpected HEAD SHA: {actual_head!r}")

        # Verify sync_rfchunt_local.py --verify-only --json
        proc = _run_py(SYNC_SCRIPT, ["--verify-only", "--json"], offline=True, timeout=180)
        self.assertEqual(proc.returncode, 0, f"sync verify failed: stdout={proc.stdout}\nstderr={proc.stderr}")
        summary = _parse_json_stdout(proc)
        self.assertTrue(summary["ok"], f"sync verify summary not ok: {summary}")
        self.assertEqual(summary["head_commit_full"], actual_head)
        self.assertTrue(summary["parity"]["all_match"])
        self.assertTrue(summary["parity"]["gitignore_preserved"])

        # Lean 4 kernel check assertions (0 sorry / 0 custom axioms / kernel_checked)
        lean_audit = summary["lean_audit"]
        self.assertTrue(lean_audit["all_ok"], f"Lean audit failed: {lean_audit}")
        self.assertIsNotNone(lean_audit.get("lean_binary"), "lean.exe must be discovered for kernel checks")
        audited_files = {t["file"]: t for t in lean_audit["targets"]}
        for req_lean in (
            "formal/lean4/DraftQualityGate.lean",
            "formal/lean4/ExplorablePathAccuracyInvariants.lean",
        ):
            self.assertIn(req_lean, audited_files)
            entry = audited_files[req_lean]
            self.assertTrue(entry["exists"], entry)
            self.assertEqual(entry["sorry_count"], 0, entry)
            self.assertEqual(entry["custom_axiom_count"], 0, entry)
            self.assertGreater(entry["theorem_count"], 0, entry)
            self.assertTrue(entry["kernel_checked"], entry)
            self.assertTrue(entry["ok"], entry)

        # mcp/rfchunt/.gitignore isolation: git status --short mcp/rfchunt must be empty
        git_st = subprocess.run(
            ["git", "-C", str(MODELFUSION_ROOT), "status", "--short", "mcp/rfchunt"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            shell=False,
            timeout=60,
        )
        self.assertEqual(git_st.returncode, 0, git_st.stderr)
        self.assertEqual(
            git_st.stdout.strip(),
            "",
            f"mcp/rfchunt must stay cleanly gitignored: got {git_st.stdout!r}",
        )

    def test_bridge_cli_program_scope_argv_and_stdin_modes(self) -> None:
        self.assertTrue(BRIDGE_CLI.is_file(), f"Missing {BRIDGE_CLI}")

        with tempfile.TemporaryDirectory(prefix="mf_bridge_cli_test_") as tmp_dir:
            tmp_path = Path(tmp_dir)
            reports_argv = tmp_path / "reports_argv"
            reports_stdin = tmp_path / "reports_stdin"

            # 1a. argv-only mode: program-schema-build + evaluate + evaluate-finding
            build_argv_proc = _run_py(
                BRIDGE_CLI,
                [
                    "program-schema-build",
                    "--rfchunt-root",
                    str(MCP_RFCHUNT),
                    "--handle",
                    "okg",
                    "--policy-scopes-url",
                    "https://hackerone.com/okg/policy_scopes",
                    "--external-url",
                    "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues",
                    "--policy-text",
                    "Do not test admin.okg.com. Unchained open redirect is ineligible.",
                    "--reports-dir",
                    str(reports_argv),
                    "--json",
                ],
                offline=True,
            )
            self.assertEqual(
                build_argv_proc.returncode,
                0,
                f"argv build failed: stdout={build_argv_proc.stdout}\nstderr={build_argv_proc.stderr}",
            )
            built_argv = _parse_json_stdout(build_argv_proc)
            self.assertTrue(built_argv["ok"])
            self.assertEqual(built_argv["program_handle"], "okg")
            self.assertTrue(built_argv["persisted"])
            self.assertTrue(Path(built_argv["schema_path"]).is_file())
            self.assertRegex(built_argv["schema_sha256"], r"^[0-9a-f]{64}$")

            eval_argv_proc = _run_py(
                BRIDGE_CLI,
                [
                    "program-schema-evaluate",
                    "--rfchunt-root",
                    str(MCP_RFCHUNT),
                    "--handle",
                    "okg",
                    "--target-url",
                    "https://api.okg.com/v1/orders",
                    "--mode",
                    "live",
                    "--reports-dir",
                    str(reports_argv),
                    "--json",
                ],
                offline=True,
            )
            self.assertEqual(eval_argv_proc.returncode, 0, eval_argv_proc.stderr)
            eval_argv = _parse_json_stdout(eval_argv_proc)
            self.assertTrue(eval_argv["ok"])
            self.assertTrue(eval_argv["schema_parsed"])

            find_argv_proc = _run_py(
                BRIDGE_CLI,
                [
                    "program-schema-evaluate-finding",
                    "--rfchunt-root",
                    str(MCP_RFCHUNT),
                    "--handle",
                    "okg",
                    "--finding-json",
                    json.dumps(
                        {
                            "title": "Unchained Open Redirect in /login",
                            "cwe": "CWE-601",
                            "url": "https://api.okg.com/login?next=https://evil.example",
                        }
                    ),
                    "--reports-dir",
                    str(reports_argv),
                    "--json",
                ],
                offline=True,
            )
            self.assertEqual(find_argv_proc.returncode, 0, find_argv_proc.stderr)
            find_argv = _parse_json_stdout(find_argv_proc)
            self.assertTrue(find_argv["ok"])
            self.assertFalse(find_argv["allowed"], f"Unchained open redirect should be blocked: {find_argv}")

            # 1b. stdin-JSON mode with offline HTML mirrors of okg/policy_scopes & shopify ineligible-issues
            build_stdin_proc = _run_py(
                BRIDGE_CLI,
                ["program-schema-build", "--stdin"],
                stdin_obj={
                    "rfchunt_root": str(MCP_RFCHUNT),
                    "program_handle": "okg",
                    "policy_scopes_url": "https://hackerone.com/okg/policy_scopes",
                    "external_policy_urls": [
                        "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues"
                    ],
                    "policy_scopes_html": OKG_POLICY_SCOPES_HTML,
                    "external_policy_docs": {
                        "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues": SHOPIFY_INELIGIBLE_HTML
                    },
                    "reports_dir": str(reports_stdin),
                    "allow_network": False,
                    "dry_run": False,
                },
                offline=True,
            )
            self.assertEqual(
                build_stdin_proc.returncode,
                0,
                f"stdin build failed: stdout={build_stdin_proc.stdout}\nstderr={build_stdin_proc.stderr}",
            )
            built_stdin = _parse_json_stdout(build_stdin_proc)
            self.assertTrue(built_stdin["ok"])
            schema = built_stdin["schema"]
            in_idents = {a["asset_identifier"] for a in schema["in_scope_assets"]}
            out_idents = {a["asset_identifier"] for a in schema["out_of_scope_assets"]}
            self.assertIn("*.okg.com", in_idents)
            self.assertIn("admin.okg.com", out_idents)
            self.assertTrue(
                any("shopify-api-php" in d.lower() for d in schema.get("deprecated_components", [])),
                f"Expected deprecated shopify-api-php in schema: {schema.get('deprecated_components')}",
            )

            # Explicit out-of-scope admin.okg.com overrides *.okg.com wildcard fail-closed
            eval_oos_proc = _run_py(
                BRIDGE_CLI,
                ["program-schema-evaluate", "--stdin"],
                stdin_obj={
                    "rfchunt_root": str(MCP_RFCHUNT),
                    "program_handle": "okg",
                    "target_url": "https://admin.okg.com/panel",
                    "mode": "live",
                    "reports_dir": str(reports_stdin),
                },
                offline=True,
            )
            self.assertEqual(eval_oos_proc.returncode, 0, eval_oos_proc.stderr)
            eval_oos = _parse_json_stdout(eval_oos_proc)
            self.assertFalse(eval_oos["allowed"], f"admin.okg.com must be blocked: {eval_oos}")

            # In-scope api.okg.com passes target evaluation
            eval_in_proc = _run_py(
                BRIDGE_CLI,
                ["program-schema-evaluate", "--stdin"],
                stdin_obj={
                    "rfchunt_root": str(MCP_RFCHUNT),
                    "program_handle": "okg",
                    "target_url": "https://api.okg.com/v2/health",
                    "mode": "live",
                    "reports_dir": str(reports_stdin),
                },
                offline=True,
            )
            self.assertEqual(eval_in_proc.returncode, 0, eval_in_proc.stderr)
            eval_in = _parse_json_stdout(eval_in_proc)
            self.assertTrue(eval_in["allowed"], f"api.okg.com should be allowed: {eval_in}")

    def test_bridge_cli_blocks_ssrf_and_bad_handles_and_draft_gate_and_cyberstrike(self) -> None:
        # 1. Bad handles rejected fail-closed (use --handle=... so leading '-' reaches validate_program_handle)
        for bad_handle in ("", "../etc", "-evil", "okg\nbad", "a" * 65):
            proc = _run_py(
                BRIDGE_CLI,
                [
                    "program-schema-build",
                    "--rfchunt-root",
                    str(MCP_RFCHUNT),
                    f"--handle={bad_handle}",
                    "--dry-run",
                ],
                offline=True,
            )
            self.assertNotEqual(proc.returncode, 0, f"Bad handle {bad_handle!r} must fail")
            err = _parse_json_stdout(proc)
            self.assertFalse(err["ok"])

        # 2. SSRF / IMDS / non-HTTPS external policy URLs rejected fail-closed
        for bad_url in (
            "http://hackerone.com/okg/policy_scopes",
            "https://169.254.169.254/latest/meta-data/",
            "https://127.0.0.1/policy",
            "https://10.0.0.5/policy",
            "https://192.168.1.1/policy",
            "https://[::1]/policy",
            "https://metadata.google.internal/computeMetadata/v1/",
            "file:///etc/passwd",
            "https://user@hackerone.com/okg",
        ):
            proc = _run_py(
                BRIDGE_CLI,
                [
                    "program-schema-build",
                    "--rfchunt-root",
                    str(MCP_RFCHUNT),
                    "--handle",
                    "okg",
                    "--policy-scopes-url",
                    bad_url,
                    "--dry-run",
                ],
                offline=True,
            )
            self.assertNotEqual(proc.returncode, 0, f"SSRF/unsafe URL {bad_url!r} must be blocked")
            err = _parse_json_stdout(proc)
            self.assertFalse(err["ok"])

        # 3. draft-gate-verify rejects target_synced_to_latest_upstream=false
        base_facts = {
            "title": "Unauthenticated SSRF via req.query.target reaching requests.get",
            "cwe": "CWE-918",
            "attacker_entry_point": "HTTP query parameter req.query.target",
            "trust_boundary": "unauthenticated HTTP edge to internal metadata SSRF boundary",
            "sink_expression": "requests.get(req.query.target)",
            "taint_path": "req.query.target -> proxy_fetch() -> requests.get(req.query.target)",
            "vulnerability_information": "Untrusted req.query.target flows without allowlist validation into requests.get() SSRF sink (CWE-918).",
            "matched_structured_scope": True,
            "eligible_for_submission": True,
            "explicitly_out_of_scope": False,
            "verification_kind": "runtimeExploit",
            "verification_backend": "poe_container_runner",
            "epistemic_status": "PROVEN_RUNTIME",
            "poe_level": 3,
            "claimed_poe_level": 3,
            "claims_proven_runtime": True,
            "poc_verified_runtime": True,
            "poc_transcript": "HTTP/1.1 200 OK\nstdout: SSRF callback received from req.query.target via requests.get()",
            "has_multi_engine_corroboration": True,
            "has_z3_sat_witness": True,
            "has_runtime_boundary_test": True,
            "has_untrusted_taint_reachability": True,
            "has_reproduced_runtime_poc": True,
            "target_synced_to_latest_upstream": False,
            "program_schema_parsed": True,
            "violates_program_schema_rule": False,
            "auto_submit_forbidden": True,
            "submission_allowed": False,
            "requires_archive": False,
        }
        stale_proc = _run_py(
            BRIDGE_CLI,
            [
                "draft-gate-verify",
                "--rfchunt-root",
                str(MCP_RFCHUNT),
                "--facts-json",
                json.dumps(base_facts),
                "--target-synced-to-latest-upstream",
                "false",
                "--json",
            ],
            offline=True,
            timeout=180,
        )
        self.assertEqual(stale_proc.returncode, 0, stale_proc.stderr)
        stale_res = _parse_json_stdout(stale_proc)
        self.assertTrue(stale_res["ok"])
        self.assertFalse(stale_res["passed"])
        self.assertIn("stale_checkout_not_synced_to_latest", stale_res["reasons"])

        # Same check in stdin mode with synced=true passes Lean 4 DraftQualityGate
        synced_facts = dict(base_facts, target_synced_to_latest_upstream=True)
        ok_proc = _run_py(
            BRIDGE_CLI,
            ["draft-gate-verify", "--stdin"],
            stdin_obj={
                "rfchunt_root": str(MCP_RFCHUNT),
                "candidate_facts": synced_facts,
            },
            offline=True,
            timeout=180,
        )
        self.assertEqual(ok_proc.returncode, 0, ok_proc.stderr)
        ok_res = _parse_json_stdout(ok_proc)
        self.assertTrue(ok_res["ok"])
        self.assertTrue(ok_res["passed"], f"Expected valid synced draft to pass: {ok_res}")

        # 3b. draft-gate-verify rejects unfaithful substitute runtime (#4337618 Half A)
        unfaithful_proc = _run_py(
            BRIDGE_CLI,
            [
                "draft-gate-verify",
                "--rfchunt-root",
                str(MCP_RFCHUNT),
                "--facts-json",
                json.dumps(synced_facts),
                "--runtime-environment-faithful",
                "false",
                "--json",
            ],
            offline=True,
            timeout=180,
        )
        self.assertEqual(unfaithful_proc.returncode, 0, unfaithful_proc.stderr)
        unfaithful_res = _parse_json_stdout(unfaithful_proc)
        self.assertTrue(unfaithful_res["ok"])
        self.assertFalse(unfaithful_res["passed"])
        self.assertIn("unfaithful_substitute_runtime_harness", unfaithful_res["reasons"])

        # 3c. draft-gate-verify rejects developer-policy-misconfig-only (#4337618 Half B)
        misconfig_proc = _run_py(
            BRIDGE_CLI,
            [
                "draft-gate-verify",
                "--rfchunt-root",
                str(MCP_RFCHUNT),
                "--facts-json",
                json.dumps(synced_facts),
                "--requires-developer-policy-misconfig",
                "true",
                "--json",
            ],
            offline=True,
            timeout=180,
        )
        self.assertEqual(misconfig_proc.returncode, 0, misconfig_proc.stderr)
        misconfig_res = _parse_json_stdout(misconfig_proc)
        self.assertTrue(misconfig_res["ok"])
        self.assertFalse(misconfig_res["passed"])
        self.assertIn("requires_developer_policy_misconfiguration", misconfig_res["reasons"])

        # 4. cyberstrike-provision --dry-run fails closed under RFCHUNT_OFFLINE=1
        cs_proc = _run_py(
            BRIDGE_CLI,
            [
                "cyberstrike-provision",
                "--rfchunt-root",
                str(MCP_RFCHUNT),
                "--dry-run",
                "--json",
            ],
            offline=True,
        )
        self.assertNotEqual(cs_proc.returncode, 0)
        cs_res = _parse_json_stdout(cs_proc)
        self.assertFalse(cs_res["ok"])
        self.assertEqual(cs_res["status"], "offline_blocked")

    def test_agent_skills_parity_frontmatter_and_hygiene(self) -> None:
        root_skills_dir = MODELFUSION_ROOT / ".agents" / "skills"
        copilot_dir = MODELFUSION_ROOT / "IDE" / "vscode" / "extensions" / "copilot"
        ide_skills_dir = copilot_dir / "assets" / "prompts" / "skills"
        rfchunt_skills_dir = MCP_RFCHUNT / ".agents" / "skills"

        self.assertTrue(root_skills_dir.is_dir(), f"Missing {root_skills_dir}")
        self.assertTrue(ide_skills_dir.is_dir(), f"Missing {ide_skills_dir}")
        self.assertTrue(rfchunt_skills_dir.is_dir(), f"Missing {rfchunt_skills_dir}")

        pkg_json = json.loads(
            (MODELFUSION_ROOT / "IDE" / "vscode" / "extensions" / "copilot" / "package.json").read_text(
                encoding="utf-8"
            )
        )
        registered_skill_paths = {
            entry.get("path")
            for entry in pkg_json.get("contributes", {}).get("chatSkills", [])
            if isinstance(entry, dict)
        }

        for skill_name in ALL_EXPECTED_SKILLS:
            root_skill = root_skills_dir / skill_name / "SKILL.md"
            ide_skill = ide_skills_dir / skill_name / "SKILL.md"
            self.assertTrue(root_skill.is_file(), f"Missing skill in .agents/skills: {root_skill}")
            self.assertTrue(ide_skill.is_file(), f"Missing skill in copilot assets: {ide_skill}")

            root_text = root_skill.read_text(encoding="utf-8")
            ide_text = ide_skill.read_text(encoding="utf-8")
            self.assertEqual(root_text, ide_text, f"Skill mismatch between .agents/skills and copilot assets: {skill_name}")

            bad_chars = _find_control_or_replacement_chars(root_text)
            self.assertEqual(bad_chars, [], f"Control/replacement chars in {skill_name}: {bad_chars}")

            meta = _parse_yaml_frontmatter(root_text)
            self.assertEqual(meta.get("name"), skill_name, f"Frontmatter name mismatch in {skill_name}: {meta}")
            self.assertTrue(meta.get("description"), f"Frontmatter description missing in {skill_name}")

            rel_posix = ide_skill.relative_to(copilot_dir).as_posix()
            expected_pkg_path = "".join((".", "/", rel_posix))
            self.assertIn(
                expected_pkg_path,
                registered_skill_paths,
                f"Skill {skill_name} not registered in package.json contributes.chatSkills",
            )

        for rfc_skill in EXPECTED_RFCHUNT_SKILLS:
            src_skill = rfchunt_skills_dir / rfc_skill / "SKILL.md"
            dst_skill = root_skills_dir / rfc_skill / "SKILL.md"
            self.assertTrue(src_skill.is_file(), f"Missing RFCHunt skill in mcp/rfchunt: {src_skill}")
            self.assertEqual(
                dst_skill.read_text(encoding="utf-8"),
                src_skill.read_text(encoding="utf-8"),
                f"RFCHunt skill {rfc_skill} diverged from mcp/rfchunt/.agents/skills/",
            )


if __name__ == "__main__":
    unittest.main()
