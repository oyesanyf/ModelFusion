//! Live Chrome DevTools Protocol (CDP) controller for interactive HackerOne workflows.
//!
//! Strict Safety & HITL Invariants:
//! - Loopback CDP only (`127.0.0.1` / `localhost`).
//! - Strict `https://hackerone.com/...` URL allowlist.
//! - NEVER bypasses Cloudflare Turnstile, hCaptcha, reCAPTCHA, 2FA, or login prompts;
//!   detects them and immediately pauses with `hitl_paused = true`.
//! - NEVER clicks `Submit Report` automatically.

use super::cdp_client::{CdpClient, TargetInfo};
use super::vision_grounding::{
    is_blocked_vision_click_target, VisionGroundingEngine, VisionPageAnalysis,
};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use std::time::Duration;

#[derive(Debug, Clone, Default)]
pub struct HackerOneCdpOptions {
    pub target_url: String,
    pub action: String,
    pub program_handle: String,
    pub cdp_port: u16,
    pub auto_launch_browser: bool,
    pub fill_draft_fields: bool,
    pub staged_draft_json: Option<serde_json::Value>,
    pub screenshot_path: Option<PathBuf>,
    pub use_vision: bool,
    pub vision_model: Option<String>,
    pub vision_target: Option<String>,
    pub execute_vision_click: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HackerOneCdpReport {
    pub connected: bool,
    pub browser_launched: bool,
    pub cdp_port: u16,
    pub cdp_endpoint: String,
    pub target_url: String,
    pub current_url: String,
    pub page_title: String,
    pub status: String,
    pub hitl_paused: bool,
    pub pause_reason: Option<String>,
    pub challenge_type: Option<String>,
    pub authenticated: bool,
    pub inbox_counts: serde_json::Value,
    pub visible_reports: Vec<serde_json::Value>,
    pub scope_items: Vec<serde_json::Value>,
    pub form_fields_detected: Vec<String>,
    pub draft_fields_filled: Vec<String>,
    pub screenshot_path: Option<String>,
    pub vision_analysis: Option<VisionPageAnalysis>,
    pub vision_click_executed: Option<serde_json::Value>,
    pub message: String,
}

impl HackerOneCdpReport {
    fn unavailable(port: u16, target_url: &str, reason: impl Into<String>) -> Self {
        let msg = reason.into();
        Self {
            connected: false,
            browser_launched: false,
            cdp_port: port,
            cdp_endpoint: format!("http://127.0.0.1:{}", port),
            target_url: target_url.to_string(),
            current_url: String::new(),
            page_title: String::new(),
            status: "cdp_unavailable".to_string(),
            hitl_paused: false,
            pause_reason: None,
            challenge_type: None,
            authenticated: false,
            inbox_counts: serde_json::json!({}),
            visible_reports: Vec::new(),
            scope_items: Vec::new(),
            form_fields_detected: Vec::new(),
            draft_fields_filled: Vec::new(),
            screenshot_path: None,
            vision_analysis: None,
            vision_click_executed: None,
            message: msg,
        }
    }
}

/// Strictly validates that `url` is an `https://hackerone.com/...` or `https://www.hackerone.com/...`
/// URL with no whitespace or control characters.
pub fn validate_hackerone_url(url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("HackerOne URL cannot be empty".to_string());
    }
    if trimmed != url && url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("HackerOne URL must not contain whitespace or control characters".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("HackerOne URL must not contain whitespace or control characters".to_string());
    }
    let lower = trimmed.to_ascii_lowercase();
    let allowed = lower == "https://hackerone.com"
        || lower == "https://www.hackerone.com"
        || lower.starts_with("https://hackerone.com/")
        || lower.starts_with("https://www.hackerone.com/");
    if !allowed {
        return Err(format!(
            "Rejected URL '{}': strict allowlist permits only https://hackerone.com/... URLs",
            trimmed
        ));
    }
    Ok(())
}

/// Discovers a local Chromium-based browser binary suitable for visible CDP automation.
pub fn discover_chromium_binary() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("HUGOS_CDP_BROWSER") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return Some(p);
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(&local_app);
        candidates.push(base.join("HugOS Browser").join("HugOS Browser.exe"));
        candidates
            .push(base.join("Programs").join("HugOS Browser").join("HugOS Browser.exe"));
        candidates
            .push(base.join("Google").join("Chrome").join("Application").join("chrome.exe"));
        candidates
            .push(base.join("Microsoft").join("Edge").join("Application").join("msedge.exe"));
    }

    candidates.push(PathBuf::from(
        r"d:\harfile\ModelFusion\browser\dist\win-unpacked\HugOS Browser.exe",
    ));
    candidates.push(PathBuf::from(
        r"c:\harfile\ModelFusion\browser\dist\win-unpacked\HugOS Browser.exe",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    ));
    candidates.push(PathBuf::from(
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    ));

    candidates.into_iter().find(|p| p.is_file())
}

fn resolve_cdp_profile_dir() -> PathBuf {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        if !local_app.trim().is_empty() {
            return PathBuf::from(local_app)
                .join("HugOS IDE")
                .join("browser-profiles")
                .join("hackerone-cdp");
        }
    }
    PathBuf::from(".hugos-cdp-profile")
}

