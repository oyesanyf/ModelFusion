import os
import shutil
import hashlib
import re

import subprocess
import sys
import glob


def _silent_kwargs():
    if sys.platform != "win32":
        return {}
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = getattr(subprocess, "SW_HIDE", 0)
    return {
        "creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
        "startupinfo": si,
    }

src = os.path.abspath("target/release/cli.exe")

def ensure_signed(exe_path):
    if not os.path.exists(exe_path):
        return
    try:
        check = subprocess.run(
            ["powershell", "-NoProfile", "-Command", f"(Get-AuthenticodeSignature '{exe_path}').Status.ToString()"],
            capture_output=True, text=True, timeout=10, **_silent_kwargs()
        )
        if "Valid" in check.stdout:
            print(f"[SIGN] {exe_path} is already signed with a valid signature.")
            return
    except Exception:
        pass

    pfx = os.path.abspath("IDE/hugos-signing-cert.pfx")
    if not os.path.exists(pfx):
        print(f"[SIGN WARN] Certificate {pfx} not found, skipping signing.")
        return

    signtool_candidates = [
        r"C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe",
        r"C:\Program Files (x86)\Windows Kits\10\bin\10.0.22621.0\x64\signtool.exe",
        r"C:\Program Files (x86)\Windows Kits\10\App Certification Kit\signtool.exe"
    ]
    signtool = next((s for s in signtool_candidates if os.path.isfile(s)), None)
    if not signtool:
        kits = glob.glob(r"C:\Program Files (x86)\Windows Kits\10\**\signtool.exe", recursive=True)
        signtool = next((s for s in kits if "x64" in s), kits[0] if kits else None)

    if signtool:
        print(f"[SIGN] Signing {exe_path} with {signtool}...")
        res = subprocess.run([
            signtool, "sign",
            "/f", pfx,
            "/p", "HugOSPassword123!",
            "/fd", "SHA256",
            "/tr", "http://timestamp.digicert.com",
            "/td", "SHA256",
            exe_path
        ], capture_output=True, text=True, **_silent_kwargs())
        if res.returncode == 0:
            print(f"[SIGN OK] Successfully signed {exe_path}")
            return
        # Retry without timestamp if offline/blocked
        res = subprocess.run([
            signtool, "sign",
            "/f", pfx,
            "/p", "HugOSPassword123!",
            "/fd", "SHA256",
            exe_path
        ], capture_output=True, text=True, **_silent_kwargs())
        if res.returncode == 0:
            print(f"[SIGN OK] Successfully signed (without timestamp) {exe_path}")
            return
        print(f"[SIGN WARN] signtool failed: {res.stderr}")
    else:
        ps_cmd = (
            f"$pwd = ConvertTo-SecureString 'HugOSPassword123!' -AsPlainText -Force; "
            f"$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2('{pfx}', $pwd); "
            f"$res = Set-AuthenticodeSignature -FilePath '{exe_path}' -Certificate $cert -TimestampServer 'http://timestamp.digicert.com' -HashAlgorithm SHA256 -ErrorAction SilentlyContinue; "
            f"if (-not ($res -and $res.SignerCertificate)) {{ Set-AuthenticodeSignature -FilePath '{exe_path}' -Certificate $cert -HashAlgorithm SHA256 | Out-Null }}"
        )
        res = subprocess.run(["powershell", "-NoProfile", "-Command", ps_cmd], capture_output=True, text=True, **_silent_kwargs())
        if res.returncode == 0:
            print(f"[SIGN OK] Successfully signed {exe_path} via Set-AuthenticodeSignature")
            return

ensure_signed(src)

def get_sha256(path):
    try:
        h = hashlib.sha256()
        with open(path, "rb") as f:
            while chunk := f.read(65536):
                h.update(chunk)
        return h.hexdigest()
    except (PermissionError, OSError):
        return None

src_hash = get_sha256(src)
print(f"Authoritative Source Hash: {src_hash}")

localappdata = os.environ.get("LOCALAPPDATA", r"C:\Users\oyesanyf\AppData\Local")

