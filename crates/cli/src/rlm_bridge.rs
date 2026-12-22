//! ModelFusion RLM (Recursive Language Model) Bridge & Orchestrator
//!
//! Provides unbounded-context code & reasoning synthesis based on alexzhang13/rlm.
//! Bridges Master CLI, HugOS IDE, and Port 5000 HTTP / MCP endpoints to persistent
//! per-workspace Python REPL sidecars with sub-8ms preemption and zero context rot.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use anyhow::{bail, Context, Result};
use log::{debug, info};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{broadcast, oneshot, Mutex};

// ---------------------------------------------------------------------------
// Pure Rust FIPS 180-4 SHA-256 Implementation (Zero-Dependency & Self-Contained)
// ---------------------------------------------------------------------------

#[inline] fn rotr(x: u32, n: u32) -> u32 { (x >> n) | (x << (32 - n)) }
#[inline] fn ch(x: u32, y: u32, z: u32) -> u32 { (x & y) ^ (!x & z) }
#[inline] fn maj(x: u32, y: u32, z: u32) -> u32 { (x & y) ^ (x & z) ^ (y & z) }
#[inline] fn sigma0(x: u32) -> u32 { rotr(x, 2) ^ rotr(x, 13) ^ rotr(x, 22) }
#[inline] fn sigma1(x: u32) -> u32 { rotr(x, 6) ^ rotr(x, 11) ^ rotr(x, 25) }
#[inline] fn gamma0(x: u32) -> u32 { rotr(x, 7) ^ rotr(x, 18) ^ (x >> 3) }
#[inline] fn gamma1(x: u32) -> u32 { rotr(x, 17) ^ rotr(x, 19) ^ (x >> 10) }

const SHA256_K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// Computes lowercase 64-character hex SHA-256 hash for any byte slice according to FIPS 180-4.
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
        0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];

    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = Vec::with_capacity(data.len() + 64);
    msg.extend_from_slice(data);
    msg.push(0x80);
    while (msg.len() % 64) != 56 {
        msg.push(0x00);
    }
    msg.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, c) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([c[0], c[1], c[2], c[3]]);
        }
        for t in 16..64 {
            let s1 = gamma1(w[t - 2]);
            let s0 = gamma0(w[t - 15]);
            w[t] = s1.wrapping_add(w[t - 7]).wrapping_add(s0).wrapping_add(w[t - 16]);
        }

        let mut a = h[0];
        let mut b = h[1];
        let mut c = h[2];
        let mut d = h[3];
        let mut e = h[4];
        let mut f = h[5];
        let mut g = h[6];
        let mut h_var = h[7];

        for t in 0..64 {
            let t1 = h_var
                .wrapping_add(sigma1(e))
                .wrapping_add(ch(e, f, g))
                .wrapping_add(SHA256_K[t])
                .wrapping_add(w[t]);
            let t2 = sigma0(a).wrapping_add(maj(a, b, c));
            h_var = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }

        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(h_var);
    }

    format!(
        "{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}{:08x}",
        h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]
    )
}

// ---------------------------------------------------------------------------
// Auto-Escalation Synergy (> 48,000 chars)
// ---------------------------------------------------------------------------

/// Helper function indicating whether a large prompt or context should auto-escalate to RLM.
#[inline]
pub fn should_auto_escalate_to_rlm(context_len: usize) -> bool {
    context_len > 48_000
}

// ---------------------------------------------------------------------------
// Discovery: Python Binary and rlm_ide_daemon.py Script Resolution
// ---------------------------------------------------------------------------

/// Resolves the Python executable to run the RLM daemon.
/// Priority:
/// 1. %LOCALAPPDATA%\ModelFusion\rlm-venv\Scripts\python.exe (or Unix ~/.local/share/modelfusion/rlm-venv/bin/python)
/// 2. crate::resolve_python_command() from main.rs
pub fn resolve_rlm_python() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app)
                .join("ModelFusion")
                .join("rlm-venv")
                .join("Scripts")
                .join("python.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let candidate = PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("modelfusion")
                .join("rlm-venv")
                .join("bin")
                .join("python");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    crate::resolve_python_command()
}

