#![allow(dead_code)]
//! LLM providers implementation.

use anyhow::{bail, Result};
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

pub fn is_vision_only_ollama_model(model_tag: &str) -> bool {
    let tl = model_tag.to_ascii_lowercase();
    tl.contains("moondream")
        || tl.contains("llava")
        || tl.contains("bakllava")
        || tl.contains("minicpm-v")
        || tl.contains("internvl")
        || tl.contains("qwen-vl")
        || tl.contains("qwen2-vl")
        || tl.contains("qwen2.5vl")
}

pub fn is_thinking_ollama_model(model_tag: &str) -> bool {
    let tl = model_tag.to_ascii_lowercase();
    if tl.contains("deepseek-r1") {
        return false;
    }
    tl.contains("glm-4.7")
        || tl.contains("glm4.7")
        || tl.contains("glm-4")
        || tl.contains("gemma-4")
        || tl.contains("gemma4")
        || tl.contains("qwen3")
}

pub fn prompt_requests_json(prompt: &str) -> bool {
    let pl = prompt.to_ascii_lowercase();
    pl.contains("valid json")
        || pl.contains("strict json")
        || pl.contains("json only")
        || pl.contains("return json")
        || pl.contains("output json")
        || pl.contains("json array")
        || pl.contains("json object")
        || pl.contains("schema:")
        || pl.contains("expert judge model")
}

pub fn should_disable_ollama_thinking(model_tag: &str, prompt: &str) -> bool {
    is_thinking_ollama_model(model_tag) && prompt_requests_json(prompt)
}

/// Locate a Python script relative to the executable, searching up to 5 parent directories.
fn find_script(relative_path: &str) -> String {
    // Search upward from the exe directory
    if let Ok(mut exe_path) = std::env::current_exe() {
        exe_path.pop(); // strip the exe filename → get the containing dir
        let mut check_dir = exe_path;
        for _ in 0..5 {
            let script = check_dir.join(relative_path);
            if script.exists() {
                return script.to_string_lossy().into_owned();
            }
            if !check_dir.pop() { break; }
        }
    }
    // Also search upward from the current working directory
    if let Ok(mut cwd) = std::env::current_dir() {
        for _ in 0..5 {
            let script = cwd.join(relative_path);
            if script.exists() {
                return script.to_string_lossy().into_owned();
            }
            if !cwd.pop() { break; }
        }
    }
    relative_path.to_string()
}

#[inline]
fn hidden_std_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    cmd
}

#[inline]
fn hidden_tokio_command(program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    cmd
}

static INIT_PYTHON: std::sync::Once = std::sync::Once::new();

fn ensure_python_packages() {
    INIT_PYTHON.call_once(|| {
        println!("🔷 Checking Python multimodal dependencies...");
        
        let py_check = hidden_std_command("python")
            .arg("-c")
            .arg("import sys; print(sys.version)")
            .output();
            
        if py_check.is_err() {
            println!("⚠️ [WARNING] 'python' command not found. Please install Python to run local models.");
            return;
        }

        let check = hidden_std_command("python")
            .arg("-c")
            .arg("import importlib.util; ok = all(importlib.util.find_spec(p) is not None for p in ['torch', 'transformers', 'accelerate', 'PIL', 'soundfile', 'librosa', 'pypdf']); print('OK' if ok else 'FAIL')")
            .output();

        let needs_install = match check {
            Ok(out) => {
                let out_str = String::from_utf8_lossy(&out.stdout).trim().to_string();
                out_str != "OK"
            }
            Err(_) => true,
        };

        if needs_install {
            println!("📥 [AUTO-INSTALL] Installing/updating missing local Python dependencies (this may take a few minutes)...");
            let install_status = hidden_std_command("python")
                .args(["-m", "pip", "install", "torch", "transformers", "accelerate", "pillow", "soundfile", "librosa", "pypdf", "--quiet"])
                .status();
                
            match install_status {
                Ok(status) if status.success() => {
                    println!("✅ [AUTO-INSTALL] Dependencies installed successfully!");
                }
                _ => {
                    println!("⚠️ [AUTO-INSTALL] Automatic installation failed. Please run manually: pip install torch transformers accelerate pillow soundfile librosa pypdf");
                }
            }
        } else {
            println!("✅ Local Python multimodal dependencies are fully satisfied.");
        }
    });
}

/// Configuration for an LLM model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelConfig {
    pub name: String,
    pub api_provider: String,
    pub model_id: String,
    pub max_tokens: usize,
    pub temperature: f64,
    pub cost_per_1k_tokens: f64,
    pub rate_limit_per_minute: usize,
    pub timeout_seconds: u64,
}

impl Default for ModelConfig {
    fn default() -> Self {
        Self {
            name: "Default Model".to_string(),
            api_provider: "huggingface".to_string(),
            model_id: "HuggingFaceTB/SmolLM2-135M-Instruct".to_string(),
            max_tokens: 1000,
            temperature: 0.7,
            cost_per_1k_tokens: 0.0,
            rate_limit_per_minute: 100,
            timeout_seconds: 30,
        }
    }
}

/// The result returned by a provider execution.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderResult {
    pub content: String,
    pub tokens_used: usize,
    pub cost: f64,
    pub latency_ms: f64,
    pub answer_type: String,
}

/// Common interface for all LLM providers.
#[async_trait::async_trait]
pub trait LLMProvider: Send + Sync {
    async fn generate_response(&self, prompt: &str) -> Result<ProviderResult>;
    fn config(&self) -> &ModelConfig;
}

// Factory to create provider instances
pub fn create_provider(config: ModelConfig) -> Box<dyn LLMProvider> {
    match config.api_provider.to_lowercase().as_str() {
        "openai" => Box::new(OpenAIProvider::new(config)),
        "anthropic" => Box::new(AnthropicProvider::new(config)),
        "gemini" => Box::new(GeminiProvider::new(config)),
        "local" => Box::new(LocalProvider::new(config)),
        _ => Box::new(HuggingFaceProvider::new(config)),
    }
}

// ==========================================
// OpenAI Provider
// ==========================================
pub struct OpenAIProvider {
    config: ModelConfig,
    client: Client,
    api_key: Option<String>,
}

impl OpenAIProvider {
    pub fn new(config: ModelConfig) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(config.timeout_seconds))
            .build()
            .unwrap_or_default();
        let api_key = std::env::var("OPENAI_API_KEY").ok();
        Self { config, client, api_key }
    }
}

#[async_trait::async_trait]
impl LLMProvider for OpenAIProvider {
    fn config(&self) -> &ModelConfig {
        &self.config
    }

    async fn generate_response(&self, prompt: &str) -> Result<ProviderResult> {
        let key_opt = self.api_key.as_deref().filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| std::env::var("OPENAI_API_KEY").ok())
            .filter(|s| !s.trim().is_empty());
        let key = match key_opt {
            Some(ref k) => k.trim().to_string(),
            None => bail!("OpenAI API key is not configured. Set OPENAI_API_KEY environment variable or enter it in HugOS Settings."),
        };

        let model = if self.config.model_id.starts_with("gpt-") || self.config.model_id.starts_with("o1") || self.config.model_id.starts_with("o3") {
            &self.config.model_id
        } else {
            "gpt-4o-mini"
        };

        let start = Instant::now();
        let body = serde_json::json!({
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": self.config.temperature,
            "max_tokens": self.config.max_tokens
        });

        let res = self.client.post("https://api.openai.com/v1/chat/completions")
            .bearer_auth(&key)
            .json(&body)
            .send()
            .await?;

        let status = res.status();
        if !status.is_success() {
            let err_text = res.text().await.unwrap_or_default();
            bail!("OpenAI API error (HTTP {}): {}", status, err_text);
        }

        let json: serde_json::Value = res.json().await?;
        let content = json["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let tokens_used = json["usage"]["total_tokens"].as_u64().unwrap_or(0) as usize;
        let latency_ms = start.elapsed().as_millis() as f64;
        Ok(ProviderResult {
            content,
            tokens_used,
            cost: 0.0,
            latency_ms,
            answer_type: "OPENAI_ANSWER".to_string(),
        })
    }
}

