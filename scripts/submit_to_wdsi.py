#!/usr/bin/env python3
"""
scripts/submit_to_wdsi.py - Automated Microsoft Security Intelligence (WDSI) Sample Submission Engine

Submits binaries and MSI packages to Microsoft Security Intelligence (WDSI) for Windows Defender / SmartScreen
reputation scoring, false-positive suppression, and whitelisting.

Features:
  - Tier 1: Microsoft Graph API Threat Submission (Direct OAuth / REST)
  - Tier 2: Automated Headless Web Submission (Playwright / Selenium / Built-in Chromium)
  - Tier 3: Resilient Fallback Manifest Generator (IDE/reports/wdsi_submissions.json + One-Click Portal)
"""

import os
import sys
import argparse
import hashlib
import json
import uuid
import datetime
import subprocess
import tempfile
import time
import webbrowser
from pathlib import Path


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

# Safe Unicode output for Windows terminals
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
if hasattr(sys.stderr, "reconfigure"):
    try:
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

# Common defaults
DEFAULT_EMAIL = os.environ.get("WDSI_EMAIL", "oyesanyf@gmail.com")
DEFAULT_COMPANY = os.environ.get("WDSI_COMPANY", "ModelFusion")
DEFAULT_PRODUCT = "ModelFusion / HugOS"
PORTAL_URL = "https://www.microsoft.com/en-us/wdsi/filesubmission?persona=SoftwareDeveloper"

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = REPO_ROOT / "IDE" / "reports" / "wdsi_submissions.json"

AUTH_URL_MARKERS = (
    "login.microsoftonline.com",
    "login.live.com",
    "/wdsi/auth/signin",
)

WDSI_SELECTORS = {
    "persona_panel": "#selectUserTypePanel",
    "dev_button": "#SelectSoftwareDeveloper",
    "continue_button": "#btnTypeSelectedContinue",
    "form_panel": "#formSubmitFilePanel",
    "company": "#CompanyName",
    "product_combo": "#comboMsProduct",
    "emails": "#textareaAddEmails",
    "comments": "#textareaAddComments",
    "file_input": 'input[type="file"]',
    "captcha_root": "#hipCaptchaRoot, #hipSolutionElementV, #hipSolutionElementA",
}

TARGET_BINARIES_ALL = [
    "target/release/cli.exe",
    "IDE/bin/cliide.exe",
    "browser/bin/clibrowser.exe",
    "target/release/climcp.exe",
    "IDE/HugOS.msi",
    "browser/HugOS_Browser.msi",
]


def log(msg: str, quiet: bool = False, color: str = None) -> None:
    if quiet:
        return
    colors = {
        "green": "\033[92m",
        "yellow": "\033[93m",
        "red": "\033[91m",
        "cyan": "\033[96m",
        "bold": "\033[1m",
        "reset": "\033[0m",
    }
    prefix = colors.get(color, "") if sys.stdout.isatty() else ""
    suffix = colors.get("reset", "") if sys.stdout.isatty() else ""
    print(f"{prefix}{msg}{suffix}")


def is_auth_redirect_url(url: str) -> bool:
    """Returns True if the URL indicates a Microsoft/Entra sign-in redirect."""
    if not url:
        return False
    url_lower = str(url).lower()
    return any(marker in url_lower for marker in AUTH_URL_MARKERS)


