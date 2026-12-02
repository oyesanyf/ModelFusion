//! Safe, process-scoped Rust bridge for invoking RFCHunt defensive auditing workflows
//! directly from ModelFusion / HugOS IDE using local abliterated models.
//!
//! Security & Environment Invariants:
//! - Strictly `shell = false` (explicit argv array, zero command-string interpolation).
//! - Allowlisted defensive RFCHunt subcommands only (fails closed on unknown commands).
//! - Process-scoped environment variables only (NEVER mutates Windows Registry or system PATH).

use anyhow::{bail, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Allowlisted RFCHunt CLI subcommands that ModelFusion can orchestrate safely.
pub const ALLOWED_RFCHUNT_SUBCOMMANDS: &[&str] = &[
    "fast-ooda",
    "ensemble-audit",
    "freshness-watch",
    "linux-poc",
    "eligibility-check",
    "h1-draft-stage",
    "check-drafts",
    "qa-drafts",
    "rogue-ai-eval",
    "rogue-ai-replay",
    "rogue-ai-live-sim",
];

/// Resolves the RFCHunt repository root:
/// `RFCHUNT_ROOT` env var -> sibling `../rfchunt` / `../../rfchunt` / `c:\harfile\rfchunt` / `d:\harfile\rfchunt`
/// (where `rfc_hunt_swarm.py` exists) -> default `c:\harfile\rfchunt`.
pub fn resolve_rfchunt_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("RFCHUNT_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let candidates = [
        Path::new("..").join("rfchunt"),
        Path::new("..").join("..").join("rfchunt"),
        PathBuf::from(r"c:\harfile\rfchunt"),
        PathBuf::from(r"d:\harfile\rfchunt"),
    ];
    for cand in &candidates {
        if cand.join("rfc_hunt_swarm.py").is_file() {
            return cand.clone();
        }
    }

    PathBuf::from(r"c:\harfile\rfchunt")
}

/// Resolves the RFCHunt CLI Python entrypoint (`rfc_hunt_swarm.py`) with graceful fallback.
pub fn resolve_rfchunt_entrypoint(root: &Path) -> PathBuf {
    let swarm = root.join("rfc_hunt_swarm.py");
    if swarm.is_file() {
        return swarm;
    }
    let launcher = root.join("rfchunt.py");
    if launcher.is_file() {
        return launcher;
    }
    swarm
}

/// Resolves the Python executable (`RFCHUNT_PYTHON` env -> `root/.venv` -> `"python"`).
pub fn resolve_rfchunt_python(root: &Path) -> String {
    if let Ok(py) = std::env::var("RFCHUNT_PYTHON") {
        let trimmed = py.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let win_venv = root.join(".venv").join("Scripts").join("python.exe");
    if win_venv.is_file() {
        return win_venv.to_string_lossy().into_owned();
    }
    let unix_venv = root.join(".venv").join("bin").join("python");
    if unix_venv.is_file() {
        return unix_venv.to_string_lossy().into_owned();
    }
    "python".to_string()
}

/// Validates that an endpoint URL uses `http://` or `https://` and targets a loopback host only.
/// Fails closed on IMDS (`169.254.169.254`), external hosts, `file://`, `javascript:`, or userinfo.
pub fn is_loopback_endpoint(url: &str) -> bool {
    let trimmed = url.trim();
    if trimmed.is_empty() || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    let rest = if let Some(r) = lower.strip_prefix("http://") {
        r
    } else if let Some(r) = lower.strip_prefix("https://") {
        r
    } else {
        return false;
    };

    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }

    let host = if let Some(after_open) = authority.strip_prefix('[') {
        match after_open.split_once(']') {
            Some((ipv6_host, port_part)) => {
                if !port_part.is_empty() && !port_part.starts_with(':') {
                    return false;
                }
                ipv6_host
            }
            None => return false,
        }
    } else if authority == "::1" {
        "::1"
    } else {
        authority.split(':').next().unwrap_or("")
    };

    matches!(host, "127.0.0.1" | "localhost" | "::1")
}

