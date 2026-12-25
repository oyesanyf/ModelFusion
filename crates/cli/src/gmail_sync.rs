//! Strictly read-only Gmail REST v1 synchronization for Threat Hunt Director.
//!
//! Security & Safety Invariants:
//! - HTTP `GET`-only to Gmail API (`gmail.googleapis.com`) and OAuth `tokeninfo` — zero POST/PUT/PATCH/DELETE.
//! - Strict OAuth scope gate: requires `https://www.googleapis.com/auth/gmail.readonly` and fails closed
//!   on ANY write/send/modify/compose/full-mail scope (`gmail.send`, `gmail.modify`, `gmail.compose`, `mail.google.com`, etc.).
//! - Verifies both token JSON `scope`/`scopes` fields and env-var `RFCHUNT_GMAIL_ACCESS_TOKEN` via
//!   `GET https://oauth2.googleapis.com/tokeninfo?access_token=...`.
//! - Filters strictly by `@hackerone.com` and `@github.com` senders.
//! - Scrubs secrets and PII from snippets/subjects before returning `DirectorInboxDelta` records.

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

pub const GMAIL_READONLY_SCOPE: &str = "https://www.googleapis.com/auth/gmail.readonly";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DirectorInboxDelta {
    pub message_id: String,
    pub sender: String,
    pub subject: String,
    pub received_at: String,
    pub kind: String,
    pub program_handle: Option<String>,
    pub hackerone_url: Option<String>,
    pub snippet: String,
    pub priority_score: f64,
    #[serde(default)]
    pub discovered_rules: Vec<String>,
    #[serde(default)]
    pub testing_freeze_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct RfchuntTestingFreezeEntry {
    #[serde(default)]
    pub program_handle: String,
    #[serde(default)]
    pub freeze_start_utc: String,
    #[serde(default)]
    pub freeze_end_utc: String,
    #[serde(default, alias = "reason")]
    pub summary: String,
    #[serde(default)]
    pub received_at: String,
    #[serde(default)]
    pub internal_date_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct RfchuntRoeOverride {
    #[serde(default)]
    pub program_handle: String,
    #[serde(default)]
    pub required_headers: Vec<String>,
    #[serde(default)]
    pub requires_wearehackerone_email: bool,
    #[serde(default)]
    pub no_third_party_vendors: bool,
    #[serde(default)]
    pub stop_at_security_boundary: bool,
    #[serde(default)]
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct RfchuntPolicyRuleSummary {
    #[serde(default)]
    pub rule_id: String,
    #[serde(default)]
    pub program_handle: String,
    #[serde(default)]
    pub report_id: String,
    #[serde(default)]
    pub tag: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub enforced: bool,
}

fn default_hourly_sync_interval_sec() -> u64 {
    3600
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct RfchuntHourlySyncMetadata {
    #[serde(default)]
    pub last_sync_at: String,
    #[serde(default = "default_hourly_sync_interval_sec")]
    pub interval_sec: u64,
    #[serde(default)]
    pub synced_rule_count: usize,
}

impl Default for RfchuntHourlySyncMetadata {
    fn default() -> Self {
        Self {
            last_sync_at: String::new(),
            interval_sec: 3600,
            synced_rule_count: 0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct RfchuntEmailRulesSnapshot {
    #[serde(default)]
    pub schema: String,
    #[serde(default)]
    pub updated_at_utc: String,
    #[serde(default)]
    pub active_rule_flags: BTreeMap<String, bool>,
    #[serde(default)]
    pub failure_tag_counts: BTreeMap<String, u64>,
    #[serde(default)]
    pub testing_freezes: Vec<RfchuntTestingFreezeEntry>,
    #[serde(default, alias = "roe_overrides")]
    pub program_roe_overrides: BTreeMap<String, RfchuntRoeOverride>,
    #[serde(default)]
    pub deprecated_components: Vec<String>,
    #[serde(default)]
    pub policy_rules: Vec<RfchuntPolicyRuleSummary>,
    #[serde(default)]
    pub hourly_sync: RfchuntHourlySyncMetadata,
}

fn parse_freeze_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    if let Ok(dt) = DateTime::parse_from_rfc2822(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    // Support HackerOne email human-readable freeze timestamps (e.g. "Dec 22, 2026 7:00PM EST", "Jan 7, 2027 19:00 EST")
    let (body, tz_offset_hours) = if let Some(rest) = trimmed.strip_suffix(" EST") {
        (rest.trim(), -5i64)
    } else if let Some(rest) = trimmed.strip_suffix(" EDT") {
        (rest.trim(), -4i64)
    } else if let Some(rest) = trimmed.strip_suffix(" UTC") {
        (rest.trim(), 0i64)
    } else {
        (trimmed, 0i64)
    };
    let clean = body.replace("  ", " ");
    for fmt in [
        "%b %d, %Y %I:%M%p",
        "%b %d, %Y %I:%M %p",
        "%b %d, %Y %H:%M",
        "%B %d, %Y %I:%M%p",
        "%B %d, %Y %I:%M %p",
        "%B %d, %Y %H:%M",
        "%Y-%m-%d %H:%M",
    ] {
        if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(&clean, fmt) {
            let utc_dt = DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc)
                - ChronoDuration::hours(tz_offset_hours);
            return Some(utc_dt);
        }
    }
    None
}

impl RfchuntTestingFreezeEntry {
    /// Returns true if this freeze entry is active at `now` (fail-closed on open/dateless bounds).
    pub fn is_active_at(&self, now: DateTime<Utc>) -> bool {
        let start = parse_freeze_timestamp(&self.freeze_start_utc);
        let end = parse_freeze_timestamp(&self.freeze_end_utc);
        match (start, end) {
            (Some(s), Some(e)) => now >= s && now <= e,
            (None, Some(e)) => now <= e,
            (Some(s), None) => now >= s,
            (None, None) => {
                let recv = if self.internal_date_ms > 0 {
                    DateTime::from_timestamp_millis(self.internal_date_ms)
                } else {
                    parse_freeze_timestamp(&self.received_at)
                };
                match recv {
                    Some(dt) => {
                        now >= (dt - ChronoDuration::days(1))
                            && now <= (dt + ChronoDuration::days(14))
                    }
                    None => true,
                }
            }
        }
    }
}

impl RfchuntEmailRulesSnapshot {
    /// Returns true if `program_handle` (or a `handle_*` / `handle-*` variant) is inside an
    /// active email-announced testing freeze at `now`.
    pub fn is_program_frozen_at(&self, program_handle: &str, now: DateTime<Utc>) -> bool {
        let needle = program_handle.trim().to_ascii_lowercase();
        if needle.is_empty() {
            return false;
        }
        for frz in &self.testing_freezes {
            let fh = frz.program_handle.trim().to_ascii_lowercase();
            if fh.is_empty() {
                continue;
            }
            let handle_matches = fh == needle
                || needle
                    .strip_prefix(fh.as_str())
                    .and_then(|rest| rest.as_bytes().first().copied())
                    .is_some_and(|b| b == b'_' || b == b'-');
            if handle_matches && frz.is_active_at(now) {
                return true;
            }
        }
        false
    }

    /// Returns deduplicated lowercase handles of all programs currently in an active testing freeze.
    pub fn active_frozen_programs_at(&self, now: DateTime<Utc>) -> Vec<String> {
        let mut out = Vec::new();
        for frz in &self.testing_freezes {
            let fh = frz.program_handle.trim().to_ascii_lowercase();
            if !fh.is_empty() && frz.is_active_at(now) && !out.contains(&fh) {
                out.push(fh);
            }
        }
        out
    }

    /// Returns sorted names of all currently active boolean rule flags in the snapshot.
    pub fn active_rule_names(&self) -> Vec<String> {
        self.active_rule_flags
            .iter()
            .filter_map(|(k, v)| if *v { Some(k.clone()) } else { None })
            .collect()
    }

    /// Synthesizes & returns all active/discovered policy rules (explicit `policy_rules` plus
    /// derived rules from `active_rule_flags`, `failure_tag_counts`, `testing_freezes`,
    /// `program_roe_overrides`, and `deprecated_components`).
    pub fn effective_policy_rules(&self) -> Vec<RfchuntPolicyRuleSummary> {
        let mut out = self.policy_rules.clone();
        let push_unique = |list: &mut Vec<RfchuntPolicyRuleSummary>, rule: RfchuntPolicyRuleSummary| {
            if !list.iter().any(|r| r.tag == rule.tag) {
                list.push(rule);
            }
        };
        let flag_on = |k: &str| self.active_rule_flags.get(k).copied().unwrap_or(false);
        let tag_count = |k: &str| self.failure_tag_counts.get(k).copied().unwrap_or(0);

        if flag_on("enforce_helper_string_no_sink_block") || tag_count("helper_returns_string_no_sink") > 0 {
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: "H1-SHOPIFY-4337770-HELPER".to_string(),
                    program_handle: "shopify".to_string(),
                    report_id: "4337770".to_string(),
                    tag: "helper_returns_string_no_sink".to_string(),
                    summary: "Helper returns URL string without deployed HTTP redirect/header sink".to_string(),
                    enforced: true,
                },
            );
        }
        if flag_on("enforce_unchained_open_redirect_block") || tag_count("unchained_open_redirect_ineligible") > 0 {
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: "H1-SHOPIFY-4337770-REDIRECT".to_string(),
                    program_handle: "shopify".to_string(),
                    report_id: "4337770".to_string(),
                    tag: "unchained_open_redirect_ineligible".to_string(),
                    summary: "Unchained open redirect ineligible unless chained with higher-impact vulnerability".to_string(),
                    enforced: true,
                },
            );
        }
        if flag_on("enforce_deprecated_sdk_block")
            || tag_count("deprecated_or_out_of_scope") > 0
            || !self.deprecated_components.is_empty()
        {
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: "H1-DEPRECATED-SDK".to_string(),
                    program_handle: String::new(),
                    report_id: "4337770".to_string(),
                    tag: "deprecated_or_out_of_scope".to_string(),
                    summary: if self.deprecated_components.is_empty() {
                        "Deprecated/retired SDK or out-of-scope component blocked".to_string()
                    } else {
                        format!("Deprecated/retired components blocked: {}", self.deprecated_components.join(", "))
                    },
                    enforced: true,
                },
            );
        }
        if flag_on("enforce_latest_upstream_freshness") || tag_count("stale_checkout_already_fixed_upstream") > 0 {
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: "H1-AUTOMATTIC-4340692".to_string(),
                    program_handle: "automattic".to_string(),
                    report_id: "4340692".to_string(),
                    tag: "stale_checkout_already_fixed_upstream".to_string(),
                    summary: "Target checkout must sync to latest upstream trunk before testing/reporting".to_string(),
                    enforced: true,
                },
            );
        }
        if flag_on("enforce_untrusted_taint_and_poc") || tag_count("hardcoded_constant_no_untrusted_taint") > 0 {
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: "H1-ANTHROPIC-4317190".to_string(),
                    program_handle: "anthropic".to_string(),
                    report_id: "4317190".to_string(),
                    tag: "hardcoded_constant_no_untrusted_taint".to_string(),
                    summary: "Hardcoded constant sink argument without reachable untrusted input excluded".to_string(),
                    enforced: true,
                },
            );
        }
        if flag_on("enforce_live_api_authz_impact_proof")
            || tag_count("offline_outbound_url_rewrite_no_live_authz_impact") > 0
        {
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: "H1-CLOUDFLARE-4337681".to_string(),
                    program_handle: "cloudflare".to_string(),
                    report_id: "4337681".to_string(),
                    tag: "offline_outbound_url_rewrite_no_live_authz_impact".to_string(),
                    summary: "Offline outbound API path rewrite without live unauthorized read/write impact excluded".to_string(),
                    enforced: true,
                },
            );
        }
        for frz in &self.testing_freezes {
            if !frz.program_handle.is_empty() {
                let tag = format!("testing_freeze:{}", frz.program_handle.to_ascii_lowercase());
                push_unique(
                    &mut out,
                    RfchuntPolicyRuleSummary {
                        rule_id: format!("H1-FREEZE-{}", frz.program_handle.to_ascii_uppercase()),
                        program_handle: frz.program_handle.clone(),
                        report_id: String::new(),
                        tag,
                        summary: if frz.summary.is_empty() {
                            format!(
                                "Testing freeze {} -> {}",
                                frz.freeze_start_utc, frz.freeze_end_utc
                            )
                        } else {
                            frz.summary.clone()
                        },
                        enforced: true,
                    },
                );
            }
        }
        for (handle, roe) in &self.program_roe_overrides {
            let tag = format!("roe_override:{}", handle.to_ascii_lowercase());
            push_unique(
                &mut out,
                RfchuntPolicyRuleSummary {
                    rule_id: format!("H1-ROE-{}", handle.to_ascii_uppercase()),
                    program_handle: handle.clone(),
                    report_id: String::new(),
                    tag,
                    summary: format!(
                        "RoE override headers=[{}] wearehackerone={}",
                        roe.required_headers.join(","),
                        roe.requires_wearehackerone_email
                    ),
                    enforced: true,
                },
            );
        }
        out
    }

    /// Computes normalized hourly sync telemetry (`last_sync_at`, `interval_sec`, `synced_rule_count`).
    pub fn effective_hourly_sync(&self) -> RfchuntHourlySyncMetadata {
        let last_sync_at = if !self.hourly_sync.last_sync_at.trim().is_empty() {
            self.hourly_sync.last_sync_at.clone()
        } else {
            self.updated_at_utc.clone()
        };
        let interval_sec = if self.hourly_sync.interval_sec > 0 {
            self.hourly_sync.interval_sec
        } else {
            3600
        };
        let synced_rule_count = if self.hourly_sync.synced_rule_count > 0 {
            self.hourly_sync.synced_rule_count
        } else {
            self.effective_policy_rules().len()
        };
        RfchuntHourlySyncMetadata {
            last_sync_at,
            interval_sec,
            synced_rule_count,
        }
    }
}

