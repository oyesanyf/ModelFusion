---
name: modelfusion-ide-browser
description: >-
  Control HugOS Browser and Chromium CDP (:9222) from ModelFusion IDE chat (/browser)
  and CLI (cliide.exe / clibrowser.exe). Covers status, launch, tabs, open/navigate,
  bare-domain normalization, click, type, extract, screenshot, close, multi-step
  AgentGoal web automation, SSRF guards, and Draft-Only HITL safety invariants.
  Use whenever automating or inspecting web pages via /browser in ModelFusion IDE.
---

# ModelFusion IDE `/browser` Runbook (CDP `:9222` & HugOS Browser)

Use `/browser` in ModelFusion IDE chat (`default`, `@agent`, `@vscode`) or `cliide.exe` / `clibrowser.exe` to inspect browser state, launch HugOS Browser on CDP port `9222`, navigate URLs or bare domains, interact with page elements, extract DOM/tables, capture screenshots, and run multi-step `AgentGoal` browser workflows.

## 1. Authoritative Implementation & Routing

- **Core Browser Engine (`crates/core/src/browser/`)**:
  - `tools.rs`: `execute_browser_command`, `browser_status_report`, `normalize_browser_url_or_domain`, `BrowserToolSuite`.
  - `hackerone_cdp.rs`: `ensure_general_cdp_browser`, `validate_general_browser_url`, `discover_chromium_binary`, and HackerOne-scoped `ensure_cdp_browser` / `validate_hackerone_url`.
  - `agent.rs`, `cdp_client.rs`, `dom_pruner.rs`, `table_extractor.rs`: `AgentGoal` execution, `SafetyClassifier`, `CdpClient`, `DomPruner`, and `TableExtractor`.
- **CLI & `/orchestrate` (`crates/cli/src/main.rs`)**:
  - `preprocess_cli_args` normalizes `/browser` and `@browser` identically to `browser`.
  - `POST /orchestrate` dispatches `/browser ...` to `execute_browser_command` and **never** falls through to `--research` on unrecognized `/browser <subcommand>` inputs.
- **IDE Extension (`IDE/vscode/extensions/copilot/`)**:
  - Registered under `contributes.chatParticipants` for `github.copilot.default`, `@agent` (`github.copilot.editsAgent`), and `@vscode` (`github.copilot.vscode`).
  - Excluded from `fastInfoCommands` so `/browser` routes via `agentsToCommands` and `/orchestrate` with raw command preservation and rich markdown card rendering.

## 2. Supported `/browser` Subcommands

| Command | Behavior |
| :--- | :--- |
| `/browser` or `/browser status` | Reports live CDP `:9222` connectivity (`connected` / `offline`), discovered binary (`clibrowser.exe` / Chromium / Edge), and open page tabs table. |
| `/browser launch [url]` | Auto-launches HugOS Browser (`clibrowser.exe` / Chromium) with `--remote-debugging-port=9222` and optional validated initial URL. |
| `/browser tabs` (or `list`) | Lists open CDP page tabs (`#`, title, URL, target ID). |
| `/browser open <url_or_domain>` (`navigate`, `goto`, `visit`) | Normalizes URLs or bare domains, auto-launches HugOS Browser if CDP `:9222` is offline, and navigates to the target. |
| `/browser click <target>` | Clicks element by mark (`[1]`), CSS selector (`#submit`), coordinates (`x,y`), or visible text (`"Sign In"`), gated by `SafetyClassifier`. |
| `/browser type <target> "<text>"` | Types text into target element (or active focused input) after hazard screening. |
| `/browser extract` | Extracts cleaned page DOM text and structured tables (`DomPruner` + `TableExtractor`). |
| `/browser screenshot` | Captures viewport PNG screenshot via CDP. |
| `/browser close [index_or_id]` | Closes active tab (or specified 1-based tab index / target ID). |
| `/browser <natural-language goal>` | Executes multi-step `AgentGoal` browser automation with Draft-Only HITL safety. |

## 3. URL & Bare-Domain Normalization

`normalize_browser_url_or_domain` deterministically handles user inputs before navigation:
- **Bare public domains**: `example.com` -> `https://example.com`
- **Explicit loopback**: `localhost:3000`, `127.0.0.1:8080`, `[::1]:8000` -> `http://...`
- **Common domain typo fixes**: `ww.google.com` -> `www.google.com`, `gogle.com` -> `google.com`, `ww.bing.com` -> `www.bing.com`
- **Explicit `http://` / `https://`**: Preserved after SSRF and control-character validation.

## 4. Non-Negotiable SSRF, CDP `:9222` & HITL Safety Rules

1. **General URL Allowlist & SSRF Blocks (`validate_general_browser_url`)**:
   - Permits `http://` and `https://` URLs (including explicit loopback `127.0.0.1` / `localhost` / `[::1]` for local development and regression fixtures).
   - Fail-closed blocks IMDS endpoints (`169.254.169.254`, `metadata.google.internal`), unsafe schemes (`file://`, `javascript:`, `data:`, `chrome://`, `about:`, `vbscript:`), backslashes, whitespace, and control characters.
2. **HackerOne Scope Isolation (`hackerone_cdp::ensure_cdp_browser`)**:
   - HackerOne workflows strictly enforce `https://hackerone.com/...` via `validate_hackerone_url`, Draft-Only HITL (`submission_allowed: false`, `auto_submit_forbidden: true`), and mandatory pause on Cloudflare Turnstile, CAPTCHA, or 2FA gates.
3. **Action Hazard & HITL Gates (`SafetyClassifier`)**:
   - Blocks critical hazards and pauses sensitive clicks/submissions for explicit human confirmation inside the visible HugOS Browser window.
4. **No `--research` Fallthrough**:
   - Unknown `/browser <subcommand>` inputs return structured `/browser` usage/error markdown and never fall back to web `--research`.
