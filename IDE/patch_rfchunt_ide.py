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


def patch_extension_mcp_provider_content(content: str, rfchunt_root: Path | None = None) -> Tuple[str, bool]:
    """
    Patches HugOS IDE's compiled copilot/modelfusion extension bundle (`extension.js`) so its
    `ModelFusionMcpDefinitionProvider` natively registers `rfchunt` and `rfchunt-bugbounty`
    stdio MCP servers alongside `ModelFusion` and launches background `autoprovision.py`
    on first IDE start when `tools/provision_report.json` is absent.
    """
    if "rfchunt-bugbounty" in content and "bugbounty_mcp_server.py" in content and "autoprovision.py" in content:
        return content, False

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
        new_content = content[: m_real.start()] + injected + content[m_real.end() :]
        return new_content, True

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

    new_content, count = pattern.subn(_repl, content, count=1)
    return new_content, count > 0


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
    ]:
        if np["name"] not in existing_names and np["id"] not in existing_ids:
            participants.append(np)
            existing_names.add(np["name"])
            existing_ids.add(np["id"])
            modified = True

    slash_additions = [
        {"name": "hackerone-interactive", "description": "Process HackerOne interactive Computer Use workflows with RFCHunt MCP & HITL safety gates"},
        {"name": "hackerone", "description": "Interactive HackerOne scope inspection, inbox triage, and RFCHunt draft staging"},
        {"name": "h1-interactive", "description": "Alias for /hackerone-interactive Computer Use HITL workflow"},
        {"name": "rfchunt", "description": "Invoke RFCHunt security & bug bounty MCP workflows inside HugOS IDE"},
        {"name": "autoprovision", "description": "Run RFCHunt autoprovision.py to auto-provision all security tools and isolated Cisco scanners"},
        {"name": "rfchunt-autoprovision", "description": "Alias for /autoprovision (runs C:\\harfile\\rfchunt\\autoprovision.py)"},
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
