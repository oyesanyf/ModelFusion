//! Integration & regression tests for `cli` binary (R1-R4).
//!
//! Exercises the compiled `cli` binary (`env!("CARGO_BIN_EXE_cli")`) across:
//!   - `--program-schema` (`--dry-run`, SSRF URL blocking) & `--program-schema-check` fail-closed
//!   - `/browser` / `--browser-task` / `--browser` CLI help & non-research routing
//!   - Live `--server --port <ephemeral>` HTTP endpoints:
//!       * `POST /api/rfchunt/program-schema` (valid dry-run + SSRF 400 block)
//!       * `POST /orchestrate` (`/browser help`, `/browser unknown_subcmd_xyz`)
//!       * `POST /orchestrate` multi-turn `messages` forwarding to an ephemeral mock Ollama `/api/chat`

use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

struct ChildDropGuard(Child);

impl Drop for ChildDropGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn workspace_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("CARGO_MANIFEST_DIR should live at <root>/crates/cli")
        .to_path_buf()
}

fn reserve_ephemeral_port() -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback port");
    listener.local_addr().unwrap().port()
}

fn start_mock_ollama_server() -> (u16, Arc<Mutex<Vec<serde_json::Value>>>, std::sync::Arc<std::sync::atomic::AtomicBool>) {
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock ollama port");
    listener.set_nonblocking(true).unwrap();
    let port = listener.local_addr().unwrap().port();
    let chat_requests = Arc::new(Mutex::new(Vec::new()));
    let chat_clone = Arc::clone(&chat_requests);
    let stop_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let stop_clone = Arc::clone(&stop_flag);

    std::thread::spawn(move || {
        while !stop_clone.load(std::sync::atomic::Ordering::Relaxed) {
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                    let mut buf = Vec::new();
                    let mut tmp = [0u8; 4096];
                    let mut header_end = None;
                    let mut content_len = 0usize;

                    loop {
                        match stream.read(&mut tmp) {
                            Ok(0) => break,
                            Ok(n) => {
                                buf.extend_from_slice(&tmp[..n]);
                                if header_end.is_none() {
                                    if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                        header_end = Some(pos + 4);
                                        let head = String::from_utf8_lossy(&buf[..pos]);
                                        for line in head.lines() {
                                            if let Some((k, v)) = line.split_once(':') {
                                                if k.trim().eq_ignore_ascii_case("content-length") {
                                                    content_len = v.trim().parse::<usize>().unwrap_or(0);
                                                }
                                            }
                                        }
                                    }
                                }
                                if let Some(he) = header_end {
                                    if buf.len() >= he + content_len {
                                        break;
                                    }
                                }
                            }
                            Err(_) => break,
                        }
                    }

                    let head_end = header_end.unwrap_or(buf.len());
                    let head_str = String::from_utf8_lossy(&buf[..head_end]);
                    let first_line = head_str.lines().next().unwrap_or("");
                    let path = first_line.split_whitespace().nth(1).unwrap_or("/");
                    let body_bytes = if buf.len() > head_end {
                        &buf[head_end..(head_end + content_len).min(buf.len())]
                    } else {
                        &[]
                    };

                    let resp_json = if path.starts_with("/api/tags") || path.starts_with("/api/ps") {
                        serde_json::json!({
                            "models": [{ "name": "qwen2.5:1.5b", "model": "qwen2.5:1.5b" }]
                        })
                    } else if path.starts_with("/api/chat") {
                        if let Ok(req_val) = serde_json::from_slice::<serde_json::Value>(body_bytes) {
                            chat_clone.lock().unwrap().push(req_val);
                        }
                        serde_json::json!({
                            "model": "qwen2.5:1.5b",
                            "created_at": "2026-12-25T00:00:00Z",
                            "message": {
                                "role": "assistant",
                                "content": "RECALLED_ORBIT_77"
                            },
                            "done": true,
                            "done_reason": "stop"
                        })
                    } else {
                        serde_json::json!({ "ok": true })
                    };

                    let body_str = resp_json.to_string();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body_str.len(),
                        body_str
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    let _ = stream.flush();
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(15));
                }
                Err(_) => break,
            }
        }
    });

    (port, chat_requests, stop_flag)
}

