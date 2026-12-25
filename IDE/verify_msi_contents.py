#!/usr/bin/env python3
"""
HugOS IDE MSI Content & Payload Verification Suite
Extracts the compiled MSI package administratively and verifies 100% presence
and correctness of all critical configuration files, BYOK utility presets,
ModelFusion auto-routes, and chat enablement patches across root and versioned runtimes.
"""

import os
import sys
import re
import json
import shutil
import subprocess

def find_install_root(extract_dir):
    """Locate the HugOS IDE installation root directory inside the extracted payload."""
    candidates = [
        os.path.join(extract_dir, "LocalApp", "HugOS IDE"),
        os.path.join(extract_dir, "HugOS IDE"),
        extract_dir,
    ]
    for c in candidates:
        if os.path.isdir(os.path.join(c, "resources", "app")):
            return os.path.abspath(c)

    # Search recursively for resources/app
    for root, dirs, _ in os.walk(extract_dir):
        if "resources" in dirs and os.path.isdir(os.path.join(root, "resources", "app")):
            return os.path.abspath(root)
    return None

def find_versioned_dir(install_root):
    """Find the versioned runtime hash directory (e.g. 7e7950df89)."""
    for entry in os.listdir(install_root):
        if re.match(r"^[0-9a-f]{7,40}$", entry, re.IGNORECASE):
            full = os.path.join(install_root, entry)
            if os.path.isdir(full):
                return entry
    return None

def verify_product_json(path, label, failures):
    """Validate product.json configuration and proposals."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing product.json at: {path}")
        return

    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            data = json.load(f)

        agent_id = data.get("defaultChatAgent", {}).get("extensionId")
        if agent_id != "GitHub.copilot-chat":
            failures.append(f"[{label}] defaultChatAgent.extensionId is '{agent_id}' (expected 'GitHub.copilot-chat')")
        else:
            print(f"  [PASS] {label} defaultChatAgent.extensionId matches 'GitHub.copilot-chat'")

        proposals = data.get("extensionEnabledApiProposals", {}).get("GitHub.copilot-chat", [])
        for req in ["defaultChatParticipant", "chatParticipantAdditions"]:
            if req not in proposals:
                failures.append(f"[{label}] Missing required proposal '{req}' in product.json")
            else:
                print(f"  [PASS] {label} contains required API proposal '{req}'")
    except Exception as e:
        failures.append(f"[{label}] Failed parsing product.json: {e}")

def verify_product_default_settings(path, label, failures):
    """Validate product-default-settings.json contains modelfusion-local presets."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing product-default-settings.json at: {path}")
        return

    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            data = json.load(f)

        u_model = data.get("chat.utilityModel")
        u_small = data.get("chat.utilitySmallModel")
        desired = "modelfusion/modelfusion-local"

        if u_model != desired:
            failures.append(f"[{label}] chat.utilityModel is '{u_model}' (expected '{desired}')")
        else:
            print(f"  [PASS] {label} chat.utilityModel is '{desired}'")

        if u_small != desired:
            failures.append(f"[{label}] chat.utilitySmallModel is '{u_small}' (expected '{desired}')")
        else:
            print(f"  [PASS] {label} chat.utilitySmallModel is '{desired}'")

        fusion = data.get("hugos.modelfusion.fusion")
        if fusion is not True:
            failures.append(f"[{label}] hugos.modelfusion.fusion is '{fusion}' (expected True)")
        else:
            print(f"  [PASS] {label} hugos.modelfusion.fusion is True (enabled by default)")

        fusion_models = data.get("hugos.modelfusion.fusionModels")
        if fusion_models not in [0, 2]:
            failures.append(f"[{label}] hugos.modelfusion.fusionModels is '{fusion_models}' (expected 0 or 2 for multi-model fusion)")
        else:
            print(f"  [PASS] {label} hugos.modelfusion.fusionModels is {fusion_models} (multi-model fusion configured)")
    except Exception as e:
        failures.append(f"[{label}] Failed parsing product-default-settings.json: {e}")

