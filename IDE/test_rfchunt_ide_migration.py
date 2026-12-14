#!/usr/bin/env python3
"""
IDE/test_rfchunt_ide_migration.py
Verifies HugOS IDE RFCHunt MCP & HackerOne Interactive Computer Use migration:
  1. `IDE/patch_rfchunt_ide.py`: workbench mcpRegistry allowlist (minified + unminified),
     extension.js McpStdioServerDefinition injection, package.json @rfchunt/@hackerone registration,
     user mcp.json generation, and node --check syntax validation.
  2. `IDE/rfchunt_ide_bridge.js`: live JSON-RPC stdio call to `c:\\harfile\\rfchunt\\bugbounty_mcp_server.py`,
     HackerOne goal parsing, Turnstile/CAPTCHA HITL pause detection, `poc_verified` submit lock,
     and Markdown rendering for HugOS IDE Chat Panel.
"""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SCRIPT_DIR))

import patch_rfchunt_ide as p  # noqa: E402


def test_workbench_mcp_registry_patches() -> None:
    # Unminified
    unmin = (
        "public registerCollection(collection) {\n"
        "  const filtered = collection.serverDefinitions.map(defs =>\n"
        "    defs.filter(d => d.id.endsWith('.modelfusion') || d.label === 'modelfusion')\n"
        "  );\n"
        "}\n"
    )
    out_u, changed_u = p.patch_workbench_mcp_registry_content(unmin)
    assert changed_u is True
    assert "d.id.endsWith('.rfchunt')" in out_u
    assert "d.label==='rfchunt-bugbounty'" in out_u
    # Idempotent
    out_u2, changed_u2 = p.patch_workbench_mcp_registry_content(out_u)
    assert changed_u2 is False and out_u2 == out_u

    # Minified
    minified = 'function r(e){return e.filter(t=>t.id.endsWith(".modelfusion")||t.label==="modelfusion")}'
    out_m, changed_m = p.patch_workbench_mcp_registry_content(minified)
    assert changed_m is True
    assert 't.id.endsWith(".rfchunt")' in out_m
    assert 't.label==="rfchunt-bugbounty"' in out_m
    print("  [PASS] Workbench mcpRegistry allowlist patches (unminified + minified + idempotent)")


def test_extension_and_package_and_mcp_json_patches() -> None:
    with tempfile.TemporaryDirectory() as td:
        root = Path(td) / "VSCode-win32-x64"
        wb_dir = root / "resources" / "app" / "out" / "vs" / "workbench"
        wb_dir.mkdir(parents=True)
        wb_file = wb_dir / "workbench.desktop.main.js"
        wb_file.write_text(
            'function reg(defs){return defs.filter(e=>e.id.endsWith(".modelfusion")||e.label==="modelfusion");}\n',
            encoding="utf-8",
        )

        ext_dir = root / "resources" / "app" / "extensions" / "copilot"
        (ext_dir / "dist").mkdir(parents=True)
        (ext_dir / "package.json").write_text(
            json.dumps({
                "name": "copilot",
                "contributes": {
                    "chatParticipants": [
                        {"id": "github.copilot.default", "name": "agent", "commands": []}
                    ]
                },
            }),
            encoding="utf-8",
        )
        (ext_dir / "dist" / "extension.js").write_text(
            'function provide(){return [new vs.McpStdioServerDefinition("modelfusion","cliide.exe",["--mcp"])];}\n',
            encoding="utf-8",
        )

        stats = p.patch_ide_tree(root, Path(r"c:\harfile\rfchunt"))
        assert stats["errors"] == 0, stats
        assert stats["workbench_patched"] == 1, stats
        assert stats["package_json_patched"] == 1, stats
        assert stats["extension_patched"] == 1, stats
        assert stats["bridge_copied"] == 1, stats
        assert (ext_dir / "dist" / "rfchunt_ide_bridge.js").is_file()

        pkg_after = json.loads((ext_dir / "package.json").read_text(encoding="utf-8"))
        p_names = {x["name"] for x in pkg_after["contributes"]["chatParticipants"]}
        assert "rfchunt" in p_names and "hackerone" in p_names
        agent_cmds = {
            c["name"]
            for x in pkg_after["contributes"]["chatParticipants"]
            if x["name"] == "agent"
            for c in x["commands"]
        }
        assert "hackerone-interactive" in agent_cmds and "rfchunt" in agent_cmds

        mcp_cfg = Path(td) / "User" / "mcp.json"
        assert p.ensure_ide_user_mcp_json(mcp_cfg, Path(r"c:\harfile\rfchunt")) is True
        cfg_data = json.loads(mcp_cfg.read_text(encoding="utf-8"))
        assert "rfchunt" in cfg_data["servers"] and "rfchunt-bugbounty" in cfg_data["servers"]
        print("  [PASS] Full IDE tree patching (workbench, extension.js, package.json, bridge, mcp.json) + node --check")


