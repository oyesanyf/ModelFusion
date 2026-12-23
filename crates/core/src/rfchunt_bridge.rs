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
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::OnceLock;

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
/// 1) `RFCHUNT_ROOT` env var (if non-empty)
/// 2) Exe-relative bundled IDE/MCP paths (`<exe_dir>/mcp/rfchunt`, `<exe_dir>/../resources/app/mcp/rfchunt`,
///    `<exe_dir>/../../resources/app/mcp/rfchunt`) where `mcp_server.py` or `rfc_hunt_swarm.py` exists
/// 3) In-repo paths (`mcp/rfchunt`, `../mcp/rfchunt`, `../../mcp/rfchunt`)
/// 4) Legacy external fallbacks (`../rfchunt`, `../../rfchunt`, `d:\harfile\rfchunt`, `c:\harfile\rfchunt`)
pub fn resolve_rfchunt_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("RFCHUNT_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let has_rfchunt_entry = |dir: &Path| {
        dir.join("mcp_server.py").is_file() || dir.join("rfc_hunt_swarm.py").is_file()
    };

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let exe_candidates = [
                exe_dir.join("mcp").join("rfchunt"),
                exe_dir.join("..").join("resources").join("app").join("mcp").join("rfchunt"),
                exe_dir.join("..").join("..").join("resources").join("app").join("mcp").join("rfchunt"),
            ];
            for cand in &exe_candidates {
                if has_rfchunt_entry(cand) {
                    return cand.clone();
                }
            }
        }
    }

    let candidates = [
        Path::new("mcp").join("rfchunt"),
        Path::new("..").join("mcp").join("rfchunt"),
        Path::new("..").join("..").join("mcp").join("rfchunt"),
        Path::new("..").join("rfchunt"),
        Path::new("..").join("..").join("rfchunt"),
        PathBuf::from(r"d:\harfile\rfchunt"),
        PathBuf::from(r"c:\harfile\rfchunt"),
    ];
    for cand in &candidates {
        if has_rfchunt_entry(cand) {
            return cand.clone();
        }
    }

    Path::new("mcp").join("rfchunt")
}

