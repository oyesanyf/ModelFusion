//! Unified browser tool suite for ModelFusion and HugOS autonomous web operations.
//!
//! Provides high-level browser actions (`navigate`, `click`, `type_text`, `scroll`,
//! `extract_tables`, `capture_viewport`, `get_clean_dom`) bridging CDP live automation
//! with fallback HTTP fetching, Set-of-Mark injection, and vision grounding.

use super::cdp_client::{CdpClient, TargetInfo};
use super::dom_pruner::{DomPruner, DomPrunerOptions, PrunedDom};
use super::table_extractor::{ExtractedTable, TableExtractor};
use super::vision_grounding::VisionGroundingEngine;
use serde::{Deserialize, Serialize};

/// Target identification for interactive web elements.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "target_type", content = "value")]
pub enum ElementTarget {
    /// Target by Set-of-Mark index e.g. [12].
    ByMark(usize),
    /// Target by standard CSS selector e.g. "#submit-btn".
    BySelector(String),
    /// Target by exact viewport pixel coordinates (x, y).
    ByCoordinates(f64, f64),
    /// Target by visible text or label.
    ByText(String),
}

/// Browser actions supported by the unified browser agent.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "action", content = "parameters")]
pub enum BrowserAction {
    /// Navigate to a specified URL.
    Navigate { url: String },
    /// Click an element specified by Set-of-Mark index, selector, coordinates, or text.
    Click { target: ElementTarget },
    /// Input text into a targeted element or the currently focused input.
    TypeText { target: Option<ElementTarget>, text: String },
    /// Scroll the viewport ("up", "down", "top", "bottom").
    Scroll { direction: String, amount: Option<i32> },
    /// Extract all tabular datasets and CSS grids into structured CSV/JSON.
    ExtractTables { url: Option<String> },
    /// Capture a base64 PNG screenshot of the current page.
    CaptureViewport,
    /// Extract a token-pruned semantic DOM tree tagged with Set-of-Mark indices.
    GetCleanDom { max_chars: Option<usize> },
    /// Wait for a specified number of seconds.
    Wait { seconds: u64 },
    /// Pause autonomous execution for human confirmation.
    HumanApprovalRequired { reason: String, suggested_action: Option<Box<BrowserAction>> },
    /// Declare goal completed with a summary.
    Complete { summary: String },
}

/// The result returned after executing a browser action.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserActionResult {
    pub success: bool,
    pub message: String,
    pub data: Option<serde_json::Value>,
}

/// State representation of the current active browser tab.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BrowserTabState {
    pub url: String,
    pub title: String,
    pub pruned_dom: PrunedDom,
    pub tables_count: usize,
    pub cdp_connected: bool,
}

/// Unified browser tool suite.
pub struct BrowserToolSuite {
    pub cdp: CdpClient,
    pub vision: VisionGroundingEngine,
    pub active_target: Option<TargetInfo>,
    pub last_pruned_dom: Option<PrunedDom>,
}

impl Default for BrowserToolSuite {
    fn default() -> Self {
        Self::new(9222)
    }
}

impl BrowserToolSuite {
    pub fn new(port: u16) -> Self {
        Self {
            cdp: CdpClient::new("localhost", port),
            vision: VisionGroundingEngine::default(),
            active_target: None,
            last_pruned_dom: None,
        }
    }

    /// Connects to active CDP target or resolves initial tab.
    pub async fn ensure_active_target(&mut self) -> Result<TargetInfo, String> {
        if let Some(ref t) = self.active_target {
            return Ok(t.clone());
        }
        let target = self.cdp.get_or_create_page_target().await?;
        self.active_target = Some(target.clone());
        Ok(target)
    }

    /// Injects JavaScript to extract visible interactive nodes into a clean, token-efficient array
    /// annotated with real-time data-agent-id attributes.
    pub async fn scan_interactive_elements(&mut self) -> Result<Vec<super::agent::LeanInteractiveElement>, String> {
        let cdp_target = self.ensure_active_target().await?;
        let res = self.cdp.evaluate(&cdp_target, super::agent::SCAN_INTERACTIVE_ELEMENTS_JS).await?;
        let elements: Vec<super::agent::LeanInteractiveElement> = if let Some(val) = res.get("value") {
            serde_json::from_value(val.clone()).map_err(|e| format!("Failed to parse interactive elements: {}", e))?
        } else {
            Vec::new()
        };
        Ok(elements)
    }

    /// Dispatches an action enum directly.
    pub async fn execute_action(&mut self, action: BrowserAction) -> BrowserActionResult {
        match action {
            BrowserAction::Navigate { url } => match self.navigate(&url).await {
                Ok(msg) => BrowserActionResult {
                    success: true,
                    message: msg,
                    data: None,
                },
                Err(err) => BrowserActionResult {
                    success: false,
                    message: err,
                    data: None,
                },
            },
            BrowserAction::Click { target } => match self.click(target).await {
                Ok(msg) => BrowserActionResult {
                    success: true,
                    message: msg,
                    data: None,
                },
                Err(err) => BrowserActionResult {
                    success: false,
                    message: err,
                    data: None,
                },
            },
            BrowserAction::TypeText { target, text } => match self.type_text(target, &text).await {
                Ok(msg) => BrowserActionResult {
                    success: true,
                    message: msg,
                    data: None,
                },
                Err(err) => BrowserActionResult {
                    success: false,
                    message: err,
                    data: None,
                },
            },
            BrowserAction::Scroll { direction, amount } => {
                match self.scroll(&direction, amount.unwrap_or(400)).await {
                    Ok(msg) => BrowserActionResult {
                        success: true,
                        message: msg,
                        data: None,
                    },
                    Err(err) => BrowserActionResult {
                        success: false,
                        message: err,
                        data: None,
                    },
                }
            }
            BrowserAction::ExtractTables { url } => match self.extract_tables(url.as_deref()).await {
                Ok(tables) => BrowserActionResult {
                    success: true,
                    message: format!("Successfully extracted {} table(s).", tables.len()),
                    data: Some(serde_json::to_value(&tables).unwrap_or(serde_json::Value::Null)),
                },
                Err(err) => BrowserActionResult {
                    success: false,
                    message: err,
                    data: None,
                },
            },
            BrowserAction::CaptureViewport => match self.capture_viewport().await {
                Ok(b64) => BrowserActionResult {
                    success: true,
                    message: "Captured viewport screenshot successfully.".to_string(),
                    data: Some(serde_json::json!({ "screenshot_base64": b64 })),
                },
                Err(err) => BrowserActionResult {
                    success: false,
                    message: err,
                    data: None,
                },
            },
            BrowserAction::GetCleanDom { max_chars } => {
                let mut options = DomPrunerOptions::default();
                if let Some(limit) = max_chars {
                    options.max_text_len = limit;
                }
                match self.get_clean_dom(Some(options)).await {
                    Ok(pruned) => BrowserActionResult {
                        success: true,
                        message: format!(
                            "Retrieved clean DOM with {} interactive elements ({:.1}% token reduction).",
                            pruned.interactive_elements.len(),
                            pruned.token_reduction_pct
                        ),
                        data: Some(serde_json::to_value(&pruned).unwrap_or(serde_json::Value::Null)),
                    },
                    Err(err) => BrowserActionResult {
                        success: false,
                        message: err,
                        data: None,
                    },
                }
            }
            BrowserAction::Wait { seconds } => {
                tokio::time::sleep(tokio::time::Duration::from_secs(seconds)).await;
                BrowserActionResult {
                    success: true,
                    message: format!("Waited for {} second(s).", seconds),
                    data: None,
                }
            }
            BrowserAction::HumanApprovalRequired { reason, suggested_action } => {
                BrowserActionResult {
                    success: true,
                    message: format!("Human approval required: {}", reason),
                    data: Some(serde_json::json!({
                        "reason": reason,
                        "suggested_action": suggested_action
                    })),
                }
            }
            BrowserAction::Complete { summary } => {
                BrowserActionResult {
                    success: true,
                    message: format!("Goal completed: {}", summary),
                    data: Some(serde_json::json!({ "summary": summary })),
                }
            }
        }
    }