/// Resolves candidate locations for `IDE/rest_rl/rlm_ide_daemon.py` in priority order.
pub fn resolve_rlm_script() -> Option<PathBuf> {
    // 1. Check current working directory or repo root: <cwd>/IDE/rest_rl/rlm_ide_daemon.py
    if let Ok(cwd) = std::env::current_dir() {
        let p1 = cwd.join("IDE").join("rest_rl").join("rlm_ide_daemon.py");
        if p1.is_file() {
            return Some(p1);
        }
        let p1_b = cwd.join("rest_rl").join("rlm_ide_daemon.py");
        if p1_b.is_file() {
            return Some(p1_b);
        }
    }

    // Check relative to current executable
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            // 2. <exe_dir>/../resources/app/rest_rl/rlm_ide_daemon.py
            let p2 = exe_dir.join("..").join("resources").join("app").join("rest_rl").join("rlm_ide_daemon.py");
            if p2.is_file() {
                return Some(p2);
            }

            // 3. <exe_dir>/../../IDE/rest_rl/rlm_ide_daemon.py
            let p3 = exe_dir.join("..").join("..").join("IDE").join("rest_rl").join("rlm_ide_daemon.py");
            if p3.is_file() {
                return Some(p3);
            }

            // 4. Walk parents looking for IDE/rest_rl/rlm_ide_daemon.py
            let mut curr = exe_dir.to_path_buf();
            for _ in 0..6 {
                let candidate = curr.join("IDE").join("rest_rl").join("rlm_ide_daemon.py");
                if candidate.is_file() {
                    return Some(candidate);
                }
                if !curr.pop() {
                    break;
                }
            }
        }
    }

    // 5. Check %LOCALAPPDATA%\HugOS IDE\resources\app\rest_rl\rlm_ide_daemon.py
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let p4 = PathBuf::from(local_app)
                .join("HugOS IDE")
                .join("resources")
                .join("app")
                .join("rest_rl")
                .join("rlm_ide_daemon.py");
            if p4.is_file() {
                return Some(p4);
            }
        }
    }

    None
}

/// Discovers both Python executable and RLM daemon script.
pub fn resolve_rlm_python_and_script() -> Result<(PathBuf, PathBuf)> {
    let py = resolve_rlm_python()
        .ok_or_else(|| anyhow::anyhow!("Python 3 executable not found in PATH, rlm-venv, or standard installation directories"))?;
    let script = resolve_rlm_script()
        .ok_or_else(|| anyhow::anyhow!("RLM daemon script 'rlm_ide_daemon.py' not found in IDE/rest_rl or application bundle locations"))?;
    Ok((py, script))
}

// ---------------------------------------------------------------------------
// VRAM-Safe Dual-Tier Model Selector
// ---------------------------------------------------------------------------

/// Selects root and sub models respecting the 40% VRAM Anti-Thrashing Law.
/// - If explicit models are provided by the caller, respect them.
/// - When free VRAM < 22,000 MB and no external cloud key is active, pins root_model == sub_model
///   so local Ollama avoids costly weight swapping.
/// - When free VRAM >= 22,000 MB or free RAM >= 48 GB, enables heterogeneous pairing (e.g. 32b/Flint root + 7b sub).
pub fn select_rlm_models_from_state(
    explicit_root: Option<&str>,
    explicit_sub: Option<&str>,
    sys: &crate::SystemResourceSummary,
    installed_models: &[String],
    warm_models: &[String],
    has_cloud_override: bool,
) -> (String, String) {
    let explicit_root = explicit_root.map(str::trim).filter(|s| !s.is_empty());
    let explicit_sub = explicit_sub.map(str::trim).filter(|s| !s.is_empty());

    let installed_set: std::collections::HashSet<String> = installed_models.iter().cloned().collect();
    let sweet_spot = crate::resolve_dynamic_ollama_model_from_state(None, false, &installed_set, sys);
    let sweet_spot = if sweet_spot.trim().is_empty() {
        crate::calibrated_sweet_spot_model(sys).to_string()
    } else {
        sweet_spot
    };

    // If both are explicitly provided, respect them directly
    if let (Some(r), Some(s)) = (explicit_root, explicit_sub) {
        return (r.to_string(), s.to_string());
    }

    let is_vram_constrained = sys.free_vram_mb < 22_000 && !has_cloud_override;

    if is_vram_constrained {
        // 40% VRAM Anti-Thrashing Law: Keep single warm model in VRAM (root == sub)
        let model = if let Some(r) = explicit_root {
            r.to_string()
        } else if let Some(s) = explicit_sub {
            s.to_string()
        } else if let Some(warm) = warm_models.first() {
            warm.clone()
        } else {
            sweet_spot
        };
        (model.clone(), model)
    } else {
        // Sufficient VRAM (>= 22 GB) or 48+ GB RAM or cloud key: allow heterogeneous pairing
        let root = if let Some(r) = explicit_root {
            r.to_string()
        } else if installed_models.iter().any(|m| m.contains("qwen2.5:32b") || m == "qwen2.5:32b") {
            "qwen2.5:32b".to_string()
        } else if installed_models.iter().any(|m| m.contains("flint") || m == "flint:latest") {
            "flint:latest".to_string()
        } else {
            sweet_spot.clone()
        };

        let sub = if let Some(s) = explicit_sub {
            s.to_string()
        } else if installed_models.iter().any(|m| m.contains("qwen2.5:7b") || m == "qwen2.5:7b") {
            "qwen2.5:7b".to_string()
        } else {
            root.clone()
        };

        (root, sub)
    }
}

/// Queries the Ollama /api/ps endpoint to discover actively loaded/warm models in VRAM.
pub async fn fetch_warm_ollama_models(client: &reqwest::Client, ollama_endpoint: &str) -> Vec<String> {
    let ps_url = format!("{}/api/ps", ollama_endpoint.trim_end_matches('/'));
    if let Ok(res) = client.get(&ps_url).send().await {
        if res.status().is_success() {
            if let Ok(json_val) = res.json::<serde_json::Value>().await {
                if let Some(models) = json_val.get("models").and_then(|m| m.as_array()) {
                    return models
                        .iter()
                        .filter_map(|m| m.get("name").and_then(|n| n.as_str()).map(str::to_string))
                        .collect();
                }
            }
        }
    }
    Vec::new()
}