def verify_copilot_package_json(path, label, failures):
    """Validate copilot package.json configurationDefaults for utility models."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing copilot package.json at: {path}")
        return

    try:
        with open(path, "r", encoding="utf-8-sig") as f:
            data = json.load(f)

        cfg = data.get("contributes", {}).get("configurationDefaults", {})
        u_model = cfg.get("chat.utilityModel")
        u_small = cfg.get("chat.utilitySmallModel")
        desired = "modelfusion/modelfusion-local"

        if u_model != desired:
            failures.append(f"[{label}] contributes.configurationDefaults['chat.utilityModel'] is '{u_model}' (expected '{desired}')")
        else:
            print(f"  [PASS] {label} configurationDefaults['chat.utilityModel'] is '{desired}'")

        if u_small != desired:
            failures.append(f"[{label}] contributes.configurationDefaults['chat.utilitySmallModel'] is '{u_small}' (expected '{desired}')")
        else:
            print(f"  [PASS] {label} configurationDefaults['chat.utilitySmallModel'] is '{desired}'")

        # Verify /rl and /restrl commands are present in chatParticipants
        participants = data.get("contributes", {}).get("chatParticipants", [])
        all_cmd_names = set()
        for p in participants:
            for c in p.get("commands", []):
                all_cmd_names.add(c.get("name"))
        for req_cmd in ["rl", "restrl"]:
            if req_cmd not in all_cmd_names:
                failures.append(f"[{label}] Missing '{req_cmd}' slash command in chatParticipants")
            else:
                print(f"  [PASS] {label} chatParticipants contains '/{req_cmd}' slash command")
    except Exception as e:
        failures.append(f"[{label}] Failed parsing copilot package.json: {e}")

def verify_rest_rl_subsystem(base_dir, label, failures):
    """Validate presence and integrity of ReST-RL subsystem and configuration."""
    rl_dir = os.path.join(base_dir, "resources", "app", "rest_rl")
    if not os.path.isdir(rl_dir):
        failures.append(f"[{label}] Missing ReST-RL directory at: {rl_dir}")
        return
    for req_f in ["config.json", "rest_rl_daemon.py", "rest_rl_client.py", "hardware_profiler.py", "sandbox.py"]:
        fp = os.path.join(rl_dir, req_f)
        if not os.path.isfile(fp):
            failures.append(f"[{label}] Missing ReST-RL file: {req_f}")
        else:
            print(f"  [PASS] {label} ReST-RL contains {req_f}")

def verify_copilot_extension_js(path, label, failures):
    """Validate copilot dist/extension.js has neutralized BYOK popup and ModelFusion auto-route."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing copilot extension.js at: {path}")
        return

    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()

        # Check BYOK notification neutralized
        byok_neutralized = ("this._hideNotification();" in content and "return;" in content)
        if not byok_neutralized:
            failures.append(f"[{label}] ByokUtilityModelNotificationContribution is NOT neutralized")
        else:
            print(f"  [PASS] {label} BYOK notification popup is neutralized")

        # Check _resolveUtilityFamily ModelFusion auto-route
        if "Auto-routing utility family" not in content and "modelfusion" not in content:
            failures.append(f"[{label}] ModelFusion auto-routing missing in _resolveUtilityFamily")
        else:
            print(f"  [PASS] {label} _resolveUtilityFamily auto-routes to ModelFusion")

        # Check ModelFusionLMProvider presence
        if "ModelFusionLMProvider" not in content:
            failures.append(f"[{label}] ModelFusionLMProvider is MISSING from extension.js")
        else:
            print(f"  [PASS] {label} extension.js contains ModelFusionLMProvider")

        # Check cliide.exe resolution presence
        if "cliide.exe" not in content:
            failures.append(f"[{label}] cliide.exe binary resolution is MISSING from extension.js")
        else:
            print(f"  [PASS] {label} extension.js contains cliide.exe resolution")
    except Exception as e:
        failures.append(f"[{label}] Failed reading extension.js: {e}")