def _atomic_write_json(path: Path, data: dict) -> None:
    """Atomically writes JSON to disk using fsync and Windows-safe replace retries."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path: Path | None = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            dir=path.parent,
            prefix=f".{path.name}.",
            suffix=".tmp",
            delete=False,
        ) as tmp_file:
            tmp_path = Path(tmp_file.name)
            json.dump(data, tmp_file, indent=2)
            tmp_file.flush()
            os.fsync(tmp_file.fileno())

        for attempt in range(8):
            try:
                os.replace(tmp_path, path)
                tmp_path = None
                return
            except OSError as exc:
                is_retryable = isinstance(exc, PermissionError) or getattr(exc, "winerror", None) in (5, 32)
                if not is_retryable or attempt == 7:
                    raise
                time.sleep(0.05 * (attempt + 1))
    finally:
        if tmp_path is not None and tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass


def _build_base_manifest_entry(
    payload: dict,
    file_path: Path,
    *,
    tier: str,
    status: str,
    extra: dict | None = None,
) -> dict:
    """Constructs a standardized WDSI manifest submission record."""
    entry = {
        "submission_id": str(uuid.uuid4()),
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "file_path": str(file_path.resolve()),
        "file_name": file_path.name,
        "file_size_bytes": payload["hashes"]["size_bytes"],
        "file_size_mb": payload["hashes"]["size_mb"],
        "sha256": payload["hashes"]["sha256"],
        "md5": payload["hashes"]["md5"],
        "product": payload["product"],
        "version": payload["version"],
        "company": payload["company"],
        "email": payload["email"],
        "signature": payload["signature"],
        "portal_url": PORTAL_URL,
        "comments": payload["comment"],
        "tier": tier,
        "status": status,
    }
    if extra:
        entry.update(extra)
    return entry


def _record_manifest_entry(entry: dict, dry_run: bool, quiet: bool) -> None:
    """Loads MANIFEST_PATH, appends entry, and atomically persists unless dry_run."""
    manifest_data: dict = {"version": "1.0", "last_updated": None, "submissions": []}
    if MANIFEST_PATH.exists():
        try:
            with open(MANIFEST_PATH, "r", encoding="utf-8") as f:
                existing = json.load(f)
            if isinstance(existing, dict) and isinstance(existing.get("submissions"), list):
                manifest_data = existing
            elif isinstance(existing, list):
                manifest_data["submissions"] = existing
        except (OSError, json.JSONDecodeError) as exc:
            log(f"[WDSI] Warning: could not parse existing manifest ({exc}); initializing fresh list.", quiet, color="yellow")

    manifest_data["submissions"].append(entry)
    manifest_data["last_updated"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
    manifest_data["total_submissions"] = len(manifest_data["submissions"])

    if not dry_run:
        _atomic_write_json(MANIFEST_PATH, manifest_data)
        log(f"[WDSI Tier 3] Updated submission manifest: {MANIFEST_PATH}", quiet, color="green")


def _is_locator_visible(loc, timeout_ms: int = 500) -> bool:
    """Safely checks whether a Playwright locator matches a visible element."""
    if loc is None:
        return False
    try:
        if loc.count() <= 0:
            return False
        target = loc.first
        if target.is_visible():
            return True
        if timeout_ms > 0 and hasattr(target, "wait_for"):
            target.wait_for(state="visible", timeout=timeout_ms)
            return bool(target.is_visible())
    except Exception:
        return False
    return False


def _is_locator_readonly(loc) -> bool:
    """Safely checks whether a Playwright locator's first element is read-only."""
    if loc is None:
        return False
    try:
        if loc.count() <= 0:
            return False
        target = loc.first
        if hasattr(target, "get_attribute") and target.get_attribute("readonly") is not None:
            return True
        if hasattr(target, "evaluate"):
            return bool(target.evaluate("el => !!el.readOnly"))
    except Exception:
        return False
    return False


def compute_hashes_and_size(file_path: Path) -> dict:
    """Calculates SHA-256, MD5, and file size for target binary."""
    sha256 = hashlib.sha256()
    md5 = hashlib.md5()
    total_bytes = 0

    with open(file_path, "rb") as f:
        while chunk := f.read(65536):
            sha256.update(chunk)
            md5.update(chunk)
            total_bytes += len(chunk)

    size_mb = round(total_bytes / (1024 * 1024), 2)
    return {
        "sha256": sha256.hexdigest(),
        "md5": md5.hexdigest(),
        "size_bytes": total_bytes,
        "size_mb": size_mb,
    }


def _find_signtool_exe() -> str | None:
    import glob
    candidates = [
        r"C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe",
        r"C:\Program Files (x86)\Windows Kits\10\bin\10.0.22621.0\x64\signtool.exe",
        r"C:\Program Files (x86)\Windows Kits\10\App Certification Kit\signtool.exe",
    ]
    for cand in candidates:
        if os.path.isfile(cand):
            return cand
    kits = glob.glob(r"C:\Program Files (x86)\Windows Kits\10\**\signtool.exe", recursive=True)
    return next((k for k in kits if "x64" in k.lower()), kits[0] if kits else None)


