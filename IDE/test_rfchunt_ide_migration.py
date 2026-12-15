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
            'function provide(){return [new vs.McpStdioServerDefinition("modelfusion","cliide.exe",["--mcp"])];}\n'
            'function reg(){this.disposable = import_vscode41.lm.registerMcpServerDefinitionProvider("modelfusion", provider);}\n',
            encoding="utf-8",
        )

        stats = p.patch_ide_tree(root, Path(r"c:\harfile\rfchunt"))
        assert stats["errors"] == 0, stats
        assert stats["workbench_patched"] == 1, stats
        assert stats["package_json_patched"] == 1, stats
        assert stats["extension_patched"] == 1, stats
        assert stats["bridge_copied"] == 1, stats
        assert (ext_dir / "dist" / "rfchunt_ide_bridge.js").is_file()

        patched_ext_js = (ext_dir / "dist" / "extension.js").read_text(encoding="utf-8")
        assert 'createChatParticipant("hugos.rfchunt"' in patched_ext_js
        assert 'createChatParticipant("hugos.hackerone"' in patched_ext_js
        assert 'createChatParticipant("hugos.hunt247"' in patched_ext_js
        assert "runRfcHuntAutoProvisionAsync" in patched_ext_js
        assert "runRfcHuntAllEnsembleProxyAsync" in patched_ext_js
        assert "startHunt247Daemon" in patched_ext_js
        assert "runHackerOneVisionUrlHunt" in patched_ext_js

        # Also verify idempotency when MCP provider was already patched but participants were not
        already_mcp_only = (
            'const serverDef = new vscode90.McpStdioServerDefinition("ModelFusion", cliPath, []);\n'
            'const _hugosMcpDefs = [serverDef]; // rfchunt-bugbounty bugbounty_mcp_server.py autoprovision.py\n'
            'this.disposable = import_vscode41.lm.registerMcpServerDefinitionProvider("modelfusion", provider);\n'
        )
        patched_2, chg_2 = p.patch_extension_mcp_provider_content(already_mcp_only, Path(r"c:\harfile\rfchunt"))
        assert chg_2 is True
        assert 'createChatParticipant("hugos.rfchunt"' in patched_2
        assert 'createChatParticipant("hugos.hackerone"' in patched_2
        assert 'createChatParticipant("hugos.hunt247"' in patched_2
        patched_3, chg_3 = p.patch_extension_mcp_provider_content(patched_2, Path(r"c:\harfile\rfchunt"))
        assert chg_3 is False and patched_3 == patched_2

        pkg_after = json.loads((ext_dir / "package.json").read_text(encoding="utf-8"))
        p_names = {x["name"] for x in pkg_after["contributes"]["chatParticipants"]}
        p_ids = {x.get("id") for x in pkg_after["contributes"]["chatParticipants"]}
        assert "rfchunt" in p_names and "hackerone" in p_names and "hunt247" in p_names
        assert "hugos.hunt247" in p_ids
        for pid in ("hugos.hackerone", "hugos.hunt247", "hugos.rfchunt"):
            pcmds = {
                c["name"]
                for x in pkg_after["contributes"]["chatParticipants"]
                if x.get("id") == pid
                for c in x.get("commands", [])
            }
            assert "vision" in pcmds, f"Missing 'vision' command on {pid}: {pcmds}"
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
    timeoutMs: 45000,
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
    timeoutMs: 45000,
    draftOverride: { poc_verified: true, title: 'Verified PoC', severity_rating: 'High' }
  });
  if (res2.submission_allowed !== true) throw new Error('verified draft without captcha should allow HITL submit');

  // 3. validateProxyArg & runRfcHuntAllEnsembleProxy (--all --ensemble --proxy)
  if (bridge.validateProxyArg('auto') !== 'auto') throw new Error('validateProxyArg auto failed');
  if (bridge.validateProxyArg('none') !== 'none') throw new Error('validateProxyArg none failed');
  if (bridge.validateProxyArg('http://127.0.0.1:8080') !== 'http://127.0.0.1:8080') throw new Error('validateProxyArg url failed');
  let rejectedBadProxy = false;
  try { bridge.validateProxyArg('http://127.0.0.1:8080; rm -rf /'); } catch (_) { rejectedBadProxy = true; }
  if (!rejectedBadProxy) throw new Error('validateProxyArg must reject whitespace/injection');

  let rejectedBadTarget = false;
  try { bridge.runRfcHuntAllEnsembleProxy({ target: '--evil-flag', proxy: 'auto', dryRun: true }); } catch (_) { rejectedBadTarget = true; }
  if (!rejectedBadTarget) throw new Error('runRfcHuntAllEnsembleProxy must reject target starting with -');

  const os = require('os');
  const path = require('path');
  const fs = require('fs');
  const tmpTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'rfchunt-ens-test-'));
  try {
    const ensRes = bridge.runRfcHuntAllEnsembleProxy({
      target: tmpTarget,
      proxy: 'auto',
      dryRun: true,
      embedded: true,
      noLlm: true,
      timeoutMs: 60000
    });
    if (!ensRes || !Array.isArray(ensRes.argv)) throw new Error('missing ensemble argv');
    if (!ensRes.argv.includes('--all') || !ensRes.argv.includes('--ensemble') || !ensRes.argv.includes('--proxy')) {
      throw new Error('ensemble argv missing --all --ensemble --proxy: ' + JSON.stringify(ensRes.argv));
    }
    if (!ensRes.markdown || !ensRes.markdown.includes('--all --ensemble --proxy')) {
      throw new Error('ensemble markdown missing header');
    }
  } finally {
    try { fs.rmSync(tmpTarget, { recursive: true, force: true }); } catch (_) {}
  }

  // 4. @hunt247 buildHunt247Argv + getHunt247Status
  const h247Dry = bridge.buildHunt247Argv({ once: true, dryRun: true, program: 'github' });
  if (!h247Dry || !Array.isArray(h247Dry.argv)) throw new Error('missing hunt247 argv');
  for (const reqFlag of ['--sync-public-directory', '--clone-unlocked', '--auto-replenish', '--swarm', '--stage-drafts-api', '--once', '--dry-run']) {
    if (!h247Dry.argv.includes(reqFlag)) {
      throw new Error('hunt247 argv missing flag: ' + reqFlag);
    }
  }
  let rejectedHuntTarget = false;
  try { bridge.buildHunt247Argv({ target: '--bad-target' }); } catch (_) { rejectedHuntTarget = true; }
  if (!rejectedHuntTarget) throw new Error('buildHunt247Argv must reject target starting with -');

  const h247Status = bridge.getHunt247Status();
  if (!h247Status || !h247Status.markdown || !h247Status.markdown.includes('@hunt247')) {
    throw new Error('getHunt247Status missing @hunt247 markdown');
  }

  // 5. HackerOne Computer Vision URL hunt & strict URL validation
  if (typeof bridge.runHackerOneVisionUrlHunt !== 'function') {
    throw new Error('runHackerOneVisionUrlHunt must be exported');
  }
  for (const badUrl of ['http://hackerone.com/bugs', 'https://evil.com/hackerone', 'https://hackerone.com.evil.com/bugs']) {
    let rejected = false;
    try {
      await bridge.runHackerOneVisionUrlHunt({ url: badUrl, skipLoopback: true });
    } catch (_) {
      rejected = true;
    }
    if (!rejected) throw new Error('runHackerOneVisionUrlHunt must reject invalid URL: ' + badUrl);
  }
  const visionDry = await bridge.runHackerOneVisionUrlHunt({
    url: 'https://hackerone.com/github',
    skipLoopback: true
  });
  if (visionDry.status !== 'ok' || visionDry.target_url !== 'https://hackerone.com/github') {
    throw new Error('runHackerOneVisionUrlHunt failed on valid URL');
  }
  if (!visionDry.markdown.includes('https://hackerone.com/github')) {
    throw new Error('visionDry markdown missing target URL');
  }

  const visionMd = bridge.buildHitlHackerOneMarkdown(
    visionDry.context,
    null,
    null,
    {
      status: 'hitl_paused',
      connected: true,
      hitl_paused: true,
      challenge_type: 'Visual Challenge / Login Gate',
      pause_reason: 'Cloudflare Turnstile visible',
      current_url: 'https://hackerone.com/github',
      screenshot_path: 'C:\\temp\\h1.png',
      vision_analysis: {
        model_used: 'moondream:latest',
        page_summary: 'Cloudflare verification widget shown.',
        visual_challenge_detected: true,
        visual_challenge_reason: 'Vision model detected Cloudflare Turnstile',
        grounded_elements: [
          {
            target_query: 'Policy tab',
            bounding_box: { ymin: 100, xmin: 200, ymax: 140, xmax: 300, label: 'Policy tab', confidence: 0.95 },
            click_coordinates: [320, 96]
          }
        ],
        recommended_next_action: 'HITL PAUSE'
      },
      vision_click_executed: {
        blocked: true,
        target: 'submit button',
        reason: 'Blocked target containing submit'
      }
    }
  );
  if (!visionMd.includes('Computer Vision Analysis (`moondream:latest`)') || !visionMd.includes('VISUAL HITL CHALLENGE DETECTED') || !visionMd.includes('(320, 96)')) {
    throw new Error('buildHitlHackerOneMarkdown missing vision analysis / coordinates / HITL badge');
  }
  console.log('IDE_BRIDGE_OK');
})().catch(e => { console.error(e); process.exit(1); });
"""
    res = subprocess.run(
        ["node", "-e", node_code, str(SCRIPT_DIR / "rfchunt_ide_bridge.js")],
        capture_output=True,
        text=True,
        timeout=120,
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