/// Loads RFCHunt's exported HackerOne email rules snapshot (`reports/rl_calibration/hackerone_email_rules.json`).
/// Returns `Ok(None)` when the snapshot does not exist yet so callers degrade cleanly.
pub fn load_rfchunt_email_rules_snapshot(
    rfchunt_root: &Path,
) -> Result<Option<RfchuntEmailRulesSnapshot>, String> {
    let canon_root = std::fs::canonicalize(rfchunt_root)
        .unwrap_or_else(|_| rfchunt_root.to_path_buf());
    let rules_path = canon_root
        .join("reports")
        .join("rl_calibration")
        .join("hackerone_email_rules.json");
    if !rules_path.is_file() {
        return Ok(None);
    }
    let canon_rules = std::fs::canonicalize(&rules_path)
        .map_err(|e| format!("Failed canonicalizing '{}': {}", rules_path.display(), e))?;
    if !canon_rules.starts_with(&canon_root) {
        return Err(format!(
            "Refused reading '{}' outside canonical RFCHunt root '{}'",
            canon_rules.display(),
            canon_root.display()
        ));
    }
    let raw = std::fs::read_to_string(&canon_rules)
        .map_err(|e| format!("Failed reading '{}': {}", canon_rules.display(), e))?;
    let mut parsed: RfchuntEmailRulesSnapshot = serde_json::from_str(&raw)
        .map_err(|e| format!("Invalid JSON in '{}': {}", canon_rules.display(), e))?;
    if parsed.policy_rules.is_empty() {
        parsed.policy_rules = parsed.effective_policy_rules();
    }
    parsed.hourly_sync = parsed.effective_hourly_sync();
    Ok(Some(parsed))
}

/// Fail-closed director preflight check: blocks launching/running a HackerOne target program
/// when RFCHunt's email rules snapshot records an active testing freeze for any requested handle
/// (supports single handles or comma-separated lists such as `"ibm,manulife"`).
pub fn check_program_testing_freeze_in_root(
    rfchunt_root: &Path,
    program_spec: &str,
    now: DateTime<Utc>,
) -> Result<(), String> {
    let canon_root = std::fs::canonicalize(rfchunt_root)
        .unwrap_or_else(|_| rfchunt_root.to_path_buf());
    let Some(snap) = load_rfchunt_email_rules_snapshot(&canon_root).ok().flatten() else {
        return Ok(());
    };
    let mut blocked: Vec<String> = Vec::new();
    for raw_part in program_spec.split([',', ';', ' ']) {
        let handle = raw_part.trim().to_ascii_lowercase();
        if handle.is_empty() || handle == "all" || handle == "*" {
            continue;
        }
        if snap.is_program_frozen_at(&handle, now) && !blocked.contains(&handle) {
            blocked.push(handle);
        }
    }
    if blocked.is_empty() {
        Ok(())
    } else {
        Err(format!(
            "Program testing freeze active (fail-closed from HackerOne email rules): blocked target(s) [{}]. Pause all testing until the announced freeze window ends.",
            blocked.join(", ")
        ))
    }
}