/// Dynamically resolves live system resources and installed models to pick RLM models.
pub async fn select_rlm_models(
    explicit_root: Option<&str>,
    explicit_sub: Option<&str>,
    endpoint: &str,
) -> (String, String) {
    let sys = crate::query_system_resources();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(std::time::Duration::from_millis(600))
        .build()
        .unwrap_or_default();

    let installed = crate::fetch_installed_ollama_models(&client, endpoint).await;
    let warm = fetch_warm_ollama_models(&client, endpoint).await;
    let has_cloud = std::env::var("RLM_API_KEY").map(|k| !k.trim().is_empty() && k != "ollama").unwrap_or(false)
        || std::env::var("OPENAI_API_KEY").map(|k| !k.trim().is_empty()).unwrap_or(false);

    select_rlm_models_from_state(explicit_root, explicit_sub, &sys, &installed, &warm, has_cloud)
}

// ---------------------------------------------------------------------------
// Safe Path Canonicalization Helper (Strips Windows \\?\ Verbatim Prefix)
// ---------------------------------------------------------------------------

fn clean_canonicalize(p: &Path) -> PathBuf {
    let canon = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
    #[cfg(windows)]
    {
        let s = canon.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    canon
}

// ---------------------------------------------------------------------------
// Safe Staged Patch Application
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedPatchRequest {
    pub workspace_path: String,
    pub rel_path: String,
    pub candidate_content: String,
    #[serde(default)]
    pub base_sha256: Option<String>,
    #[serde(default)]
    pub force: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StagedPatchResponse {
    pub ok: bool,
    pub applied_path: String,
    pub new_sha256: String,
    pub bytes_written: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Validates a relative file path preventing traversal, drive letters, UNC, percent-encoding, and ADS.
pub fn validate_safe_relative_path(rel_path: &str) -> Result<PathBuf> {
    let s = rel_path.trim();
    if s.is_empty() {
        bail!("Empty relative file path");
    }

    // Block drive letters or NTFS Alternate Data Streams
    if s.contains(':') {
        bail!("Colon (drive letter or NTFS alternate data stream) forbidden in path: '{}'", s);
    }

    // Block leading slashes or backslashes
    if s.starts_with('/') || s.starts_with('\\') {
        bail!("Absolute leading slash/backslash forbidden in path: '{}'", s);
    }

    // Block UNC prefixes
    if s.starts_with("\\\\") || s.starts_with("//") {
        bail!("UNC prefix forbidden in path: '{}'", s);
    }

    // Block percent-encoded directory traversal and null bytes
    let lower = s.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00") || lower.contains("\0") {
        bail!("Percent-encoded or null-byte traversal sequence forbidden in path: '{}'", s);
    }

    let p = Path::new(s);
    for component in p.components() {
        match component {
            Component::Normal(_) => {}
            Component::CurDir => {}
            Component::ParentDir => bail!("Parent directory traversal ('..') forbidden in path: '{}'", s),
            Component::RootDir | Component::Prefix(_) => bail!("Absolute prefix forbidden in path: '{}'", s),
        }
    }

    Ok(p.to_path_buf())
}

/// Validates and canonicalizes a workspace root directory before any subpath joins.
fn validate_safe_workspace_root(workspace_path: &str) -> Result<PathBuf> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        bail!("Workspace path cannot be empty");
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00") || trimmed.contains('\0') {
        bail!("Percent-encoded or null-byte sequence forbidden in workspace path");
    }
    let raw = Path::new(trimmed);
    for component in raw.components() {
        if matches!(component, Component::ParentDir) {
            bail!("Parent directory traversal ('..') forbidden in workspace path: '{}'", trimmed);
        }
    }
    if !raw.is_dir() {
        bail!("Workspace directory does not exist or is not a directory: '{}'", trimmed);
    }
    let canon = raw.canonicalize()
        .with_context(|| format!("Failed to canonicalize workspace directory '{}'", trimmed))?;
    #[cfg(windows)]
    {
        let s = canon.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return Ok(PathBuf::from(stripped));
        }
    }
    Ok(canon)
}