fn default_screenshot_path() -> PathBuf {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        if !local_app.trim().is_empty() {
            return PathBuf::from(local_app)
                .join("HugOS IDE")
                .join("reports")
                .join("hackerone_cdp_latest.png");
        }
    }
    PathBuf::from("hackerone_cdp_latest.png")
}

/// Attaches to an already-running loopback CDP browser on `port`, or (when `auto_launch` is true)
/// spawns a visible Chromium window with `--remote-debugging-port=<port>` and a persistent profile.
pub async fn ensure_cdp_browser(
    port: u16,
    initial_url: &str,
    auto_launch: bool,
) -> Result<(CdpClient, bool), String> {
    let client = CdpClient::new("127.0.0.1", port);
    if client.is_available().await {
        return Ok((client, false));
    }

    if !auto_launch {
        return Err(format!(
            "No CDP browser listening on 127.0.0.1:{} and auto_launch_browser is false",
            port
        ));
    }

    validate_hackerone_url(initial_url)?;
    let browser_exe = discover_chromium_binary().ok_or_else(|| {
        "No Chromium browser binary found (checked HUGOS_CDP_BROWSER, HugOS Browser, Chrome, Edge)"
            .to_string()
    })?;

    let profile_dir = resolve_cdp_profile_dir();
    let _ = std::fs::create_dir_all(&profile_dir);

    let mut cmd = std::process::Command::new(&browser_exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.arg(format!("--remote-debugging-port={}", port))
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--new-window")
        .arg(initial_url)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());

    cmd.spawn()
        .map_err(|e| format!("Failed to launch CDP browser {}: {}", browser_exe.display(), e))?;

    for _ in 0..24 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if client.is_available().await {
            return Ok((client, true));
        }
    }

    Err(format!(
        "Launched {} on port {}, but CDP endpoint did not become ready within 12s",
        browser_exe.display(),
        port
    ))
}

fn resolve_general_cdp_profile_dir() -> PathBuf {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        if !local_app.trim().is_empty() {
            return PathBuf::from(local_app)
                .join("HugOS IDE")
                .join("browser-profiles")
                .join("general-cdp");
        }
    }
    PathBuf::from(".hugos-general-cdp-profile")
}

fn is_obfuscated_imds_host(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() {
        return false;
    }
    // Single decimal or hex integer IPv4 (e.g., 2852039166 == 169.254.169.254, 0xa9fea9fe)
    if let Ok(num) = if let Some(hex) = h.strip_prefix("0x") {
        u32::from_str_radix(hex, 16)
    } else if h.chars().all(|c| c.is_ascii_digit()) {
        h.parse::<u32>()
    } else {
        Err(h.parse::<u32>().unwrap_err())
    } {
        let ip = std::net::Ipv4Addr::from(num);
        let o = ip.octets();
        return (o[0] == 169 && o[1] == 254)
            || o == [100, 100, 100, 200]
            || ip.is_unspecified();
    }
    // Partial/octal/hex dotted IPv4 targeting link-local IMDS or Alibaba IMDS
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() >= 2 && parts.len() <= 4 && parts.iter().all(|p| !p.is_empty()) {
        let all_num = parts.iter().all(|p| {
            (p.starts_with("0x") && p.len() > 2 && p[2..].chars().all(|c| c.is_ascii_hexdigit()))
                || p.chars().all(|c| c.is_ascii_digit())
        });
        if all_num {
            let has_octal_or_hex = parts
                .iter()
                .any(|p| p.starts_with("0x") || (p.len() > 1 && p.starts_with('0')));
            if has_octal_or_hex || parts.len() < 4 {
                let first_val = if let Some(hex) = parts[0].strip_prefix("0x") {
                    u32::from_str_radix(hex, 16).ok()
                } else if parts[0].starts_with('0') && parts[0].len() > 1 {
                    u32::from_str_radix(&parts[0][1..], 8).ok()
                } else {
                    parts[0].parse::<u32>().ok()
                };
                if matches!(first_val, Some(169) | Some(100) | Some(0)) {
                    return true;
                }
            }
        }
    }
    false
}