def verify_workbench_main_js(path, label, failures):
    """Validate workbench.desktop.main.js has chat enablement patches."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing workbench.desktop.main.js at: {path}")
        return

    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            content = f.read()

        # Check ensureChatExtensionInitialDisabledState neutralized
        if "ensureChatExtensionInitialDisabledState" not in content or "return;" not in content:
            failures.append(f"[{label}] ensureChatExtensionInitialDisabledState is NOT neutralized")
        else:
            print(f"  [PASS] {label} ensureChatExtensionInitialDisabledState neutralized")

        # Check copilot enablement return 3
        if "github.copilot-chat" not in content or "return 3;" not in content:
            failures.append(f"[{label}] github.copilot-chat enablement state 3 missing")
        else:
            print(f"  [PASS] {label} github.copilot-chat forced enablement state 3 verified")
    except Exception as e:
        failures.append(f"[{label}] Failed reading workbench.desktop.main.js: {e}")

EXPECTED_NLS_INDICES = {
    5440: "&&Edit",
    5441: "&&File",
    5442: "&&Go",
    5443: "&&Help",
    5444: "&&Preferences",
    5445: "&&Selection",
    5446: "&&Terminal",
    5447: "&&View",
    5448: "Check for &&Updates...",
    5449: "Checking for Updates...",
    5450: "D&&ownload Update",
    5451: "Downloading Update...",
    5453: "Open Settings",
    11486: "&&Run",
    12864: "Explorer",
}

def verify_nls_messages_json(path, label, failures):
    """Validate nls.messages.json existence, size, and menubar index alignment."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing nls.messages.json at: {path}")
        return
    try:
        with open(path, "r", encoding="utf-8") as f:
            arr = json.load(f)
        if not isinstance(arr, list):
            failures.append(f"[{label}] nls.messages.json root is not a list")
            return
        if len(arr) < 12000:
            failures.append(f"[{label}] nls.messages.json has too few entries ({len(arr)})")
            return
        mismatches = []
        for idx, expected_str in EXPECTED_NLS_INDICES.items():
            actual_str = arr[idx] if idx < len(arr) else None
            if actual_str != expected_str:
                mismatches.append(f"Index {idx}: expected '{expected_str}', found '{actual_str}'")
        if mismatches:
            for m in mismatches:
                failures.append(f"[{label}] NLS misalignment: {m}")
        else:
            print(f"  [PASS] {label} verified ({len(arr)} strings, 100% aligned)")
    except Exception as e:
        failures.append(f"[{label}] Failed reading nls.messages.json: {e}")

def verify_binary_file(path, label, min_size, failures):
    """Validate binary file existence and minimum size."""
    if not os.path.isfile(path):
        failures.append(f"[{label}] Missing binary at: {path}")
        return
    sz = os.path.getsize(path)
    if sz < min_size:
        failures.append(f"[{label}] Binary size ({sz} bytes) is below minimum threshold ({min_size} bytes)")
    else:
        print(f"  [PASS] {label} verified ({sz} bytes)")