/// Resolves the companion `arxiv-to-code` repository root:
/// `ARXIV_TO_CODE_ROOT` env var -> sibling `../arxiv-to-code` / `../../arxiv-to-code` /
/// `c:\harfile\arxiv-to-code` / `d:\harfile\arixiv-to-code` (where `src/arxiv_to_code` exists)
/// -> default `c:\harfile\arxiv-to-code`.
pub fn resolve_arxiv_to_code_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("ARXIV_TO_CODE_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }

    let candidates = [
        Path::new("..").join("arxiv-to-code"),
        Path::new("..").join("..").join("arxiv-to-code"),
        PathBuf::from(r"c:\harfile\arxiv-to-code"),
        PathBuf::from(r"d:\harfile\arixiv-to-code"),
    ];
    for cand in &candidates {
        if cand.join("src").join("arxiv_to_code").is_dir() {
            return cand.clone();
        }
    }

    PathBuf::from(r"c:\harfile\arxiv-to-code")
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

/// Validates that the authority (host[:port]) portion of a URL targets loopback only
/// (`127.0.0.1`, `localhost`, `[::1]`) with no userinfo (`@`).
fn is_loopback_authority(rest: &str) -> bool {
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

    is_loopback_authority(rest)
}

/// Validates an RFCHunt proxy setting, rejecting non-loopback proxies to prevent SSRF/exfiltration.
/// Permits ONLY `"auto"`, `"none"`, or `http://` / `https://` / `socks5://` targeting loopback hosts
/// (`127.0.0.1`, `localhost`, `[::1]`).
pub fn validate_rfchunt_proxy(proxy: &str) -> Result<String> {
    let p = proxy.trim();
    if p.is_empty() {
        return Ok("auto".to_string());
    }
    if p.len() > 512 || p.chars().any(|c| c.is_whitespace() || c.is_control()) {
        bail!(
            "Invalid proxy '{}': must not contain whitespace or control characters",
            p
        );
    }
    let lower = p.to_ascii_lowercase();
    if lower == "auto" {
        return Ok("auto".to_string());
    }
    if lower == "none" {
        return Ok("none".to_string());
    }

    let rest = if let Some(r) = lower.strip_prefix("http://") {
        r
    } else if let Some(r) = lower.strip_prefix("https://") {
        r
    } else if let Some(r) = lower.strip_prefix("socks5://") {
        r
    } else {
        bail!(
            "Invalid proxy '{}': expected 'auto', 'none', or loopback http:// / https:// / socks5:// URL",
            p
        );
    };

    if !is_loopback_authority(rest) {
        bail!(
            "Refusing non-loopback proxy '{}': only 127.0.0.1, localhost, or [::1] allowed",
            p
        );
    }

    Ok(p.to_string())
}

// ---------------------------------------------------------------------------
// Process Liveness & Windows Job Object Tree Termination
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod win_job_ffi {
    use std::ffi::c_void;

    pub type Handle = *mut c_void;

    pub const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    pub const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    pub const PROCESS_SET_QUOTA: u32 = 0x0100;
    pub const PROCESS_TERMINATE: u32 = 0x0001;
    pub const STILL_ACTIVE: u32 = 259;

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    pub struct JobObjectBasicLimitInformation {
        pub per_process_user_time_limit: i64,
        pub per_job_user_time_limit: i64,
        pub limit_flags: u32,
        pub minimum_working_set_size: usize,
        pub maximum_working_set_size: usize,
        pub active_process_limit: u32,
        pub affinity: usize,
        pub priority_class: u32,
        pub scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    pub struct IoCounters {
        pub read_operation_count: u64,
        pub write_operation_count: u64,
        pub other_operation_count: u64,
        pub read_transfer_count: u64,
        pub write_transfer_count: u64,
        pub other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    pub struct JobObjectExtendedLimitInformation {
        pub basic_limit_information: JobObjectBasicLimitInformation,
        pub io_info: IoCounters,
        pub process_memory_limit: usize,
        pub job_memory_limit: usize,
        pub peak_process_memory_used: usize,
        pub peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> Handle;
        pub fn SetInformationJobObject(
            h_job: Handle,
            job_object_information_class: i32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        pub fn AssignProcessToJobObject(h_job: Handle, h_process: Handle) -> i32;
        pub fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> Handle;
        pub fn GetExitCodeProcess(h_process: Handle, lp_exit_code: *mut u32) -> i32;
        pub fn CloseHandle(h_object: Handle) -> i32;
    }
}

/// RAII wrapper around a Windows Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
/// When dropped (including on parent exit or panic), Windows immediately terminates all assigned
/// child process trees. On non-Windows platforms this is a lightweight no-op stub.
pub struct WindowsJobObject {
    #[cfg(windows)]
    handle: win_job_ffi::Handle,
}

#[cfg(windows)]
unsafe impl Send for WindowsJobObject {}
#[cfg(windows)]
unsafe impl Sync for WindowsJobObject {}

impl WindowsJobObject {
    /// Creates a new Job Object configured with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`.
    pub fn new_kill_on_close() -> Result<Self> {
        #[cfg(windows)]
        {
            use win_job_ffi::*;
            let handle = unsafe { CreateJobObjectW(std::ptr::null_mut(), std::ptr::null()) };
            if handle.is_null() {
                bail!(
                    "CreateJobObjectW failed: {}",
                    std::io::Error::last_os_error()
                );
            }
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    &info as *const _ as *const std::ffi::c_void,
                    std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
                )
            };
            if ok == 0 {
                let err = std::io::Error::last_os_error();
                unsafe {
                    CloseHandle(handle);
                }
                bail!("SetInformationJobObject failed: {}", err);
            }
            Ok(Self { handle })
        }
        #[cfg(not(windows))]
        {
            Ok(Self {})
        }
    }

    /// Assigns a `tokio::process::Child` process to this Job Object.
    pub fn assign_child(&self, child: &tokio::process::Child) -> Result<()> {
        #[cfg(windows)]
        {
            if let Some(raw) = child.raw_handle() {
                let ok = unsafe {
                    win_job_ffi::AssignProcessToJobObject(
                        self.handle,
                        raw as win_job_ffi::Handle,
                    )
                };
                if ok == 0 {
                    bail!(
                        "AssignProcessToJobObject failed: {}",
                        std::io::Error::last_os_error()
                    );
                }
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = child;
            Ok(())
        }
    }

    /// Assigns an arbitrary OS PID to this Job Object.
    pub fn assign_pid(&self, pid: u32) -> Result<()> {
        #[cfg(windows)]
        {
            use win_job_ffi::*;
            let proc_handle = unsafe {
                OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid)
            };
            if proc_handle.is_null() {
                bail!(
                    "OpenProcess({}) failed: {}",
                    pid,
                    std::io::Error::last_os_error()
                );
            }
            let ok = unsafe { AssignProcessToJobObject(self.handle, proc_handle) };
            let err = std::io::Error::last_os_error();
            unsafe {
                CloseHandle(proc_handle);
            }
            if ok == 0 {
                bail!("AssignProcessToJobObject({}) failed: {}", pid, err);
            }
            Ok(())
        }
        #[cfg(not(windows))]
        {
            let _ = pid;
            Ok(())
        }
    }
}

impl Drop for WindowsJobObject {
    fn drop(&mut self) {
        #[cfg(windows)]
        {
            if !self.handle.is_null() {
                unsafe {
                    win_job_ffi::CloseHandle(self.handle);
                }
                self.handle = std::ptr::null_mut();
            }
        }
    }
}

static PARENT_LIFETIME_JOB: OnceLock<Option<WindowsJobObject>> = OnceLock::new();

/// Assigns a long-lived child daemon (such as `DirectorDaemon`) to a process-lifetime Job Object
/// so it remains alive across individual HTTP requests while still terminating immediately if the
/// parent ModelFusion process crashes or exits.
pub fn assign_to_parent_lifetime_job(child: &tokio::process::Child) -> Result<()> {
    let job_opt = PARENT_LIFETIME_JOB.get_or_init(|| WindowsJobObject::new_kill_on_close().ok());
    if let Some(job) = job_opt {
        job.assign_child(child)?;
    }
    Ok(())
}

/// Checks whether an OS process ID is currently alive.
pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(windows)]
    {
        use win_job_ffi::*;
        let h = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if h.is_null() {
            return false;
        }
        let mut exit_code: u32 = 0;
        let ok = unsafe { GetExitCodeProcess(h, &mut exit_code) };
        unsafe {
            CloseHandle(h);
        }
        ok != 0 && exit_code == STILL_ACTIVE
    }
    #[cfg(not(windows))]
    {
        Path::new(&format!("/proc/{}", pid)).exists()
    }
}