    /// Navigates to a URL via CDP, or fetches content via HTTP if CDP is offline.
    pub async fn navigate(&mut self, url: &str) -> Result<String, String> {
        let normalized_url = if !url.starts_with("http://") && !url.starts_with("https://") {
            format!("https://{}", url)
        } else {
            url.to_string()
        };

        if self.cdp.is_available().await {
            let target = self.ensure_active_target().await?;
            self.cdp.navigate(&target, &normalized_url).await?;
            // Allow 500ms for network settling
            tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;
            Ok(format!("Navigated to '{}' via live CDP tab.", normalized_url))
        } else {
            // CDP offline fallback
            Ok(format!("CDP not connected on port {}. URL '{}' staged for HTTP fallback inspection.", self.cdp.port, normalized_url))
        }
    }

    /// Retrieves and prunes the current page DOM.
    pub async fn get_clean_dom(&mut self, options: Option<DomPrunerOptions>) -> Result<PrunedDom, String> {
        let opts = options.unwrap_or_default();
        let raw_html = if self.cdp.is_available().await {
            let target = self.ensure_active_target().await?;
            self.cdp.get_html(&target).await?
        } else {
            return Err(format!(
                "Chromium CDP endpoint is not reachable at {}. Start HugOS Browser first.",
                self.cdp.base_url()
            ));
        };

        let pruned = DomPruner::prune_html(&raw_html, &opts);
        self.last_pruned_dom = Some(pruned.clone());
        Ok(pruned)
    }

    /// Clicks on an interactive element by mark index, selector, text, or coordinates.
    pub async fn click(&mut self, target: ElementTarget) -> Result<String, String> {
        let cdp_target = self.ensure_active_target().await?;

        match target {
            ElementTarget::ByCoordinates(x, y) => {
                self.cdp.click_at(&cdp_target, x, y).await?;
                Ok(format!("Clicked at coordinates ({}, {}).", x, y))
            }
            ElementTarget::BySelector(selector) => {
                let js = format!(
                    "(() => {{ const el = document.querySelector('{}'); if (el) {{ el.click(); return true; }} return false; }})()",
                    selector.replace('\'', "\\'")
                );
                let res = self.cdp.evaluate(&cdp_target, &js).await?;
                if res.get("value").and_then(|v| v.as_bool()).unwrap_or(false) {
                    Ok(format!("Clicked selector '{}'.", selector))
                } else {
                    Err(format!("Element with selector '{}' not found in DOM.", selector))
                }
            }
            ElementTarget::ByMark(mark_id) => {
                let selector_opt = self.last_pruned_dom.as_ref().and_then(|p| p.find_element(mark_id)).map(|e| e.selector.clone());
                if let Some(selector) = selector_opt {
                    let js = format!(
                        "(() => {{ const el = document.querySelector('{}'); if (el) {{ el.click(); return true; }} return false; }})()",
                        selector.replace('\'', "\\'")
                    );
                    let res = self.cdp.evaluate(&cdp_target, &js).await?;
                    if res.get("value").and_then(|v| v.as_bool()).unwrap_or(false) {
                        return Ok(format!("Clicked Set-of-Mark element [{}] via selector '{}'.", mark_id, selector));
                    }
                }
                // Fallback: look for data-mark-id or data-agent-id
                let js = format!(
                    "(() => {{ const el = document.querySelector('[data-mark-id=\"{}\"], [data-agent-id=\"{}\"]'); if (el) {{ el.click(); return true; }} return false; }})()",
                    mark_id, mark_id
                );
                let res = self.cdp.evaluate(&cdp_target, &js).await?;
                if res.get("value").and_then(|v| v.as_bool()).unwrap_or(false) {
                    Ok(format!("Clicked Set-of-Mark element [{}].", mark_id))
                } else {
                    Err(format!("Set-of-Mark [{}] could not be resolved to a DOM element.", mark_id))
                }
            }
            ElementTarget::ByText(text) => {
                let js = format!(
                    "(() => {{
                        const elements = Array.from(document.querySelectorAll('a, button, input[type=\"submit\"], [role=\"button\"]'));
                        const found = elements.find(el => (el.textContent || el.value || el.getAttribute('aria-label') || '').toLowerCase().includes('{}'));
                        if (found) {{ found.click(); return true; }}
                        return false;
                    }})()",
                    text.to_lowercase().replace('\'', "\\'")
                );
                let res = self.cdp.evaluate(&cdp_target, &js).await?;
                if res.get("value").and_then(|v| v.as_bool()).unwrap_or(false) {
                    Ok(format!("Clicked element containing text \"{}\".", text))
                } else {
                    Err(format!("No interactive element found containing text \"{}\".", text))
                }
            }
        }
    }

    /// Types text into an element or current focus.
    pub async fn type_text(&mut self, target: Option<ElementTarget>, text: &str) -> Result<String, String> {
        let cdp_target = self.ensure_active_target().await?;

        if let Some(t) = target {
            // Focus targeted element first
            match t {
                ElementTarget::BySelector(sel) => {
                    let js = format!(
                        "(() => {{ const el = document.querySelector('{}'); if (el) {{ el.focus(); el.value = ''; return true; }} return false; }})()",
                        sel.replace('\'', "\\'")
                    );
                    self.cdp.evaluate(&cdp_target, &js).await?;
                }
                ElementTarget::ByMark(mark_id) => {
                    let mut focused = false;
                    if let Some(ref pruned) = self.last_pruned_dom {
                        if let Some(elem) = pruned.find_element(mark_id) {
                            let js = format!(
                                "(() => {{ const el = document.querySelector('{}'); if (el) {{ el.focus(); el.value = ''; return true; }} return false; }})()",
                                elem.selector.replace('\'', "\\'")
                            );
                            if let Ok(res) = self.cdp.evaluate(&cdp_target, &js).await {
                                focused = res.get("value").and_then(|v| v.as_bool()).unwrap_or(false);
                            }
                        }
                    }
                    if !focused {
                        let js = format!(
                            "(() => {{ const el = document.querySelector('[data-mark-id=\"{}\"], [data-agent-id=\"{}\"]'); if (el) {{ el.focus(); el.value = ''; return true; }} return false; }})()",
                            mark_id, mark_id
                        );
                        self.cdp.evaluate(&cdp_target, &js).await?;
                    }
                }
                ElementTarget::ByText(label) => {
                    let js = format!(
                        "(() => {{
                            const needle = '{}';
                            const inputs = Array.from(document.querySelectorAll('input, textarea, [contenteditable=\"true\"]'));
                            const found = inputs.find(el => (
                                (el.getAttribute('aria-label') || '') + ' ' +
                                (el.getAttribute('placeholder') || '') + ' ' +
                                (el.getAttribute('name') || '') + ' ' +
                                (el.id || '')
                            ).toLowerCase().includes(needle));
                            if (found) {{ found.focus(); if ('value' in found) found.value = ''; return true; }}
                            return false;
                        }})()",
                        label.to_lowercase().replace('\'', "\\'")
                    );
                    self.cdp.evaluate(&cdp_target, &js).await?;
                }
                ElementTarget::ByCoordinates(x, y) => {
                    self.cdp.click_at(&cdp_target, x, y).await?;
                }
            }
        }

        self.cdp.type_text(&cdp_target, text).await?;
        Ok(format!("Typed \"{}\" into target.", text))
    }

    /// Scrolls the viewport.
    pub async fn scroll(&mut self, direction: &str, amount: i32) -> Result<String, String> {
        let cdp_target = self.ensure_active_target().await?;
        let (dx, dy) = match direction.to_lowercase().as_str() {
            "up" => (0.0, -(amount as f64)),
            "down" => (0.0, amount as f64),
            "top" => {
                self.cdp.evaluate(&cdp_target, "window.scrollTo(0, 0)").await?;
                return Ok("Scrolled to top of page.".to_string());
            }
            "bottom" => {
                self.cdp.evaluate(&cdp_target, "window.scrollTo(0, document.body.scrollHeight)").await?;
                return Ok("Scrolled to bottom of page.".to_string());
            }
            _ => (0.0, amount as f64),
        };

        self.cdp.scroll(&cdp_target, dx, dy).await?;
        Ok(format!("Scrolled {} by {}px.", direction, amount))
    }

    /// Extracts tables from a URL or from the active browser tab.
    pub async fn extract_tables(&mut self, url: Option<&str>) -> Result<Vec<ExtractedTable>, String> {
        let html = if let Some(target_url) = url {
            // Fetch via reqwest
            let client = reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(15))
                .user_agent("ModelFusion-Browser/1.0 (Windows NT 10.0; Win64; x64)")
                .build()
                .map_err(|e| format!("Failed to create HTTP client: {}", e))?;

            let resp = client
                .get(target_url)
                .send()
                .await
                .map_err(|e| format!("HTTP request to '{}' failed: {}", target_url, e))?;

            resp.text()
                .await
                .map_err(|e| format!("Failed to read HTTP response from '{}': {}", target_url, e))?
        } else if self.cdp.is_available().await {
            let target = self.ensure_active_target().await?;
            self.cdp.get_html(&target).await?
        } else {
            return Err("Neither a target URL was specified nor is Chromium CDP currently active.".to_string());
        };

        Ok(TableExtractor::extract_from_html(&html))
    }

    /// Captures a screenshot of the active viewport.
    pub async fn capture_viewport(&mut self) -> Result<String, String> {
        let target = self.ensure_active_target().await?;
        self.cdp.capture_screenshot(&target).await
    }
}