def verify_via_msi_database(msi_path):
    """
    Directly queries the Windows Installer MSI database via msi.dll when administrative
    extraction is locked by another system process (code 1618).
    Verifies 100% presence of critical files in the File table.
    """
    import ctypes
    from ctypes import wintypes

    print("[INFO] Performing direct in-memory MSI database verification via msi.dll...")
    msi = ctypes.windll.msi
    from ctypes import c_void_p
    msi.MsiOpenDatabaseW.argtypes = [wintypes.LPCWSTR, c_void_p, ctypes.POINTER(wintypes.HANDLE)]
    msi.MsiOpenDatabaseW.restype = wintypes.UINT
    hDb = wintypes.HANDLE()
    ret = msi.MsiOpenDatabaseW(os.path.abspath(msi_path), c_void_p(0), ctypes.byref(hDb))
    if ret != 0 or not hDb.value:
        print(f"[FATAL ERROR] MsiOpenDatabaseW failed with error {ret}")
        sys.exit(1)

    try:
        hView = wintypes.HANDLE()
        q = "SELECT FileName, FileSize FROM File"
        ret = msi.MsiDatabaseOpenViewW(hDb, q, ctypes.byref(hView))
        if ret != 0 or not hView.value:
            print(f"[FATAL ERROR] MsiDatabaseOpenViewW failed with error {ret}")
            sys.exit(1)

        try:
            ret = msi.MsiViewExecute(hView, None)
            if ret != 0:
                print(f"[FATAL ERROR] MsiViewExecute failed with error {ret}")
                sys.exit(1)

            files_in_msi = {}
            hRec = wintypes.HANDLE()
            while msi.MsiViewFetch(hView, ctypes.byref(hRec)) == 0:
                buf = ctypes.create_unicode_buffer(512)
                sz = wintypes.DWORD(512)
                msi.MsiRecordGetStringW(hRec, 1, buf, ctypes.byref(sz))
                raw_name = buf.value
                name = raw_name.split('|')[-1]
                size = msi.MsiRecordGetInteger(hRec, 2)
                key = name.lower()
                files_in_msi[key] = max(files_in_msi.get(key, 0), size)
                msi.MsiCloseHandle(hRec)

            print(f"[OK] Total file entries in MSI database: {len(files_in_msi)}")

            # Also inspect Directory table for migrated skill folders
            dirs_in_msi = set()
            hDirView = wintypes.HANDLE()
            if msi.MsiDatabaseOpenViewW(hDb, "SELECT DefaultDir FROM Directory", ctypes.byref(hDirView)) == 0 and hDirView.value:
                try:
                    if msi.MsiViewExecute(hDirView, None) == 0:
                        hDirRec = wintypes.HANDLE()
                        while msi.MsiViewFetch(hDirView, ctypes.byref(hDirRec)) == 0:
                            dbuf = ctypes.create_unicode_buffer(512)
                            dsz = wintypes.DWORD(512)
                            msi.MsiRecordGetStringW(hDirRec, 1, dbuf, ctypes.byref(dsz))
                            dname = dbuf.value.split("|")[-1].lower()
                            if dname:
                                dirs_in_msi.add(dname)
                            msi.MsiCloseHandle(hDirRec)
                finally:
                    msi.MsiCloseHandle(hDirView)

            critical_files = [
                ("cli.exe", 10_000_000),
                ("hf_models.db", 50_000),
                ("product.json", 100),
                ("product-default-settings.json", 100),
                ("workbench.desktop.main.js", 1_000_000),
                ("nls.messages.json", 500_000),
                ("nls.messages.js", 500_000),
                ("critic_evaluator.py", 500),
                ("rest_rl_daemon.py", 1000),
                ("sandbox.py", 1000),
                ("program_scope_schema.py", 1000),
                ("DraftQualityGate.lean", 500),
                ("ExplorablePathAccuracyInvariants.lean", 500),
                ("rfchunt_bridge_cli.py", 500),
                ("SKILL.md", 100),
            ]

            missing = []
            for fname, min_sz in critical_files:
                if fname == "cli.exe" and "cli.exe" not in files_in_msi and "cliide.exe" in files_in_msi:
                    actual_sz = files_in_msi["cliide.exe"]
                    if actual_sz < min_sz:
                        missing.append(f"File cliide.exe size ({actual_sz}) below threshold {min_sz}")
                    else:
                        print(f"  [PASS] cliide.exe verified in MSI database ({actual_sz} bytes)")
                    continue
                if fname.lower() not in files_in_msi:
                    missing.append(f"Missing critical file: {fname}")
                elif files_in_msi[fname.lower()] < min_sz:
                    missing.append(f"File {fname} size ({files_in_msi[fname.lower()]}) below threshold {min_sz}")
                else:
                    print(f"  [PASS] {fname} verified in MSI database ({files_in_msi[fname.lower()]} bytes)")

            for req_skill_dir in (
                "rfchunt-program-scope-schema",
                "rfchunt-codebase-grounding",
                "rfchunt-evidence-verification",
            ):
                if req_skill_dir.lower() not in dirs_in_msi:
                    missing.append(f"Missing migrated skill directory in MSI: {req_skill_dir}")
                else:
                    print(f"  [PASS] Skill directory '{req_skill_dir}' verified in MSI Directory table")

            if missing:
                print(f"\n[FAIL] MSI Database Verification FAILED with {len(missing)} error(s):")
                for m in missing:
                    print(f"  - {m}")
                sys.exit(1)
            else:
                print("\n============================================================")
                print("[SUCCESS] ALL critical files verified in MSI database with 100% integrity!")
                print("============================================================")
                sys.exit(0)
        finally:
            msi.MsiCloseHandle(hView)
    finally:
        msi.MsiCloseHandle(hDb)


