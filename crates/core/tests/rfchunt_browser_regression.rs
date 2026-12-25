//! Integration & regression tests for `modelfusion_core::rfchunt_bridge` and
//! `modelfusion_core::browser` (R1-R4).
//!
//! Covers:
//!   - `validate_program_handle`, `validate_external_policy_url` SSRF/IMDS/localhost blocks
//!   - `build_program_scope_argv`, `build_cyberstrike_autoprovision_argv`, `build_draft_gate_verify_argv`
//!   - `persist_program_schema_metadata` atomic `.tmp` + `rename` persistence
//!   - `ALLOWED_LEAN_ORACLE_COMMANDS` strict scoping (`draft-gate-verify` excluded)
//!   - `ensure_cdp_browser` HackerOne-only boundary vs `validate_general_browser_url` /
//!     `ensure_general_cdp_browser` permitting loopback while blocking IMDS & unsafe schemes
//!   - `normalize_browser_url_or_domain`, `execute_browser_command` status/unknown-subcommand
//!     non-fallback, and live ephemeral `127.0.0.1:0` loopback HTTP + CDP WebSocket/JSON `/json/list`
//!     round-trips (`status`, `tabs`, `open`, `extract`, `click`, `type`, `close`).

use modelfusion_core::browser::{
    browser_status_report, ensure_cdp_browser, ensure_general_cdp_browser, execute_browser_command,
    normalize_browser_url_or_domain, validate_general_browser_url, validate_hackerone_url,
};
use modelfusion_core::rfchunt_bridge::{
    build_cyberstrike_autoprovision_argv, build_draft_gate_verify_argv, build_program_scope_argv,
    persist_program_schema_metadata, resolve_modelfusion_root, validate_external_policy_url,
    validate_program_handle, DraftGateFactsInput, ProgramScopeCommandAction,
    ALLOWED_LEAN_ORACLE_COMMANDS,
};
use std::path::Path;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

#[derive(Debug, Default)]
struct MockCdpState {
    navigated_urls: Vec<String>,
    evaluated_scripts: Vec<String>,
    typed_texts: Vec<String>,
    closed_tabs: Vec<String>,
    page_title: String,
    page_html: String,
    tabs_closed: bool,
}

async fn start_ephemeral_http_fixture() -> (u16, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let _ = sock.read(&mut buf).await;
                let body = "<html><head><title>Fixture App</title></head><body>\
                    <h1>Fixture Dashboard</h1>\
                    <button id=\"submit-btn\">Submit</button>\
                    <input id=\"search-box\" type=\"text\" />\
                    <table><tr><th>Asset</th><th>Status</th></tr><tr><td>api.okg.com</td><td>in-scope</td></tr></table>\
                    </body></html>";
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
            });
        }
    });
    (port, handle)
}

fn encode_ws_server_text_frame(text: &str) -> Vec<u8> {
    let bytes = text.as_bytes();
    let mut frame = Vec::with_capacity(bytes.len() + 10);
    frame.push(0x81); // FIN + text
    if bytes.len() <= 125 {
        frame.push(bytes.len() as u8);
    } else if bytes.len() <= 65535 {
        frame.push(126);
        frame.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
    } else {
        frame.push(127);
        frame.extend_from_slice(&(bytes.len() as u64).to_be_bytes());
    }
    frame.extend_from_slice(bytes);
    frame
}