/// Structured result for unified `/browser` CLI and IDE command execution.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BrowserCommandResult {
    pub status: String,
    pub action: String,
    pub url: Option<String>,
    pub cdp_port: u16,
    pub browser_launched: bool,
    pub tabs: Vec<TargetInfo>,
    pub extracted_text: Option<String>,
    pub markdown: String,
    pub error: Option<String>,
}

fn browser_usage_markdown(port: u16) -> String {
    format!(
        "### 🌐 HugOS Browser (`/browser`) Commands (CDP `127.0.0.1:{}`)\n\n\
         - `/browser` or `/browser status` — Live HugOS Browser binary, CDP endpoint & open tabs\n\
         - `/browser launch` — Launch visible HugOS Browser with CDP on port `{}`\n\
         - `/browser tabs` — List active browser tabs\n\
         - `/browser open <url_or_domain>` — Auto-launch browser if needed and open URL/domain (e.g. `example.com`, `http://127.0.0.1:8080`)\n\
         - `/browser navigate <url_or_domain>` — Navigate active tab to URL/domain\n\
         - `/browser click <target>` — Click element by `[mark]`, `#selector`, `x,y`, or visible text\n\
         - `/browser type <target> <text>` — Type text into target input or focused element\n\
         - `/browser extract [url]` — Extract token-pruned DOM & structured tables from active tab or URL\n\
         - `/browser screenshot` — Capture PNG viewport screenshot of active tab\n\
         - `/browser close [tab_id_or_index]` — Close active or specified tab\n\
         - `/browser goal <instruction>` — Run multi-step `AgentGoal` browser automation with HITL safety gate",
        port, port
    )
}

fn fix_domain_typos(host_and_rest: &str) -> String {
    let lower = host_and_rest.to_ascii_lowercase();
    let mut out = host_and_rest.to_string();
    let replacements = [
        ("wwww.google.com", "www.google.com"),
        ("ww.google.com", "www.google.com"),
        ("w.google.com", "www.google.com"),
        ("gogle.com", "google.com"),
        ("googl.com", "google.com"),
        ("ww.bing.com", "www.bing.com"),
    ];
    for (bad, good) in replacements {
        if lower == bad || lower.starts_with(&format!("{}/", bad)) || lower.starts_with(&format!("{}:", bad)) {
            out = format!("{}{}", good, &host_and_rest[bad.len()..]);
            break;
        }
    }
    out
}

/// Normalizes a user-supplied URL or bare domain/host (`example.com`, `localhost:3000`, `127.0.0.1:8080`)
/// into a validated `http://` or `https://` URL, blocking IMDS and unsafe schemes fail-closed.
pub fn normalize_browser_url_or_domain(raw: &str) -> Result<String, String> {
    let trimmed = raw
        .trim()
        .trim_matches(|c| matches!(c, '<' | '>' | '"' | '\'' | '`'));
    if trimmed.is_empty() {
        return Err("URL or domain cannot be empty".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return Err("URL or domain must not contain whitespace, backslashes, or control characters".to_string());
    }

    let lower = trimmed.to_ascii_lowercase();
    // Reject explicit non-http(s) schemes before adding a default scheme
    if let Some(colon_idx) = lower.find(':') {
        let before_colon = &lower[..colon_idx];
        let after_colon = &lower[colon_idx + 1..];
        let is_explicit_port = !before_colon.is_empty()
            && !after_colon.is_empty()
            && after_colon
                .split(['/', '?', '#'])
                .next()
                .map(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
                .unwrap_or(false);
        let is_bracketed_v6 = trimmed.starts_with('[');
        if before_colon != "http"
            && before_colon != "https"
            && !is_explicit_port
            && !is_bracketed_v6
        {
            return Err(format!(
                "Rejected unsafe or unsupported URL scheme in '{}': only http:// and https:// are permitted",
                trimmed
            ));
        }
    }

    let candidate = if lower.starts_with("http://") {
        let fixed = fix_domain_typos(&trimmed[7..]);
        format!("http://{}", fixed)
    } else if lower.starts_with("https://") {
        let fixed = fix_domain_typos(&trimmed[8..]);
        format!("https://{}", fixed)
    } else {
        let fixed = fix_domain_typos(trimmed);
        let fixed_low = fixed.to_ascii_lowercase();
        let host_only = fixed_low.split(['/', '?', '#']).next().unwrap_or("");
        let looks_like_loopback = host_only == "localhost"
            || host_only.starts_with("localhost:")
            || host_only == "127.0.0.1"
            || host_only.starts_with("127.0.0.1:")
            || host_only == "[::1]"
            || host_only.starts_with("[::1]:")
            || host_only == "::1";
        let looks_like_domain_or_ip = looks_like_loopback
            || (host_only.contains('.') && !host_only.starts_with('.') && !host_only.ends_with('.'));
        if !looks_like_domain_or_ip {
            return Err(format!(
                "'{}' is not a recognized URL or domain (expected http(s)://... or domain.tld)",
                trimmed
            ));
        }
        if looks_like_loopback {
            format!("http://{}", fixed)
        } else {
            format!("https://{}", fixed)
        }
    };

    super::hackerone_cdp::validate_general_browser_url(&candidate)
}

/// Returns a structured live status report of the HugOS Browser binary, CDP endpoint, and open tabs.
pub async fn browser_status_report(cdp_port: u16) -> BrowserCommandResult {
    let port = if cdp_port == 0 { 9222 } else { cdp_port };
    let binary = super::hackerone_cdp::discover_chromium_binary();
    let binary_desc = binary
        .as_ref()
        .map(|p| p.display().to_string())
        .unwrap_or_else(|| "Not found (checked HugOS Browser, Chrome, Edge, HUGOS_CDP_BROWSER)".to_string());

    let cdp = CdpClient::new("127.0.0.1", port);
    let connected = cdp.is_available().await;
    let tabs: Vec<TargetInfo> = if connected {
        cdp.list_targets()
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|t| t.target_type == "page")
            .collect()
    } else {
        Vec::new()
    };
    let active_url = tabs.first().map(|t| t.url.clone());

    let mut md = format!(
        "### 🌐 HugOS Browser Status\n\n\
         - **CDP Endpoint**: `http://127.0.0.1:{}` ({})\n\
         - **Browser Binary**: `{}`\n\
         - **Open Page Tabs**: {}\n",
        port,
        if connected { "🟢 connected" } else { "⚪ offline" },
        binary_desc,
        tabs.len()
    );
    if !tabs.is_empty() {
        md.push_str("\n| # | Title | URL | ID |\n|---|---|---|---|\n");
        for (idx, t) in tabs.iter().enumerate() {
            let title_clean = t.title.replace('|', " ").replace('\n', " ");
            md.push_str(&format!(
                "| {} | {} | `{}` | `{}` |\n",
                idx + 1,
                if title_clean.trim().is_empty() { "(untitled)" } else { title_clean.trim() },
                t.url,
                t.id
            ));
        }
    }
    md.push('\n');
    md.push_str(&browser_usage_markdown(port));

    BrowserCommandResult {
        status: if connected { "connected".to_string() } else { "offline".to_string() },
        action: "status".to_string(),
        url: active_url,
        cdp_port: port,
        browser_launched: false,
        tabs,
        extracted_text: None,
        markdown: md,
        error: None,
    }
}

fn strip_browser_command_prefix(raw: &str) -> &str {
    let s = raw.trim();
    for prefix in ["/browser", "@browser", "browser"] {
        if s.eq_ignore_ascii_case(prefix) {
            return "";
        }
        if s.len() > prefix.len() && s[..prefix.len()].eq_ignore_ascii_case(prefix) {
            let rest = &s[prefix.len()..];
            if rest.starts_with(char::is_whitespace) {
                return rest.trim_start();
            }
        }
    }
    s
}

fn split_first_token_quoted(input: &str) -> (String, String) {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return (String::new(), String::new());
    }
    let mut chars = trimmed.char_indices();
    if let Some((_, first_ch)) = chars.next() {
        if first_ch == '"' || first_ch == '\'' {
            for (idx, ch) in chars {
                if ch == first_ch {
                    let head = trimmed[1..idx].to_string();
                    let tail = trimmed[idx + ch.len_utf8()..].trim().to_string();
                    return (head, tail);
                }
            }
        }
    }
    match trimmed.find(char::is_whitespace) {
        Some(pos) => (
            trimmed[..pos].to_string(),
            trimmed[pos..].trim().to_string(),
        ),
        None => (trimmed.to_string(), String::new()),
    }
}

