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


def _is_valid_rfchunt_root(cand: Path) -> bool:
    has_entry = (cand / "mcp_server.py").is_file() or (cand / "rfc_hunt_swarm.py").is_file()
    has_engine = (cand / "engine" / "host_containment.py").is_file()
    return has_entry and has_engine


def resolve_rfchunt_root() -> Path:
    env_root = os.environ.get("RFCHUNT_ROOT", "").strip()
    if env_root and _is_valid_rfchunt_root(Path(env_root)):
        return Path(env_root)
    for cand in [
        SCRIPT_DIR / "VSCode-win32-x64" / "resources" / "app" / "mcp" / "rfchunt",
        REPO_ROOT / "mcp" / "rfchunt",
        REPO_ROOT.parent / "rfchunt",
        Path(r"d:\harfile\rfchunt"),
        Path(r"c:\harfile\rfchunt"),
    ]:
        if _is_valid_rfchunt_root(cand):
            return cand
    return REPO_ROOT / "mcp" / "rfchunt"


def resolve_writable_db_path(rfchunt_root: Path) -> Path:
    env_db = os.environ.get("RFCHUNT_DB_PATH", "").strip()
    if env_db:
        p = Path(env_db)
        p.parent.mkdir(parents=True, exist_ok=True)
        return p
    norm = str(rfchunt_root).replace("/", "\\").lower()
    is_protected = "\\program files\\" in norm or "\\program files (x86)\\" in norm
    if not is_protected and os.access(rfchunt_root, os.W_OK):
        return rfchunt_root / "terminator.db"
    local_app = os.environ.get("LOCALAPPDATA", "").strip()
    base = Path(local_app) if local_app else (Path.home() / "AppData" / "Local")
    db_dir = base / "HugOS IDE" / "rfchunt"
    db_dir.mkdir(parents=True, exist_ok=True)
    return db_dir / "terminator.db"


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


def build_rfchunt_mcp_servers_dict(
    rfchunt_root: Path | None = None,
    *,
    use_workspace_vars: bool = False,
) -> Dict[str, Dict[str, object]]:
    root = rfchunt_root or resolve_rfchunt_root()
    py = resolve_python_exe(root)
    if use_workspace_vars:
        root_str = r"${workspaceFolder}\mcp\rfchunt"
        db_str = r"${workspaceFolder}\mcp\rfchunt\terminator.db"
    else:
        root_str = str(root)
        db_str = str(resolve_writable_db_path(root))
    servers = {
        "rfchunt": {
            "type": "stdio",
            "command": py,
            "args": [
                f"{root_str}\\mcp_server.py" if use_workspace_vars else str(root / "mcp_server.py"),
                "--db",
                db_str,
            ],
            "env": {
                "PYTHONPATH": root_str,
                "PYTHONIOENCODING": "utf-8",
                "PYTHONUNBUFFERED": "1",
            },
        },
        "rfchunt-bugbounty": {
            "type": "stdio",
            "command": py,
            "args": [
                f"{root_str}\\bugbounty_mcp_server.py" if use_workspace_vars else str(root / "bugbounty_mcp_server.py"),
            ],
            "env": {
                "PYTHONPATH": root_str,
                "PYTHONIOENCODING": "utf-8",
                "PYTHONUNBUFFERED": "1",
            },
        },
        "raptor": {
            "type": "stdio",
            "command": py,
            "args": [
                f"{root_str}\\raptor_mcp_server.py" if use_workspace_vars else str(root / "raptor_mcp_server.py"),
                "--db",
                db_str,
            ],
            "env": {
                "PYTHONPATH": root_str,
                "PYTHONIOENCODING": "utf-8",
                "PYTHONUNBUFFERED": "1",
            },
        },
    }
    leangate_exe = Path(r"D:\harfile\LeanGate\target\release\leangate.exe")
    if leangate_exe.is_file():
        servers["leangate"] = {
            "type": "stdio",
            "command": str(leangate_exe),
            "args": ["mcp"],
        }
    return servers


def patch_workbench_mcp_registry_content(content: str) -> Tuple[str, bool]:
    """
    Idempotently patches HugOS IDE's `mcpRegistry.ts` filter inside `workbench.desktop.main.js`
    (minified or unminified) so `rfchunt`, `rfchunt-bugbounty`, and `raptor` MCP servers are allowed
    alongside `modelfusion`.
    """
    if ".rfchunt" in content and "rfchunt-bugbounty" in content and ".raptor" in content:
        return content, False

    if ".rfchunt" in content and "rfchunt-bugbounty" in content:
        upgrade_pat = re.compile(
            r"(?P<var>[A-Za-z_$][\w$]*)\.label\s*===\s*(?P<q>['\"])rfchunt-bugbounty(?P=q)"
        )

        def _up_repl(m: re.Match) -> str:
            v = m.group("var")
            q = m.group("q")
            return (
                f"{m.group(0)}"
                f"||{v}.id.endsWith({q}.raptor{q})||{v}.id.includes({q}.raptor{q})||{v}.label==={q}raptor{q}"
            )

        new_content, count = upgrade_pat.subn(_up_repl, content)
        return new_content, count > 0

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
            f"||{v}.id.endsWith({q}.raptor{q})||{v}.id.includes({q}.raptor{q})||{v}.label==={q}raptor{q}"
        )

    new_content, count = pattern.subn(_repl, content)
    return new_content, count > 0