destinations = [
    os.path.abspath(r"target\release\clibrowser.exe"),
    os.path.abspath(r"IDE\bin\cli.exe"),
    os.path.abspath(r"IDE\bin\cliide.exe"),
    os.path.abspath(r"IDE\VSCode-win32-x64\bin\cli.exe"),
    os.path.abspath(r"IDE\VSCode-win32-x64\bin\cliide.exe"),
    os.path.abspath(r"browser\bin\cli.exe"),
    os.path.abspath(r"browser\bin\clibrowser.exe"),
    os.path.join(localappdata, r"HugOS IDE\bin\cli.exe"),
    os.path.join(localappdata, r"HugOS IDE\bin\cliide.exe"),
    os.path.join(localappdata, r"HugOS Browser\bin\cli.exe"),
    os.path.join(localappdata, r"HugOS Browser\bin\clibrowser.exe"),
    os.path.abspath(r"browser\dist\win-unpacked\resources\bin\cli.exe"),
    os.path.abspath(r"browser\dist\win-unpacked\resources\bin\clibrowser.exe"),
    os.path.abspath(r"target\release\climcp.exe"),
    os.path.abspath(r"mcp\bin\climcp.exe"),
    os.path.abspath(r"mcp\bin\cli.exe"),
    os.path.join(localappdata, r"HugOS MCP\bin\climcp.exe"),
    os.path.join(localappdata, r"HugOS MCP\bin\cli.exe"),
    os.path.join(localappdata, r"Programs\ModelFusion\cli.exe"),
]

for dst in destinations:
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.exists(dst) and get_sha256(dst) == src_hash:
        print(f"[MATCH (Already in Parity)] {dst}")
        continue
    try:
        shutil.copy2(src, dst)
        match = (get_sha256(dst) == src_hash)
        print(f"[{'MATCH' if match else 'FAIL'}] {dst}")
    except (PermissionError, OSError) as e:
        if os.path.exists(dst) and get_sha256(dst) == src_hash:
            print(f"[MATCH (File in use, hash matched)] {dst}")
        else:
            try:
                old_path = dst + ".old"
                if os.path.exists(old_path):
                    try:
                        os.remove(old_path)
                    except Exception:
                        pass
                os.replace(dst, old_path)
                shutil.copy2(src, dst)
                match = (get_sha256(dst) == src_hash)
                print(f"[{'MATCH (Replaced via NTFS rename)' if match else 'FAIL'}] {dst}")
            except Exception as rename_err:
                print(f"[WARN: Locked by running process] {dst} ({rename_err})")

# Mirror browser UI files across all targets (IDE, Browser, and packaged distributions)
ui_destinations = [
    os.path.join(localappdata, r"HugOS Browser\ui"),
    os.path.join(localappdata, r"HugOS IDE\ui"),
    os.path.join(localappdata, r"HugOS IDE\browser\ui"),
    os.path.abspath(r"IDE\VSCode-win32-x64\ui"),
    os.path.abspath(r"IDE\VSCode-win32-x64\browser\ui"),
]
ui_files = ["app.js", "autoresearch.js", "index.html", "styles.css", "favicon.svg", "favicon.ico", "favicon-32x32.png", "favicon-16x16.png", "icon-48.png", "icon-64.png", "icon-128.png", "icon-192.png", "icon-256.png", "icon-512.png", "hugos_browser.ico", "manifest.webmanifest", "sw.js"]

for target_ui_dir in ui_destinations:
    os.makedirs(target_ui_dir, exist_ok=True)
    for f in ui_files:
        src_ui = os.path.join(os.path.abspath("browser/ui"), f)
        dst_ui = os.path.join(target_ui_dir, f)
        if os.path.exists(src_ui):
            try:
                is_ide_target = ("IDE" in target_ui_dir or "VSCode" in target_ui_dir)
                if f == "index.html" and is_ide_target:
                    with open(src_ui, "r", encoding="utf-8") as fin:
                        html_content = fin.read()
                    # Remove tool_apply_jobs from IDE's index.html
                    html_content = re.sub(
                        r'<button[^>]*data-tool-id="tool_apply_jobs"[^>]*>[\s\S]*?</button>\s*',
                        '',
                        html_content
                    )
                    with open(dst_ui, "w", encoding="utf-8") as fout:
                        fout.write(html_content)
                    print(f"[MIRRORED IDE UI (Stripped tool_apply_jobs)] {dst_ui}")
                    continue
                if os.path.exists(dst_ui) and get_sha256(dst_ui) == get_sha256(src_ui):
                    print(f"[MATCH UI (Already in Parity)] {dst_ui}")
                    continue
                shutil.copy2(src_ui, dst_ui)
                print(f"[COPIED UI] {src_ui} -> {dst_ui}")
            except Exception as e:
                if os.path.exists(dst_ui):
                    try:
                        if get_sha256(dst_ui) == get_sha256(src_ui):
                            print(f"[MATCH UI (File in use, hash matched)] {dst_ui}")
                            continue
                    except Exception:
                        pass
                print(f"[ERROR COPYING UI] {src_ui} -> {dst_ui}: {e}")