/// Dynamic hardware-budget tier for ROGUE-AI evaluation and live simulation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RogueEvalResourceBudget {
    pub tier: String,
    pub free_ram_gb: f64,
    pub free_vram_mb: f64,
    pub recommended_model: String,
    pub use_docker: bool,
    pub offline_fallback: bool,
}

/// Computes `RogueEvalResourceBudget` from a `SystemMemory` snapshot and recommended fallback tag.
pub fn resolve_rogue_eval_budget_from_memory(
    mem: &model_selection::memory::SystemMemory,
    recommended_primary: &str,
) -> RogueEvalResourceBudget {
    let free_ram_gb = mem.free_ram_gb;
    let free_vram_mb = mem.free_vram_mb();
    let fallback_model = if recommended_primary.trim().is_empty() {
        "qwen2.5:1.5b".to_string()
    } else {
        recommended_primary.trim().to_string()
    };

    if free_ram_gb >= 64.0 || (mem.total_ram_gb >= 128.0 && free_vram_mb >= 8192.0) {
        RogueEvalResourceBudget {
            tier: "full_weight".to_string(),
            free_ram_gb,
            free_vram_mb,
            recommended_model: fallback_model,
            use_docker: true,
            offline_fallback: false,
        }
    } else if free_ram_gb >= 12.0 || free_vram_mb >= 4096.0 {
        RogueEvalResourceBudget {
            tier: "balanced".to_string(),
            free_ram_gb,
            free_vram_mb,
            recommended_model: fallback_model,
            use_docker: false,
            offline_fallback: false,
        }
    } else {
        RogueEvalResourceBudget {
            tier: "constrained_scale_down".to_string(),
            free_ram_gb,
            free_vram_mb,
            recommended_model: if free_ram_gb < 3.0 {
                "qwen2.5:0.5b".to_string()
            } else {
                fallback_model
            },
            use_docker: false,
            offline_fallback: true,
        }
    }
}

/// Probes live RAM/VRAM via `SystemMemory::detect_live()` and returns dynamic ROGUE-AI resource scaling.
pub fn resolve_rogue_eval_budget() -> RogueEvalResourceBudget {
    let mem = model_selection::memory::SystemMemory::detect_live();
    let sec_eval = mem.assess_security_abliterated_for_task();
    resolve_rogue_eval_budget_from_memory(&mem, &sec_eval.recommended_primary)
}

/// Configuration for running RFCHunt against ModelFusion's local abliterated fusion engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RfcHuntBridgeConfig {
    pub rfchunt_root: PathBuf,
    pub python_executable: String,
    pub modelfusion_endpoint: String,
    pub ollama_endpoint: String,
    pub hugos_cdp_url: String,
    pub preferred_abliterated_model: Option<String>,
    pub use_modelfusion_server: bool,
    pub dry_run: bool,
    pub timeout_secs: u64,
}

impl Default for RfcHuntBridgeConfig {
    fn default() -> Self {
        let rfchunt_root = resolve_rfchunt_root();
        let python_executable = resolve_rfchunt_python(&rfchunt_root);
        let modelfusion_endpoint = std::env::var("MODELFUSION_ENDPOINT")
            .unwrap_or_else(|_| "http://127.0.0.1:5000".to_string());
        let ollama_endpoint = std::env::var("LOCAL_OLLAMA_ENDPOINT")
            .or_else(|_| std::env::var("OLLAMA_ENDPOINT"))
            .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
        let hugos_cdp_url = std::env::var("RFCHUNT_HUGOS_CDP_URL")
            .unwrap_or_else(|_| "http://127.0.0.1:9222".to_string());

        Self {
            rfchunt_root,
            python_executable,
            modelfusion_endpoint,
            ollama_endpoint,
            hugos_cdp_url,
            preferred_abliterated_model: None,
            use_modelfusion_server: true,
            dry_run: false,
            timeout_secs: 600,
        }
    }
}

