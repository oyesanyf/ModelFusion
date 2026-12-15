//! Vision-Language grounding engine for locating UI elements from screenshots.
//!
//! Integrates multimodal vision models (e.g. `qwen2.5-vl`, `llama3.2-vision`, OpenVINO VLM)
//! with browser viewport coordinates to pinpoint visual interactive targets without relying
//! solely on DOM trees or text selectors.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Normalized bounding box coordinates for a visual element.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GroundingBox {
    /// Minimum y coordinate (normalized 0.0 to 1.0 or 0 to 1000).
    pub ymin: f32,
    /// Minimum x coordinate.
    pub xmin: f32,
    /// Maximum y coordinate.
    pub ymax: f32,
    /// Maximum x coordinate.
    pub xmax: f32,
    /// Detected label or semantic target description.
    pub label: String,
    /// Detection confidence score (0.0 to 1.0).
    pub confidence: f32,
}

impl GroundingBox {
    /// Computes absolute viewport pixel coordinates `(x, y)` at the center of the bounding box.
    pub fn center_pixel(&self, viewport_width: u32, viewport_height: u32) -> (f64, f64) {
        // Normalize coordinates to 0.0 - 1.0 if they are in 0 - 1000 scale
        let (y0, x0, y1, x1) = if self.ymax > 1.0 || self.xmax > 1.0 {
            (self.ymin / 1000.0, self.xmin / 1000.0, self.ymax / 1000.0, self.xmax / 1000.0)
        } else {
            (self.ymin, self.xmin, self.ymax, self.xmax)
        };

        let center_x = ((x0 + x1) / 2.0) as f64 * (viewport_width as f64);
        let center_y = ((y0 + y1) / 2.0) as f64 * (viewport_height as f64);

        (center_x.round(), center_y.round())
    }
}

/// The result of visual element grounding.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct GroundingResult {
    /// The original natural language element target query.
    pub target_query: String,
    /// The resolved visual bounding box, if located.
    pub bounding_box: Option<GroundingBox>,
    /// Calculated center pixel coordinates `(x, y)` for clicking.
    pub click_coordinates: Option<(f64, f64)>,
    /// Raw textual response returned by the VLM.
    pub raw_model_response: String,
    /// The vision model utilized for grounding.
    pub model_used: String,
}

/// Result of analyzing an entire HackerOne screenshot with a local vision model.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct VisionPageAnalysis {
    pub model_used: String,
    pub page_summary: String,
    pub visual_challenge_detected: bool,
    pub visual_challenge_reason: Option<String>,
    pub grounded_elements: Vec<GroundingResult>,
    pub recommended_next_action: String,
}

/// Selects the best installed vision model from Ollama `/api/tags` names in priority order:
/// `moondream` (fastest 1B CPU vision model), `qwen2.5-vl` / `qwen2-vl` / `qwen3-vl`,
/// `llama3.2-vision`, `minicpm-v`, `llava`, `bakllava`, `glm-4v`, `gemma-4` (or `vision`).
pub fn select_best_vision_model_from_tags(tags: &[String]) -> Option<String> {
    let lowered: Vec<(String, &String)> = tags
        .iter()
        .map(|t| (t.trim().to_ascii_lowercase(), t))
        .filter(|(l, _)| !l.is_empty())
        .collect();

    if let Some((_, orig)) = lowered.iter().find(|(l, _)| l.contains("moondream")) {
        return Some((*orig).clone());
    }
    for qwen_pat in ["qwen2.5-vl", "qwen2-vl", "qwen3-vl"] {
        if let Some((_, orig)) = lowered.iter().find(|(l, _)| l.contains(qwen_pat)) {
            return Some((*orig).clone());
        }
    }
    if let Some((_, orig)) = lowered.iter().find(|(l, _)| l.contains("llama3.2-vision")) {
        return Some((*orig).clone());
    }
    if let Some((_, orig)) = lowered.iter().find(|(l, _)| l.contains("minicpm-v")) {
        return Some((*orig).clone());
    }
    if let Some((_, orig)) = lowered
        .iter()
        .find(|(l, _)| l.contains("llava") && !l.contains("bakllava"))
    {
        return Some((*orig).clone());
    }
    if let Some((_, orig)) = lowered.iter().find(|(l, _)| l.contains("bakllava")) {
        return Some((*orig).clone());
    }
    if let Some((_, orig)) = lowered.iter().find(|(l, _)| l.contains("glm-4v")) {
        return Some((*orig).clone());
    }
    if let Some((_, orig)) = lowered
        .iter()
        .find(|(l, _)| l.contains("gemma-4") || l.contains("vision"))
    {
        return Some((*orig).clone());
    }
    None
}