# Mirror launcher scripts & browser icon
launcher_dst = os.path.join(localappdata, r"HugOS Browser\Chromium-win32-x64")
if os.path.exists(launcher_dst):
    for f in ["hugos-browser.bat", "hugos-browser.vbs", "hugos-splash.hta", "run_hidden.vbs", "hugos_browser.ico"]:
        src_l = os.path.join(os.path.abspath("browser/Chromium-win32-x64"), f)
        if not os.path.exists(src_l) and f == "hugos_browser.ico":
            src_l = os.path.join(os.path.abspath("browser/ui"), f)
        dst_l = os.path.join(launcher_dst, f)
        if os.path.exists(src_l):
            try:
                shutil.copy2(src_l, dst_l)
                print(f"[COPIED LAUNCHER] {src_l} -> {dst_l}")
            except Exception as e:
                print(f"[ERROR COPYING LAUNCHER] {src_l} -> {dst_l}: {e}")

# Mirror extension files
ext_dst = os.path.join(localappdata, r"HugOS Browser\extension")
if os.path.exists(ext_dst):
    for f in ["background.js", "content.js", "manifest.json", "sidepanel.html", "sidepanel.js", "styles.css"]:
        src_e = os.path.join(os.path.abspath("browser/extension"), f)
        dst_e = os.path.join(ext_dst, f)
        if os.path.exists(src_e):
            try:
                shutil.copy2(src_e, dst_e)
                print(f"[COPIED EXTENSION] {src_e} -> {dst_e}")
            except Exception as e:
                print(f"[ERROR COPYING EXTENSION] {src_e} -> {dst_e}: {e}")

# Mirror AutoResearch server & template files
ar_server_src = os.path.abspath(os.path.join("browser", "autoresearch_server.py"))
ar_server_dests = [
    os.path.join(localappdata, r"HugOS Browser\autoresearch_server.py"),
    os.path.abspath(r"IDE\VSCode-win32-x64\browser\autoresearch_server.py"),
]
if os.path.isfile(ar_server_src):
    for dst_ar in ar_server_dests:
        parent_dir = os.path.dirname(dst_ar)
        if dst_ar.startswith(localappdata):
            os.makedirs(parent_dir, exist_ok=True)
        elif not os.path.isdir(parent_dir):
            continue
        try:
            if os.path.exists(dst_ar) and get_sha256(dst_ar) == get_sha256(ar_server_src):
                print(f"[MATCH AUTORESEARCH SERVER] {dst_ar}")
                continue
            shutil.copy2(ar_server_src, dst_ar)
            print(f"[COPIED AUTORESEARCH SERVER] {ar_server_src} -> {dst_ar}")
        except Exception as e:
            print(f"[ERROR COPYING AUTORESEARCH SERVER] {ar_server_src} -> {dst_ar}: {e}")

ar_tpl_src = os.path.abspath(os.path.join("browser", "autoresearch_template"))
ar_tpl_dests = [
    os.path.join(localappdata, r"HugOS Browser\autoresearch_template"),
    os.path.abspath(r"IDE\VSCode-win32-x64\browser\autoresearch_template"),
]
if os.path.isdir(ar_tpl_src):
    for dst_tpl_dir in ar_tpl_dests:
        parent_dir = os.path.dirname(dst_tpl_dir)
        if dst_tpl_dir.startswith(localappdata):
            os.makedirs(dst_tpl_dir, exist_ok=True)
        elif os.path.isdir(parent_dir):
            os.makedirs(dst_tpl_dir, exist_ok=True)
        else:
            continue
        for entry in sorted(os.listdir(ar_tpl_src)):
            if entry == "__pycache__" or entry.endswith(".pyc"):
                continue
            src_tpl = os.path.join(ar_tpl_src, entry)
            if not os.path.isfile(src_tpl):
                continue
            dst_tpl = os.path.join(dst_tpl_dir, entry)
            try:
                if os.path.exists(dst_tpl) and get_sha256(dst_tpl) == get_sha256(src_tpl):
                    print(f"[MATCH AUTORESEARCH TEMPLATE] {dst_tpl}")
                    continue
                shutil.copy2(src_tpl, dst_tpl)
                print(f"[COPIED AUTORESEARCH TEMPLATE] {src_tpl} -> {dst_tpl}")
            except Exception as e:
                print(f"[ERROR COPYING AUTORESEARCH TEMPLATE] {src_tpl} -> {dst_tpl}: {e}")