// ---------------------------------------------------------------------------
// Atomic tools/.autoprovision.lock Protocol (45s Stale Recovery)
// ---------------------------------------------------------------------------

pub const AUTOPROVISION_LOCK_STALE_SECS: i64 = 45;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AutoprovisionLockInfo {
    pub pid: u32,
    pub started_at: String,
    pub heartbeat_at: String,
    pub owner: String,
}

/// RAII guard for `tools/.autoprovision.lock`. Unlinks the lockfile on drop if owned by this PID.
pub struct AutoprovisionLockGuard {
    pub path: PathBuf,
    pub pid: u32,
    pub owner: String,
    pub started_at: String,
}

impl AutoprovisionLockGuard {
    /// Refreshes `heartbeat_at` atomically in `tools/.autoprovision.lock`.
    pub fn refresh_heartbeat(&self) -> Result<()> {
        let info = AutoprovisionLockInfo {
            pid: self.pid,
            started_at: self.started_at.clone(),
            heartbeat_at: chrono::Utc::now().to_rfc3339(),
            owner: self.owner.clone(),
        };
        let payload = serde_json::to_string_pretty(&info)?;
        let tmp = self.path.with_extension("lock.tmp");
        std::fs::write(&tmp, payload.as_bytes())?;
        std::fs::rename(&tmp, &self.path)?;
        Ok(())
    }
}