/// Validates a general HugOS Browser URL (`http://` / `https://` only).
/// Explicitly permits loopback (`127.0.0.1`, `localhost`, `[::1]`) for local dev and regression tests,
/// while blocking unsafe schemes (`file://`, `javascript:`, `vbscript:`, `data:`, `chrome://`, `about:`)
/// and cloud IMDS / metadata SSRF endpoints (`169.254.0.0/16`, `metadata.google.internal`, `100.100.100.200`,
/// `metadata.azure`, IPv6 link-local `fe80::/10`, unspecified `0.0.0.0` / `::`).
pub fn validate_general_browser_url(url: &str) -> Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Err("Browser URL cannot be empty".to_string());
    }
    if trimmed.len() > 4096
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(
            "Browser URL must not contain whitespace, backslashes, or control characters"
                .to_string(),
        );
    }

    let lower = trimmed.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(format!(
            "Rejected URL '{}': only http:// and https:// URLs are permitted",
            trimmed
        ));
    }

    if let Some(reason) = super::agent::SafetyClassifier::is_unsafe_url(trimmed) {
        return Err(format!(
            "Blocked unsafe browser URL ({}): '{}'",
            reason, trimmed
        ));
    }

    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|e| format!("Invalid browser URL '{}': {}", trimmed, e))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!(
            "Rejected scheme '{}' in URL '{}': only http and https are allowed",
            parsed.scheme(),
            trimmed
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Browser URL must not contain embedded userinfo credentials".to_string());
    }

    let host_raw = parsed
        .host_str()
        .ok_or_else(|| format!("Browser URL '{}' is missing a valid host", trimmed))?;
    let host_clean = host_raw
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host_clean.is_empty() || host_clean.contains('%') {
        return Err(format!("Invalid host in browser URL '{}'", trimmed));
    }

    // Explicitly permit loopback for local dev & regression tests
    let is_loopback = host_clean == "localhost"
        || host_clean
            .parse::<std::net::Ipv4Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
        || host_clean
            .parse::<std::net::Ipv6Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false);
    if is_loopback {
        return Ok(trimmed.to_string());
    }

    if matches!(host_clean.as_str(), "metadata" | "instance-data")
        || host_clean.starts_with("metadata.")
        || host_clean.contains("metadata.azure")
        || host_clean.ends_with(".internal")
        || is_obfuscated_imds_host(&host_clean)
    {
        return Err(format!(
            "Blocked metadata/IMDS host '{}' in browser URL",
            host_raw
        ));
    }

    if let Ok(v4) = host_clean.parse::<std::net::Ipv4Addr>() {
        let o = v4.octets();
        if (o[0] == 169 && o[1] == 254)
            || o == [100, 100, 100, 200]
            || v4.is_unspecified()
        {
            return Err(format!(
                "Blocked IMDS/link-local/unspecified IPv4 '{}' in browser URL",
                v4
            ));
        }
    } else if let Ok(v6) = host_clean.parse::<std::net::Ipv6Addr>() {
        if let Some(mapped) = v6.to_ipv4_mapped() {
            let o = mapped.octets();
            if (o[0] == 169 && o[1] == 254)
                || o == [100, 100, 100, 200]
                || mapped.is_unspecified()
            {
                return Err(format!(
                    "Blocked IPv4-mapped IMDS address '{}' in browser URL",
                    v6
                ));
            }
        }
        let segs = v6.segments();
        let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
        let is_ipv4_compat_imds = segs[0..6] == [0, 0, 0, 0, 0, 0]
            && ((segs[6] == 0xa9fe) || (segs[6] == 0x6464 && segs[7] == 0x64c8));
        let is_nat64_imds = segs[0] == 0x0064
            && segs[1] == 0xff9b
            && (segs[6] == 0xa9fe || (segs[6] == 0x6464 && segs[7] == 0x64c8));
        if v6.is_unspecified() || is_link_local || is_ipv4_compat_imds || is_nat64_imds {
            return Err(format!(
                "Blocked link-local/IMDS/unspecified IPv6 '{}' in browser URL",
                v6
            ));
        }
    }

    Ok(trimmed.to_string())
}

/// Attaches to an already-running loopback CDP browser on `cdp_port`, or (when `auto_launch` is true)
/// spawns a visible HugOS Browser / Chromium window with `--remote-debugging-port=<cdp_port>`.
/// Unlike `ensure_cdp_browser` (which remains strictly HackerOne-scoped), this general launcher
/// accepts any validated `http://` or `https://` URL including explicit loopback targets
/// (`127.0.0.1`, `localhost`, `[::1]`) while blocking IMDS and unsafe schemes.
pub async fn ensure_general_cdp_browser(
    initial_url: Option<&str>,
    cdp_port: u16,
    auto_launch: bool,
) -> Result<(CdpClient, bool), String> {
    let port = if cdp_port == 0 { 9222 } else { cdp_port };
    let validated_url = match initial_url.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => Some(validate_general_browser_url(raw)?),
        None => None,
    };

    let client = CdpClient::new("127.0.0.1", port);
    if client.is_available().await {
        return Ok((client, false));
    }

    if !auto_launch {
        return Err(format!(
            "No CDP browser listening on 127.0.0.1:{} and auto_launch is false",
            port
        ));
    }

    let browser_exe = discover_chromium_binary().ok_or_else(|| {
        "No Chromium browser binary found (checked HUGOS_CDP_BROWSER, HugOS Browser, Chrome, Edge)"
            .to_string()
    })?;

    let profile_dir = resolve_general_cdp_profile_dir();
    let _ = std::fs::create_dir_all(&profile_dir);

    let launch_target = validated_url.as_deref().unwrap_or("about:blank");
    let mut cmd = std::process::Command::new(&browser_exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    cmd.arg(format!("--remote-debugging-port={}", port))
        .arg(format!("--user-data-dir={}", profile_dir.display()))
        .arg("--no-first-run")
        .arg("--no-default-browser-check")
        .arg("--new-window")
        .arg(launch_target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());

    cmd.spawn()
        .map_err(|e| format!("Failed to launch CDP browser {}: {}", browser_exe.display(), e))?;

    for _ in 0..24 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if client.is_available().await {
            return Ok((client, true));
        }
    }

    Err(format!(
        "Launched {} on port {}, but CDP endpoint did not become ready within 12s",
        browser_exe.display(),
        port
    ))
}