/// Resolves the vision model to use: checks `HUGOS_VISION_MODEL` first, then queries
/// `GET {endpoint}/api/tags` (3s timeout) and calls `select_best_vision_model_from_tags`,
/// falling back to `"moondream:latest"`.
pub async fn resolve_installed_vision_model(endpoint: &str) -> String {
    if let Ok(env_model) = std::env::var("HUGOS_VISION_MODEL") {
        let trimmed = env_model.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }

    let tags_url = format!("{}/api/tags", endpoint.trim_end_matches('/'));
    if let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(3))
        .build()
    {
        if let Ok(resp) = client.get(&tags_url).send().await {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    let tags: Vec<String> = json
                        .get("models")
                        .and_then(|v| v.as_array())
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|item| {
                                    item.get("name")
                                        .or_else(|| item.get("model"))
                                        .and_then(|s| s.as_str())
                                        .map(|s| s.to_string())
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    if let Some(best) = select_best_vision_model_from_tags(&tags) {
                        return best;
                    }
                }
            }
        }
    }

    "moondream:latest".to_string()
}

/// Case-insensitive fail-closed guard blocking automated clicks on sensitive/prohibited UI targets.
pub fn is_blocked_vision_click_target(target: &str) -> Option<&'static str> {
    let lower = target.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return Some("Blocked empty vision click target");
    }
    const BLOCKED_TERMS: &[(&str, &str)] = &[
        ("submit", "Blocked target containing 'submit': automated report submission is prohibited (HITL required)"),
        ("captcha", "Blocked target containing 'captcha': CAPTCHA interaction is prohibited (HITL required)"),
        ("turnstile", "Blocked target containing 'turnstile': Cloudflare Turnstile interaction is prohibited (HITL required)"),
        ("verify", "Blocked target containing 'verify': verification click is prohibited (HITL required)"),
        ("human", "Blocked target containing 'human': anti-bot verification click is prohibited (HITL required)"),
        ("checkbox", "Blocked target containing 'checkbox': challenge checkbox click is prohibited (HITL required)"),
        ("login", "Blocked target containing 'login': authentication interaction is prohibited (HITL required)"),
        ("sign in", "Blocked target containing 'sign in': authentication interaction is prohibited (HITL required)"),
        ("signin", "Blocked target containing 'signin': authentication interaction is prohibited (HITL required)"),
        ("2fa", "Blocked target containing '2fa': two-factor authentication interaction is prohibited (HITL required)"),
        ("otp", "Blocked target containing 'otp': one-time password interaction is prohibited (HITL required)"),
        ("delete", "Blocked target containing 'delete': destructive delete click is prohibited (HITL required)"),
        ("close report", "Blocked target containing 'close report': destructive report closure is prohibited (HITL required)"),
    ];
    for (term, reason) in BLOCKED_TERMS {
        if lower.contains(term) {
            return Some(reason);
        }
    }
    None
}