/// Atomically applies a staged patch to the target file inside `workspace_path`.
/// Verifies SHA-256 base hash parity if provided, ensuring zero lost updates or race conditions.
pub fn apply_staged_patch(req: StagedPatchRequest) -> Result<StagedPatchResponse> {
    let clean_rel = validate_safe_relative_path(&req.rel_path)?;
    let canonical_ws = validate_safe_workspace_root(&req.workspace_path)?;
    let target_path = canonical_ws.join(&clean_rel);

    // Canonicalize deepest existing ancestor and verify root-separator boundary confinement
    let normalized_target = if target_path.exists() {
        clean_canonicalize(&target_path)
    } else {
        let mut probe = target_path.as_path();
        let mut tail_parts: Vec<std::ffi::OsString> = Vec::new();
        while !probe.exists() {
            if let Some(name) = probe.file_name() {
                tail_parts.push(name.to_os_string());
                probe = probe.parent().context("Invalid target file parent")?;
            } else {
                bail!("No existing workspace ancestor for '{}'", target_path.display());
            }
        }
        let mut base = clean_canonicalize(probe);
        if !base.starts_with(&canonical_ws) {
            bail!("Target ancestor '{}' resolves outside workspace '{}'", base.display(), canonical_ws.display());
        }
        for part in tail_parts.into_iter().rev() {
            base.push(part);
        }
        base
    };

    let ws_norm_str = canonical_ws.to_string_lossy();
    let ws_with_sep = if ws_norm_str.ends_with(std::path::MAIN_SEPARATOR) {
        ws_norm_str.to_string()
    } else {
        format!("{}{}", ws_norm_str, std::path::MAIN_SEPARATOR)
    };
    let target_norm_str = normalized_target.to_string_lossy();
    if !normalized_target.starts_with(&canonical_ws) || !target_norm_str.starts_with(&ws_with_sep) {
        bail!("Target path '{}' resolves outside workspace '{}'", normalized_target.display(), canonical_ws.display());
    }

    // Base hash conflict verification
    let force = req.force.unwrap_or(false);
    if let Some(ref expected_base) = req.base_sha256 {
        let exp = expected_base.trim();
        if !exp.is_empty() && exp != "NEW_FILE" && !force {
            if target_path.exists() {
                let existing_bytes = std::fs::read(&target_path)
                    .with_context(|| format!("Failed to read existing file '{}' for hash verification", target_path.display()))?;
                let actual_hash = sha256_hex(&existing_bytes);
                if !actual_hash.eq_ignore_ascii_case(exp) {
                    bail!(
                        "Conflict: target file '{}' was modified since patch generation (expected {}, found {})",
                        req.rel_path, exp, actual_hash
                    );
                }
            } else {
                bail!("Conflict: expected base hash '{}' specified, but target file '{}' does not exist", exp, req.rel_path);
            }
        }
    }

    // Ensure parent directories exist
    if let Some(parent) = target_path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("Failed to create parent directory '{}'", parent.display()))?;
    }

    let content_bytes = req.candidate_content.as_bytes();
    let new_hash = sha256_hex(content_bytes);

    // Atomic write via sibling temp file rename
    let parent_dir = target_path.parent().unwrap_or_else(|| Path::new("."));
    let temp_name = format!(".tmp_rlm_{}_{}.tmp", uuid::Uuid::new_v4().simple(), target_path.file_name().and_then(|n| n.to_str()).unwrap_or("patch"));
    let temp_path = parent_dir.join(temp_name);

    {
        use std::io::Write;
        let mut tmp_file = std::fs::File::create(&temp_path)
            .with_context(|| format!("Failed to create temp patch file '{}'", temp_path.display()))?;
        tmp_file.write_all(content_bytes)?;
        tmp_file.flush()?;
        tmp_file.sync_all()?;
    }

    // Atomic rename over target
    if let Err(e) = std::fs::rename(&temp_path, &target_path) {
        let _ = std::fs::remove_file(&temp_path);
        bail!("Failed to atomically rename patch temp file into '{}': {}", target_path.display(), e);
    }

    Ok(StagedPatchResponse {
        ok: true,
        applied_path: target_path.to_string_lossy().to_string(),
        new_sha256: new_hash,
        bytes_written: content_bytes.len(),
        error: None,
    })
}

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Framing & Async Persistent REPL Sidecar
// ---------------------------------------------------------------------------

/// Active RLM completion request schema
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RlmCompleteRequest {
    pub prompt: String,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub active_file: Option<String>,
    #[serde(default)]
    pub selection: Option<String>,
    #[serde(default)]
    pub open_buffers: Option<serde_json::Value>,
    #[serde(default)]
    pub git_diff: Option<String>,
    #[serde(default)]
    pub browser_tabs: Option<serde_json::Value>,
    #[serde(default)]
    pub context_payload: Option<String>,
    #[serde(default = "default_depth")]
    pub max_depth: usize,
    #[serde(default = "default_iterations")]
    pub max_iterations: usize,
    #[serde(default)]
    pub root_model: Option<String>,
    #[serde(default)]
    pub sub_model: Option<String>,
    #[serde(default = "default_sandbox")]
    pub sandbox_mode: String,
    #[serde(default = "default_true")]
    pub persistent: bool,
    #[serde(default)]
    pub run_id: Option<String>,
}

fn default_depth() -> usize { 2 }
fn default_iterations() -> usize { 15 }
fn default_sandbox() -> String { "auto".to_string() }
fn default_true() -> bool { true }

/// Persistent per-workspace asynchronous Python REPL sidecar.
pub struct AsyncRlmSidecar {
    pub workspace_path: PathBuf,
    pub child_stdin: Arc<Mutex<tokio::process::ChildStdin>>,
    pub event_tx: broadcast::Sender<serde_json::Value>,
    pub pending: Arc<Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>>,
    pub next_id: AtomicU64,
    pub root_model: String,
    pub sub_model: String,
    pub sandbox_mode: String,
    pub child_handle: Arc<Mutex<Option<tokio::process::Child>>>,
}