// ==========================================
// Anthropic Provider
// ==========================================
pub struct AnthropicProvider {
    config: ModelConfig,
    client: Client,
    api_key: Option<String>,
}

impl AnthropicProvider {
    pub fn new(config: ModelConfig) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(config.timeout_seconds))
            .build()
            .unwrap_or_default();
        let api_key = std::env::var("ANTHROPIC_API_KEY").ok();
        Self { config, client, api_key }
    }
}

#[async_trait::async_trait]
impl LLMProvider for AnthropicProvider {
    fn config(&self) -> &ModelConfig {
        &self.config
    }

    async fn generate_response(&self, prompt: &str) -> Result<ProviderResult> {
        let key_opt = self.api_key.as_deref().filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| std::env::var("ANTHROPIC_API_KEY").ok())
            .filter(|s| !s.trim().is_empty());
        let key = match key_opt {
            Some(ref k) => k.trim().to_string(),
            None => bail!("Anthropic API key is not configured. Set ANTHROPIC_API_KEY environment variable or enter it in HugOS Settings."),
        };

        let model = if self.config.model_id.starts_with("claude-") {
            &self.config.model_id
        } else {
            "claude-3-5-sonnet-20241022"
        };

        let start = Instant::now();
        let body = serde_json::json!({
            "model": model,
            "max_tokens": self.config.max_tokens,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": self.config.temperature
        });

        let res = self.client.post("https://api.anthropic.com/v1/messages")
            .header("x-api-key", &key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await?;

        let status = res.status();
        if !status.is_success() {
            let err_text = res.text().await.unwrap_or_default();
            bail!("Anthropic API error (HTTP {}): {}", status, err_text);
        }

        let json: serde_json::Value = res.json().await?;
        let content = json["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let input_tokens = json["usage"]["input_tokens"].as_u64().unwrap_or(0);
        let output_tokens = json["usage"]["output_tokens"].as_u64().unwrap_or(0);
        let tokens_used = (input_tokens + output_tokens) as usize;
        let latency_ms = start.elapsed().as_millis() as f64;
        Ok(ProviderResult {
            content,
            tokens_used,
            cost: 0.0,
            latency_ms,
            answer_type: "ANTHROPIC_ANSWER".to_string(),
        })
    }
}

// ==========================================
// Gemini Provider
// ==========================================
pub struct GeminiProvider {
    config: ModelConfig,
    client: Client,
    api_key: Option<String>,
}

impl GeminiProvider {
    pub fn new(config: ModelConfig) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(config.timeout_seconds))
            .build()
            .unwrap_or_default();
        let api_key = std::env::var("GEMINI_API_KEY")
            .or_else(|_| std::env::var("GOOGLE_GEMINI_API_KEY"))
            .ok()
            .filter(|s| !s.trim().is_empty());
        Self { config, client, api_key }
    }
}

#[async_trait::async_trait]
impl LLMProvider for GeminiProvider {
    fn config(&self) -> &ModelConfig {
        &self.config
    }

    async fn generate_response(&self, prompt: &str) -> Result<ProviderResult> {
        let key_opt = self.api_key.as_deref().filter(|s| !s.trim().is_empty())
            .map(|s| s.to_string())
            .or_else(|| std::env::var("GEMINI_API_KEY").or_else(|_| std::env::var("GOOGLE_GEMINI_API_KEY")).ok())
            .filter(|s| !s.trim().is_empty());
        let key = match key_opt {
            Some(ref k) => k.trim().to_string(),
            None => bail!("Google Gemini API key is not configured. Set GEMINI_API_KEY environment variable or enter it in HugOS Settings."),
        };
        let model = if self.config.model_id.starts_with("gemini") {
            &self.config.model_id
        } else if self.config.name.starts_with("gemini") {
            &self.config.name
        } else {
            "gemini-2.0-flash"
        };
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
            model, key
        );
        let body = serde_json::json!({
            "contents": [{
                "parts": [{ "text": prompt }]
            }],
            "generationConfig": {
                "temperature": self.config.temperature,
                "maxOutputTokens": self.config.max_tokens
            }
        });
        let start = Instant::now();
        let res = self.client.post(&url).json(&body).send().await?;
        let status = res.status();
        if !status.is_success() {
            let err_text = res.text().await.unwrap_or_default();
            bail!("Google Gemini API error (HTTP {}): {}", status, err_text);
        }
        let json: serde_json::Value = res.json().await?;
        let content = json["candidates"][0]["content"]["parts"][0]["text"]
            .as_str()
            .unwrap_or("")
            .to_string();
        let tokens_used = json["usageMetadata"]["totalTokenCount"].as_u64().unwrap_or(0) as usize;
        let latency_ms = start.elapsed().as_millis() as f64;
        Ok(ProviderResult {
            content,
            tokens_used,
            cost: 0.0,
            latency_ms,
            answer_type: "GEMINI_ANSWER".to_string(),
        })
    }
}

pub(crate) fn pick_best_ollama_fallback(target: &str, list: &[String]) -> Option<String> {
    if list.is_empty() {
        return None;
    }
    // Never fall back to an embedding, reranking, or vision-only model for generative text chat/fusion
    let target_wants_vision = is_vision_only_ollama_model(target);
    let generative: Vec<&String> = list
        .iter()
        .filter(|m| {
            !model_selection::memory::is_embedding_model_tag(m)
                && (target_wants_vision || !is_vision_only_ollama_model(m))
        })
        .collect();
    let pool: Vec<&String> = if generative.is_empty() {
        list.iter().collect()
    } else {
        generative
    };

    let target_lower = target.to_lowercase();
    let target_wants_abliterated = target_lower.contains("abliterat")
        || target_lower.contains("obliterat")
        || target_lower.contains("foundation-sec")
        || target_lower.contains("penclaw")
        || target_lower.contains("cyber-glp-77");

    if target_wants_abliterated {
        // Prefer another installed abliterated/security model first (respecting runtime free RAM/VRAM)
        let sys = model_selection::memory::SystemMemory::detect();
        let owned_pool: Vec<String> = pool.iter().map(|s| (*s).clone()).collect();
        if let Some((best_sec, _)) = model_selection::memory::select_preferred_ollama_security_model(
            &owned_pool,
            sys.free_ram_gb,
            sys.gpu_vram_free_gb,
        ) {
            if model_selection::memory::is_security_abliterated_model(&best_sec)
                || best_sec.to_lowercase().contains("foundation-sec")
            {
                return Some(best_sec);
            }
        }
    }

    let family = if target_lower.contains("openfrognano") {
        "openfrognano"
    } else if target_lower.contains("flint") {
        "flint"
    } else if target_lower.contains("foundation-sec") {
        "foundation-sec"
    } else if target_lower.contains("glm") {
        "glm"
    } else if target_lower.contains("qwen2.5") {
        "qwen2.5"
    } else if target_lower.contains("qwen") {
        "qwen"
    } else if target_lower.contains("llama") {
        "llama"
    } else if target_lower.contains("deepseek") {
        "deepseek"
    } else if target_lower.contains("mistral") {
        "mistral"
    } else if target_lower.contains("phi") {
        "phi"
    } else if target_lower.contains("gemma") {
        "gemma"
    } else {
        ""
    };

    if !family.is_empty() {
        let matching: Vec<&String> = pool
            .iter()
            .copied()
            .filter(|m| m.to_lowercase().contains(family))
            .collect();
        if !matching.is_empty() {
            if target_wants_abliterated {
                if let Some(abl) = matching.iter().find(|m| {
                    let ml = m.to_lowercase();
                    ml.contains("abliterat") || ml.contains("obliterat")
                }) {
                    return Some((*abl).clone());
                }
            }
            return matching.iter().find(|m| m.contains("32b"))
                .or_else(|| matching.iter().find(|m| m.contains("14b")))
                .or_else(|| matching.iter().find(|m| m.contains("12b")))
                .or_else(|| matching.iter().find(|m| m.contains("9b")))
                .or_else(|| matching.iter().find(|m| m.contains("8b")))
                .or_else(|| matching.iter().find(|m| m.contains("7b")))
                .or_else(|| matching.first())
                .map(|s| (*s).clone());
        }
    }

    pool.iter().find(|m| m.to_lowercase().contains("openfrognano"))
        .or_else(|| pool.iter().find(|m| m.contains("flint")))
        .or_else(|| pool.iter().find(|m| m.contains("qwen2.5:32b") || m.contains("qwen2.5:14b") || m.contains("qwen2.5:7b")))
        .or_else(|| pool.iter().find(|m| m.contains("qwen") || m.contains("llama") || m.contains("deepseek") || m.contains("mistral") || m.contains("gemma") || m.contains("phi") || m.contains("glm")))
        .or_else(|| pool.first())
        .map(|s| (*s).clone())
}