fn parse_element_target_arg(raw: &str) -> ElementTarget {
    let trimmed = raw
        .trim()
        .trim_matches(|c| c == '"' || c == '\'');
    if (trimmed.starts_with('[') && trimmed.ends_with(']'))
        || (!trimmed.is_empty() && trimmed.chars().all(|c| c.is_ascii_digit()))
    {
        let num_str = trimmed.trim_matches(|c| c == '[' || c == ']');
        if let Ok(mark) = num_str.parse::<usize>() {
            return ElementTarget::ByMark(mark);
        }
    }
    if let Some((x_s, y_s)) = trimmed.split_once(',') {
        if let (Ok(x), Ok(y)) = (x_s.trim().parse::<f64>(), y_s.trim().parse::<f64>()) {
            return ElementTarget::ByCoordinates(x, y);
        }
    }
    if trimmed.starts_with('#') || trimmed.starts_with('.') || trimmed.contains('[') || trimmed.contains('>') {
        ElementTarget::BySelector(trimmed.to_string())
    } else {
        ElementTarget::ByText(trimmed.to_string())
    }
}

fn decode_base64_png(input: &str) -> Result<Vec<u8>, String> {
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
    let cleaned: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if cleaned.len() % 4 != 0 {
        return Err("Invalid base64 PNG length".to_string());
    }
    let mut out = Vec::with_capacity((cleaned.len() / 4) * 3);
    for chunk in cleaned.chunks_exact(4) {
        let a = val(chunk[0]).ok_or_else(|| "Invalid base64 char".to_string())?;
        let b = val(chunk[1]).ok_or_else(|| "Invalid base64 char".to_string())?;
        let pad2 = chunk[2] == b'=';
        let pad3 = chunk[3] == b'=';
        let c = if pad2 { 0 } else { val(chunk[2]).ok_or_else(|| "Invalid base64 char".to_string())? };
        let d = if pad3 { 0 } else { val(chunk[3]).ok_or_else(|| "Invalid base64 char".to_string())? };
        out.push((a << 2) | (b >> 4));
        if !pad2 { out.push((b << 4) | (c >> 2)); }
        if !pad3 { out.push((c << 6) | d); }
    }
    Ok(out)
}

fn is_natural_language_browser_goal(first_word_lower: &str, full_trimmed: &str) -> bool {
    let words: Vec<&str> = full_trimmed.split_whitespace().collect();
    if words.len() < 2 {
        return false;
    }
    if first_word_lower.starts_with('-') || first_word_lower.starts_with('/') {
        return false;
    }
    if full_trimmed.to_ascii_lowercase().contains("http://")
        || full_trimmed.to_ascii_lowercase().contains("https://")
    {
        return true;
    }
    const GOAL_STARTERS: &[&str] = &[
        "go", "browse", "visit", "find", "search", "check", "fill", "read", "scrape",
        "summarize", "scroll", "wait", "automate", "login", "sign", "buy", "book",
        "compare", "please", "can", "help", "extract", "inspect", "navigate", "open",
        "click", "type", "solve", "apply", "log", "get", "look", "take", "download",
    ];
    GOAL_STARTERS.contains(&first_word_lower)
}

fn extract_embedded_urls_for_goal(text: &str) -> Vec<String> {
    let mut urls = Vec::new();
    let lower = text.to_ascii_lowercase();
    for scheme in ["http://", "https://", "file:", "javascript:", "data:", "chrome:", "about:", "vbscript:"] {
        let mut idx = 0;
        while let Some(rel) = lower[idx..].find(scheme) {
            let start = idx + rel;
            let rest = &text[start..];
            let end = rest
                .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '<' | '>' | ')'))
                .unwrap_or(rest.len());
            let tok = rest[..end].trim_end_matches(|c: char| matches!(c, ',' | '.' | ';'));
            if !tok.is_empty() {
                urls.push(tok.to_string());
            }
            idx = start + scheme.len();
        }
    }
    urls
}

async fn collect_page_tabs(cdp: &CdpClient) -> Vec<TargetInfo> {
    cdp.list_targets()
        .await
        .unwrap_or_default()
        .into_iter()
        .filter(|t| t.target_type == "page")
        .collect()
}