/// Builds a compact JSON summary of RFCHunt's discovered HackerOne email rules for the
/// ModelFusion CLI IDE Threat Hunt Director status endpoint.
pub fn build_email_rules_status_summary(
    rfchunt_root: &Path,
    now: DateTime<Utc>,
) -> serde_json::Value {
    match load_rfchunt_email_rules_snapshot(rfchunt_root) {
        Ok(Some(snap)) => serde_json::json!({
            "loaded": true,
            "schema": snap.schema,
            "updated_at_utc": snap.updated_at_utc,
            "active_rules": snap.active_rule_names(),
            "frozen_programs": snap.active_frozen_programs_at(now),
            "testing_freezes": snap.testing_freezes,
            "deprecated_components": snap.deprecated_components,
            "program_roe_overrides": snap.program_roe_overrides,
            "roe_overrides": snap.program_roe_overrides,
            "policy_rules": snap.effective_policy_rules(),
            "hourly_sync": snap.effective_hourly_sync(),
            "failure_tag_counts": snap.failure_tag_counts,
        }),
        Ok(None) => serde_json::json!({
            "loaded": false,
            "active_rules": [],
            "frozen_programs": [],
            "testing_freezes": [],
            "deprecated_components": [],
            "program_roe_overrides": {},
            "roe_overrides": {},
            "policy_rules": [],
            "hourly_sync": RfchuntHourlySyncMetadata::default(),
            "failure_tag_counts": {},
        }),
        Err(err) => serde_json::json!({
            "loaded": false,
            "error": err,
            "active_rules": [],
            "frozen_programs": [],
            "policy_rules": [],
            "hourly_sync": RfchuntHourlySyncMetadata::default(),
        }),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GmailSyncResult {
    pub ok: bool,
    pub dry_run: bool,
    pub scope_verified: bool,
    pub verified_scopes: Vec<String>,
    pub messages_scanned: usize,
    pub matched_count: usize,
    pub deltas: Vec<DirectorInboxDelta>,
    pub queued_targets: Vec<String>,
    #[serde(default)]
    pub frozen_programs: Vec<String>,
    #[serde(default)]
    pub discovered_rules: Vec<String>,
    #[serde(default)]
    pub program_roe_overrides: BTreeMap<String, RfchuntRoeOverride>,
    #[serde(default)]
    pub policy_rules: Vec<RfchuntPolicyRuleSummary>,
    #[serde(default)]
    pub hourly_sync: RfchuntHourlySyncMetadata,
    pub note: Option<String>,
}

#[derive(Debug, Clone)]
enum TokenSource {
    EnvAccessToken(String),
    TokenJsonFile {
        access_token: String,
        declared_scopes: Vec<String>,
    },
}

/// Parses either a space-delimited `"scope"` string or a JSON array `"scopes"` / `"scope"` into normalized scope strings.
pub fn parse_scope_list(val: &serde_json::Value) -> Vec<String> {
    let mut scopes = Vec::new();
    if let Some(arr) = val.get("scopes").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(s) = item.as_str() {
                for tok in s.split_whitespace() {
                    let clean = tok.trim();
                    if !clean.is_empty() && !scopes.iter().any(|x: &String| x == clean) {
                        scopes.push(clean.to_string());
                    }
                }
            }
        }
    }
    if let Some(scope_val) = val.get("scope") {
        if let Some(s) = scope_val.as_str() {
            for tok in s.split_whitespace() {
                let clean = tok.trim();
                if !clean.is_empty() && !scopes.iter().any(|x: &String| x == clean) {
                    scopes.push(clean.to_string());
                }
            }
        } else if let Some(arr) = scope_val.as_array() {
            for item in arr {
                if let Some(s) = item.as_str() {
                    for tok in s.split_whitespace() {
                        let clean = tok.trim();
                        if !clean.is_empty() && !scopes.iter().any(|x: &String| x == clean) {
                            scopes.push(clean.to_string());
                        }
                    }
                }
            }
        }
    }
    scopes
}

/// Strictly validates that `scopes` proves `https://www.googleapis.com/auth/gmail.readonly`
/// and contains NO broader/write Gmail or mail scopes (`gmail.send`, `gmail.modify`, `gmail.compose`, `mail.google.com`, etc.).
pub fn validate_gmail_readonly_scopes(scopes: &[String]) -> Result<(), String> {
    if scopes.is_empty() {
        return Err("Gmail OAuth scope verification failed: no scopes present (fail-closed)".to_string());
    }

    let mut has_readonly = false;
    for raw in scopes {
        let s = raw.trim().to_ascii_lowercase();
        if s.is_empty() {
            continue;
        }
        if s == GMAIL_READONLY_SCOPE {
            has_readonly = true;
            continue;
        }
        // Reject any broader Gmail or full-mail scope
        if s.contains("mail.google.com")
            || s.contains("gmail.send")
            || s.contains("gmail.modify")
            || s.contains("gmail.compose")
            || s.contains("gmail.insert")
            || s.contains("gmail.labels")
            || s.contains("gmail.settings")
            || s.contains("gmail.addons")
            || (s.contains("gmail.") && !s.ends_with("gmail.readonly"))
        {
            return Err(format!(
                "Gmail OAuth scope rejected (fail-closed): non-readonly scope '{}' is prohibited; only '{}' is allowed",
                raw.trim(),
                GMAIL_READONLY_SCOPE
            ));
        }
    }

    if !has_readonly {
        return Err(format!(
            "Gmail OAuth scope verification failed: missing required '{}' scope",
            GMAIL_READONLY_SCOPE
        ));
    }

    Ok(())
}