fn try_decode_masked_ws_frame(buf: &mut Vec<u8>) -> Option<(u8, String)> {
    if buf.len() < 2 {
        return None;
    }
    let opcode = buf[0] & 0x0F;
    let masked = (buf[1] & 0x80) != 0;
    let mut len = (buf[1] & 0x7F) as usize;
    let mut offset = 2;
    if len == 126 {
        if buf.len() < 4 {
            return None;
        }
        len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
        offset = 4;
    } else if len == 127 {
        if buf.len() < 10 {
            return None;
        }
        len = u64::from_be_bytes([
            buf[2], buf[3], buf[4], buf[5], buf[6], buf[7], buf[8], buf[9],
        ]) as usize;
        offset = 10;
    }
    let mask = if masked {
        if buf.len() < offset + 4 {
            return None;
        }
        let m = [buf[offset], buf[offset + 1], buf[offset + 2], buf[offset + 3]];
        offset += 4;
        Some(m)
    } else {
        None
    };
    if buf.len() < offset + len {
        return None;
    }
    let mut payload = buf[offset..offset + len].to_vec();
    if let Some(m) = mask {
        for (i, b) in payload.iter_mut().enumerate() {
            *b ^= m[i % 4];
        }
    }
    buf.drain(..offset + len);
    Some((opcode, String::from_utf8_lossy(&payload).into_owned()))
}

async fn start_ephemeral_cdp_fixture(initial_url: &str) -> (u16, Arc<Mutex<MockCdpState>>, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let state = Arc::new(Mutex::new(MockCdpState {
        navigated_urls: vec![initial_url.to_string()],
        page_title: "Fixture App".to_string(),
        page_html: "<html><head><title>Fixture App</title></head><body>\
            <h1>Fixture Dashboard</h1>\
            <button id=\"submit-btn\">Submit</button>\
            <input id=\"search-box\" type=\"text\" />\
            <table><tr><th>Asset</th><th>Status</th></tr><tr><td>api.okg.com</td><td>in-scope</td></tr></table>\
            </body></html>"
            .to_string(),
        ..Default::default()
    }));
    let state_clone = Arc::clone(&state);

    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else {
                break;
            };
            let st = Arc::clone(&state_clone);
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let header_end;
                loop {
                    let Ok(n) = sock.read(&mut tmp).await else {
                        return;
                    };
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                        header_end = pos + 4;
                        break;
                    }
                }
                let req_head = String::from_utf8_lossy(&buf[..header_end]).into_owned();
                let first_line = req_head.lines().next().unwrap_or("");
                let path = first_line.split_whitespace().nth(1).unwrap_or("/");

                if req_head.to_ascii_lowercase().contains("upgrade: websocket") {
                    let ws_resp = "HTTP/1.1 101 Switching Protocols\r\n\
                        Upgrade: websocket\r\n\
                        Connection: Upgrade\r\n\
                        Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n";
                    if sock.write_all(ws_resp.as_bytes()).await.is_err() {
                        return;
                    }
                    let mut ws_buf = buf[header_end..].to_vec();
                    loop {
                        while let Some((opcode, txt)) = try_decode_masked_ws_frame(&mut ws_buf) {
                            if opcode == 8 {
                                return;
                            }
                            if opcode != 1 {
                                continue;
                            }
                            let Ok(cmd_val) = serde_json::from_str::<serde_json::Value>(&txt) else {
                                continue;
                            };
                            let id = cmd_val.get("id").and_then(|v| v.as_u64()).unwrap_or(1);
                            let method = cmd_val.get("method").and_then(|v| v.as_str()).unwrap_or("");
                            let params = cmd_val.get("params").cloned().unwrap_or_default();

                            let result = match method {
                                "Page.navigate" => {
                                    let url = params.get("url").and_then(|v| v.as_str()).unwrap_or("");
                                    let mut guard = st.lock().unwrap();
                                    guard.navigated_urls.push(url.to_string());
                                    serde_json::json!({ "frameId": "frame-1" })
                                }
                                "Runtime.evaluate" => {
                                    let expr = params.get("expression").and_then(|v| v.as_str()).unwrap_or("");
                                    let mut guard = st.lock().unwrap();
                                    guard.evaluated_scripts.push(expr.to_string());
                                    if expr.contains("document.title") {
                                        serde_json::json!({ "result": { "value": guard.page_title } })
                                    } else if expr.contains("outerHTML") {
                                        serde_json::json!({ "result": { "value": guard.page_html } })
                                    } else if expr.contains(".click()") || expr.contains(".focus()") {
                                        serde_json::json!({ "result": { "value": true } })
                                    } else {
                                        serde_json::json!({ "result": { "value": null } })
                                    }
                                }
                                "Input.insertText" => {
                                    let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
                                    let mut guard = st.lock().unwrap();
                                    guard.typed_texts.push(text.to_string());
                                    serde_json::json!({})
                                }
                                _ => serde_json::json!({}),
                            };

                            let reply = serde_json::json!({ "id": id, "result": result }).to_string();
                            let frame = encode_ws_server_text_frame(&reply);
                            if sock.write_all(&frame).await.is_err() {
                                return;
                            }
                        }
                        let Ok(n) = sock.read(&mut tmp).await else {
                            return;
                        };
                        if n == 0 {
                            return;
                        }
                        ws_buf.extend_from_slice(&tmp[..n]);
                    }
                } else {
                    let (status, body) = if path == "/json/version" {
                        (
                            "200 OK",
                            serde_json::json!({
                                "Browser": "HugOS-Chromium/131.0",
                                "Protocol-Version": "1.3"
                            })
                            .to_string(),
                        )
                    } else if path == "/json/list" {
                        let guard = st.lock().unwrap();
                        if guard.tabs_closed {
                            ("200 OK", "[]".to_string())
                        } else {
                            let cur_url = guard
                                .navigated_urls
                                .last()
                                .cloned()
                                .unwrap_or_else(|| "about:blank".to_string());
                            let list = serde_json::json!([
                                {
                                    "id": "tab-1",
                                    "title": guard.page_title,
                                    "type": "page",
                                    "url": cur_url,
                                    "webSocketDebuggerUrl": format!("ws://127.0.0.1:{}/devtools/page/tab-1", port)
                                }
                            ]);
                            ("200 OK", list.to_string())
                        }
                    } else if let Some(tid) = path.strip_prefix("/json/close/") {
                        let mut guard = st.lock().unwrap();
                        guard.closed_tabs.push(tid.to_string());
                        guard.tabs_closed = true;
                        ("200 OK", "Target is closing".to_string())
                    } else {
                        ("404 Not Found", "{}".to_string())
                    };
                    let resp = format!(
                        "HTTP/1.1 {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        status,
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                }
            });
        }
    });
    (port, state, handle)
}

