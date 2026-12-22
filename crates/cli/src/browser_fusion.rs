//! Multi-model consensus and fusion arbitration for autonomous browser operations.
//!
//! Synthesizes decisions from specialized models:
//! - Fast NLP DOM Specialist (`qwen2.5:7b` / `qwen2.5:14b`): Set-of-Mark parsing and quick DOM action proposal.
//! - Vision Specialist (`qwen2.5-vl` / `llama3.2-vision`): Visual layout grounding and screenshot verification.
//! - Deep Reasoning Arbiter (`deepseek-r1:7b` / `deepseek-r1:1.5b` or `qwen2.5:32b`): Multi-step planning and discrepancy resolution.

use modelfusion_core::browser::BrowserAction;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Category of model specialist participating in browser fusion.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum SpecialistType {
    DomSpecialist,
    VisionSpecialist,
    PlanningSpecialist,
}

/// A proposed action submitted by a specialist model.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BrowserActionProposal {
    pub model: String,
    pub specialist: SpecialistType,
    pub action: BrowserAction,
    pub rationale: String,
    pub confidence: f64,
}

/// Type of consensus reached by the browser fusion arbiter.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum ConsensusType {
    /// Only one specialist submitted an action.
    SingleBypass,
    /// All participating specialists proposed equivalent actions.
    Unanimous,
    /// Clear high-confidence winner among conflicting proposals.
    DominantWinner,
    /// DeepSeek-R1 synthesized consensus resolution across conflicting signals.
    ArbiterSynthesized,
    /// Fallback to highest confidence candidate when synthesis is unreachable.
    FallbackHighestConfidence,
}

/// The final arbitration decision for a browser operation step.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct BrowserArbitrationDecision {
    pub selected_action: BrowserAction,
    pub consensus: ConsensusType,
    pub confidence: f64,
    pub reasoning: String,
    pub participating_models: Vec<String>,
}

/// Browser Fusion Arbiter coordinating multi-model consensus for web navigation.
#[derive(Clone)]
pub struct BrowserFusionArbiter {
    pub endpoint: String,
    pub dom_model: String,
    pub vision_model: String,
    pub reasoning_model: String,
    pub timeout_secs: u64,
}

impl Default for BrowserFusionArbiter {
    fn default() -> Self {
        let endpoint = std::env::var("LOCAL_OLLAMA_ENDPOINT")
            .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
        Self {
            endpoint,
            dom_model: "qwen2.5:7b".to_string(),
            vision_model: "qwen2.5-vl".to_string(),
            reasoning_model: "deepseek-r1:7b".to_string(),
            timeout_secs: 20,
        }
    }
}

impl BrowserFusionArbiter {
    pub fn new(
        endpoint: impl Into<String>,
        dom_model: impl Into<String>,
        vision_model: impl Into<String>,
        reasoning_model: impl Into<String>,
        timeout_secs: u64,
    ) -> Self {
        Self {
            endpoint: endpoint.into(),
            dom_model: dom_model.into(),
            vision_model: vision_model.into(),
            reasoning_model: reasoning_model.into(),
            timeout_secs,
        }
    }