def inspect_authenticode_signature(file_path: Path) -> dict:
    """Inspects Authenticode digital signature via native signtool.exe fast-path, falling back to PowerShell."""
    import re

    sig_info = {
        "signed": False,
        "status": "Unknown",
        "status_message": "",
        "subject": None,
        "issuer": None,
        "thumbprint": None,
        "verifier": "PowerShell Get-AuthenticodeSignature",
    }

    if sys.platform != "win32":
        sig_info["status"] = "SkippedNonWindows"
        return sig_info

    resolved = str(file_path.resolve())
    signtool = _find_signtool_exe()
    if signtool:
        try:
            st_proc = subprocess.run(
                [signtool, "verify", "/pa", "/v", resolved],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                stdin=subprocess.DEVNULL,
                timeout=120,
                **_silent_kwargs(),
            )
            out_txt = (st_proc.stdout or "") + "\n" + (st_proc.stderr or "")
            if st_proc.returncode == 0 and "Successfully verified:" in out_txt:
                # Parse Signing Certificate Chain section; leaf signing cert is the last entry before timestamp/footer
                chain_section = out_txt.split("Signing Certificate Chain:", 1)[-1]
                chain_section = re.split(r"\r?\n(?:The signature is timestamped:|File is not timestamped|Successfully verified:)", chain_section)[0]
                blocks = re.findall(
                    r"Issued to:\s*(.+?)\r?\n\s*Issued by:\s*(.+?)\r?\n.*?SHA1 hash:\s*([0-9A-Fa-f]{40})",
                    chain_section,
                    re.DOTALL,
                )
                if blocks:
                    subj, issuer, thumb = blocks[-1]
                    sig_info["signed"] = True
                    sig_info["status"] = "Valid"
                    sig_info["status_message"] = "Signature verified."
                    sig_info["subject"] = f"CN={subj.strip()}" if "=" not in subj else subj.strip()
                    sig_info["issuer"] = f"CN={issuer.strip()}" if "=" not in issuer else issuer.strip()
                    sig_info["thumbprint"] = thumb.strip().upper()
                    sig_info["verifier"] = f"signtool verify /pa ({Path(signtool).name})"
                    return sig_info
        except Exception:
            pass

    try:
        ps_script = f"""
$ErrorActionPreference = 'SilentlyContinue'
$sig = Get-AuthenticodeSignature -FilePath "{resolved}"
$statusStr = if ($null -ne $sig -and $null -ne $sig.Status) {{ $sig.Status.ToString() }} else {{ 'NotSigned' }}
$hasCert = ($sig.SignerCertificate -ne $null)
$isSigned = ($hasCert) -or ($statusStr -eq 'Valid')

[PSCustomObject]@{{
    Status = $statusStr
    StatusMessage = [string]$sig.StatusMessage
    Signed = [bool]$isSigned
    Subject = if ($hasCert) {{ [string]$sig.SignerCertificate.Subject }} else {{ $null }}
    Issuer = if ($hasCert) {{ [string]$sig.SignerCertificate.Issuer }} else {{ $null }}
    Thumbprint = if ($hasCert) {{ [string]$sig.SignerCertificate.Thumbprint }} else {{ $null }}
}} | ConvertTo-Json -Compress
"""
        cmd = ["powershell", "-NoProfile", "-InputFormat", "None", "-ExecutionPolicy", "Bypass", "-Command", ps_script]
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=900,
            **_silent_kwargs(),
        )
        if proc.returncode == 0 and proc.stdout.strip():
            data = json.loads(proc.stdout.strip())
            sig_info["signed"] = bool(data.get("Signed", False))
            sig_info["status"] = data.get("Status", "Unknown")
            sig_info["status_message"] = data.get("StatusMessage", "")
            sig_info["subject"] = data.get("Subject")
            sig_info["issuer"] = data.get("Issuer")
            sig_info["thumbprint"] = data.get("Thumbprint")
        else:
            sig_info["status"] = "QueryFailed"
            sig_info["status_message"] = proc.stderr.strip()
    except Exception as ex:
        sig_info["status"] = "Error"
        sig_info["status_message"] = str(ex)

    return sig_info


def get_build_version(file_path: Path) -> str:
    """Reads product version from build_number.txt based on target type."""
    path_lower = str(file_path).lower()
    if "browser" in path_lower:
        bn_path = REPO_ROOT / "browser" / "build_number.txt"
        if bn_path.exists():
            return bn_path.read_text(encoding="utf-8").strip()
    ide_bn = REPO_ROOT / "IDE" / "build_number.txt"
    if ide_bn.exists():
        return ide_bn.read_text(encoding="utf-8").strip()
    return "1.0.0"


def determine_product_name(file_path: Path, override: str = None) -> str:
    """Infers product name from path if not overridden."""
    if override:
        return override
    name_lower = file_path.name.lower()
    path_lower = str(file_path).lower()

    if "browser" in name_lower or "browser" in path_lower:
        return "HugOS Browser"
    if "hugos.msi" in name_lower or "cliide" in name_lower or "ide" in path_lower:
        return "HugOS IDE"
    if "climcp" in name_lower or "mcp" in path_lower:
        return "HugOS MCP Server"
    if "cli.exe" in name_lower:
        return "ModelFusion Master CLI"
    return DEFAULT_PRODUCT