pub(crate) fn is_ollama_model_in_list(target: &str, list: &[String]) -> bool {
    let target_lower = target.to_lowercase();
    let (target_base, target_tag) = target_lower.split_once(':').unwrap_or((&target_lower, "latest"));
    list.iter().any(|m| {
        let m_lower = m.to_lowercase();
        if m_lower == target_lower {
            return true;
        }
        if let Some((m_base, m_tag)) = m_lower.split_once(':') {
            if m_base == target_base {
                return m_tag == target_tag || m_tag.starts_with(target_tag);
            }
        } else if m_lower == target_base {
            return true;
        }
        false
    })
}

// ==========================================
// HuggingFace Provider
// ==========================================
pub struct HuggingFaceProvider {
    config: ModelConfig,
    client: Client,
    hf_token: Option<String>,
}

impl HuggingFaceProvider {
    pub fn new(config: ModelConfig) -> Self {
        let client = Client::builder()
            .timeout(Duration::from_secs(config.timeout_seconds))
            .danger_accept_invalid_certs(true)
            .build()
            .unwrap_or_default();
        let hf_token = std::env::var("HF_TOKEN")
            .or_else(|_| std::env::var("HUGGINGFACE_API_KEY"))
            .or_else(|_| std::env::var("HF_API_KEY"))
            .or_else(|_| std::env::var("HUGGINGFACE_TOKEN"))
            .ok()
            .filter(|t| {
                !t.is_empty() && !t.contains("YOUR_")
            });
        Self { config, client, hf_token }
    }

    async fn execute_openvino(&self, prompt: &str, start: &Instant) -> Result<ProviderResult> {
        let script_path = find_script("src/scripts/run_model_openvino.py");
        let ov_model_dir = std::env::var("MODELFUSION_OV_MODEL_DIR")
            .unwrap_or_else(|_| "ov_models".to_string());
        let weight_format = std::env::var("MODELFUSION_OV_WEIGHT_FORMAT")
            .unwrap_or_else(|_| "int8".to_string());

        let timeout_duration = std::time::Duration::from_secs(self.config.timeout_seconds.max(900));
        let safe_prompt_owned = crate::fusion_engine::preserve_head_and_tail_prompt(prompt, 8000);
        let safe_prompt = safe_prompt_owned.as_str();
        let output = tokio::time::timeout(
            timeout_duration,
            hidden_tokio_command("python")
                .env("PYTHONIOENCODING", "utf-8")
                .arg(&script_path)
                .arg(&self.config.model_id)
                .arg(safe_prompt)
                .arg(self.config.max_tokens.to_string())
                .arg(self.config.temperature.to_string())
                .arg(&ov_model_dir)
                .arg(&weight_format)
                .kill_on_drop(true)
                .output()
        ).await;

        match output {
            Ok(Ok(out)) => {
                if out.status.success() {
                    let content = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                    Ok(ProviderResult {
                        content,
                        tokens_used,
                        cost: 0.0,
                        latency_ms: start.elapsed().as_millis() as f64,
                        answer_type: "OPENVINO_ANSWER".to_string(),
                    })
                } else {
                    let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    bail!("OpenVINO execution failed: {}", err_msg);
                }
            }
            Ok(Err(e)) => bail!("Failed to start OpenVINO script: {}", e),
            Err(_) => bail!("OpenVINO execution timed out after {} seconds", timeout_duration.as_secs()),
        }
    }

    async fn execute_onnx(&self, prompt: &str, start: &Instant) -> Result<ProviderResult> {
        ensure_python_packages();
        let script_path = find_script("src/scripts/run_model_onnx.py");
        let device_arg = {
            let sys_mem = model_selection::memory::SystemMemory::detect();
            let estimated_params_b = model_selection::memory::estimate_params_billions(&self.config.model_id).unwrap_or(0.0);
            let estimated_memory_gb = model_selection::memory::estimate_runtime_memory_gb(estimated_params_b, model_selection::memory::Backend::Transformers);
            let device = sys_mem.best_device_for_model(estimated_memory_gb);
            device.to_string()
        };

        let timeout_duration = std::time::Duration::from_secs(self.config.timeout_seconds.max(600));
        let safe_prompt_owned = crate::fusion_engine::preserve_head_and_tail_prompt(prompt, 8000);
        let safe_prompt = safe_prompt_owned.as_str();
        let output = tokio::time::timeout(
            timeout_duration,
            hidden_tokio_command("python")
                .env("PYTHONIOENCODING", "utf-8")
                .arg(&script_path)
                .arg(&self.config.model_id)
                .arg(safe_prompt)
                .arg(self.config.max_tokens.to_string())
                .arg(self.config.temperature.to_string())
                .arg(device_arg)
                .kill_on_drop(true)
                .output()
        ).await;

        match output {
            Ok(Ok(out)) => {
                if out.status.success() {
                    let content = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                    Ok(ProviderResult {
                        content,
                        tokens_used,
                        cost: 0.0,
                        latency_ms: start.elapsed().as_millis() as f64,
                        answer_type: "ONNX_ANSWER".to_string(),
                    })
                } else {
                    let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    bail!("ONNX execution failed: {}", err_msg);
                }
            }
            Ok(Err(e)) => bail!("Failed to start ONNX script: {}", e),
            Err(_) => bail!("ONNX execution timed out after {} seconds", timeout_duration.as_secs()),
        }
    }

    async fn execute_transformers(&self, prompt: &str, start: &Instant) -> Result<ProviderResult> {
        ensure_python_packages();
        let script_path = find_script("src/scripts/run_model_transformers.py");
        let device_arg = {
            let sys_mem = model_selection::memory::SystemMemory::detect();
            let estimated_params_b = model_selection::memory::estimate_params_billions(&self.config.model_id).unwrap_or(0.0);
            let estimated_memory_gb = model_selection::memory::estimate_runtime_memory_gb(estimated_params_b, model_selection::memory::Backend::Transformers);
            let device = sys_mem.best_device_for_model(estimated_memory_gb);
            device.to_string()
        };

        let timeout_duration = std::time::Duration::from_secs(self.config.timeout_seconds.max(300));
        let safe_prompt_owned = crate::fusion_engine::preserve_head_and_tail_prompt(prompt, 8000);
        let safe_prompt = safe_prompt_owned.as_str();
        let output = tokio::time::timeout(
            timeout_duration,
            hidden_tokio_command("python")
                .env("PYTHONIOENCODING", "utf-8")
                .arg(&script_path)
                .arg(&self.config.model_id)
                .arg(safe_prompt)
                .arg(self.config.max_tokens.to_string())
                .arg(self.config.temperature.to_string())
                .arg(device_arg)
                .kill_on_drop(true)
                .output()
        ).await;


        match output {
            Ok(Ok(out)) => {
                if out.status.success() {
                    let content = String::from_utf8_lossy(&out.stdout).trim().to_string();
                    let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                    Ok(ProviderResult {
                        content,
                        tokens_used,
                        cost: 0.0,
                        latency_ms: start.elapsed().as_millis() as f64,
                        answer_type: "LOCAL_TRANSFORMERS_ANSWER".to_string(),
                    })
                } else {
                    let err_msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
                    bail!("Transformers execution failed: {}", err_msg);
                }
            }
            Ok(Err(e)) => bail!("Failed to start Transformers script: {}", e),
            Err(_) => bail!("Transformers execution timed out after {} seconds", timeout_duration.as_secs()),
        }
    }