#[test]
fn test_rfchunt_bridge_program_scope_ssrf_and_argv_contracts() {
    let mf_root = resolve_modelfusion_root();
    let rf_root = Path::new(r"d:\harfile\ModelFusion\mcp\rfchunt");

    // 1. Handle validation
    assert_eq!(validate_program_handle("okg").unwrap(), "okg");
    assert_eq!(validate_program_handle("Shopify_VDP-2").unwrap(), "Shopify_VDP-2");
    for bad in ["", "-evil", "../etc", "okg\n", "okg bad", &"x".repeat(65)] {
        assert!(validate_program_handle(bad).is_err(), "Handle must fail: {:?}", bad);
    }

    // 2. External policy URL SSRF/HTTPS-only validation
    assert!(validate_external_policy_url("https://hackerone.com/okg/policy_scopes").is_ok());
    assert!(
        validate_external_policy_url("https://www.shopify.com/bugbounty/criteria?q=ineligible-issues")
            .is_ok()
    );
    for bad_url in [
        "http://hackerone.com/okg/policy_scopes",
        "https://127.0.0.1/policy",
        "https://localhost/policy",
        "https://[::1]/policy",
        "https://10.0.0.1/policy",
        "https://172.16.0.1/policy",
        "https://192.168.1.10/policy",
        "https://169.254.169.254/latest/meta-data/",
        "https://metadata.google.internal/computeMetadata/v1/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "https://user:pass@hackerone.com/okg",
    ] {
        assert!(
            validate_external_policy_url(bad_url).is_err(),
            "External policy URL must be rejected: {}",
            bad_url
        );
    }

    // 3. Argv builders for ProgramScopeSchema, CyberStrike auto-provision, DraftQualityGate
    let build_argv = build_program_scope_argv(
        &mf_root,
        rf_root,
        &ProgramScopeCommandAction::Build {
            handle: "okg".to_string(),
            policy_scopes_url: Some("https://hackerone.com/okg/policy_scopes".to_string()),
            external_urls: vec![
                "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues".to_string(),
            ],
            allow_network: false,
            dry_run: true,
            reports_dir: Some("reports".to_string()),
        },
    )
    .unwrap();
    assert!(build_argv[0].ends_with("rfchunt_bridge_cli.py"));
    assert_eq!(build_argv[1], "program-schema-build");
    assert!(build_argv.windows(2).any(|w| w == ["--handle", "okg"]));
    assert!(build_argv.contains(&"--dry-run".to_string()));

    let cs_argv = build_cyberstrike_autoprovision_argv(&mf_root, rf_root, false).unwrap();
    assert_eq!(cs_argv[1], "cyberstrike-provision");

    let mut facts = DraftGateFactsInput::default();
    facts.target_synced_to_latest_upstream = false;
    facts.program_schema_parsed = true;
    facts.violates_program_schema_rule = false;
    let dg_argv = build_draft_gate_verify_argv(&mf_root, rf_root, &facts).unwrap();
    assert_eq!(dg_argv[1], "draft-gate-verify");
    assert!(dg_argv
        .windows(2)
        .any(|w| w == ["--target-synced-to-latest-upstream", "false"]));

    // 4. ALLOWED_LEAN_ORACLE_COMMANDS excludes draft-gate-verify
    assert!(!ALLOWED_LEAN_ORACLE_COMMANDS.contains(&"draft-gate-verify"));
    assert!(ALLOWED_LEAN_ORACLE_COMMANDS.contains(&"leangate-batch"));

    // 5. Atomic persist_program_schema_metadata
    let tmp_dir = std::env::temp_dir().join(format!("mf_core_reg_{}", uuid::Uuid::new_v4()));
    let meta = serde_json::json!({ "program_handle": "okg", "schema_sha256": "deadbeef" });
    let out_path = persist_program_schema_metadata(&tmp_dir, "okg", &meta).unwrap();
    assert!(out_path.is_file());
    assert!(!out_path.with_file_name("okg.meta.json.tmp").exists());
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn test_browser_url_boundaries_and_ephemeral_loopback_cdp_workflow() {
    // 1. HackerOne strict URL guard vs general browser URL guard
    assert!(validate_hackerone_url("https://hackerone.com/okg/policy_scopes").is_ok());
    assert!(validate_hackerone_url("http://127.0.0.1:8080/").is_err());

    assert!(validate_general_browser_url("http://127.0.0.1:8080/app").is_ok());
    assert!(validate_general_browser_url("http://localhost:3000").is_ok());
    assert!(validate_general_browser_url("https://example.com/path").is_ok());
    for bad in [
        "http://169.254.169.254/latest/meta-data/",
        "https://metadata.google.internal/computeMetadata/v1/",
        "http://100.100.100.200/latest/meta-data/",
        "file:///etc/passwd",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
        "chrome://settings",
        "about:config",
    ] {
        assert!(
            validate_general_browser_url(bad).is_err(),
            "validate_general_browser_url must block: {}",
            bad
        );
    }

    assert_eq!(
        normalize_browser_url_or_domain("example.com").unwrap(),
        "https://example.com"
    );
    assert_eq!(
        normalize_browser_url_or_domain("127.0.0.1:8080/test").unwrap(),
        "http://127.0.0.1:8080/test"
    );
    assert_eq!(
        normalize_browser_url_or_domain("ww.google.com").unwrap(),
        "https://www.google.com"
    );

    // ensure_cdp_browser must fail closed on non-HackerOne URL when CDP port is offline & auto_launch=true
    let offline_h1 = ensure_cdp_browser(19997, "https://example.com", true).await;
    assert!(offline_h1.is_err());

    // Offline status & unknown subcommand never fall through to --research
    let offline_status = browser_status_report(19998).await;
    assert_eq!(offline_status.status, "offline");
    assert_eq!(offline_status.action, "status");

    let unknown_res = execute_browser_command("/browser unknown_xyz_cmd", 19998, false).await;
    assert_eq!(unknown_res.action, "unknown_subcommand");
    assert_eq!(unknown_res.status, "error");

    // 2. Real ephemeral loopback HTTP + CDP WebSocket/JSON `/json/list` round-trip
    let (http_port, http_handle) = start_ephemeral_http_fixture().await;
    let fixture_url = format!("http://127.0.0.1:{}/", http_port);
    let (cdp_port, cdp_state, cdp_handle) = start_ephemeral_cdp_fixture(&fixture_url).await;

    // ensure_general_cdp_browser attaches to active loopback CDP on ephemeral port
    let (_cdp_client, launched) = ensure_general_cdp_browser(Some(&fixture_url), cdp_port, false)
        .await
        .expect("Should attach to running ephemeral CDP fixture");
    assert!(!launched);

    // `/browser status` reports connected + tab from `/json/list`
    let status_res = execute_browser_command("/browser status", cdp_port, false).await;
    assert_eq!(status_res.status, "connected");
    assert_eq!(status_res.tabs.len(), 1);
    assert_eq!(status_res.tabs[0].url, fixture_url);

    // `/browser tabs`
    let tabs_res = execute_browser_command("tabs", cdp_port, false).await;
    assert_eq!(tabs_res.status, "ok");
    assert_eq!(tabs_res.action, "tabs");
    assert_eq!(tabs_res.tabs.len(), 1);

    // `/browser open http://127.0.0.1:<http_port>/dashboard`
    let target_dash = format!("http://127.0.0.1:{}/dashboard", http_port);
    let open_res = execute_browser_command(&format!("open {}", target_dash), cdp_port, false).await;
    assert_eq!(open_res.status, "ok", "open failed: {:?}", open_res.error);
    assert_eq!(open_res.action, "open");
    assert!(open_res
        .extracted_text
        .as_deref()
        .unwrap_or("")
        .contains("Fixture Dashboard"));

    // `/browser extract`
    let extract_res = execute_browser_command("extract", cdp_port, false).await;
    assert_eq!(extract_res.status, "ok");
    assert_eq!(extract_res.action, "extract");
    assert!(extract_res.markdown.contains("Extracted Tables"));

    // `/browser click #submit-btn`
    let click_res = execute_browser_command("click #submit-btn", cdp_port, false).await;
    assert_eq!(click_res.status, "ok", "click failed: {:?}", click_res.error);
    assert_eq!(click_res.action, "click");

    // `/browser type #search-box "okg scope"`
    let type_res = execute_browser_command("type #search-box \"okg scope\"", cdp_port, false).await;
    assert_eq!(type_res.status, "ok", "type failed: {:?}", type_res.error);
    assert_eq!(type_res.action, "type");

    // `/browser close 1`
    let close_res = execute_browser_command("close 1", cdp_port, false).await;
    assert_eq!(close_res.status, "ok", "close failed: {:?}", close_res.error);
    assert_eq!(close_res.action, "close");
    assert!(close_res.tabs.is_empty());

    {
        let guard = cdp_state.lock().unwrap();
        assert!(guard.navigated_urls.contains(&target_dash));
        assert!(guard.typed_texts.contains(&"okg scope".to_string()));
        assert_eq!(guard.closed_tabs, vec!["tab-1".to_string()]);
    }

    cdp_handle.abort();
    http_handle.abort();
}