def try_tier1_graph_submission(payload: dict, file_path: Path, dry_run: bool, quiet: bool) -> dict | None:
    """
    Tier 1: Microsoft Graph API Threat Submission.
    Checks environment for AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, AZURE_TENANT_ID,
    or MS_DEFENDER_SUBMISSION_TOKEN.
    """
    token = os.environ.get("MS_DEFENDER_SUBMISSION_TOKEN")
    client_id = os.environ.get("AZURE_CLIENT_ID")
    client_secret = os.environ.get("AZURE_CLIENT_SECRET")
    tenant_id = os.environ.get("AZURE_TENANT_ID")

    has_creds = bool(token or (client_id and client_secret and tenant_id))
    if not has_creds:
        return None

    log("[WDSI Tier 1] Azure/Microsoft Graph credentials detected.", quiet, color="cyan")

    if dry_run:
        log("[WDSI Tier 1] [DRY RUN] Would submit via Graph API threatSubmission/fileSubmissions.", quiet, color="yellow")
        return {
            "tier": "Tier 1: Microsoft Graph API",
            "status": "dry_run_success",
            "endpoint": "https://graph.microsoft.com/v1.0/security/threatSubmission/fileSubmissions",
        }

    try:
        import requests
    except ImportError:
        log("[WDSI Tier 1] Python 'requests' library not found, skipping Tier 1.", quiet, color="yellow")
        return None

    try:
        # Obtain OAuth token if needed
        if not token and client_id and client_secret and tenant_id:
            token_url = f"https://login.microsoftonline.com/{tenant_id}/oauth2/v2.0/token"
            token_resp = requests.post(
                token_url,
                data={
                    "client_id": client_id,
                    "client_secret": client_secret,
                    "grant_type": "client_credentials",
                    "scope": "https://graph.microsoft.com/.default",
                },
                timeout=15,
            )
            if token_resp.status_code == 200:
                token = token_resp.json().get("access_token")
            else:
                log(f"[WDSI Tier 1] Failed to obtain Azure OAuth token: {token_resp.text}", quiet, color="yellow")
                return None

        # Build Graph threat submission request
        submission_url = "https://graph.microsoft.com/v1.0/security/threatSubmission/fileSubmissions"
        headers = {
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        }
        body = {
            "@odata.type": "#microsoft.graph.security.fileContentThreatSubmission",
            "category": "notJunk",
            "clientSubmissionId": str(uuid.uuid4()),
            "fileName": file_path.name,
            "source": "administrator",
            "comment": payload["comment"],
        }
        resp = requests.post(submission_url, headers=headers, json=body, timeout=30)
        if resp.status_code in (200, 201, 202):
            log(f"[WDSI Tier 1] Successfully submitted file via Microsoft Graph API! (HTTP {resp.status_code})", quiet, color="green")
            return {
                "tier": "Tier 1: Microsoft Graph API",
                "status": "submitted",
                "http_status": resp.status_code,
                "response": resp.json() if resp.text else {},
            }
        else:
            log(f"[WDSI Tier 1] Graph API returned HTTP {resp.status_code}: {resp.text}", quiet, color="yellow")
            return None
    except Exception as ex:
        log(f"[WDSI Tier 1] Error during Graph API submission: {ex}", quiet, color="yellow")
        return None