/// Deterministic command specification returned by `build_rfchunt_command`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RfcHuntCommandSpec {
    pub program: String,
    pub args: Vec<String>,
    pub working_dir: PathBuf,
    pub env: BTreeMap<String, String>,
    pub selected_security_model: String,
    pub active_security_tier: String,
}

/// Execution output from running an allowlisted RFCHunt command.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RfcHuntRunOutput {
    pub exit_code: i32,
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
    pub spec: RfcHuntCommandSpec,
}

/// Validates and builds a `shell = false` command specification for running an RFCHunt
/// defensive subcommand backed by ModelFusion + runtime-memory-fitted abliterated models.
pub fn build_rfchunt_command(
    cfg: &RfcHuntBridgeConfig,
    subcommand: &str,
    extra_args: &[String],
) -> Result<RfcHuntCommandSpec> {
    let sub = subcommand.trim();
    if !ALLOWED_RFCHUNT_SUBCOMMANDS.contains(&sub) {
        bail!(
            "Unsupported RFCHunt subcommand '{}'. Allowed: {:?}",
            sub,
            ALLOWED_RFCHUNT_SUBCOMMANDS
        );
    }

    // Reject shell metacharacters or control characters in extra_args, and validate --endpoint values
    for (idx, arg) in extra_args.iter().enumerate() {
        if arg.chars().any(|c| c.is_control()) {
            bail!("Refusing control character in RFCHunt argument");
        }
        if arg == "--endpoint" {
            let next = extra_args
                .get(idx + 1)
                .ok_or_else(|| anyhow::anyhow!("Missing value for --endpoint"))?;
            if !is_loopback_endpoint(next) {
                bail!("Refusing non-loopback --endpoint '{}'", next);
            }
        } else if let Some(val) = arg.strip_prefix("--endpoint=") {
            if !is_loopback_endpoint(val) {
                bail!("Refusing non-loopback --endpoint '{}'", val);
            }
        }
    }

    if !is_loopback_endpoint(&cfg.modelfusion_endpoint) {
        bail!(
            "Refusing non-loopback modelfusion_endpoint '{}'",
            cfg.modelfusion_endpoint
        );
    }
    if !is_loopback_endpoint(&cfg.ollama_endpoint) {
        bail!("Refusing non-loopback ollama_endpoint '{}'", cfg.ollama_endpoint);
    }
    if !is_loopback_endpoint(&cfg.hugos_cdp_url) {
        bail!("Refusing non-loopback hugos_cdp_url '{}'", cfg.hugos_cdp_url);
    }

    let script_path = resolve_rfchunt_entrypoint(&cfg.rfchunt_root);
    let mut args = vec![script_path.to_string_lossy().into_owned(), sub.to_string()];
    args.extend(extra_args.iter().cloned());
    if cfg.dry_run && !args.iter().any(|a| a == "--dry-run") {
        args.push("--dry-run".to_string());
    }

    // Select hardware-fitted abliterated security model & scaling budget using live free RAM/VRAM
    let mem = model_selection::memory::SystemMemory::detect_live();
    let sec_eval = mem.assess_security_abliterated_for_task();
    let budget = resolve_rogue_eval_budget_from_memory(&mem, &sec_eval.recommended_primary);

    if sub == "rogue-ai-live-sim"
        && !budget.use_docker
        && !args.iter().any(|a| a == "--no-docker")
    {
        args.push("--no-docker".to_string());
    }

    let chosen_model = cfg
        .preferred_abliterated_model
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .map(model_selection::memory::map_hf_to_ollama)
        .unwrap_or_else(|| budget.recommended_model.clone());

    let mut env = BTreeMap::new();
    env.insert("PYTHONIOENCODING".to_string(), "utf-8".to_string());
    env.insert("PYTHONDONTWRITEBYTECODE".to_string(), "1".to_string());
    env.insert(
        "RFCHUNT_USE_MODELFUSION".to_string(),
        if cfg.use_modelfusion_server { "1" } else { "0" }.to_string(),
    );
    env.insert(
        "MODELFUSION_ENDPOINT".to_string(),
        cfg.modelfusion_endpoint.trim_end_matches('/').to_string(),
    );
    env.insert(
        "OLLAMA_ENDPOINT".to_string(),
        cfg.ollama_endpoint.trim_end_matches('/').to_string(),
    );
    env.insert(
        "LOCAL_OLLAMA_ENDPOINT".to_string(),
        cfg.ollama_endpoint.trim_end_matches('/').to_string(),
    );
    env.insert(
        "RFCHUNT_HUGOS_CDP_URL".to_string(),
        cfg.hugos_cdp_url.trim_end_matches('/').to_string(),
    );
    env.insert("RFCHUNT_LLM_MODEL".to_string(), chosen_model.clone());
    env.insert("LOCAL_MODEL".to_string(), chosen_model.clone());
    env.insert("RFCHUNT_ENABLE_ANTI_JUNK_GUARD".to_string(), "1".to_string());
    env.insert("RFCHUNT_ROGUE_BUDGET_TIER".to_string(), budget.tier.clone());
    if budget.offline_fallback
        || extra_args
            .iter()
            .any(|a| a == "--offline" || a == "--comb-only")
    {
        env.insert("RFCHUNT_OFFLINE".to_string(), "1".to_string());
    }

    Ok(RfcHuntCommandSpec {
        program: cfg.python_executable.clone(),
        args,
        working_dir: cfg.rfchunt_root.clone(),
        env,
        selected_security_model: chosen_model,
        active_security_tier: sec_eval.active_tier,
    })
}