    /// Arbitrates between candidate browser actions using deterministic consensus gates or DeepSeek-R1.
    pub fn arbitrate(
        &self,
        goal: &str,
        page_context: &str,
        proposals: &[BrowserActionProposal],
    ) -> BrowserArbitrationDecision {
        if proposals.is_empty() {
            return BrowserArbitrationDecision {
                selected_action: BrowserAction::GetCleanDom { max_chars: Some(10_000) },
                consensus: ConsensusType::FallbackHighestConfidence,
                confidence: 0.1,
                reasoning: "No action proposals provided; defaulted to refreshing DOM.".to_string(),
                participating_models: Vec::new(),
            };
        }

        let participating_models: Vec<String> = proposals.iter().map(|p| p.model.clone()).collect();

        // Gate 1: Single Candidate Bypass
        if proposals.len() == 1 {
            let single = &proposals[0];
            return BrowserArbitrationDecision {
                selected_action: single.action.clone(),
                consensus: ConsensusType::SingleBypass,
                confidence: single.confidence,
                reasoning: format!("Single proposal from '{}'; bypassed arbitration.", single.model),
                participating_models,
            };
        }

        // Gate 2: Unanimous Action Check
        let first_action = &proposals[0].action;
        let is_unanimous = proposals.iter().all(|p| &p.action == first_action);
        if is_unanimous {
            let avg_conf = proposals.iter().map(|p| p.confidence).sum::<f64>() / (proposals.len() as f64);
            return BrowserArbitrationDecision {
                selected_action: first_action.clone(),
                consensus: ConsensusType::Unanimous,
                confidence: avg_conf,
                reasoning: format!(
                    "Unanimous agreement across all {} specialists on proposed action.",
                    proposals.len()
                ),
                participating_models,
            };
        }

        // Gate 3: Clear Dominant Winner (confidence >= 0.85 and at least 0.35 higher than next best)
        let mut sorted = proposals.to_vec();
        sorted.sort_by(|a, b| b.confidence.partial_cmp(&a.confidence).unwrap_or(std::cmp::Ordering::Equal));
        if sorted[0].confidence >= 0.85 && (sorted[0].confidence - sorted[1].confidence) >= 0.35 {
            let best = &sorted[0];
            return BrowserArbitrationDecision {
                selected_action: best.action.clone(),
                consensus: ConsensusType::DominantWinner,
                confidence: best.confidence,
                reasoning: format!(
                    "Dominant proposal from '{}' (confidence: {:.2} vs {:.2}). Rationale: {}",
                    best.model, best.confidence, sorted[1].confidence, best.rationale
                ),
                participating_models,
            };
        }

        // Gate 4: DeepSeek-R1 / Qwen 2.5 32B Multi-Modal Reasoning Synthesis
        match self.invoke_reasoning_arbiter(goal, page_context, proposals) {
            Ok(decision) => decision,
            Err(err) => {
                let best = &sorted[0];
                BrowserArbitrationDecision {
                    selected_action: best.action.clone(),
                    consensus: ConsensusType::FallbackHighestConfidence,
                    confidence: best.confidence * 0.8,
                    reasoning: format!(
                        "Reasoning arbitration failed ({}). Fell back to highest-confidence proposal from '{}': {}",
                        err, best.model, best.rationale
                    ),
                    participating_models,
                }
            }
        }
    }

    /// Invokes the DeepSeek-R1 reasoning model to analyze specialist discrepancies and choose the optimal action.
    fn invoke_reasoning_arbiter(
        &self,
        goal: &str,
        page_context: &str,
        proposals: &[BrowserActionProposal],
    ) -> Result<BrowserArbitrationDecision, String> {
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(self.timeout_secs))
            .build()
            .map_err(|e| format!("HTTP client build failed: {}", e))?;

        let prompt = Self::build_arbitration_prompt(goal, page_context, proposals);
        let url = format!("{}/api/generate", self.endpoint.trim_end_matches('/'));

        let body = serde_json::json!({
            "model": self.reasoning_model,
            "prompt": prompt,
            "stream": false,
            "options": {
                "temperature": 0.2,
                "top_p": 0.95
            }
        });

        let resp = client
            .post(&url)
            .json(&body)
            .send()
            .map_err(|e| format!("Request to Ollama arbiter failed: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!("Arbiter model returned HTTP status {}", resp.status()));
        }

        let json_val: serde_json::Value = resp
            .json()
            .map_err(|e| format!("Invalid JSON response from arbiter: {}", e))?;

        let raw_response = json_val
            .get("response")
            .and_then(|v| v.as_str())
            .ok_or_else(|| "Missing 'response' in arbiter output".to_string())?;

        let (think, selected_action) = Self::extract_think_and_action(raw_response, proposals)?;

        let participating_models: Vec<String> = proposals.iter().map(|p| p.model.clone()).collect();

        Ok(BrowserArbitrationDecision {
            selected_action,
            consensus: ConsensusType::ArbiterSynthesized,
            confidence: 0.92,
            reasoning: think,
            participating_models,
        })
    }

    /// Constructs the synthesis prompt for the reasoning arbiter.
    pub fn build_arbitration_prompt(
        goal: &str,
        page_context: &str,
        proposals: &[BrowserActionProposal],
    ) -> String {
        let mut prompt = String::new();
        prompt.push_str("You are an expert autonomous web agent arbiter.\n");
        prompt.push_str("A browser task is in progress, and specialized models have submitted differing proposed actions.\n\n");
        prompt.push_str(&format!("### USER GOAL:\n{}\n\n", goal));
        prompt.push_str(&format!("### CURRENT PAGE CONTEXT:\n{}\n\n", page_context));
        prompt.push_str("### SPECIALIST PROPOSALS:\n");

        for (i, p) in proposals.iter().enumerate() {
            let spec_name = match p.specialist {
                SpecialistType::DomSpecialist => "DOM Specialist",
                SpecialistType::VisionSpecialist => "Vision Specialist",
                SpecialistType::PlanningSpecialist => "Planning Specialist",
            };
            prompt.push_str(&format!(
                "Proposal {} (Model: {}, Role: {}, Confidence: {:.2}):\n- Action: {:?}\n- Rationale: {}\n\n",
                i + 1, p.model, spec_name, p.confidence, p.action, p.rationale
            ));
        }

        prompt.push_str(
            "Analyze the proposals against the current page state and overall goal.\n\
             Inside <think>...</think> tags, explain which proposal is safest and most effective, or formulate the optimal action.\n\
             Then output the selected proposal number as 'SELECT: <number>' or provide the JSON action inside ```json ... ```.\n"
        );

        prompt
    }

