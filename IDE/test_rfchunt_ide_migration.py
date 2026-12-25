#!/usr/bin/env python3
"""
IDE/test_rfchunt_ide_migration.py
Verifies HugOS IDE RFCHunt MCP & Threat Hunt Director migration:
  1. `IDE/patch_rfchunt_ide.py`: workbench mcpRegistry allowlist (minified + unminified),
     extension.js McpStdioServerDefinition + DirectorLogRouter injection, package.json
     @rfchunt/@hackerone/@hunt247/@director registration (without deprecated /schedule or
     submit_approved_draft), user mcp.json generation, and node --check syntax validation.
  2. `IDE/director_orchestrator.js` + `IDE/director_log_router.js`: presence and sync in
     `IDE/build_msi.ps1` and `IDE/patch_rfchunt_ide.py`, plus 3 sibling OutputChannels
     (`ModelFusion Director`, `rfchunt`, `rfchunt Provisioning` alongside `ModelFusion Server`).
  3. `IDE/rfchunt_ide_bridge.js`: live JSON-RPC stdio call to `c:\\harfile\\rfchunt\\bugbounty_mcp_server.py`,
     HackerOne goal parsing, Turnstile/CAPTCHA HITL pause detection, unconditional Draft-Only HITL
     (`submission_allowed === false`, rejecting `submit_approved_draft`), and Director orchestration.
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
    assert "d.id.endsWith('.raptor')" in out_u
    assert "d.label==='raptor'" in out_u
    # Idempotent
    out_u2, changed_u2 = p.patch_workbench_mcp_registry_content(out_u)
    assert changed_u2 is False and out_u2 == out_u

    # Minified
    minified = 'function r(e){return e.filter(t=>t.id.endsWith(".modelfusion")||t.label==="modelfusion")}'
    out_m, changed_m = p.patch_workbench_mcp_registry_content(minified)
    assert changed_m is True
    assert 't.id.endsWith(".rfchunt")' in out_m
    assert 't.label==="rfchunt-bugbounty"' in out_m
    assert 't.id.endsWith(".raptor")' in out_m
    assert 't.label==="raptor"' in out_m

    # Upgrade from 2-server (.rfchunt + rfchunt-bugbounty) workbench
    legacy_wb = (
        'function r(e){return e.filter(t=>t.id.endsWith(".modelfusion")||t.label==="modelfusion"'
        '||t.id.endsWith(".rfchunt")||t.id.includes(".rfchunt")||t.label==="rfchunt"'
        '||t.id.endsWith(".rfchunt-bugbounty")||t.id.includes(".rfchunt-bugbounty")||t.label==="rfchunt-bugbounty")}'
    )
    up_wb, up_chg = p.patch_workbench_mcp_registry_content(legacy_wb)
    assert up_chg is True
    assert 't.id.endsWith(".raptor")' in up_wb
    assert 't.label==="raptor"' in up_wb
    up_wb2, up_chg2 = p.patch_workbench_mcp_registry_content(up_wb)
    assert up_chg2 is False and up_wb2 == up_wb
    print("  [PASS] Workbench mcpRegistry allowlist patches (unminified + minified + upgrade + idempotent)")


test_workbench_mcp_registry_patch = test_workbench_mcp_registry_patches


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
            'function provide(){\n'
            '  const serverDef = new vs.McpStdioServerDefinition("modelfusion","cliide.exe",["--mcp"]);\n'
            '  return [serverDef];\n'
            '}\n'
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
        assert (ext_dir / "dist" / "director_orchestrator.js").is_file()
        assert (ext_dir / "dist" / "director_log_router.js").is_file()

        patched_ext_js = (ext_dir / "dist" / "extension.js").read_text(encoding="utf-8")
        assert "raptor_mcp_server.py" in patched_ext_js
        assert 'createChatParticipant("hugos.rfchunt"' in patched_ext_js
        assert 'createChatParticipant("hugos.hackerone"' in patched_ext_js
        assert 'createChatParticipant("hugos.hunt247"' in patched_ext_js
        assert 'createChatParticipant("hugos.director"' in patched_ext_js
        assert 'createChatParticipant("hugos.raptor"' in patched_ext_js
        assert 'createChatParticipant("hugos.help"' in patched_ext_js
        assert "runRaptorChatCommandAsync" in patched_ext_js
        assert 'createOutputChannel("HugOS Hunt247")' not in patched_ext_js
        assert "HugOS Hunt247 Live" not in patched_ext_js
        assert "director_log_router.js" in patched_ext_js
        assert "hugos.director.showLogs" in patched_ext_js
        assert "controlDirectorDaemonAsync" in patched_ext_js
        assert ".autoprovision.lock" in patched_ext_js
        assert "--json-stream" in patched_ext_js
        assert "submit_approved_draft" not in patched_ext_js
        assert "manageHunt247ScheduleAsync" not in patched_ext_js
        assert "runRfcHuntAutoProvisionAsync" in patched_ext_js
        assert "runRfcHuntAllEnsembleProxyAsync" in patched_ext_js
        assert "startHunt247Daemon" in patched_ext_js
        assert "runHackerOneVisionUrlHunt" in patched_ext_js
        assert "runThreatHuntDirectorAsync" in patched_ext_js
        assert "runInspectScopeSchemaCommandAsync" in patched_ext_js

        # Also verify idempotency when MCP provider was already patched with legacy output channel/commands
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
        assert 'createChatParticipant("hugos.director"' in patched_2
        assert 'createChatParticipant("hugos.help"' in patched_2
        assert "director_log_router.js" in patched_2
        assert 'createOutputChannel("HugOS Hunt247")' not in patched_2
        patched_3, chg_3 = p.patch_extension_mcp_provider_content(patched_2, Path(r"c:\harfile\rfchunt"))
        assert chg_3 is False and patched_3 == patched_2

        # Verify upgrading an older 4-participant extension.js adds hugos.raptor + hugos.help without duplicating registration block
        legacy_4_part = patched_2.replace(
            '            import_vscode41.chat.createChatParticipant("hugos.help", _makeRfHandler("help"));\n',
            "",
        )
        assert 'createChatParticipant("hugos.help"' not in legacy_4_part
        upgraded_5, chg_up = p.patch_extension_mcp_provider_content(legacy_4_part, Path(r"c:\harfile\rfchunt"))
        assert chg_up is True
        assert 'createChatParticipant("hugos.raptor"' in upgraded_5
        assert 'createChatParticipant("hugos.help"' in upgraded_5
        assert upgraded_5.count("globalThis.__hugosRfcHuntParticipantsRegistered = true;") == 1

        # Verify upgrading a real 5-participant extension.js (with rfchunt-bugbounty but without raptor_mcp_server.py / hugos.raptor)
        legacy_5_ext = (
            'const serverDef = new vscode90.McpStdioServerDefinition("ModelFusion", cliPath, []);\n'
            'const _hugosMcpDefs = [serverDef];\n'
            'try {\n'
            '            if (_fsRf.existsSync(_rfRoot + "\\\\bugbounty_mcp_server.py")) {\n'
            '              _hugosMcpDefs.push(new vscode90.McpStdioServerDefinition("rfchunt-bugbounty", _rfPy, [_rfRoot + "\\\\bugbounty_mcp_server.py"], _rfEnv, "1.0.0"));\n'
            '            }\n'
            '            const _apScript = _rfRoot + "\\\\autoprovision.py";\n'
            '            const _apLockPath = _rfRoot + "\\\\tools\\\\.autoprovision.lock"; // --json-stream\n'
            '} catch (_rfErr) {}\n'
            'this.disposable = import_vscode41.lm.registerMcpServerDefinitionProvider("modelfusion", provider);\n'
            '        try {\n'
            '          if (!globalThis.__hugosRfcHuntParticipantsRegistered) {\n'
            '            globalThis.__hugosRfcHuntParticipantsRegistered = true;\n'
            '            import_vscode41.chat.createChatParticipant("hugos.rfchunt", _makeRfHandler("rfchunt"));\n'
            '            import_vscode41.chat.createChatParticipant("hugos.hackerone", _makeRfHandler("hackerone"));\n'
            '            import_vscode41.chat.createChatParticipant("hugos.hunt247", _makeRfHandler("hunt247"));\n'
            '            import_vscode41.chat.createChatParticipant("hugos.director", _makeRfHandler("director"));\n'
            '            import_vscode41.chat.createChatParticipant("hugos.help", _makeRfHandler("help"));\n'
            '          }\n'
            '        } catch (_rfPartErr) {}\n'
        )
        up_6, up_6_chg = p.patch_extension_mcp_provider_content(legacy_5_ext, Path(r"c:\harfile\rfchunt"))
        assert up_6_chg is True
        assert "raptor_mcp_server.py" in up_6
        assert 'new vscode90.McpStdioServerDefinition("raptor"' in up_6
        assert 'createChatParticipant("hugos.raptor"' in up_6
        assert up_6.count("globalThis.__hugosRfcHuntParticipantsRegistered = true;") == 1
        up_6_idem, up_6_idem_chg = p.patch_extension_mcp_provider_content(up_6, Path(r"c:\harfile\rfchunt"))
        assert up_6_idem_chg is False and up_6_idem == up_6

        # Verify deprecated /schedule, /unschedule, /247 (on director), and submit_approved_draft are stripped
        pkg_with_deprecated = json.loads((ext_dir / "package.json").read_text(encoding="utf-8"))
        for xp in pkg_with_deprecated["contributes"]["chatParticipants"]:
            if xp.get("id") == "hugos.hunt247":
                xp["commands"].extend([
                    {"name": "schedule", "description": "deprecated"},
                    {"name": "unschedule", "description": "deprecated"},
                    {"name": "submit_approved_draft", "description": "deprecated"},
                ])
            if xp.get("id") == "hugos.director":
                xp["commands"].extend([
                    {"name": "247", "description": "deprecated"},
                    {"name": "schedule", "description": "deprecated"},
                ])
        (ext_dir / "package.json").write_text(json.dumps(pkg_with_deprecated), encoding="utf-8")
        assert p.patch_copilot_package_json(ext_dir / "package.json") is True

        pkg_after = json.loads((ext_dir / "package.json").read_text(encoding="utf-8"))
        p_names = {x["name"] for x in pkg_after["contributes"]["chatParticipants"]}
        p_ids = {x.get("id") for x in pkg_after["contributes"]["chatParticipants"]}
        assert "rfchunt" in p_names and "hackerone" in p_names and "hunt247" in p_names and "director" in p_names and "raptor" in p_names and "formal" in p_names and "help" in p_names
        assert "hugos.hunt247" in p_ids and "hugos.director" in p_ids and "hugos.raptor" in p_ids and "hugos.formal" in p_ids and "hugos.help" in p_ids
        help_cmds = {
            c["name"]
            for x in pkg_after["contributes"]["chatParticipants"]
            if x.get("id") == "hugos.help"
            for c in x.get("commands", [])
        }
        assert help_cmds == {"all", "hunt247", "director", "rfchunt", "raptor", "formal", "hackerone", "agent", "cli", "shortcuts"}, f"Unexpected hugos.help commands: {help_cmds}"
        formal_part = [x for x in pkg_after["contributes"]["chatParticipants"] if x.get("id") == "hugos.formal"]
        assert len(formal_part) == 1 and formal_part[0].get("name") == "formal"
        formal_cmds = {c["name"] for c in formal_part[0].get("commands", [])}
        expected_formal_cmds = {
            "status", "validate", "all", "lean4", "dafny", "verus", "kani",
            "aeneas", "rocq", "isabelle", "fstar", "provision", "diff-fuzz", "signal-shield",
        }
        assert formal_cmds == expected_formal_cmds and len(formal_part[0].get("commands", [])) == 14, f"Unexpected hugos.formal commands: {formal_cmds}"
        raptor_part = [x for x in pkg_after["contributes"]["chatParticipants"] if x.get("id") == "hugos.raptor"]
        assert len(raptor_part) == 1 and raptor_part[0].get("name") == "raptor"
        raptor_cmds = {c["name"] for c in raptor_part[0].get("commands", [])}
        expected_raptor_cmds = {
            "url", "folder", "host", "scan", "all", "agentic", "codeql", "sca",
            "crypto", "openant", "analyze", "binary", "describe", "doctor", "status", "findings",
        }
        assert raptor_cmds == expected_raptor_cmds and len(raptor_part[0].get("commands", [])) == 16, f"Unexpected hugos.raptor commands: {raptor_cmds}"
        for pid in ("hugos.hackerone", "hugos.hunt247", "hugos.rfchunt"):
            pcmds = {
                c["name"]
                for x in pkg_after["contributes"]["chatParticipants"]
                if x.get("id") == pid
                for c in x.get("commands", [])
            }
            assert "vision" in pcmds, f"Missing 'vision' command on {pid}: {pcmds}"
            assert "direct" in pcmds, f"Missing 'direct' command on {pid}: {pcmds}"
            assert "submit_approved_draft" not in pcmds, f"Deprecated submit_approved_draft found on {pid}"
            assert "schedule" not in pcmds and "unschedule" not in pcmds, f"Deprecated /schedule found on {pid}"
            if pid in ("hugos.hackerone", "hugos.rfchunt"):
                assert "inspect-scope" in pcmds, f"Missing 'inspect-scope' command on {pid}: {pcmds}"
                assert "scope-schema" in pcmds, f"Missing 'scope-schema' command on {pid}: {pcmds}"
                assert len(pcmds) == 19, f"Expected 19 commands on {pid}, got {len(pcmds)}: {sorted(pcmds)}"
        dir_cmds = {
            c["name"]
            for x in pkg_after["contributes"]["chatParticipants"]
            if x.get("id") == "hugos.director"
            for c in x.get("commands", [])
        }
        expected_dir_cmds = {"run", "start", "pause", "resume", "stop", "plan", "status", "sync-drafts"}
        assert dir_cmds == expected_dir_cmds, f"Unexpected commands on hugos.director: {dir_cmds}"
        agent_cmds = {
            c["name"]
            for x in pkg_after["contributes"]["chatParticipants"]
            if x["name"] == "agent"
            for c in x["commands"]
        }
        assert "hackerone-interactive" in agent_cmds and "rfchunt" in agent_cmds and "direct" in agent_cmds

        # Verify build_msi.ps1 + patch_rfchunt_ide.py sync director_orchestrator.js & director_log_router.js
        assert (SCRIPT_DIR / "director_orchestrator.js").is_file()
        assert (SCRIPT_DIR / "director_log_router.js").is_file()
        build_msi_src = (SCRIPT_DIR / "build_msi.ps1").read_text(encoding="utf-8")
        assert "director_orchestrator.js" in build_msi_src
        assert "director_log_router.js" in build_msi_src
        assert "patch_rfchunt_ide.py" in build_msi_src
        assert "trackedSkillsSrc" in build_msi_src
        verify_msi_src = (SCRIPT_DIR / "verify_msi_contents.py").read_text(encoding="utf-8")
        assert "rfchunt-program-scope-schema" in verify_msi_src
        assert (SCRIPT_DIR.parent / "skills" / "rfchunt-program-scope-schema" / "SKILL.md").is_file()
        patch_ide_src = (SCRIPT_DIR / "patch_rfchunt_ide.py").read_text(encoding="utf-8")
        assert "director_orchestrator.js" in patch_ide_src
        assert "director_log_router.js" in patch_ide_src
        router_src = (SCRIPT_DIR / "director_log_router.js").read_text(encoding="utf-8")
        for ch_name in ("ModelFusion Director", "rfchunt", "rfchunt Provisioning"):
            assert ch_name in router_src, f"Missing OutputChannel {ch_name!r} in director_log_router.js"

        mcp_cfg = Path(td) / "User" / "mcp.json"
        assert p.ensure_ide_user_mcp_json(mcp_cfg, Path(r"c:\harfile\rfchunt")) is True
        cfg_data = json.loads(mcp_cfg.read_text(encoding="utf-8"))
        assert "rfchunt" in cfg_data["servers"] and "rfchunt-bugbounty" in cfg_data["servers"] and "raptor" in cfg_data["servers"]
        assert "raptor_mcp_server.py" in cfg_data["servers"]["raptor"]["args"][0]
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
  if (!res.markdown.includes('INTERACTION PAUSED') || !res.markdown.includes('submission_allowed: false')) {
    throw new Error('markdown missing HITL pause / Draft-Only lock markers');
  }

  // 2. Draft-Only HITL enforcement: submit_approved_draft must be rejected and verified drafts keep submission_allowed === false
  let rejectedSubmitInteractive = false;
  try {
    await bridge.runHackerOneInteractiveInIde({
      programHandle: 'stripe',
      action: 'submit_approved_draft',
      skipLoopback: true,
      timeoutMs: 45000,
      draftOverride: { poc_verified: true, title: 'Verified PoC', severity_rating: 'High' }
    });
  } catch (err) {
    if (/Draft-Only HITL enforced/i.test(err && err.message ? err.message : String(err))) {
      rejectedSubmitInteractive = true;
    }
  }
  if (!rejectedSubmitInteractive) throw new Error('runHackerOneInteractiveInIde must reject submit_approved_draft');

  let rejectedSubmitVision = false;
  try {
    await bridge.runHackerOneVisionUrlHunt({
      url: 'https://hackerone.com/stripe',
      action: 'submit_approved_draft',
      skipLoopback: true
    });
  } catch (err) {
    if (/Draft-Only HITL enforced/i.test(err && err.message ? err.message : String(err))) {
      rejectedSubmitVision = true;
    }
  }
  if (!rejectedSubmitVision) throw new Error('runHackerOneVisionUrlHunt must reject submit_approved_draft');

  const res2 = await bridge.runHackerOneInteractiveInIde({
    programHandle: 'stripe',
    action: 'stage_draft',
    skipLoopback: true,
    timeoutMs: 45000,
    draftOverride: { poc_verified: true, title: 'Verified PoC', severity_rating: 'High' }
  });
  if (res2.submission_allowed !== false || res2.auto_submit_forbidden !== true) {
    throw new Error('Draft-Only HITL requires submission_allowed === false even when poc_verified === true');
  }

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

  // 6. Threat Hunt Director (runThreatHuntDirectorAsync dry-run + fail-closed validation)
  if (!Array.isArray(bridge.DIRECTOR_STAGES) || bridge.DIRECTOR_STAGES.length !== 7) {
    throw new Error('DIRECTOR_STAGES must have 7 stages');
  }
  let rejectedBadStage = false;
  try {
    await bridge.runThreatHuntDirectorAsync({ target: process.argv[2], dryRun: true, stages: ['preflight', 'unknown_stage'] });
  } catch (_) {
    rejectedBadStage = true;
  }
  if (!rejectedBadStage) throw new Error('runThreatHuntDirectorAsync must reject unknown stage fail-closed');

  const dirRes = await bridge.runThreatHuntDirectorAsync({
    target: process.argv[2],
    dryRun: true,
    stages: ['preflight', 'gmail_rl_sync', 'hackerone_vision_cdp', 'ensemble_audit', 'qa_and_handoff'],
  });
  if (!dirRes || dirRes.status !== 'ok') throw new Error('director dry-run failed: ' + JSON.stringify(dirRes));
  if (!Array.isArray(dirRes.stages_executed) || dirRes.stages_executed.length !== 5) {
    throw new Error('director expected 5 executed stages, got: ' + (dirRes.stages_executed && dirRes.stages_executed.length));
  }
  if (!dirRes.markdown || !dirRes.markdown.includes('Threat Hunt Director')) {
    throw new Error('director markdown missing header');
  }
  const dirStatus = bridge.getDirectorStatus();
  if (!dirStatus || !dirStatus.has_report || !dirStatus.markdown.includes('@director')) {
    throw new Error('getDirectorStatus missing persisted report');
  }

  // 7. ProgramScopeSchema, /inspect-scope, SSRF/handle validation, and Lean 4 DraftQualityGate
  if (bridge.validateProgramHandle('shopify') !== 'shopify') throw new Error('validateProgramHandle valid failed');
  if (bridge.validateProgramHandle('aws_vdp') !== 'aws_vdp') throw new Error('validateProgramHandle underscore failed');
  for (const badHandle of ['', '-evil', '--flag', '../etc', 'bad handle', 'a/b']) {
    let rejected = false;
    try { bridge.validateProgramHandle(badHandle); } catch (_) { rejected = true; }
    if (!rejected) throw new Error('validateProgramHandle must reject: ' + JSON.stringify(badHandle));
  }
  const shopifyCriteriaUrl = 'https://www.shopify.com/bugbounty/criteria?q=ineligible-issues';
  if (bridge.validateExternalPolicyUrl(shopifyCriteriaUrl) !== shopifyCriteriaUrl) {
    throw new Error('validateExternalPolicyUrl rejected valid Shopify criteria URL');
  }
  for (const badUrl of [
    'http://www.shopify.com/bugbounty/criteria',
    'https://169.254.169.254/latest/meta-data/',
    'https://127.0.0.1/policy',
    'https://localhost/policy',
    'https://user:pass@www.shopify.com/bugbounty/criteria',
  ]) {
    let rejected = false;
    try { bridge.validateExternalPolicyUrl(badUrl); } catch (_) { rejected = true; }
    if (!rejected) throw new Error('validateExternalPolicyUrl must reject: ' + badUrl);
  }

  const tmpSchemaReports = fs.mkdtempSync(path.join(os.tmpdir(), 'rfchunt-ide-schema-'));
  try {
    const built = await bridge.buildOrLoadProgramScopeSchemaAsync({
      programHandle: 'shopify',
      programName: 'Shopify Bug Bounty',
      policyText: 'External criteria: ' + shopifyCriteriaUrl + '. AI disclosure is required. Rate limit: 1 request per second.',
      structuredScopes: [
        { asset_identifier: 'https://github.com/Shopify/shopify-app-js', asset_type: 'SOURCE_CODE', eligible_for_submission: true, eligible_for_bounty: true }
      ],
      externalPolicyUrls: [shopifyCriteriaUrl],
      externalPolicyDocs: {
        [shopifyCriteriaUrl]: '<h2>Ineligible Issues</h2><ul><li>Unchained open redirects without OAuth token theft or SSRF</li><li>Deprecated SDK: shopify/shopify-api-php</li></ul>'
      },
      reportsDir: tmpSchemaReports,
      allowNetwork: false,
      dryRun: false,
      persist: true,
    });
    if (!built || built.status !== 'ok' || !built.schema_sha256 || built.schema_sha256.length !== 64) {
      throw new Error('buildOrLoadProgramScopeSchemaAsync failed: ' + JSON.stringify(built));
    }
    if (!built.schema_path || !fs.existsSync(built.schema_path)) {
      throw new Error('ProgramScopeSchema was not persisted to disk: ' + built.schema_path);
    }
    if (!built.markdown || !built.markdown.includes('ProgramScopeSchema')) {
      throw new Error('buildOrLoadProgramScopeSchemaAsync markdown missing header');
    }

    // Dry-run reload via /inspect-scope command preserves persisted schema SHA-256
    const inspected = await bridge.runInspectScopeSchemaCommandAsync({
      prompt: '/inspect-scope shopify ' + shopifyCriteriaUrl + ' --dry-run',
      reportsDir: tmpSchemaReports,
    });
    if (!inspected || inspected.program_handle !== 'shopify' || !inspected.schema_sha256) {
      throw new Error('runInspectScopeSchemaCommandAsync failed: ' + JSON.stringify(inspected));
    }
    if (inspected.schema_sha256 !== built.schema_sha256) {
      throw new Error('Dry-run reload drifted schema_sha256: ' + inspected.schema_sha256 + ' !== ' + built.schema_sha256);
    }

    // Pre-test target evaluation: deprecated SDK blocked, active in-scope repo allowed
    const evalDep = await bridge.evaluateTargetAgainstProgramSchemaAsync({
      programHandle: 'shopify',
      targetRepo: 'shopify/shopify-api-php',
      mode: 'static',
      reportsDir: tmpSchemaReports,
      dryRun: true,
    });
    if (evalDep.allowed !== false || evalDep.violatesProgramSchemaRule !== true) {
      throw new Error('Deprecated shopify/shopify-api-php must be blocked: ' + JSON.stringify(evalDep));
    }

    const evalOk = await bridge.evaluateTargetAgainstProgramSchemaAsync({
      programHandle: 'shopify',
      targetRepo: 'Shopify/shopify-app-js',
      mode: 'static',
      reportsDir: tmpSchemaReports,
      dryRun: true,
    });
    if (evalOk.allowed !== true || evalOk.programSchemaParsed !== true) {
      throw new Error('Active Shopify/shopify-app-js must be allowed: ' + JSON.stringify(evalOk));
    }

    // OKG policy_scopes explicit OOS overrides wildcard
    const okgBuilt = await bridge.buildOrLoadProgramScopeSchemaAsync({
      programHandle: 'okg',
      policyScopesHtml: '<html><body><h2>In Scope</h2><table><tr><th>Asset</th><th>Type</th></tr><tr><td>*.okg.com</td><td>WILDCARD</td></tr></table><h2>Out of Scope</h2><table><tr><th>Asset</th><th>Type</th></tr><tr><td>admin.okg.com</td><td>URL</td></tr></table></body></html>',
      reportsDir: tmpSchemaReports,
      dryRun: false,
      persist: true,
    });
    if (!okgBuilt || okgBuilt.program_handle !== 'okg') throw new Error('OKG build failed');
    const okgApi = await bridge.evaluateTargetAgainstProgramSchemaAsync({
      programHandle: 'okg',
      host: 'api.okg.com',
      mode: 'live',
      reportsDir: tmpSchemaReports,
      dryRun: true,
    });
    const okgAdmin = await bridge.evaluateTargetAgainstProgramSchemaAsync({
      programHandle: 'okg',
      host: 'admin.okg.com',
      mode: 'live',
      reportsDir: tmpSchemaReports,
      dryRun: true,
    });
    if (okgApi.allowed !== true) throw new Error('api.okg.com must be allowed: ' + JSON.stringify(okgApi));
    if (okgAdmin.allowed !== false) throw new Error('admin.okg.com must be blocked: ' + JSON.stringify(okgAdmin));

    // Lean 4 DraftQualityGate via bridge CLI: missing & violated schema rejected; valid candidate passes
    const baseValidFacts = {
      matched_structured_scope: true,
      eligible_for_submission: true,
      explicitly_out_of_scope: false,
      verification_kind: 'runtimeExploit',
      claimed_poe_level: 3,
      claims_proven_runtime: true,
      epistemic_status: 'PROVEN_RUNTIME',
      has_multi_engine_corroboration: true,
      has_z3_sat_witness: true,
      has_runtime_boundary_test: true,
      poc_verified_runtime: true,
      has_independent_runtime_oracle: true,
      verification_backend: 'docker',
      poc_transcript: 'HTTP/1.1 200 OK\nuid=0(root)\nPASS: runtime exploit reproduced',
      taint_path: 'req.body.cmd -> subprocess.run(cmd, shell=True)',
      vulnerable_mechanism: 'command_injection',
      sink_expression: 'subprocess.run(cmd, shell=True)',
      target_synced_to_latest_upstream: true,
      program_schema_parsed: true,
      violates_program_schema_rule: false,
      auto_submit_forbidden: true,
      submission_allowed: false,
      requires_archive: true,
      archive_present: true,
      archive_referenced_in_body: true,
      is_duplicate_intent: false,
    };
    const dgNoSchema = await bridge.verifyDraftQualityWithLean4Async({
      candidateFacts: Object.assign({}, baseValidFacts, { program_schema_parsed: false }),
      timeoutMs: 90000,
    });
    if (dgNoSchema.passed !== false || !dgNoSchema.reasons.includes('missing_program_scope_schema')) {
      throw new Error('Lean 4 DraftQualityGate must reject missing_program_scope_schema: ' + JSON.stringify(dgNoSchema));
    }

    const dgValid = await bridge.verifyDraftQualityWithLean4Async({
      candidateFacts: baseValidFacts,
      timeoutMs: 90000,
    });
    if (dgValid.kernel_checked) {
      if (dgValid.passed !== true || dgValid.reasons.length !== 0) {
        throw new Error('Lean 4 DraftQualityGate must approve valid candidate: ' + JSON.stringify(dgValid));
      }
    } else if (!dgValid.reasons.includes('lean4_lake_unavailable')) {
      throw new Error('Unexpected DraftQualityGate rejection without kernel: ' + JSON.stringify(dgValid));
    }
  } finally {
    try { fs.rmSync(tmpSchemaReports, { recursive: true, force: true }); } catch (_) {}
  }

  console.log('IDE_BRIDGE_OK');
  bridge.disposeMcpPool();
})().catch(e => { console.error(e); process.exit(1); });
"""
    repo_root = str(SCRIPT_DIR.parent)
    res = subprocess.run(
        ["node", "-e", node_code, str(SCRIPT_DIR / "rfchunt_ide_bridge.js"), repo_root],
        capture_output=True,
        text=True,
        timeout=420,
    )
    assert res.returncode == 0 and "IDE_BRIDGE_OK" in res.stdout, f"stdout={res.stdout}\nstderr={res.stderr}"

    # Verify --director-json CLI entrypoint
    cli_payload = json.dumps({"dryRun": True, "target": repo_root})
    cli_res = subprocess.run(
        ["node", str(SCRIPT_DIR / "rfchunt_ide_bridge.js"), "--director-json"],
        input=cli_payload,
        capture_output=True,
        text=True,
        timeout=420,
    )
    assert cli_res.returncode == 0, f"--director-json failed: stdout={cli_res.stdout}\nstderr={cli_res.stderr}"
    assert "__DIRECTOR_JSON__" in cli_res.stdout, f"Missing __DIRECTOR_JSON__ marker: {cli_res.stdout}"
    json_line = cli_res.stdout.rsplit("__DIRECTOR_JSON__", 1)[1].strip().splitlines()[0]
    parsed_cli = json.loads(json_line)
    assert parsed_cli["status"] == "ok", parsed_cli
    assert len(parsed_cli["stages_executed"]) == 7, parsed_cli
    print("  [PASS] IDE/rfchunt_ide_bridge.js live RFCHunt MCP stdio + HITL/CAPTCHA + poc_verified + Director tests")


if __name__ == "__main__":
    print("=================================================================")
    print("Running HugOS IDE RFCHunt MCP & HackerOne Migration Verification")
    print("=================================================================")
    test_workbench_mcp_registry_patches()
    test_extension_and_package_and_mcp_json_patches()
    test_rfchunt_ide_bridge_js_live()
    print("\nALL HUGOS IDE MIGRATION TESTS PASSED (100% GREEN)!")