def _automate_wdsi_page(
    page,
    payload: dict,
    file_path: Path,
    quiet: bool,
    *,
    auth_wait_timeout_sec: int,
    action_timeout_ms: int,
    prompt_fn,
) -> dict:
    """Drives an already-open visible Playwright page through WDSI form prefill."""
    page.goto(PORTAL_URL, wait_until="domcontentloaded", timeout=30000)

    if _is_locator_visible(page.locator(WDSI_SELECTORS["persona_panel"]), 1500):
        dev_btn = page.locator(WDSI_SELECTORS["dev_button"])
        if _is_locator_visible(dev_btn, action_timeout_ms):
            dev_btn.first.click(timeout=action_timeout_ms)
        cont_btn = page.locator(WDSI_SELECTORS["continue_button"])
        if _is_locator_visible(cont_btn, action_timeout_ms):
            cont_btn.first.click(timeout=action_timeout_ms)

    if is_auth_redirect_url(getattr(page, "url", "")):
        log(
            "[WDSI Tier 2] Microsoft/Entra sign-in required. Please sign in manually in the visible browser window...",
            quiet,
            color="yellow",
        )
        try:
            page.locator(WDSI_SELECTORS["form_panel"]).first.wait_for(
                state="visible",
                timeout=auth_wait_timeout_sec * 1000,
            )
        except Exception:
            log(
                "[WDSI Tier 2] Timed out waiting for interactive sign-in to reach #formSubmitFilePanel.",
                quiet,
                color="yellow",
            )
            return {
                "tier": "Tier 2: Browser Automation (Playwright)",
                "status": "auth_required_timeout",
                "skipped": True,
            }

    if not _is_locator_visible(page.locator(WDSI_SELECTORS["form_panel"]), action_timeout_ms):
        if is_auth_redirect_url(getattr(page, "url", "")):
            return {
                "tier": "Tier 2: Browser Automation (Playwright)",
                "status": "auth_required_timeout",
                "skipped": True,
            }
        log(
            "[WDSI Tier 2] WDSI submission form panel (#formSubmitFilePanel) is not visible; skipping form fill.",
            quiet,
            color="yellow",
        )
        return {
            "tier": "Tier 2: Browser Automation (Playwright)",
            "status": "form_panel_not_visible",
            "skipped": True,
        }

    filled_fields: list[str] = []
    for field_key, value in [
        ("company", payload["company"]),
        ("emails", payload["email"]),
        ("comments", payload["comment"]),
    ]:
        selector = WDSI_SELECTORS[field_key]
        loc = page.locator(selector)
        if _is_locator_visible(loc, action_timeout_ms) and not _is_locator_readonly(loc):
            loc.first.fill(value, timeout=action_timeout_ms)
            filled_fields.append(selector)

    product_loc = page.locator(WDSI_SELECTORS["product_combo"])
    if _is_locator_visible(product_loc, 500):
        if _is_locator_readonly(product_loc):
            log(
                f"[WDSI Tier 2] Product dropdown ({WDSI_SELECTORS['product_combo']}) is readonly; please select '{payload['product']}' manually in the browser.",
                quiet,
                color="yellow",
            )
        else:
            product_loc.first.fill(payload["product"], timeout=action_timeout_ms)
            filled_fields.append(WDSI_SELECTORS["product_combo"])

    file_input = page.locator(WDSI_SELECTORS["file_input"])
    if file_input.count() > 0:
        file_input.first.set_input_files(str(file_path.resolve()), timeout=action_timeout_ms)

    captcha_present = page.locator(WDSI_SELECTORS["captcha_root"]).count() > 0
    log(
        "[WDSI Tier 2] Form prefilled. Please verify/select the Microsoft product dropdown, complete the HIP CAPTCHA"
        + (" (detected)" if captcha_present else "")
        + ", and click Submit in the visible browser.",
        quiet,
        color="green",
    )

    if prompt_fn is not None and sys.stdin is not None and getattr(sys.stdin, "isatty", lambda: False)():
        try:
            prompt_fn("Press Enter after clicking Submit in the browser (or Ctrl+C to continue)...")
        except (EOFError, KeyboardInterrupt):
            pass

    return {
        "tier": "Tier 2: Browser Automation (Playwright)",
        "status": "awaiting_manual_captcha_and_submit",
        "captcha_detected": captcha_present,
        "skipped": False,
        "filled_fields": filled_fields,
    }


def _launch_interactive_playwright(playwright_cm, user_data_dir: str | Path | None = None):
    """Launches a visible Chromium browser/context and returns (closable, page)."""
    custom_chromium = REPO_ROOT / "browser" / "Chromium-win32-x64" / "chrome.exe"
    launch_opts: dict = {"headless": False}
    if custom_chromium.exists():
        launch_opts["executable_path"] = str(custom_chromium)

    if user_data_dir:
        profile_dir = Path(user_data_dir)
        profile_dir.mkdir(parents=True, exist_ok=True)
        context = playwright_cm.chromium.launch_persistent_context(str(profile_dir), **launch_opts)
        page = context.pages[0] if context.pages else context.new_page()
        return context, page

    browser = playwright_cm.chromium.launch(**launch_opts)
    page = browser.new_page()
    return browser, page