    /// Parses `<think>` reasoning and identifies the chosen action.
    pub fn extract_think_and_action(
        raw: &str,
        proposals: &[BrowserActionProposal],
    ) -> Result<(String, BrowserAction), String> {
        let reasoning = if let Some(start_idx) = raw.find("<think>") {
            if let Some(end_idx) = raw.find("</think>") {
                raw[start_idx + 7..end_idx].trim().to_string()
            } else {
                raw[start_idx + 7..].trim().to_string()
            }
        } else {
            "Consensus synthesized by DeepSeek-R1.".to_string()
        };

        // Check for "SELECT: <N>"
        if let Some(pos) = raw.find("SELECT:") {
            let rest = raw[pos + 7..].trim();
            let num_str: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            if let Ok(idx) = num_str.parse::<usize>() {
                if idx >= 1 && idx <= proposals.len() {
                    return Ok((reasoning, proposals[idx - 1].action.clone()));
                }
            }
        }

        // Check for JSON action fence
        if let Some(start_fence) = raw.find("```json") {
            let after = &raw[start_fence + 7..];
            if let Some(end_fence) = after.find("```") {
                let json_str = after[..end_fence].trim();
                if let Ok(parsed_action) = serde_json::from_str::<BrowserAction>(json_str) {
                    return Ok((reasoning, parsed_action));
                }
            }
        }

        // Fallback: choose highest confidence proposal
        if let Some(best) = proposals.iter().max_by(|a, b| a.confidence.partial_cmp(&b.confidence).unwrap()) {
            Ok((reasoning, best.action.clone()))
        } else {
            Err("Failed to resolve action from arbiter response".to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use modelfusion_core::browser::ElementTarget;

    #[test]
    fn test_single_proposal_bypass() {
        let arbiter = BrowserFusionArbiter::default();
        let proposals = vec![BrowserActionProposal {
            model: "qwen2.5:7b".to_string(),
            specialist: SpecialistType::DomSpecialist,
            action: BrowserAction::Click {
                target: ElementTarget::ByMark(1),
            },
            rationale: "Target is the search button".to_string(),
            confidence: 0.95,
        }];

        let decision = arbiter.arbitrate("Search models", "Page with search button", &proposals);
        assert_eq!(decision.consensus, ConsensusType::SingleBypass);
        assert_eq!(decision.selected_action, proposals[0].action);
    }

    #[test]
    fn test_unanimous_consensus_gate() {
        let arbiter = BrowserFusionArbiter::default();
        let action = BrowserAction::Navigate {
            url: "https://huggingface.co".to_string(),
        };
        let proposals = vec![
            BrowserActionProposal {
                model: "qwen2.5:7b".to_string(),
                specialist: SpecialistType::DomSpecialist,
                action: action.clone(),
                rationale: "Go to homepage".to_string(),
                confidence: 0.88,
            },
            BrowserActionProposal {
                model: "qwen2.5-vl".to_string(),
                specialist: SpecialistType::VisionSpecialist,
                action: action.clone(),
                rationale: "Homepage navigation required".to_string(),
                confidence: 0.92,
            },
        ];

        let decision = arbiter.arbitrate("Visit HuggingFace", "Blank tab", &proposals);
        assert_eq!(decision.consensus, ConsensusType::Unanimous);
        assert_eq!(decision.selected_action, action);
    }

    #[test]
    fn test_dominant_winner_gate() {
        let arbiter = BrowserFusionArbiter::default();
        let winning_action = BrowserAction::Click {
            target: ElementTarget::BySelector("#login-button".to_string()),
        };
        let proposals = vec![
            BrowserActionProposal {
                model: "qwen2.5:7b".to_string(),
                specialist: SpecialistType::DomSpecialist,
                action: winning_action.clone(),
                rationale: "Clear login button selector in DOM".to_string(),
                confidence: 0.95,
            },
            BrowserActionProposal {
                model: "qwen2.5-vl".to_string(),
                specialist: SpecialistType::VisionSpecialist,
                action: BrowserAction::Scroll {
                    direction: "down".to_string(),
                    amount: Some(300),
                },
                rationale: "Visual ambiguity".to_string(),
                confidence: 0.40,
            },
        ];

        let decision = arbiter.arbitrate("Login", "Page with login button", &proposals);
        assert_eq!(decision.consensus, ConsensusType::DominantWinner);
        assert_eq!(decision.selected_action, winning_action);
    }

    #[test]
    fn test_extract_think_and_action() {
        let raw = "<think>\nDOM Specialist identified correct button, vision model was uncertain.\n</think>\n\nSELECT: 1";
        let proposals = vec![BrowserActionProposal {
            model: "qwen2.5:7b".to_string(),
            specialist: SpecialistType::DomSpecialist,
            action: BrowserAction::Click {
                target: ElementTarget::ByMark(5),
            },
            rationale: "Search button".to_string(),
            confidence: 0.85,
        }];

        let (think, action) = BrowserFusionArbiter::extract_think_and_action(raw, &proposals).unwrap();
        assert!(think.contains("DOM Specialist identified correct button"));
        assert_eq!(action, proposals[0].action);
    }

    #[test]
    fn test_find_browser_launcher_bat() {
        let bat = find_browser_launcher_bat();
        assert!(bat.is_some(), "Should locate hugos-browser.bat");
        let bat = bat.unwrap();
        assert!(
            !bat.to_string_lossy().starts_with(r"\\?\"),
            "Launcher path must not contain \\?\\ prefix for cmd.exe compatibility"
        );
    }

    #[test]
    fn test_find_system_chromium() {
        let chromium = find_system_chromium();
        assert!(chromium.is_some(), "Should locate at least one Chromium or Edge browser on Windows");
        let path = chromium.unwrap();
        assert!(path.is_file(), "Found chromium executable must be a valid file");
    }

    #[test]
    fn test_is_genuine_browser_window_filters_non_browser_windows() {
        assert!(is_genuine_browser_window(
            "HugOS Browser | ModelFusion",
            "Chrome_WidgetWin_1"
        ));
        assert!(is_genuine_browser_window(
            "HugOS Browser | ModelFusion",
            ""
        ));
        assert!(is_genuine_browser_window(
            "HugOS Browser - Chromium",
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_genuine_browser_window(
            "HugOS Browser | ModelFusion - Debug",
            ""
        ));
        assert!(!is_genuine_browser_window(
            "Starting HugOS Browser...",
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_genuine_browser_window(
            "HugOS Browser - Visual Studio Code",
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_genuine_browser_window(
            "browser_fusion.rs - HugOS IDE",
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_genuine_browser_window(
            "HugOS Browser - Code.exe",
            "Chrome_WidgetWin_1"
        ));
        assert!(!is_genuine_browser_window(
            "HugOS Browser",
            "CabinetWClass"
        ));
        assert!(!is_genuine_browser_window(
            "HugOS Browser | ModelFusion",
            "CASCADIA_HOSTING_WINDOW_CLASS"
        ));
    }
}

/// Helper to strip verbatim extended-length UNC prefix (`\\?\`) returned by `canonicalize()` on Windows.
/// Windows `cmd.exe` fails with "The system cannot find the path specified" when invoked with `\\?\` paths.
fn strip_verbatim_prefix(p: std::path::PathBuf) -> std::path::PathBuf {
    let s = p.to_string_lossy();
    if let Some(stripped) = s.strip_prefix(r"\\?\") {
        std::path::PathBuf::from(stripped)
    } else {
        p
    }
}

/// Locates the `hugos-browser.bat` script across workspace, repository, and installation paths.
pub fn find_browser_launcher_bat() -> Option<std::path::PathBuf> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();

    // 1. Check relative to current executable
    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(dir) = exe_path.parent() {
            candidates.push(dir.join("hugos-browser.bat"));
            candidates.push(dir.join("Chromium-win32-x64").join("hugos-browser.bat"));
            candidates.push(dir.join("..").join("Chromium-win32-x64").join("hugos-browser.bat"));
            candidates.push(dir.join("..").join("browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
            candidates.push(dir.join("..").join("..").join("browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
            candidates.push(dir.join("..").join("..").join("..").join("browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
        }
    }

    // 2. Check current working directory
    candidates.push(std::path::PathBuf::from("hugos-browser.bat"));
    candidates.push(std::path::PathBuf::from("Chromium-win32-x64/hugos-browser.bat"));
    candidates.push(std::path::PathBuf::from("browser/Chromium-win32-x64/hugos-browser.bat"));

    // 3. Check installed production locations
    if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
        let base = std::path::PathBuf::from(&local_app_data);
        candidates.push(base.join("HugOS Browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
        candidates.push(base.join("Programs").join("HugOS Browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
        candidates.push(base.join("ModelFusion").join("browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
    }

    if let Ok(prog_files) = std::env::var("ProgramFiles") {
        let base = std::path::PathBuf::from(&prog_files);
        candidates.push(base.join("HugOS Browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
        candidates.push(base.join("ModelFusion").join("browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
    }

    if let Ok(prog_files_x86) = std::env::var("ProgramFiles(x86)") {
        let base = std::path::PathBuf::from(&prog_files_x86);
        candidates.push(base.join("HugOS Browser").join("Chromium-win32-x64").join("hugos-browser.bat"));
    }

    // 4. Check known development roots
    candidates.push(std::path::PathBuf::from(r"D:\harfile\ModelFusion\browser\Chromium-win32-x64\hugos-browser.bat"));
    candidates.push(std::path::PathBuf::from(r"C:\harfile\ModelFusion\browser\Chromium-win32-x64\hugos-browser.bat"));
    candidates.push(std::path::PathBuf::from(r"C:\harfile\browser\Chromium-win32-x64\hugos-browser.bat"));

    for cand in candidates {
        if cand.is_file() {
            return Some(strip_verbatim_prefix(cand.canonicalize().unwrap_or(cand)));
        }
    }

    None
}

/// Locates a Chromium-compatible browser executable (Google Chrome, Microsoft Edge, Brave, Chromium)
/// across standard Windows installation paths and PATH environment.
pub fn find_system_chromium() -> Option<std::path::PathBuf> {
    let mut candidates: Vec<std::path::PathBuf> = Vec::new();

    // 1. Bundled HugOS Chromium in LOCALAPPDATA
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        let base = std::path::PathBuf::from(&local_app);
        candidates.push(base.join("HugOS Browser").join("Chromium-win32-x64").join("chrome.exe"));
        candidates.push(base.join("HugOS Browser").join("Chromium-win32-x64").join("chromium.exe"));
    }

    // 2. Google Chrome
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(std::path::PathBuf::from(&pf).join(r"Google\Chrome\Application\chrome.exe"));
    }
    if let Ok(pf_x86) = std::env::var("ProgramFiles(x86)") {
        candidates.push(std::path::PathBuf::from(&pf_x86).join(r"Google\Chrome\Application\chrome.exe"));
    }
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        candidates.push(std::path::PathBuf::from(&local_app).join(r"Google\Chrome\Application\chrome.exe"));
    }

    // 3. Microsoft Edge (Present on 100% of modern Windows 10/11 machines)
    if let Ok(pf_x86) = std::env::var("ProgramFiles(x86)") {
        candidates.push(std::path::PathBuf::from(&pf_x86).join(r"Microsoft\Edge\Application\msedge.exe"));
    }
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(std::path::PathBuf::from(&pf).join(r"Microsoft\Edge\Application\msedge.exe"));
    }
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        candidates.push(std::path::PathBuf::from(&local_app).join(r"Microsoft\Edge\Application\msedge.exe"));
    }

    // 4. Brave / Vivaldi
    if let Ok(pf) = std::env::var("ProgramFiles") {
        candidates.push(std::path::PathBuf::from(&pf).join(r"BraveSoftware\Brave-Browser\Application\brave.exe"));
    }
    if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
        candidates.push(std::path::PathBuf::from(&local_app).join(r"BraveSoftware\Brave-Browser\Application\brave.exe"));
    }

    // 5. Search PATH
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            for bin in &["chrome.exe", "msedge.exe", "chromium.exe", "brave.exe"] {
                let candidate = dir.join(bin);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }

    for cand in candidates {
        if cand.is_file() {
            return Some(cand);
        }
    }

    None
}

/// Spawns the HugOS Intelligent Chromium Browser with optional startup URL (`shell = false`).
/// Launches the direct native Chromium/Chrome/Edge binary via `find_system_chromium()` or
/// `modelfusion_core::browser::hackerone_cdp::discover_chromium_binary()` with remote debugging
/// port 9222, `CREATE_NO_WINDOW`, and `Stdio::null()` (never invokes `wscript.exe` or `cmd /c`).
pub fn launch_hugos_browser(url: Option<&str>) -> Result<(), String> {
    let start_url = url.unwrap_or("http://localhost:5000/index.html");

    if let Some(chrome_bin) = find_system_chromium()
        .or_else(modelfusion_core::browser::hackerone_cdp::discover_chromium_binary)
    {
        let bin_name = chrome_bin.file_name().and_then(|n| n.to_str()).unwrap_or("chromium");
        println!("🚀 [BROWSER] Spawning HugOS Browser Engine via native executable ({}): {}", bin_name, chrome_bin.display());

        let user_data_dir = if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            std::path::PathBuf::from(local_app).join("HugOS Browser").join("User Data")
        } else {
            std::path::PathBuf::from(".hugos_browser_profile")
        };
        let _ = std::fs::create_dir_all(&user_data_dir);

        println!("   Remote Debugging Port: 9222");
        println!("   User Data Dir: {}", user_data_dir.display());
        println!("   Startup URL: {}", start_url);

        let mut cmd = std::process::Command::new(&chrome_bin);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        cmd.arg(format!("--app={}", start_url))
           .arg("--app-id=HugOS.Browser.Engine")
           .arg("--remote-debugging-port=9222")
           .arg("--remote-allow-origins=*")
           .arg(format!("--user-data-dir={}", user_data_dir.display()))
           .arg("--disable-backgrounding-occluded-windows")
           .arg("--no-first-run")
           .arg("--no-default-browser-check")
           .stdin(std::process::Stdio::null())
           .stdout(std::process::Stdio::null())
           .stderr(std::process::Stdio::null());

        // Extension discovery
        let ext_candidates = [
            if let Ok(l) = std::env::var("LOCALAPPDATA") {
                Some(std::path::PathBuf::from(l).join("HugOS Browser").join("extension"))
            } else { None },
            Some(std::path::PathBuf::from("browser/extension")),
            Some(std::path::PathBuf::from(r"D:\harfile\ModelFusion\browser\extension")),
            Some(std::path::PathBuf::from(r"C:\harfile\ModelFusion\browser\extension")),
            Some(std::path::PathBuf::from(r"C:\harfile\browser\extension")),
        ];
        for ext_opt in ext_candidates {
            if let Some(ext) = ext_opt {
                if ext.is_dir() && ext.join("manifest.json").is_file() {
                    cmd.arg(format!("--load-extension={}", ext.display()));
                    break;
                }
            }
        }

        cmd.spawn().map_err(|e| format!("Failed to spawn {}: {}", chrome_bin.display(), e))?;
        return Ok(());
    }

    // Fallback: Default system browser (direct binary launch, shell=false)
    println!("🌐 [BROWSER] Spawning default system browser on {}", start_url);
    #[cfg(windows)]
    {
        let mut cmd = std::process::Command::new("rundll32.exe");
        cmd.args(["url.dll,FileProtocolHandler", start_url])
           .stdin(std::process::Stdio::null())
           .stdout(std::process::Stdio::null())
           .stderr(std::process::Stdio::null());
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        cmd.spawn().map_err(|e| format!("Failed to spawn default system browser: {}", e))?;
    }
    #[cfg(not(windows))]
    {
        std::process::Command::new("xdg-open")
            .arg(start_url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|e| format!("Failed to spawn xdg-open: {}", e))?;
    }

    Ok(())
}

#[cfg(windows)]
mod win32_focus {
    use std::ffi::c_void;

    type HWND = isize;
    type HDESK = *mut c_void;
    type BOOL = i32;
    type UINT = u32;
    type LPARAM = isize;
    type WPARAM = usize;
    type WNDENUMPROC = unsafe extern "system" fn(HWND, LPARAM) -> BOOL;

    const SW_SHOW: i32 = 5;
    const SW_RESTORE: i32 = 9;
    const HWND_TOPMOST: HWND = -1;
    const HWND_NOTOPMOST: HWND = -2;
    const SWP_NOSIZE: UINT = 0x0001;
    const SWP_NOMOVE: UINT = 0x0002;
    const SWP_SHOWWINDOW: UINT = 0x0040;
    const WM_CLOSE: UINT = 0x0010;

    #[link(name = "user32")]
    extern "system" {
        fn OpenDesktopW(lpszDesktop: *const u16, dwFlags: u32, fInherit: BOOL, dwDesiredAccess: u32) -> HDESK;
        fn CloseDesktop(hDesktop: HDESK) -> BOOL;
        fn EnumDesktopWindows(hDesktop: HDESK, lpfn: WNDENUMPROC, lParam: LPARAM) -> BOOL;
        fn EnumWindows(lpEnumFunc: WNDENUMPROC, lParam: LPARAM) -> BOOL;
        fn IsWindowVisible(hWnd: HWND) -> BOOL;
        fn IsIconic(hWnd: HWND) -> BOOL;
        fn GetWindowTextLengthW(hWnd: HWND) -> i32;
        fn GetWindowTextW(hWnd: HWND, lpString: *mut u16, nMaxCount: i32) -> i32;
        fn GetClassNameW(hWnd: HWND, lpClassName: *mut u16, nMaxCount: i32) -> i32;
        fn ShowWindow(hWnd: HWND, nCmdShow: i32) -> BOOL;
        fn SetWindowPos(hWnd: HWND, hWndInsertAfter: HWND, X: i32, Y: i32, cx: i32, cy: i32, uFlags: UINT) -> BOOL;
        fn SetForegroundWindow(hWnd: HWND) -> BOOL;
        fn BringWindowToTop(hWnd: HWND) -> BOOL;
        fn SwitchToThisWindow(hWnd: HWND, fAltTab: BOOL);
        fn PostMessageW(hWnd: HWND, Msg: UINT, wParam: WPARAM, lParam: LPARAM) -> BOOL;
    }

    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let vis = IsWindowVisible(hwnd) != 0;
        let iconic = IsIconic(hwnd) != 0;
        if vis || iconic {
            let len = GetWindowTextLengthW(hwnd);
            if len > 0 {
                let mut buf = vec![0u16; (len + 1) as usize];
                let copied = GetWindowTextW(hwnd, buf.as_mut_ptr(), len + 1);
                if copied > 0 {
                    let title = String::from_utf16_lossy(&buf[..copied as usize]);
                    let list = &mut *(lparam as *mut Vec<(HWND, bool, String)>);
                    list.push((hwnd, iconic, title));
                }
            }
        }
        1
    }

    pub fn enumerate_windows() -> Vec<(HWND, bool, String)> {
        let mut out: Vec<(HWND, bool, String)> = Vec::new();
        unsafe {
            let default_name: [u16; 8] = [b'D' as u16, b'e' as u16, b'f' as u16, b'a' as u16, b'u' as u16, b'l' as u16, b't' as u16, 0];
            let hdesk = OpenDesktopW(default_name.as_ptr(), 0, 0, 0x01FF);
            if !hdesk.is_null() {
                let _ = EnumDesktopWindows(hdesk, enum_cb, &mut out as *mut _ as LPARAM);
                let _ = CloseDesktop(hdesk);
            }
            if out.is_empty() {
                let _ = EnumWindows(enum_cb, &mut out as *mut _ as LPARAM);
            }
        }
        out
    }

    pub fn get_window_class_name(hwnd: HWND) -> String {
        let mut buf = [0u16; 256];
        let copied = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
        if copied > 0 {
            String::from_utf16_lossy(&buf[..copied as usize])
        } else {
            String::new()
        }
    }

    pub fn promote_topmost(hwnd: HWND, iconic: bool) {
        unsafe {
            if iconic {
                let _ = ShowWindow(hwnd, SW_RESTORE);
            } else {
                let _ = ShowWindow(hwnd, SW_SHOW);
            }
            let _ = SetWindowPos(hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            let _ = BringWindowToTop(hwnd);
            SwitchToThisWindow(hwnd, 1);
            let _ = SetForegroundWindow(hwnd);
        }
    }

    pub fn settle_foreground_notopmost(hwnd: HWND) {
        unsafe {
            let _ = BringWindowToTop(hwnd);
            SwitchToThisWindow(hwnd, 1);
            let _ = SetForegroundWindow(hwnd);
            let _ = SetWindowPos(hwnd, HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW);
            let _ = SetForegroundWindow(hwnd);
        }
    }

    pub fn close_window(hwnd: HWND) {
        unsafe {
            let _ = PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }
}

pub fn is_genuine_browser_window(title: &str, class_name: &str) -> bool {
    let t_lower = title.to_ascii_lowercase();
    if t_lower.contains("starting hugos browser")
        || t_lower.contains("visual studio code")
        || t_lower.contains("hugos ide")
        || t_lower.contains("code.exe")
    {
        return false;
    }

    // Reject obvious non-browser host windows (File Explorer, Windows Terminal, CMD, editors)
    if matches!(
        class_name,
        "CabinetWClass"
            | "ExploreWClass"
            | "ConsoleWindowClass"
            | "CASCADIA_HOSTING_WINDOW_CLASS"
            | "Notepad"
            | "AutoHotkeyGUI"
    ) {
        return false;
    }

    let is_chromium_class = class_name == "Chrome_WidgetWin_1";
    if title.contains("HugOS Browser | ModelFusion") {
        if class_name.is_empty() {
            return title == "HugOS Browser | ModelFusion";
        }
        return is_chromium_class || class_name == "MozillaWindowClass";
    }

    is_chromium_class
        && (title.contains("HugOS Browser")
            || (title.contains("HugOS") && title.contains("ui/index.html")))
}

pub fn check_browser_window_exists() -> bool {
    #[cfg(windows)]
    {
        for (hwnd, _, title) in win32_focus::enumerate_windows() {
            let class_name = win32_focus::get_window_class_name(hwnd);
            if is_genuine_browser_window(&title, &class_name) {
                return true;
            }
        }
        false
    }
    #[cfg(not(windows))]
    {
        false
    }
}

pub fn focus_browser_and_close_splash(dedup: bool) {
    #[cfg(windows)]
    {
        for step in 0..85 {
            let wins = win32_focus::enumerate_windows();
            let splash_hwnds: Vec<(isize, bool, String)> = wins
                .iter()
                .filter(|(_, _, t)| t.contains("Starting HugOS Browser"))
                .cloned()
                .collect();
            let browser_hwnds: Vec<(isize, bool, String)> = wins
                .iter()
                .filter(|(hwnd, _, t)| {
                    let class_name = win32_focus::get_window_class_name(*hwnd);
                    is_genuine_browser_window(t, &class_name)
                })
                .cloned()
                .collect();

            if step < 18 {
                if let Some((s_hwnd, s_iconic, _)) = splash_hwnds.first() {
                    win32_focus::promote_topmost(*s_hwnd, *s_iconic);
                }
            } else if !browser_hwnds.is_empty() {
                let fully_titled = browser_hwnds.iter().any(|(_, _, t)| t.contains("HugOS Browser | ModelFusion"));
                if fully_titled || step >= 32 {
                    let target = browser_hwnds
                        .iter()
                        .find(|(_, _, t)| t.contains("HugOS Browser | ModelFusion"))
                        .unwrap_or(&browser_hwnds[0]);

                    win32_focus::promote_topmost(target.0, target.1);

                    for (s_hwnd, _, _) in &splash_hwnds {
                        win32_focus::close_window(*s_hwnd);
                    }

                    if dedup && browser_hwnds.len() > 1 {
                        for (b_hwnd, _, _) in &browser_hwnds {
                            if *b_hwnd != target.0 {
                                win32_focus::close_window(*b_hwnd);
                            }
                        }
                    }

                    std::thread::sleep(std::time::Duration::from_millis(220));
                    win32_focus::promote_topmost(target.0, false);
                    std::thread::sleep(std::time::Duration::from_millis(60));
                    win32_focus::settle_foreground_notopmost(target.0);
                    return;
                } else if let Some((s_hwnd, s_iconic, _)) = splash_hwnds.first() {
                    win32_focus::promote_topmost(*s_hwnd, *s_iconic);
                }
            }

            std::thread::sleep(std::time::Duration::from_millis(45));
        }
    }
}

pub fn focus_ide_and_close_splash() {
    #[cfg(windows)]
    {
        for step in 0..95 {
            let wins = win32_focus::enumerate_windows();
            let splash_hwnds: Vec<(isize, bool, String)> = wins
                .iter()
                .filter(|(_, _, t)| t.contains("Starting HugOS IDE"))
                .cloned()
                .collect();
            let ide_hwnds: Vec<(isize, bool, String)> = wins
                .iter()
                .filter(|(_, _, t)| {
                    (t.ends_with("HugOS IDE") || t.contains("- HugOS IDE"))
                        && !t.contains("Starting HugOS IDE")
                })
                .cloned()
                .collect();

            if step < 22 {
                if let Some((s_hwnd, s_iconic, _)) = splash_hwnds.first() {
                    win32_focus::promote_topmost(*s_hwnd, *s_iconic);
                }
            } else if !ide_hwnds.is_empty() {
                let fully_loaded = ide_hwnds.iter().any(|(_, _, t)| t.contains("- HugOS IDE"));
                if fully_loaded || step >= 42 {
                    let target = ide_hwnds
                        .iter()
                        .find(|(_, _, t)| t.contains("- HugOS IDE"))
                        .unwrap_or(&ide_hwnds[0]);

                    win32_focus::promote_topmost(target.0, target.1);

                    for (s_hwnd, _, _) in &splash_hwnds {
                        win32_focus::close_window(*s_hwnd);
                    }

                    std::thread::sleep(std::time::Duration::from_millis(240));
                    win32_focus::promote_topmost(target.0, false);
                    std::thread::sleep(std::time::Duration::from_millis(60));
                    win32_focus::settle_foreground_notopmost(target.0);
                    return;
                } else if let Some((s_hwnd, s_iconic, _)) = splash_hwnds.first() {
                    win32_focus::promote_topmost(*s_hwnd, *s_iconic);
                }
            }

            std::thread::sleep(std::time::Duration::from_millis(45));
        }
    }
}