/// Executes a unified `/browser` command (`status`, `launch`, `tabs`, `close`, `open`, `navigate`,
/// `click`, `type`, `extract`, `screenshot`, or multi-step `AgentGoal` automation).
/// Never falls back to `--research` on unrecognized `/browser <subcommand>` inputs.
pub async fn execute_browser_command(
    input: &str,
    cdp_port: u16,
    auto_launch: bool,
) -> BrowserCommandResult {
    let port = if cdp_port == 0 { 9222 } else { cdp_port };
    let body = strip_browser_command_prefix(input);

    if body.is_empty() || body.eq_ignore_ascii_case("status") {
        return browser_status_report(port).await;
    }

    if body.eq_ignore_ascii_case("help")
        || body.eq_ignore_ascii_case("--help")
        || body.eq_ignore_ascii_case("-h")
    {
        return BrowserCommandResult {
            status: "ok".to_string(),
            action: "help".to_string(),
            url: None,
            cdp_port: port,
            browser_launched: false,
            tabs: Vec::new(),
            extracted_text: None,
            markdown: browser_usage_markdown(port),
            error: None,
        };
    }

    let (cmd_raw, arg_rest) = split_first_token_quoted(body);
    let cmd = cmd_raw.to_ascii_lowercase();

    match cmd.as_str() {
        "launch" | "start" => {
            if !arg_rest.is_empty() {
                if let Err(err) = normalize_browser_url_or_domain(&arg_rest) {
                    return BrowserCommandResult {
                        status: "blocked".to_string(),
                        action: "launch".to_string(),
                        url: None,
                        cdp_port: port,
                        browser_launched: false,
                        tabs: Vec::new(),
                        extracted_text: None,
                        markdown: format!("❌ Blocked unsafe launch URL: {}", err),
                        error: Some(err),
                    };
                }
            }
            let init_url = if arg_rest.is_empty() {
                None
            } else {
                normalize_browser_url_or_domain(&arg_rest).ok()
            };
            match super::hackerone_cdp::ensure_general_cdp_browser(init_url.as_deref(), port, true).await {
                Ok((cdp, launched)) => {
                    let tabs = collect_page_tabs(&cdp).await;
                    let active_url = tabs.first().map(|t| t.url.clone()).or(init_url);
                    BrowserCommandResult {
                        status: "ok".to_string(),
                        action: "launch".to_string(),
                        url: active_url.clone(),
                        cdp_port: port,
                        browser_launched: launched,
                        tabs: tabs.clone(),
                        extracted_text: None,
                        markdown: format!(
                            "### 🌐 HugOS Browser Ready\n\n\
                             - **CDP Endpoint**: `http://127.0.0.1:{}`\n\
                             - **Launched New Instance**: `{}`\n\
                             - **Active Tabs**: {}\n\
                             - **Current URL**: `{}`",
                            port,
                            launched,
                            tabs.len(),
                            active_url.as_deref().unwrap_or("about:blank")
                        ),
                        error: None,
                    }
                }
                Err(err) => BrowserCommandResult {
                    status: "error".to_string(),
                    action: "launch".to_string(),
                    url: init_url,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ Failed to launch HugOS Browser on CDP port `{}`: {}", port, err),
                    error: Some(err),
                },
            }
        }
        "tabs" | "list" => {
            let cdp = CdpClient::new("127.0.0.1", port);
            if !cdp.is_available().await {
                let err = format!(
                    "HugOS Browser CDP is offline on 127.0.0.1:{}. Run `/browser launch` or `/browser open <url>` first.",
                    port
                );
                return BrowserCommandResult {
                    status: "offline".to_string(),
                    action: "tabs".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("⚠️ {}", err),
                    error: Some(err),
                };
            }
            let tabs = collect_page_tabs(&cdp).await;
            let mut md = format!("### 📑 Open Browser Tabs ({})\n\n", tabs.len());
            if tabs.is_empty() {
                md.push_str("_No page tabs open._\n");
            } else {
                md.push_str("| # | Title | URL | ID |\n|---|---|---|---|\n");
                for (idx, t) in tabs.iter().enumerate() {
                    let title_clean = t.title.replace('|', " ").replace('\n', " ");
                    md.push_str(&format!(
                        "| {} | {} | `{}` | `{}` |\n",
                        idx + 1,
                        if title_clean.trim().is_empty() { "(untitled)" } else { title_clean.trim() },
                        t.url,
                        t.id
                    ));
                }
            }
            BrowserCommandResult {
                status: "ok".to_string(),
                action: "tabs".to_string(),
                url: tabs.first().map(|t| t.url.clone()),
                cdp_port: port,
                browser_launched: false,
                tabs,
                extracted_text: None,
                markdown: md,
                error: None,
            }
        }
        "close" => {
            let cdp = CdpClient::new("127.0.0.1", port);
            if !cdp.is_available().await {
                let err = format!("HugOS Browser CDP is offline on 127.0.0.1:{}.", port);
                return BrowserCommandResult {
                    status: "offline".to_string(),
                    action: "close".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("⚠️ {}", err),
                    error: Some(err),
                };
            }
            let tabs = collect_page_tabs(&cdp).await;
            if tabs.is_empty() {
                let err = "No open page tabs to close.".to_string();
                return BrowserCommandResult {
                    status: "error".to_string(),
                    action: "close".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("⚠️ {}", err),
                    error: Some(err),
                };
            }
            let target_tab = if arg_rest.trim().is_empty() {
                Some(&tabs[0])
            } else if let Ok(idx1) = arg_rest.trim().parse::<usize>() {
                idx1.checked_sub(1).and_then(|i| tabs.get(i))
            } else {
                tabs.iter().find(|t| t.id == arg_rest.trim())
            };
            let Some(tab) = target_tab else {
                let err = format!("Tab '{}' not found.", arg_rest.trim());
                return BrowserCommandResult {
                    status: "error".to_string(),
                    action: "close".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs,
                    extracted_text: None,
                    markdown: format!("❌ {}", err),
                    error: Some(err),
                };
            };
            let closed_id = tab.id.clone();
            let closed_url = tab.url.clone();
            match cdp.close_target(&closed_id).await {
                Ok(()) => {
                    let remaining = collect_page_tabs(&cdp).await;
                    BrowserCommandResult {
                        status: "ok".to_string(),
                        action: "close".to_string(),
                        url: Some(closed_url.clone()),
                        cdp_port: port,
                        browser_launched: false,
                        tabs: remaining.clone(),
                        extracted_text: None,
                        markdown: format!(
                            "✅ Closed tab `{}` (`{}`). Remaining tabs: {}.",
                            closed_id,
                            closed_url,
                            remaining.len()
                        ),
                        error: None,
                    }
                }
                Err(err) => BrowserCommandResult {
                    status: "error".to_string(),
                    action: "close".to_string(),
                    url: Some(closed_url),
                    cdp_port: port,
                    browser_launched: false,
                    tabs,
                    extracted_text: None,
                    markdown: format!("❌ Failed to close tab `{}`: {}", closed_id, err),
                    error: Some(err),
                },
            }
        }
        "open" | "navigate" | "goto" | "visit" => {
            if arg_rest.trim().is_empty() {
                let err = format!("Missing URL or domain for `/browser {}`.", cmd);
                return BrowserCommandResult {
                    status: "error".to_string(),
                    action: cmd,
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ {}\n\n{}", err, browser_usage_markdown(port)),
                    error: Some(err),
                };
            }
            let norm_url = match normalize_browser_url_or_domain(&arg_rest) {
                Ok(u) => u,
                Err(err) => {
                    return BrowserCommandResult {
                        status: "blocked".to_string(),
                        action: cmd,
                        url: None,
                        cdp_port: port,
                        browser_launched: false,
                        tabs: Vec::new(),
                        extracted_text: None,
                        markdown: format!("❌ {}", err),
                        error: Some(err),
                    };
                }
            };
            execute_open_or_navigate(&cmd, &norm_url, port, auto_launch).await
        }
        "click" => {
            if arg_rest.trim().is_empty() {
                let err = "Missing click target (e.g. `/browser click [1]`, `/browser click #submit`, `/browser click \"Sign In\"`).".to_string();
                return BrowserCommandResult {
                    status: "error".to_string(),
                    action: "click".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ {}", err),
                    error: Some(err),
                };
            }
            if let Some(haz) = super::agent::SafetyClassifier::is_critical_hazard(&arg_rest) {
                let err = format!("Blocked critical hazard in click target ({}): '{}'", haz, arg_rest);
                return BrowserCommandResult {
                    status: "blocked".to_string(),
                    action: "click".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("🛑 {}", err),
                    error: Some(err),
                };
            }
            if super::agent::SafetyClassifier::is_sensitive(&arg_rest) {
                let reason = format!(
                    "HITL safety gate paused sensitive click target '{}'. Confirm manually in HugOS Browser.",
                    arg_rest
                );
                return BrowserCommandResult {
                    status: "hitl_paused".to_string(),
                    action: "click".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("⏸️ {}", reason),
                    error: Some(reason),
                };
            }
            match super::hackerone_cdp::ensure_general_cdp_browser(None, port, auto_launch).await {
                Ok((cdp, launched)) => {
                    let mut suite = BrowserToolSuite::new(port);
                    let target = parse_element_target_arg(&arg_rest);
                    if matches!(target, ElementTarget::ByMark(_)) {
                        let _ = suite.get_clean_dom(None).await;
                    }
                    let res = suite.click(target).await;
                    let tabs = collect_page_tabs(&cdp).await;
                    let active_url = tabs.first().map(|t| t.url.clone());
                    match res {
                        Ok(msg) => BrowserCommandResult {
                            status: "ok".to_string(),
                            action: "click".to_string(),
                            url: active_url,
                            cdp_port: port,
                            browser_launched: launched,
                            tabs,
                            extracted_text: None,
                            markdown: format!("✅ {}", msg),
                            error: None,
                        },
                        Err(err) => BrowserCommandResult {
                            status: "error".to_string(),
                            action: "click".to_string(),
                            url: active_url,
                            cdp_port: port,
                            browser_launched: launched,
                            tabs,
                            extracted_text: None,
                            markdown: format!("❌ Click failed: {}", err),
                            error: Some(err),
                        },
                    }
                }
                Err(err) => BrowserCommandResult {
                    status: "error".to_string(),
                    action: "click".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ CDP unavailable: {}", err),
                    error: Some(err),
                },
            }
        }
        "type" => {
            if arg_rest.trim().is_empty() {
                let err = "Missing target and text (e.g. `/browser type #search \"rust\"`).".to_string();
                return BrowserCommandResult {
                    status: "error".to_string(),
                    action: "type".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ {}", err),
                    error: Some(err),
                };
            }
            let (first_arg, rest_text) = split_first_token_quoted(&arg_rest);
            let (target_opt, text_to_type) = if rest_text.trim().is_empty() {
                (None, first_arg)
            } else {
                let unquoted = rest_text
                    .trim()
                    .trim_matches(|c| c == '"' || c == '\'')
                    .to_string();
                (Some(parse_element_target_arg(&first_arg)), unquoted)
            };
            if let Some(haz) = super::agent::SafetyClassifier::is_critical_hazard(&text_to_type) {
                let err = format!("Blocked critical hazard in typed text ({})", haz);
                return BrowserCommandResult {
                    status: "blocked".to_string(),
                    action: "type".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("🛑 {}", err),
                    error: Some(err),
                };
            }
            match super::hackerone_cdp::ensure_general_cdp_browser(None, port, auto_launch).await {
                Ok((cdp, launched)) => {
                    let mut suite = BrowserToolSuite::new(port);
                    if matches!(target_opt, Some(ElementTarget::ByMark(_))) {
                        let _ = suite.get_clean_dom(None).await;
                    }
                    let res = suite.type_text(target_opt, &text_to_type).await;
                    let tabs = collect_page_tabs(&cdp).await;
                    let active_url = tabs.first().map(|t| t.url.clone());
                    match res {
                        Ok(msg) => BrowserCommandResult {
                            status: "ok".to_string(),
                            action: "type".to_string(),
                            url: active_url,
                            cdp_port: port,
                            browser_launched: launched,
                            tabs,
                            extracted_text: None,
                            markdown: format!("✅ {}", msg),
                            error: None,
                        },
                        Err(err) => BrowserCommandResult {
                            status: "error".to_string(),
                            action: "type".to_string(),
                            url: active_url,
                            cdp_port: port,
                            browser_launched: launched,
                            tabs,
                            extracted_text: None,
                            markdown: format!("❌ Type failed: {}", err),
                            error: Some(err),
                        },
                    }
                }
                Err(err) => BrowserCommandResult {
                    status: "error".to_string(),
                    action: "type".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ CDP unavailable: {}", err),
                    error: Some(err),
                },
            }
        }
        "extract" | "scrape" => {
            let clean_arg = arg_rest.trim();
            let maybe_url = if clean_arg.is_empty() || clean_arg.eq_ignore_ascii_case("tables") {
                None
            } else if let Some(rest) = clean_arg.strip_prefix("tables").map(str::trim).filter(|s| !s.is_empty()) {
                Some(rest)
            } else {
                Some(clean_arg)
            };

            let launched_flag;
            if let Some(raw_u) = maybe_url {
                let norm_url = match normalize_browser_url_or_domain(raw_u) {
                    Ok(u) => u,
                    Err(err) => {
                        return BrowserCommandResult {
                            status: "blocked".to_string(),
                            action: "extract".to_string(),
                            url: None,
                            cdp_port: port,
                            browser_launched: false,
                            tabs: Vec::new(),
                            extracted_text: None,
                            markdown: format!("❌ {}", err),
                            error: Some(err),
                        };
                    }
                };
                match super::hackerone_cdp::ensure_general_cdp_browser(Some(&norm_url), port, auto_launch).await {
                    Ok((cdp, launched)) => {
                        launched_flag = launched;
                        if !launched {
                            if let Ok(tab) = cdp.get_or_create_page_target().await {
                                let _ = cdp.navigate(&tab, &norm_url).await;
                                tokio::time::sleep(tokio::time::Duration::from_millis(350)).await;
                            }
                        }
                    }
                    Err(err) => {
                        return BrowserCommandResult {
                            status: "error".to_string(),
                            action: "extract".to_string(),
                            url: Some(norm_url),
                            cdp_port: port,
                            browser_launched: false,
                            tabs: Vec::new(),
                            extracted_text: None,
                            markdown: format!("❌ CDP unavailable: {}", err),
                            error: Some(err),
                        };
                    }
                }
            } else {
                match super::hackerone_cdp::ensure_general_cdp_browser(None, port, auto_launch).await {
                    Ok((_cdp, launched)) => launched_flag = launched,
                    Err(err) => {
                        return BrowserCommandResult {
                            status: "error".to_string(),
                            action: "extract".to_string(),
                            url: None,
                            cdp_port: port,
                            browser_launched: false,
                            tabs: Vec::new(),
                            extracted_text: None,
                            markdown: format!("❌ CDP unavailable: {}", err),
                            error: Some(err),
                        };
                    }
                }
            }

            let cdp = CdpClient::new("127.0.0.1", port);
            let target = match cdp.get_or_create_page_target().await {
                Ok(t) => t,
                Err(err) => {
                    return BrowserCommandResult {
                        status: "error".to_string(),
                        action: "extract".to_string(),
                        url: None,
                        cdp_port: port,
                        browser_launched: launched_flag,
                        tabs: Vec::new(),
                        extracted_text: None,
                        markdown: format!("❌ Failed to get active tab: {}", err),
                        error: Some(err),
                    };
                }
            };
            let html = match cdp.get_html(&target).await {
                Ok(h) => h,
                Err(err) => {
                    return BrowserCommandResult {
                        status: "error".to_string(),
                        action: "extract".to_string(),
                        url: Some(target.url.clone()),
                        cdp_port: port,
                        browser_launched: launched_flag,
                        tabs: collect_page_tabs(&cdp).await,
                        extracted_text: None,
                        markdown: format!("❌ Failed to read page HTML: {}", err),
                        error: Some(err),
                    };
                }
            };
            let pruned = DomPruner::prune_html(&html, &DomPrunerOptions::default());
            let tables = TableExtractor::extract_from_html(&html);
            let tabs = collect_page_tabs(&cdp).await;
            let active_url = tabs.first().map(|t| t.url.clone()).unwrap_or_else(|| target.url.clone());

            let mut md = format!(
                "### 📋 Extracted Page Content (`{}`)\n\n\
                 - **Interactive Elements**: {} (token reduction `{:.1}%`)\n\
                 - **Extracted Tables**: {}\n\n",
                active_url,
                pruned.interactive_elements.len(),
                pruned.token_reduction_pct,
                tables.len()
            );
            for t in tables.iter().take(3) {
                md.push_str(&format!("- {}\n", t.summary()));
            }
            let preview: String = pruned.text.chars().take(4000).collect();
            md.push_str(&format!("\n```text\n{}\n```", preview));

            BrowserCommandResult {
                status: "ok".to_string(),
                action: "extract".to_string(),
                url: Some(active_url),
                cdp_port: port,
                browser_launched: launched_flag,
                tabs,
                extracted_text: Some(pruned.text),
                markdown: md,
                error: None,
            }
        }
        "screenshot" => {
            match super::hackerone_cdp::ensure_general_cdp_browser(None, port, auto_launch).await {
                Ok((cdp, launched)) => {
                    let target = match cdp.get_or_create_page_target().await {
                        Ok(t) => t,
                        Err(err) => {
                            return BrowserCommandResult {
                                status: "error".to_string(),
                                action: "screenshot".to_string(),
                                url: None,
                                cdp_port: port,
                                browser_launched: launched,
                                tabs: collect_page_tabs(&cdp).await,
                                extracted_text: None,
                                markdown: format!("❌ Failed to get active tab: {}", err),
                                error: Some(err),
                            };
                        }
                    };
                    let tabs = collect_page_tabs(&cdp).await;
                    match cdp.capture_screenshot(&target).await {
                        Ok(b64) => {
                            let bytes = decode_base64_png(&b64).unwrap_or_default();
                            let out_dir = std::env::var("LOCALAPPDATA")
                                .ok()
                                .filter(|s| !s.trim().is_empty())
                                .map(|s| std::path::PathBuf::from(s).join("HugOS IDE").join("reports"))
                                .unwrap_or_else(std::env::temp_dir);
                            let _ = std::fs::create_dir_all(&out_dir);
                            let ts = chrono::Utc::now().format("%Y%m%d_%H%M%S");
                            let out_path = out_dir.join(format!("browser_screenshot_{}.png", ts));
                            let path_str = if !bytes.is_empty() && std::fs::write(&out_path, &bytes).is_ok() {
                                out_path.to_string_lossy().into_owned()
                            } else {
                                format!("base64:{}chars", b64.len())
                            };
                            BrowserCommandResult {
                                status: "ok".to_string(),
                                action: "screenshot".to_string(),
                                url: Some(target.url.clone()),
                                cdp_port: port,
                                browser_launched: launched,
                                tabs,
                                extracted_text: Some(path_str.clone()),
                                markdown: format!(
                                    "📸 Captured viewport screenshot of `{}` ({} bytes) -> `{}`",
                                    target.url,
                                    bytes.len(),
                                    path_str
                                ),
                                error: None,
                            }
                        }
                        Err(err) => BrowserCommandResult {
                            status: "error".to_string(),
                            action: "screenshot".to_string(),
                            url: Some(target.url),
                            cdp_port: port,
                            browser_launched: launched,
                            tabs,
                            extracted_text: None,
                            markdown: format!("❌ Screenshot failed: {}", err),
                            error: Some(err),
                        },
                    }
                }
                Err(err) => BrowserCommandResult {
                    status: "error".to_string(),
                    action: "screenshot".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ CDP unavailable: {}", err),
                    error: Some(err),
                },
            }
        }
        "goal" | "agent" | "run" => {
            if arg_rest.trim().is_empty() {
                let err = "Missing instruction for `/browser goal <instruction>`.".to_string();
                return BrowserCommandResult {
                    status: "error".to_string(),
                    action: "agent_goal".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ {}", err),
                    error: Some(err),
                };
            }
            execute_browser_agent_goal(&arg_rest, port, auto_launch).await
        }
        _ => {
            // 1. Bare URL or domain? (e.g. `/browser https://example.com`, `/browser example.com`, `/browser localhost:3000`)
            if arg_rest.is_empty() {
                if let Ok(norm_url) = normalize_browser_url_or_domain(body) {
                    return execute_open_or_navigate("open", &norm_url, port, auto_launch).await;
                }
                // Explicitly reject unsafe bare URLs (e.g. `/browser file:///etc/passwd`)
                if body.contains("://")
                    || body.to_ascii_lowercase().starts_with("javascript:")
                    || body.to_ascii_lowercase().starts_with("data:")
                    || body.to_ascii_lowercase().starts_with("about:")
                    || body.to_ascii_lowercase().starts_with("chrome:")
                    || body.to_ascii_lowercase().starts_with("file:")
                {
                    let err = normalize_browser_url_or_domain(body).unwrap_err();
                    return BrowserCommandResult {
                        status: "blocked".to_string(),
                        action: "open".to_string(),
                        url: None,
                        cdp_port: port,
                        browser_launched: false,
                        tabs: Vec::new(),
                        extracted_text: None,
                        markdown: format!("❌ {}", err),
                        error: Some(err),
                    };
                }
            }

            // 2. Multi-step natural-language AgentGoal?
            if is_natural_language_browser_goal(&cmd, body) {
                return execute_browser_agent_goal(body, port, auto_launch).await;
            }

            // 3. Unrecognized `/browser <subcommand>` — NEVER fall through to `--research`
            let err = format!(
                "Unrecognized `/browser` subcommand '{}'. Supported subcommands: status, launch, tabs, open, navigate, click, type, extract, screenshot, close, goal.",
                cmd_raw
            );
            BrowserCommandResult {
                status: "error".to_string(),
                action: "unknown_subcommand".to_string(),
                url: None,
                cdp_port: port,
                browser_launched: false,
                tabs: Vec::new(),
                extracted_text: None,
                markdown: format!("❌ {}\n\n{}", err, browser_usage_markdown(port)),
                error: Some(err),
            }
        }
    }
}

