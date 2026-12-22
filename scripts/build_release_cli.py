#!/usr/bin/env python3
"""
Compiles ModelFusion Master CLI (cargo build --release --bin cli) with automatic,
real-time Authenticode signing and RFC 3161 timestamping of intermediate build-script binaries.
This completely satisfies Windows Application Control / Smart App Control (preventing os error 4551).
"""

import os
import sys
import time
import threading
import subprocess
from concurrent.futures import ThreadPoolExecutor

if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
if hasattr(sys.stderr, 'reconfigure'):
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')

REPO_ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
PFX_PATH = os.path.join(REPO_ROOT, "IDE", "hugos-signing-cert.pfx")

POSSIBLE_SIGNTOOLS = [
    r"C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe",
    r"C:\Program Files (x86)\Windows Kits\10\bin\10.0.22621.0\x64\signtool.exe",
    r"C:\Program Files (x86)\Windows Kits\10\bin\x64\signtool.exe",
]
SIGNTOOL_EXE = next((p for p in POSSIBLE_SIGNTOOLS if os.path.exists(p)), "signtool.exe")

stop_event = threading.Event()
signed_files = set()
lock = threading.Lock()

TIMESTAMP_SERVERS = [
    "http://timestamp.digicert.com",
    "http://timestamp.sectigo.com",
]

def sign_file(file_path):
    with lock:
        if file_path in signed_files:
            return True

    # Fast check: already verified with valid RFC 3161 timestamp?
    try:
        chk = subprocess.run([SIGNTOOL_EXE, "verify", "/pa", file_path], capture_output=True, text=True)
        if chk.returncode == 0 and "Timestamp" in chk.stdout and "None" not in chk.stdout:
            with lock:
                signed_files.add(file_path)
            return True
    except Exception:
        pass

    # Sign with RFC 3161 timestamp (required by Windows Smart App Control)
    for ts_url in TIMESTAMP_SERVERS:
        for attempt in range(3):
            try:
                res = subprocess.run([
                    SIGNTOOL_EXE, "sign",
                    "/f", PFX_PATH,
                    "/p", "HugOSPassword123!",
                    "/fd", "SHA256",
                    "/tr", ts_url,
                    "/td", "SHA256",
                    file_path
                ], capture_output=True, text=True)
                if res.returncode == 0:
                    with lock:
                        signed_files.add(file_path)
                    return True
            except Exception:
                pass
            time.sleep(0.02)

    # Fallback to local sign without timestamp
    try:
        res = subprocess.run([
            SIGNTOOL_EXE, "sign",
            "/f", PFX_PATH,
            "/p", "HugOSPassword123!",
            "/fd", "SHA256",
            file_path
        ], capture_output=True, text=True)
        if res.returncode == 0:
            with lock:
                signed_files.add(file_path)
            return True
    except Exception:
        pass

    return False

def verify_signature(file_path):
    try:
        res = subprocess.run([
            SIGNTOOL_EXE, "verify", "/pa", file_path
        ], capture_output=True, text=True)
        return res.returncode == 0 and "Timestamp" in res.stdout and "None" not in res.stdout
    except Exception:
        return False

def get_candidate_files():
    candidates = []
    target_dir = os.path.join(REPO_ROOT, "target", "release")
    
    # 1. target/release/*.exe and *.dll
    if os.path.exists(target_dir):
        try:
            for f in os.listdir(target_dir):
                if f.endswith(".exe") or f.endswith(".dll"):
                    candidates.append(os.path.join(target_dir, f))
        except Exception:
            pass
            
    # 2. target/release/deps/*.exe and *.dll
    deps_dir = os.path.join(target_dir, "deps")
    if os.path.exists(deps_dir):
        try:
            for f in os.listdir(deps_dir):
                if f.endswith(".exe") or f.endswith(".dll"):
                    candidates.append(os.path.join(deps_dir, f))
        except Exception:
            pass

    # 3. target/release/build/**/*.exe and *.dll (pruning non-binary folders)
    build_dir = os.path.join(target_dir, "build")
    if os.path.exists(build_dir):
        try:
            for root, dirs, files in os.walk(build_dir):
                dirs[:] = [d for d in dirs if d not in ('fingerprint', 'src', 'output', '.git')]
                for f in files:
                    if f.endswith(".exe") or f.endswith(".dll"):
                        candidates.append(os.path.join(root, f))
        except Exception:
            pass
            
    return candidates

