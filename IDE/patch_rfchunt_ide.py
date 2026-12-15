#!/usr/bin/env python3
"""
HugOS IDE RFCHunt MCP & HackerOne Interactive Computer Use Migration Patcher (`IDE/patch_rfchunt_ide.py`).
===========================================================================================================
Applies idempotent, syntax-verified IDE patches across HugOS IDE packaging (`IDE/VSCode-win32-x64`)
and installed directories (`%LOCALAPPDATA%\\HugOS IDE`):
  1. Workbench `mcpRegistry` allowlist patch (`workbench.desktop.main.js` — both minified & unminified):
     Allows `rfchunt` and `rfchunt-bugbounty` MCP servers alongside `modelfusion`.
  2. Copilot / ModelFusion extension `package.json` registration:
     Registers `@rfchunt` and `@hackerone` chat participants and `/hackerone-interactive`, `/hackerone`,
     `/h1-interactive`, `/rfchunt` slash commands.
  3. Bundles `IDE/rfchunt_ide_bridge.js` into `extensions/copilot/dist/rfchunt_ide_bridge.js` and
     injects `rfchunt` / `rfchunt-bugbounty` into HugOS IDE's `mcp.json` user config (`%APPDATA%\\HugOS\\User\\mcp.json`)
     without touching any Windows Registry or system PATH entries.
"""

from __future__ import annotations

import glob
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Dict, List, Tuple


SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent


def resolve_rfchunt_root() -> Path:
    env_root = os.environ.get("RFCHUNT_ROOT", "").strip()
    if env_root:
        return Path(env_root)
    for cand in [
        REPO_ROOT.parent / "rfchunt",
        Path(r"c:\harfile\rfchunt"),
        Path(r"d:\harfile\rfchunt"),
    ]:
        if (cand / "mcp_server.py").is_file():
            return cand
    return Path(r"c:\harfile\rfchunt")


def resolve_python_exe(rfchunt_root: Path) -> str:
    env_py = os.environ.get("RFCHUNT_PYTHON", "").strip()
    if env_py:
        return env_py
    venv_py = rfchunt_root / ".venv" / "Scripts" / "python.exe"
    if venv_py.is_file():
        return str(venv_py)
    if Path(r"C:\Python314\python.exe").is_file():
        return r"C:\Python314\python.exe"
    return sys.executable or "python"


def build_rfchunt_mcp_servers_dict(rfchunt_root: Path | None = None) -> Dict[str, Dict[str, object]]:
    root = rfchunt_root or resolve_rfchunt_root()
    py = resolve_python_exe(root)
    return {
        "rfchunt": {
            "type": "stdio",
            "command": py,
            "args": [
                str(root / "mcp_server.py"),
                "--db",
                str(root / "terminator.db"),
            ],
            "env": {
                "PYTHONPATH": str(root),
                "PYTHONIOENCODING": "utf-8",
                "PYTHONUNBUFFERED": "1",
            },
        },
        "rfchunt-bugbounty": {
            "type": "stdio",
            "command": py,
            "args": [
                str(root / "bugbounty_mcp_server.py"),
            ],
            "env": {
                "PYTHONPATH": str(root),
                "PYTHONIOENCODING": "utf-8",
                "PYTHONUNBUFFERED": "1",
            },
        },
    }


def patch_workbench_mcp_registry_content(content: str) -> Tuple[str, bool]:
    """
    Idempotently patches HugOS IDE's `mcpRegistry.ts` filter inside `workbench.desktop.main.js`
    (minified or unminified) so `rfchunt` and `rfchunt-bugbounty` MCP servers are allowed
    alongside `modelfusion`.
    """
    if ".rfchunt" in content and "rfchunt-bugbounty" in content:
        return content, False

    pattern = re.compile(
        r"(?P<var>[A-Za-z_$][\w$]*)\.id\.endsWith\((?P<q>['\"])\.modelfusion(?P=q)\)\s*\|\|\s*(?P=var)\.label\s*===\s*(?P<q2>['\"])modelfusion(?P=q2)"
    )

    def _repl(m: re.Match) -> str:
        v = m.group("var")
        q = m.group("q")
        return (
            f"{v}.id.endsWith({q}.modelfusion{q})||{v}.label==={q}modelfusion{q}"
            f"||{v}.id.includes({q}.modelfusion{q})"
            f"||{v}.id.endsWith({q}.rfchunt{q})||{v}.id.includes({q}.rfchunt{q})||{v}.label==={q}rfchunt{q}"
            f"||{v}.id.endsWith({q}.rfchunt-bugbounty{q})||{v}.id.includes({q}.rfchunt-bugbounty{q})||{v}.label==={q}rfchunt-bugbounty{q}"
        )

    new_content, count = pattern.subn(_repl, content)
    return new_content, count > 0