impl Drop for AutoprovisionLockGuard {
    fn drop(&mut self) {
        if let Ok(raw) = std::fs::read_to_string(&self.path) {
            if let Ok(info) = serde_json::from_str::<AutoprovisionLockInfo>(&raw) {
                if info.pid == self.pid {
                    let _ = std::fs::remove_file(&self.path);
                    return;
                }
            }
        }
    }
}

fn is_autoprovision_lock_live(lock_path: &Path) -> bool {
    let raw = match std::fs::read_to_string(lock_path) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let info: AutoprovisionLockInfo = match serde_json::from_str(&raw) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if !is_pid_alive(info.pid) {
        return false;
    }
    match chrono::DateTime::parse_from_rfc3339(&info.heartbeat_at) {
        Ok(hb) => {
            let age = chrono::Utc::now()
                .signed_duration_since(hb.with_timezone(&chrono::Utc))
                .num_seconds();
            age <= AUTOPROVISION_LOCK_STALE_SECS
        }
        Err(_) => false,
    }
}

/// Atomically acquires `<rfchunt_root>/tools/.autoprovision.lock` via `O_CREAT | O_EXCL` (`create_new(true)`).
/// Returns `Ok(Some(guard))` when acquired, or `Ok(None)` when another live provisioner holds a fresh lock.
/// Stale locks (`!is_pid_alive || heartbeat_age > 45s`) are unlinked and re-acquired atomically.
pub fn acquire_autoprovision_lock(
    rfchunt_root: &Path,
    owner: &str,
) -> Result<Option<AutoprovisionLockGuard>> {
    let tools_dir = rfchunt_root.join("tools");
    std::fs::create_dir_all(&tools_dir)?;
    let lock_path = tools_dir.join(".autoprovision.lock");
    let pid = std::process::id();
    let now = chrono::Utc::now().to_rfc3339();

    for _attempt in 0..3 {
        match OpenOptions::new().write(true).create_new(true).open(&lock_path) {
            Ok(mut f) => {
                let info = AutoprovisionLockInfo {
                    pid,
                    started_at: now.clone(),
                    heartbeat_at: now.clone(),
                    owner: owner.to_string(),
                };
                let json = serde_json::to_string_pretty(&info)?;
                f.write_all(json.as_bytes())?;
                f.sync_all()?;
                return Ok(Some(AutoprovisionLockGuard {
                    path: lock_path,
                    pid,
                    owner: owner.to_string(),
                    started_at: now,
                }));
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if is_autoprovision_lock_live(&lock_path) {
                    return Ok(None);
                }
                // Stale lock: remove and retry atomic creation
                let _ = std::fs::remove_file(&lock_path);
            }
            Err(e) => return Err(e.into()),
        }
    }

    if is_autoprovision_lock_live(&lock_path) {
        Ok(None)
    } else {
        bail!("Failed to acquire atomic autoprovision lock at {}", lock_path.display())
    }
}

// ---------------------------------------------------------------------------
// Consolidated Tokio Subprocess Builders (shell=false, CREATE_NO_WINDOW, Stdio::null)
// ---------------------------------------------------------------------------