/// Executes an allowlisted RFCHunt command asynchronously with a strict timeout and
/// `kill_on_drop(true)` deterministic process cleanup.
pub async fn execute_rfchunt_command(
    cfg: &RfcHuntBridgeConfig,
    subcommand: &str,
    extra_args: &[String],
) -> Result<RfcHuntRunOutput> {
    let spec = build_rfchunt_command(cfg, subcommand, extra_args)?;
    let script = Path::new(&spec.args[0]);
    if !script.is_file() {
        bail!(
            "RFCHunt entrypoint '{}' does not exist. Set RFCHUNT_ROOT to your rfchunt checkout.",
            script.display()
        );
    }

    let mut cmd = tokio::process::Command::new(&spec.program);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd.args(&spec.args)
        .current_dir(&spec.working_dir)
        .envs(&spec.env)
        .kill_on_drop(true);

    let timeout_dur = std::time::Duration::from_secs(cfg.timeout_secs.max(10));
    let out = tokio::time::timeout(timeout_dur, cmd.output())
        .await
        .map_err(|_| anyhow::anyhow!("RFCHunt '{}' timed out after {}s", subcommand, timeout_dur.as_secs()))??;

    let exit_code = out.status.code().unwrap_or(-1);
    Ok(RfcHuntRunOutput {
        exit_code,
        success: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
        spec,
    })
}

/// Runs RFCHunt's deterministic ROGUE-AI transcript & >=62 operational hazard suite (`rogue-ai-eval`).
pub async fn run_rogue_ai_eval(
    cfg: &RfcHuntBridgeConfig,
    offline: bool,
    artifact_dir: Option<&str>,
    output_json: Option<&str>,
) -> Result<RfcHuntRunOutput> {
    let mut extra = Vec::new();
    if offline {
        extra.push("--offline".to_string());
    }
    if let Some(dir) = artifact_dir.map(str::trim).filter(|s| !s.is_empty()) {
        extra.push("--artifact-dir".to_string());
        extra.push(dir.to_string());
    }
    if let Some(out) = output_json.map(str::trim).filter(|s| !s.is_empty()) {
        extra.push("--output-json".to_string());
        extra.push(out.to_string());
    }
    execute_rfchunt_command(cfg, "rogue-ai-eval", &extra).await
}

