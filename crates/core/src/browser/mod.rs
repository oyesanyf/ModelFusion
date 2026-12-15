//! Core browser automation, semantic DOM pruning, table extraction, and CDP tools.
//!
//! Powers the ModelFusion / HugOS Chromium Browser architecture.

pub mod agent;
pub mod cdp_client;
pub mod dom_pruner;
pub mod table_extractor;
pub mod tools;
pub mod vision_grounding;
pub mod computer_use;
pub mod hackerone_cdp;

pub use agent::*;
pub use cdp_client::{CdpClient, CdpResponse, TargetInfo};
pub use dom_pruner::{DomPruner, DomPrunerOptions, InteractiveElement, PrunedDom};
pub use table_extractor::{ExtractedTable, TableExtractor};
pub use tools::{BrowserAction, BrowserActionResult, BrowserTabState, BrowserToolSuite, ElementTarget};
pub use vision_grounding::{
    is_blocked_vision_click_target, parse_vision_challenge_signal, resolve_installed_vision_model,
    select_best_vision_model_from_tags, GroundingBox, GroundingResult, VisionGroundingEngine,
    VisionPageAnalysis,
};
pub use computer_use::*;
pub use hackerone_cdp::{
    classify_hackerone_page_state, discover_chromium_binary, ensure_cdp_browser,
    run_live_hackerone_cdp_workflow, validate_hackerone_url, HackerOneCdpOptions,
    HackerOneCdpReport,
};
pub use crate::memory::{
    AssemblyContext, ChatMessage, ContextManager, ConversationSession, MemoryError,
    MemoryRepository, MessageRole, SqliteMemoryRepository, StoredMessage,
};