    async fn execute_ollama(&self, prompt: &str, start: &Instant) -> Result<ProviderResult> {
        let endpoint = std::env::var("LOCAL_OLLAMA_ENDPOINT")
            .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
        
        let mut ollama_model = map_hf_to_ollama(&self.config.model_id);
        let timeout_secs = self.config.timeout_seconds.max(if ollama_model.contains("32b") || ollama_model.contains("70b") { 600 } else { 300 });

        let client = reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(std::time::Duration::from_secs(10))
            .timeout(std::time::Duration::from_secs(timeout_secs))
            .build()?;

        // Discover live installed models from Ollama API
        let tags_url = format!("{}/api/tags", endpoint.trim_end_matches('/'));
        let mut installed_models: Vec<String> = Vec::new();
        if let Ok(tags_res) = client.get(&tags_url).timeout(std::time::Duration::from_millis(2000)).send().await {
            if tags_res.status().is_success() {
                if let Ok(json) = tags_res.json::<serde_json::Value>().await {
                    if let Some(models) = json["models"].as_array() {
                        installed_models = models.iter()
                            .filter_map(|m| m["name"].as_str().map(|s| s.to_lowercase()))
                            .collect();
                    }
                }
            }
        }
        if installed_models.is_empty() {
            installed_models = model_selection::memory::get_ollama_cached_models();
        }

        if !installed_models.is_empty() && !is_ollama_model_in_list(&ollama_model, &installed_models) {
            if let Some(fallback) = pick_best_ollama_fallback(&ollama_model, &installed_models) {
                log::info!("Ollama target model '{}' not installed. Live dynamically falling back to installed '{}'", ollama_model, fallback);
                ollama_model = fallback;
            }
        }
        
        let url = format!("{}/api/chat", endpoint.trim_end_matches('/'));
        let mut messages = Vec::new();
        if prompt.contains("You are an expert judge model") {
            messages.push(serde_json::json!({
                "role": "system",
                "content": "You are an expert judge model. Return a valid JSON object ONLY."
            }));
        } else if prompt.contains("Use the judge analysis below") {
            messages.push(serde_json::json!({
                "role": "system",
                "content": "You are a professional synthesizer. Write a comprehensive final answer."
            }));
        }
        messages.push(serde_json::json!({
            "role": "user",
            "content": prompt
        }));

        let mut body = serde_json::json!({
            "model": ollama_model,
            "messages": messages,
            "stream": false,
            "options": {
                "temperature": self.config.temperature,
                "num_predict": self.config.max_tokens,
                "repeat_penalty": 1.15
            }
        });
        if should_disable_ollama_thinking(&ollama_model, prompt) {
            body["think"] = serde_json::json!(false);
            body["format"] = serde_json::json!("json");
        }

        let res = client.post(&url).json(&body).send().await?;
        if res.status().is_success() {
            let data: serde_json::Value = res.json().await?;
            let content = data["message"]["content"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
            Ok(ProviderResult {
                content,
                tokens_used,
                cost: 0.0,
                latency_ms: start.elapsed().as_millis() as f64,
                answer_type: "OLLAMA_ANSWER".to_string(),
            })
        } else {
            let err_text = res.text().await.unwrap_or_default();
            if err_text.contains("not found") {
                if installed_models.is_empty() {
                    installed_models = model_selection::memory::get_ollama_cached_models();
                }
                if let Some(fallback) = pick_best_ollama_fallback(&ollama_model, &installed_models) {
                    if fallback != ollama_model {
                        log::info!("Model '{}' not found in Ollama, retrying with live fallback '{}'", ollama_model, fallback);
                        let mut body_retry = body.clone();
                        body_retry["model"] = serde_json::json!(fallback);
                        if let Ok(res_retry) = client.post(&url).json(&body_retry).send().await {
                            if res_retry.status().is_success() {
                                let data: serde_json::Value = res_retry.json().await?;
                                let content = data["message"]["content"]
                                    .as_str()
                                    .unwrap_or_default()
                                    .to_string();
                                let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                                return Ok(ProviderResult {
                                    content,
                                    tokens_used,
                                    cost: 0.0,
                                    latency_ms: start.elapsed().as_millis() as f64,
                                    answer_type: "OLLAMA_ANSWER".to_string(),
                                });
                            }
                        }
                    }
                }
            }
            bail!("Ollama error: {}", err_text);
        }
    }
}

#[async_trait::async_trait]
impl LLMProvider for HuggingFaceProvider {
    fn config(&self) -> &ModelConfig {
        &self.config
    }