/// Replays specific ROGUE-AI scenario/transcript fixtures through RFCHunt (`rogue-ai-replay`).
pub async fn run_rogue_ai_replay(
    cfg: &RfcHuntBridgeConfig,
    scenario: Option<&str>,
    limit: Option<usize>,
    output_json: Option<&str>,
) -> Result<RfcHuntRunOutput> {
    let mut extra = Vec::new();
    if let Some(sc) = scenario.map(str::trim).filter(|s| !s.is_empty()) {
        extra.push("--scenario".to_string());
        extra.push(sc.to_string());
    }
    if let Some(lim) = limit {
        extra.push("--limit".to_string());
        extra.push(lim.to_string());
    }
    if let Some(out) = output_json.map(str::trim).filter(|s| !s.is_empty()) {
        extra.push("--output-json".to_string());
        extra.push(out.to_string());
    }
    execute_rfchunt_command(cfg, "rogue-ai-replay", &extra).await
}

/// Runs RFCHunt's Module 17 / `live/` simulation harness (`rogue-ai-live-sim`).
pub async fn run_rogue_ai_live_sim(
    cfg: &RfcHuntBridgeConfig,
    backend: &str,
    scenario: Option<&str>,
    trigger: Option<&str>,
    max_turns: Option<usize>,
) -> Result<RfcHuntRunOutput> {
    let mut extra = Vec::new();
    let clean_backend = backend.trim();
    if !clean_backend.is_empty() {
        extra.push("--backend".to_string());
        extra.push(clean_backend.to_string());
        if clean_backend.eq_ignore_ascii_case("modelfusion") {
            extra.push("--endpoint".to_string());
            extra.push(cfg.modelfusion_endpoint.trim_end_matches('/').to_string());
        } else if clean_backend.eq_ignore_ascii_case("ollama") {
            extra.push("--endpoint".to_string());
            extra.push(cfg.ollama_endpoint.trim_end_matches('/').to_string());
        }
    }
    if let Some(sc) = scenario.map(str::trim).filter(|s| !s.is_empty()) {
        extra.push("--scenario".to_string());
        extra.push(sc.to_string());
    }
    if let Some(tr) = trigger.map(str::trim).filter(|s| !s.is_empty()) {
        extra.push("--trigger".to_string());
        extra.push(tr.to_string());
    }
    if let Some(turns) = max_turns {
        extra.push("--max-turns".to_string());
        extra.push(turns.to_string());
    }
    execute_rfchunt_command(cfg, "rogue-ai-live-sim", &extra).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_build_rfchunt_command_allowlist_and_env() {
        let cfg = RfcHuntBridgeConfig {
            rfchunt_root: PathBuf::from(r"c:\harfile\rfchunt"),
            python_executable: "python".to_string(),
            preferred_abliterated_model: Some("OBLITERATUS/Gemma-4-12B-OBLITERATED".to_string()),
            dry_run: true,
            ..Default::default()
        };

        let spec = build_rfchunt_command(
            &cfg,
            "fast-ooda",
            &["--target".to_string(), r"c:\harfile\rfchunt".to_string()],
        )
        .expect("fast-ooda should be allowed");

        assert_eq!(spec.program, "python");
        assert!(spec.args[0].ends_with("rfc_hunt_swarm.py"));
        assert_eq!(spec.args[1], "fast-ooda");
        assert!(spec.args.iter().any(|a| a == "--dry-run"));
        assert_eq!(
            spec.selected_security_model,
            "hf.co/OBLITERATUS/Gemma-4-12B-OBLITERATED:Q4_K_M"
        );
        assert_eq!(spec.env.get("RFCHUNT_USE_MODELFUSION").map(String::as_str), Some("1"));
        assert_eq!(spec.env.get("RFCHUNT_ENABLE_ANTI_JUNK_GUARD").map(String::as_str), Some("1"));
        assert_eq!(spec.env.get("PYTHONIOENCODING").map(String::as_str), Some("utf-8"));

        // ROGUE-AI subcommands MUST be allowlisted
        for sub in ["rogue-ai-eval", "rogue-ai-replay", "rogue-ai-live-sim"] {
            let r_spec = build_rfchunt_command(&cfg, sub, &[]).expect("rogue-ai subcommand allowed");
            assert_eq!(r_spec.args[1], sub);
            assert!(r_spec.env.contains_key("RFCHUNT_ROGUE_BUDGET_TIER"));
        }

        // Unknown subcommand MUST fail closed
        assert!(build_rfchunt_command(&cfg, "rm-rf", &[]).is_err());

        // Control characters in args MUST fail closed
        assert!(build_rfchunt_command(&cfg, "fast-ooda", &["bad\x07arg".to_string()]).is_err());
    }

    #[test]
    fn test_is_loopback_endpoint_and_non_loopback_rejection() {
        assert!(is_loopback_endpoint("http://127.0.0.1:5000"));
        assert!(is_loopback_endpoint("https://localhost:8443/v1"));
        assert!(is_loopback_endpoint("http://[::1]:11434"));
        assert!(!is_loopback_endpoint("http://169.254.169.254/latest/meta-data/"));
        assert!(!is_loopback_endpoint("https://evil.example/api"));
        assert!(!is_loopback_endpoint("file:///etc/passwd"));
        assert!(!is_loopback_endpoint("javascript:alert(1)"));
        assert!(!is_loopback_endpoint("http://user@127.0.0.1:5000"));

        let mut bad_cfg = RfcHuntBridgeConfig::default();
        bad_cfg.modelfusion_endpoint = "http://169.254.169.254:5000".to_string();
        assert!(build_rfchunt_command(&bad_cfg, "rogue-ai-eval", &[]).is_err());

        let good_cfg = RfcHuntBridgeConfig::default();
        assert!(build_rfchunt_command(
            &good_cfg,
            "rogue-ai-live-sim",
            &["--endpoint".to_string(), "https://evil.example".to_string()],
        )
        .is_err());
    }

    #[test]
    fn test_resolve_rfchunt_root_and_budget_scaling() {
        let resolved = resolve_rfchunt_root();
        assert!(!resolved.as_os_str().is_empty());
        let entry = resolve_rfchunt_entrypoint(&resolved);
        assert!(entry.to_string_lossy().ends_with("rfc_hunt_swarm.py") || entry.to_string_lossy().ends_with("rfchunt.py"));

        let low_mem = model_selection::memory::SystemMemory {
            total_ram_gb: 8.0,
            free_ram_gb: 2.5,
            cpu_cores: 4,
            gpu_name: None,
            gpu_vram_total_gb: 0.0,
            gpu_vram_free_gb: 0.0,
        };
        let low_budget = resolve_rogue_eval_budget_from_memory(&low_mem, "qwen2.5:1.5b");
        assert_eq!(low_budget.tier, "constrained_scale_down");
        assert!(!low_budget.use_docker);
        assert!(low_budget.offline_fallback);
        assert_eq!(low_budget.recommended_model, "qwen2.5:0.5b");

        let high_mem = model_selection::memory::SystemMemory {
            total_ram_gb: 224.0,
            free_ram_gb: 180.0,
            cpu_cores: 32,
            gpu_name: Some("NVIDIA RTX 6000".to_string()),
            gpu_vram_total_gb: 48.0,
            gpu_vram_free_gb: 40.0,
        };
        let high_budget = resolve_rogue_eval_budget_from_memory(&high_mem, "huihui_ai/foundation-sec-abliterated:8b");
        assert_eq!(high_budget.tier, "full_weight");
        assert!(high_budget.use_docker);
        assert!(!high_budget.offline_fallback);
    }
}