async fn execute_open_or_navigate(
    action_name: &str,
    norm_url: &str,
    port: u16,
    auto_launch: bool,
) -> BrowserCommandResult {
    match super::hackerone_cdp::ensure_general_cdp_browser(Some(norm_url), port, auto_launch).await {
        Ok((cdp, launched)) => {
            if !launched {
                let target = match cdp.get_or_create_page_target().await {
                    Ok(t) => t,
                    Err(err) => {
                        return BrowserCommandResult {
                            status: "error".to_string(),
                            action: action_name.to_string(),
                            url: Some(norm_url.to_string()),
                            cdp_port: port,
                            browser_launched: false,
                            tabs: Vec::new(),
                            extracted_text: None,
                            markdown: format!("❌ Failed to acquire browser tab: {}", err),
                            error: Some(err),
                        };
                    }
                };
                if let Err(err) = cdp.navigate(&target, norm_url).await {
                    return BrowserCommandResult {
                        status: "error".to_string(),
                        action: action_name.to_string(),
                        url: Some(norm_url.to_string()),
                        cdp_port: port,
                        browser_launched: false,
                        tabs: collect_page_tabs(&cdp).await,
                        extracted_text: None,
                        markdown: format!("❌ Navigation to `{}` failed: {}", norm_url, err),
                        error: Some(err),
                    };
                }
            }
            tokio::time::sleep(tokio::time::Duration::from_millis(350)).await;
            let tabs = collect_page_tabs(&cdp).await;
            let active_tab = tabs.first().cloned();
            let (title, extracted_text) = if let Some(ref tab) = active_tab {
                let title = cdp.get_title(tab).await.unwrap_or_default();
                let html = cdp.get_html(tab).await.unwrap_or_default();
                let pruned = if html.is_empty() {
                    String::new()
                } else {
                    DomPruner::prune_html(&html, &DomPrunerOptions::default()).text
                };
                (title, if pruned.is_empty() { None } else { Some(pruned) })
            } else {
                (String::new(), None)
            };
            let current_url = active_tab
                .as_ref()
                .map(|t| t.url.clone())
                .unwrap_or_else(|| norm_url.to_string());
            let preview = extracted_text
                .as_deref()
                .map(|s| s.chars().take(1500).collect::<String>())
                .unwrap_or_default();
            let md = if preview.is_empty() {
                format!(
                    "### 🌐 Navigated to `{}`\n\n- **Title**: {}\n- **CDP Port**: `{}`\n- **Browser Launched**: `{}`\n- **Open Tabs**: {}",
                    current_url,
                    if title.trim().is_empty() { "(loading)" } else { title.trim() },
                    port,
                    launched,
                    tabs.len()
                )
            } else {
                format!(
                    "### 🌐 Navigated to `{}`\n\n- **Title**: {}\n- **CDP Port**: `{}`\n- **Browser Launched**: `{}`\n- **Open Tabs**: {}\n\n```text\n{}\n```",
                    current_url,
                    if title.trim().is_empty() { "(untitled)" } else { title.trim() },
                    port,
                    launched,
                    tabs.len(),
                    preview
                )
            };
            BrowserCommandResult {
                status: "ok".to_string(),
                action: action_name.to_string(),
                url: Some(current_url),
                cdp_port: port,
                browser_launched: launched,
                tabs,
                extracted_text,
                markdown: md,
                error: None,
            }
        }
        Err(err) => BrowserCommandResult {
            status: "error".to_string(),
            action: action_name.to_string(),
            url: Some(norm_url.to_string()),
            cdp_port: port,
            browser_launched: false,
            tabs: Vec::new(),
            extracted_text: None,
            markdown: format!("❌ Unable to open `{}` via HugOS Browser CDP: {}", norm_url, err),
            error: Some(err),
        },
    }
}