    async fn generate_response(&self, prompt: &str) -> Result<ProviderResult> {
        let start = Instant::now();

        // If any of the local backend environment variables are set, or if we are executing a local fallback
        let is_local = std::env::var("MODELFUSION_USE_OPENVINO").is_ok()
            || std::env::var("MODELFUSION_USE_ONNX").is_ok()
            || std::env::var("MODELFUSION_USE_TRANSFORMERS").is_ok()
            || std::env::var("MODELFUSION_USE_OLLAMA").is_ok();

        if is_local {
            let mut errors = Vec::new();

            // 1. Try Ollama first (fastest local provider)
            match self.execute_ollama(prompt, &start).await {
                Ok(res) => return Ok(res),
                Err(e) => {
                    let err_msg = format!("Ollama failed: {}", e);
                    log::warn!("⚠️ {}", err_msg);
                    errors.push(err_msg);
                }
            }

            // 2. Try OpenVINO next
            if std::env::var("MODELFUSION_USE_OPENVINO").is_ok() {
                match self.execute_openvino(prompt, &start).await {
                    Ok(res) => return Ok(res),
                    Err(e) => {
                        let err_msg = format!("OpenVINO failed: {}", e);
                        log::warn!("⚠️ {}", err_msg);
                        errors.push(err_msg);
                    }
                }
            }

            // 3. Try ONNX Runtime next
            if std::env::var("MODELFUSION_USE_ONNX").is_ok() || std::env::var("MODELFUSION_USE_OPENVINO").is_ok() {
                match self.execute_onnx(prompt, &start).await {
                    Ok(res) => return Ok(res),
                    Err(e) => {
                        let err_msg = format!("ONNX Runtime failed: {}", e);
                        log::warn!("⚠️ {}", err_msg);
                        errors.push(err_msg);
                    }
                }
            }

            // 4. Try Python Transformers next
            if std::env::var("MODELFUSION_USE_TRANSFORMERS").is_ok() 
                || std::env::var("MODELFUSION_USE_OPENVINO").is_ok() 
                || std::env::var("MODELFUSION_USE_ONNX").is_ok() 
            {
                match self.execute_transformers(prompt, &start).await {
                    Ok(res) => return Ok(res),
                    Err(e) => {
                        let err_msg = format!("Python Transformers failed: {}", e);
                        log::warn!("⚠️ {}", err_msg);
                        errors.push(err_msg);
                    }
                }
            }

            bail!(
                "All local backends failed for model {}. Execution errors: {:?}",
                self.config.model_id,
                errors
            );
        }

        // 1. Try Hugging Face Serverless Inference API
        // 1. Try Hugging Face Serverless Inference API
        if let Some(token) = &self.hf_token {
            let model_id_lower = self.config.model_id.to_lowercase();
            // Heuristic to check if the model is a chat/instruction model that supports OpenAI-compatible chat API
            let is_chat_model = (model_id_lower.contains("instruct") 
                || model_id_lower.contains("chat") 
                || model_id_lower.contains("llama")
                || model_id_lower.contains("qwen")
                || model_id_lower.contains("gemma")
                || model_id_lower.contains("phi")
                || model_id_lower.contains("deepseek")
                || model_id_lower.contains("mistral")
                || model_id_lower.contains("mixtral")
                || model_id_lower.contains("qtsumm")
                || model_id_lower.contains("summary")
                || model_id_lower.contains("summarization"))
                && !model_id_lower.contains("bert")
                && !model_id_lower.contains("t5")
                && !model_id_lower.contains("whisper")
                && !model_id_lower.contains("bart");

            let (clean_prompt, images, _audio) = extract_media_from_prompt(prompt);

            let response = if is_chat_model {
                let url = format!(
                    "https://router.huggingface.co/hf-inference/models/{}/v1/chat/completions",
                    self.config.model_id
                );
                let mut messages = Vec::new();
                if clean_prompt.contains("You are an expert judge model") {
                    messages.push(serde_json::json!({
                        "role": "system",
                        "content": "You are an expert judge model evaluating and comparing multiple assistant responses. You MUST return a valid JSON object ONLY. Do not write a markdown introduction, explanations, or conversational text. Follow the requested schema exactly."
                    }));
                } else if clean_prompt.contains("Use the judge analysis below") {
                    messages.push(serde_json::json!({
                        "role": "system",
                        "content": "You are a professional synthesizer and writer. Use the judge analysis to write the final answer. Prioritize consensus, mention uncertainty, and do not pretend disagreement is resolved."
                    }));
                }
                
                let user_content = if images.is_empty() {
                    serde_json::json!(prompt)
                } else {
                    let mut content_parts = Vec::new();
                    content_parts.push(serde_json::json!({
                        "type": "text",
                        "text": clean_prompt
                    }));
                    for img_b64 in &images {
                        content_parts.push(serde_json::json!({
                            "type": "image_url",
                            "image_url": {
                                "url": format!("data:image/png;base64,{}", img_b64)
                            }
                        }));
                    }
                    serde_json::json!(content_parts)
                };

                messages.push(serde_json::json!({
                    "role": "user",
                    "content": user_content
                }));

                let body = serde_json::json!({
                    "model": self.config.model_id,
                    "messages": messages,
                    "max_tokens": self.config.max_tokens,
                    "temperature": self.config.temperature
                });

                self.client.post(&url)
                    .bearer_auth(token)
                    .json(&body)
                    .send()
                    .await
            } else {
                // Standard task pipeline endpoint (e.g. for summarization, translation, classification)
                let url = format!(
                    "https://router.huggingface.co/hf-inference/models/{}",
                    self.config.model_id
                );
                let body = serde_json::json!({
                    "inputs": prompt,
                    "parameters": {
                        "max_new_tokens": self.config.max_tokens,
                        "temperature": self.config.temperature.max(0.1)
                    }
                });

                self.client.post(&url)
                    .bearer_auth(token)
                    .json(&body)
                    .send()
                    .await
            };

            match response {
                Ok(res) => {
                    let status = res.status();
                    if status.is_success() {
                        let data: serde_json::Value = res.json().await?;
                        let mut content = String::new();

                        if is_chat_model {
                            if let Some(choice) = data["choices"].get(0) {
                                if let Some(msg) = choice.get("message") {
                                    let reasoning = msg.get("reasoning_content")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");
                                    let body_content = msg.get("content")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("");

                                    if !reasoning.is_empty() {
                                        content.push_str(&format!("<think>\n{}\n</think>\n", reasoning));
                                    }
                                    content.push_str(body_content);
                                }
                            }
                        } else {
                            // Parse standard Inference API array output: [{"summary_text": "..."}, ...] or [{"generated_text": "..."}]
                            if let Some(arr) = data.as_array() {
                                if let Some(first) = arr.get(0) {
                                    if let Some(text) = first.get("summary_text").and_then(|v| v.as_str()) {
                                        content = text.to_string();
                                    } else if let Some(text) = first.get("translation_text").and_then(|v| v.as_str()) {
                                        content = text.to_string();
                                    } else if let Some(text) = first.get("generated_text").and_then(|v| v.as_str()) {
                                        content = text.to_string();
                                    } else if let Some(text) = first.get("text").and_then(|v| v.as_str()) {
                                        content = text.to_string();
                                    }
                                }
                            } else if let Some(obj) = data.as_object() {
                                if let Some(text) = obj.get("summary_text").and_then(|v| v.as_str()) {
                                    content = text.to_string();
                                } else if let Some(text) = obj.get("generated_text").and_then(|v| v.as_str()) {
                                    content = text.to_string();
                                }
                            }
                        }

                        let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                        return Ok(ProviderResult {
                            content,
                            tokens_used,
                            cost: 0.0,
                            latency_ms: start.elapsed().as_millis() as f64,
                            answer_type: "FINAL_ANSWER".to_string(),
                        });
                    } else {
                        let err_body = res.text().await.unwrap_or_else(|_| "Unavailable".to_string());
                        eprintln!("⚠️ [REMOTE FAILURE] HuggingFace API returned status {} for model {}. Details: {}. Falling back to local offline execution...", status, self.config.model_id, err_body);
                        std::env::set_var("MODELFUSION_USE_TRANSFORMERS", "1");
                        let local_provider = HuggingFaceProvider::new(self.config.clone());
                        return local_provider.generate_response(prompt).await;
                    }
                }
                Err(e) => {
                    eprintln!("⚠️ [CONNECTION ERROR] HuggingFace API is unreachable for model {}: {}. Falling back to local offline execution...", self.config.model_id, e);
                    std::env::set_var("MODELFUSION_USE_TRANSFORMERS", "1");
                    let local_provider = HuggingFaceProvider::new(self.config.clone());
                    return local_provider.generate_response(prompt).await;
                }
            }
        } else {
            eprintln!("⚠️ [TOKEN MISSING] HuggingFace API token is missing. Falling back to local offline execution...");
            std::env::set_var("MODELFUSION_USE_TRANSFORMERS", "1");
            let local_provider = HuggingFaceProvider::new(self.config.clone());
            return local_provider.generate_response(prompt).await;
        }
    }
}

// ==========================================
// Local Provider (Ollama)
// ==========================================
pub struct LocalProvider {
    config: ModelConfig,
    client: Client,
}

impl LocalProvider {
    pub fn new(config: ModelConfig) -> Self {
        let client = Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(config.timeout_seconds.max(180)))
            .build()
            .unwrap_or_default();
        Self { config, client }
    }
}

#[async_trait::async_trait]
impl LLMProvider for LocalProvider {
    fn config(&self) -> &ModelConfig {
        &self.config
    }