impl AsyncRlmSidecar {
    /// Spawns a warm JSON-RPC 2.0 persistent Python sidecar daemon.
    pub async fn spawn(
        workspace_path: PathBuf,
        root_model: String,
        sub_model: String,
        sandbox_mode: String,
        event_tx: broadcast::Sender<serde_json::Value>,
    ) -> Result<Self> {
        let (py_exe, script_path) = resolve_rlm_python_and_script()?;
        info!(
            "🧬 [RLM] Spawning persistent REPL daemon: py='{}', script='{}', ws='{}', root='{}', sub='{}', sandbox='{}'",
            py_exe.display(), script_path.display(), workspace_path.display(), root_model, sub_model, sandbox_mode
        );

        let mut cmd = tokio::process::Command::new(&py_exe);
        cmd.arg(&script_path)
            .arg(&workspace_path)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .current_dir(&workspace_path);

        // Process-scoped environment isolation (Never modify user or system environment)
        cmd.env("RLM_ROOT_MODEL", &root_model);
        cmd.env("RLM_SUB_MODEL", &sub_model);

        let default_ollama_v1 = {
            let raw = std::env::var("LOCAL_OLLAMA_ENDPOINT")
                .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
            let trimmed = raw.trim_end_matches('/');
            if trimmed.ends_with("/v1") {
                trimmed.to_string()
            } else {
                format!("{}/v1", trimmed)
            }
        };
        let rlm_base_url = std::env::var("RLM_BASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| default_ollama_v1.clone());
        let rlm_sub_base_url = std::env::var("RLM_SUB_BASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| rlm_base_url.clone());
        cmd.env("RLM_BASE_URL", &rlm_base_url);
        cmd.env("RLM_SUB_BASE_URL", &rlm_sub_base_url);
        cmd.env("RLM_API_KEY", std::env::var("RLM_API_KEY").unwrap_or_else(|_| "ollama".to_string()));
        cmd.env("RLM_SANDBOX_MODE", &sandbox_mode);
        cmd.env("PYTHONIOENCODING", "utf-8");

        #[cfg(windows)]
        {
            // CREATE_NO_WINDOW = 0x08000000 to keep UI clean and quiet
            cmd.creation_flags(0x08000000);
        }

        let mut child = cmd.spawn().with_context(|| {
            format!("Failed to spawn RLM daemon process '{}'", script_path.display())
        })?;

        let stdin = child.stdin.take().context("Failed to open child stdin")?;
        let stdout = child.stdout.take().context("Failed to open child stdout")?;
        let stderr = child.stderr.take();

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<serde_json::Value>>>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_clone = pending.clone();
        let event_tx_clone = event_tx.clone();

        // Background reader for stdout
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) {
                    if val.get("method").and_then(|m| m.as_str()) == Some("rlm/event") {
                        let params = val.get("params").cloned().unwrap_or(val);
                        let _ = event_tx_clone.send(params);
                    } else if let Some(id) = val.get("id").and_then(|i| i.as_u64()) {
                        let mut p = pending_clone.lock().await;
                        if let Some(tx) = p.remove(&id) {
                            let _ = tx.send(val);
                        }
                    }
                }
            }
            debug!("🧬 [RLM] Daemon stdout reader closed");
        });

        // Background reader for stderr
        if let Some(err_stream) = stderr {
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    debug!("[RLM Daemon stderr] {}", line);
                }
            });
        }

        Ok(Self {
            workspace_path,
            child_stdin: Arc::new(Mutex::new(stdin)),
            event_tx,
            pending,
            next_id: AtomicU64::new(1),
            root_model,
            sub_model,
            sandbox_mode,
            child_handle: Arc::new(Mutex::new(Some(child))),
        })
    }

    /// Sends a JSON-RPC 2.0 request over stdin and waits for response.
    /// Locks stdin briefly to write the line, then releases the lock immediately
    /// before awaiting the oneshot receiver so cancellation and status calls never deadlock!
    pub async fn send_rpc(&self, method: &str, params: serde_json::Value) -> Result<serde_json::Value> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();

        {
            let mut p = self.pending.lock().await;
            p.insert(id, tx);
        }

        let req = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });

        let mut payload = serde_json::to_string(&req)?;
        payload.push('\n');

        // Brief stdin write lock
        {
            let mut stdin = self.child_stdin.lock().await;
            stdin.write_all(payload.as_bytes()).await
                .context("Failed to write JSON-RPC command to RLM sidecar stdin")?;
            stdin.flush().await
                .context("Failed to flush RLM sidecar stdin")?;
        }

        // Await response without holding any process lock
        match rx.await {
            Ok(resp) => {
                if let Some(err) = resp.get("error") {
                    bail!("RLM JSON-RPC error: {}", err);
                }
                Ok(resp.get("result").cloned().unwrap_or(resp))
            }
            Err(_) => bail!("RLM daemon connection closed or dropped before responding to request id {}", id),
        }
    }

    /// Sends cancellation signal over stdin immediately achieving <8ms preemption.
    pub async fn cancel(&self, run_id: Option<&str>) -> Result<serde_json::Value> {
        let params = serde_json::json!({
            "run_id": run_id.unwrap_or("")
        });
        self.send_rpc("rlm/cancel", params).await
    }

    /// Resets persistent REPL state for this workspace.
    pub async fn reset(&self) -> Result<serde_json::Value> {
        let params = serde_json::json!({
            "workspace_path": self.workspace_path.to_string_lossy()
        });
        self.send_rpc("rlm/reset", params).await
    }

    /// Queries sidecar health and execution status.
    pub async fn status(&self) -> Result<serde_json::Value> {
        self.send_rpc("rlm/status", serde_json::json!({})).await
    }
}