/// Builds validated argv for `rfc_hunt_swarm.py --all --ensemble` (`--proxy <proxy>` or
/// `--no-auto-proxy` when `proxy == "none"`, always including `--json`).
pub fn build_rfchunt_swarm_argv(
    script_path: &Path,
    target: &str,
    proxy: Option<&str>,
    program: Option<&str>,
    output_dir: Option<&str>,
    dry_run: bool,
    embedded: bool,
    model: Option<&str>,
    no_llm: bool,
    stride: bool,
    quorum: Option<u32>,
    extra_flags: Option<&[String]>,
) -> Result<(Vec<String>, String, String)> {
    let target_clean = target.trim();
    if target_clean.is_empty()
        || target_clean.starts_with('-')
        || target_clean.chars().any(|c| c.is_control())
    {
        bail!(
            "Invalid target: must be non-empty, must not start with '-', and must not contain control characters"
        );
    }

    let proxy_clean = validate_rfchunt_proxy(proxy.unwrap_or("auto"))?;

    let mut argv = vec![
        script_path.to_string_lossy().into_owned(),
        "--all".to_string(),
        "--ensemble".to_string(),
    ];
    if proxy_clean == "none" {
        argv.push("--no-auto-proxy".to_string());
    } else {
        argv.push("--proxy".to_string());
        argv.push(proxy_clean.clone());
    }
    argv.push(target_clean.to_string());

    if let Some(prog) = program.map(str::trim).filter(|s| !s.is_empty()) {
        if prog.len() > 64 || !prog.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            bail!(
                "Invalid program '{}': only ASCII alphanumeric, '_' and '-' allowed",
                prog
            );
        }
        argv.push("--program".to_string());
        argv.push(prog.to_string());
    }

    if let Some(od) = output_dir.map(str::trim).filter(|s| !s.is_empty()) {
        if od.starts_with('-') || od.chars().any(|c| c.is_control()) {
            bail!(
                "Invalid output_dir '{}': must not start with '-' or contain control chars",
                od
            );
        }
        argv.push("--output-dir".to_string());
        argv.push(od.to_string());
    }

    if dry_run {
        argv.push("--dry-run".to_string());
    }
    if embedded {
        argv.push("--embedded".to_string());
    }
    if let Some(m) = model.map(str::trim).filter(|s| !s.is_empty()) {
        if m.starts_with('-') || m.chars().any(|c| c.is_whitespace() || c.is_control()) {
            bail!(
                "Invalid model '{}': must not start with '-' or contain whitespace/control chars",
                m
            );
        }
        argv.push("--model".to_string());
        argv.push(m.to_string());
    }
    if no_llm {
        argv.push("--no-llm".to_string());
    }
    if stride {
        argv.push("--stride".to_string());
    }
    if let Some(q) = quorum {
        if q == 0 || q > 16 {
            bail!("Invalid quorum '{}': must be between 1 and 16", q);
        }
        argv.push("--quorum".to_string());
        argv.push(q.to_string());
    }

    if let Some(flags) = extra_flags {
        const ALLOWED_EXTRA_FLAGS: &[&str] = &[
            "--plain",
            "--json",
            "--poc",
            "--deep-audit",
            "--no-external-scanners",
            "--no-pe-audit",
            "--no-preflight",
            "--no-stride",
            "--no-har-hunt",
            "--embedded-proxy",
            "--gha-only",
            "--trust-boundary-review",
            "--coverage-fuzz",
            "--authorized",
            "--force-ollama",
            "--no-fusion",
        ];
        for raw_flag in flags {
            let f = raw_flag.trim();
            if f.is_empty() {
                continue;
            }
            if f.chars().any(|c| {
                c.is_whitespace()
                    || c.is_control()
                    || matches!(c, ';' | '&' | '|' | '`' | '$' | '<' | '>' | '(' | ')')
            }) || !ALLOWED_EXTRA_FLAGS.contains(&f)
            {
                bail!("Unsupported or unsafe extra flag '{}'", f);
            }
            if !argv.iter().any(|existing| existing == f) {
                argv.push(f.to_string());
            }
        }
    }

    if !argv.iter().any(|a| a == "--json") {
        argv.push("--json".to_string());
    }

    Ok((argv, target_clean.to_string(), proxy_clean))
}

/// Builds a `tokio::process::Command` for `rfc_hunt_swarm.py` with `Stdio::null()` stdin,
/// `CREATE_NO_WINDOW`, `kill_on_drop(true)`, and process-scoped UTF-8 Python env.
pub fn build_rfchunt_swarm_command(
    rfchunt_root: &Path,
    python_exe: &str,
    target: &str,
    proxy: Option<&str>,
    program: Option<&str>,
    output_dir: Option<&str>,
    dry_run: bool,
    embedded: bool,
    model: Option<&str>,
    no_llm: bool,
    stride: bool,
    quorum: Option<u32>,
    extra_flags: Option<&[String]>,
) -> Result<(tokio::process::Command, Vec<String>, String, String)> {
    let script = rfchunt_root.join("rfc_hunt_swarm.py");
    let (argv, target_clean, proxy_clean) = build_rfchunt_swarm_argv(
        &script,
        target,
        proxy,
        program,
        output_dir,
        dry_run,
        embedded,
        model,
        no_llm,
        stride,
        quorum,
        extra_flags,
    )?;

    let mut cmd = tokio::process::Command::new(python_exe);
    cmd.args(&argv)
        .current_dir(rfchunt_root)
        .env("PYTHONPATH", rfchunt_root)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    Ok((cmd, argv, target_clean, proxy_clean))
}