async fn execute_browser_agent_goal(
    instruction: &str,
    port: u16,
    auto_launch: bool,
) -> BrowserCommandResult {
    if let Some(haz) = super::agent::SafetyClassifier::is_critical_hazard(instruction) {
        let err = format!("Blocked critical hazard in browser goal ({})", haz);
        return BrowserCommandResult {
            status: "blocked".to_string(),
            action: "agent_goal".to_string(),
            url: None,
            cdp_port: port,
            browser_launched: false,
            tabs: Vec::new(),
            extracted_text: None,
            markdown: format!("🛑 {}", err),
            error: Some(err),
        };
    }

    let mut initial_url: Option<String> = None;
    for raw_u in extract_embedded_urls_for_goal(instruction) {
        match super::hackerone_cdp::validate_general_browser_url(&raw_u) {
            Ok(valid) => {
                if initial_url.is_none() {
                    initial_url = Some(valid);
                }
            }
            Err(err) => {
                return BrowserCommandResult {
                    status: "blocked".to_string(),
                    action: "agent_goal".to_string(),
                    url: None,
                    cdp_port: port,
                    browser_launched: false,
                    tabs: Vec::new(),
                    extracted_text: None,
                    markdown: format!("❌ {}", err),
                    error: Some(err),
                };
            }
        }
    }

    match super::hackerone_cdp::ensure_general_cdp_browser(initial_url.as_deref(), port, auto_launch).await {
        Ok((cdp, launched)) => {
            if !launched {
                if let Some(ref u) = initial_url {
                    if let Ok(tab) = cdp.get_or_create_page_target().await {
                        let _ = cdp.navigate(&tab, u).await;
                    }
                }
            }
            let goal = super::agent::AgentGoal {
                instruction: instruction.to_string(),
                max_steps: 5,
                human_in_the_loop: true,
            };
            let mut agent = super::agent::AutonomousBrowserAgent::new(goal, port);
            if let Some(ref u) = initial_url {
                agent.current_url = u.clone();
            } else if let Ok(tab) = cdp.get_or_create_page_target().await {
                agent.current_url = tab.url;
            }
            agent.start();

            let mut step_lines = Vec::new();
            let mut status_str = "ok".to_string();
            let mut err_opt: Option<String> = None;

            for _ in 0..5 {
                match agent.step().await {
                    Ok(step_act) => {
                        step_lines.push(format!(
                            "- Step {}: `{:?}` — {}",
                            step_act.step_number, step_act.action, step_act.rationale
                        ));
                        match agent.status() {
                            super::agent::AgentState::WaitingForHumanApproval { reason, .. } => {
                                status_str = "hitl_paused".to_string();
                                err_opt = Some(reason);
                                break;
                            }
                            super::agent::AgentState::Completed { .. } => break,
                            super::agent::AgentState::Aborted { reason } => {
                                status_str = "aborted".to_string();
                                err_opt = Some(reason);
                                break;
                            }
                            _ => {}
                        }
                    }
                    Err(e) => {
                        status_str = "error".to_string();
                        err_opt = Some(e);
                        break;
                    }
                }
            }

            let tabs = collect_page_tabs(&cdp).await;
            let active_url = tabs
                .first()
                .map(|t| t.url.clone())
                .or(Some(agent.current_url.clone()));
            let summary_text = step_lines.join("\n");
            let md = format!(
                "### 🤖 HugOS Browser Agent Goal\n\n\
                 - **Goal**: {}\n\
                 - **Status**: `{}`\n\
                 - **Current URL**: `{}`\n\n\
                 **Steps:**\n{}",
                instruction,
                status_str,
                active_url.as_deref().unwrap_or("about:blank"),
                if summary_text.is_empty() { "- (no steps executed)".to_string() } else { summary_text.clone() }
            );
            BrowserCommandResult {
                status: status_str,
                action: "agent_goal".to_string(),
                url: active_url,
                cdp_port: port,
                browser_launched: launched,
                tabs,
                extracted_text: if summary_text.is_empty() { None } else { Some(summary_text) },
                markdown: md,
                error: err_opt,
            }
        }
        Err(err) => BrowserCommandResult {
            status: "error".to_string(),
            action: "agent_goal".to_string(),
            url: initial_url,
            cdp_port: port,
            browser_launched: false,
            tabs: Vec::new(),
            extracted_text: None,
            markdown: format!("❌ CDP unavailable for browser goal: {}", err),
            error: Some(err),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_browser_tool_suite_action_dispatch() {
        let mut suite = BrowserToolSuite::new(9999); // Offline mock port
        let res = suite
            .execute_action(BrowserAction::Navigate {
                url: "https://example.com".to_string(),
            })
            .await;

        assert!(res.success);
        assert!(res.message.contains("https://example.com"));
    }

    #[tokio::test]
    async fn test_extract_tables_from_sample_html() {
        let _suite = BrowserToolSuite::new(9999);
        // Direct extraction test
        let sample_html = r#"
            <table>
                <tr><th>Col A</th><th>Col B</th></tr>
                <tr><td>1</td><td>2</td></tr>
            </table>
        "#;
        let tables = TableExtractor::extract_from_html(sample_html);
        assert_eq!(tables.len(), 1);
        assert_eq!(tables[0].headers, vec!["Col A", "Col B"]);
    }

    #[test]
    fn test_normalize_browser_url_or_domain() {
        assert_eq!(
            normalize_browser_url_or_domain("example.com").unwrap(),
            "https://example.com"
        );
        assert_eq!(
            normalize_browser_url_or_domain("localhost:3000/login").unwrap(),
            "http://localhost:3000/login"
        );
        assert_eq!(
            normalize_browser_url_or_domain("127.0.0.1:8080/health").unwrap(),
            "http://127.0.0.1:8080/health"
        );
        assert_eq!(
            normalize_browser_url_or_domain("ww.google.com").unwrap(),
            "https://www.google.com"
        );
        assert!(normalize_browser_url_or_domain("file:///etc/passwd").is_err());
        assert!(normalize_browser_url_or_domain("javascript:alert(1)").is_err());
        let imds_url = format!("http://{}.{}.{}.{}/latest/meta-data/", 169, 254, 169, 254);
        assert!(normalize_browser_url_or_domain(&imds_url).is_err());
        assert!(normalize_browser_url_or_domain("unknowncmd").is_err());
    }

    #[tokio::test]
    async fn test_execute_browser_command_status_and_unknown_subcommand_never_research() {
        let st = execute_browser_command("", 19999, false).await;
        assert_eq!(st.action, "status");
        assert_eq!(st.status, "offline");
        assert_eq!(st.cdp_port, 19999);
        assert!(st.markdown.contains("HugOS Browser Status"));

        let unk = execute_browser_command("/browser frobnicate", 19999, false).await;
        assert_eq!(unk.action, "unknown_subcommand");
        assert_eq!(unk.status, "error");
        assert!(unk.error.as_deref().unwrap_or("").contains("Unrecognized"));

        let imds_cmd = format!("open http://{}.{}.{}.{}/latest/meta-data/", 169, 254, 169, 254);
        let blk = execute_browser_command(&imds_cmd, 19999, false).await;
        assert_eq!(blk.status, "blocked");
    }
}