/// Parses vision model output for visual CAPTCHA, Cloudflare Turnstile, 2FA, or Login gates.
pub fn parse_vision_challenge_signal(raw: &str) -> (bool, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (false, None);
    }

    let re_yes = Regex::new(r"(?i)CHALLENGE_VISIBLE\s*:\s*YES\b").unwrap();
    let explicit_yes = re_yes.is_match(trimmed);

    // Strip negated statements (e.g. "No CAPTCHA or login screen visible") so negative
    // descriptions following `CHALLENGE_VISIBLE: NO` do not trigger false positives.
    let re_negated = Regex::new(
        r"(?i)\b(?:no|not|without|none)\s+[^.\n]*(?:turnstile|hcaptcha|recaptcha|captcha|verify you are human|2fa|two[- ]factor|login|sign[- ]?in|challenge|gate)\b[^.\n]*",
    )
    .unwrap();
    let scrubbed = re_negated.replace_all(trimmed, " ").to_ascii_lowercase();

    let mut matched_reason: Option<String> = None;
    if scrubbed.contains("turnstile")
        || scrubbed.contains("verify you are human")
        || scrubbed.contains("checking your browser")
        || (scrubbed.contains("cloudflare") && (scrubbed.contains("challenge") || scrubbed.contains("verify")))
    {
        matched_reason = Some(
            "Vision model detected Cloudflare Turnstile / human verification challenge".to_string(),
        );
    } else if scrubbed.contains("hcaptcha") || scrubbed.contains("h-captcha") {
        matched_reason = Some("Vision model detected hCaptcha challenge".to_string());
    } else if scrubbed.contains("recaptcha") || scrubbed.contains("g-recaptcha") {
        matched_reason = Some("Vision model detected reCAPTCHA challenge".to_string());
    } else if scrubbed.contains("captcha") {
        matched_reason = Some("Vision model detected CAPTCHA challenge".to_string());
    } else if scrubbed.contains("2fa")
        || scrubbed.contains("two-factor")
        || scrubbed.contains("two factor")
        || scrubbed.contains("authenticator")
        || scrubbed.contains("6-digit")
        || scrubbed.contains("verification code")
    {
        matched_reason = Some("Vision model detected 2FA verification prompt".to_string());
    } else if scrubbed.contains("login screen")
        || scrubbed.contains("login page")
        || scrubbed.contains("login form")
        || scrubbed.contains("sign in to hackerone")
        || scrubbed.contains("sign-in")
        || scrubbed.contains("sign in")
        || scrubbed.contains("login")
    {
        matched_reason = Some("Vision model detected Login screen".to_string());
    }

    if explicit_yes {
        return (
            true,
            Some(matched_reason.unwrap_or_else(|| {
                "Vision model reported CHALLENGE_VISIBLE: YES (HITL pause required)".to_string()
            })),
        );
    }

    if let Some(reason) = matched_reason {
        return (true, Some(reason));
    }

    (false, None)
}

/// Vision grounding orchestrator communicating with local Ollama or OpenVINO vision endpoints.
#[derive(Debug, Clone)]
pub struct VisionGroundingEngine {
    pub endpoint: String,
    pub model: String,
    pub timeout_secs: u64,
}

impl Default for VisionGroundingEngine {
    fn default() -> Self {
        let endpoint = std::env::var("LOCAL_OLLAMA_ENDPOINT")
            .unwrap_or_else(|_| "http://127.0.0.1:11434".to_string());
        Self {
            endpoint,
            model: "qwen2.5-vl".to_string(),
            timeout_secs: 20,
        }
    }
}

impl VisionGroundingEngine {
    pub fn new(endpoint: impl Into<String>, model: impl Into<String>, timeout_secs: u64) -> Self {
        Self {
            endpoint: endpoint.into(),
            model: model.into(),
            timeout_secs,
        }
    }

    pub async fn resolve_installed_vision_model(endpoint: &str) -> String {
        resolve_installed_vision_model(endpoint).await
    }

    /// Analyzes a HackerOne viewport screenshot with the configured VLM (`moondream:latest` etc.),
    /// checks for visual CAPTCHA/Turnstile/2FA/Login gates, and optionally grounds a target element.
    pub async fn analyze_hackerone_screenshot(
        &self,
        screenshot_base64: &str,
        url: &str,
        goal_query: Option<&str>,
        viewport_width: u32,
        viewport_height: u32,
    ) -> Result<VisionPageAnalysis, String> {
        let clean_b64 = if let Some(idx) = screenshot_base64.find("base64,") {
            &screenshot_base64[idx + 7..]
        } else {
            screenshot_base64
        };

        let prompt = format!(
            "You are a computer-vision security workflow assistant inspecting a HackerOne browser screenshot for URL: {url}\n\
             1. On the very first line, output EXACTLY `CHALLENGE_VISIBLE: YES` if you see a Cloudflare Turnstile widget, 'Verify you are human', CAPTCHA, hCaptcha, reCAPTCHA, 2FA/OTP prompt, or a Login/Sign-in password screen; otherwise output EXACTLY `CHALLENGE_VISIBLE: NO`.\n\
             2. Briefly summarize the HackerOne page visible (e.g. inbox, program scope, report form, dashboard).\n\
             3. List the main visible interactive tabs, buttons, report rows, scope items, or form fields."
        );

        let request_payload = serde_json::json!({
            "model": self.model,
            "prompt": prompt,
            "images": [clean_b64],
            "stream": false,
            "options": {
                "temperature": 0.1,
                "num_predict": 220
            }
        });

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(self.timeout_secs.max(30)))
            .build()
            .map_err(|e| format!("Failed to create HTTP client for vision analysis: {}", e))?;