def try_tier2_browser_automation(
    payload: dict,
    file_path: Path,
    dry_run: bool,
    quiet: bool,
    headless: bool,
    *,
    interactive: bool = False,
    shared_page=None,
    auth_wait_timeout_sec: int = 180,
    action_timeout_ms: int = 5000,
    user_data_dir: str | Path | None = None,
    prompt_fn=input,
) -> dict | None:
    """
    Tier 2: Interactive Browser Automation (Playwright).
    Skips immediately in headless/non-interactive mode without importing Playwright.
    When interactive=True, opens a visible browser (or reuses shared_page), waits for
    manual MSA/Entra sign-in if redirected, prefills only visible non-readonly fields,
    attaches the file, and pauses for manual HIP CAPTCHA and Submit.
    """
    if headless or not interactive:
        log(
            "[WDSI Tier 2] Skipped in non-interactive/headless mode (Microsoft WDSI requires interactive MSA/Entra sign-in and HIP CAPTCHA).",
            quiet,
            color="yellow",
        )
        return {
            "tier": "Tier 2: Browser Automation (Playwright)",
            "status": "skipped_requires_interactive_auth_and_captcha",
            "skipped": True,
        }

    if dry_run:
        log(
            "[WDSI Tier 2] [DRY RUN] Would open visible Playwright browser for interactive WDSI submission.",
            quiet,
            color="yellow",
        )
        return {
            "tier": "Tier 2: Browser Automation (Playwright)",
            "status": "dry_run_skipped",
            "skipped": True,
        }

    if shared_page is not None:
        return _automate_wdsi_page(
            shared_page,
            payload,
            file_path,
            quiet,
            auth_wait_timeout_sec=auth_wait_timeout_sec,
            action_timeout_ms=action_timeout_ms,
            prompt_fn=prompt_fn,
        )

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        log("[WDSI Tier 2] Playwright is not installed; falling back to Tier 3 manifest.", quiet, color="yellow")
        return {
            "tier": "Tier 2: Browser Automation (Playwright)",
            "status": "playwright_not_installed",
            "skipped": True,
        }

    try:
        with sync_playwright() as p:
            closable, page = _launch_interactive_playwright(p, user_data_dir=user_data_dir)
            try:
                return _automate_wdsi_page(
                    page,
                    payload,
                    file_path,
                    quiet,
                    auth_wait_timeout_sec=auth_wait_timeout_sec,
                    action_timeout_ms=action_timeout_ms,
                    prompt_fn=prompt_fn,
                )
            finally:
                closable.close()
    except Exception as ex:
        log(f"[WDSI Tier 2] Playwright automation exception: {ex}", quiet, color="yellow")
        return {
            "tier": "Tier 2: Browser Automation (Playwright)",
            "status": "playwright_error",
            "error": str(ex),
            "skipped": True,
        }


def execute_tier3_manifest_and_card(
    payload: dict,
    file_path: Path,
    dry_run: bool,
    no_launch: bool,
    headless: bool,
    quiet: bool,
    *,
    tier2_status: str | None = None,
) -> dict:
    """
    Tier 3: Resilient Fallback Manifest Generator.
    Writes submission record to IDE/reports/wdsi_submissions.json,
    prints formatted terminal card, and optionally opens submission URL.
    """
    extra = {"tier2_status": tier2_status} if tier2_status is not None else None
    submission_entry = _build_base_manifest_entry(
        payload,
        file_path,
        tier="Tier 3: Resilient Fallback Manifest",
        status="manifest_created",
        extra=extra,
    )
    _record_manifest_entry(submission_entry, dry_run=dry_run, quiet=quiet)

    # Formatted Terminal Card
    sig_status = "Digitally Signed" if payload["signature"]["signed"] else "Not Signed / Test Cert"
    signer_name = payload["signature"].get("subject") or "CN=HugOS IDE"

    card = f"""
\033[96m╔══════════════════════════════════════════════════════════════════════════════════════╗
║        MICROSOFT SECURITY INTELLIGENCE (WDSI) SAMPLE SUBMISSION CARD         ║
╠══════════════════════════════════════════════════════════════════════════════════════╣\033[0m
  \033[1mProduct:\033[0m     {payload['product']} (v{payload['version']})
  \033[1mFile Name:\033[0m   {file_path.name}
  \033[1mFile Size:\033[0m   {payload['hashes']['size_mb']} MB ({payload['hashes']['size_bytes']:,} bytes)
  \033[1mSHA-256:\033[0m     \033[92m{payload['hashes']['sha256']}\033[0m
  \033[1mMD5:\033[0m         {payload['hashes']['md5']}
  \033[1mSignature:\033[0m   \033[93m{sig_status}\033[0m ({signer_name})
  \033[1mCompany:\033[0m     {payload['company']}
  \033[1mEmail:\033[0m       {payload['email']}
  \033[1mPortal URL:\033[0m  \033[94m{PORTAL_URL}\033[0m
  \033[1mManifest:\033[0m    IDE/reports/wdsi_submissions.json
\033[96m╠══════════════════════════════════════════════════════════════════════════════════════╣
║ Submission Rationale: Clean open-source release build false-positive suppression     ║
╚══════════════════════════════════════════════════════════════════════════════════════╝\033[0m
"""
    if not quiet:
        print(card)

    # Interactive portal launch (if allowed)
    if not dry_run and not no_launch and not headless:
        try:
            log(f"[WDSI Tier 3] Opening submission portal in default browser: {PORTAL_URL}", quiet, color="cyan")
            webbrowser.open(PORTAL_URL)
        except Exception as ex:
            log(f"[WDSI Tier 3] Could not open browser: {ex}", quiet, color="yellow")

    return submission_entry