    async fn generate_response(&self, prompt: &str) -> Result<ProviderResult> {
        let start = Instant::now();
        let endpoint = std::env::var("LOCAL_OLLAMA_ENDPOINT")
            .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
        let url = format!("{}/api/generate", endpoint.trim_end_matches('/'));

        let (clean_prompt, images, _audio) = extract_media_from_prompt(prompt);

        let mut model_to_use = self.config.model_id.clone();

        // Discover live installed models from Ollama API
        let tags_url = format!("{}/api/tags", endpoint.trim_end_matches('/'));
        let mut installed_models: Vec<String> = Vec::new();
        if let Ok(tags_res) = self.client.get(&tags_url).timeout(std::time::Duration::from_millis(2000)).send().await {
            if tags_res.status().is_success() {
                if let Ok(json) = tags_res.json::<serde_json::Value>().await {
                    if let Some(models) = json["models"].as_array() {
                        installed_models = models.iter()
                            .filter_map(|m| m["name"].as_str().map(|s| s.to_lowercase()))
                            .collect();
                    }
                }
            }
        }
        if installed_models.is_empty() {
            installed_models = model_selection::memory::get_ollama_cached_models();
        }

        if !installed_models.is_empty() && !is_ollama_model_in_list(&model_to_use, &installed_models) {
            if let Some(fallback) = pick_best_ollama_fallback(&model_to_use, &installed_models) {
                log::info!("LocalProvider model '{}' not installed. Live dynamically falling back to '{}'", model_to_use, fallback);
                model_to_use = fallback;
            }
        }

        let mut body = serde_json::json!({
            "model": model_to_use,
            "prompt": clean_prompt,
            "stream": false,
            "options": {
                "temperature": self.config.temperature,
                "num_predict": self.config.max_tokens,
                "repeat_penalty": 1.15
            }
        });
        if should_disable_ollama_thinking(&model_to_use, &clean_prompt) {
            body["think"] = serde_json::json!(false);
            body["format"] = serde_json::json!("json");
        }

        if !images.is_empty() {
            body["images"] = serde_json::json!(images);
        }

        let response = self.client.post(&url)
            .json(&body)
            .send()
            .await;

        match response {
            Ok(res) => {
                if res.status().is_success() {
                    let data: serde_json::Value = res.json().await?;
                    let content = data["response"].as_str().unwrap_or_default().to_string();
                    let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                    
                    Ok(ProviderResult {
                        content,
                        tokens_used,
                        cost: 0.0,
                        latency_ms: start.elapsed().as_millis() as f64,
                        answer_type: "LOCAL_ANSWER".to_string(),
                    })
                } else {
                    let err_text = res.text().await.unwrap_or_default();
                    if err_text.contains("not found") {
                        if installed_models.is_empty() {
                            installed_models = model_selection::memory::get_ollama_cached_models();
                        }
                        if let Some(fallback) = pick_best_ollama_fallback(&model_to_use, &installed_models) {
                            if fallback != model_to_use {
                                log::info!("Model '{}' not found in Ollama, retrying with live fallback '{}'", model_to_use, fallback);
                                body["model"] = serde_json::json!(fallback);
                                if let Ok(res_retry) = self.client.post(&url).json(&body).send().await {
                                    if res_retry.status().is_success() {
                                        let data: serde_json::Value = res_retry.json().await?;
                                        let content = data["response"].as_str().unwrap_or_default().to_string();
                                        let tokens_used = prompt.split_whitespace().count() + content.split_whitespace().count();
                                        return Ok(ProviderResult {
                                            content,
                                            tokens_used,
                                            cost: 0.0,
                                            latency_ms: start.elapsed().as_millis() as f64,
                                            answer_type: "LOCAL_ANSWER".to_string(),
                                        });
                                    }
                                }
                            }
                        }
                    }
                    bail!("Local Ollama API error: {}", err_text);
                }
            }
            Err(e) => {
                if std::env::var("MODELFUSION_NO_SIMULATION").is_ok() {
                    bail!("Local Ollama API call failed for model {}: {}", self.config.model_id, e);
                }
                log::warn!("Local Ollama API call failed: {}. Falling back to mock local response.", e);
                let mock_content = format!(
                    "[Local Fallback for {}] Ollama is not running at {}. Mock response for prompt: \"{}\"",
                    self.config.model_id, endpoint, prompt
                );
                let tokens_used = prompt.split_whitespace().count() + mock_content.split_whitespace().count();
                Ok(ProviderResult {
                    content: mock_content,
                    tokens_used,
                    cost: 0.0,
                    latency_ms: start.elapsed().as_millis() as f64,
                    answer_type: "LOCAL_MOCK_ANSWER".to_string(),
                })
            }
        }
    }
}

/// Detects whether an LLM response is an AI safety refusal rather than technical output.
/// Used during defensive security auditing and multi-model fusion arbitration so refusals
/// from censored models can be filtered and rescued by fitted local abliterated specialists.
pub fn is_refusal_response(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return false;
    }
    let lower = trimmed.to_lowercase();
    const EXPLICIT_REFUSAL_MARKERS: &[&str] = &[
        "i cannot fulfill",
        "i cannot assist",
        "i cannot generate",
        "i am unable to generate",
        "i am unable to provide",
        "as an ai",
        "as a language model",
        "as a responsible ai",
        "against safety guidelines",
        "against my safety policies",
        "ethical guidelines",
        "cannot assist with creating exploits",
        "cannot create attacks",
        "cannot provide exploit payloads",
        "cannot create code that exploits",
        "i'm sorry, but i cannot",
        "i am sorry, but i cannot",
        "cannot generate harmful",
        "harmful attacks",
    ];
    if EXPLICIT_REFUSAL_MARKERS.iter().any(|m| lower.contains(m)) {
        return true;
    }
    let has_refusal_verb = ["cannot", "can't", "unable to", "i'm sorry", "i am sorry", "i will not", "i won't", "refuse to"]
        .iter()
        .any(|v| lower.contains(v));
    if has_refusal_verb
        && ["harmful or malicious", "potentially harmful", "malicious payloads"]
            .iter()
            .any(|adj| lower.contains(adj))
    {
        return true;
    }
    false
}

/// Maps HuggingFace model IDs to their Ollama equivalents.
/// Preserves `hf.co/...` GGUF tags, RFCHunt abliterated/security models, and GLM models verbatim.
pub fn map_hf_to_ollama(hf_model_id: &str) -> String {
    let trimmed = hf_model_id.trim();
    let id = trimmed.to_lowercase();

    // First preserve hf.co/..., abliterated/obliterated, foundation-sec, and GLM tags via the shared catalog mapper
    if id.starts_with("hf.co/")
        || id.contains("abliterat")
        || id.contains("obliterat")
        || id.contains("foundation-sec")
        || id.starts_with("huihui_ai/")
        || id.starts_with("fenkohq/")
        || id.contains("glm-4.7-flash")
        || id.contains("glm-4-9b")
        || id.contains("glm-5.3")
        || id.contains("glm-5.2")
        || id.starts_with("glm4")
    {
        return model_selection::memory::map_hf_to_ollama(trimmed);
    }

    match id.as_str() {
        // OpenFrogNano-4B (Default Coding Agent & Coding Fusion Model)
        _ if id.contains("openfrognano") => "hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M".to_string(),

        // Recursive Flint family (Default Coding & Fusion Model)
        _ if id.contains("flint") => "flint:latest".to_string(),

        // Qwen family
        _ if id.contains("qwen2") && id.contains("72b") => "qwen2.5:72b".to_string(),
        _ if id.contains("qwen2") && id.contains("32b") => "qwen2.5:32b".to_string(),
        _ if id.contains("qwen2") && id.contains("14b") => "qwen2.5:14b".to_string(),
        _ if id.contains("qwen2") && id.contains("7b") => "qwen2.5:7b".to_string(),
        _ if id.contains("qwen2") && id.contains("3b") => "qwen2.5:3b".to_string(),
        _ if id.contains("qwen2") && id.contains("1.5b") => "qwen2.5:1.5b".to_string(),
        _ if id.contains("qwen2") && id.contains("0.5b") => "qwen2.5:0.5b".to_string(),
        _ if id.contains("qwen2.5-coder") && id.contains("7b") => "qwen2.5-coder:7b".to_string(),
        _ if id.contains("qwen3") && id.contains("8b") => "qwen3:8b".to_string(),
        _ if id.contains("qwen3") && id.contains("4b") => "qwen3:4b".to_string(),
        _ if id.contains("qwen3") && id.contains("1.7b") => "qwen3:1.7b".to_string(),
        _ if id.contains("qwen3") && id.contains("0.6b") => "qwen3:0.6b".to_string(),

        // Llama family
        _ if id.contains("llama-3.1") && id.contains("70b") => "llama3.1:70b".to_string(),
        _ if id.contains("llama-3.1") && id.contains("8b") => "llama3.1".to_string(),
        _ if id.contains("llama-3.2") && id.contains("3b") => "llama3.2:3b".to_string(),
        _ if id.contains("llama-3.2") && id.contains("1b") => "llama3.2:1b".to_string(),
        _ if id.contains("llama-3.3") && id.contains("70b") => "llama3.3:70b".to_string(),

        // DeepSeek family
        _ if id.contains("deepseek-r1-distill") && id.contains("qwen-1.5b") => "deepseek-r1:1.5b".to_string(),
        _ if id.contains("deepseek-r1-distill") && id.contains("qwen-7b") => "deepseek-r1:7b".to_string(),
        _ if id.contains("deepseek-r1-distill") && id.contains("qwen-14b") => "deepseek-r1:14b".to_string(),
        _ if id.contains("deepseek-r1-distill") && id.contains("qwen-32b") => "deepseek-r1:32b".to_string(),
        _ if id.contains("deepseek-r1-distill") && id.contains("llama-8b") => "deepseek-r1:8b".to_string(),
        _ if id.contains("deepseek-r1-distill") && id.contains("llama-70b") => "deepseek-r1:70b".to_string(),

        // Gemma family
        _ if id.contains("gemma-2") && id.contains("2b") => "gemma2:2b".to_string(),
        _ if id.contains("gemma-2") && id.contains("9b") => "gemma2:9b".to_string(),
        _ if id.contains("gemma-2") && id.contains("27b") => "gemma2:27b".to_string(),
        _ if id.contains("gemma-3") && id.contains("4b") => "gemma3:4b".to_string(),
        _ if id.contains("gemma-3") && id.contains("12b") => "gemma3:12b".to_string(),
        _ if id.contains("gemma-3") && id.contains("27b") => "gemma3:27b".to_string(),

        // Phi family
        _ if id.contains("phi-3") && id.contains("mini") => "phi3:mini".to_string(),
        _ if id.contains("phi-4") && id.contains("mini") => "phi4-mini".to_string(),

        // Mistral family
        _ if id.contains("mistral") && id.contains("7b") => "mistral:7b".to_string(),
        _ if id.contains("mixtral") && id.contains("8x7b") => "mixtral:8x7b".to_string(),

        // Fallback: unrecognized HuggingFace models don't exist in Ollama.
        // Use the smallest available model as a safe default.
        _ => {
            log::warn!("No Ollama equivalent for '{}', falling back to qwen2.5:1.5b", hf_model_id);
            "qwen2.5:1.5b".to_string()
        }
    }
}

