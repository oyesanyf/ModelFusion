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

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::time::Duration;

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

/// Parses a single filtered `@hackerone.com` / `@github.com` Gmail message into a scrubbed `DirectorInboxDelta`.
pub fn parse_message_into_delta(
    message_id: &str,
    from_header: &str,
    subject: &str,
    received_at: &str,
    snippet: &str,
) -> Option<DirectorInboxDelta> {
    let sender = extract_allowed_sender_email(from_header)?;
    let combined_text = format!("{} {}", subject, snippet);
    let combined_lower = combined_text.to_ascii_lowercase();

    let (kind, priority_score) = if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("invited")
            || combined_lower.contains("invitation")
            || combined_lower.contains("private program")
            || combined_lower.contains("private bug bounty"))
    {
        ("private_invitation".to_string(), 0.98)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("bounty")
            || combined_lower.contains("awarded")
            || combined_lower.contains("reward"))
    {
        ("bounty_award".to_string(), 0.90)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("scope") || combined_lower.contains("policy"))
    {
        ("scope_change".to_string(), 0.85)
    } else if sender.ends_with("@hackerone.com")
        && (combined_lower.contains("triaged")
            || combined_lower.contains("needs more information")
            || combined_lower.contains("resolved")
            || combined_lower.contains("duplicate")
            || combined_lower.contains("informative")
            || combined_lower.contains("report #")
            || combined_lower.contains("state changed"))
    {
        ("triage_update".to_string(), 0.80)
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

    // Extract program handle from HackerOne URL or common invitation patterns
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
        if let Ok(re_prog) = Regex::new(r"(?i)(?:invited you to|program[:\s]+|bug bounty program\s+)([a-z0-9][a-z0-9_\-]{1,62})") {
            if let Some(caps) = re_prog.captures(&format!("{} {}", subject, snippet)) {
                if let Some(m) = caps.get(1) {
                    let cand = m.as_str().trim();
                    if !matches!(cand.to_ascii_lowercase().as_str(), "the" | "their" | "a" | "new" | "private") {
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
                note: Some(
                    "dry_run: RFCHUNT_GMAIL_ACCESS_TOKEN and gmail_token.json are not configured; zero mutations performed".to_string(),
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
            note: Some(
                "dry_run: verified strict https://www.googleapis.com/auth/gmail.readonly scope; skipped live Gmail inbox fetch and state persistence".to_string(),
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
    let mut queued_targets = Vec::new();
    let messages_scanned = msg_ids.len();

    for msg_id in msg_ids {
        if !msg_id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            continue;
        }
        let msg_url = format!(
            "https://gmail.googleapis.com/gmail/v1/users/me/messages/{}",
            msg_id
        );
        let msg_resp = match client
            .get(&msg_url)
            .bearer_auth(&access_token)
            .query(&[
                ("format", "metadata"),
                ("metadataHeaders", "From"),
                ("metadataHeaders", "Subject"),
                ("metadataHeaders", "Date"),
            ])
            .send()
            .await
        {
            Ok(r) if r.status().is_success() => r,
            _ => continue,
        };

        let msg_json: serde_json::Value = match msg_resp.json().await {
            Ok(v) => v,
            Err(_) => continue,
        };

        let headers = msg_json
            .get("payload")
            .and_then(|p| p.get("headers"))
            .and_then(|h| h.as_array());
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

        if let Some(delta) = parse_message_into_delta(
            &msg_id,
            &from_hdr,
            &subject_hdr,
            &date_hdr,
            snippet,
        ) {
            if let Some(ref handle) = delta.program_handle {
                if !queued_targets.contains(handle) {
                    queued_targets.push(handle.clone());
                }
            }
            deltas.push(delta);
        }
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

    Ok(GmailSyncResult {
        ok: true,
        dry_run: false,
        scope_verified: true,
        verified_scopes,
        messages_scanned,
        matched_count,
        deltas,
        queued_targets,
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
}