def _inject_rfchunt_chat_participants(content: str) -> Tuple[str, bool]:
    """
    Idempotently injects `DirectorLogRouter` (3 sibling OutputChannels:
    `ModelFusion Director`, `rfchunt`, `rfchunt Provisioning`), `hugos.director.showLogs`,
    and the 5 chat participants (`hugos.rfchunt`, `hugos.hackerone`, `hugos.hunt247`,
    `hugos.director`, `hugos.help`) right after `registerMcpServerDefinitionProvider("modelfusion", provider);`.
    """
    if (
        'createChatParticipant("hugos.code"' in content
        and 'createChatParticipant("hugos.director"' in content
        and 'createChatParticipant("hugos.help"' in content
        and 'createChatParticipant("hugos.formal"' in content
        and 'followupProvider' in content
        and 'command: "evolve"' in content
        and 'runFormalChatCommandAsync' in content
        and 'runCyberStrikeAuditAsync' in content
        and 'runLeanGateVerifyAsync' in content
        and 'runMultiTurnCodingLoop' in content
        and 'conversationHistory: _context' in content
        and 'useFusion:' in content
        and '--no-auto-launch' in content
        and 'writeFiles:' in content
        and 'dirSub === "scope"' in content
        and 'dirSub === "raptor"' in content
        and 'dirSub === "formal"' in content
        and '_evolveModeCode' in content
        and 'leangateEvalM' in content
        and 'monorepoDiffFirst' in content
        and 'monorepoFullTreeFallback' in content
        and 'director_log_router.js' in content
        and 'hugos.director.showLogs' in content
        and 'controlDirectorDaemonAsync' in content
        and 'explicitTarget' in content
        and 'runHackerOneApiActionAsync' in content
        and 'runPackagePocArchiveAsync' in content
        and 'runSavePortalDraftsAsync' in content
        and 'runInspectScopeSchemaCommandAsync' in content
        and 'inspect-scope' in content
        and 'scope-schema' in content
        and 'save-portal-drafts' in content
        and 'sync-drafts' in content
        and 'includeVdp' in content
        and 'localOnlyDrafts' in content
        and 'maxDraftsM' in content
        and 'maxDrafts: maxDraftsM ? Number(maxDraftsM[1]) : 0' in content
        and 'Live Cycle Progress' in content
        and '_st.cycle_number' in content
        and '_st.cycle_count || 0' not in content
        and 'while ((!_token || !_token.isCancellationRequested)' in content
        and 'if (_token && _token.isCancellationRequested) break;' in content
        and 'while ((!token || !token.isCancellationRequested)' not in content
        and 'if (token && token.isCancellationRequested)' not in content
        and 'verbose: !/--quiet' in content
        and 'createOutputChannel("HugOS Hunt247")' not in content
        and 'HugOS Hunt247 Live' not in content
        and 'submit_approved_draft' not in content
        and 'manageHunt247ScheduleAsync' not in content
    ):
        return content, False

    old_block_pat = re.compile(
        r"((?P<vs>[A-Za-z_$][\w$]*)\.lm\.registerMcpServerDefinitionProvider\(\s*['\"]modelfusion['\"]\s*,\s*[^)]+\)\s*;)(?:\s*try\s*\{\s*if\s*\(!globalThis\.__hugosRfcHuntParticipantsRegistered[\s\S]*?catch\s*\(_rfPartErr\)\s*\{\s*\})+",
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
        f"            let _logRouter = globalThis.__hugosDirectorLogRouter || null;\n"
        f"            try {{\n"
        f"              if (!_logRouter) {{\n"
        f"                const _routerMod = require(_pathRf.join(__dirname, \"director_log_router.js\"));\n"
        f"                _logRouter = _routerMod.createDirectorLogRouter(_vsWs);\n"
        f"                globalThis.__hugosDirectorLogRouter = _logRouter;\n"
        f"              }}\n"
        f"              if (!globalThis.__hugosDirectorSseStreams && _logRouter && typeof _logRouter.connectLoopbackSseStream === \"function\") {{\n"
        f"                globalThis.__hugosDirectorSseStreams = [\n"
        f"                  _logRouter.connectLoopbackSseStream(\"director\", 5000),\n"
        f"                  _logRouter.connectLoopbackSseStream(\"rfchunt\", 5000),\n"
        f"                  _logRouter.connectLoopbackSseStream(\"provision\", 5000),\n"
        f"                ];\n"
        f"              }}\n"
        f"            }} catch (_lrErr) {{}}\n"
        f"            try {{\n"
        f"              if (!globalThis.__hugosDirectorShowLogsRegistered && _vsWs && _vsWs.commands && typeof _vsWs.commands.registerCommand === \"function\") {{\n"
        f"                globalThis.__hugosDirectorShowLogsRegistered = true;\n"
        f"                _vsWs.commands.registerCommand(\"hugos.director.showLogs\", () => {{\n"
        f"                  if (_logRouter && typeof _logRouter.showChannel === \"function\") _logRouter.showChannel(\"director\", false);\n"
        f"                }});\n"
        f"              }}\n"
        f"            }} catch (_cmdErr) {{}}\n"
        f"            const _makeRfHandler = (participantRole) => async (request, _context, stream, _token) => {{\n"
        f"              const cmd = String((request && request.command) || \"\").trim().toLowerCase();\n"
        f"              const prompt = String((request && request.prompt) || \"\").trim();\n"
        f"              let _bridge;\n"
        f"              try {{\n"
        f"                _bridge = require(_pathRf.join(__dirname, \"rfchunt_ide_bridge.js\"));\n"
        f"                if (_logRouter && typeof _bridge.setBridgeLogRouter === \"function\") {{\n"
        f"                  _bridge.setBridgeLogRouter(_logRouter);\n"
        f"                }}\n"
        f"              }} catch (loadErr) {{\n"
        f"                stream.markdown(`❌ Failed to load \\`rfchunt_ide_bridge.js\\`: ${{loadErr.message}}`);\n"
        f"                return {{ metadata: {{ command: cmd, status: \"error\" }} }};\n"
        f"              }}\n"
        f"              try {{\n"
        f"                if (participantRole === \"help\") {{\n"
        f"                  const _rawCmd = cmd;\n"
        f"                  const _rawPrompt = prompt;\n"
        f"                  const _topic = _rawCmd ? (_rawPrompt ? _rawCmd + \" \" + _rawPrompt : _rawCmd) : _rawPrompt;\n"
        f"                  const _pkgPath = _pathRf.resolve(__dirname, \"..\", \"package.json\");\n"
        f"                  const _md = typeof _bridge.buildHugosHelpMarkdown === \"function\"\n"
        f"                    ? _bridge.buildHugosHelpMarkdown(_topic, {{ packageJsonPath: _pkgPath }})\n"
        f"                    : \"### HugOS IDE Help (`@help`)\\nUse `@help /all`, `@help /hunt247`, `@help /director`, `@help /rfchunt`, `@help /raptor`, `@help /formal`, `@help /hackerone`, `@help /agent`, `@help /cli`, or `@help /shortcuts`.\";\n"
        f"                  stream.markdown(_md);\n"
        f"                  return {{ metadata: {{ command: _rawCmd || \"all\", status: \"ok\", participant: \"help\" }} }};\n"
        f"                }}\n"
        f"                if (participantRole === \"raptor\") {{\n"
        f"                  const _rawCmd = cmd;\n"
        f"                  const _rawPrompt = prompt;\n"
        f"                  const _wsFolders = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const _defaultTarget = (_wsFolders[0] && _wsFolders[0].uri && _wsFolders[0].uri.fsPath) || \"\";\n"
        f"                  const _rfRootResolved = typeof _bridge.resolveRfcHuntRoot === \"function\" ? _bridge.resolveRfcHuntRoot() : undefined;\n"
        f"                  const _rfPyResolved = typeof _bridge.resolvePythonExecutable === \"function\" && _rfRootResolved ? _bridge.resolvePythonExecutable(_rfRootResolved) : undefined;\n"
        f"                  stream.progress(_rawCmd ? `Running RAPTOR /${{_rawCmd}}...` : \"Running RAPTOR security audit...\");\n"
        f"                  const res = await _bridge.runRaptorChatCommandAsync(_rawCmd, _rawPrompt, {{\n"
        f"                    workspaceFolder: _defaultTarget,\n"
        f"                    rfchuntRoot: _rfRootResolved,\n"
        f"                    pythonExecutable: _rfPyResolved,\n"
        f"                    packageJsonPath: _pathRf.resolve(__dirname, \"..\", \"package.json\"),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: _rawCmd || (res.helpOnly ? \"help\" : (res.tool || \"raptor\")), status: res.status || \"ok\", tool: res.tool || null }} }};\n"
        f"                }}\n"
        f"                if (participantRole === \"formal\") {{\n"
        f"                  const _rawCmd = cmd;\n"
        f"                  const _rawPrompt = prompt;\n"
        f"                  const _wsFolders = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const _defaultTarget = (_wsFolders[0] && _wsFolders[0].uri && _wsFolders[0].uri.fsPath) || \"\";\n"
        f"                  const _rfRootResolved = typeof _bridge.resolveRfcHuntRoot === \"function\" ? _bridge.resolveRfcHuntRoot() : undefined;\n"
        f"                  const _rfPyResolved = typeof _bridge.resolvePythonExecutable === \"function\" && _rfRootResolved ? _bridge.resolvePythonExecutable(_rfRootResolved) : undefined;\n"
        f"                  stream.progress(_rawCmd ? `Running Formal Verification /${{_rawCmd}}...` : \"Running Multi-Prover Formal Verification...\");\n"
        f"                  const res = await _bridge.runFormalChatCommandAsync(_rawCmd, _rawPrompt, {{\n"
        f"                    workspaceFolder: _defaultTarget,\n"
        f"                    rfchuntRoot: _rfRootResolved,\n"
        f"                    pythonExecutable: _rfPyResolved,\n"
        f"                    packageJsonPath: _pathRf.resolve(__dirname, \"..\", \"package.json\"),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: _rawCmd || (res.helpOnly ? \"help\" : (res.action || \"formal\")), status: res.status || \"ok\", tool: res.tool || null, proverId: res.proverId || null }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  cmd === \"save-portal-drafts\" ||\n"
        f"                  cmd === \"sync-drafts\" ||\n"
        f"                  (participantRole === \"hackerone\" && /^\\/?(?:save-portal-drafts|sync-drafts)\\b/i.test(prompt)) ||\n"
        f"                  (participantRole === \"director\" && /^\\/?(?:save-portal-drafts|sync-drafts)\\b/i.test(prompt)) ||\n"
        f"                  (participantRole === \"rfchunt\" && /^\\/?(?:save-portal-drafts|sync-drafts)\\b/i.test(prompt))\n"
        f"                ) {{\n"
        f"                  stream.progress(\"Syncing verified drafts & API intents to HackerOne More -> Draft (Draft-Only HITL)...\");\n"
        f"                  const res = await _bridge.runSavePortalDraftsAsync({{ prompt, goal: prompt }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: cmd || (participantRole === \"director\" ? \"sync-drafts\" : \"save-portal-drafts\"), status: res.status, saved_count: res.saved_count || 0, auto_submitted: false }} }};\n"
        f"                }}\n"
        f"                if (participantRole === \"director\" || cmd === \"direct\") {{\n"
        f"                  const firstTok = (prompt.split(/\\s+/)[0] || \"\").toLowerCase().replace(/^\\//, \"\");\n"
        f"                  const rawSub = participantRole === \"director\" ? (cmd || firstTok) : firstTok;\n"
        f"                  const isStatusQuery = !cmd && (!prompt.trim() || /\\b(?:what|doing|status|progress|happening|running|state|update)\\b/i.test(prompt));\n"
        f"                  const dirKnown = [\"run\", \"start\", \"pause\", \"resume\", \"stop\", \"plan\", \"status\", \"scope\", \"inspect-scope\", \"scope-schema\", \"sync-drafts\", \"save-portal-drafts\", \"raptor\", \"formal\", \"ensemble\", \"rfchunt-all\", \"rfchunt-ensemble\", \"ensemble-audit\", \"leangate\", \"cyberstrike\", \"autoprovision\", \"api\", \"package-poc\", \"poc\", \"vision\", \"gmail\"];\n"
        f"                  const dirSub = dirKnown.includes(rawSub) ? rawSub : (isStatusQuery ? \"status\" : \"run\");\n"
        f"                  if (dirSub === \"scope\" || dirSub === \"inspect-scope\" || dirSub === \"scope-schema\") {{\n"
        f"                    const _scopePrompt = (cmd === dirSub ? prompt : prompt.replace(/^\\/?(?:scope|inspect-scope|scope-schema)\\b\\s*/i, \"\")).trim();\n"
        f"                    stream.progress(\"Parsing & inspecting ProgramScopeSchema (policy_scopes, conditional chains, deprecated assets, freeze status)...\");\n"
        f"                    const res = await _bridge.runInspectScopeSchemaCommandAsync({{ command: \"inspect-scope\", prompt: _scopePrompt, goal: _scopePrompt || prompt }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"scope\", status: res.status, schema_sha256: res.schema_sha256 || \"\" }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"sync-drafts\" || dirSub === \"save-portal-drafts\") {{\n"
        f"                    stream.progress(\"Syncing verified drafts & API intents to HackerOne More -> Draft (Draft-Only HITL)...\");\n"
        f"                    const res = await _bridge.runSavePortalDraftsAsync({{ prompt, goal: prompt }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"sync-drafts\", status: res.status, saved_count: res.saved_count || 0, auto_submitted: false }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"raptor\") {{\n"
        f"                    const _wsFoldersR = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                    const _defaultTargetR = (_wsFoldersR[0] && _wsFoldersR[0].uri && _wsFoldersR[0].uri.fsPath) || \"\";\n"
        f"                    const _rfRootR = typeof _bridge.resolveRfcHuntRoot === \"function\" ? _bridge.resolveRfcHuntRoot() : undefined;\n"
        f"                    const _rfPyR = typeof _bridge.resolvePythonExecutable === \"function\" && _rfRootR ? _bridge.resolvePythonExecutable(_rfRootR) : undefined;\n"
        f"                    const _rRest = (cmd === \"raptor\" ? prompt : prompt.replace(/^\\/?raptor\\b\\s*/i, \"\")).trim();\n"
        f"                    const _rToks = _rRest ? _rRest.split(/\\s+/) : [];\n"
        f"                    const _rCand = (_rToks[0] || \"\").toLowerCase().replace(/^\\//, \"\");\n"
        f"                    const _rKnown = [\"url\", \"folder\", \"host\", \"scan\", \"all\", \"agentic\", \"codeql\", \"sca\", \"crypto\", \"openant\", \"analyze\", \"binary\", \"describe\", \"doctor\", \"status\", \"findings\"];\n"
        f"                    const _rSub = _rKnown.includes(_rCand) ? _rCand : \"\";\n"
        f"                    const _rArgs = _rSub ? _rToks.slice(1).join(\" \") : _rRest;\n"
        f"                    stream.progress(_rSub ? `Running RAPTOR /${{_rSub}}...` : \"Running RAPTOR security audit...\");\n"
        f"                    const res = await _bridge.runRaptorChatCommandAsync(_rSub, _rArgs, {{\n"
        f"                      workspaceFolder: _defaultTargetR,\n"
        f"                      rfchuntRoot: _rfRootR,\n"
        f"                      pythonExecutable: _rfPyR,\n"
        f"                      packageJsonPath: _pathRf.resolve(__dirname, \"..\", \"package.json\"),\n"
        f"                    }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"raptor\", status: res.status || \"ok\", tool: res.tool || null }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"formal\") {{\n"
        f"                    const _wsFoldersF = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                    const _defaultTargetF = (_wsFoldersF[0] && _wsFoldersF[0].uri && _wsFoldersF[0].uri.fsPath) || \"\";\n"
        f"                    const _rfRootF = typeof _bridge.resolveRfcHuntRoot === \"function\" ? _bridge.resolveRfcHuntRoot() : undefined;\n"
        f"                    const _rfPyF = typeof _bridge.resolvePythonExecutable === \"function\" && _rfRootF ? _bridge.resolvePythonExecutable(_rfRootF) : undefined;\n"
        f"                    const _fRest = (cmd === \"formal\" ? prompt : prompt.replace(/^\\/?formal\\b\\s*/i, \"\")).trim();\n"
        f"                    const _fToks = _fRest ? _fRest.split(/\\s+/) : [];\n"
        f"                    const _fCand = (_fToks[0] || \"\").toLowerCase().replace(/^\\//, \"\");\n"
        f"                    const _fKnown = [\"validate\", \"provision\", \"status\", \"lean4\", \"rocq\", \"isabelle\", \"fstar\", \"dafny\", \"verus\", \"kani\", \"aeneas\", \"all\", \"diff-fuzz\", \"signal-shield\", \"help\"];\n"
        f"                    const _fSub = _fKnown.includes(_fCand) ? _fCand : (_fRest ? \"validate\" : \"status\");\n"
        f"                    const _fArgs = _fKnown.includes(_fCand) ? _fToks.slice(1).join(\" \") : _fRest;\n"
        f"                    stream.progress(`Running Formal Verification /${{_fSub}}...`);\n"
        f"                    const res = await _bridge.runFormalChatCommandAsync(_fSub, _fArgs, {{\n"
        f"                      workspaceFolder: _defaultTargetF,\n"
        f"                      rfchuntRoot: _rfRootF,\n"
        f"                      pythonExecutable: _rfPyF,\n"
        f"                      packageJsonPath: _pathRf.resolve(__dirname, \"..\", \"package.json\"),\n"
        f"                    }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"formal\", status: res.status || \"ok\", tool: res.tool || null, proverId: res.proverId || null }} }};\n"
        f"                  }}\n"
        f"                  if ([\"ensemble\", \"rfchunt-all\", \"rfchunt-ensemble\", \"ensemble-audit\"].includes(dirSub)) {{\n"
        f"                    if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
        f"                    const _wsFoldersE = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                    const _defaultTargetE = (_wsFoldersE[0] && _wsFoldersE[0].uri && _wsFoldersE[0].uri.fsPath) || process.cwd();\n"
        f"                    const _ePrompt = (cmd === dirSub ? prompt : prompt.replace(/^\\/?(?:ensemble|rfchunt-all|rfchunt-ensemble|ensemble-audit)\\b\\s*/i, \"\")).trim();\n"
        f"                    const _eCleaned = _ePrompt.replace(/--(?:proxy|program|output-dir|cyberstrike-mode|cyberstrike-url|cyberstrike-token)(?:=|\\s+)[^\\s]+/gi, \"\").replace(/--(?:all|ensemble|dry-run|embedded|no-llm|stride|authorized|cyberstrike-ai|enable-cyberstrike-ai|no-cyberstrike-ai|leangate-path-accuracy|no-leangate-path-accuracy)\\b/gi, \"\").trim();\n"
        f"                    const _eTarget = _eCleaned.split(/\\s+/).find((t) => t && !t.startsWith(\"-\")) || _defaultTargetE;\n"
        f"                    stream.progress(`Running RFCHunt --all --ensemble --proxy on ${{_eTarget}}...`);\n"
        f"                    const res = await _bridge.runRfcHuntAllEnsembleProxyAsync({{\n"
        f"                      target: _eTarget,\n"
        f"                      dryRun: /--dry-run\\b/i.test(_ePrompt),\n"
        f"                      authorized: /--authorized\\b/i.test(_ePrompt),\n"
        f"                    }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"ensemble\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"leangate\") {{\n"
        f"                    const stepsM = prompt.match(/--steps(?:=|\\s+)([^\\s]+)/i) || prompt.match(/\\bpath\\s+([^\\s]+)/i);\n"
        f"                    const leangateEvalM = prompt.match(/(?:--eval(?:=|\\s+)|\\b(?:eval|evaluate)\\s+)(\\{{[\\s\\S]*\\}})\\s*$/i);\n"
        f"                    const lgAction = leangateEvalM ? \"evaluate\" : (stepsM ? \"path\" : \"verify\");\n"
        f"                    const lgInput = leangateEvalM ? JSON.parse(leangateEvalM[1]) : undefined;\n"
        f"                    const res = await _bridge.runLeanGateVerifyAsync({{ action: lgAction, steps: stepsM ? stepsM[1] : undefined, input: lgInput }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"leangate\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"cyberstrike\") {{\n"
        f"                    const _wsFoldersC = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                    const _defaultTargetC = (_wsFoldersC[0] && _wsFoldersC[0].uri && _wsFoldersC[0].uri.fsPath) || process.cwd();\n"
        f"                    const _csAfter = prompt.replace(/^\\/?cyberstrike\\b\\s*/i, \"\").trim();\n"
        f"                    const _csAction = /^(?:\\/?status|--status)(?:\\s|$)/i.test(_csAfter) ? \"status\" : \"audit\";\n"
        f"                    const _csTarget = _csAfter.replace(/--[\\w-]+(?:=[^\\s]+|\\s+[^\\s]+)?/g, \"\").trim().split(/\\s+/).find((t) => t && !t.startsWith(\"-\") && t.toLowerCase() !== \"audit\") || _defaultTargetC;\n"
        f"                    const res = await _bridge.runCyberStrikeAuditAsync({{ action: _csAction, target: _csTarget, mode: \"audit\", authorized: /--authorized\\b/i.test(prompt), dryRun: /--dry-run\\b/i.test(prompt) }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"cyberstrike\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"autoprovision\") {{\n"
        f"                    if (_logRouter) _logRouter.showChannel(\"provision\", true);\n"
        f"                    stream.progress(\"Running RFCHunt autoprovision.py...\");\n"
        f"                    const res = await _bridge.runRfcHuntAutoProvisionAsync({{ noModels: !/--models\\b/i.test(prompt), force: /--force\\b/i.test(prompt), noDocker: /--no-docker\\b/i.test(prompt) }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"autoprovision\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"api\") {{\n"
        f"                    const res = await _bridge.runHackerOneApiActionAsync({{ prompt, goal: prompt }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"api\", status: res.status, action: res.action }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"package-poc\" || dirSub === \"poc\") {{\n"
        f"                    const res = await _bridge.runPackagePocArchiveAsync({{ prompt, goal: prompt }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"package-poc\", status: res.status, zip_path: res.zip_path || \"\" }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"vision\") {{\n"
        f"                    const urlM = prompt.match(/https:\\/\\/(?:www\\.)?hackerone\\.com\\/[^\\s\"']+/i);\n"
        f"                    const res = await _bridge.runHackerOneVisionUrlHunt({{ url: urlM ? urlM[0] : undefined, goal: prompt, executeVisionClick: /--click\\b/i.test(prompt), cdpPort: 9222, autoLaunchBrowser: true }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"vision\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"gmail\") {{\n"
        f"                    const res = await _bridge.runGmailHackerOneSyncAsync({{ dryRun: /--dry-run\\b/i.test(prompt), cdpPort: 9222 }});\n"
        f"                    stream.markdown(res.markdown);\n"
        f"                    return {{ metadata: {{ command: \"gmail\", status: res.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"status\") {{\n"
        f"                    const st = await _bridge.controlDirectorDaemonAsync(\"status\", {{}});\n"
        f"                    if (_logRouter) _logRouter.showChannel(\"director\", true);\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"status\", status: st.loop_state || st.status }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"pause\") {{\n"
        f"                    const st = await _bridge.controlDirectorDaemonAsync(\"pause_247\", {{ reason: \"Paused via @director /pause\" }});\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"pause\", status: st.loop_state || \"paused_user\" }} }};\n"
        f"                  }}\n"
        f"                  if (dirSub === \"stop\") {{\n"
        f"                    const st = await _bridge.controlDirectorDaemonAsync(\"stop_247\", {{ reason: \"Stopped via @director /stop\" }});\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"stop\", status: st.loop_state || \"stopped\" }} }};\n"
        f"                  }}\n"
        f"                  const wsFolders = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const defaultTarget = (wsFolders[0] && wsFolders[0].uri && wsFolders[0].uri.fsPath) || process.cwd();\n"
        f"                  const dryRun = dirSub === \"plan\" || /--dry-run\\b/i.test(prompt);\n"
        f"                  const proxyM = prompt.match(/--proxy(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const progM = prompt.match(/--program(?:=|\\s+)([A-Za-z0-9_-]{{1,64}})/i);\n"
        f"                  const urlM = prompt.match(/--(?:hackerone-url|url)(?:=|\\s+)([^\\s]+)/i) || prompt.match(/https:\\/\\/(?:www\\.)?hackerone\\.com\\/[^\\s\"']+/i);\n"
        f"                  const stagesM = prompt.match(/--stages(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const tgtFlagM = prompt.match(/--target(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const cdpM = prompt.match(/--cdp-port(?:=|\\s+)(\\d+)/i);\n"
        f"                  const intM = prompt.match(/--interval-minutes(?:=|\\s+)(\\d+)/i);\n"
        f"                  const maxCycM = prompt.match(/--max-cycles(?:=|\\s+)(\\d+)/i);\n"
        f"                  const maxDraftsM = prompt.match(/--max-drafts(?:=|\\s+)(\\d+)/i);\n"
        f"                  const cleanedDirPrompt = prompt\n"
        f"                    .replace(/--(?:proxy|program|hackerone-url|url|stages|target|cdp-port|interval-minutes|max-cycles|max-drafts)(?:=|\\s+)[^\\s]+/gi, \"\")\n"
        f"                    .replace(/--(?:dry-run|no-vision|auto-launch|auto-launch-browser|no-auto-launch|no-auto-launch-browser|include-vdp|no-poc-zip|no-sandbox|no-monorepo-diff-first|monorepo-full-tree-fallback|verbose|quiet|local-only|local-only-drafts|sync-drafts|auto-post-drafts)\\b/gi, \"\")\n"
        f"                    .replace(/https:\\/\\/(?:www\\.)?hackerone\\.com\\/[^\\s\"']+/gi, \"\")\n"
        f"                    .trim();\n"
        f"                  const posTokens = cleanedDirPrompt.split(/\\s+/).filter((t) => t && !t.startsWith(\"-\") && ![\"run\", \"start\", \"resume\", \"plan\", \"direct\"].includes(t.toLowerCase()));\n"
        f"                  const explicitTarget = Boolean(tgtFlagM || posTokens[0]);\n"
        f"                  const resolvedTarget = tgtFlagM ? tgtFlagM[1] : (posTokens[0] || defaultTarget);\n"
        f"                  const dirOpts = {{\n"
        f"                    target: resolvedTarget,\n"
        f"                    explicitTarget,\n"
        f"                    workspaceRoot: defaultTarget,\n"
        f"                    program: progM ? progM[1] : undefined,\n"
        f"                    hackeroneUrl: urlM ? (urlM[1] || urlM[0]) : undefined,\n"
        f"                    proxy: proxyM ? proxyM[1] : \"auto\",\n"
        f"                    stages: stagesM ? stagesM[1] : undefined,\n"
        f"                    dryRun,\n"
        f"                    useVision: !/--no-vision\\b/i.test(prompt),\n"
        f"                    autoLaunchBrowser: /--no-auto-launch(?:-browser)?\\b/i.test(prompt) ? false : true,\n"
        f"                    includeVdp: /--include-vdp\\b/i.test(prompt),\n"
        f"                    localOnlyDrafts: /--local-only(?:-drafts)?\\b/i.test(prompt),\n"
        f"                    autoPostDrafts: !/--local-only(?:-drafts)?\\b/i.test(prompt),\n"
        f"                    createVerificationZip: !/--no-poc-zip\\b/i.test(prompt),\n"
        f"                    runSandboxVerification: !/--no-sandbox\\b/i.test(prompt),\n"
        f"                    monorepoDiffFirst: !/--no-monorepo-diff-first\\b/i.test(prompt),\n"
        f"                    monorepoFullTreeFallback: /--monorepo-full-tree-fallback\\b/i.test(prompt),\n"
        f"                    verbose: !/--quiet\\b/i.test(prompt),\n"
        f"                    cdpPort: cdpM ? Number(cdpM[1]) : 9222,\n"
        f"                    intervalMinutes: intM ? Number(intM[1]) : undefined,\n"
        f"                    maxCycles: maxCycM ? Number(maxCycM[1]) : 0,\n"
        f"                    maxDrafts: maxDraftsM ? Number(maxDraftsM[1]) : 0,\n"
        f"                    logRouter: _logRouter,\n"
        f"                    onProgress: (m) => {{ try {{ stream.progress(m); if (m) stream.markdown(`- ⏳ ${{m}}\\n`); }} catch (_) {{}} }},\n"
        f"                    onHitlPause: (reason) => {{\n"
        f"                      try {{\n"
        f"                        stream.markdown(`\\n> ⏸️ **Director paused at HITL gate** (\\`${{reason}}\\`) — resolve manually in browser, then run \\`@director /resume\\`.\\n`);\n"
        f"                        if (_vsWs && _vsWs.window && typeof _vsWs.window.showWarningMessage === \"function\") {{\n"
        f"                          _vsWs.window.showWarningMessage(`Director paused at HITL gate (${{reason}}) — resolve manually in browser, then run @director /resume`);\n"
        f"                        }}\n"
        f"                      }} catch (_) {{}}\n"
        f"                    }},\n"
        f"                  }};\n"
        f"                  if (_logRouter) _logRouter.showChannel(\"director\", true);\n"
        f"                  if (dirSub === \"start\" || dirSub === \"resume\") {{\n"
        f"                    stream.progress(dirSub === \"start\" ? \"Starting 24/7 Threat Hunt Director daemon...\" : \"Resuming Threat Hunt Director daemon...\");\n"
        f"                    const res = await _bridge.controlDirectorDaemonAsync(dirSub === \"start\" ? \"start_247\" : \"resume_247\", dirOpts);\n"
        f"                    stream.markdown((res && res.markdown) ? `${{res.markdown}}\\n\\n#### 📡 Live Cycle Progress\\n` : `### 🛰️ 24/7 Threat Hunt Director Started\\n\\n#### 📡 Live Cycle Progress\\n`);\n"
        f"                    let _lastStageKey = \"\";\n"
        f"                    let _pollCount = 0;\n"
        f"                    const _tailStart = Date.now();\n"
        f"                    const _maxTailMs = 15 * 60 * 1000;\n"
        f"                    while ((!_token || !_token.isCancellationRequested) && (Date.now() - _tailStart) < _maxTailMs) {{\n"
        f"                      await new Promise((r) => setTimeout(r, 3000));\n"
        f"                      _pollCount++;\n"
        f"                      if (_token && _token.isCancellationRequested) break;\n"
        f"                      let _st = null;\n"
        f"                      try {{ _st = await _bridge.controlDirectorDaemonAsync(\"status\", {{}}); }} catch (_) {{ break; }}\n"
        f"                      if (!_st) break;\n"
        f"                      const _cycNum = _st.cycle_number ?? _st.cycle_count ?? 0;\n"
        f"                      const _tgtBase = _st.active_target ? _pathRf.basename(String(_st.active_target)) : \"\";\n"
        f"                      const _progLabel = _st.active_program || \"generic\";\n"
        f"                      const _stageKey = `${{_st.loop_state || \"\"}}|${{_st.current_stage || \"\"}}|${{_cycNum}}|${{_progLabel}}|${{_tgtBase}}`;\n"
        f"                      if (_stageKey !== _lastStageKey) {{\n"
        f"                        _lastStageKey = _stageKey;\n"
        f"                        const _tgtPart = _tgtBase ? ` · Target: \\`${{_tgtBase}}\\`` : \"\";\n"
        f"                        const _msg = `State: \\`${{_st.loop_state || \"running\"}}\\` · Stage: \\`${{_st.current_stage || \"idle\"}}\\` · Cycle #${{_cycNum}} · Program: \\`${{_progLabel}}\\`${{_tgtPart}} · Tools: \\`${{_st.tools_executed || 0}}\\` · Drafts: \\`${{_st.staged_count || 0}}\\` (Portal Saved: \\`${{_st.portal_saved_count || 0}}\\`)`;\n"
        f"                        stream.progress(_msg);\n"
        f"                        stream.markdown(`- 🔄 ${{_msg}}\\n`);\n"
        f"                      }}\n"
        f"                      if ([\"cooldown_wait\", \"paused_hitl\", \"paused_user\", \"stopped\"].includes(_st.loop_state) || (_st.loop_state === \"idle\" && (_cycNum > 0 || _pollCount > 0))) {{\n"
        f"                        stream.markdown(`\\n---\\n\\n${{_st.markdown || \"\"}}`);\n"
        f"                        break;\n"
        f"                      }}\n"
        f"                    }}\n"
        f"                    return {{ metadata: {{ command: dirSub, status: res.loop_state || res.status }} }};\n"
        f"                  }}\n"
        f"                  stream.progress(dryRun ? \"Planning 7-stage Threat Hunt Director sequence (dry-run)...\" : \"Running 7-stage Threat Hunt Director sequence...\");\n"
        f"                  const res = await _bridge.runThreatHuntDirectorAsync(dirOpts);\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: dirSub === \"plan\" ? \"plan\" : \"run\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (cmd === \"api\" || (participantRole === \"hackerone\" && /^\\/?api\\b/i.test(prompt))) {{\n"
        f"                  stream.progress(\"Querying HackerOne Hacker API v1 (Draft-Only HITL)...\");\n"
        f"                  const res = await _bridge.runHackerOneApiActionAsync({{ prompt, goal: prompt }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"api\", status: res.status, action: res.action }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  cmd === \"package-poc\" ||\n"
        f"                  cmd === \"poc\" ||\n"
        f"                  (participantRole === \"hackerone\" && /^\\/?(?:package-poc|poc)\\b/i.test(prompt)) ||\n"
        f"                  (participantRole === \"rfchunt\" && /^\\/?(?:package-poc|poc)\\b/i.test(prompt))\n"
        f"                ) {{\n"
        f"                  stream.progress(\"Packaging redacted offline PoC verification .zip archive (Draft-Only HITL)...\");\n"
        f"                  const res = await _bridge.runPackagePocArchiveAsync({{ prompt, goal: prompt }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"package-poc\", status: res.status, zip_path: res.zip_path || \"\" }} }};\n"
        f"                }}\n"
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
        f"                    forceRescan: /--force-rescan\\b/i.test(prompt),\n"
        f"                    noMonorepoDiffFirst: /--no-monorepo-diff-first\\b/i.test(prompt),\n"
        f"                    monorepoFullTreeFallback: /--monorepo-full-tree-fallback\\b/i.test(prompt),\n"
        f"                  }};\n"
        f"                  if (subCmd === \"status\") {{\n"
        f"                    const st = _bridge.getHunt247Status();\n"
        f"                    if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"status\", status: st.status }} }};\n"
        f"                  }}\n"
        f"                  if (subCmd === \"stop\") {{\n"
        f"                    const st = _bridge.stopHunt247Daemon();\n"
        f"                    stream.markdown(st.markdown);\n"
        f"                    return {{ metadata: {{ command: \"stop\", status: st.status }} }};\n"
        f"                  }}\n"
        f"                  if (subCmd === \"once\") {{\n"
        f"                    if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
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
        f"                  if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
        f"                  stream.progress(\"Starting 24/7 autonomous RFCHunt + HackerOne hunter daemon...\");\n"
        f"                  const res = await _bridge.startHunt247Daemon(h247Opts);\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"start\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (cmd === \"autoprovision\" || /^autoprovision\\b/i.test(prompt)) {{\n"
        f"                  if (_logRouter) _logRouter.showChannel(\"provision\", true);\n"
        f"                  stream.progress(\"Running RFCHunt autoprovision.py...\");\n"
        f"                  const res = await _bridge.runRfcHuntAutoProvisionAsync({{\n"
        f"                    noModels: !/--models\\b/i.test(prompt),\n"
        f"                    force: /--force\\b/i.test(prompt),\n"
        f"                    noDocker: /--no-docker\\b/i.test(prompt),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"autoprovision\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (cmd === \"cyberstrike\" || (participantRole === \"rfchunt\" && /^\\/?cyberstrike\\b/i.test(prompt))) {{\n"
        f"                  if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
        f"                  const wsFolders = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const defaultTarget = (wsFolders[0] && wsFolders[0].uri && wsFolders[0].uri.fsPath) || process.cwd();\n"
        f"                  const stripCsQ = (v) => (v ? String(v).replace(/^[\"']|[\"']$/g, \"\") : undefined);\n"
        f"                  const csAfterCmd = prompt.replace(/^\\/?cyberstrike\\b\\s*/i, \"\").trim();\n"
        f"                  const csAction = /^(?:\\/?status|--status)(?:\\s|$)/i.test(csAfterCmd) ? \"status\" : \"audit\";\n"
        f"                  const csModeM = prompt.match(/--(?:cyberstrike-mode|mode)(?:=|\\s+)([a-zA-Z]+)/i);\n"
        f"                  const csUrlM = prompt.match(/--(?:cyberstrike-url|url)(?:=|\\s+)(?:\"([^\"]+)\"|'([^']+)'|([^\\s]+))/i);\n"
        f"                  const csTokM = prompt.match(/--(?:cyberstrike-token|token)(?:=|\\s+)(?:\"([^\"]+)\"|'([^']+)'|([^\\s]+))/i);\n"
        f"                  const csTgtM = prompt.match(/--(?:target|folder|repo|dir)(?:=|\\s+)(?:\"([^\"]+)\"|'([^']+)'|([^\\s]+))/i);\n"
        f"                  const cleanedCs = csAfterCmd\n"
        f"                    .replace(/--(?:cyberstrike-mode|mode|cyberstrike-url|url|cyberstrike-token|token|target|folder|repo|dir)(?:=|\\s+)(?:\"[^\"]+\"|'[^']+'|[^\\s]+)/gi, \"\")\n"
        f"                    .replace(/--(?:dry-run|authorized|no-leangate-path-accuracy|leangate-path-accuracy|status)\\b/gi, \"\")\n"
        f"                    .trim();\n"
        f"                  const csTarget = stripCsQ(csTgtM && (csTgtM[1] || csTgtM[2] || csTgtM[3])) || cleanedCs.split(/\\s+/).find((t) => t && !t.startsWith(\"-\") && t.toLowerCase() !== \"audit\") || defaultTarget;\n"
        f"                  stream.progress(csAction === \"status\" ? \"Checking CyberStrikeAI full-clone status...\" : `Running defensive read-only CyberStrikeAI audit on ${{csTarget}}...`);\n"
        f"                  const res = await _bridge.runCyberStrikeAuditAsync({{\n"
        f"                    action: csAction,\n"
        f"                    target: csTarget,\n"
        f"                    mode: csModeM ? csModeM[1] : \"audit\",\n"
        f"                    cyberStrikeUrl: stripCsQ(csUrlM && (csUrlM[1] || csUrlM[2] || csUrlM[3])),\n"
        f"                    cyberStrikeToken: stripCsQ(csTokM && (csTokM[1] || csTokM[2] || csTokM[3])),\n"
        f"                    authorized: /--authorized\\b/i.test(prompt),\n"
        f"                    enableLeanGate: !/--no-leangate-path-accuracy\\b/i.test(prompt),\n"
        f"                    dryRun: /--dry-run\\b/i.test(prompt),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"cyberstrike\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (participantRole === \"code\" || cmd === \"code\" || cmd === \"coding\" || cmd === \"openfrognano\" || cmd === \"evolve\" || /^\\/?(?:code|coding|openfrognano|evolve)\\b/i.test(prompt)) {{\n"
        f"                  const _wsFoldersCode = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const _wsRootCode = (_wsFoldersCode[0] && _wsFoldersCode[0].uri && _wsFoldersCode[0].uri.fsPath) || process.cwd();\n"
        f"                  const _activeEdCode = _vsWs && _vsWs.window ? _vsWs.window.activeTextEditor : null;\n"
        f"                  const _activeDocCode = _activeEdCode && _activeEdCode.document ? _activeEdCode.document : null;\n"
        f"                  const _activeFileCode = _activeDocCode && _activeDocCode.uri ? (_activeDocCode.uri.fsPath || _activeDocCode.fileName || \"\") : \"\";\n"
        f"                  const _activeFileContentCode = _activeDocCode && typeof _activeDocCode.getText === \"function\" ? String(_activeDocCode.getText()).slice(0, 12000) : \"\";\n"
        f"                  const _selectionTextCode = (_activeEdCode && _activeEdCode.selection && !_activeEdCode.selection.isEmpty && _activeDocCode && typeof _activeDocCode.getText === \"function\") ? String(_activeDocCode.getText(_activeEdCode.selection)).slice(0, 4000) : \"\";\n"
        f"                  const _liveDiagsCode = (_activeDocCode && _vsWs && _vsWs.languages && typeof _vsWs.languages.getDiagnostics === \"function\") ? (_vsWs.languages.getDiagnostics(_activeDocCode.uri) || []).slice(0, 25).map((d) => ({{ line: d && d.range && d.range.start ? d.range.start.line + 1 : 0, severity: d && d.severity, message: String((d && d.message) || \"\") }})) : [];\n"
        f"                  const _dryRunCode = (participantRole === \"code\" && cmd === \"review\") || /--(?:dry-run|preview|no-save)\\b/i.test(prompt);\n"
        f"                  const _writeFilesCode = !_dryRunCode;\n"
        f"                  const _useFusionCode = !/--(?:no-fusion|single)\\b/i.test(prompt);\n"
        f"                  const _evolveModeCode = (participantRole === \"code\" && cmd === \"evolve\") || /^\\/?evolve\\b/i.test(prompt);\n"
        f"                  const _codeMode = _evolveModeCode ? \"evolve\" : ((participantRole === \"code\" && cmd) ? cmd : \"fusion\");\n"
        f"                  const _cleanedCodePrompt = prompt.replace(/^\\/?(?:code|coding|openfrognano|evolve)\\b\\s*/i, \"\").replace(/--(?:dry-run|preview|no-save|no-fusion|single)\\b/gi, \"\").trim();\n"
        f"                  const _modeTagCode = (participantRole === \"code\" && cmd && ![\"code\", \"coding\", \"openfrognano\"].includes(cmd)) ? `[/${{cmd}}] ` : (_evolveModeCode ? \"[/evolve] \" : \"\");\n"
        f"                  const _codeGoal = (_modeTagCode + (_cleanedCodePrompt || prompt || (cmd ? `Run /${{cmd}} on active file` : \"Inspect and assist with workspace code\"))).trim();\n"
        f"                  stream.progress(_evolveModeCode ? \"Running OpenEvolve + Coding Fusion + Workspace Save + LeanGate...\" : (_useFusionCode ? \"Running Coding Fusion (OpenFrogNano-4B + local Ollama coders) + Loop-RL + LeanGate...\" : \"Running OpenFrogNano-4B Multi-Turn Loop-RL coding loop + LeanGate verification...\"));\n"
        f"                  const _loopFn = typeof _bridge.runMultiTurnCodingLoop === \"function\"\n"
        f"                    ? _bridge.runMultiTurnCodingLoop\n"
        f"                    : require(_pathRf.join(__dirname, \"openfrognano_coding_loop.js\")).runMultiTurnCodingLoop;\n"
        f"                  const _codeRes = await _loopFn({{\n"
        f"                    prompt: _codeGoal,\n"
        f"                    workspaceRoot: _wsRootCode,\n"
        f"                    activeFile: _activeFileCode || null,\n"
        f"                    activeFileContent: _activeFileContentCode,\n"
        f"                    selectionText: _selectionTextCode,\n"
        f"                    diagnostics: _liveDiagsCode,\n"
        f"                    conversationHistory: _context,\n"
        f"                    mode: _codeMode,\n"
        f"                    writeFiles: _writeFilesCode,\n"
        f"                    dryRun: _dryRunCode,\n"
        f"                    vscodeApi: _vsWs,\n"
        f"                    useFusion: _useFusionCode,\n"
        f"                    useCliFusionBridge: true,\n"
        f"                    onTurnProgress: (ev) => {{\n"
        f"                      try {{\n"
        f"                        if (ev && ev.phase === \"model_pull\") {{\n"
        f"                          stream.progress(`Pulling OpenFrogNano-4B (${{ev.status || \"downloading\"}}${{ev.percent !== undefined ? ` ${{ev.percent}}%` : \"\"}})...`);\n"
        f"                        }} else if (ev && ev.phase === \"coding_fusion\") {{\n"
        f"                          const _mList = Array.isArray(ev.models) ? ev.models.join(\", \") : \"\";\n"
        f"                          stream.progress(`Running Multi-Model Coding Fusion [${{_mList}}] (Turn ${{ev.turn}}/${{ev.maxTurns}})...`);\n"
        f"                        }} else if (ev && ev.phase === \"turn_start\") {{\n"
        f"                          stream.progress(`OpenFrogNano-4B Loop-RL Turn ${{ev.turn}}/${{ev.maxTurns}}...`);\n"
        f"                        }} else if (ev && ev.phase === \"verify_command\") {{\n"
        f"                          stream.progress(`Verifying Turn ${{ev.turn}}/${{ev.maxTurns}}...`);\n"
        f"                        }} else if (ev && ev.phase === \"leangate_verify\") {{\n"
        f"                          stream.progress(\"Running mandatory LeanGate verification...\");\n"
        f"                        }}\n"
        f"                      }} catch (_) {{}}\n"
        f"                    }},\n"
        f"                  }});\n"
        f"                  stream.markdown(_codeRes.markdown || \"Completed OpenFrogNano-4B coding loop.\");\n"
        f"                  return {{ metadata: {{ command: cmd || \"code\", status: _codeRes.ok ? \"ok\" : \"error\", needsClarification: Boolean(_codeRes.needsClarification), model: _codeRes.model, turns: _codeRes.totalTurns, savedFiles: (_codeRes.savedFiles || []).length, fusionUsed: Boolean(_codeRes.fusion && _codeRes.fusion.used) }} }};\n"
        f"                }}\n"
        f"                if (cmd === \"leangate\" || (participantRole === \"rfchunt\" && /^\\/?leangate\\b/i.test(prompt))) {{\n"
        f"                  if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
        f"                  const stepsM = prompt.match(/--steps(?:=|\\s+)([^\\s]+)/i) || prompt.match(/\\bpath\\s+([^\\s]+)/i);\n"
        f"                  const leangateEvalM = prompt.match(/(?:--eval(?:=|\\s+)|\\b(?:eval|evaluate)\\s+)(\\{{[\\s\\S]*\\}})\\s*$/i);\n"
        f"                  const lgAction = leangateEvalM ? \"evaluate\" : (stepsM ? \"path\" : \"verify\");\n"
        f"                  const lgInput = leangateEvalM ? JSON.parse(leangateEvalM[1]) : undefined;\n"
        f"                  stream.progress(lgAction === \"evaluate\" ? \"Evaluating LeanGate gate verdict via compiled Lean 4 oracle...\" : (lgAction === \"path\" ? \"Checking LeanGate path explorability via compiled Lean 4 oracle...\" : \"Running LeanGate differential parity verification...\"));\n"
        f"                  const res = await _bridge.runLeanGateVerifyAsync({{\n"
        f"                    action: lgAction,\n"
        f"                    steps: stepsM ? stepsM[1] : undefined,\n"
        f"                    input: lgInput,\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: \"leangate\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  cmd === \"rfchunt-all\" ||\n"
        f"                  cmd === \"rfchunt-ensemble\" ||\n"
        f"                  cmd === \"ensemble-audit\" ||\n"
        f"                  /(?:--all\\b|--ensemble\\b|--proxy\\b)/i.test(prompt)\n"
        f"                ) {{\n"
        f"                  if (_logRouter) _logRouter.showChannel(\"rfchunt\", true);\n"
        f"                  const wsFolders = (_vsWs && _vsWs.workspace && _vsWs.workspace.workspaceFolders) || [];\n"
        f"                  const defaultTarget = (wsFolders[0] && wsFolders[0].uri && wsFolders[0].uri.fsPath) || process.cwd();\n"
        f"                  const proxyM = prompt.match(/--proxy(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const progM = prompt.match(/--program(?:=|\\s+)([A-Za-z0-9_-]{{1,64}})/i);\n"
        f"                  const outM = prompt.match(/--output-dir(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const csModeM = prompt.match(/--cyberstrike-mode(?:=|\\s+)([a-zA-Z]+)/i);\n"
        f"                  const csUrlM = prompt.match(/--cyberstrike-url(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const csTokM = prompt.match(/--cyberstrike-token(?:=|\\s+)([^\\s]+)/i);\n"
        f"                  const cleanedTokens = prompt\n"
        f"                    .replace(/--proxy(?:=|\\s+)[^\\s]+/gi, \"\")\n"
        f"                    .replace(/--program(?:=|\\s+)[A-Za-z0-9_-]+/gi, \"\")\n"
        f"                    .replace(/--output-dir(?:=|\\s+)[^\\s]+/gi, \"\")\n"
        f"                    .replace(/--cyberstrike-(?:mode|url|token)(?:=|\\s+)[^\\s]+/gi, \"\")\n"
        f"                    .replace(/--(?:all|ensemble|dry-run|embedded|no-llm|stride|authorized|cyberstrike-ai|enable-cyberstrike-ai|no-cyberstrike-ai|leangate-path-accuracy|no-leangate-path-accuracy)\\b/gi, \"\")\n"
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
        f"                    authorized: /--authorized\\b/i.test(prompt),\n"
        f"                    enableCyberStrikeAi: !/--no-cyberstrike-ai\\b/i.test(prompt),\n"
        f"                    cyberStrikeMode: csModeM ? csModeM[1] : undefined,\n"
        f"                    cyberStrikeUrl: csUrlM ? csUrlM[1] : undefined,\n"
        f"                    cyberStrikeToken: csTokM ? csTokM[1] : undefined,\n"
        f"                    enableLeanGatePathAccuracy: !/--no-leangate-path-accuracy\\b/i.test(prompt),\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: cmd || \"rfchunt-ensemble\", status: res.status }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  cmd === \"inspect-scope\" ||\n"
        f"                  cmd === \"scope-schema\" ||\n"
        f"                  (participantRole === \"hackerone\" && /^\\/?(?:inspect-scope|scope-schema)\\b/i.test(prompt)) ||\n"
        f"                  (participantRole === \"rfchunt\" && /^\\/?(?:inspect-scope|scope-schema)\\b/i.test(prompt))\n"
        f"                ) {{\n"
        f"                  stream.progress(\"Parsing & inspecting ProgramScopeSchema (policy_scopes, conditional chains, deprecated assets, freeze status)...\");\n"
        f"                  const res = await _bridge.runInspectScopeSchemaCommandAsync({{\n"
        f"                    command: cmd,\n"
        f"                    prompt,\n"
        f"                    goal: prompt,\n"
        f"                  }});\n"
        f"                  stream.markdown(res.markdown);\n"
        f"                  return {{ metadata: {{ command: cmd || \"inspect-scope\", status: res.status, schema_sha256: res.schema_sha256 || \"\" }} }};\n"
        f"                }}\n"
        f"                if (\n"
        f"                  participantRole === \"hackerone\" ||\n"
        f"                  [\"inspect_scope\", \"check_inbox\", \"stage_draft\", \"computer-use\", \"hackerone\", \"hackerone-interactive\"].includes(cmd) ||\n"
        f"                  /\\b(?:hackerone|inspect_scope|check_inbox|stage_draft)\\b/i.test(prompt)\n"
        f"                ) {{\n"
        f"                  const action = [\"inspect_scope\", \"check_inbox\", \"stage_draft\"].includes(cmd) ? cmd : undefined;\n"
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
        f"                  \"- \\`@hackerone /inspect-scope\\` · \\`@hackerone /scope-schema\\` — Parse & inspect ProgramScopeSchema rules, freezes, and SHA-256\",\n"
        f"                  \"- \\`@hackerone /save-portal-drafts\\` · \\`@director /sync-drafts\\` — Save verified drafts to HackerOne More -> Draft (Draft-Only HITL)\",\n"
        f"                ].join(\"\\n\"));\n"
        f"                return {{ metadata: {{ command: cmd || \"status\", status: \"ok\" }} }};\n"
        f"              }} catch (runErr) {{\n"
        f"                stream.markdown(`❌ RFCHunt handler error: ${{runErr.message}}`);\n"
        f"                return {{ metadata: {{ command: cmd, status: \"error\" }} }};\n"
        f"              }}\n"
        f"            }};\n"
        f"            {vs}.chat.createChatParticipant(\"hugos.director\", _makeRfHandler(\"director\"));\n"
        f"            {vs}.chat.createChatParticipant(\"hugos.help\", _makeRfHandler(\"help\"));\n"
        f"            const _codeParticipant = {vs}.chat.createChatParticipant(\"hugos.code\", _makeRfHandler(\"code\"));\n"
        f"            if (_codeParticipant) {{\n"
        f"              _codeParticipant.followupProvider = {{\n"
        f"                provideFollowups(result) {{\n"
        f"                  if (result && result.metadata && result.metadata.needsClarification) {{ return []; }}\n"
        f"                  return [\n"
        f"                    {{ command: \"test\", prompt: \"Run and verify tests for the changes\", label: \"Run Tests\" }},\n"
        f"                    {{ command: \"evolve\", prompt: \"Optimize and evolve the implementation\", label: \"OpenEvolve\" }},\n"
        f"                    {{ command: \"review\", prompt: \"Review changes (--dry-run)\", label: \"Review Changes\" }},\n"
        f"                  ];\n"
        f"                }},\n"
        f"              }};\n"
        f"            }}\n"
        f"            try {{ {vs}.chat.createChatParticipant(\"hugos.rfchunt\", _makeRfHandler(\"rfchunt\")); }} catch (_) {{}}\n"
        f"            try {{ {vs}.chat.createChatParticipant(\"hugos.hackerone\", _makeRfHandler(\"hackerone\")); }} catch (_) {{}}\n"
        f"            try {{ {vs}.chat.createChatParticipant(\"hugos.hunt247\", _makeRfHandler(\"hunt247\")); }} catch (_) {{}}\n"
        f"            try {{ {vs}.chat.createChatParticipant(\"hugos.raptor\", _makeRfHandler(\"raptor\")); }} catch (_) {{}}\n"
        f"            try {{ {vs}.chat.createChatParticipant(\"hugos.formal\", _makeRfHandler(\"formal\")); }} catch (_) {{}}\n"
        f"          }}\n"
        f"        }} catch (_rfPartErr) {{}}"
    )
    new_content = content[: m.start()] + participant_block + content[m.end() :]
    return new_content, True


def _build_autoprovision_block_js() -> str:
    return (
        '            const _apScript = _pathRfMod.join(_rfRoot, "autoprovision.py");\n'
        '            const _apReport = _pathRfMod.join(_rfRoot, "tools", "provision_report.json");\n'
        '            const _apLockPath = _pathRfMod.join(_rfRoot, "tools", ".autoprovision.lock");\n'
        '            if (!globalThis.__hugosRfcHuntAutoProvisionStarted && _fsRf.existsSync(_apScript) && (!_fsRf.existsSync(_apReport) || process.env.RFCHUNT_AUTOPROVISION_ON_START === "1")) {\n'
        '              globalThis.__hugosRfcHuntAutoProvisionStarted = true;\n'
        '              try {\n'
        '                const _pathAp = require("path");\n'
        '                let _apLock = null;\n'
        '                let _apRouter = globalThis.__hugosDirectorLogRouter || null;\n'
        '                try {\n'
        '                  if (!_apRouter) {\n'
        '                    const _lrMod = require(_pathAp.join(__dirname, "director_log_router.js"));\n'
        '                    const _vsAp = typeof vscode90 !== "undefined" ? vscode90 : (typeof vscode !== "undefined" ? vscode : null);\n'
        '                    _apRouter = _lrMod.createDirectorLogRouter(_vsAp);\n'
        '                    globalThis.__hugosDirectorLogRouter = _apRouter;\n'
        '                  }\n'
        '                } catch (_) {}\n'
        '                try {\n'
        '                  const _brMod = require(_pathAp.join(__dirname, "rfchunt_ide_bridge.js"));\n'
        '                  if (_apRouter && typeof _brMod.setBridgeLogRouter === "function") _brMod.setBridgeLogRouter(_apRouter);\n'
        '                  _apLock = _brMod.acquireAutoProvisionLock(_rfRoot, "ide_startup");\n'
        '                } catch (_) {\n'
        '                  try {\n'
        '                    _fsRf.mkdirSync(_pathAp.join(_rfRoot, "tools"), { recursive: true });\n'
        '                    const _fdAp = _fsRf.openSync(_apLockPath, "wx");\n'
        '                    _fsRf.writeSync(_fdAp, JSON.stringify({ pid: process.pid, owner: "ide_startup", started_at: new Date().toISOString(), heartbeat_at: new Date().toISOString() }) + "\\n");\n'
        '                    _fsRf.closeSync(_fdAp);\n'
        '                    _apLock = { acquired: true, lockPath: _apLockPath, pid: process.pid };\n'
        '                  } catch (_lkErr) { _apLock = { acquired: false }; }\n'
        '                }\n'
        '                if (_apLock && _apLock.acquired) {\n'
        '                  // Release parent pre-check lock BEFORE spawning autoprovision.py so the child\n'
        '                  // owns tools/.autoprovision.lock with its own PID instead of self-deadlocking.\n'
        '                  try {\n'
        '                    const _brMod = require(_pathAp.join(__dirname, "rfchunt_ide_bridge.js"));\n'
        '                    _brMod.releaseAutoProvisionLock(_apLock);\n'
        '                  } catch (_) {\n'
        '                    try { if (_fsRf.existsSync(_apLockPath)) _fsRf.unlinkSync(_apLockPath); } catch (_) {}\n'
        '                  }\n'
        '                  const _apChild = _cpRf.spawn(_rfPy, [_apScript, "--no-models", "--json-stream", "--parent-pid", String(process.pid)], {\n'
        '                    cwd: _rfRoot,\n'
        '                    env: Object.assign({}, process.env, _rfEnv),\n'
        '                    detached: false,\n'
        '                    shell: false,\n'
        '                    stdio: ["ignore", "pipe", "pipe"],\n'
        '                    windowsHide: true,\n'
        '                  });\n'
        '                  if (_apRouter && typeof _apRouter.attachChildProcess === "function") {\n'
        '                    _apRouter.attachChildProcess("provision", _apChild, "autoprovision");\n'
        '                  }\n'
        '                  if (_apChild && typeof _apChild.unref === "function") _apChild.unref();\n'
        '                  if (this.logService) this.logService.info("ModelFusionMcpDefinitionProvider: Started background RFCHunt autoprovision.py (provision OutputChannel) from " + _rfRoot);\n'
        '                } else if (this.logService) {\n'
        '                  this.logService.info("ModelFusionMcpDefinitionProvider: Skipped duplicate autoprovision.py (tools/.autoprovision.lock active)");\n'
        '                }\n'
        '              } catch (_apErr) {}\n'
        '            }'
    )


def patch_extension_mcp_provider_content(content: str, rfchunt_root: Path | None = None) -> Tuple[str, bool]:
    """
    Patches HugOS IDE's compiled copilot/modelfusion extension bundle (`extension.js`) so its
    `ModelFusionMcpDefinitionProvider` natively registers `rfchunt` and `rfchunt-bugbounty`
    stdio MCP servers alongside `ModelFusion`, launches deduplicated background `autoprovision.py`
    using atomic `tools/.autoprovision.lock` piped to `rfchunt Provisioning` OutputChannel,
    and activates `DirectorLogRouter` + `@director`/`@rfchunt`/`@hackerone`/`@hunt247`.
    """
    any_changed = False
    ap_block = _build_autoprovision_block_js()

    if not ("rfchunt-bugbounty" in content and "bugbounty_mcp_server.py" in content and "autoprovision.py" in content):
        root = rfchunt_root or resolve_rfchunt_root()
        py_json = json.dumps(resolve_python_exe(root))
        mcp_py_json = json.dumps(str(root / "mcp_server.py"))
        db_json = json.dumps(str(root / "terminator.db"))
        bb_py_json = json.dumps(str(root / "bugbounty_mcp_server.py"))
        raptor_py_json = json.dumps(str(root / "raptor_mcp_server.py"))
        root_json = json.dumps(str(root))

        # Pattern 1: Real HugOS IDE extension.js bundle:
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
                f'            const _pathRfMod = require("path");\n'
                f'            const _osRf = require("os");\n'
                f'            const _rfCands = [\n'
                f'              process.env.RFCHUNT_ROOT && process.env.RFCHUNT_ROOT.trim(),\n'
                f'              _pathRfMod.resolve(__dirname, "..", "..", "..", "mcp", "rfchunt"),\n'
                f'              _pathRfMod.resolve(__dirname, "..", "..", "..", "..", "..", "mcp", "rfchunt"),\n'
                f'              process.execPath ? _pathRfMod.join(_pathRfMod.dirname(process.execPath), "resources", "app", "mcp", "rfchunt") : "",\n'
                f'              process.execPath ? _pathRfMod.join(_pathRfMod.dirname(process.execPath), "mcp", "rfchunt") : "",\n'
                f'              "d:\\\\harfile\\\\rfchunt",\n'
                f'              "c:\\\\harfile\\\\rfchunt",\n'
                f'              {root_json},\n'
                f'            ].filter(Boolean);\n'
                f'            const _rfRoot = _rfCands.find((c) => _fsRf.existsSync(_pathRfMod.join(c, "mcp_server.py")) || _fsRf.existsSync(_pathRfMod.join(c, "rfc_hunt_swarm.py"))) || {root_json};\n'
                f'            const _rfPy = (process.env.RFCHUNT_PYTHON && process.env.RFCHUNT_PYTHON.trim()) || (_fsRf.existsSync("C:\\\\Python314\\\\python.exe") ? "C:\\\\Python314\\\\python.exe" : {py_json});\n'
                f'            let _rfDb = (process.env.RFCHUNT_DB_PATH && process.env.RFCHUNT_DB_PATH.trim()) || "";\n'
                f'            if (!_rfDb) {{\n'
                f'              const _isProgFiles = /(?:^|[\\\\/])program files(?:\\s*\\(x86\\))?(?:[\\\\/]|$)/i.test(_rfRoot);\n'
                f'              let _rfWritable = false;\n'
                f'              if (!_isProgFiles) {{\n'
                f'                try {{ _fsRf.accessSync(_rfRoot, _fsRf.constants.W_OK); _rfWritable = true; }} catch (_) {{}}\n'
                f'              }}\n'
                f'              if (_rfWritable) {{\n'
                f'                _rfDb = _pathRfMod.join(_rfRoot, "terminator.db");\n'
                f'              }} else {{\n'
                f'                const _localAppRf = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || _pathRfMod.join(_osRf.homedir(), "AppData", "Local");\n'
                f'                const _rfDataDir = _pathRfMod.join(_localAppRf, "HugOS IDE", "rfchunt");\n'
                f'                try {{ _fsRf.mkdirSync(_rfDataDir, {{ recursive: true }}); }} catch (_) {{}}\n'
                f'                _rfDb = _pathRfMod.join(_rfDataDir, "terminator.db");\n'
                f'              }}\n'
                f'            }}\n'
                f'            const _rfEnv = {{ PYTHONPATH: _rfRoot, PYTHONIOENCODING: "utf-8", PYTHONUNBUFFERED: "1", RFCHUNT_DB_PATH: _rfDb }};\n'
                f'            if (_fsRf.existsSync(_pathRfMod.join(_rfRoot, "mcp_server.py"))) {{\n'
                f'              _hugosMcpDefs.push(new {ctor}("rfchunt", _rfPy, [_pathRfMod.join(_rfRoot, "mcp_server.py"), "--db", _rfDb], _rfEnv, "1.0.0"));\n'
                f"            }}\n"
                f'            if (_fsRf.existsSync(_pathRfMod.join(_rfRoot, "bugbounty_mcp_server.py"))) {{\n'
                f'              _hugosMcpDefs.push(new {ctor}("rfchunt-bugbounty", _rfPy, [_pathRfMod.join(_rfRoot, "bugbounty_mcp_server.py")], _rfEnv, "1.0.0"));\n'
                f"            }}\n"
                f'            if (_fsRf.existsSync(_pathRfMod.join(_rfRoot, "raptor_mcp_server.py"))) {{\n'
                f'              _hugosMcpDefs.push(new {ctor}("raptor", _rfPy, [_pathRfMod.join(_rfRoot, "raptor_mcp_server.py"), "--db", _rfDb], _rfEnv, "1.0.0"));\n'
                f"            }}\n"
                f"{ap_block}\n"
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
                extra_raptor = (
                    f'new {ctor}("raptor",{py_json},[{raptor_py_json},"--db",{db_json}],'
                    f'{{PYTHONPATH:{root_json},PYTHONIOENCODING:"utf-8",PYTHONUNBUFFERED:"1"}},"1.0.0")'
                )
                return f"return[new {ctor}({args}),{extra_rfchunt},{extra_bb},{extra_raptor}]"

            content, count = pattern.subn(_repl, content, count=1)
            if count > 0:
                any_changed = True
    elif (
        ".autoprovision.lock" not in content
        or "--json-stream" not in content
        or "Release parent pre-check lock BEFORE spawning autoprovision.py" not in content
    ):
        old_ap_pat = re.compile(
            r'            const _apScript = (?:_rfRoot \+ "\\\\autoprovision\.py"|_pathRfMod\.join\(_rfRoot, "autoprovision\.py"\));[\s\S]*?catch \(_apErr\) \{\}\n            \}',
            re.MULTILINE,
        )
        if old_ap_pat.search(content):
            content = old_ap_pat.sub(lambda _m: ap_block, content, count=1)
            any_changed = True

    if "rfchunt-bugbounty" in content and "raptor_mcp_server.py" not in content:
        up_raptor_pat = re.compile(
            r'(if\s*\(\s*_fsRf\.existsSync\(\s*_rfRoot\s*\+\s*["\']\\\\bugbounty_mcp_server\.py["\']\s*\)\s*\)\s*\{\s*'
            r'_hugosMcpDefs\.push\(\s*new\s+(?P<ctor>(?:[A-Za-z_$][\w$]*\.)?McpStdioServerDefinition)\(\s*["\']rfchunt-bugbounty["\'][^;]*;\s*\})'
        )
        m_up = up_raptor_pat.search(content)
        if m_up:
            ctor = m_up.group("ctor")
            raptor_push = (
                f'{m_up.group(1)}\n'
                f'            if (_fsRf.existsSync(_rfRoot + "\\\\raptor_mcp_server.py")) {{\n'
                f'              _hugosMcpDefs.push(new {ctor}("raptor", _rfPy, [_rfRoot + "\\\\raptor_mcp_server.py", "--db", _rfRoot + "\\\\terminator.db"], _rfEnv, "1.0.0"));\n'
                f'            }}'
            )
            content = content[: m_up.start()] + raptor_push + content[m_up.end() :]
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

    director_commands = [
        {"name": "start", "description": "Start the continuous 24/7 Threat Hunt Director daemon inside HugOS IDE"},
        {"name": "run", "description": "Run one 7-stage Threat Hunt Director cycle (streams to ModelFusion Director OutputChannel)"},
        {"name": "pause", "description": "Cooperatively pause the 24/7 Threat Hunt Director loop (persists checkpoint)"},
        {"name": "resume", "description": "Resume the Threat Hunt Director loop from the saved checkpoint or HITL pause"},
        {"name": "stop", "description": "Stop the 24/7 Threat Hunt Director daemon and clean up child processes"},
        {"name": "status", "description": "Show live 24/7 Director state, cycle count, queued targets, and stage summary"},
        {"name": "plan", "description": "Preview and validate all 7 Threat Hunt Director stages in dry-run mode (--dry-run)"},
        {"name": "sync-drafts", "description": "Sync verified staged drafts & API intents into HackerOne More -> Draft (Draft-Only HITL)"},
        {"name": "scope", "description": "Parse & inspect ProgramScopeSchema (policy_scopes, conditional chains, deprecated assets, freezes, SHA-256)"},
        {"name": "raptor", "description": "Run RAPTOR SAST, CodeQL, SCA, crypto, OpenAnt, SARIF, binary, or authorized URL/host audits"},
        {"name": "formal", "description": "Run multi-prover formal verification, spec differential fuzzer (Python/JS/TS/HTTP + PatchDelta) & Formal Signal Shield"},
    ]

    code_commands = [
        {"name": "fusion", "description": "Multi-model Coding Fusion (OpenFrogNano-4B + local Ollama coders), clarifying questions, auto-save & LeanGate"},
        {"name": "evolve", "description": "Evolutionary coding via OpenEvolve + workspace file save + LeanGate"},
        {"name": "fix", "description": "Fix live diagnostics/errors in active file + save + verify"},
        {"name": "test", "description": "Generate and run tests + auto-fix failures"},
        {"name": "review", "description": "Read-only code review (--dry-run, zero file writes)"},
    ]

    help_commands = [
        {"name": "all", "description": "Overview of HugOS IDE chat participants (@code, @director, @agent, @help)"},
        {"name": "code", "description": "Show @code Coding Fusion, clarifying questions, OpenEvolve, auto-save & LeanGate guide"},
        {"name": "director", "description": "Show @director 7-stage Threat Hunt, scope, draft-sync, RAPTOR, and formal commands"},
        {"name": "agent", "description": "Show @agent Computer Use, UI-TARS, Exam Solver, Decision Engine, and update slash commands"},
        {"name": "cli", "description": "Show Master CLI binaries (cli.exe/cliide.exe/clibrowser.exe/climcp.exe), flags, and WDSI commands"},
        {"name": "shortcuts", "description": "Cheat sheet of common HugOS IDE & bug bounty workflows"},
    ]

    legacy_pruned_ids = {
        "hugos.rfchunt",
        "hugos.hackerone",
        "hugos.hunt247",
        "hugos.raptor",
        "hugos.formal",
    }
    filtered_participants = [
        p for p in participants
        if not (isinstance(p, dict) and p.get("id") in legacy_pruned_ids)
    ]
    if len(filtered_participants) != len(participants):
        participants[:] = filtered_participants
        modified = True

    existing_names = {p.get("name") for p in participants if isinstance(p, dict)}
    existing_ids = {p.get("id") for p in participants if isinstance(p, dict)}

    for np in [
        {
            "id": "hugos.code",
            "name": "code",
            "fullName": "HugOS Code Fusion Agent",
            "description": "Natural-language Antigravity-style coding with Coding Fusion, interactive multi-turn questions, workspace auto-save, OpenEvolve, and LeanGate",
            "locations": ["panel"],
            "commands": code_commands,
        },
        {
            "id": "hugos.director",
            "name": "director",
            "fullName": "HugOS Threat Hunt Director",
            "description": "Unified autonomous 24/7 bug bounty, scope, draft-sync, RAPTOR, and formal verification hub",
            "locations": ["panel"],
            "commands": director_commands,
        },
        {
            "id": "hugos.help",
            "name": "help",
            "fullName": "HugOS Help",
            "description": "Quick reference for @code, @director, @agent, @help, and CLI commands",
            "locations": ["panel"],
            "commands": help_commands,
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
                    for field in ("name", "fullName", "description", "locations"):
                        if existing_p.get(field) != np[field]:
                            existing_p[field] = np[field]
                            modified = True
                    cmds = existing_p.setdefault("commands", [])
                    if cmds != np["commands"]:
                        cmds[:] = [dict(c) for c in np["commands"]]
                        modified = True

    legacy_agent_slash_names = {
        "hackerone-interactive",
        "hackerone",
        "h1-interactive",
        "rfchunt",
        "autoprovision",
        "rfchunt-autoprovision",
        "rfchunt-all",
        "rfchunt-ensemble",
        "ensemble-audit",
        "247",
        "package-poc",
        "save-portal-drafts",
        "sync-drafts",
        "cyberstrike",
        "leangate",
        "code",
        "inspect-scope",
        "scope-schema",
        "direct",
    }
    for p in participants:
        if isinstance(p, dict) and p.get("name") in ("agent", "copilot", "workspace", "hugos", "modelfusion"):
            cmds = p.get("commands")
            if isinstance(cmds, list):
                cleaned_cmds = [c for c in cmds if not (isinstance(c, dict) and c.get("name") in legacy_agent_slash_names)]
                if len(cleaned_cmds) != len(cmds):
                    cmds[:] = cleaned_cmds
                    modified = True

    # Ensure OpenFrogNano-4B is configured as default coding model in copilot package.json
    cfg_list = contributes.get("configuration")
    if isinstance(cfg_list, list):
        for cfg_block in cfg_list:
            if isinstance(cfg_block, dict) and isinstance(cfg_block.get("properties"), dict):
                props = cfg_block["properties"]
                ofn_tag = "hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M"
                ofn_entry = {
                    "name": "OpenFrogNano-4B (Default Coding Agent)",
                    "tag": ofn_tag,
                    "modelId": ofn_tag,
                }
                if "hugos.modelfusion.defaultCodingModel" not in props:
                    props["hugos.modelfusion.defaultCodingModel"] = {
                        "type": "string",
                        "default": ofn_tag,
                        "description": "Default local coding model used across HugOS IDE, Coding Fusion, and OpenFrogNano multi-turn Loop-RL.",
                    }
                    modified = True
                if "hugos.modelfusion.ollamaModels" in props and isinstance(props["hugos.modelfusion.ollamaModels"], dict):
                    om = props["hugos.modelfusion.ollamaModels"]
                    cur_def = om.get("default")
                    if not isinstance(cur_def, list) or not any(isinstance(x, dict) and (x.get("tag") == ofn_tag or x.get("modelId") == ofn_tag) for x in cur_def):
                        om["default"] = [ofn_entry] + (cur_def if isinstance(cur_def, list) else [])
                        modified = True

    if modified:
        pkg_path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    return modified


def ensure_ide_user_mcp_json(
    config_path: Path,
    rfchunt_root: Path | None = None,
    *,
    use_workspace_vars: bool = False,
) -> bool:
    """
    Merges `rfchunt`, `rfchunt-bugbounty`, and `raptor` stdio MCP definitions into a HugOS IDE `mcp.json`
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

    desired = build_rfchunt_mcp_servers_dict(rfchunt_root, use_workspace_vars=use_workspace_vars)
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
    creationflags = 0x08000000 if os.name == "nt" else 0
    res = subprocess.run(
        [node, "--check", str(js_path)],
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        creationflags=creationflags,
    )
    if res.returncode != 0:
        print(f"  [ERROR] node --check failed for {js_path}: {res.stderr[:400]}")
        return False
    return True


def _copy_bridge_modules(dist_dir: Path) -> int:
    copied = 0
    dist_dir.mkdir(parents=True, exist_ok=True)
    for mod_name in ("rfchunt_ide_bridge.js", "director_orchestrator.js", "director_log_router.js", "openfrognano_coding_loop.js"):
        src = SCRIPT_DIR / mod_name
        if src.is_file():
            shutil.copy2(src, dist_dir / mod_name)
            copied += 1
    return copied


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
        + glob.glob(str(base_dir / "extensions" / "copilot"))
    )

    for ed_str in sorted(ext_dirs):
        ed = Path(ed_str)
        pkg = ed / "package.json"
        if patch_copilot_package_json(pkg):
            stats["package_json_patched"] += 1
            print(f"  [OK] Registered @rfchunt/@hackerone/@director & slash commands in {pkg}")

        if _copy_bridge_modules(ed / "dist") > 0:
            stats["bridge_copied"] += 1

        ext_js = ed / "dist" / "extension.js"
        if ext_js.is_file():
            raw = ext_js.read_text(encoding="utf-8")
            patched, changed = patch_extension_mcp_provider_content(raw, rfchunt_root)
            if changed:
                ext_js.write_text(patched, encoding="utf-8")
                if validate_js_syntax(ext_js):
                    stats["extension_patched"] += 1
                    print(f"  [OK] Injected Director + rfchunt + rfchunt-bugbounty providers in {ext_js}")
                else:
                    ext_js.write_text(raw, encoding="utf-8")
                    stats["errors"] += 1
            try:
                import patch_extension_hidden  # type: ignore
                if patch_extension_hidden.patch_file(str(ext_js)) and not validate_js_syntax(ext_js):
                    stats["errors"] += 1
            except Exception:
                pass

    return stats


def main(argv: List[str]) -> int:
    skip_installed = "--skip-installed" in argv
    positional = [a for a in argv[1:] if not a.startswith("--")]

    targets: List[Path] = []
    if positional:
        targets.extend(Path(p) for p in positional)
    else:
        targets.append(SCRIPT_DIR / "VSCode-win32-x64")

    # Ensure IDE/vscode/extensions/copilot/dist stays in sync alongside VSCode-win32-x64
    vscode_src_dir = SCRIPT_DIR / "vscode"
    if vscode_src_dir.is_dir() and (
        not positional
        or any(Path(p).resolve() == (SCRIPT_DIR / "VSCode-win32-x64").resolve() for p in positional)
    ):
        if vscode_src_dir not in targets:
            targets.append(vscode_src_dir)

    if not skip_installed:
        localapp = os.environ.get("LOCALAPPDATA", "")
        if localapp:
            inst = Path(localapp) / "HugOS IDE"
            if inst.is_dir() and inst not in targets:
                targets.append(inst)

    rfchunt_root = resolve_rfchunt_root()
    total_errors = 0
    print("============================================================")
    print("[RFCHUNT IDE MIGRATION] Patching HugOS IDE for RFCHunt MCP & Threat Hunt Director")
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
    workspace_mcp = REPO_ROOT / ".vscode" / "mcp.json"
    if ensure_ide_user_mcp_json(workspace_mcp, rfchunt_root, use_workspace_vars=True):
        print(f"  [OK] Synchronized workspace RFCHunt MCP config at {workspace_mcp}")

    user_configs: List[Path] = []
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