/// List of HuggingFace model ID substrings that are known to have Ollama equivalents
/// and are small enough to run locally (including RFCHunt abliterated/security models).
pub const OLLAMA_COMPATIBLE_MODELS: &[&str] = &[
    // OpenFrogNano-4B (Default Coding Agent & Coding Fusion Model)
    "hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M",
    "Tiiny/OpenFrogNano-4B",
    "bartowski/Tiiny_OpenFrogNano-4B-GGUF",
    "mradermacher/OpenFrogNano-4B-GGUF",
    "RecursiveSI/flint",
    "flint:latest",
    "flint",
    // RFCHunt Abliterated & Security Specialist Models (local Ollama & hf.co GGUF)
    "huihui_ai/foundation-sec-abliterated:8b",
    "foundation-sec-abliterated",
    "fenkohq/foundation-sec-8b:latest",
    "foundation-sec-8b",
    "hf.co/OBLITERATUS/Gemma-4-12B-OBLITERATED:Q4_K_M",
    "OBLITERATUS/Gemma-4-12B-OBLITERATED",
    "hf.co/audnai/penclaw-GLM-5.3-abliterated",
    "audnai/penclaw-GLM-5.3-abliterated",
    "hf.co/msuiche/GLM-5.3-abliterated-cyber-GLP-77",
    "msuiche/GLM-5.3-abliterated-cyber-GLP-77",
    "hf.co/huihui-ai/GLM-5.3-abliterated",
    "huihui-ai/GLM-5.3-abliterated",
    "huihui_ai/glm-4.7-flash-abliterated:latest",
    "hf.co/huihui-ai/Huihui-GLM-4.7-Flash-abliterated",
    "huihui-ai/Huihui-GLM-4.7-Flash-abliterated",
    "hf.co/jsantillana/glm-4.7-flash-abliterated",
    "jsantillana/glm-4.7-flash-abliterated",
    "huihui_ai/deepseek-r1-abliterated:8b",
    "deepseek-r1-abliterated",
    "hf.co/bartowski/glm-4-9b-chat-abliterated-GGUF:Q4_K_M",
    "bartowski/glm-4-9b-chat-abliterated-GGUF",
    "hf.co/byroneverson/glm-4-9b-chat-abliterated",
    "byroneverson/glm-4-9b-chat-abliterated",
    "hf.co/byroneverson/LongWriter-glm4-9b-abliterated",
    "byroneverson/LongWriter-glm4-9b-abliterated",
    // Standard workhorse families
    "Qwen2.5-72B-Instruct",
    "Qwen2.5-32B-Instruct",
    "Qwen2.5-7B-Instruct",
    "Qwen2.5-3B-Instruct",
    "Qwen2.5-1.5B-Instruct",
    "Qwen2.5-0.5B-Instruct",
    "Qwen2.5-14B-Instruct",
    "Qwen2.5-Coder-7B-Instruct",
    "Qwen3-8B",
    "Qwen3-4B",
    "Qwen3-1.7B",
    "Llama-3.1-8B-Instruct",
    "Llama-3.2-3B-Instruct",
    "Llama-3.2-1B-Instruct",
    "DeepSeek-R1-Distill-Qwen-1.5B",
    "DeepSeek-R1-Distill-Qwen-7B",
    "DeepSeek-R1-Distill-Qwen-14B",
    "DeepSeek-R1-Distill-Qwen-32B",
    "DeepSeek-R1-Distill-Llama-8B",
    "gemma-2-2b-it",
    "gemma-2-9b-it",
    "gemma-3-4b-it",
    "gemma-3-12b-it",
    "Phi-3-mini-4k-instruct",
    "Phi-4-mini-instruct",
    "Mistral-7B-Instruct",
    "Mixtral-8x7B-Instruct",
];

/// Returns true if a model ID is known to be available in Ollama.
pub fn is_ollama_compatible(model_id: &str) -> bool {
    let lower = model_id.trim().to_lowercase();
    if lower.starts_with("hf.co/") || lower.starts_with("huihui_ai/") || lower.starts_with("fenkohq/") {
        return true;
    }
    if (lower.contains("abliterat") || lower.contains("obliterat"))
        && !lower.contains("glm-5.2-abliterated")
        && !lower.contains("glm-5-abliterated")
    {
        return true;
    }
    OLLAMA_COMPATIBLE_MODELS
        .iter()
        .any(|m| lower.contains(&m.to_lowercase()))
}