def _inject_rfchunt_chat_participants(content: str) -> Tuple[str, bool]:
    """
    Idempotently injects `createChatParticipant("hugos.rfchunt", ...)` and
    `createChatParticipant("hugos.hackerone", ...)` right after
    `<vscode>.lm.registerMcpServerDefinitionProvider("modelfusion", provider);`
    inside `ModelFusionMcpContrib._registerModelFusionMcpDefinitionProvider()`.
    """
    if (
        'createChatParticipant("hugos.rfchunt"' in content
        and 'createChatParticipant("hugos.hackerone"' in content
        and 'createChatParticipant("hugos.hunt247"' in content
        and 'runHackerOneVisionUrlHunt' in content
        and 'runGmailHackerOneSyncAsync' in content
        and 'HugOS Hunt247 Live' in content
    ):
        return content, False

    old_block_pat = re.compile(
        r"((?P<vs>[A-Za-z_$][\w$]*)\.lm\.registerMcpServerDefinitionProvider\(\s*['\"]modelfusion['\"]\s*,\s*[^)]+\)\s*;)\s*try\s*\{\s*if\s*\(!globalThis\.__hugosRfcHuntParticipantsRegistered[\s\S]*?catch\s*\(_rfPartErr\)\s*\{\s*\}",
        re.MULTILINE,
    )
    m = old_block_pat.search(content)
    if not m:
        reg_pat = re.compile(
            r"((?P<vs>[A-Za-z_$][\w$]*)\.lm\.registerMcpServerDefinitionProvider\(\s*['\"]modelfusion['\"]\s*,\s*[^)]+\)\s*;)"
        )
        m = reg_pat.search(content)
    if not m:
        return content, False

    vs = m.group("vs")
    stmt = m.group(1)
    participant_block = (
        f"{stmt}\n"
        f"        try {{\n"
        f"          if (!globalThis.__hugosRfcHuntParticipantsRegistered && {vs}.chat && typeof {vs}.chat.createChatParticipant === \"function\") {{\n"
        f"            globalThis.__hugosRfcHuntParticipantsRegistered = true;\n"
        f"            const _pathRf = require(\"path\");\n"
        f"            const _vsWs = typeof vscode90 !== \"undefined\" ? vscode90 : {vs};\n"
        f"            const _makeRfHandler = (participantRole) => async (request, _context, stream, _token) => {{\n"
        f"              const cmd = String((request && request.command) || \"\").trim().toLowerCase();\n"
        f"              const prompt = String((request && request.prompt) || \"\").trim();\n"
        f"              let _bridge;\n"
        f"              try {{\n"
        f"                _bridge = require(_pathRf.join(__dirname, \"rfchunt_ide_bridge.js\"));\n"
        f"              }} catch (loadErr) {{\n"
        f"                stream.markdown(`❌ Failed to load \\`rfchunt_ide_bridge.js\\`: ${{loadErr.message}}`);\n"
        f"                return {{ metadata: {{ command: cmd, status: \"error\" }} }};\n"
        f"              }}\n"
        f"              try {{\n"
        f"                if (cmd === \"gmail\" || /^gmail\\b/i.test(prompt)) {{\n"
        f"                  stream.progress(\"Running strictly read-only Gmail & HackerOne Triage RL sync...\");\n"
        f"                  const res = await _bridge.runGmailHackerOneSyncAsync({{\n"
        f"                    dryRun: /--dry-run\\b/i.test(prompt),\n"
        f"                    cdpPort: 9222,\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"gmail\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  cmd === \"vision\" ||\n"
        f"                  (/\\bvision\\b/i.test(prompt) && /https:\\/\\/(?:www\\.)?hackerone\\.com\\//i.test(prompt))\n"
        f"                ) {{\n"
        f"                  const urlM = prompt.match(/https:\\/\\/(?:www\\.)?hackerone\\.com\\/[^\\s\"']+/i);\n"
        f"                  const vtM = prompt.match(/--(?:vision-target|target)(?:=|\\s+)(?:\"([^\"]+)\"|'([^']+)'|([^\\s]+))/i);\n"
        f"                  const vmM = prompt.match(/--(?:vision-model|model)(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  stream.progress(\"Running local Computer Vision (moondream) + live CDP on HackerOne URL...\");\n"
        f"                  const res = await _bridge.runHackerOneVisionUrlHunt({{\n"
        f"                    url: urlM ? urlM[0] : undefined,\n"
        f"                    goal: prompt,\n"
        f"                    visionTarget: vtM ? (vtM[1] || vtM[2] || vtM[3]) : undefined,\n"
        f"                    visionModel: vmM ? vmM[1] : undefined,\n"
        f"                    executeVisionClick: /--click\\b/i.test(prompt),\n"
        f"                    cdpPort: 9222,\n"
        f"                    autoLaunchBrowser: true,\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"vision\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  participantRole === \"hunt247\" ||\n"
        f"                  cmd === \"247\" ||\n"
        f"                  (participantRole === \"rfchunt\" && /^247\\b/i.test(prompt)) ||\n"
        f"                  (participantRole === \"hackerone\" && /^247\\b/i.test(prompt))\n"
        f"                ) {{\n"
        f"                  const subCmd = participantRole === \"hunt247\"\n"
        f"                    ? (cmd || (prompt.split(/\\s+/)[0] || \"start\").toLowerCase().replace(/^\\//, \"\"))\n"
        f"                    : ((prompt.replace(/^247\\b/i, \"\").trim().split(/\\s+/)[0] || \"start\").toLowerCase().replace(/^\\//, \"\"));\n"
        f"                  const dryRun = /--dry-run\\b/i.test(prompt);\n"
        f"                  const headlessOnly = /--headless-only\\b/i.test(prompt);\n"
        f"                  const noBrowserHunt = /--no-browser-hunt\\b/i.test(prompt);\n"
        f"                  const progM = prompt.match(/--program(?:=|\\s+)([A-Za-z0-9_-]{{1,64}})/i);\n"
        f"                  const tgtM = prompt.match(/--target(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const modelM = prompt.match(/--model(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const h247Opts = {{\n"
        f"                    dryRun,\n"
        f"                    headlessOnly,\n"
        f"                    noBrowserHunt,\n"
        f"                    program: progM ? progM[1] : undefined,\n"
        f"                    target: tgtM ? tgtM[1] : undefined,\n"
        f"                    model: modelM ? modelM[1] : undefined,\n"
        f"                    restart: /--restart\\b/i.test(prompt),\n"
        f"                  }};\n"
        f"                  if (subCmd === \"status\") {{\n"
        f"                    const st = _bridge.getHunt247Status();\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"status\", status: st.status }} }};\n"
        f"                  }}\n"
        f"                  if (subCmd === \"stop\") {{\n"
        f"                    const st = _bridge.stopHunt247Daemon();\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"stop\", status: st.status }} }};\n"
        f"                  }}\n"
        f"                  if (subCmd === \"once\") {{\n"
        f"                    stream.progress(\"Running single @hunt247 autonomous hunt cycle...\");\n"
        f"                    const res = await _bridge.runHunt247OnceAsync(h247Opts);\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"once\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (subCmd === \"inbox\") {{\n"
        f"                    stream.progress(\"Attaching live CDP (:9222) HackerOne Inbox & checking ready drafts...\");\n"
        f"                    const h1 = await _bridge.runHackerOneInteractiveInIde({{\n"
        f"                      action: \"check_inbox\",\n"
        f"                      liveCdp: true,\n"
        f"                      autoLaunchBrowser: true,\n"
        f"                      cdpPort: 9222,\n"
        f"                    }});\n"
        f"                    const st = _bridge.getHunt247Status();\n"
        f"                    stream.markdown(`${{h1.markdown}}\\n\\n---\\n\\n${{st.markdown}}`);\n"
        f"                    return {{ metadata: {{ command: \"inbox\", status: h1.status }} }};\n"
        f"                  }}\n"
        f"                  if (subCmd === \"schedule\" || subCmd === \"unschedule\") {{\n"
        f"                    const install = subCmd === \"schedule\";\n"
        f"                    stream.progress(`${{install ? \"Installing\" : \"Removing\"}} 24/7 Task Scheduler job...`);\n"
        f"                    const res = await _bridge.manageHunt247ScheduleAsync(install, h247Opts);\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: subCmd, status: res.status }} }};\n"
        f"                  }}\n"
        f"                  stream.progress(\"Starting 24/7 autonomous RFCHunt + HackerOne hunter daemon...\");\n"
        f"                  const res = await _bridge.startHunt247Daemon(h247Opts);\n"
        f"                  try {{\n"
        f"                    const _logPath = (res && res.log_file) || (res && res.paths && res.paths.logFile);\n"
        f"                    if (_logPath && !h247Opts.dryRun && res.status !== \"exited_early\" && _vsWs && _vsWs.window && typeof _vsWs.window.createTerminal === \"function\") {{\n"
        f"                      const _existingTerm = (_vsWs.window.terminals || []).find((t) => t && t.name === \"HugOS Hunt247 Live\");\n"
        f"                      const _term = _existingTerm || _vsWs.window.createTerminal({{ name: \"HugOS Hunt247 Live\" }});\n"
        f"                      _term.show(true);\n"
        f"                      if (!_existingTerm) {{\n"
        f"                        const _tailCmd = process.platform === \"win32\"\n"
        f"                          ? `Get-Content \"${{_logPath}}\" -Wait -Tail 30`\n"
        f"                          : `tail -f -n 30 \"${{_logPath}}\"`;\n"
        f"                        _term.sendText(_tailCmd, true);\n"
        f"                      }}\n"
        f"                    }}\n"
        f"                  }} catch (_termErr) {{}}\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"start\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (cmd === \"autoprovision\" || /^autoprovision\\b/i.test(prompt)) {{\n"
        f"                  stream.progress(\"Running RFCHunt autoprovision.py...\");\n"
        f"                  const res = await _bridge.runRfcHuntAutoProvisionAsync({{\n"
        f"                    noModels: !/--models\\b/i.test(prompt),\n"
        f"                    force: /--force\\b/i.test(prompt),\n"
        f"                    noDocker: /--no-docker\\b/i.test(prompt),\n"
        f"                  }});\n"
        f"                  const tail = res.stdout ? `\\n\\n\\`\\`\\`text\\n${{res.stdout.slice(-1200)}}\\n\\`\\`\\`` : \"\";\n"
        f"                  stream.markdown(res.markdown + tail);\n"
        f"                  return {{ metadata: {{ command: \"autoprovision\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  cmd === \"rfchunt-all\" ||\n"
        f"                  cmd === \"rfchunt-ensemble\" ||\n"
        f"                  cmd === \"ensemble-audit\" ||\n"
        f"                  /(?:--all\\b|--ensemble\\b|--proxy\\b)/i.test(prompt)\n"
        f"                ) {{\n"
        f"                  const wsFolders = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const defaultTarget = (wsFolders[0] && wsFolders[0].uri && wsFolders[0].uri.fsPath) || process.cwd();\n"
        f"                  const proxyM = prompt.match(/--proxy(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const progM = prompt.match(/--program(?:=|\\s+)([A-Za-z0-9_-]{{1,64}})/i);\n"
        f"                  const outM = prompt.match(/--output-dir(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const cleanedTokens = prompt\n"
        f"                    .replace(/--proxy(?:=|\\s+)[^\\s]+/gi, \"\")\n"
        f"                    .replace(/--program(?:=|\\s+)[A-Za-z0-9_-]+/gi, \"\")\n"
        f"                    .replace(/--output-dir(?:=|\\s+)[^\\s]+/gi, \"\")\n"
        f"                    .replace(/--(?:all|ensemble|dry-run|embedded|no-llm|stride)\\b/gi, \"\")\n"
        f"                    .trim();\n"
        f"                  const targetToken = cleanedTokens.split(/\\s+/).find((t) => t && !t.startsWith(\"-\")) || defaultTarget;\n"
        f"                  stream.progress(`Running RFCHunt --all --ensemble --proxy on ${{targetToken}}...`);\n"
        f"                  const res = await _bridge.runRfcHuntAllEnsembleProxyAsync({{\n"
        f"                    target: targetToken,\n"
        f"                    proxy: proxyM ? proxyM[1] : \"auto\",\n"
        f"                    program: progM ? progM[1] : undefined,\n"
        f"                    outputDir: outM ? outM[1] : undefined,\n"
        f"                    dryRun: /--dry-run\\b/i.test(prompt),\n"
        f"                    embedded: /--embedded\\b/i.test(prompt),\n"
        f"                    noLlm: /--no-llm\\b/i.test(prompt),\n"
        f"                    stride: /--stride\\b/i.test(prompt),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: cmd || \"rfchunt-ensemble\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  participantRole === \"hackerone\" ||\n"
        f"                  [\"inspect_scope\", \"check_inbox\", \"stage_draft\", \"submit_approved_draft\", \"computer-use\", \"hackerone\", \"hackerone-interactive\"].includes(cmd) ||\n"
        f"                  /\\b(?:hackerone|inspect_scope|check_inbox|stage_draft|submit_approved_draft)\\b/i.test(prompt)\n"
        f"                ) {{\n"
        f"                  const action = [\"inspect_scope\", \"check_inbox\", \"stage_draft\", \"submit_approved_draft\"].includes(cmd) ? cmd : undefined;\n"
        f"                  stream.progress(\"Connecting to live Chromium CDP for HackerOne HITL workflow...\");\n"
        f"                  const res = await _bridge.runHackerOneInteractiveInIde({{\n"
        f"                    action,\n"
        f"                    goal: prompt || (cmd ? `hackerone ${{cmd}}` : \"hackerone check_inbox\"),\n"
        f"                    liveCdp: true,\n"
        f"                    autoLaunchBrowser: true,\n"
        f"                    cdpPort: 9222,\n"
        f"                    fillDraftFields: /--fill\\b/i.test(prompt),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: cmd || \"hackerone\", status: res.status }} }};\n"
        f"                }}\n"
        f"                const prov = _bridge.getRfcHuntProvisionReport();\n"
        f"                const sum = prov && prov.summary ? prov.summary : {{}};\n"
        f"                const ready = sum.installed_count != null ? `${{sum.installed_count}}/${{sum.total}}` : \"not yet provisioned\";\n"
        f"                stream.markdown([\n"
        f"                  \"### 🛡️ HugOS RFCHunt Security & Bug Bounty Assistant\",\n"
        f"                  \"\",\n"
        f"                  `- **Provisioned Tools:** \\`${{ready}}\\` (\\`${{prov.report_path}}\\`)`,\n"
        f"                  \"\",\n"
        f"                  \"**Available Commands:**\",\n"
        f"                  \"- \\`@rfchunt /autoprovision\\` — Provision RFCHunt security scanners & isolated Cisco MCP/Skill auditors\",\n"
        f"                  \"- \\`@rfchunt /rfchunt-all\\` / \\`@rfchunt /rfchunt-ensemble\\` — Run \\`rfc_hunt_swarm.py --all --ensemble --proxy\\`\",\n"
        f"                  \"- \\`@rfchunt /check_inbox\\` · \\`@rfchunt /inspect_scope\\` · \\`@rfchunt /stage_draft\\` — Live CDP HackerOne HITL workflows\",\n"
        f"                ].join(\"\\n\"));\n"
        f"                return {{ metadata: {{ command: cmd || \"status\", status: \"ok\" }} }};\n"
        f"              }} catch (runErr) {{\n"
        f"                stream.markdown(`❌ RFCHunt handler error: ${{runErr.message}}`);\n"
        f"                return {{ metadata: {{ command: cmd, status: \"error\" }} }};\n"
        f"              }}\n"
        f"            }};\n"
        f"            {vs}.chat.createChatParticipant(\"hugos.rfchunt\", _makeRfHandler(\"rfchunt\"));\n"
        f"            {vs}.chat.createChatParticipant(\"hugos.hackerone\", _makeRfHandler(\"hackerone\"));\n"
        f"            {vs}.chat.createChatParticipant(\"hugos.hunt247\", _makeRfHandler(\"hunt247\"));\n"
        f"          }}\n"
        f"        }} catch (_rfPartErr) {{}}"
    )
    new_content = content[: m.start()] + participant_block + content[m.end() :]
    return new_content, True


def patch_extension_mcp_provider_content(content: str, rfchunt_root: Path | None = None) -> Tuple[str, bool]:
    """
    Patches HugOS IDE's compiled copilot/modelfusion extension bundle (`extension.js`) so its
    `ModelFusionMcpDefinitionProvider` natively registers `rfchunt` and `rfchunt-bugbounty`
    stdio MCP servers alongside `ModelFusion`, launches background `autoprovision.py`
    on first IDE start when `tools/provision_report.json` is absent, and activates the
    `hugos.rfchunt` and `hugos.hackerone` chat participants.
    """
    any_changed = False
    if not ("rfchunt-bugbounty" in content and "bugbounty_mcp_server.py" in content and "autoprovision.py" in content):
        root = rfchunt_root or resolve_rfchunt_root()
        py_json = json.dumps(resolve_python_exe(root))
        mcp_py_json = json.dumps(str(root / "mcp_server.py"))
        db_json = json.dumps(str(root / "terminator.db"))
        bb_py_json = json.dumps(str(root / "bugbounty_mcp_server.py"))
        root_json = json.dumps(str(root))

        # Pattern 1: Real HugOS IDE extension.js bundle:
        #   const serverDef = new vscode90.McpStdioServerDefinition("ModelFusion", cliPath, [...]);
        #   return [serverDef];
        real_pat = re.compile(
            r"(const\s+(?P<var>[A-Za-z_$][\w$]*)\s*=\s*new\s+(?P<ctor>(?:[A-Za-z_$][\w$]*\.)?McpStdioServerDefinition)\([\s\S]*?\);\s*)return\s*\[\s*(?P=var)\s*\]\s*;",
            re.MULTILINE,
        )
        m_real = real_pat.search(content)
        if m_real:
            var = m_real.group("var")
            ctor = m_real.group("ctor")
            prefix = m_real.group(1)
            injected = (
                f"{prefix}"
                f"const _hugosMcpDefs = [{var}];\n"
                f"          try {{\n"
                f'            const _fsRf = require("fs");\n'
                f'            const _cpRf = require("child_process");\n'
                f'            const _rfRoot = (process.env.RFCHUNT_ROOT && process.env.RFCHUNT_ROOT.trim()) || (_fsRf.existsSync("c:\\\\harfile\\\\rfchunt\\\\mcp_server.py") ? "c:\\\\harfile\\\\rfchunt" : {root_json});\n'
                f'            const _rfPy = (process.env.RFCHUNT_PYTHON && process.env.RFCHUNT_PYTHON.trim()) || (_fsRf.existsSync("C:\\\\Python314\\\\python.exe") ? "C:\\\\Python314\\\\python.exe" : {py_json});\n'
                f'            const _rfEnv = {{ PYTHONPATH: _rfRoot, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1" }};\n'
                f'            if (_fsRf.existsSync(_rfRoot + "\\\\mcp_server.py")) {{\n'
                f'              _hugosMcpDefs.push(new {ctor}("rfchunt", _rfPy, [_rfRoot + "\\\\mcp_server.py", "--db", _rfRoot + "\\\\terminator.db"], _rfEnv, "1.0.0"));\n'
                f"            }}\n"
                f'            if (_fsRf.existsSync(_rfRoot + "\\\\bugbounty_mcp_server.py")) {{\n'
                f'              _hugosMcpDefs.push(new {ctor}("rfchunt-bugbounty", _rfPy, [_rfRoot + "\\\\bugbounty_mcp_server.py"], _rfEnv, "1.0.0"));\n'
                f"            }}\n"
                f'            const _apScript = _rfRoot + "\\\\autoprovision.py";\n'
                f'            const _apReport = _rfRoot + "\\\\tools\\\\provision_report.json";\n'
                f'            if (!globalThis.__hugosRfcHuntAutoProvisionStarted && _fsRf.existsSync(_apScript) && (!_fsRf.existsSync(_apReport) || process.env.RFCHUNT_AUTOPROVISION_ON_START === "1")) {{\n'
                f"              globalThis.__hugosRfcHuntAutoProvisionStarted = true;\n"
                f"              try {{\n"
                f'                const _apChild = _cpRf.spawn(_rfPy, [_apScript, "--no-models"], {{ cwd: _rfRoot, env: Object.assign({{}}, process.env, _rfEnv), detached: false, stdio: "ignore", windowsHide: true }});\n'
                f'                if (_apChild && typeof _apChild.unref === "function") _apChild.unref();\n'
                f'                if (this.logService) this.logService.info("ModelFusionMcpDefinitionProvider: Started background RFCHunt autoprovision.py");\n'
                f"              }} catch (_apErr) {{}}\n"
                f"            }}\n"
                f"          }} catch (_rfErr) {{\n"
                f'            if (this.logService) this.logService.error(`ModelFusionMcpDefinitionProvider: RFCHunt MCP notice: ${{_rfErr.message}}`);\n'
                f"          }}\n"
                f"          return _hugosMcpDefs;"
            )
            content = content[: m_real.start()] + injected + content[m_real.end() :]
            any_changed = True
        else:
            # Pattern 2: Compact inline `return [new <Mod>.McpStdioServerDefinition("modelfusion", ...)]`
            pattern = re.compile(
                r"return\s*\[\s*new\s+(?P<ctor>(?:[A-Za-z_$][\w$]*\.)?McpStdioServerDefinition)\((?P<args>[^;]*?['\"](?:modelfusion|ModelFusion)['\"][^;]*?)\)\s*\]"
            )

            def _repl(m: re.Match) -> str:
                ctor = m.group("ctor")
                args = m.group("args")
                extra_rfchunt = (
                    f'new {ctor}("rfchunt",{py_json},[{mcp_py_json},"--db",{db_json}],'
                    f'{{PYTHONPATH:{root_json},PYTHONIOENCODING:"utf-8",PYTHONUNBUFFERED:"1"}},"1.0.0")'
                )
                extra_bb = (
                    f'new {ctor}("rfchunt-bugbounty",{py_json},[{bb_py_json}],'
                    f'{{PYTHONPATH:{root_json},PYTHONIOENCODING:"utf-8",PYTHONUNBUFFERED:"1"}},"1.0.0")'
                )
                return f"return[new {ctor}({args}),{extra_rfchunt},{extra_bb}]"

            content, count = pattern.subn(_repl, content, count=1)
            if count > 0:
                any_changed = True

    content, part_changed = _inject_rfchunt_chat_participants(content)
    if part_changed:
        any_changed = True

    return content, any_changed


def patch_copilot_package_json(pkg_path: Path) -> bool:
    if not pkg_path.is_file():
        return False
    data = json.loads(pkg_path.read_text(encoding="utf-8"))
    modified = False
    contributes = data.setdefault("contributes", {})
    participants = contributes.setdefault("chatParticipants", [])

    h1_commands = [
        {"name": "inspect_scope", "description": "Inspect HackerOne program scope, max severities, and rules of engagement"},
        {"name": "check_inbox", "description": "Triage HackerOne inbox report statuses with HITL controls"},
        {"name": "stage_draft", "description": "Validate RFCHunt staged draft JSON and populate HackerOne draft fields (HITL safe)"},
        {"name": "submit_approved_draft", "description": "Review poc_verified draft and prepare HITL-approved HackerOne submission"},
        {"name": "computer-use", "description": "Run ModelFusion UI-TARS Computer Use for interactive HackerOne workflows"},
        {"name": "autoprovision", "description": "Run RFCHunt autoprovision.py to auto-provision all security scanners and MCP tools"},
        {"name": "rfchunt-all", "description": "Run RFCHunt rfc_hunt_swarm.py --all --ensemble --proxy security audit"},
        {"name": "rfchunt-ensemble", "description": "Run RFCHunt --all --ensemble --proxy multi-engine security audit"},
        {"name": "ensemble-audit", "description": "Alias for /rfchunt-ensemble (--all --ensemble --proxy)"},
        {"name": "vision", "description": "Run local computer vision (moondream) + live CDP on any https://hackerone.com/... URL (HITL-safe)"},
        {"name": "gmail", "description": "Read-only sync of Gmail HackerOne private invites & triage RL outcomes"},
        {"name": "247", "description": "Launch or check 24/7 autonomous RFCHunt + HackerOne hunter (@hunt247)"},
    ]

    hunt247_commands = [
        {"name": "start", "description": "Start 24/7 continuous autonomous hunt (API sync + clone unlocked + --all --ensemble + QA + draft staging)"},
        {"name": "status", "description": "Show live 24/7 daemon status, log tail, tool count, and READY_TO_CLICK_SUBMIT drafts"},
        {"name": "stop", "description": "Stop the running 24/7 autonomous hunt daemon cleanly"},
        {"name": "once", "description": "Run one full end-to-end autonomous hunt cycle (supports --dry-run)"},
        {"name": "inbox", "description": "Open/attach live CDP (:9222) HackerOne Inbox and list ready drafts"},
        {"name": "vision", "description": "Run local computer vision (moondream) + live CDP on any https://hackerone.com/... URL (HITL-safe)"},
        {"name": "gmail", "description": "Read-only sync of Gmail HackerOne private invites & triage RL outcomes"},
        {"name": "schedule", "description": "Install Windows Task Scheduler 24/7 background hunt job"},
        {"name": "unschedule", "description": "Remove Windows Task Scheduler 24/7 background hunt job"},
    ]

    existing_names = {p.get("name") for p in participants if isinstance(p, dict)}
    existing_ids = {p.get("id") for p in participants if isinstance(p, dict)}

    for np in [
        {
            "id": "hugos.rfchunt",
            "name": "rfchunt",
            "fullName": "HugOS RFCHunt Security & Bug Bounty",
            "description": "RFCHunt MCP autonomous security auditing and HackerOne interactive workflows",
            "locations": ["panel"],
            "commands": h1_commands,
        },
        {
            "id": "hugos.hackerone",
            "name": "hackerone",
            "fullName": "HugOS HackerOne Interactive Computer Use",
            "description": "HackerOne interactive Computer Use with RFCHunt draft validation and strict HITL/CAPTCHA gates",
            "locations": ["panel"],
            "commands": h1_commands,
        },
        {
            "id": "hugos.hunt247",
            "name": "hunt247",
            "fullName": "HugOS 24/7 Autonomous Bug Bounty Hunter",
            "description": "All-in-one 24/7 RFCHunt + HackerOne API + --all --ensemble --proxy + Live CDP autonomous hunter (Draft-Only HITL)",
            "locations": ["panel"],
            "commands": hunt247_commands,
        },
    ]:
        if np["name"] not in existing_names and np["id"] not in existing_ids:
            participants.append(np)
            existing_names.add(np["name"])
            existing_ids.add(np["id"])
            modified = True
        else:
            for existing_p in participants:
                if isinstance(existing_p, dict) and existing_p.get("id") == np["id"]:
                    cmds = existing_p.setdefault("commands", [])
                    have_c = {c.get("name") for c in cmds if isinstance(c, dict)}
                    for nc in np["commands"]:
                        if nc["name"] not in have_c:
                            cmds.append(nc)
                            have_c.add(nc["name"])
                            modified = True

    slash_additions = [
        {"name": "hackerone-interactive", "description": "Process HackerOne interactive Computer Use workflows with RFCHunt MCP & HITL safety gates"},
        {"name": "hackerone", "description": "Interactive HackerOne scope inspection, inbox triage, and RFCHunt draft staging"},
        {"name": "h1-interactive", "description": "Alias for /hackerone-interactive Computer Use HITL workflow"},
        {"name": "rfchunt", "description": "Invoke RFCHunt security & bug bounty MCP workflows inside HugOS IDE"},
        {"name": "autoprovision", "description": "Run RFCHunt autoprovision.py to auto-provision all security tools and isolated Cisco scanners"},
        {"name": "rfchunt-autoprovision", "description": "Alias for /autoprovision (runs C:\\harfile\\rfchunt\\autoprovision.py)"},
        {"name": "rfchunt-all", "description": "Run RFCHunt rfc_hunt_swarm.py --all --ensemble --proxy security audit"},
        {"name": "rfchunt-ensemble", "description": "Run RFCHunt --all --ensemble --proxy multi-engine security audit"},
        {"name": "ensemble-audit", "description": "Alias for /rfchunt-ensemble (--all --ensemble --proxy)"},
        {"name": "247", "description": "Launch or check 24/7 autonomous RFCHunt + HackerOne hunter (@hunt247)"},
    ]
    for p in participants:
        if isinstance(p, dict) and p.get("name") in ("agent", "copilot", "workspace", "hugos", "modelfusion"):
            cmds = p.setdefault("commands", [])
            have = {c.get("name") for c in cmds if isinstance(c, dict)}
            for sc in slash_additions:
                if sc["name"] not in have:
                    cmds.append(sc)
                    have.add(sc["name"])
                    modified = True

    if modified:
        pkg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return modified


def ensure_ide_user_mcp_json(config_path: Path, rfchunt_root: Path | None = None) -> bool:
    """
    Merges `rfchunt` and `rfchunt-bugbounty` stdio MCP definitions into a HugOS IDE `mcp.json`
    (VS Code / Code-OSS `{"servers": {...}}` schema) without removing existing servers.
    """
    config_path.parent.mkdir(parents=True, exist_ok=True)
    data: Dict[str, object] = {}
    if config_path.is_file():
        try:
            loaded = json.loads(config_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict):
                data = loaded
        except Exception:
            data = {}
    servers = data.setdefault("servers", {})
    if not isinstance(servers, dict):
        servers = {}
        data["servers"] = servers

    desired = build_rfchunt_mcp_servers_dict(rfchunt_root)
    changed = False
    for k, v in desired.items():
        if servers.get(k) != v:
            servers[k] = v
            changed = True

    if changed or not config_path.is_file():
        config_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
        return True
    return False


def validate_js_syntax(js_path: Path) -> bool:
    node = shutil.which("node") or r"C:\Program Files\nodejs\node.exe"
    if not node or not Path(node).is_file():
        return True
    res = subprocess.run([node, "--check", str(js_path)], capture_output=True, text=True)
    if res.returncode != 0:
        print(f"  [ERROR] node --check failed for {js_path}: {res.stderr[:400]}")
        return False
    return True


def patch_ide_tree(base_dir: Path, rfchunt_root: Path | None = None) -> Dict[str, int]:
    stats = {
        "workbench_patched": 0,
        "extension_patched": 0,
        "bridge_copied": 0,
        "package_json_patched": 0,
        "errors": 0,
    }
    if not base_dir.is_dir():
        return stats

    # 1. Workbench bundles
    wb_candidates = set(
        glob.glob(str(base_dir / "resources" / "app" / "out" / "vs" / "workbench" / "workbench.desktop.main.js"))
        + glob.glob(str(base_dir / "*" / "resources" / "app" / "out" / "vs" / "workbench" / "workbench.desktop.main.js"))
    )
    for wb_str in sorted(wb_candidates):
        wb = Path(wb_str)
        raw = wb.read_text(encoding="utf-8")
        patched, changed = patch_workbench_mcp_registry_content(raw)
        if changed:
            wb.write_text(patched, encoding="utf-8")
            if validate_js_syntax(wb):
                stats["workbench_patched"] += 1
                print(f"  [OK] Patched mcpRegistry allowlist in {wb}")
            else:
                wb.write_text(raw, encoding="utf-8")
                stats["errors"] += 1

    # 2. Copilot / ModelFusion extension directories
    ext_dirs = set(
        glob.glob(str(base_dir / "resources" / "app" / "extensions" / "copilot"))
        + glob.glob(str(base_dir / "*" / "resources" / "app" / "extensions" / "copilot"))
        + glob.glob(str(base_dir / "resources" / "app" / "extensions" / "modelfusion"))
        + glob.glob(str(base_dir / "*" / "resources" / "app" / "extensions" / "modelfusion"))
    )
    bridge_src = SCRIPT_DIR / "rfchunt_ide_bridge.js"

    for ed_str in sorted(ext_dirs):
        ed = Path(ed_str)
        pkg = ed / "package.json"
        if patch_copilot_package_json(pkg):
            stats["package_json_patched"] += 1
            print(f"  [OK] Registered @rfchunt/@hackerone & slash commands in {pkg}")

        if bridge_src.is_file():
            dist_dir = ed / "dist"
            dist_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(bridge_src, dist_dir / "rfchunt_ide_bridge.js")
            stats["bridge_copied"] += 1

        ext_js = ed / "dist" / "extension.js"
        if ext_js.is_file():
            raw = ext_js.read_text(encoding="utf-8")
            patched, changed = patch_extension_mcp_provider_content(raw, rfchunt_root)
            if changed:
                ext_js.write_text(patched, encoding="utf-8")
                if validate_js_syntax(ext_js):
                    stats["extension_patched"] += 1
                    print(f"  [OK] Injected rfchunt + rfchunt-bugbounty MCP providers in {ext_js}")
                else:
                    ext_js.write_text(raw, encoding="utf-8")
                    stats["errors"] += 1

    return stats


def main(argv: List[str]) -> int:
    skip_installed = "--skip-installed" in argv
    positional = [a for a in argv[1:] if not a.startswith("--")]

    targets: List[Path] = []
    if positional:
        targets.extend(Path(p) for p in positional)
    else:
        targets.append(SCRIPT_DIR / "VSCode-win32-x64")

    if not skip_installed:
        localapp = os.environ.get("LOCALAPPDATA", "")
        if localapp:
            inst = Path(localapp) / "HugOS IDE"
            if inst.is_dir() and inst not in targets:
                targets.append(inst)

    rfchunt_root = resolve_rfchunt_root()
    total_errors = 0
    print("============================================================")
    print("[RFCHUNT IDE MIGRATION] Patching HugOS IDE for RFCHunt MCP & HackerOne Interactive Computer Use")
    print(f"  RFCHunt root: {rfchunt_root}")
    print("============================================================")

    for t in targets:
        if t.is_dir():
            print(f"\n[TARGET] {t}")
            st = patch_ide_tree(t, rfchunt_root)
            total_errors += st["errors"]
            print(f"  Summary: {st}")
        else:
            print(f"[SKIP] Target directory not found: {t}")

    # Always synchronize workspace + HugOS IDE user mcp.json (zero Registry mutation)
    user_configs = [REPO_ROOT / ".vscode" / "mcp.json"]
    if not skip_installed:
        appdata = os.environ.get("APPDATA", "")
        if appdata:
            user_configs.append(Path(appdata) / "HugOS" / "User" / "mcp.json")
            user_configs.append(Path(appdata) / "HugOS IDE" / "User" / "mcp.json")
        userprofile = os.environ.get("USERPROFILE", "")
        if userprofile:
            user_configs.append(Path(userprofile) / ".hugos-ide" / "mcp.json")

    for cfg in user_configs:
        if ensure_ide_user_mcp_json(cfg, rfchunt_root):
            print(f"  [OK] Synchronized RFCHunt MCP config at {cfg}")

    return 1 if total_errors > 0 else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