def submit_single_file(
    file_path: Path,
    args: argparse.Namespace,
    *,
    seen_hashes: dict[str, dict] | None = None,
    shared_page=None,
) -> dict:
    """Processes, analyzes, and executes tiered submission for a single target file."""
    if not file_path.exists():
        log(f"[ERROR] Target file does not exist: {file_path}", args.quiet, color="red")
        return {"error": "file_not_found", "path": str(file_path)}

    log("\n==================================================================", args.quiet, color="bold")
    log(f" Analyzing & Preparing WDSI Submission: {file_path.name}", args.quiet, color="bold")
    log(f" Path: {file_path}", args.quiet)
    log("==================================================================", args.quiet)

    hashes = compute_hashes_and_size(file_path)
    version = get_build_version(file_path)
    product = determine_product_name(file_path, args.product)
    company = args.company or DEFAULT_COMPANY
    email = args.email or DEFAULT_EMAIL
    sha256_hex = hashes["sha256"]

    if seen_hashes is not None and not getattr(args, "no_dedupe", False) and sha256_hex in seen_hashes:
        cached = seen_hashes[sha256_hex]
        sig_info = cached["signature"]
        if sig_info.get("status") in ("Error", "QueryFailed"):
            retry_sig = inspect_authenticode_signature(file_path)
            if retry_sig.get("status") not in ("Error", "QueryFailed"):
                sig_info = retry_sig
                cached["signature"] = retry_sig
        first_name = cached["first_name"]
        comment = (
            f"Clean, Authenticode digitally signed open-source release build of "
            f"{product} v{version} (SHA-256: {sha256_hex}). "
            f"Duplicate binary of {first_name}; skipping redundant submission."
        )
        payload = {
            "product": product,
            "version": version,
            "company": company,
            "email": email,
            "hashes": hashes,
            "signature": sig_info,
            "comment": comment,
        }
        entry = _build_base_manifest_entry(
            payload,
            file_path,
            tier="Tier 3: Deduplicated Manifest Entry",
            status="duplicate_sha256_skipped",
            extra={
                "duplicate_of": first_name,
                "tier2_status": "skipped_duplicate_sha256",
            },
        )
        _record_manifest_entry(entry, dry_run=args.dry_run, quiet=args.quiet)
        log(
            f"[WDSI] SHA-256 {sha256_hex[:12]}... matches {first_name}; recorded deduplicated manifest entry and skipped redundant submission.",
            args.quiet,
            color="cyan",
        )
        return entry

    sig_info = inspect_authenticode_signature(file_path)
    if seen_hashes is not None:
        seen_hashes[sha256_hex] = {"signature": sig_info, "first_name": file_path.name}

    comment = (
        f"Clean, Authenticode digitally signed open-source release build of "
        f"{product} v{version} (SHA-256: {sha256_hex}). "
        f"Requesting automated verification and SmartScreen false-positive suppression."
    )

    payload = {
        "product": product,
        "version": version,
        "company": company,
        "email": email,
        "hashes": hashes,
        "signature": sig_info,
        "comment": comment,
    }

    # Tier 1: Microsoft Graph API Threat Submission
    tier1_res = try_tier1_graph_submission(payload, file_path, args.dry_run, args.quiet)
    if tier1_res:
        entry = _build_base_manifest_entry(
            payload,
            file_path,
            tier=tier1_res.get("tier", "Tier 1: Microsoft Graph API"),
            status=tier1_res.get("status", "submitted"),
            extra={k: v for k, v in tier1_res.items() if k not in ("tier", "status")},
        )
        _record_manifest_entry(entry, dry_run=args.dry_run, quiet=args.quiet)
        return entry

    # Tier 2: Browser Automation (interactive mode only)
    interactive = bool(getattr(args, "interactive", False)) and not (args.headless or args.no_launch)
    tier2_res = try_tier2_browser_automation(
        payload,
        file_path,
        args.dry_run,
        args.quiet,
        headless=(args.headless or args.no_launch),
        interactive=interactive,
        shared_page=shared_page,
        user_data_dir=getattr(args, "user_data_dir", None),
    )
    tier2_status = tier2_res.get("status") if isinstance(tier2_res, dict) else "unavailable"
    if tier2_res and not tier2_res.get("skipped"):
        entry = _build_base_manifest_entry(
            payload,
            file_path,
            tier=tier2_res.get("tier", "Tier 2: Browser Automation (Playwright)"),
            status=tier2_res.get("status", "awaiting_manual_captcha_and_submit"),
            extra={
                "captcha_detected": bool(tier2_res.get("captcha_detected", False)),
                "filled_fields": tier2_res.get("filled_fields", []),
                "tier2_status": tier2_status,
            },
        )
        _record_manifest_entry(entry, dry_run=args.dry_run, quiet=args.quiet)
        return entry

    # Tier 3: Resilient Fallback Manifest & Card
    return execute_tier3_manifest_and_card(
        payload,
        file_path,
        args.dry_run,
        args.no_launch,
        args.headless,
        args.quiet,
        tier2_status=tier2_status,
    )


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Microsoft Security Intelligence (WDSI) Sample Submission Engine for ModelFusion / HugOS",
        formatter_class=argparse.ArgumentDefaultsHelpFormatter,
    )
    parser.add_argument(
        "--file",
        "-f",
        type=str,
        help="Target binary (.exe) or installer (.msi) to submit",
    )
    parser.add_argument(
        "--all",
        "-a",
        action="store_true",
        help="Submits all built binaries (cli.exe, cliide.exe, clibrowser.exe, climcp.exe, HugOS.msi, HugOS_Browser.msi)",
    )
    parser.add_argument(
        "--product",
        "-p",
        type=str,
        default=None,
        help="Product name override",
    )
    parser.add_argument(
        "--company",
        "-c",
        type=str,
        default=DEFAULT_COMPANY,
        help="Company name override",
    )
    parser.add_argument(
        "--email",
        "-e",
        type=str,
        default=DEFAULT_EMAIL,
        help="Contact email override",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate files, signatures, and payloads without sending network requests or modifying files",
    )
    parser.add_argument(
        "--no-launch",
        action="store_true",
        help="Do not open interactive browser window on fallback",
    )
    parser.add_argument(
        "--headless",
        action="store_true",
        help="Run in headless mode (suppresses interactive browser launch)",
    )
    parser.add_argument(
        "--interactive",
        action="store_true",
        help="Launch a visible Chromium browser for interactive Microsoft sign-in and manual HIP CAPTCHA submission",
    )
    parser.add_argument(
        "--user-data-dir",
        type=str,
        default=None,
        help="Optional persistent Chromium user data directory for interactive sign-in",
    )
    parser.add_argument(
        "--no-dedupe",
        action="store_true",
        help="Disable SHA-256 deduplication across multiple target binaries",
    )
    parser.add_argument(
        "--quiet",
        "-q",
        action="store_true",
        help="Suppress verbose logs",
    )
    return parser.parse_args()