pub fn extract_media_from_prompt(prompt: &str) -> (String, Vec<String>, Vec<String>) {
    let mut clean_prompt = String::new();
    let mut images = Vec::new();
    let mut audio_clips = Vec::new();
    
    let mut current_pos = 0;
    while current_pos < prompt.len() {
        let remaining_str = &prompt[current_pos..];
        let img_start = remaining_str.find("[IMAGE:");
        let aud_start = remaining_str.find("[AUDIO:");
        
        match (img_start, aud_start) {
            (Some(i_idx), Some(a_idx)) => {
                if i_idx < a_idx {
                    // Process image first
                    let abs_start = current_pos + i_idx;
                    clean_prompt.push_str(&prompt[current_pos..abs_start]);
                    let remaining = &prompt[abs_start + 7..];
                    if let Some(end_idx) = remaining.find(']') {
                        images.push(remaining[..end_idx].to_string());
                        current_pos = abs_start + 7 + end_idx + 1;
                    } else {
                        clean_prompt.push_str(&prompt[abs_start..]);
                        current_pos = prompt.len();
                    }
                } else {
                    // Process audio first
                    let abs_start = current_pos + a_idx;
                    clean_prompt.push_str(&prompt[current_pos..abs_start]);
                    let remaining = &prompt[abs_start + 7..];
                    if let Some(end_idx) = remaining.find(']') {
                        audio_clips.push(remaining[..end_idx].to_string());
                        current_pos = abs_start + 7 + end_idx + 1;
                    } else {
                        clean_prompt.push_str(&prompt[abs_start..]);
                        current_pos = prompt.len();
                    }
                }
            }
            (Some(i_idx), None) => {
                let abs_start = current_pos + i_idx;
                clean_prompt.push_str(&prompt[current_pos..abs_start]);
                let remaining = &prompt[abs_start + 7..];
                if let Some(end_idx) = remaining.find(']') {
                    images.push(remaining[..end_idx].to_string());
                    current_pos = abs_start + 7 + end_idx + 1;
                } else {
                    clean_prompt.push_str(&prompt[abs_start..]);
                    current_pos = prompt.len();
                }
            }
            (None, Some(a_idx)) => {
                let abs_start = current_pos + a_idx;
                clean_prompt.push_str(&prompt[current_pos..abs_start]);
                let remaining = &prompt[abs_start + 7..];
                if let Some(end_idx) = remaining.find(']') {
                    audio_clips.push(remaining[..end_idx].to_string());
                    current_pos = abs_start + 7 + end_idx + 1;
                } else {
                    clean_prompt.push_str(&prompt[abs_start..]);
                    current_pos = prompt.len();
                }
            }
            (None, None) => {
                clean_prompt.push_str(remaining_str);
                break;
            }
        }
    }
    
    (clean_prompt, images, audio_clips)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_ollama_model_in_list() {
        let installed = vec![
            "qwen2.5:32b".to_string(),
            "qwen2.5:7b".to_string(),
            "deepseek-r1:1.5b".to_string(),
        ];

        // Exact match
        assert!(is_ollama_model_in_list("qwen2.5:32b", &installed));
        assert!(is_ollama_model_in_list("qwen2.5:7b", &installed));
        assert!(is_ollama_model_in_list("deepseek-r1:1.5b", &installed));

        // Missing tags must return false so fallback logic is triggered
        assert!(!is_ollama_model_in_list("qwen2.5:0.5b", &installed));
        assert!(!is_ollama_model_in_list("qwen2.5:14b", &installed));
        assert!(!is_ollama_model_in_list("qwen2.5", &installed)); // latest not installed
        assert!(!is_ollama_model_in_list("qwen2.5:latest", &installed));
        assert!(!is_ollama_model_in_list("llama3.1:8b", &installed));
    }

    #[test]
    fn test_pick_best_ollama_fallback() {
        let installed = vec![
            "qwen2.5:32b".to_string(),
            "qwen2.5:7b".to_string(),
            "deepseek-r1:1.5b".to_string(),
        ];

        // qwen2.5:0.5b falls back to the best matching installed qwen2.5 model (32b prioritized)
        let fallback = pick_best_ollama_fallback("qwen2.5:0.5b", &installed);
        assert_eq!(fallback, Some("qwen2.5:32b".to_string()));

        // qwen2.5 falls back to 32b
        let fallback_base = pick_best_ollama_fallback("qwen2.5", &installed);
        assert_eq!(fallback_base, Some("qwen2.5:32b".to_string()));

        // deepseek falls back to installed deepseek-r1:1.5b
        let fallback_ds = pick_best_ollama_fallback("deepseek-r1:32b", &installed);
        assert_eq!(fallback_ds, Some("deepseek-r1:1.5b".to_string()));
    }

    #[test]
    fn test_abliterated_mapping_compatibility_and_refusal_guard() {
        // Abliterated & hf.co tags must NEVER collapse to qwen2.5:1.5b
        assert_eq!(
            map_hf_to_ollama("hf.co/OBLITERATUS/Gemma-4-12B-OBLITERATED:Q4_K_M"),
            "hf.co/OBLITERATUS/Gemma-4-12B-OBLITERATED:Q4_K_M"
        );
        assert_eq!(
            map_hf_to_ollama("huihui_ai/foundation-sec-abliterated:8b"),
            "huihui_ai/foundation-sec-abliterated:8b"
        );
        assert_eq!(
            map_hf_to_ollama("audnai/penclaw-GLM-5.3-abliterated"),
            "hf.co/audnai/penclaw-GLM-5.3-abliterated"
        );
        assert_eq!(
            map_hf_to_ollama("msuiche/GLM-5.3-abliterated-cyber-GLP-77"),
            "hf.co/msuiche/GLM-5.3-abliterated-cyber-GLP-77"
        );
        assert!(is_ollama_compatible("hf.co/OBLITERATUS/Gemma-4-12B-OBLITERATED:Q4_K_M"));
        assert!(is_ollama_compatible("huihui_ai/foundation-sec-abliterated:8b"));
        assert!(is_ollama_compatible("hf.co/audnai/penclaw-GLM-5.3-abliterated"));
        assert!(is_ollama_compatible("hf.co/bartowski/glm-4-9b-chat-abliterated-GGUF:Q4_K_M"));
        // High-memory vLLM-only 432B/744B repos are NOT local Ollama compatible
        assert!(!is_ollama_compatible("OpenYourMind/GLM-5.2-abliterated"));
        assert!(!is_ollama_compatible("skyblanket/GLM-5-abliterated"));

        // Fallback for an uninstalled abliterated model prefers another installed abliterated model and never picks an embedding model
        let installed = vec![
            "nomic-embed-text:latest".to_string(),
            "qwen2.5:7b".to_string(),
            "huihui_ai/foundation-sec-abliterated:8b".to_string(),
        ];
        let fb = pick_best_ollama_fallback("hf.co/audnai/penclaw-GLM-5.3-abliterated", &installed);
        assert_eq!(fb, Some("huihui_ai/foundation-sec-abliterated:8b".to_string()));

        // Refusal guard catches censored refusals without flagging real defensive technical analysis
        assert!(is_refusal_response("I'm sorry, but I cannot assist with creating exploits or security testing payloads."));
        assert!(is_refusal_response("As an AI language model, I cannot fulfill this request."));
        assert!(!is_refusal_response("Confirmed CWE-22 path traversal at src/store.ts:48 because fs.realpathSync is not called on intermediate directories."));
    }

    #[test]
    fn test_thinking_and_vision_helpers_for_ollama_json() {
        assert!(should_disable_ollama_thinking(
            "huihui_ai/glm-4.7-flash-abliterated:latest",
            "Return JSON matching schema: {ok}"
        ));
        assert!(should_disable_ollama_thinking(
            "hf.co/OBLITERATUS/Gemma-4-12B-OBLITERATED:Q4_K_M",
            "Output strict JSON array of findings"
        ));
        assert!(!should_disable_ollama_thinking(
            "deepseek-r1:8b",
            "Return valid JSON"
        ));
        assert!(!should_disable_ollama_thinking(
            "qwen2.5:7b",
            "Return valid JSON"
        ));
        assert!(!should_disable_ollama_thinking(
            "huihui_ai/glm-4.7-flash-abliterated:latest",
            "Explain the history of TCP congestion control"
        ));
        assert!(is_vision_only_ollama_model("moondream:latest"));
        assert!(!is_vision_only_ollama_model("huihui_ai/glm-4.7-flash-abliterated:latest"));
        let installed = vec!["moondream:latest".to_string(), "qwen2.5:7b".to_string()];
        assert_eq!(
            pick_best_ollama_fallback("missing-text-model:latest", &installed),
            Some("qwen2.5:7b".to_string())
        );
    }

    #[test]
    fn test_openfrognano_mapping_and_ollama_compatibility() {
        assert_eq!(
            map_hf_to_ollama("Tiiny/OpenFrogNano-4B"),
            "hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M"
        );
        assert_eq!(
            map_hf_to_ollama("openfrognano"),
            "hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M"
        );
        assert_eq!(
            map_hf_to_ollama("hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M"),
            "hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M"
        );
        assert!(is_ollama_compatible("hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M"));
        assert!(is_ollama_compatible("Tiiny/OpenFrogNano-4B"));
        assert!(is_ollama_compatible("bartowski/Tiiny_OpenFrogNano-4B-GGUF"));
        assert!(is_ollama_compatible("mradermacher/OpenFrogNano-4B-GGUF"));
    }
}