# Mirror copilot extension files
copilot_src_dir = os.path.abspath("IDE/vscode/extensions/copilot")
# Sync authoritative IDE/*.js director/bridge bundles into copilot/dist/ first so they never drift
ide_authoritative_dir = os.path.abspath("IDE")
for js_name in ("rfchunt_ide_bridge.js", "director_orchestrator.js", "director_log_router.js", "openfrognano_coding_loop.js"):
    auth_js = os.path.join(ide_authoritative_dir, js_name)
    dist_js = os.path.join(copilot_src_dir, "dist", js_name)
    if os.path.isfile(auth_js):
        try:
            os.makedirs(os.path.dirname(dist_js), exist_ok=True)
            if os.path.exists(dist_js) and get_sha256(dist_js) == get_sha256(auth_js):
                print(f"[MATCH AUTHORITATIVE IDE JS] {dist_js}")
            else:
                shutil.copy2(auth_js, dist_js)
                print(f"[SYNCED AUTHORITATIVE IDE JS] {auth_js} -> {dist_js}")
        except Exception as e:
            print(f"[ERROR SYNCING AUTHORITATIVE IDE JS] {auth_js} -> {dist_js}: {e}")

copilot_dests = [
    os.path.abspath(r"IDE\VSCode-win32-x64\resources\app\extensions\copilot"),
    os.path.abspath(r"IDE\VSCode-win32-x64\7e7950df89\resources\app\extensions\copilot"),
    os.path.join(localappdata, r"HugOS IDE\resources\app\extensions\copilot"),
    os.path.join(localappdata, r"HugOS IDE\7e7950df89\resources\app\extensions\copilot"),
]
copilot_files = [
    "package.json",
    os.path.join("dist", "extension.js"),
    os.path.join("dist", "rfchunt_ide_bridge.js"),
    os.path.join("dist", "director_orchestrator.js"),
    os.path.join("dist", "director_log_router.js"),
    os.path.join("dist", "openfrognano_coding_loop.js"),
]

for c_dst in copilot_dests:
    for cf in copilot_files:
        src_cf = os.path.join(copilot_src_dir, cf)
        dst_cf = os.path.join(c_dst, cf)
        if os.path.exists(src_cf):
            try:
                os.makedirs(os.path.dirname(dst_cf), exist_ok=True)
                if os.path.exists(dst_cf) and get_sha256(dst_cf) == get_sha256(src_cf):
                    print(f"[MATCH COPILOT EXTENSION] {dst_cf}")
                    continue
                shutil.copy2(src_cf, dst_cf)
                print(f"[COPIED COPILOT EXTENSION] {src_cf} -> {dst_cf}")
            except Exception as e:
                print(f"[ERROR COPYING COPILOT EXTENSION] {src_cf} -> {dst_cf}: {e}")

# Mirror copilot agent skills (`IDE/vscode/extensions/copilot/assets/prompts/skills/**` + tracked `skills/**`)
for skills_src_dir in (
    os.path.join(copilot_src_dir, "assets", "prompts", "skills"),
    os.path.abspath("skills"),
):
    if os.path.isdir(skills_src_dir):
        for root_dir, _, files in os.walk(skills_src_dir):
            for fname in files:
                src_sk = os.path.join(root_dir, fname)
                rel_sk = os.path.join("assets", "prompts", "skills", os.path.relpath(src_sk, skills_src_dir))
                for c_dst in copilot_dests:
                    dst_sk = os.path.join(c_dst, rel_sk)
                    try:
                        os.makedirs(os.path.dirname(dst_sk), exist_ok=True)
                        if os.path.exists(dst_sk) and get_sha256(dst_sk) == get_sha256(src_sk):
                            print(f"[MATCH COPILOT SKILL] {dst_sk}")
                            continue
                        shutil.copy2(src_sk, dst_sk)
                        print(f"[COPIED COPILOT SKILL] {src_sk} -> {dst_sk}")
                    except Exception as e:
                        print(f"[ERROR COPYING COPILOT SKILL] {src_sk} -> {dst_sk}: {e}")

# Mirror rest_rl files (RLM engine & sidecar daemons)
rest_rl_src_dir = os.path.abspath("IDE/rest_rl")
rest_rl_dests = [
    os.path.abspath(r"IDE\VSCode-win32-x64\resources\app\rest_rl"),
    os.path.join(localappdata, r"HugOS IDE\resources\app\rest_rl"),
]
rest_rl_files = [
    "rlm_engine.py",
    "rlm_ide_daemon.py",
    "Dockerfile.rlm",
    "sandbox.py",
    "rest_rl_daemon.py",
]