        let api_url = format!("{}/api/generate", self.endpoint.trim_end_matches('/'));
        let resp = client
            .post(&api_url)
            .json(&request_payload)
            .send()
            .await
            .map_err(|e| format!("Vision page analysis request failed: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!(
                "Vision page analysis endpoint returned HTTP {}",
                resp.status()
            ));
        }

        let resp_json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Failed to parse vision page analysis JSON: {}", e))?;

        let raw_text = resp_json
            .get("response")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let (visual_challenge_detected, visual_challenge_reason) =
            parse_vision_challenge_signal(&raw_text);

        let mut grounded_elements = Vec::new();
        let mut blocked_reason: Option<&'static str> = None;

        if !visual_challenge_detected {
            if let Some(q) = goal_query.map(str::trim).filter(|s| !s.is_empty()) {
                if let Some(reason) = is_blocked_vision_click_target(q) {
                    blocked_reason = Some(reason);
                } else if let Ok(gr) = self
                    .locate_element(screenshot_base64, q, viewport_width, viewport_height)
                    .await
                {
                    grounded_elements.push(gr);
                }
            }
        }

        let recommended_next_action = if visual_challenge_detected {
            format!(
                "HITL PAUSE: {} — complete manually in the visible browser window.",
                visual_challenge_reason
                    .as_deref()
                    .unwrap_or("Visual challenge/login gate detected")
            )
        } else if let Some(reason) = blocked_reason {
            format!("BLOCKED AUTOMATED TARGET (HITL): {}", reason)
        } else if let Some(first) = grounded_elements.first() {
            if let Some((cx, cy)) = first.click_coordinates {
                format!(
                    "Grounded '{}' at ({}, {}) using {} — ready for safe HITL inspection/click.",
                    first.target_query, cx, cy, self.model
                )
            } else {
                format!(
                    "Target '{}' was not visually located on the current viewport.",
                    first.target_query
                )
            }
        } else {
            "Review HackerOne page summary and proceed with explicit HITL guidance.".to_string()
        };

        Ok(VisionPageAnalysis {
            model_used: self.model.clone(),
            page_summary: raw_text,
            visual_challenge_detected,
            visual_challenge_reason,
            grounded_elements,
            recommended_next_action,
        })
    }

    /// Locates an element within a screenshot base64 image and computes click coordinates.
    pub async fn locate_element(
        &self,
        screenshot_base64: &str,
        query: &str,
        viewport_width: u32,
        viewport_height: u32,
    ) -> Result<GroundingResult, String> {
        let prompt = format!(
            "You are a precise GUI grounding assistant. Locate the following element in the provided screenshot:\n\
             Target: \"{}\"\n\n\
             Return ONLY the normalized bounding box coordinates for the element in 0-1000 scale as JSON:\n\
             {{\"ymin\": <number>, \"xmin\": <number>, \"ymax\": <number>, \"xmax\": <number>}}\n\
             If the element is not visible, return {{\"error\": \"not_found\"}}.",
            query
        );

        let clean_b64 = if let Some(idx) = screenshot_base64.find("base64,") {
            &screenshot_base64[idx + 7..]
        } else {
            screenshot_base64
        };

        let request_payload = serde_json::json!({
            "model": self.model,
            "prompt": prompt,
            "images": [clean_b64],
            "stream": false,
            "options": {
                "temperature": 0.1,
                "top_p": 0.9
            }
        });

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(self.timeout_secs))
            .build()
            .map_err(|e| format!("Failed to create HTTP client for vision grounding: {}", e))?;

        let url = format!("{}/api/generate", self.endpoint.trim_end_matches('/'));

        let resp = client
            .post(&url)
            .json(&request_payload)
            .send()
            .await
            .map_err(|e| format!("Vision model request failed: {}", e))?;

        if !resp.status().is_success() {
            return Err(format!("Vision model endpoint returned HTTP {}", resp.status()));
        }

        let resp_json: serde_json::Value = resp
            .json()
            .await
            .map_err(|e| format!("Failed to parse vision response JSON: {}", e))?;

        let raw_text = resp_json
            .get("response")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();

        let bbox = Self::parse_box_from_response(&raw_text, query);
        let click_coords = bbox.as_ref().map(|b| b.center_pixel(viewport_width, viewport_height));

        Ok(GroundingResult {
            target_query: query.to_string(),
            bounding_box: bbox,
            click_coordinates: click_coords,
            raw_model_response: raw_text,
            model_used: self.model.clone(),
        })
    }

    /// Parses normalized coordinates from JSON, array, or Qwen-VL tag formats.
    pub fn parse_box_from_response(raw: &str, query: &str) -> Option<GroundingBox> {
        // Format 1: JSON object {"ymin": ..., "xmin": ..., "ymax": ..., "xmax": ...}
        let re_json = Regex::new(r#"\{[^{}]*"ymin"\s*:\s*([0-9.]+)[^{}]*"xmin"\s*:\s*([0-9.]+)[^{}]*"ymax"\s*:\s*([0-9.]+)[^{}]*"xmax"\s*:\s*([0-9.]+)[^{}]*\}"#).unwrap();
        if let Some(cap) = re_json.captures(raw) {
            let ymin = cap[1].parse::<f32>().ok()?;
            let xmin = cap[2].parse::<f32>().ok()?;
            let ymax = cap[3].parse::<f32>().ok()?;
            let xmax = cap[4].parse::<f32>().ok()?;
            return Some(GroundingBox {
                ymin,
                xmin,
                ymax,
                xmax,
                label: query.to_string(),
                confidence: 0.95,
            });
        }

        // Format 2: Array [ymin, xmin, ymax, xmax]
        let re_arr = Regex::new(r#"\[\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\]"#).unwrap();
        if let Some(cap) = re_arr.captures(raw) {
            let ymin = cap[1].parse::<f32>().ok()?;
            let xmin = cap[2].parse::<f32>().ok()?;
            let ymax = cap[3].parse::<f32>().ok()?;
            let xmax = cap[4].parse::<f32>().ok()?;
            return Some(GroundingBox {
                ymin,
                xmin,
                ymax,
                xmax,
                label: query.to_string(),
                confidence: 0.90,
            });
        }

        // Format 3: Qwen2.5-VL <box>(ymin,xmin),(ymax,xmax)</box>
        let re_qwen = Regex::new(r#"<box>\s*\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\)\s*,\s*\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\)\s*</box>"#).unwrap();
        if let Some(cap) = re_qwen.captures(raw) {
            let ymin = cap[1].parse::<f32>().ok()?;
            let xmin = cap[2].parse::<f32>().ok()?;
            let ymax = cap[3].parse::<f32>().ok()?;
            let xmax = cap[4].parse::<f32>().ok()?;
            return Some(GroundingBox {
                ymin,
                xmin,
                ymax,
                xmax,
                label: query.to_string(),
                confidence: 0.92,
            });
        }

        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_json_box() {
        let raw = r#"Here is the location: {"ymin": 150, "xmin": 300, "ymax": 250, "xmax": 500}"#;
        let bbox = VisionGroundingEngine::parse_box_from_response(raw, "Search button").unwrap();
        assert_eq!(bbox.ymin, 150.0);
        assert_eq!(bbox.xmin, 300.0);
        assert_eq!(bbox.ymax, 250.0);
        assert_eq!(bbox.xmax, 500.0);

        let (cx, cy) = bbox.center_pixel(1920, 1080);
        // Normalized center: x = (300+500)/2000 = 0.40, y = (150+250)/2000 = 0.20
        // Pixel: x = 0.40 * 1920 = 768, y = 0.20 * 1080 = 216
        assert_eq!(cx, 768.0);
        assert_eq!(cy, 216.0);
    }

    #[test]
    fn test_parse_array_box() {
        let raw = "The bounding box is [100.0, 200.0, 300.0, 400.0].";
        let bbox = VisionGroundingEngine::parse_box_from_response(raw, "Logo").unwrap();
        assert_eq!(bbox.ymin, 100.0);
        assert_eq!(bbox.xmin, 200.0);
        assert_eq!(bbox.ymax, 300.0);
        assert_eq!(bbox.xmax, 400.0);
    }

    #[test]
    fn test_select_best_vision_model_from_tags() {
        // Priority: moondream > qwen2.5-vl/qwen2-vl/qwen3-vl > llama3.2-vision > minicpm-v > llava > bakllava > glm-4v > gemma-4/vision
        let tags_all = vec![
            "qwen2.5:32b".to_string(),
            "llava:latest".to_string(),
            "qwen2.5-vl:7b".to_string(),
            "moondream:latest".to_string(),
        ];
        assert_eq!(
            select_best_vision_model_from_tags(&tags_all).as_deref(),
            Some("moondream:latest")
        );

        let tags_qwen = vec![
            "llama3.2-vision:11b".to_string(),
            "qwen2.5-vl:7b".to_string(),
            "llava:latest".to_string(),
        ];
        assert_eq!(
            select_best_vision_model_from_tags(&tags_qwen).as_deref(),
            Some("qwen2.5-vl:7b")
        );

        let tags_llama = vec![
            "minicpm-v:latest".to_string(),
            "llama3.2-vision:latest".to_string(),
        ];
        assert_eq!(
            select_best_vision_model_from_tags(&tags_llama).as_deref(),
            Some("llama3.2-vision:latest")
        );

        let tags_llava_bak = vec!["bakllava:latest".to_string(), "llava:13b".to_string()];
        assert_eq!(
            select_best_vision_model_from_tags(&tags_llava_bak).as_deref(),
            Some("llava:13b")
        );

        let tags_gemma = vec!["qwen2.5:7b".to_string(), "gemma-4:e4b".to_string()];
        assert_eq!(
            select_best_vision_model_from_tags(&tags_gemma).as_deref(),
            Some("gemma-4:e4b")
        );

        let tags_none = vec!["qwen2.5:32b".to_string(), "nomic-embed-text:latest".to_string()];
        assert_eq!(select_best_vision_model_from_tags(&tags_none), None);
    }

    #[test]
    fn test_is_blocked_vision_click_target() {
        for dangerous in [
            "Submit Report button",
            "SUBMIT",
            "Cloudflare Turnstile checkbox",
            "Verify you are human",
            "reCAPTCHA v2",
            "hCaptcha challenge",
            "Sign in button",
            "signin link",
            "Login to HackerOne",
            "Enter 2FA code",
            "OTP input",
            "Delete draft",
            "Close report button",
        ] {
            assert!(
                is_blocked_vision_click_target(dangerous).is_some(),
                "Expected '{}' to be blocked",
                dangerous
            );
        }

        for safe in [
            "Scope tab",
            "Policy details",
            "In-scope assets table",
            "Open reports filter",
            "Program overview link",
        ] {
            assert!(
                is_blocked_vision_click_target(safe).is_none(),
                "Expected '{}' to be allowed",
                safe
            );
        }
    }

    #[test]
    fn test_parse_vision_challenge_signal() {
        let (det1, r1) = parse_vision_challenge_signal(
            "CHALLENGE_VISIBLE: YES\nThere is a Cloudflare Turnstile checkbox on the page.",
        );
        assert!(det1);
        assert!(r1.is_some());

        let (det2, _) = parse_vision_challenge_signal(
            "Verify you are human before continuing to hackerone.com",
        );
        assert!(det2);

        let (det3, _) = parse_vision_challenge_signal("hCaptcha puzzle modal is open.");
        assert!(det3);

        let (det4, _) = parse_vision_challenge_signal("reCAPTCHA image challenge displayed.");
        assert!(det4);

        let (det5, _) = parse_vision_challenge_signal("Please enter your 2FA authenticator code.");
        assert!(det5);

        let (det6, _) = parse_vision_challenge_signal("HackerOne Login screen with email and password.");
        assert!(det6);

        let (det_clean1, r_clean1) = parse_vision_challenge_signal(
            "CHALLENGE_VISIBLE: NO\nThe HackerOne program scope page shows in-scope domains and bounty table.",
        );
        assert!(!det_clean1);
        assert!(r_clean1.is_none());

        let (det_clean2, r_clean2) = parse_vision_challenge_signal(
            "CHALLENGE_VISIBLE: NO\nNo CAPTCHA, no Turnstile, and no login screen visible. Inbox shows 3 open reports.",
        );
        assert!(!det_clean2);
        assert!(r_clean2.is_none());
    }
}