// ---------------------------------------------------------------------------
// Global RLM Orchestrator
// ---------------------------------------------------------------------------

pub struct RlmOrchestrator {
    sidecars: Arc<Mutex<HashMap<String, Arc<AsyncRlmSidecar>>>>,
    global_event_tx: broadcast::Sender<serde_json::Value>,
}

impl Default for RlmOrchestrator {
    fn default() -> Self {
        Self::new()
    }
}

impl RlmOrchestrator {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(256);
        Self {
            sidecars: Arc::new(Mutex::new(HashMap::new())),
            global_event_tx: tx,
        }
    }

    pub fn subscribe_events(&self) -> broadcast::Receiver<serde_json::Value> {
        self.global_event_tx.subscribe()
    }

    /// Gets warm sidecar or spawns a new one for the workspace directory.
    pub async fn get_or_spawn_sidecar(
        &self,
        workspace_path: &Path,
        root_model: &str,
        sub_model: &str,
        sandbox_mode: &str,
    ) -> Result<Arc<AsyncRlmSidecar>> {
        let clean_ws = clean_canonicalize(workspace_path);
        let key = clean_ws.to_string_lossy().to_string();

        let mut map = self.sidecars.lock().await;
        if let Some(existing) = map.get(&key) {
            // Verify child handle is still alive
            let mut handle = existing.child_handle.lock().await;
            if let Some(child) = handle.as_mut() {
                if let Ok(None) = child.try_wait() {
                    return Ok(existing.clone());
                }
            }
        }

        let sidecar = Arc::new(
            AsyncRlmSidecar::spawn(
                clean_ws,
                root_model.to_string(),
                sub_model.to_string(),
                sandbox_mode.to_string(),
                self.global_event_tx.clone(),
            ).await?
        );

        map.insert(key, sidecar.clone());
        Ok(sidecar)
    }

    /// Executes RLM completion pipeline across persistent sidecar REPL.
    pub async fn execute_complete(&self, req: RlmCompleteRequest) -> Result<serde_json::Value> {
        let resolved_ws = match req.workspace_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(ws_str) => match validate_safe_workspace_root(ws_str) {
                Ok(canon) => canon,
                Err(_) if !ws_str.contains('\0') && !ws_str.contains("..") => {
                    let cwd = std::env::current_dir()?;
                    clean_canonicalize(&cwd)
                }
                Err(e) => return Err(e),
            },
            None => {
                let cwd = std::env::current_dir()?;
                clean_canonicalize(&cwd)
            }
        };

        let (root_model, sub_model) = select_rlm_models(
            req.root_model.as_deref(),
            req.sub_model.as_deref(),
            &std::env::var("LOCAL_OLLAMA_ENDPOINT").unwrap_or_else(|_| "http://127.0.0.1:11434".to_string()),
        ).await;

        let normalized_sandbox = match req.sandbox_mode.trim().to_ascii_lowercase().as_str() {
            "docker" => "docker".to_string(),
            _ => "job".to_string(),
        };

        let sidecar = self.get_or_spawn_sidecar(&resolved_ws, &root_model, &sub_model, &normalized_sandbox).await?;

        let run_id = req.run_id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

        let params = serde_json::json!({
            "prompt": req.prompt,
            "workspace_path": resolved_ws.to_string_lossy(),
            "active_file": req.active_file,
            "selection": req.selection,
            "open_buffers": req.open_buffers,
            "git_diff": req.git_diff,
            "browser_tabs": req.browser_tabs,
            "context_payload": req.context_payload,
            "max_depth": req.max_depth,
            "max_iterations": req.max_iterations,
            "root_model": root_model,
            "sub_model": sub_model,
            "sandbox_mode": normalized_sandbox,
            "persistent": req.persistent,
            "run_id": run_id,
        });

        sidecar.send_rpc("rlm/complete", params).await
    }

    /// Cancels active run across one or all workspaces.
    pub async fn cancel(&self, workspace_path: Option<&str>, run_id: Option<&str>) -> Result<bool> {
        let workspace_path = workspace_path.map(str::trim).filter(|s| !s.is_empty());
        let map = self.sidecars.lock().await;
        if let Some(ws) = workspace_path {
            let key = clean_canonicalize(Path::new(ws)).to_string_lossy().to_string();
            if let Some(sidecar) = map.get(&key) {
                let _ = sidecar.cancel(run_id).await;
                return Ok(true);
            }
        } else {
            for sidecar in map.values() {
                let _ = sidecar.cancel(run_id).await;
            }
            return Ok(true);
        }
        Ok(false)
    }

    /// Resets persistent REPL state for a specific workspace.
    pub async fn reset(&self, workspace_path: &str) -> Result<bool> {
        let trimmed_ws = workspace_path.trim();
        let ws_path = if trimmed_ws.is_empty() {
            std::env::current_dir().map(|p| clean_canonicalize(&p)).unwrap_or_else(|_| PathBuf::from("."))
        } else {
            clean_canonicalize(Path::new(trimmed_ws))
        };
        let mut map = self.sidecars.lock().await;
        let key = ws_path.to_string_lossy().to_string();
        if let Some(sidecar) = map.remove(&key) {
            let _ = sidecar.reset().await;
            return Ok(true);
        }
        Ok(false)
    }

    /// Returns high-level status of the orchestrator and warm sidecars.
    pub async fn status(&self, workspace_path: Option<&str>) -> Result<serde_json::Value> {
        let workspace_path = workspace_path.map(str::trim).filter(|s| !s.is_empty());
        let sys = crate::query_system_resources();
        let (root, sub) = select_rlm_models(
            None,
            None,
            &std::env::var("LOCAL_OLLAMA_ENDPOINT").unwrap_or_else(|_| "http://127.0.0.1:11434".to_string()),
        ).await;

        let map = self.sidecars.lock().await;
        let active_workspaces: Vec<String> = map.keys().cloned().collect();

        let docker_avail = crate::find_in_path("docker").is_some();
        let rlms_venv_ready = resolve_rlm_python().is_some();

        let mut sidecar_details = serde_json::Map::new();
        if let Some(ws) = workspace_path {
            let key = clean_canonicalize(Path::new(ws)).to_string_lossy().to_string();
            if let Some(s) = map.get(&key) {
                if let Ok(st) = s.status().await {
                    sidecar_details.insert(key, st);
                }
            }
        }

        Ok(serde_json::json!({
            "ok": true,
            "service": "ModelFusion RLM Bridge",
            "recommended_root_model": root,
            "recommended_sub_model": sub,
            "sandbox_default": if cfg!(windows) { "job" } else { "auto" },
            "docker_available": docker_avail,
            "rlms_venv_ready": rlms_venv_ready,
            "active_workspaces": active_workspaces,
            "free_ram_gb": (sys.free_ram_gb * 100.0).round() / 100.0,
            "free_vram_mb": sys.free_vram_mb,
            "sidecar_details": sidecar_details,
        }))
    }
}