/// Scrubs credentials, OAuth tokens, API keys, and non-allowlisted personal email addresses from text.
pub fn scrub_secrets_and_pii(input: &str) -> String {
    let mut out = input.to_string();

    let patterns: &[(&str, &str)] = &[
        (r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*", "Bearer [REDACTED]"),
        (r"(?i)\bBasic\s+[A-Za-z0-9+/]+=*", "Basic [REDACTED]"),
        (r"\bya29\.[A-Za-z0-9\-_]{12,}", "[REDACTED_GOOGLE_TOKEN]"),
        (r"\b1//[A-Za-z0-9\-_]{12,}", "[REDACTED_GOOGLE_REFRESH_TOKEN]"),
        (r"\bgh[pousr]_[A-Za-z0-9_]{16,}", "[REDACTED_GITHUB_TOKEN]"),
        (r"\bgithub_pat_[A-Za-z0-9_]{16,}", "[REDACTED_GITHUB_PAT]"),
        (r"\bsk-[A-Za-z0-9\-_]{16,}", "[REDACTED_API_KEY]"),
        (
            r"(?i)\b(HACKERONE_API_TOKEN|RFCHUNT_IMAP_PASSWORD|RFCHUNT_GMAIL_ACCESS_TOKEN|RFCHUNT_GMAIL_REFRESH_TOKEN|RFCHUNT_SUPERVISOR_TOKEN|HACKERONE_SESSION_COOKIE|access_token|refresh_token|client_secret|password|secret)\s*[=:]\s*[^\s,;]+",
            "$1=[REDACTED]",
        ),
    ];

    for (pat, rep) in patterns {
        if let Ok(re) = Regex::new(pat) {
            out = re.replace_all(&out, *rep).into_owned();
        }
    }

    // Redact personal email addresses while preserving @hackerone.com / @github.com system addresses
    if let Ok(re_email) = Regex::new(r"(?i)([A-Za-z0-9._%+\-]+)@([A-Za-z0-9.\-]+\.[A-Za-z]{2,})") {
        out = re_email
            .replace_all(&out, |caps: &regex::Captures| {
                let domain = caps.get(2).map(|m| m.as_str()).unwrap_or("");
                let domain_l = domain.to_ascii_lowercase();
                if domain_l == "hackerone.com" || domain_l == "github.com" {
                    caps.get(0).map(|m| m.as_str()).unwrap_or("").to_string()
                } else {
                    format!("[redacted]@{}", domain)
                }
            })
            .into_owned();
    }

    out
}

/// Extracts the email address from a `From` header and verifies it belongs strictly to
/// `@hackerone.com` or `@github.com`.
pub fn extract_allowed_sender_email(from_header: &str) -> Option<String> {
    let re = Regex::new(r"(?i)([A-Za-z0-9._%+\-]+@(?:hackerone|github)\.com)\b").ok()?;
    let caps = re.captures(from_header.trim())?;
    let email = caps.get(1)?.as_str().to_ascii_lowercase();
    if email.ends_with("@hackerone.com") || email.ends_with("@github.com") {
        Some(email)
    } else {
        None
    }
}

/// Extracts deterministic RFCHunt triage/policy rule tags discovered from HackerOne email text.
pub fn extract_discovered_email_rules(combined_lower: &str) -> Vec<String> {
    let mut rules: Vec<String> = Vec::new();
    let mut push_unique = |tag: &str| {
        if !rules.iter().any(|r| r == tag) {
            rules.push(tag.to_string());
        }
    };

    if combined_lower.contains("helper only constructs a url")
        || combined_lower.contains("only constructs a url string")
        || combined_lower.contains("does not issue a redirect")
        || combined_lower.contains("not show a deployed")
        || combined_lower.contains("reaching an http response header")
        || combined_lower.contains("getembeddedappurl")
    {
        push_unique("helper_returns_string_no_sink");
    }
    if combined_lower.contains("unchained open redirect")
        || combined_lower.contains("redirected to an arbitrary url")
        || (combined_lower.contains("open redirect") && combined_lower.contains("ineligible"))
        || (combined_lower.contains("open redirect") && combined_lower.contains("unless it is chained"))
    {
        push_unique("unchained_open_redirect_ineligible");
    }
    if combined_lower.contains("deprecated")
        || combined_lower.contains("archived")
        || combined_lower.contains("abandoned")
        || combined_lower.contains("out of scope")
        || combined_lower.contains("shopify php sdk")
    {
        push_unique("deprecated_or_out_of_scope");
    }
    if combined_lower.contains("already fixed in")
        || combined_lower.contains("already patched in")
        || combined_lower.contains("testing against the latest")
        || combined_lower.contains("latest version of the repository")
    {
        push_unique("stale_checkout_already_fixed_upstream");
    }
    if combined_lower.contains("hardcoded constant")
        || combined_lower.contains("fixed constant")
        || combined_lower.contains("rather than untrusted input")
        || combined_lower.contains("no untrusted input")
        || combined_lower.contains("not derived from caller")
    {
        push_unique("hardcoded_constant_no_untrusted_taint");
    }
    if combined_lower.contains("testing freeze")
        || combined_lower.contains("all testing must be paused")
        || combined_lower.contains("all testing against in-scope assets must be paused")
    {
        push_unique("program_testing_freeze_active");
    }
    if combined_lower.contains("x-hackerone-handle") || combined_lower.contains("@wearehackerone.com") {
        push_unique("roe_header_attribution_required");
    }
    if combined_lower.contains("change the outbound api path")
        || combined_lower.contains("request still uses the connected credential")
        || combined_lower.contains("api accepted an unauthorized read or write")
        || combined_lower.contains("through another user's session")
        || combined_lower.contains("through another user\u{2019}s session")
        || combined_lower.contains("does not demonstrate the claimed authorization bypass")
    {
        push_unique("offline_outbound_url_rewrite_no_live_authz_impact");
    }

    rules
}

/// Self-contained RFC 4648 base64url decoder for Gmail REST v1 `format=full` message payloads.
pub fn decode_base64url_utf8(input: &str) -> String {
    let mut vals: Vec<u8> = Vec::with_capacity(input.len());
    for b in input.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' | b'+' => 62,
            b'_' | b'/' => 63,
            b'=' | b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return String::new(),
        };
        vals.push(v);
    }
    let mut out = Vec::with_capacity((vals.len() * 3) / 4);
    let mut chunks = vals.chunks_exact(4);
    for ch in &mut chunks {
        out.push((ch[0] << 2) | (ch[1] >> 4));
        out.push((ch[1] << 4) | (ch[2] >> 2));
        out.push((ch[2] << 6) | ch[3]);
    }
    let rem = chunks.remainder();
    if rem.len() == 2 {
        out.push((rem[0] << 2) | (rem[1] >> 4));
    } else if rem.len() == 3 {
        out.push((rem[0] << 2) | (rem[1] >> 4));
        out.push((rem[1] << 4) | (rem[2] >> 2));
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Extracts plain-text (falling back to stripped HTML) body text from a Gmail REST v1 `payload`.
pub fn extract_plain_body_from_gmail_payload(payload: &serde_json::Value) -> String {
    fn walk(part: &serde_json::Value, plain: &mut Vec<String>, html: &mut Vec<String>) {
        let mime = part
            .get("mimeType")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        if let Some(data) = part
            .get("body")
            .and_then(|b| b.get("data"))
            .and_then(|d| d.as_str())
        {
            if !data.is_empty() {
                let decoded = decode_base64url_utf8(data);
                if !decoded.trim().is_empty() {
                    if mime == "text/plain" || mime.is_empty() {
                        plain.push(decoded);
                    } else if mime == "text/html" {
                        html.push(decoded);
                    }
                }
            }
        }
        if let Some(parts) = part.get("parts").and_then(|p| p.as_array()) {
            for sub in parts {
                walk(sub, plain, html);
            }
        }
    }

    let mut plain_chunks = Vec::new();
    let mut html_chunks = Vec::new();
    walk(payload, &mut plain_chunks, &mut html_chunks);
    if !plain_chunks.is_empty() {
        return plain_chunks.join("\n").trim().to_string();
    }
    if html_chunks.is_empty() {
        return String::new();
    }
    let raw_html = html_chunks.join("\n");
    if let Ok(tag_re) = Regex::new(r"<[^>]+>") {
        let stripped = tag_re.replace_all(&raw_html, " ");
        stripped.split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        raw_html
    }
}

/// Parses a single filtered `@hackerone.com` / `@github.com` Gmail message into a scrubbed `DirectorInboxDelta`.
pub fn parse_message_into_delta(
    message_id: &str,
    from_header: &str,
    subject: &str,
    received_at: &str,
    snippet: &str,
) -> Option<DirectorInboxDelta> {
    parse_message_into_delta_with_body(message_id, from_header, subject, received_at, snippet, "")
}

/// Parses a single filtered `@hackerone.com` / `@github.com` Gmail message using both snippet and decoded full body.
pub fn parse_message_into_delta_with_body(
    message_id: &str,
    from_header: &str,
    subject: &str,
    received_at: &str,
    snippet: &str,
    body_text: &str,
) -> Option<DirectorInboxDelta> {
    let sender = extract_allowed_sender_email(from_header)?;
    let combined_text = if body_text.trim().is_empty() {
        format!("{} {}", subject, snippet)
    } else {
        format!("{} {} {}", subject, snippet, body_text)
    };
    let combined_lower = combined_text.to_ascii_lowercase();
    let discovered_rules = if sender.ends_with("@hackerone.com") {
        extract_discovered_email_rules(&combined_lower)
    } else {
        Vec::new()
    };
    let testing_freeze_active = sender.ends_with("@hackerone.com")
        && discovered_rules
            .iter()
            .any(|r| r == "program_testing_freeze_active");

    let has_h1_report_id = sender.ends_with("@hackerone.com")
        && Regex::new(r"#\d{5,9}\b")
            .map(|re| re.is_match(&combined_text))
            .unwrap_or(false);
    let has_triage_rule = sender.ends_with("@hackerone.com")
        && discovered_rules.iter().any(|r| {
            r != "program_testing_freeze_active" && r != "roe_header_attribution_required"
        });

    let (kind, priority_score) = if testing_freeze_active {
        ("testing_freeze".to_string(), 0.95)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("invited")
            || combined_lower.contains("invitation")
            || combined_lower.contains("private program")
            || combined_lower.contains("private bug bounty"))
    {
        ("private_invitation".to_string(), 0.98)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("awarded")
            || combined_lower.contains("reward")
            || (combined_lower.contains("bounty") && !combined_lower.contains("bug bounty")))
    {
        ("bounty_award".to_string(), 0.90)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("closed as")
            || combined_lower.contains("closed your report")
            || combined_lower.contains("triaged")
            || combined_lower.contains("needs more information")
            || combined_lower.contains("resolved")
            || combined_lower.contains("duplicate")
            || combined_lower.contains("informative")
            || combined_lower.contains("not applicable")
            || combined_lower.contains("report #")
            || combined_lower.contains("state changed")
            || has_h1_report_id
            || has_triage_rule)
    {
        ("triage_update".to_string(), 0.80)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("scope") || combined_lower.contains("policy"))
    {
        ("scope_change".to_string(), 0.85)
    } else if sender.ends_with("@github.com")
        && (combined_lower.contains("advisory")
            || combined_lower.contains("security")
            || combined_lower.contains("ghsa-")
            || combined_lower.contains("cve-")
            || combined_lower.contains("dependabot")
            || combined_lower.contains("vulnerability"))
    {
        ("github_advisory".to_string(), 0.82)
    } else {
        ("notification".to_string(), 0.50)
    };

    // Extract strict https://hackerone.com/... URL if present
    let hackerone_url = Regex::new(r"https://(?:www\.)?hackerone\.com/[A-Za-z0-9_.\-/?=&%#]+")
        .ok()
        .and_then(|re| re.find(&combined_text).map(|m| m.as_str().trim_end_matches(['.', ',', ')', ']']).to_string()));

    // Extract program handle from HackerOne URL or common invitation / subject patterns
    let mut program_handle = hackerone_url.as_deref().and_then(|u| {
        let after = u.split("hackerone.com/").nth(1)?;
        let seg = after.split(['/', '?', '#']).next().unwrap_or("");
        if !seg.is_empty()
            && !matches!(seg, "bugs" | "reports" | "hacktivity" | "directory" | "users" | "opportunities")
            && seg.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            Some(seg.to_string())
        } else {
            None
        }
    });

    if program_handle.is_none() {
        if let Ok(re_subj_prog) = Regex::new(r"(?i)^\s*(?:\[([a-z0-9][a-z0-9_\-]{1,62})\]|([a-z0-9][a-z0-9_\-]{1,62})\s+(?:year[- ]end\s+)?(?:testing\s+freeze|holiday\s+reminder))") {
            if let Some(caps) = re_subj_prog.captures(subject) {
                let raw_h = caps.get(1).or_else(|| caps.get(2)).map(|m| m.as_str().trim().to_ascii_lowercase());
                if let Some(h) = raw_h {
                    if !matches!(h.as_str(), "hackerone" | "notice" | "reminder" | "update") {
                        program_handle = Some(h);
                    }
                }
            }
        }
    }

    if program_handle.is_none() {
        if let Ok(re_prog) = Regex::new(r"(?i)(?:invited you to|program:\s+|bug bounty program\s+)([a-z0-9][a-z0-9_\-]{1,62})") {
            if let Some(caps) = re_prog.captures(&format!("{} {}", subject, snippet)) {
                if let Some(m) = caps.get(1) {
                    let cand = m.as_str().trim();
                    if !matches!(
                        cand.to_ascii_lowercase().as_str(),
                        "the" | "their" | "a" | "an" | "new" | "private" | "public"
                            | "is" | "are" | "was" | "were" | "will" | "has" | "have" | "had"
                            | "to" | "for" | "of" | "in" | "on" | "at" | "by" | "with" | "from"
                            | "that" | "this" | "our" | "your" | "policy" | "scope" | "team"
                    ) {
                        program_handle = Some(cand.to_string());
                    }
                }
            }
        }
    }

    Some(DirectorInboxDelta {
        message_id: message_id.to_string(),
        sender,
        subject: scrub_secrets_and_pii(subject),
        received_at: received_at.to_string(),
        kind,
        program_handle,
        hackerone_url,
        snippet: scrub_secrets_and_pii(snippet),
        priority_score,
        discovered_rules,
        testing_freeze_active,
    })
}