def test_rfchunt_ide_bridge_js_live() -> None:
    node_code = r"""
const bridge = require(process.argv[1]);
(async () => {
  // 1. Live RFCHunt MCP stdio handoff + IDE orchestrator
  const res = await bridge.runHackerOneInteractiveInIde({
    goal: '@agent hackerone-interactive github stage_draft reports/hackerone/github_draft.json',
    skipLoopback: true,
    docOrHtml: '<div class="cf-turnstile"><iframe src="https://challenges.cloudflare.com/cdn-cgi"></iframe></div>'
  });
  if (res.status !== 'ok') throw new Error('status not ok');
  if (res.context.programHandle !== 'github') throw new Error('wrong handle: ' + res.context.programHandle);
  if (res.context.action !== 'stage_draft') throw new Error('wrong action');
  if (res.context.captchaDetected !== true) throw new Error('captcha not detected');
  if (res.submission_allowed !== false) throw new Error('submission must be blocked when poc_verified=false/captcha=true');
  if (!res.handoff_spec || !res.handoff_spec.modelfusion_computer_use) {
    throw new Error('missing live RFCHunt MCP handoff_spec: ' + res.mcp_error);
  }
  if (res.handoff_spec.modelfusion_computer_use.captcha_bypass_allowed !== false) {
    throw new Error('captcha_bypass_allowed must be false');
  }
  if (!res.markdown.includes('INTERACTION PAUSED') || !res.markdown.includes('Final Submit Locked')) {
    throw new Error('markdown missing HITL pause / lock markers');
  }

  // 2. Verified draft with no captcha -> submission_allowed === true
  const res2 = await bridge.runHackerOneInteractiveInIde({
    programHandle: 'stripe',
    action: 'submit_approved_draft',
    skipLoopback: true,
    draftOverride: { poc_verified: true, title: 'Verified PoC', severity_rating: 'High' }
  });
  if (res2.submission_allowed !== true) throw new Error('verified draft without captcha should allow HITL submit');
  console.log('IDE_BRIDGE_OK');
})().catch(e => { console.error(e); process.exit(1); });
"""
    res = subprocess.run(
        ["node", "-e", node_code, str(SCRIPT_DIR / "rfchunt_ide_bridge.js")],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert res.returncode == 0 and "IDE_BRIDGE_OK" in res.stdout, f"stdout={res.stdout}\nstderr={res.stderr}"
    print("  [PASS] IDE/rfchunt_ide_bridge.js live RFCHunt MCP stdio + HITL/CAPTCHA + poc_verified tests")


if __name__ == "__main__":
    print("=================================================================")
    print("Running HugOS IDE RFCHunt MCP & HackerOne Migration Verification")
    print("=================================================================")
    test_workbench_mcp_registry_patches()
    test_extension_and_package_and_mcp_json_patches()
    test_rfchunt_ide_bridge_js_live()
    print("\nALL HUGOS IDE MIGRATION TESTS PASSED (100% GREEN)!")