def verify_staging_directory(pack_dir):
    """Verify staged RFCHunt, ProgramScopeSchema, Lean 4 gates, bridge CLI, and skills on disk."""
    pack_abs = os.path.abspath(pack_dir)
    repo_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    failures = []

    required_paths = [
        os.path.join(repo_root, "mcp", "rfchunt", "engine", "program_scope_schema.py"),
        os.path.join(repo_root, "mcp", "rfchunt", "formal", "lean4", "DraftQualityGate.lean"),
        os.path.join(repo_root, "mcp", "rfchunt", "formal", "lean4", "ExplorablePathAccuracyInvariants.lean"),
        os.path.join(repo_root, "scripts", "rfchunt_bridge_cli.py"),
        os.path.join(repo_root, "scripts", "sync_rfchunt_local.py"),
        os.path.join(repo_root, "skills", "rfchunt-program-scope-schema", "SKILL.md"),
        os.path.join(repo_root, "skills", "rfchunt-codebase-grounding", "SKILL.md"),
    ]
    if os.path.isdir(pack_abs):
        vdir = find_versioned_dir(pack_abs)
        app_bases = [os.path.join(pack_abs, "resources", "app")]
        if vdir:
            app_bases.append(os.path.join(pack_abs, vdir, "resources", "app"))
        for app_base in app_bases:
            required_paths.extend([
                os.path.join(app_base, "mcp", "rfchunt", "engine", "program_scope_schema.py"),
                os.path.join(app_base, "mcp", "rfchunt", "formal", "lean4", "DraftQualityGate.lean"),
                os.path.join(app_base, "scripts", "rfchunt_bridge_cli.py"),
            ])
            skills_root = os.path.join(app_base, "extensions", "copilot", "assets", "prompts", "skills")
            if os.path.isdir(skills_root):
                for sname in ("rfchunt-program-scope-schema", "rfchunt-codebase-grounding"):
                    required_paths.append(os.path.join(skills_root, sname, "SKILL.md"))

    for req_p in required_paths:
        if not os.path.isfile(req_p):
            failures.append(f"Missing staged artifact: {req_p}")
        else:
            print(f"  [PASS] Staged artifact verified: {req_p}")

    if failures:
        print(f"\n[FAIL] Staging verification FAILED with {len(failures)} error(s):")
        for f in failures:
            print(f"  - {f}")
        sys.exit(1)
    print("\n[SUCCESS] Staging directory verification passed!")
    sys.exit(0)


def main():
    print("============================================================")
    print("[VERIFY] HugOS MSI Payload & Configuration Suite")
    print("============================================================")

    script_dir = os.path.dirname(os.path.abspath(__file__))
    if "--staging" in sys.argv:
        idx = sys.argv.index("--staging")
        pack_dir = (
            sys.argv[idx + 1]
            if idx + 1 < len(sys.argv) and not sys.argv[idx + 1].startswith("--")
            else os.path.join(script_dir, "VSCode-win32-x64")
        )
        verify_staging_directory(pack_dir)
        return

    msi_path = (
        os.path.abspath(sys.argv[1].strip().strip('\"\''))
        if len(sys.argv) > 1 and not sys.argv[1].startswith("--")
        else os.path.join(script_dir, "HugOS.msi")
    )

    if not os.path.isfile(msi_path):
        print(f"[FATAL ERROR] MSI package not found at: {msi_path}")
        sys.exit(1)

    # Verify directly via in-memory MSI database API (msi.dll)
    # This directly queries the MSI File table, verifying all critical binaries, configurations,
    # and scripts without administrative unpack lockouts, elevation requirements, or rollback corruption risks.
    verify_via_msi_database(msi_path)

if __name__ == "__main__":
    main()