fn discover_token_source() -> Result<Option<TokenSource>, String> {
    if let Ok(tok) = std::env::var("RFCHUNT_GMAIL_ACCESS_TOKEN") {
        let clean = tok.trim().to_string();
        if !clean.is_empty() {
            return Ok(Some(TokenSource::EnvAccessToken(clean)));
        }
    }

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(custom) = std::env::var("RFCHUNT_GMAIL_TOKEN_PATH") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = PathBuf::from(local_app.trim()).join("HugOS IDE");
        candidates.push(base.join("gmail_token.json"));
        candidates.push(base.join("logs").join("gmail_token.json"));
    }
    let rfchunt_root = modelfusion_core::rfchunt_bridge::resolve_rfchunt_root();
    candidates.push(rfchunt_root.join(".gmail_token.json"));
    candidates.push(rfchunt_root.join("gmail_token.json"));

    for cand in candidates {
        if cand.is_file() {
            let raw = std::fs::read_to_string(&cand)
                .map_err(|e| format!("Failed to read Gmail token JSON '{}': {}", cand.display(), e))?;
            let json: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid Gmail token JSON '{}': {}", cand.display(), e))?;
            let declared_scopes = parse_scope_list(&json);
            validate_gmail_readonly_scopes(&declared_scopes)?;
            let access_token = json
                .get("token")
                .or_else(|| json.get("access_token"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| {
                    format!(
                        "Gmail token JSON '{}' is missing 'token'/'access_token'",
                        cand.display()
                    )
                })?
                .to_string();
            return Ok(Some(TokenSource::TokenJsonFile {
                access_token,
                declared_scopes,
            }));
        }
    }

    Ok(None)
}

/// Verifies an access token's live OAuth scopes using `GET https://oauth2.googleapis.com/tokeninfo?access_token=...`
/// and fails closed unless `https://www.googleapis.com/auth/gmail.readonly` is verified with zero write scopes.
async fn verify_tokeninfo_readonly(
    client: &reqwest::Client,
    access_token: &str,
) -> Result<Vec<String>, String> {
    let base = std::env::var("RFCHUNT_OAUTH_TOKENINFO_URL")
        .unwrap_or_else(|_| "https://oauth2.googleapis.com/tokeninfo".to_string());
    let resp = client
        .get(&base)
        .query(&[("access_token", access_token)])
        .send()
        .await
        .map_err(|e| format!("Failed to reach OAuth tokeninfo endpoint: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!(
            "OAuth tokeninfo rejected access token with HTTP {} (fail-closed)",
            resp.status()
        ));
    }

    let json: serde_json::Value = resp
        .json()
        .await
        .map_err(|e| format!("Failed to parse OAuth tokeninfo JSON: {}", e))?;
    let scopes = parse_scope_list(&json);
    validate_gmail_readonly_scopes(&scopes)?;
    Ok(scopes)
}

fn default_deltas_cache_path() -> PathBuf {
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let trimmed = local_app.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed)
                .join("HugOS IDE")
                .join("logs")
                .join("gmail_inbox_deltas.json");
        }
    }
    Path::new(".hugos_ide_logs").join("gmail_inbox_deltas.json")
}