/// Pure classifier for Cloudflare Turnstile, hCaptcha, reCAPTCHA, 2FA, and login prompts.
/// Returns `(hitl_paused, challenge_type, pause_reason)`.
pub fn classify_hackerone_page_state(
    url: &str,
    title: &str,
    html_or_text: &str,
) -> (bool, Option<String>, Option<String>) {
    let url_l = url.to_ascii_lowercase();
    let title_l = title.to_ascii_lowercase();
    let body_l = html_or_text.to_ascii_lowercase();

    if body_l.contains("challenges.cloudflare.com")
        || body_l.contains("cf-turnstile")
        || body_l.contains("cf-challenge")
        || body_l.contains("verify you are human")
        || body_l.contains("checking your browser")
        || title_l.contains("just a moment")
    {
        return (
            true,
            Some("Cloudflare Turnstile".to_string()),
            Some("Cloudflare Turnstile / browser verification detected. Complete manually in the visible browser window — never bypass.".to_string()),
        );
    }

    if body_l.contains("hcaptcha.com") || body_l.contains("h-captcha") {
        return (
            true,
            Some("hCaptcha".to_string()),
            Some("hCaptcha verification detected. Complete manually in the visible browser window — never bypass.".to_string()),
        );
    }

    if body_l.contains("g-recaptcha")
        || body_l.contains("recaptcha/api")
        || body_l.contains("g-recaptcha-response")
    {
        return (
            true,
            Some("reCAPTCHA".to_string()),
            Some("reCAPTCHA verification detected. Complete manually in the visible browser window — never bypass.".to_string()),
        );
    }

    if body_l.contains("two-factor")
        || body_l.contains("two factor")
        || body_l.contains("authenticator")
        || body_l.contains("6-digit")
        || body_l.contains("verification code")
        || url_l.contains("/users/two_factor")
    {
        return (
            true,
            Some("2FA Verification".to_string()),
            Some("Two-factor authentication prompt detected. Enter your 2FA code in the visible browser window — never bypass.".to_string()),
        );
    }

    if url_l.contains("/users/sign_in")
        || body_l.contains("action=\"/users/sign_in\"")
        || body_l.contains("input[type=\"password\"]")
        || body_l.contains("type=\"password\"")
        || body_l.contains("sign in to hackerone")
        || title_l.contains("sign in")
    {
        return (
            true,
            Some("HackerOne Login".to_string()),
            Some("HackerOne login prompt detected. Sign in manually in the visible browser window — never bypass.".to_string()),
        );
    }

    (false, None, None)
}

fn decode_base64_bytes(input: &str) -> Result<Vec<u8>, String> {
    fn val(b: u8) -> Option<u8> {
        match b {
            b'A'..=b'Z' => Some(b - b'A'),
            b'a'..=b'z' => Some(b - b'a' + 26),
            b'0'..=b'9' => Some(b - b'0' + 52),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    }

    let cleaned: Vec<u8> = input
        .bytes()
        .filter(|b| !b.is_ascii_whitespace())
        .collect();
    if cleaned.len() % 4 != 0 {
        return Err("Invalid base64 length".to_string());
    }

    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Invalid base64 char".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Invalid base64 char".to_string())?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        let c = if pad2 {
            0
        } else {
            val(chunk[2]).ok_or_else(|| "Invalid base64 char".to_string())?
        };
        let d = if pad3 {
            0
        } else {
            val(chunk[3]).ok_or_else(|| "Invalid base64 char".to_string())?
        };

        out.push((a << 2) | (b >> 4));
        if !pad2 {
            out.push((b << 4) | (c >> 2));
        }
        if !pad3 {
            out.push((c << 6) | d);
        }
    }
    Ok(out)
}

async fn select_or_create_hackerone_target(
    cdp: &CdpClient,
    target_url: &str,
) -> Result<TargetInfo, String> {
    let targets = cdp.list_targets().await?;
    let existing = targets.into_iter().find(|t| {
        if t.target_type != "page" {
            return false;
        }
        let lower = t.url.to_ascii_lowercase();
        lower.starts_with("https://hackerone.com")
            || lower.starts_with("https://www.hackerone.com")
    });

    if let Some(mut tab) = existing {
        let _ = cdp.activate_target(&tab.id).await;
        let same_target = if target_url.contains('?') {
            tab.url.trim_end_matches('/') == target_url.trim_end_matches('/')
        } else {
            let tab_base = tab.url.split('?').next().unwrap_or(&tab.url).trim_end_matches('/');
            let want_base = target_url.trim_end_matches('/');
            tab_base.eq_ignore_ascii_case(want_base)
        };
        if !same_target {
            cdp.navigate(&tab, target_url).await?;
            tab.url = target_url.to_string();
        }
        return Ok(tab);
    }

    let tab = cdp.create_target(target_url).await?;
    let _ = cdp.activate_target(&tab.id).await;
    Ok(tab)
}