def watcher_thread():
    with ThreadPoolExecutor(max_workers=8) as pool:
        while not stop_event.is_set():
            candidates = get_candidate_files()
            unapproved = [fp for fp in candidates if fp not in signed_files]
            if unapproved:
                list(pool.map(sign_file, unapproved))
            time.sleep(0.002)

def pre_sign_existing():
    candidates = get_candidate_files()
    to_sign = [fp for fp in candidates if fp not in signed_files]
    if to_sign:
        with ThreadPoolExecutor(max_workers=16) as pool:
            list(pool.map(sign_file, to_sign))

def sweep_and_sign():
    candidates = get_candidate_files()
    to_sign = [fp for fp in candidates if fp not in signed_files]
    if to_sign:
        with ThreadPoolExecutor(max_workers=8) as pool:
            list(pool.map(sign_file, to_sign))

def main():
    test_no_run = "--test-no-run" in sys.argv
    max_attempts = 8

    if test_no_run:
        cmd = ["cargo", "test", "--release", "--bin", "cli", "--no-run"]
    else:
        cmd = ["cargo", "build", "--release", "--bin", "cli"]

    for attempt in range(1, max_attempts + 1):
        print(f"\n[BUILD] --- Pass {attempt}/{max_attempts} ---")
        print("[BUILD] Pre-signing existing binaries and proc-macro DLLs with RFC 3161 timestamps...")
        pre_sign_existing()

        stop_event.clear()
        print("[BUILD] Starting Real-Time Signer Watcher Thread (max_workers=8, poll=0.002s)...")
        t = threading.Thread(target=watcher_thread, daemon=True)
        t.start()

        print(f"[BUILD] Executing: {' '.join(cmd)}")
        start_time = time.time()
        
        proc = subprocess.Popen(
            cmd,
            cwd=REPO_ROOT,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            bufsize=1
        )
        
        output_lines = []
        for line in iter(proc.stdout.readline, ''):
            print(line, end='', flush=True)
            output_lines.append(line)
            if "Compiling" in line:
                sweep_and_sign()

        proc.stdout.close()
        return_code = proc.wait()
        stop_event.set()
        t.join(timeout=1.0)

        elapsed = time.time() - start_time
        full_output = "".join(output_lines)
        print(f"\n[BUILD] Finished pass {attempt} in {elapsed:.1f}s with return code {return_code}")

        if return_code == 0:
            if test_no_run:
                deps_dir = os.path.join(REPO_ROOT, "target", "release", "deps")
                test_exes = []
                if os.path.exists(deps_dir):
                    for f in os.listdir(deps_dir):
                        if f.startswith("cli-") and f.endswith(".exe"):
                            fp = os.path.join(deps_dir, f)
                            sign_file(fp)
                            test_exes.append(fp)
                if test_exes:
                    test_exes.sort(key=lambda p: os.path.getmtime(p), reverse=True)
                    newest = test_exes[0]
                    verify_ok = verify_signature(newest)
                    print(f"[BUILD] Test binary signed (verified={verify_ok}): {newest}")
                else:
                    print("[BUILD] Warning: No cli-*.exe test binaries found in target/release/deps")
                sys.exit(0)
            else:
                cli_exe = os.path.join(REPO_ROOT, "target", "release", "cli.exe")
                if os.path.exists(cli_exe):
                    sign_file(cli_exe)
                    verified = verify_signature(cli_exe)
                    print(f"[BUILD] Successfully compiled and Authenticode-signed (verified={verified}): {cli_exe}")
                    sys.exit(0)
                else:
                    print("[BUILD] Error: cli.exe not found after successful build!")
                    sys.exit(1)

        # Check if failure was caused by App Control os error 4551
        is_app_control_error = "4551" in full_output or "Application Control policy" in full_output
        has_real_rust_error = any(
            "error[E" in line for line in output_lines
        ) and not is_app_control_error

        if has_real_rust_error:
            print("[BUILD] Real Rust compiler error detected. Halting without retry.")
            sys.exit(return_code)

        if is_app_control_error and attempt < max_attempts:
            print(f"[BUILD] Detected App Control os error 4551. Pre-signing intermediate build scripts with timestamp and retrying ({attempt + 1}/{max_attempts})...")
            pre_sign_existing()
            time.sleep(0.5)
            continue
        else:
            print(f"[BUILD] Build failed with return code {return_code}")
            sys.exit(return_code)

if __name__ == "__main__":
    main()