#[test]
fn test_cli_program_schema_dry_run_and_fail_closed_check() {
    let root = workspace_root();
    let cli_bin = env!("CARGO_BIN_EXE_cli");

    // 1. Valid dry-run ProgramScopeSchema build
    let out = Command::new(cli_bin)
        .current_dir(&root)
        .env("RFCHUNT_OFFLINE", "1")
        .args([
            "--program-schema",
            "okg",
            "--url",
            "https://hackerone.com/okg/policy_scopes",
            "--dry-run",
        ])
        .output()
        .expect("execute cli --program-schema --dry-run");
    assert!(
        out.status.success(),
        "Expected --program-schema --dry-run to exit 0. stdout={}\nstderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let parsed: serde_json::Value = serde_json::from_slice(&out.stdout)
        .unwrap_or_else(|e| panic!("Expected JSON stdout, got err={} raw={}", e, String::from_utf8_lossy(&out.stdout)));
    assert_eq!(parsed.get("ok").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(parsed.get("program_handle").and_then(|v| v.as_str()), Some("okg"));
    assert_eq!(parsed.get("dry_run").and_then(|v| v.as_bool()), Some(true));

    // 2. SSRF / IMDS URL rejected fail-closed
    let ssrf_out = Command::new(cli_bin)
        .current_dir(&root)
        .env("RFCHUNT_OFFLINE", "1")
        .args([
            "--program-schema",
            "okg",
            "--url",
            "https://169.254.169.254/latest/meta-data/",
            "--dry-run",
        ])
        .output()
        .expect("execute cli --program-schema with IMDS URL");
    assert!(
        !ssrf_out.status.success(),
        "IMDS URL must fail closed in --program-schema"
    );

    // 3. Unparsed program handle fails closed under --program-schema-check
    let check_out = Command::new(cli_bin)
        .current_dir(&root)
        .env("RFCHUNT_OFFLINE", "1")
        .args([
            "--program-schema-check",
            "unparsed_program_zzz_999",
            "--target",
            "https://example.com/api",
            "--dry-run",
        ])
        .output()
        .expect("execute cli --program-schema-check");
    assert!(
        !check_out.status.success(),
        "Missing ProgramScopeSchema must fail closed under --program-schema-check"
    );
}

#[test]
fn test_cli_browser_help_and_preprocess_invocation() {
    let root = workspace_root();
    let cli_bin = env!("CARGO_BIN_EXE_cli");

    for args in [
        vec!["--browser-task", "help"],
        vec!["--browser", "--prompt", "help"],
        vec!["/browser", "help"],
    ] {
        let out = Command::new(cli_bin)
            .current_dir(&root)
            .env("RFCHUNT_OFFLINE", "1")
            .args(&args)
            .output()
            .unwrap_or_else(|e| panic!("execute cli {:?}: {}", args, e));
        assert!(
            out.status.success(),
            "Expected {:?} to succeed. stdout={}\nstderr={}",
            args,
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            stdout.to_lowercase().contains("browser"),
            "Expected browser usage output for {:?}, got: {}",
            args,
            stdout
        );
        assert!(
            !stdout.contains("Deep Web & arXiv Research"),
            "Browser CLI help must not fall through to --research: {}",
            stdout
        );
    }
}

#[tokio::test]
async fn test_server_program_schema_browser_and_multiturn_orchestrate() {
    let root = workspace_root();
    let cli_bin = env!("CARGO_BIN_EXE_cli");

    let (ollama_port, recorded_chats, stop_ollama) = start_mock_ollama_server();
    let srv_port = reserve_ephemeral_port();

    let tmp_dir = std::env::temp_dir().join(format!("mf_cli_srv_{}", uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&tmp_dir).unwrap();
    let db_path = tmp_dir.join("hf_models.db");
    let ov_dir = tmp_dir.join("ov_models");
    std::fs::create_dir_all(&ov_dir).unwrap();

    let child = Command::new(cli_bin)
        .current_dir(&root)
        .env("RFCHUNT_OFFLINE", "1")
        .env("LOCAL_OLLAMA_ENDPOINT", format!("http://127.0.0.1:{}", ollama_port))
        .args([
            "--server",
            "--port",
            &srv_port.to_string(),
            "--db-path",
            &db_path.to_string_lossy(),
            "--ov-model-dir",
            &ov_dir.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn cli --server");
    let _guard = ChildDropGuard(child);

    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(15))
        .build()
        .unwrap();
    let base_url = format!("http://127.0.0.1:{}", srv_port);

    // Wait for /health readiness
    let deadline = Instant::now() + Duration::from_secs(20);
    let mut ready = false;
    while Instant::now() < deadline {
        if let Ok(resp) = client.get(format!("{}/health", base_url)).send().await {
            if resp.status().is_success() {
                ready = true;
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    assert!(ready, "cli --server did not become healthy on {}", base_url);

    // 1. POST /api/rfchunt/program-schema (valid dry-run + SSRF rejection)
    let ps_ok = client
        .post(format!("{}/api/rfchunt/program-schema", base_url))
        .json(&serde_json::json!({
            "action": "build",
            "program_handle": "okg",
            "policy_scopes_url": "https://hackerone.com/okg/policy_scopes",
            "allow_network": false,
            "dry_run": true
        }))
        .send()
        .await
        .expect("POST /api/rfchunt/program-schema ok");
    assert_eq!(ps_ok.status(), reqwest::StatusCode::OK);
    let ps_ok_json: serde_json::Value = ps_ok.json().await.unwrap();
    assert_eq!(ps_ok_json.get("ok").and_then(|v| v.as_bool()), Some(true));
    assert_eq!(ps_ok_json.get("program_handle").and_then(|v| v.as_str()), Some("okg"));

    let ps_ssrf = client
        .post(format!("{}/api/rfchunt/program-schema", base_url))
        .json(&serde_json::json!({
            "action": "build",
            "program_handle": "okg",
            "policy_scopes_url": "https://169.254.169.254/latest/meta-data/",
            "dry_run": true
        }))
        .send()
        .await
        .expect("POST /api/rfchunt/program-schema ssrf");
    assert_eq!(ps_ssrf.status(), reqwest::StatusCode::BAD_REQUEST);

    // 2. POST /orchestrate with /browser help and /browser unknown_subcmd_xyz (never --research)
    let br_help = client
        .post(format!("{}/orchestrate", base_url))
        .json(&serde_json::json!({ "prompt": "/browser help" }))
        .send()
        .await
        .expect("POST /orchestrate /browser help");
    assert_eq!(br_help.status(), reqwest::StatusCode::OK);
    let br_help_json: serde_json::Value = br_help.json().await.unwrap();
    let br_help_content = br_help_json.get("content").and_then(|v| v.as_str()).unwrap_or("");
    assert!(br_help_content.contains("HugOS Browser"), "Got: {}", br_help_content);
    assert!(!br_help_content.contains("Deep Web & arXiv Research"));

    let br_unk = client
        .post(format!("{}/orchestrate", base_url))
        .json(&serde_json::json!({ "prompt": "/browser unknown_subcmd_xyz" }))
        .send()
        .await
        .expect("POST /orchestrate /browser unknown_subcmd_xyz");
    assert_eq!(br_unk.status(), reqwest::StatusCode::OK);
    let br_unk_json: serde_json::Value = br_unk.json().await.unwrap();
    let br_unk_content = br_unk_json.get("content").and_then(|v| v.as_str()).unwrap_or("");
    assert!(br_unk_content.contains("Unrecognized"), "Got: {}", br_unk_content);
    assert!(!br_unk_content.contains("Deep Web & arXiv Research"));

    // 3. POST /orchestrate multi-turn messages forwarded cleanly to mock Ollama /api/chat
    let orch = client
        .post(format!("{}/orchestrate", base_url))
        .json(&serde_json::json!({
            "prompt": "What was my secret code?",
            "messages": [
                { "role": "user", "content": "Remember secret code ORBIT-77." },
                { "role": "assistant", "content": "I will remember ORBIT-77." },
                { "role": "user", "content": "What was my secret code?" }
            ],
            "ollama": true,
            "fusion": false,
            "model": "qwen2.5:1.5b",
            "budget": 1.0
        }))
        .send()
        .await
        .expect("POST /orchestrate multi-turn");
    assert_eq!(orch.status(), reqwest::StatusCode::OK);
    let orch_json: serde_json::Value = orch.json().await.unwrap();
    let orch_content = orch_json.get("content").and_then(|v| v.as_str()).unwrap_or("");
    assert!(
        orch_content.contains("RECALLED_ORBIT_77"),
        "Expected mock Ollama response, got: {}",
        orch_content
    );

    let chats = recorded_chats.lock().unwrap();
    assert!(!chats.is_empty(), "Mock Ollama /api/chat must have received at least 1 request");
    let chat_msgs = chats[0]
        .get("messages")
        .and_then(|v| v.as_array())
        .expect("/api/chat payload must have messages array");
    let contents: Vec<(&str, &str)> = chat_msgs
        .iter()
        .filter_map(|m| Some((m.get("role")?.as_str()?, m.get("content")?.as_str()?)))
        .collect();
    for &(_r, c) in &contents {
        assert!(!c.contains("USER REQUEST (PRIORITY):"), "Mangling found in /api/chat turn: {}", c);
    }
    assert!(
        contents.iter().any(|&(r, c)| r == "user" && c.contains("ORBIT-77")),
        "Prior user turn missing from /api/chat messages: {:?}",
        contents
    );
    assert!(
        contents.iter().any(|&(r, c)| r == "assistant" && c.contains("I will remember ORBIT-77.")),
        "Prior assistant turn missing from /api/chat messages: {:?}",
        contents
    );
    assert!(
        contents.last().map(|&(r, c)| r == "user" && c.contains("What was my secret code?")).unwrap_or(false),
        "Final user turn missing from /api/chat messages: {:?}",
        contents
    );

    stop_ollama.store(true, std::sync::atomic::Ordering::Relaxed);
    drop(_guard);
    let _ = std::fs::remove_dir_all(&tmp_dir);
}