async fn wait_for_page_ready(cdp: &CdpClient, target: &TargetInfo) {
    let probe_js = r#"(() => {
        const rs = document.readyState || '';
        const len = (document.body && document.body.innerText) ? document.body.innerText.trim().length : 0;
        const hasContent = Boolean(
            document.querySelector('a[href*="/reports/"], input[type="password"], iframe[src*="challenges.cloudflare.com"], .cf-turnstile, table tbody tr, textarea[name*="vulnerability_information"]')
        );
        return { readyState: rs, bodyLen: len, hasContent };
    })()"#;

    for _ in 0..14 {
        if let Ok(res) = cdp.evaluate(target, probe_js).await {
            let val = res.get("value").unwrap_or(&res);
            let rs = val
                .get("readyState")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let len = val.get("bodyLen").and_then(|v| v.as_u64()).unwrap_or(0);
            let has_content = val
                .get("hasContent")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);
            if rs == "complete" && (has_content || len > 350) {
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

/// Runs the live HackerOne CDP grounding/extraction/HITL-gating workflow.
pub async fn run_live_hackerone_cdp_workflow(
    opts: HackerOneCdpOptions,
) -> Result<HackerOneCdpReport, String> {
    validate_hackerone_url(&opts.target_url)?;
    let port = if opts.cdp_port == 0 { 9222 } else { opts.cdp_port };

    let (cdp, browser_launched) =
        match ensure_cdp_browser(port, &opts.target_url, opts.auto_launch_browser).await {
            Ok(pair) => pair,
            Err(reason) => {
                return Ok(HackerOneCdpReport::unavailable(port, &opts.target_url, reason));
            }
        };

    let target = select_or_create_hackerone_target(&cdp, &opts.target_url).await?;
    wait_for_page_ready(&cdp, &target).await;

    let extract_js = r#"(() => {
        const url = window.location.href || '';
        const title = document.title || '';
        const bodyText = (document.body && document.body.innerText) ? document.body.innerText : '';
        const html = (document.documentElement && document.documentElement.innerHTML) ? document.documentElement.innerHTML.slice(0, 60000) : '';

        const hasTurnstileDom = Boolean(document.querySelector('iframe[src*="challenges.cloudflare.com"], .cf-turnstile, #cf-challenge-running'));
        const hasHcaptchaDom = Boolean(document.querySelector('iframe[src*="hcaptcha.com"], .h-captcha'));
        const hasRecaptchaDom = Boolean(document.querySelector('iframe[src*="recaptcha"], .g-recaptcha, textarea[name="g-recaptcha-response"]'));
        const hasPasswordDom = Boolean(document.querySelector('input[type="password"], form[action*="/users/sign_in"]'));
        const hasTwoFaDom = Boolean(document.querySelector('input[name*="otp"], input[name*="two_factor"], form[action*="two_factor"]'));

        // Inbox counts & visible report rows (/bugs)
        const inboxCounts = {};
        document.querySelectorAll('a, button, [role="tab"], li').forEach(el => {
            const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (!t || t.length > 60) return;
            for (const label of ['Open', 'Needs more information', 'Pending bounty', 'Triaged', 'Resolved']) {
                const m = t.match(new RegExp('^' + label + '\\s*\\(?(\\d+)\\)?$', 'i'));
                if (m) inboxCounts[label] = Number(m[1]);
            }
        });

        const visibleReports = [];
        const seenReportKeys = new Set();
        document.querySelectorAll('a[href*="/reports/"]').forEach(a => {
            if (visibleReports.length >= 25) return;
            const href = a.getAttribute('href') || '';
            const idMatch = href.match(/\/reports\/(\d+)/);
            if (!idMatch) return;
            const id = idMatch[1];
            if (seenReportKeys.has(id)) return;
            seenReportKeys.add(id);
            const row = a.closest('tr, li, article, [data-testid*="report"], .spec-report-item') || a.parentElement;
            const rowText = row ? (row.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 240) : '';
            const titleText = (a.innerText || '').replace(/\s+/g, ' ').trim();
            visibleReports.push({
                id,
                url: href.startsWith('http') ? href : ('https://hackerone.com' + href),
                title: titleText || rowText,
                row_summary: rowText
            });
        });
        if (visibleReports.length < 25) {
            for (const m of bodyText.matchAll(/#(\d{6,8})\s+([^\n]{8,180})/g)) {
                if (visibleReports.length >= 25) break;
                const id = m[1];
                if (seenReportKeys.has(id)) continue;
                seenReportKeys.add(id);
                visibleReports.push({
                    id,
                    url: 'https://hackerone.com/reports/' + id,
                    title: ('#' + id + ' ' + m[2]).trim(),
                    row_summary: m[2].trim()
                });
            }
        }

        // Scope items (/<handle>)
        const scopeItems = [];
        const seenScope = new Set();
        document.querySelectorAll('table tbody tr, [data-testid*="scope"] li, .spec-scope-asset, .asset-identifier').forEach(el => {
            if (scopeItems.length >= 30) return;
            const txt = (el.innerText || '').replace(/\s+/g, ' ').trim();
            if (!txt || txt.length > 220 || seenScope.has(txt)) return;
            if (/\./.test(txt) || /api|app|ios|android|cidr|source|executable/i.test(txt)) {
                seenScope.add(txt);
                scopeItems.push({ summary: txt });
            }
        });

        // New-report form fields (/reports/new)
        const formFields = [];
        const fieldChecks = [
            ['title', 'input[name*="title"], input[id*="title"], input[placeholder*="Title" i]'],
            ['vulnerability_information', 'textarea[name*="vulnerability_information"], textarea[id*="vulnerability_information"], textarea[name*="description"]'],
            ['impact', 'textarea[name*="impact"], textarea[id*="impact"]'],
            ['weakness', '[name*="weakness"], [id*="weakness"], [data-testid*="weakness"]'],
            ['severity', '[name*="severity"], [id*="severity"], [data-testid*="severity"]'],
            ['create_draft_button', 'button, input[type="submit"]']
        ];
        for (const [name, sel] of fieldChecks) {
            if (name === 'create_draft_button') {
                const btns = Array.from(document.querySelectorAll(sel));
                if (btns.some(b => /create\s+draft|save\s+draft/i.test((b.innerText || b.value || '').trim()))) {
                    formFields.push('create_draft_button');
                }
                if (btns.some(b => /submit\s+report/i.test((b.innerText || b.value || '').trim()))) {
                    formFields.push('submit_report_button');
                }
            } else if (document.querySelector(sel)) {
                formFields.push(name);
            }
        }

        return {
            current_url: url,
            page_title: title,
            viewport_width: window.innerWidth || 1280,
            viewport_height: window.innerHeight || 800,
            body_snippet: bodyText.slice(0, 6000),
            html_indicators: {
                hasTurnstileDom,
                hasHcaptchaDom,
                hasRecaptchaDom,
                hasPasswordDom,
                hasTwoFaDom,
                hasTurnstileHtml: /challenges\.cloudflare\.com|cf-turnstile|cf-challenge/i.test(html),
                hasHcaptchaHtml: /hcaptcha\.com|h-captcha/i.test(html),
                hasRecaptchaHtml: /g-recaptcha|recaptcha\/api/i.test(html)
            },
            inbox_counts: inboxCounts,
            visible_reports: visibleReports,
            scope_items: scopeItems,
            form_fields_detected: formFields
        };
    })()"#;

    let eval_res = cdp.evaluate(&target, extract_js).await?;
    let extracted = eval_res.get("value").cloned().unwrap_or(eval_res);

    let current_url = extracted
        .get("current_url")
        .and_then(|v| v.as_str())
        .unwrap_or(&opts.target_url)
        .to_string();
    let page_title = extracted
        .get("page_title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let body_snippet = extracted
        .get("body_snippet")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let ind = extracted.get("html_indicators");

    let mut synthetic_signal = body_snippet.to_string();
    if ind
        .and_then(|v| v.get("hasTurnstileDom").and_then(|b| b.as_bool()))
        .unwrap_or(false)
        || ind
            .and_then(|v| v.get("hasTurnstileHtml").and_then(|b| b.as_bool()))
            .unwrap_or(false)
    {
        synthetic_signal.push_str(" cf-turnstile challenges.cloudflare.com");
    }
    if ind
        .and_then(|v| v.get("hasHcaptchaDom").and_then(|b| b.as_bool()))
        .unwrap_or(false)
        || ind
            .and_then(|v| v.get("hasHcaptchaHtml").and_then(|b| b.as_bool()))
            .unwrap_or(false)
    {
        synthetic_signal.push_str(" h-captcha hcaptcha.com");
    }
    if ind
        .and_then(|v| v.get("hasRecaptchaDom").and_then(|b| b.as_bool()))
        .unwrap_or(false)
        || ind
            .and_then(|v| v.get("hasRecaptchaHtml").and_then(|b| b.as_bool()))
            .unwrap_or(false)
    {
        synthetic_signal.push_str(" g-recaptcha recaptcha/api");
    }
    if ind
        .and_then(|v| v.get("hasPasswordDom").and_then(|b| b.as_bool()))
        .unwrap_or(false)
    {
        synthetic_signal.push_str(" type=\"password\"");
    }
    if ind
        .and_then(|v| v.get("hasTwoFaDom").and_then(|b| b.as_bool()))
        .unwrap_or(false)
    {
        synthetic_signal.push_str(" two-factor authenticator");
    }

    let (mut hitl_paused, mut challenge_type, mut pause_reason) =
        classify_hackerone_page_state(&current_url, &page_title, &synthetic_signal);

    let vw = extracted
        .get("viewport_width")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(1280) as u32;
    let vh = extracted
        .get("viewport_height")
        .and_then(|v| v.as_u64())
        .filter(|&n| n > 0)
        .unwrap_or(800) as u32;

    let inbox_counts = extracted
        .get("inbox_counts")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({}));
    let visible_reports = extracted
        .get("visible_reports")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let scope_items = extracted
        .get("scope_items")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let form_fields_detected: Vec<String> = extracted
        .get("form_fields_detected")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    // Safely fill ONLY text draft fields when explicitly requested, NOT paused, and never clicking Submit Report
    let mut draft_fields_filled = Vec::new();
    if !hitl_paused && opts.action == "stage_draft" && opts.fill_draft_fields {
        if let Some(ref draft) = opts.staged_draft_json {
            let title_val = draft.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let desc_val = draft
                .get("vulnerability_information")
                .or_else(|| draft.get("description"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let impact_val = draft.get("impact").and_then(|v| v.as_str()).unwrap_or("");

            let payload_json = serde_json::json!({
                "title": title_val,
                "vulnerability_information": desc_val,
                "impact": impact_val
            });
            let fill_js = format!(
                r#"(() => {{
                    const d = {};
                    const filled = [];
                    const setNativeValue = (el, val) => {{
                        if (!el || !val) return false;
                        const proto = el.tagName === 'TEXTAREA'
                            ? window.HTMLTextAreaElement.prototype
                            : window.HTMLInputElement.prototype;
                        const desc = Object.getOwnPropertyDescriptor(proto, 'value');
                        if (desc && desc.set) desc.set.call(el, val);
                        else el.value = val;
                        el.dispatchEvent(new Event('input', {{ bubbles: true }}));
                        el.dispatchEvent(new Event('change', {{ bubbles: true }}));
                        return true;
                    }};
                    const titleEl = document.querySelector('input[name*="title"], input[id*="title"], input[placeholder*="Title" i]');
                    if (setNativeValue(titleEl, d.title)) filled.push('title');
                    const descEl = document.querySelector('textarea[name*="vulnerability_information"], textarea[id*="vulnerability_information"], textarea[name*="description"]');
                    if (setNativeValue(descEl, d.vulnerability_information)) filled.push('vulnerability_information');
                    const impactEl = document.querySelector('textarea[name*="impact"], textarea[id*="impact"]');
                    if (setNativeValue(impactEl, d.impact)) filled.push('impact');
                    return filled;
                }})()"#,
                payload_json
            );
            if let Ok(fill_res) = cdp.evaluate(&target, &fill_js).await {
                let fval = fill_res.get("value").unwrap_or(&fill_res);
                if let Some(arr) = fval.as_array() {
                    draft_fields_filled = arr
                        .iter()
                        .filter_map(|x| x.as_str().map(|s| s.to_string()))
                        .collect();
                }
            }
        }
    }

    let save_screenshot_png = |b64: &str| -> Option<String> {
        let png_bytes = decode_base64_bytes(b64).ok()?;
        let out_path = opts
            .screenshot_path
            .clone()
            .unwrap_or_else(default_screenshot_path);
        if let Some(parent) = out_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&out_path, &png_bytes).ok()?;
        Some(out_path.to_string_lossy().to_string())
    };

    // Best-effort viewport PNG screenshot BEFORE vision analysis
    let screenshot_b64 = cdp.capture_screenshot(&target).await.ok();
    let mut saved_screenshot: Option<String> = screenshot_b64
        .as_deref()
        .and_then(save_screenshot_png);

    let mut vision_analysis: Option<VisionPageAnalysis> = None;
    let mut vision_click_executed: Option<serde_json::Value> = None;

    if opts.use_vision {
        if let Some(ref b64) = screenshot_b64 {
            let ollama_endpoint = std::env::var("LOCAL_OLLAMA_ENDPOINT")
                .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
            let v_model = match opts
                .vision_model
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                Some(m) => m.to_string(),
                None => VisionGroundingEngine::resolve_installed_vision_model(&ollama_endpoint).await,
            };

            let engine = VisionGroundingEngine::new(&ollama_endpoint, &v_model, 35);
            match engine
                .analyze_hackerone_screenshot(
                    b64,
                    &current_url,
                    opts.vision_target.as_deref(),
                    vw,
                    vh,
                )
                .await
            {
                Ok(va) => {
                    if va.visual_challenge_detected {
                        hitl_paused = true;
                        if challenge_type.is_none() {
                            challenge_type = Some("Visual Challenge / Login Gate".to_string());
                        }
                        if pause_reason.is_none() {
                            pause_reason = va.visual_challenge_reason.clone().or_else(|| {
                                Some("Visual challenge/login gate detected by computer vision model — complete manually in the visible browser window.".to_string())
                            });
                        }
                    }

                    if !hitl_paused && opts.execute_vision_click {
                        if let Some(ref vt) = opts.vision_target {
                            let vt_trimmed = vt.trim();
                            if !vt_trimmed.is_empty() {
                                if let Some(reason) = is_blocked_vision_click_target(vt_trimmed) {
                                    vision_click_executed = Some(serde_json::json!({
                                        "blocked": true,
                                        "target": vt_trimmed,
                                        "reason": reason
                                    }));
                                } else if let Some((cx, cy)) = va
                                    .grounded_elements
                                    .iter()
                                    .find_map(|el| el.click_coordinates)
                                {
                                    match cdp.click_at(&target, cx, cy).await {
                                        Ok(()) => {
                                            tokio::time::sleep(Duration::from_millis(1200)).await;
                                            if let Ok(new_b64) = cdp.capture_screenshot(&target).await {
                                                if let Some(path_str) = save_screenshot_png(&new_b64) {
                                                    saved_screenshot = Some(path_str);
                                                }
                                            }
                                            vision_click_executed = Some(serde_json::json!({
                                                "clicked": true,
                                                "target": vt_trimmed,
                                                "x": cx,
                                                "y": cy
                                            }));
                                        }
                                        Err(err) => {
                                            vision_click_executed = Some(serde_json::json!({
                                                "clicked": false,
                                                "target": vt_trimmed,
                                                "x": cx,
                                                "y": cy,
                                                "error": err
                                            }));
                                        }
                                    }
                                }
                            }
                        }
                    }

                    vision_analysis = Some(va);
                }
                Err(err) => {
                    vision_analysis = Some(VisionPageAnalysis {
                        model_used: v_model,
                        page_summary: format!("Vision analysis unavailable ({}): {}", ollama_endpoint, err),
                        visual_challenge_detected: false,
                        visual_challenge_reason: None,
                        grounded_elements: Vec::new(),
                        recommended_next_action: "Ensure local Ollama is running with moondream:latest installed (`ollama pull moondream`).".to_string(),
                    });
                }
            }
        }
    }

    let status = if hitl_paused {
        "hitl_paused".to_string()
    } else {
        "live_ready".to_string()
    };

    let message = if hitl_paused {
        pause_reason
            .clone()
            .unwrap_or_else(|| "Paused at HITL gate in visible browser window.".to_string())
    } else {
        format!(
            "Live CDP connected to {} (title='{}', reports={}, scope_items={}, filled_fields={})",
            current_url,
            page_title,
            visible_reports.len(),
            scope_items.len(),
            draft_fields_filled.len()
        )
    };

    Ok(HackerOneCdpReport {
        connected: true,
        browser_launched,
        cdp_port: port,
        cdp_endpoint: cdp.base_url(),
        target_url: opts.target_url,
        current_url,
        page_title,
        status,
        hitl_paused,
        pause_reason,
        challenge_type,
        authenticated: !hitl_paused,
        inbox_counts,
        visible_reports,
        scope_items,
        form_fields_detected,
        draft_fields_filled,
        screenshot_path: saved_screenshot,
        vision_analysis,
        vision_click_executed,
        message,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_hackerone_url_allowlist() {
        assert!(validate_hackerone_url("https://hackerone.com/bugs").is_ok());
        assert!(validate_hackerone_url("https://www.hackerone.com/github").is_ok());
        assert!(
            validate_hackerone_url("https://hackerone.com/github/reports/new?type=team").is_ok()
        );

        assert!(validate_hackerone_url("").is_err());
        assert!(validate_hackerone_url("http://hackerone.com/bugs").is_err());
        assert!(validate_hackerone_url("https://hackerone.com.evil.com/bugs").is_err());
        assert!(validate_hackerone_url("https://example.com/hackerone").is_err());
        assert!(validate_hackerone_url("https://hackerone.com/bugs\nwhoami").is_err());
        assert!(validate_hackerone_url("https://hackerone.com/bugs --flag").is_err());
    }

    #[test]
    fn test_classify_hackerone_page_state_hitl_gates() {
        let (paused1, kind1, _) = classify_hackerone_page_state(
            "https://hackerone.com/bugs",
            "Just a moment...",
            "<div class=\"cf-turnstile\"><iframe src=\"https://challenges.cloudflare.com/cdn-cgi\"></iframe></div>",
        );
        assert!(paused1);
        assert_eq!(kind1.as_deref(), Some("Cloudflare Turnstile"));

        let (paused2, kind2, _) = classify_hackerone_page_state(
            "https://hackerone.com/users/sign_in",
            "Sign in to HackerOne",
            "<form action=\"/users/sign_in\"><input type=\"password\"></form>",
        );
        assert!(paused2);
        assert_eq!(kind2.as_deref(), Some("HackerOne Login"));

        let (paused3, kind3, _) = classify_hackerone_page_state(
            "https://hackerone.com/users/two_factor",
            "Two-factor verification",
            "Enter 6-digit verification code from authenticator app",
        );
        assert!(paused3);
        assert_eq!(kind3.as_deref(), Some("2FA Verification"));

        let (paused4, kind4, _) = classify_hackerone_page_state(
            "https://hackerone.com/bugs",
            "Inbox | HackerOne",
            "Open (3) Needs more information (1) Pending bounty (0)",
        );
        assert!(!paused4);
        assert!(kind4.is_none());
    }

    #[test]
    fn test_decode_base64_bytes() {
        assert_eq!(
            decode_base64_bytes("SGVsbG8=").unwrap(),
            b"Hello".to_vec()
        );
        assert_eq!(
            decode_base64_bytes("TW9kZWxGdXNpb24=").unwrap(),
            b"ModelFusion".to_vec()
        );
    }

    #[test]
    fn test_validate_general_browser_url_security_and_loopback() {
        // Public http/https allowed
        assert!(validate_general_browser_url("https://example.com").is_ok());
        assert!(validate_general_browser_url("http://example.com/path?q=1").is_ok());
        // Loopback explicitly permitted for local dev & regression tests
        assert!(validate_general_browser_url("http://127.0.0.1:8080/test").is_ok());
        assert!(validate_general_browser_url("http://localhost:3000").is_ok());
        assert!(validate_general_browser_url("http://[::1]:9000/app").is_ok());

        // Unsafe schemes blocked
        for bad in [
            "file:///etc/passwd",
            "file://C:/Windows/System32",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "chrome://settings",
            "about:config",
            "vbscript:msgbox(1)",
        ] {
            assert!(
                validate_general_browser_url(bad).is_err(),
                "Unsafe scheme must be blocked: {}",
                bad
            );
        }

        // IMDS & metadata SSRF blocked
        let imds_urls = [
            format!("http://{}.{}.{}.{}/latest/meta-data/", 169, 254, 169, 254),
            format!("http://{}.{}.{}/computeMetadata/v1/", "metadata", "google", "internal"),
            format!("http://{}.{}.{}.{}/latest/meta-data/", 100, 100, 100, 200),
            format!("http://{}.{}.com/metadata/instance", "metadata", "azure"),
            format!("http://[::ffff:{}.{}.{}.{}]/", 169, 254, 169, 254),
            "http://[fe80::1]/".to_string(),
            "http://2852039166/latest/meta-data/".to_string(),
            "http://0xa9fea9fe/latest/meta-data/".to_string(),
            "http://user:pass@127.0.0.1:8080/".to_string(),
        ];
        for bad_imds in &imds_urls {
            assert!(
                validate_general_browser_url(bad_imds).is_err(),
                "IMDS/userinfo URL must be blocked: {}",
                bad_imds
            );
        }

        // HackerOne strict validator remains HackerOne-only
        assert!(validate_hackerone_url("http://127.0.0.1:8080").is_err());
        assert!(validate_hackerone_url("https://example.com").is_err());
    }
}