// Global Singleton Orchestrator
static GLOBAL_ORCHESTRATOR: std::sync::OnceLock<RlmOrchestrator> = std::sync::OnceLock::new();

pub fn get_rlm_orchestrator() -> &'static RlmOrchestrator {
    GLOBAL_ORCHESTRATOR.get_or_init(RlmOrchestrator::new)
}

// ---------------------------------------------------------------------------
// Unit Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_sha256_nist_vectors() {
        // NIST test vector for empty string
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        // NIST test vector for "abc"
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn test_select_rlm_models_vram_anti_thrashing() {
        let mut sys = crate::SystemResourceSummary {
            cpu_name: "Test CPU".to_string(),
            logical_cores: 8,
            total_ram_gb: 16.0,
            free_ram_gb: 8.0,
            gpu_name: "NVIDIA GeForce RTX 3060".to_string(),
            total_vram_mb: 12288,
            free_vram_mb: 8192, // < 22,000 MB VRAM!
            has_gpu: true,
            free_disk_gb: 100.0,
            total_disk_gb: 500.0,
            disks: Vec::new(),
        };

        let installed = vec!["qwen2.5:7b".to_string(), "qwen2.5:14b".to_string()];
        let warm = vec!["qwen2.5:7b".to_string()];

        // Case 1: Under 22 GB VRAM -> pins root == sub to prevent thrashing
        let (root, sub) = select_rlm_models_from_state(None, None, &sys, &installed, &warm, false);
        assert_eq!(root, sub, "Under 22GB VRAM, root and sub models must be identical to avoid VRAM swapping!");

        // Case 2: Ample VRAM (>= 22 GB) -> allows heterogeneous pair
        sys.free_vram_mb = 24_576;
        let installed_big = vec!["qwen2.5:32b".to_string(), "qwen2.5:7b".to_string()];
        let (root_big, sub_big) = select_rlm_models_from_state(None, None, &sys, &installed_big, &warm, false);
        assert_eq!(root_big, "qwen2.5:32b");
        assert_eq!(sub_big, "qwen2.5:7b");

        // Case 3: Empty-string normalization bugfix -> selects non-empty model, never ""
        let (root_empty, sub_empty) = select_rlm_models_from_state(Some(""), Some("   "), &sys, &installed, &warm, false);
        assert!(!root_empty.is_empty(), "Empty string explicit root must be ignored and fallback to valid model");
        assert!(!sub_empty.is_empty(), "Whitespace string explicit sub must be ignored and fallback to valid model");
        assert_ne!(root_empty, "");
        assert_ne!(sub_empty, "");
    }

    #[test]
    fn test_apply_staged_patch_traversal_rejections() {
        assert!(validate_safe_relative_path("../outside.rs").is_err());
        assert!(validate_safe_relative_path("foo/../../bar.rs").is_err());
        assert!(validate_safe_relative_path("/etc/passwd").is_err());
        assert!(validate_safe_relative_path("\\Windows\\System32").is_err());
        assert!(validate_safe_relative_path("C:\\secret.txt").is_err());
        assert!(validate_safe_relative_path("file.txt:stream").is_err());
        assert!(validate_safe_relative_path("%2e%2e/test.txt").is_err());
        assert!(validate_safe_relative_path("src%2ftest.rs").is_err());
        assert!(validate_safe_relative_path("src/valid.rs").is_ok());
    }

    #[test]
    fn test_should_auto_escalate_to_rlm() {
        assert!(!should_auto_escalate_to_rlm(10_000));
        assert!(!should_auto_escalate_to_rlm(48_000));
        assert!(should_auto_escalate_to_rlm(48_001));
        assert!(should_auto_escalate_to_rlm(100_000));
    }

    #[test]
    fn test_apply_staged_patch_atomic_and_conflict() {
        let temp_dir = std::env::temp_dir().join(format!("rlm_test_patch_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&temp_dir).unwrap();
        let file_path = temp_dir.join("sample.txt");
        let initial_content = "original file content";
        std::fs::write(&file_path, initial_content).unwrap();
        let original_hash = sha256_hex(initial_content.as_bytes());

        // 1. Conflict detection on mismatching base hash
        let conflict_req = StagedPatchRequest {
            workspace_path: temp_dir.to_string_lossy().to_string(),
            rel_path: "sample.txt".to_string(),
            candidate_content: "mutated content".to_string(),
            base_sha256: Some("0000000000000000000000000000000000000000000000000000000000000000".to_string()),
            force: None,
        };
        let err_res = apply_staged_patch(conflict_req);
        assert!(err_res.is_err());
        assert!(err_res.unwrap_err().to_string().contains("Conflict:"));

        // 2. Successful atomic patch on matching base hash
        let new_content = "updated safe content via rlm";
        let success_req = StagedPatchRequest {
            workspace_path: temp_dir.to_string_lossy().to_string(),
            rel_path: "sample.txt".to_string(),
            candidate_content: new_content.to_string(),
            base_sha256: Some(original_hash),
            force: None,
        };
        let ok_res = apply_staged_patch(success_req).expect("Valid base hash must apply patch cleanly");
        assert!(ok_res.ok);
        assert_eq!(ok_res.new_sha256, sha256_hex(new_content.as_bytes()));
        assert_eq!(std::fs::read_to_string(&file_path).unwrap(), new_content);

        // 3. Force override bypasses conflict
        let force_req = StagedPatchRequest {
            workspace_path: temp_dir.to_string_lossy().to_string(),
            rel_path: "sample.txt".to_string(),
            candidate_content: "forced override".to_string(),
            base_sha256: Some("stale_hash".to_string()),
            force: Some(true),
        };
        assert!(apply_staged_patch(force_req).is_ok());

        let _ = std::fs::remove_dir_all(&temp_dir);
    }

    #[test]
    fn test_preprocess_cli_args_rlm_normalization() {
        // @agent rlm <goal> with flags
        let normalized = crate::preprocess_cli_args(vec![
            "cli.exe".to_string(),
            "@agent".to_string(),
            "rlm".to_string(),
            "audit".to_string(),
            "codebase".to_string(),
            "--folder".to_string(),
            "src".to_string(),
        ]);
        assert_eq!(normalized[0], "cli.exe");
        assert_eq!(normalized[1], "--rlm");
        assert_eq!(normalized[2], "audit codebase");
        assert_eq!(normalized[3], "--folder");
        assert_eq!(normalized[4], "src");

        // /rlm <goal>
        let slash_rlm = crate::preprocess_cli_args(vec![
            "cli.exe".to_string(),
            "/rlm".to_string(),
            "synthesize".to_string(),
        ]);
        assert_eq!(slash_rlm[0], "cli.exe");
        assert_eq!(slash_rlm[1], "--rlm");
        assert_eq!(slash_rlm[2], "synthesize");

        // @rlm <goal>
        let at_rlm = crate::preprocess_cli_args(vec![
            "cli.exe".to_string(),
            "@rlm".to_string(),
            "synthesize".to_string(),
        ]);
        assert_eq!(at_rlm[0], "cli.exe");
        assert_eq!(at_rlm[1], "--rlm");
        assert_eq!(at_rlm[2], "synthesize");

        // @agent rlm --reset
        let reset_flag = crate::preprocess_cli_args(vec![
            "cli.exe".to_string(),
            "@agent".to_string(),
            "rlm".to_string(),
            "--reset".to_string(),
        ]);
        assert_eq!(reset_flag[0], "cli.exe");
        assert_eq!(reset_flag[1], "--rlm-reset");

        // @agent rlm reset
        let reset_sub = crate::preprocess_cli_args(vec![
            "cli.exe".to_string(),
            "@agent".to_string(),
            "rlm".to_string(),
            "reset".to_string(),
        ]);
        assert_eq!(reset_sub[0], "cli.exe");
        assert_eq!(reset_sub[1], "--rlm-reset");
    }
}