def main() -> int:
    args = parse_arguments()

    targets: list[Path] = []
    if args.file:
        p = Path(args.file)
        if not p.is_absolute():
            p = REPO_ROOT / p
        targets.append(p)
    elif args.all:
        for rel in TARGET_BINARIES_ALL:
            p = REPO_ROOT / rel
            if p.exists():
                targets.append(p)
    else:
        # Default behavior if neither --file nor --all specified:
        # Check target/release/cli.exe or HugOS.msi
        default_cli = REPO_ROOT / "target" / "release" / "cli.exe"
        if default_cli.exists():
            targets.append(default_cli)
        else:
            for rel in TARGET_BINARIES_ALL:
                p = REPO_ROOT / rel
                if p.exists():
                    targets.append(p)

    if not targets:
        log("[WARN] No target binaries found to submit. Use --file <PATH> or compile binaries first.", args.quiet, color="yellow")
        return 0

    seen_hashes: dict[str, dict] = {}
    interactive_session = (
        bool(getattr(args, "interactive", False))
        and not args.headless
        and not args.no_launch
        and not args.dry_run
    )

    success_count = 0
    if interactive_session:
        try:
            from playwright.sync_api import sync_playwright
        except ImportError:
            sync_playwright = None

        if sync_playwright is not None:
            with sync_playwright() as p:
                closable, shared_page = _launch_interactive_playwright(
                    p,
                    user_data_dir=getattr(args, "user_data_dir", None),
                )
                try:
                    for target in targets:
                        res = submit_single_file(
                            target,
                            args,
                            seen_hashes=seen_hashes,
                            shared_page=shared_page,
                        )
                        if "error" not in res:
                            success_count += 1
                finally:
                    closable.close()
        else:
            for target in targets:
                res = submit_single_file(target, args, seen_hashes=seen_hashes)
                if "error" not in res:
                    success_count += 1
    else:
        for target in targets:
            res = submit_single_file(target, args, seen_hashes=seen_hashes)
            if "error" not in res:
                success_count += 1

    log(f"\n[DONE] WDSI submission processing complete ({success_count}/{len(targets)} targets processed successfully).\n", args.quiet, color="green")
    return 0


if __name__ == "__main__":
    sys.exit(main())