for r_dst in rest_rl_dests:
    for rf in rest_rl_files:
        src_rf = os.path.join(rest_rl_src_dir, rf)
        dst_rf = os.path.join(r_dst, rf)
        if os.path.exists(src_rf):
            try:
                os.makedirs(os.path.dirname(dst_rf), exist_ok=True)
                if os.path.exists(dst_rf) and get_sha256(dst_rf) == get_sha256(src_rf):
                    print(f"[MATCH REST_RL] {dst_rf}")
                    continue
                shutil.copy2(src_rf, dst_rf)
                print(f"[COPIED REST_RL] {src_rf} -> {dst_rf}")
            except Exception as e:
                print(f"[ERROR COPYING REST_RL] {src_rf} -> {dst_rf}: {e}")

# Mirror RFCHunt bridge scripts & synced mcp/rfchunt runtime into IDE staging & installed destinations
ide_app_bases = [
    os.path.abspath(r"IDE\VSCode-win32-x64\resources\app"),
    os.path.abspath(r"IDE\VSCode-win32-x64\7e7950df89\resources\app"),
    os.path.join(localappdata, r"HugOS IDE\resources\app"),
    os.path.join(localappdata, r"HugOS IDE\7e7950df89\resources\app"),
]
bridge_scripts = [
    os.path.abspath(os.path.join("scripts", "rfchunt_bridge_cli.py")),
    os.path.abspath(os.path.join("scripts", "sync_rfchunt_local.py")),
]
for app_base in ide_app_bases:
    scripts_dst_dir = os.path.join(app_base, "scripts")
    for src_sc in bridge_scripts:
        if os.path.exists(src_sc):
            dst_sc = os.path.join(scripts_dst_dir, os.path.basename(src_sc))
            try:
                os.makedirs(scripts_dst_dir, exist_ok=True)
                if os.path.exists(dst_sc) and get_sha256(dst_sc) == get_sha256(src_sc):
                    print(f"[MATCH BRIDGE SCRIPT] {dst_sc}")
                    continue
                shutil.copy2(src_sc, dst_sc)
                print(f"[COPIED BRIDGE SCRIPT] {src_sc} -> {dst_sc}")
            except Exception as e:
                print(f"[ERROR COPYING BRIDGE SCRIPT] {src_sc} -> {dst_sc}: {e}")

rfchunt_src_dir = os.path.abspath(r"mcp\rfchunt")
if os.path.isdir(rfchunt_src_dir):
    src_oracle = os.path.join(rfchunt_src_dir, "formal", "lean4", ".lake", "build", "bin", "rfchunt-lean-oracle.exe")
    for app_base in ide_app_bases:
        rf_dst_dir = os.path.join(app_base, "mcp", "rfchunt")
        try:
            os.makedirs(rf_dst_dir, exist_ok=True)
            if sys.platform == "win32":
                rc = subprocess.run(
                    [
                        "robocopy",
                        rfchunt_src_dir,
                        rf_dst_dir,
                        "/E",
                        "/NFL",
                        "/NDL",
                        "/NJH",
                        "/NJS",
                        "/NC",
                        "/NS",
                        "/NP",
                        "/XD",
                        "__pycache__",
                        ".venv",
                        "venv",
                        "*-venv",
                        ".pytest*",
                        "logs",
                        "runs",
                        "keys",
                        "reports",
                        "rfcs",
                        "tools",
                        os.path.join(rfchunt_src_dir, "bin"),
                        ".git",
                        ".lake",
                        ".mypy_cache",
                        ".ruff_cache",
                        "/XF",
                        "*.pyc",
                        "*.pyo",
                        "*.db",
                        "*.db-*",
                        "*.sqlite*",
                        ".env",
                        ".env.local",
                        "*token*.json",
                        "*.zip",
                        "*.tar.gz",
                        "*.tgz",
                        ".autoprovision.lock",
                    ],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    **_silent_kwargs(),
                )
                if rc.returncode >= 8:
                    print(f"[ERROR MIRRORING RFCHUNT] {rf_dst_dir} (robocopy exit={rc.returncode})")
                else:
                    print(f"[MIRRORED RFCHUNT] {rf_dst_dir} (robocopy exit={rc.returncode})")
            if os.path.isfile(src_oracle):
                for rel_o in (
                    os.path.join("formal", "lean4", ".lake", "build", "bin", "rfchunt-lean-oracle.exe"),
                    os.path.join("tools", "bin", "rfchunt-lean-oracle.exe"),
                ):
                    dst_o = os.path.join(rf_dst_dir, rel_o)
                    os.makedirs(os.path.dirname(dst_o), exist_ok=True)
                    if not os.path.exists(dst_o) or get_sha256(dst_o) != get_sha256(src_oracle):
                        shutil.copy2(src_oracle, dst_o)
        except Exception as e:
            print(f"[ERROR MIRRORING RFCHUNT] {rf_dst_dir}: {e}")