/// Executes strictly read-only Gmail REST v1 synchronization (`GET`-only).
pub async fn run_gmail_readonly_sync(
    dry_run: bool,
    max_results: usize,
    extra_query: Option<&str>,
) -> std::result::Result<GmailSyncResult, (u16, String)> {
    let capped_max = max_results.clamp(1, 100);
    let rfchunt_root = modelfusion_core::rfchunt_bridge::resolve_rfchunt_root();
    let rules_snapshot = load_rfchunt_email_rules_snapshot(&rfchunt_root).ok().flatten();
    let now_utc = Utc::now();
    let snap_frozen: Vec<String> = rules_snapshot
        .as_ref()
        .map(|s| s.active_frozen_programs_at(now_utc))
        .unwrap_or_default();
    let snap_rules: Vec<String> = rules_snapshot
        .as_ref()
        .map(|s| s.active_rule_names())
        .unwrap_or_default();
    let snap_roe: BTreeMap<String, RfchuntRoeOverride> = rules_snapshot
        .as_ref()
        .map(|s| s.program_roe_overrides.clone())
        .unwrap_or_default();
    let snap_policy_rules: Vec<RfchuntPolicyRuleSummary> = rules_snapshot
        .as_ref()
        .map(|s| s.effective_policy_rules())
        .unwrap_or_default();
    let snap_hourly_sync: RfchuntHourlySyncMetadata = rules_snapshot
        .as_ref()
        .map(|s| s.effective_hourly_sync())
        .unwrap_or_else(|| RfchuntHourlySyncMetadata {
            last_sync_at: now_utc.to_rfc3339(),
            interval_sec: 3600,
            synced_rule_count: 0,
        });

    let token_source = discover_token_source().map_err(|e| (403, e))?;

    let Some(src) = token_source else {
        if dry_run {
            return Ok(GmailSyncResult {
                ok: true,
                dry_run: true,
                scope_verified: false,
                verified_scopes: Vec::new(),
                messages_scanned: 0,
                matched_count: 0,
                deltas: Vec::new(),
                queued_targets: Vec::new(),
                frozen_programs: snap_frozen,
                discovered_rules: snap_rules,
                program_roe_overrides: snap_roe,
                policy_rules: snap_policy_rules,
                hourly_sync: snap_hourly_sync,
                note: Some(
                    "dry_run: RFCHUNT_GMAIL_ACCESS_TOKEN and gmail_token.json are not configured; loaded RFCHunt email rules snapshot read-only with zero mutations".to_string(),
                ),
            });
        }
        return Err((
            400,
            "Gmail read-only sync requires RFCHUNT_GMAIL_ACCESS_TOKEN or a gmail.readonly token JSON file".to_string(),
        ));
    };

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(15))
        .build()
        .map_err(|e| (500, format!("Failed to build reqwest client: {}", e)))?;

    let (access_token, verified_scopes) = match src {
        TokenSource::EnvAccessToken(tok) => {
            let scopes = verify_tokeninfo_readonly(&client, &tok)
                .await
                .map_err(|e| (403, e))?;
            (tok, scopes)
        }
        TokenSource::TokenJsonFile {
            access_token,
            declared_scopes,
        } => {
            validate_gmail_readonly_scopes(&declared_scopes).map_err(|e| (403, e))?;
            // Also verify live tokeninfo when reachable; if tokeninfo fails with HTTP 4xx, fail closed
            let scopes = verify_tokeninfo_readonly(&client, &access_token)
                .await
                .map_err(|e| (403, e))?;
            (access_token, scopes)
        }
    };

    if dry_run {
        return Ok(GmailSyncResult {
            ok: true,
            dry_run: true,
            scope_verified: true,
            verified_scopes,
            messages_scanned: 0,
            matched_count: 0,
            deltas: Vec::new(),
            queued_targets: Vec::new(),
            frozen_programs: snap_frozen,
            discovered_rules: snap_rules,
            program_roe_overrides: snap_roe,
            policy_rules: snap_policy_rules,
            hourly_sync: snap_hourly_sync,
            note: Some(
                "dry_run: verified strict https://www.googleapis.com/auth/gmail.readonly scope and loaded RFCHunt email rules snapshot read-only; skipped live Gmail inbox fetch and state persistence".to_string(),
            ),
        });
    }

    let base_filter = "(from:@hackerone.com OR from:@github.com)";
    let search_q = match extra_query.map(str::trim).filter(|s| !s.is_empty()) {
        Some(q) => format!("{} {}", base_filter, q),
        None => base_filter.to_string(),
    };

    // Strictly HTTP GET-only to Gmail REST v1 API
    let list_url = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
    let list_resp = client
        .get(list_url)
        .bearer_auth(&access_token)
        .query(&[
            ("q", search_q.as_str()),
            ("maxResults", &capped_max.to_string()),
        ])
        .send()
        .await
        .map_err(|e| (502, format!("Gmail messages.list GET failed: {}", e)))?;

    if !list_resp.status().is_success() {
        let code = list_resp.status().as_u16();
        return Err((
            code,
            format!("Gmail messages.list returned HTTP {}", list_resp.status()),
        ));
    }

    let list_json: serde_json::Value = list_resp
        .json()
        .await
        .map_err(|e| (502, format!("Failed to parse Gmail messages.list JSON: {}", e)))?;

    let msg_ids: Vec<String> = list_json
        .get("messages")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let mut deltas = Vec::new();
    let mut queued_targets: Vec<String> = Vec::new();
    let mut frozen_programs: Vec<String> = snap_frozen;
    let mut discovered_rules: Vec<String> = snap_rules;
    let messages_scanned = msg_ids.len();

    // Semaphore-bounded concurrent GET-only fetch with format=full so full HackerOne email bodies
    // (not just 160-char snippets) are evaluated for triage/policy rule discovery.
    let sem = Arc::new(Semaphore::new(6));
    let mut join_set: JoinSet<(usize, Option<DirectorInboxDelta>)> = JoinSet::new();
    for (idx, msg_id) in msg_ids.into_iter().enumerate() {
        if !msg_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            continue;
        }
        let sem_c = Arc::clone(&sem);
        let client_c = client.clone();
        let token_c = access_token.clone();
        join_set.spawn(async move {
            let Ok(_permit) = sem_c.acquire_owned().await else {
                return (idx, None);
            };
            let msg_url = format!(
                "https://gmail.googleapis.com/gmail/v1/users/me/messages/{}",
                msg_id
            );
            let msg_resp = match client_c
                .get(&msg_url)
                .bearer_auth(&token_c)
                .query(&[("format", "full")])
                .send()
                .await
            {
                Ok(r) if r.status().is_success() => r,
                _ => return (idx, None),
            };
            let msg_json: serde_json::Value = match msg_resp.json().await {
                Ok(v) => v,
                Err(_) => return (idx, None),
            };
            let payload_val = msg_json.get("payload").unwrap_or(&serde_json::Value::Null);
            let headers = payload_val.get("headers").and_then(|h| h.as_array());
            let mut from_hdr = String::new();
            let mut subject_hdr = String::new();
            let mut date_hdr = String::new();
            if let Some(hdrs) = headers {
                for h in hdrs {
                    let name = h.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    let val = h.get("value").and_then(|v| v.as_str()).unwrap_or("");
                    if name.eq_ignore_ascii_case("From") {
                        from_hdr = val.to_string();
                    } else if name.eq_ignore_ascii_case("Subject") {
                        subject_hdr = val.to_string();
                    } else if name.eq_ignore_ascii_case("Date") {
                        date_hdr = val.to_string();
                    }
                }
            }
            let snippet = msg_json
                .get("snippet")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let body_text = extract_plain_body_from_gmail_payload(payload_val);
            let parsed = parse_message_into_delta_with_body(
                &msg_id,
                &from_hdr,
                &subject_hdr,
                &date_hdr,
                snippet,
                &body_text,
            );
            (idx, parsed)
        });
    }

    let mut ordered_deltas: Vec<(usize, DirectorInboxDelta)> = Vec::new();
    while let Some(res) = join_set.join_next().await {
        if let Ok((idx, Some(delta))) = res {
            ordered_deltas.push((idx, delta));
        }
    }
    ordered_deltas.sort_by_key(|(idx, _)| *idx);

    for (_idx, delta) in ordered_deltas {
        for rule_tag in &delta.discovered_rules {
            if !discovered_rules.contains(rule_tag) {
                discovered_rules.push(rule_tag.clone());
            }
        }
        if let Some(ref handle) = delta.program_handle {
            let is_snap_frozen = rules_snapshot
                .as_ref()
                .map(|snap| snap.is_program_frozen_at(handle, now_utc))
                .unwrap_or(false);
            if delta.testing_freeze_active || is_snap_frozen {
                let norm_h = handle.to_ascii_lowercase();
                if !frozen_programs.contains(&norm_h) {
                    frozen_programs.push(norm_h.clone());
                }
                queued_targets.retain(|t| !t.eq_ignore_ascii_case(&norm_h));
            } else if !frozen_programs.iter().any(|f| f.eq_ignore_ascii_case(handle))
                && !queued_targets.iter().any(|t| t.eq_ignore_ascii_case(handle))
            {
                queued_targets.push(handle.clone());
            }
        }
        deltas.push(delta);
    }

    let matched_count = deltas.len();
    let cache_path = default_deltas_cache_path();
    if let Some(parent) = cache_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(serialized) = serde_json::to_string_pretty(&deltas) {
        let tmp = cache_path.with_extension("json.tmp");
        if std::fs::write(&tmp, serialized.as_bytes()).is_ok() {
            let _ = std::fs::rename(&tmp, &cache_path);
        }
    }

    let live_hourly_sync = RfchuntHourlySyncMetadata {
        last_sync_at: Utc::now().to_rfc3339(),
        interval_sec: snap_hourly_sync.interval_sec.max(3600),
        synced_rule_count: snap_policy_rules.len().max(discovered_rules.len()),
    };

    Ok(GmailSyncResult {
        ok: true,
        dry_run: false,
        scope_verified: true,
        verified_scopes,
        messages_scanned,
        matched_count,
        deltas,
        queued_targets,
        frozen_programs,
        discovered_rules,
        program_roe_overrides: snap_roe,
        policy_rules: snap_policy_rules,
        hourly_sync: live_hourly_sync,
        note: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_gmail_readonly_scopes_fail_closed() {
        assert!(validate_gmail_readonly_scopes(&[GMAIL_READONLY_SCOPE.to_string()]).is_ok());
        assert!(validate_gmail_readonly_scopes(&[
            "openid".to_string(),
            GMAIL_READONLY_SCOPE.to_string(),
        ])
        .is_ok());

        // Empty scopes -> fail closed
        assert!(validate_gmail_readonly_scopes(&[]).is_err());

        // Write/send/modify/compose/full-mail scopes MUST fail closed even if gmail.readonly is present
        for bad in [
            "https://www.googleapis.com/auth/gmail.send",
            "https://www.googleapis.com/auth/gmail.modify",
            "https://www.googleapis.com/auth/gmail.compose",
            "https://mail.google.com/",
            "https://www.googleapis.com/auth/gmail.insert",
        ] {
            assert!(
                validate_gmail_readonly_scopes(&[bad.to_string()]).is_err(),
                "Scope '{}' must be rejected",
                bad
            );
            assert!(
                validate_gmail_readonly_scopes(&[
                    GMAIL_READONLY_SCOPE.to_string(),
                    bad.to_string(),
                ])
                .is_err(),
                "Combined scope with '{}' must be rejected",
                bad
            );
        }
    }

    #[test]
    fn test_parse_scope_list_json_variants() {
        let v1 = serde_json::json!({"scope": "https://www.googleapis.com/auth/gmail.readonly openid"});
        assert_eq!(
            parse_scope_list(&v1),
            vec![
                "https://www.googleapis.com/auth/gmail.readonly".to_string(),
                "openid".to_string()
            ]
        );

        let v2 = serde_json::json!({"scopes": ["https://www.googleapis.com/auth/gmail.readonly"]});
        assert_eq!(
            parse_scope_list(&v2),
            vec!["https://www.googleapis.com/auth/gmail.readonly".to_string()]
        );
    }

    #[test]
    fn test_sender_filter_and_delta_parsing_and_scrubbing() {
        // Allowed senders
        assert_eq!(
            extract_allowed_sender_email("HackerOne <support@hackerone.com>").as_deref(),
            Some("support@hackerone.com")
        );
        assert_eq!(
            extract_allowed_sender_email("GitHub Security <noreply@github.com>").as_deref(),
            Some("noreply@github.com")
        );

        // Disallowed senders
        assert!(extract_allowed_sender_email("Phish <attacker@evil-hackerone.com>").is_none());
        assert!(extract_allowed_sender_email("Someone <user@gmail.com>").is_none());

        // Private invitation parsing + secret scrubbing
        let delta = parse_message_into_delta(
            "msg_101",
            "HackerOne <notifications@hackerone.com>",
            "You're invited to join Acme Corp private program",
            "Mon, 15 Dec 2026 02:00:00 +0000",
            "Check https://hackerone.com/acme_corp Bearer supersecret_tok ghp_1234567890abcdef123456 user@personal.org",
        )
        .expect("allowed sender must parse");

        assert_eq!(delta.kind, "private_invitation");
        assert_eq!(delta.program_handle.as_deref(), Some("acme_corp"));
        assert_eq!(
            delta.hackerone_url.as_deref(),
            Some("https://hackerone.com/acme_corp")
        );
        assert!(!delta.snippet.contains("supersecret_tok"));
        assert!(!delta.snippet.contains("ghp_1234567890abcdef123456"));
        assert!(!delta.snippet.contains("user@personal.org"));
        assert!(delta.snippet.contains("Bearer [REDACTED]"));
        assert!(delta.snippet.contains("[REDACTED_GITHUB_TOKEN]"));
        assert!(delta.snippet.contains("[redacted]@personal.org"));
    }

    #[tokio::test]
    async fn test_gmail_sync_dry_run_without_token_is_safe() {
        // Save & clear env var if unset/empty; only test when not pointing to a live token file
        if std::env::var("RFCHUNT_GMAIL_ACCESS_TOKEN").unwrap_or_default().is_empty()
            && std::env::var("RFCHUNT_GMAIL_TOKEN_PATH").unwrap_or_default().is_empty()
        {
            let res = run_gmail_readonly_sync(true, 10, None).await.expect("dry_run must succeed");
            assert!(res.ok);
            assert!(res.dry_run);
            assert!(res.deltas.is_empty());
        }
    }

    #[test]
    fn test_shopify_4337770_rule_discovery_and_manulife_testing_freeze() {
        let shopify_delta = parse_message_into_delta(
            "msg_4337770",
            "HackerOne <no-reply@hackerone.com>",
            "[Shopify] #4337770 closed as Informative",
            "Thu, 24 Dec 2026 14:30:00 +0000",
            "We reviewed Shopify\\Utils::getEmbeddedAppUrl() in the deprecated Shopify PHP SDK. The helper only constructs a URL string. It does not issue a redirect. Unchained open redirects are not eligible under our Ineligible Issues policy unless it is chained.",
        )
        .expect("shopify triage email must parse");

        assert_eq!(shopify_delta.kind, "triage_update");
        assert_eq!(shopify_delta.program_handle.as_deref(), Some("shopify"));
        assert!(!shopify_delta.testing_freeze_active);
        assert!(shopify_delta
            .discovered_rules
            .iter()
            .any(|r| r == "helper_returns_string_no_sink"));
        assert!(shopify_delta
            .discovered_rules
            .iter()
            .any(|r| r == "unchained_open_redirect_ineligible"));
        assert!(shopify_delta
            .discovered_rules
            .iter()
            .any(|r| r == "deprecated_or_out_of_scope"));

        let freeze_delta = parse_message_into_delta(
            "msg_manulife_frz",
            "HackerOne <no-reply@hackerone.com>",
            "Manulife Year-End Testing Freeze",
            "Tue, 22 Dec 2026 16:00:00 +0000",
            "Our bug bounty program is observing a testing freeze from Dec 22, 2026 7:00PM EST through Jan 7, 2027 7:00PM EST. All testing must be paused.",
        )
        .expect("freeze notice must parse");

        assert_eq!(freeze_delta.kind, "testing_freeze");
        assert!(freeze_delta.testing_freeze_active);
        assert_eq!(freeze_delta.program_handle.as_deref(), Some("manulife"));
        assert!(freeze_delta
            .discovered_rules
            .iter()
            .any(|r| r == "program_testing_freeze_active"));

        let automattic_delta = parse_message_into_delta(
            "msg_4340692",
            "HackerOne <no-reply@hackerone.com>",
            "[Automattic] #4340692 closed as Not Applicable",
            "Wed, 23 Dec 2026 18:00:00 +0000",
            "This issue was already fixed in trunk. Please ensure you are testing against the latest version of the repository.",
        )
        .expect("automattic email must parse");
        assert!(automattic_delta
            .discovered_rules
            .iter()
            .any(|r| r == "stale_checkout_already_fixed_upstream"));
    }

    #[test]
    fn test_load_rfchunt_email_rules_snapshot_and_freeze_window() {
        let tmp_root = std::env::temp_dir().join(format!(
            "mf_h1_rules_snap_{}",
            std::process::id()
        ));
        let rules_dir = tmp_root.join("reports").join("rl_calibration");
        std::fs::create_dir_all(&rules_dir).expect("create temp rules dir");
        let rules_json = serde_json::json!({
            "schema": "rfchunt_hackerone_email_rules_v1",
            "updated_at_utc": "2026-12-24T15:00:00+00:00",
            "active_rule_flags": {
                "enforce_helper_string_no_sink_block": true,
                "enforce_unchained_open_redirect_block": true,
                "enforce_deprecated_sdk_block": true,
                "enforce_program_testing_freeze": true
            },
            "failure_tag_counts": {
                "helper_returns_string_no_sink": 1,
                "unchained_open_redirect_ineligible": 1
            },
            "testing_freezes": [
                {
                    "program_handle": "manulife",
                    "freeze_start_utc": "2026-12-23T00:00:00+00:00",
                    "freeze_end_utc": "2027-01-08T00:00:00+00:00",
                    "reason": "Year-End Testing Freeze"
                }
            ],
            "deprecated_components": ["shopify php sdk"]
        });
        std::fs::write(
            rules_dir.join("hackerone_email_rules.json"),
            serde_json::to_string_pretty(&rules_json).unwrap(),
        )
        .expect("write rules snapshot");

        let snap = load_rfchunt_email_rules_snapshot(&tmp_root)
            .expect("load must succeed")
            .expect("snapshot must exist");
        assert_eq!(snap.schema, "rfchunt_hackerone_email_rules_v1");
        assert_eq!(
            snap.active_rule_flags.get("enforce_helper_string_no_sink_block"),
            Some(&true)
        );
        assert_eq!(snap.deprecated_components, vec!["shopify php sdk".to_string()]);

        let during_freeze = DateTime::parse_from_rfc3339("2026-12-24T15:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let after_freeze = DateTime::parse_from_rfc3339("2027-01-09T00:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(snap.is_program_frozen_at("manulife", during_freeze));
        assert!(snap.is_program_frozen_at("manulife_vdp", during_freeze));
        assert!(snap.is_program_frozen_at("manulife-ca", during_freeze));
        assert!(!snap.is_program_frozen_at("manulife", after_freeze));
        assert!(!snap.is_program_frozen_at("ibm", during_freeze));

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_cloudflare_4337681_full_body_decode_roe_overrides_and_dateless_freeze() {
        // 1. Real RFCHunt JSON uses `"summary"` (not `"reason"`) + `program_roe_overrides` + dateless freeze
        let tmp_root = std::env::temp_dir().join(format!(
            "mf_h1_rules_snap_v2_{}",
            std::process::id()
        ));
        let rules_dir = tmp_root.join("reports").join("rl_calibration");
        std::fs::create_dir_all(&rules_dir).expect("create temp rules dir");
        let rules_json = serde_json::json!({
            "schema": "rfchunt_hackerone_email_rules_v1",
            "updated_at_utc": "2026-12-24T17:55:00+00:00",
            "active_rule_flags": {
                "enforce_live_api_authz_impact_proof": true,
                "enforce_program_testing_freeze": true
            },
            "testing_freezes": [
                {
                    "program_handle": "manulife",
                    "freeze_start_utc": "2026-12-23T00:00:00+00:00",
                    "freeze_end_utc": "2027-01-08T00:00:00+00:00",
                    "summary": "Manulife Year-End Testing Freeze"
                },
                {
                    "program_handle": "acme_dateless",
                    "freeze_start_utc": "",
                    "freeze_end_utc": "",
                    "received_at": "Tue, 22 Dec 2026 12:00:00 +0000",
                    "internal_date_ms": 0,
                    "summary": "Holiday Freeze"
                }
            ],
            "program_roe_overrides": {
                "anthropic": {
                    "program_handle": "anthropic",
                    "required_headers": ["X-HackerOne-Handle"],
                    "requires_wearehackerone_email": true,
                    "no_third_party_vendors": true,
                    "stop_at_security_boundary": true,
                    "summary": "Anthropic Holiday Reminder!"
                }
            }
        });
        std::fs::write(
            rules_dir.join("hackerone_email_rules.json"),
            serde_json::to_string_pretty(&rules_json).unwrap(),
        )
        .expect("write rules snapshot");

        let snap = load_rfchunt_email_rules_snapshot(&tmp_root)
            .expect("load must succeed")
            .expect("snapshot must exist");
        assert_eq!(snap.testing_freezes[0].summary, "Manulife Year-End Testing Freeze");
        assert!(snap.program_roe_overrides.contains_key("anthropic"));
        assert_eq!(
            snap.program_roe_overrides["anthropic"].required_headers,
            vec!["X-HackerOne-Handle".to_string()]
        );

        let dec25 = DateTime::parse_from_rfc3339("2026-12-25T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let jan20 = DateTime::parse_from_rfc3339("2027-01-20T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(snap.is_program_frozen_at("acme_dateless", dec25));
        assert!(!snap.is_program_frozen_at("acme_dateless", jan20));

        // 2. Full-body base64url extraction catches Cloudflare #4337681 even when snippet is truncated
        // Base64url of: "We confirmed a tool argument can change the outbound API path. The request still uses the connected credential. The evidence does not show that the API accepted an unauthorized read or write."
        let b64_body = "V2UgY29uZmlybWVkIGEgdG9vbCBhcmd1bWVudCBjYW4gY2hhbmdlIHRoZSBvdXRib3VuZCBBUEkgcGF0aC4gVGhlIHJlcXVlc3Qgc3RpbGwgdXNlcyB0aGUgY29ubmVjdGVkIGNyZWRlbnRpYWwuIFRoZSBldmlkZW5jZSBkb2VzIG5vdCBzaG93IHRoYXQgdGhlIEFQSSBhY2NlcHRlZCBhbiB1bmF1dGhvcml6ZWQgcmVhZCBvciB3cml0ZS4";
        let payload = serde_json::json!({
            "mimeType": "multipart/alternative",
            "parts": [
                {
                    "mimeType": "text/plain",
                    "body": { "data": b64_body }
                }
            ]
        });
        let extracted = extract_plain_body_from_gmail_payload(&payload);
        assert!(extracted.contains("connected credential"));

        let cf_delta = parse_message_into_delta_with_body(
            "1a2a8fe1764e89c4",
            "\"cloudflare_security (via HackerOne)\" <no-reply@hackerone.com>",
            "[cloudflare] #4337681: Outbound Path Rewrite in mcp-server-cloudflare",
            "Thu, 24 Dec 2026 16:59:13 +0000",
            "Thank you for the detailed report and offline tests.",
            &extracted,
        )
        .expect("cloudflare N/A email must parse");
        assert_eq!(cf_delta.kind, "triage_update");
        assert_eq!(cf_delta.program_handle.as_deref(), Some("cloudflare"));
        assert!(cf_delta
            .discovered_rules
            .iter()
            .any(|r| r == "offline_outbound_url_rewrite_no_live_authz_impact"));

        // 3. Director freeze guard + status summary helpers
        assert!(check_program_testing_freeze_in_root(&tmp_root, "manulife", dec25).is_err());
        assert!(check_program_testing_freeze_in_root(&tmp_root, "ibm,manulife_vdp", dec25).is_err());
        assert!(check_program_testing_freeze_in_root(&tmp_root, "ibm,rails", dec25).is_ok());
        assert!(check_program_testing_freeze_in_root(&tmp_root, "manulife", jan20).is_ok());

        let status = build_email_rules_status_summary(&tmp_root, dec25);
        assert_eq!(status.get("loaded").and_then(|v| v.as_bool()), Some(true));
        let frozen_list = status
            .get("frozen_programs")
            .and_then(|v| v.as_array())
            .expect("frozen_programs array");
        assert!(frozen_list.iter().any(|v| v.as_str() == Some("manulife")));
        assert!(frozen_list.iter().any(|v| v.as_str() == Some("acme_dateless")));

        let _ = std::fs::remove_dir_all(&tmp_root);
    }

    #[test]
    fn test_dec_2026_full_rules_policy_summary_and_hourly_sync() {
        let tmp_root = std::env::temp_dir().join(format!(
            "mf_h1_dec2026_full_{}",
            std::process::id()
        ));
        let rules_dir = tmp_root.join("reports").join("rl_calibration");
        std::fs::create_dir_all(&rules_dir).expect("create temp rules dir");
        let rules_json = serde_json::json!({
            "schema": "rfchunt_hackerone_email_rules_v1",
            "updated_at_utc": "2026-12-24T22:00:00Z",
            "active_rule_flags": {
                "enforce_helper_string_no_sink_block": true,
                "enforce_unchained_open_redirect_block": true,
                "enforce_deprecated_sdk_block": true,
                "enforce_latest_upstream_freshness": true,
                "enforce_untrusted_taint_and_poc": true,
                "enforce_live_api_authz_impact_proof": true,
                "enforce_program_testing_freeze": true
            },
            "failure_tag_counts": {
                "helper_returns_string_no_sink": 1,
                "unchained_open_redirect_ineligible": 1,
                "stale_checkout_already_fixed_upstream": 1,
                "hardcoded_constant_no_untrusted_taint": 1,
                "offline_outbound_url_rewrite_no_live_authz_impact": 1
            },
            "testing_freezes": [
                {
                    "program_handle": "manulife",
                    "freeze_start_utc": "Dec 22, 2026 7:00PM EST",
                    "freeze_end_utc": "Jan 7, 2027 7:00PM EST",
                    "summary": "Manulife Year-End Testing Freeze"
                }
            ],
            "roe_overrides": {
                "anthropic": {
                    "program_handle": "anthropic",
                    "required_headers": ["X-HackerOne-Handle"],
                    "requires_wearehackerone_email": true,
                    "no_third_party_vendors": true,
                    "stop_at_security_boundary": true,
                    "summary": "Anthropic Holiday Reminder"
                }
            },
            "deprecated_components": ["shopify php sdk"]
        });
        std::fs::write(
            rules_dir.join("hackerone_email_rules.json"),
            serde_json::to_string_pretty(&rules_json).unwrap(),
        )
        .expect("write dec2026 rules snapshot");

        let snap = load_rfchunt_email_rules_snapshot(&tmp_root)
            .expect("load must succeed")
            .expect("snapshot must exist");

        // Manulife EST freeze bounds parsed cleanly
        let inside_freeze = DateTime::parse_from_rfc3339("2026-12-23T01:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let outside_freeze = DateTime::parse_from_rfc3339("2027-01-08T01:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert!(snap.is_program_frozen_at("manulife", inside_freeze));
        assert!(!snap.is_program_frozen_at("manulife", outside_freeze));

        // roe_overrides alias populated Anthropic X-HackerOne-Handle
        assert_eq!(
            snap.program_roe_overrides["anthropic"].required_headers,
            vec!["X-HackerOne-Handle".to_string()]
        );

        // Policy rules cover Shopify #4337770, Automattic #4340692, Anthropic #4317190, Cloudflare #4337681, Manulife freeze, Anthropic RoE
        let rules = snap.effective_policy_rules();
        assert!(rules.iter().any(|r| r.report_id == "4337770" && r.tag == "helper_returns_string_no_sink"));
        assert!(rules.iter().any(|r| r.report_id == "4337770" && r.tag == "unchained_open_redirect_ineligible"));
        assert!(rules.iter().any(|r| r.report_id == "4340692" && r.tag == "stale_checkout_already_fixed_upstream"));
        assert!(rules.iter().any(|r| r.report_id == "4317190" && r.tag == "hardcoded_constant_no_untrusted_taint"));
        assert!(rules.iter().any(|r| r.report_id == "4337681" && r.tag == "offline_outbound_url_rewrite_no_live_authz_impact"));
        assert!(rules.iter().any(|r| r.tag == "testing_freeze:manulife"));
        assert!(rules.iter().any(|r| r.tag == "roe_override:anthropic"));

        // Hourly sync metadata hydrated
        assert_eq!(snap.hourly_sync.last_sync_at, "2026-12-24T22:00:00Z");
        assert_eq!(snap.hourly_sync.interval_sec, 3600);
        assert!(snap.hourly_sync.synced_rule_count >= 7);

        let summary = build_email_rules_status_summary(&tmp_root, inside_freeze);
        assert_eq!(summary["hourly_sync"]["interval_sec"], 3600);
        assert!(summary["policy_rules"].as_array().unwrap().len() >= 7);
        assert!(summary["roe_overrides"]["anthropic"]["required_headers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v.as_str() == Some("X-HackerOne-Handle")));

        // Verify Anthropic #4317190 email message parser
        let anth_delta = parse_message_into_delta(
            "msg_4317190",
            "HackerOne <no-reply@hackerone.com>",
            "[Anthropic] #4317190 closed as Informative",
            "Wed, 16 Dec 2026 15:00:00 +0000",
            "The argument is a hardcoded constant version string rather than untrusted input.",
        )
        .expect("anthropic #4317190 must parse");
        assert_eq!(anth_delta.program_handle.as_deref(), Some("anthropic"));
        assert!(anth_delta
            .discovered_rules
            .iter()
            .any(|r| r == "hardcoded_constant_no_untrusted_taint"));

        let _ = std::fs::remove_dir_all(&tmp_root);
    }
}