/// Builds a `tokio::process::Command` for `autoprovision.py` with `--no-models`, `--json-stream`,
/// `--parent-pid <pid>`, `Stdio::null()` stdin, `CREATE_NO_WINDOW`, and `kill_on_drop(true)`.
pub fn build_autoprovision_command(
    rfchunt_root: &Path,
    python_exe: &str,
    force: bool,
    no_models: bool,
    no_docker: bool,
    json_stream: bool,
    parent_pid: u32,
) -> Result<tokio::process::Command> {
    let script = rfchunt_root.join("autoprovision.py");
    let mut cmd = tokio::process::Command::new(python_exe);
    cmd.arg(&script)
        .current_dir(rfchunt_root)
        .env("PYTHONPATH", rfchunt_root)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    if force {
        cmd.arg("--force");
    }
    if no_models {
        cmd.arg("--no-models");
    }
    if no_docker {
        cmd.arg("--no-docker");
    }
    if json_stream {
        cmd.arg("--json-stream");
    }
    if parent_pid > 0 {
        cmd.arg("--parent-pid");
        cmd.arg(parent_pid.to_string());
    }
    Ok(cmd)
}

/// Builds a `tokio::process::Command` for `node.exe director_orchestrator.js --daemon --parent-pid <pid>`
/// with `Stdio::null()` stdin/stdout/stderr, `CREATE_NO_WINDOW`, and `kill_on_drop(false)` when detached
/// (managed by parent-lifetime Job Object and `director.lock` + `--parent-pid`).
pub fn build_director_daemon_command(
    node_exe: &str,
    orchestrator_script: &Path,
    parent_pid: u32,
    extra_args: &[String],
    detached: bool,
) -> Result<tokio::process::Command> {
    for arg in extra_args {
        if arg.chars().any(|c| c.is_control()) {
            bail!("Refusing control character in director daemon argument");
        }
    }
    let mut cmd = tokio::process::Command::new(node_exe);
    cmd.arg(orchestrator_script)
        .arg("--daemon")
        .arg("--parent-pid")
        .arg(parent_pid.to_string())
        .args(extra_args)
        .stdin(Stdio::null())
        .kill_on_drop(!detached);
    if detached {
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok(cmd)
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
    let arxiv_root = resolve_arxiv_to_code_root();
    if arxiv_root.join("src").join("arxiv_to_code").is_dir() {
        env.insert(
            "ARXIV_TO_CODE_ROOT".to_string(),
            arxiv_root.to_string_lossy().into_owned(),
        );
    }
    if budget.offline_fallback
        || extra_args
            .iter()
            .any(|a| a == "--offline" || a == "--comb-only")
    {
        env.insert("RFCHUNT_OFFLINE".to_string(), "1".to_string());
        env.insert("ARXIV_TO_CODE_OFFLINE".to_string(), "1".to_string());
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
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let job = WindowsJobObject::new_kill_on_close().ok();
    let child = cmd.spawn()?;
    if let Some(ref j) = job {
        let _ = j.assign_child(&child);
    }

    let timeout_dur = std::time::Duration::from_secs(cfg.timeout_secs.max(10));
    let out = tokio::time::timeout(timeout_dur, child.wait_with_output())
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

        let arxiv_resolved = resolve_arxiv_to_code_root();
        assert!(!arxiv_resolved.as_os_str().is_empty());
        let cfg = RfcHuntBridgeConfig::default();
        let offline_spec = build_rfchunt_command(&cfg, "ensemble-audit", &["--offline".to_string()]).unwrap();
        assert_eq!(offline_spec.env.get("ARXIV_TO_CODE_OFFLINE").map(String::as_str), Some("1"));
    }

    #[test]
    fn test_validate_rfchunt_proxy_and_swarm_argv() {
        assert_eq!(validate_rfchunt_proxy("auto").unwrap(), "auto");
        assert_eq!(validate_rfchunt_proxy("NONE").unwrap(), "none");
        assert_eq!(
            validate_rfchunt_proxy("http://127.0.0.1:8080").unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            validate_rfchunt_proxy("socks5://localhost:1080").unwrap(),
            "socks5://localhost:1080"
        );
        assert_eq!(
            validate_rfchunt_proxy("https://[::1]:8443").unwrap(),
            "https://[::1]:8443"
        );

        // Non-loopback proxies MUST fail closed
        assert!(validate_rfchunt_proxy("http://evil.example:8080").is_err());
        assert!(validate_rfchunt_proxy("https://169.254.169.254:80").is_err());
        assert!(validate_rfchunt_proxy("socks5://10.0.0.5:1080").is_err());
        assert!(validate_rfchunt_proxy("http://user@127.0.0.1:8080").is_err());
        assert!(validate_rfchunt_proxy("http://127.0.0.1:8080; whoami").is_err());

        let script = Path::new("rfc_hunt_swarm.py");
        let (argv_none, _, prx_none) = build_rfchunt_swarm_argv(
            script,
            "c:\\harfile\\ModelFusion",
            Some("none"),
            Some("github"),
            None,
            false,
            false,
            None,
            false,
            false,
            None,
            None,
        )
        .expect("proxy == none must succeed");
        assert_eq!(prx_none, "none");
        assert!(argv_none.contains(&"--no-auto-proxy".to_string()));
        assert!(!argv_none.contains(&"--proxy".to_string()));
        assert!(argv_none.contains(&"--json".to_string()));

        // Leading '-' target rejected
        assert!(build_rfchunt_swarm_argv(
            script,
            "-evil",
            Some("auto"),
            None,
            None,
            false,
            false,
            None,
            false,
            false,
            None,
            None
        )
        .is_err());
    }

    #[test]
    fn test_autoprovision_lock_and_stale_recovery() {
        let tmp = std::env::temp_dir().join(format!(
            "mf_autoprov_lock_test_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(tmp.join("tools")).unwrap();

        // Acquire first lock
        let guard = acquire_autoprovision_lock(&tmp, "server")
            .expect("first acquire should succeed")
            .expect("lock guard should be Some");
        // Second caller while live must get Ok(None)
        let second = acquire_autoprovision_lock(&tmp, "ide")
            .expect("second acquire should not error");
        assert!(second.is_none(), "live lock must block duplicate acquisition");
        drop(guard);

        // Write a stale lock (dead PID + old timestamp)
        let lock_path = tmp.join("tools").join(".autoprovision.lock");
        let stale = AutoprovisionLockInfo {
            pid: 999_999_991,
            started_at: "2020-01-01T00:00:00Z".to_string(),
            heartbeat_at: "2020-01-01T00:00:00Z".to_string(),
            owner: "crashed".to_string(),
        };
        std::fs::write(&lock_path, serde_json::to_string(&stale).unwrap()).unwrap();

        let recovered = acquire_autoprovision_lock(&tmp, "server")
            .expect("stale lock recovery should succeed")
            .expect("recovered lock guard should be Some");
        assert_eq!(recovered.pid, std::process::id());
        drop(recovered);
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_windows_job_object_and_builders() {
        #[cfg(windows)]
        assert_eq!(
            std::mem::size_of::<win_job_ffi::JobObjectExtendedLimitInformation>(),
            144
        );
        let job = WindowsJobObject::new_kill_on_close().expect("Job Object creation must succeed");
        drop(job);
        assert!(is_pid_alive(std::process::id()));
        assert!(!is_pid_alive(0));

        let _cmd_ap = build_autoprovision_command(
            Path::new("."),
            "python",
            false,
            true,
            false,
            true,
            std::process::id(),
        )
        .expect("autoprovision command builder must succeed");

        let _cmd_dir = build_director_daemon_command(
            "node",
            Path::new("IDE/director_orchestrator.js"),
            std::process::id(),
            &[],
            true,
        )
        .expect("director daemon command builder must succeed");
    }
}
