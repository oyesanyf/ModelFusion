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
    "bounty-money",
    "train-bounty-ml",
];

/// Normalizes a filesystem path to an absolute non-verbatim path (stripping Windows `\\?\` prefix)
/// so child processes with a different working directory (e.g., Python/Go/Lean tools spawned inside
/// `rfchunt_root`) never double relative paths like `mcp/rfchunt/mcp/rfchunt`.
fn normalize_abs_path(path: &Path) -> PathBuf {
    let resolved = if let Ok(canon) = std::fs::canonicalize(path) {
        canon
    } else if path.is_relative() {
        std::env::current_dir()
            .map(|cwd| cwd.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    } else {
        path.to_path_buf()
    };
    #[cfg(windows)]
    {
        let s = resolved.to_string_lossy();
        if let Some(stripped) = s.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{}", stripped));
        }
        if let Some(stripped) = s.strip_prefix(r"\\?\") {
            return PathBuf::from(stripped);
        }
    }
    resolved
}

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
            return normalize_abs_path(Path::new(trimmed));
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
                    return normalize_abs_path(cand);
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
            return normalize_abs_path(cand);
        }
    }

    normalize_abs_path(&Path::new("mcp").join("rfchunt"))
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

/// Resolves the ModelFusion repository / runtime root:
/// 1) `MODELFUSION_ROOT` env var (if non-empty)
/// 2) Exe-relative paths (`<exe_dir>`, `..`, `../..`, `../../..`, `../resources/app`, `../../resources/app`)
///    containing `scripts/rfchunt_bridge_cli.py` or `crates/core/Cargo.toml`
/// 3) Current working directory & its ancestors
/// 4) Parent-of-parent of `resolve_rfchunt_root()` (when `rfchunt_root` is `mcp/rfchunt`)
/// 5) Standard workspace fallbacks (`d:\harfile\ModelFusion`, `c:\harfile\ModelFusion`)
pub fn resolve_modelfusion_root() -> PathBuf {
    if let Ok(env_root) = std::env::var("MODELFUSION_ROOT") {
        let trimmed = env_root.trim();
        if !trimmed.is_empty() {
            return normalize_abs_path(Path::new(trimmed));
        }
    }

    let is_mf_root = |dir: &Path| {
        dir.join("scripts").join("rfchunt_bridge_cli.py").is_file()
            || (dir.join("Cargo.toml").is_file()
                && dir.join("crates").join("core").join("Cargo.toml").is_file())
    };

    if let Ok(exe_path) = std::env::current_exe() {
        if let Some(exe_dir) = exe_path.parent() {
            let exe_candidates = [
                exe_dir.to_path_buf(),
                exe_dir.join(".."),
                exe_dir.join("..").join(".."),
                exe_dir.join("..").join("..").join(".."),
                exe_dir.join("..").join("resources").join("app"),
                exe_dir.join("..").join("..").join("resources").join("app"),
            ];
            for cand in &exe_candidates {
                if is_mf_root(cand) {
                    return normalize_abs_path(cand);
                }
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        let mut cur_opt = Some(cwd.as_path());
        for _ in 0..5 {
            if let Some(cur) = cur_opt {
                if is_mf_root(cur) {
                    return normalize_abs_path(cur);
                }
                cur_opt = cur.parent();
            }
        }
    }

    let rfchunt_root = resolve_rfchunt_root();
    if let Some(parent_mcp) = rfchunt_root.parent() {
        if let Some(mf_parent) = parent_mcp.parent() {
            if is_mf_root(mf_parent) {
                return normalize_abs_path(mf_parent);
            }
        }
    }

    for cand in [
        Path::new(r"d:\harfile\ModelFusion"),
        Path::new(r"c:\harfile\ModelFusion"),
    ] {
        if is_mf_root(cand) {
            return normalize_abs_path(cand);
        }
    }

    normalize_abs_path(Path::new("."))
}

/// Resolves the Python executable dynamically (preferring `RFCHUNT_PYTHON`, `MODELFUSION_PYTHON`,
/// `rfchunt_root/.venv`, `%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe`, `C:\Python314\python.exe`,
/// falling back to `"python"` on `PATH`).
pub fn resolve_python_command() -> String {
    if let Ok(py) = std::env::var("MODELFUSION_PYTHON") {
        let trimmed = py.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    let rfchunt_root = resolve_rfchunt_root();
    resolve_rfchunt_python(&rfchunt_root)
}

/// Resolves the Python executable (`RFCHUNT_PYTHON` env -> `root/.venv` ->
/// `%LOCALAPPDATA%\Python\pythoncore-3.14-64\python.exe` -> `C:\Python314\python.exe` -> `"python"`).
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
    #[cfg(windows)]
    {
        if let Ok(local_app) = std::env::var("LOCALAPPDATA") {
            let pycore = Path::new(local_app.trim())
                .join("Python")
                .join("pythoncore-3.14-64")
                .join("python.exe");
            if pycore.is_file() {
                return pycore.to_string_lossy().into_owned();
            }
        }
        let user_pycore = Path::new(r"C:\Users\oyesanyf\AppData\Local\Python\pythoncore-3.14-64\python.exe");
        if user_pycore.is_file() {
            return user_pycore.to_string_lossy().into_owned();
        }
        let py314 = Path::new(r"C:\Python314\python.exe");
        if py314.is_file() {
            return py314.to_string_lossy().into_owned();
        }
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
            "--cyberstrike-ai",
            "--enable-cyberstrike-ai",
            "--no-cyberstrike-ai",
            "--leangate-path-accuracy",
            "--no-leangate-path-accuracy",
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

    // Reject shell metacharacters or control characters in extra_args, and validate --endpoint / --cyberstrike-url values
    let has_authorized_flag = extra_args.iter().any(|a| a == "--authorized");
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
        } else if arg == "--cyberstrike-url" {
            let next = extra_args
                .get(idx + 1)
                .ok_or_else(|| anyhow::anyhow!("Missing value for --cyberstrike-url"))?;
            validate_cyberstrike_url(next, has_authorized_flag)?;
        } else if let Some(val) = arg.strip_prefix("--cyberstrike-url=") {
            validate_cyberstrike_url(val, has_authorized_flag)?;
        } else if arg == "--cyberstrike-mode" {
            let next = extra_args
                .get(idx + 1)
                .ok_or_else(|| anyhow::anyhow!("Missing value for --cyberstrike-mode"))?;
            validate_cyberstrike_mode(next)?;
        } else if let Some(val) = arg.strip_prefix("--cyberstrike-mode=") {
            validate_cyberstrike_mode(val)?;
        } else if arg == "--cyberstrike-token" || arg.starts_with("--cyberstrike-token=") {
            bail!("Refusing --cyberstrike-token in CLI argv; pass Bearer token strictly via process-scoped CYBERSTRIKE_API_TOKEN env");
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

// ---------------------------------------------------------------------------
// CyberStrikeAI Read-Only Guardrails, Full-Clone Inspection & Argv Builders
// ---------------------------------------------------------------------------

/// Forbidden offensive / C2 / webshell path tokens unconditionally blocked in CyberStrikeAI URLs.
pub const FORBIDDEN_CYBERSTRIKE_PATH_TOKENS: &[&str] = &[
    "/api/c2",
    "/c2/",
    "webshell",
    "implant",
    "beacon",
    "/api/agent",
    "/api/batch",
    "/api/exploit",
    "/api/attack",
    "/api/exec",
    "/api/shell",
    "reverse_shell",
    "post_exploit",
];

/// Allowed defensive CyberStrikeAI bridge modes.
pub const ALLOWED_CYBERSTRIKE_MODES: &[&str] = &["auto", "audit", "api"];

/// Validates CyberStrikeAI execution mode (`auto`, `audit`, or `api`).
pub fn validate_cyberstrike_mode(mode: &str) -> Result<String> {
    let clean = mode.trim().to_ascii_lowercase();
    if ALLOWED_CYBERSTRIKE_MODES.contains(&clean.as_str()) {
        Ok(clean)
    } else {
        bail!(
            "Unsupported cyberstrike_mode '{}': expected 'auto', 'audit', or 'api'",
            mode.trim()
        )
    }
}

/// Validates a CyberStrikeAI Bearer token without ever echoing it into error strings.
pub fn validate_cyberstrike_token(token: &str) -> Result<String> {
    let trimmed = token.trim();
    if trimmed.is_empty() {
        bail!("Invalid cyberstrike_token: token must not be empty");
    }
    if trimmed.len() > 4096 || trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        bail!("Invalid cyberstrike_token: must not contain whitespace/control characters or exceed 4096 bytes");
    }
    Ok(trimmed.to_string())
}

fn percent_decode_once_ascii_lower(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3]) {
                if let Ok(val) = u8::from_str_radix(hex_str, 16) {
                    out.push((val as char).to_ascii_lowercase());
                    i += 3;
                    continue;
                }
            }
        }
        out.push((bytes[i] as char).to_ascii_lowercase());
        i += 1;
    }
    out
}

/// Iteratively percent-decodes up to 6 rounds until fixpoint so double/multi-encoded
/// C2/webshell paths (e.g. `/api%252fc2`) and mixed malformed `%ZZ` sequences cannot bypass checks.
fn percent_decode_iterative_ascii_lower(input: &str) -> String {
    let mut cur = input.to_ascii_lowercase();
    for _ in 0..6 {
        let next = percent_decode_once_ascii_lower(&cur);
        if next == cur {
            break;
        }
        cur = next;
    }
    cur
}

/// Normalizes a URL path (collapsing repeated `/` and resolving `.` / `..` dot segments)
/// while preserving any `?query` or `#fragment` suffix for forbidden-token inspection.
fn normalize_url_rest_lower(rest_lower: &str) -> (String, Vec<String>) {
    let split_idx = rest_lower.find(['?', '#']).unwrap_or(rest_lower.len());
    let path_part = &rest_lower[..split_idx];
    let suffix_part = &rest_lower[split_idx..];

    let mut stack: Vec<String> = Vec::new();
    for seg in path_part.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            stack.pop();
            continue;
        }
        stack.push(seg.to_string());
    }
    let norm_path = if stack.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", stack.join("/"))
    };
    (format!("{}{}", norm_path, suffix_part), stack)
}

fn is_obfuscated_numeric_ipv4(host: &str) -> bool {
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if h.is_empty() {
        return false;
    }
    // Single decimal or hex integer IP (e.g., 2130706433, 0x7f000001)
    if h.chars().all(|c| c.is_ascii_digit()) || h.starts_with("0x") {
        return true;
    }
    // Dot-separated segments containing hex/octal leading zeros (e.g., 0177.0.0.1 or 0x7f.0.0.1)
    let parts: Vec<&str> = h.split('.').collect();
    if parts.len() >= 2 && parts.len() <= 4 && parts.iter().all(|p| !p.is_empty()) {
        let all_numeric_like = parts.iter().all(|p| {
            p.starts_with("0x")
                && p.len() > 2
                && p[2..].chars().all(|c| c.is_ascii_hexdigit())
                || p.chars().all(|c| c.is_ascii_digit())
        });
        if all_numeric_like {
            let has_octal_or_hex = parts
                .iter()
                .any(|p| p.starts_with("0x") || (p.len() > 1 && p.starts_with('0')));
            if has_octal_or_hex || parts.len() < 4 {
                return true;
            }
        }
    }
    false
}

/// Returns `true` if `host` is a non-loopback private, RFC1918, link-local/IMDS, CGNAT,
/// unspecified, ULA, multicast, IPv4-mapped, IPv4-compatible, NAT64, or metadata host
/// that must ALWAYS be blocked.
fn is_blocked_ssrf_ip_or_metadata_host(host: &str) -> bool {
    let raw_trimmed = host.trim().trim_matches(|c| c == '[' || c == ']').to_ascii_lowercase();
    if raw_trimmed.is_empty() || raw_trimmed.contains('%') {
        return true;
    }
    let lower = raw_trimmed.trim_end_matches('.');
    if lower.is_empty() {
        return true;
    }
    if matches!(
        lower,
        "metadata.google.internal" | "metadata.goog" | "metadata" | "instance-data"
    ) || lower.ends_with(".internal")
        || lower.ends_with(".local")
        || lower.starts_with("metadata.")
    {
        return true;
    }
    if is_obfuscated_numeric_ipv4(lower) {
        return true;
    }
    if let Ok(v4) = lower.parse::<std::net::Ipv4Addr>() {
        if v4.is_loopback() {
            return false;
        }
        let o = v4.octets();
        let is_cgnat = o[0] == 100 && (o[1] & 0xC0) == 64;
        let is_zero_net = o[0] == 0;
        let is_benchmark = o[0] == 198 && (o[1] == 18 || o[1] == 19);
        return v4.is_private()
            || v4.is_link_local()
            || v4.is_unspecified()
            || v4.is_broadcast()
            || v4.is_multicast()
            || v4.is_documentation()
            || is_cgnat
            || is_zero_net
            || is_benchmark;
    }
    if let Ok(v6) = raw_trimmed.parse::<std::net::Ipv6Addr>() {
        if v6.is_loopback() {
            return false;
        }
        // Block IPv4-mapped IPv6 (::ffff:0:0/96) unconditionally to prevent SSRF bypasses.
        if v6.to_ipv4_mapped().is_some() {
            return true;
        }
        let segs = v6.segments();
        // Block deprecated IPv4-compatible IPv6 (::/96, e.g., ::a9fe:a9fe, ::10.0.0.1)
        let is_ipv4_compat = segs[0..6] == [0, 0, 0, 0, 0, 0];
        // Block NAT64 well-known (64:ff9b::/96) and local-use (64:ff9b:1::/48)
        let is_nat64 = (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2..6] == [0, 0, 0, 0])
            || (segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0x0001);
        // Block 6to4 (2002::/16), Teredo (2001:0::/32), discard (100::/64), doc (2001:db8::/32)
        let is_6to4 = segs[0] == 0x2002;
        let is_teredo = segs[0] == 0x2001 && segs[1] == 0x0000;
        let is_discard = segs[0] == 0x0100 && segs[1] == 0 && segs[2] == 0 && segs[3] == 0;
        let is_doc = segs[0] == 0x2001 && segs[1] == 0x0db8;
        let is_ula = (segs[0] & 0xfe00) == 0xfc00;
        let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
        let is_site_local = (segs[0] & 0xffc0) == 0xfec0;
        return v6.is_unspecified()
            || v6.is_multicast()
            || is_ipv4_compat
            || is_nat64
            || is_6to4
            || is_teredo
            || is_discard
            || is_doc
            || is_ula
            || is_link_local
            || is_site_local;
    }
    false
}

/// Fail-closed validation for read-only CyberStrikeAI API base URLs.
/// - Permits only `http://` or `https://` with zero control chars, whitespace, backslashes, or userinfo (`@`).
/// - Unconditionally rejects any C2 / webshell / implant / offensive path token (including multi-percent-encoded,
///   collapsed-slash, and dot-segment forms, even when `authorized = true`).
/// - Unconditionally rejects RFC1918, IMDS/link-local (`169.254.0.0/16`), CGNAT, ULA, unspecified,
///   IPv4-mapped/IPv4-compatible/NAT64 IPv6, and trailing-dot metadata/internal hostnames.
/// - Requires strictly loopback hosts (`127.0.0.0/8`, `localhost`, `[::1]`) unless `authorized = true`.
pub fn validate_cyberstrike_url(url: &str, authorized: bool) -> Result<String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 1024
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        bail!("Invalid cyberstrike_url: must be a non-empty URL without whitespace, backslashes, or control characters");
    }

    let lower = trimmed.to_ascii_lowercase();
    let after_scheme = if lower.starts_with("http://") {
        &trimmed[7..]
    } else if lower.starts_with("https://") {
        &trimmed[8..]
    } else {
        bail!("Invalid cyberstrike_url '{}': only http:// or https:// allowed", trimmed);
    };

    let (authority, path_and_rest) = match after_scheme.find(['/', '?', '#']) {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    if authority.is_empty() || authority.contains('@') {
        bail!("Invalid cyberstrike_url '{}': empty host or embedded userinfo credentials forbidden", trimmed);
    }

    let (host_raw, port_opt) = if let Some(after_open) = authority.strip_prefix('[') {
        let (ipv6_host, rem) = after_open
            .split_once(']')
            .ok_or_else(|| anyhow::anyhow!("Invalid IPv6 authority in cyberstrike_url '{}'", trimmed))?;
        let port = if rem.is_empty() {
            None
        } else if let Some(p) = rem.strip_prefix(':') {
            Some(p)
        } else {
            bail!("Invalid IPv6 port syntax in cyberstrike_url '{}'", trimmed);
        };
        (ipv6_host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if h.contains(':') {
            bail!("Unbracketed IPv6 literal in cyberstrike_url '{}'", trimmed);
        }
        (h, Some(p))
    } else {
        (authority, None)
    };

    if let Some(port_str) = port_opt {
        let port_num: u16 = port_str
            .parse()
            .map_err(|_| anyhow::anyhow!("Invalid port in cyberstrike_url '{}'", trimmed))?;
        if port_num == 0 {
            bail!("Invalid port 0 in cyberstrike_url '{}'", trimmed);
        }
    }

    let host_low = host_raw.to_ascii_lowercase();
    if host_low.is_empty() {
        bail!("Missing host in cyberstrike_url '{}'", trimmed);
    }

    // Check raw, iteratively percent-decoded, and slash/dot-segment-normalized path+query+fragment
    let path_raw_low = path_and_rest.to_ascii_lowercase();
    let path_dec_low = percent_decode_iterative_ascii_lower(path_and_rest);
    if path_dec_low.chars().any(|c| c.is_control() || c == '\\') {
        bail!("Invalid cyberstrike_url: percent-decoded control character or backslash forbidden");
    }
    let (norm_raw, raw_segs) = normalize_url_rest_lower(&path_raw_low);
    let (norm_dec, dec_segs) = normalize_url_rest_lower(&path_dec_low);
    for bad_tok in FORBIDDEN_CYBERSTRIKE_PATH_TOKENS {
        if path_raw_low.contains(bad_tok)
            || path_dec_low.contains(bad_tok)
            || norm_raw.contains(bad_tok)
            || norm_dec.contains(bad_tok)
        {
            bail!(
                "Refusing forbidden offensive CyberStrikeAI endpoint token '{}' in URL (read-only defensive mode only)",
                bad_tok
            );
        }
    }
    for seg in raw_segs.iter().chain(dec_segs.iter()) {
        if matches!(seg.as_str(), "c2" | "webshell" | "implant" | "beacon") {
            bail!(
                "Refusing forbidden offensive CyberStrikeAI path segment '{}' in URL (read-only defensive mode only)",
                seg
            );
        }
    }

    if is_blocked_ssrf_ip_or_metadata_host(&host_low) {
        bail!(
            "Refusing private/metadata/SSRF CyberStrikeAI host '{}'",
            host_raw
        );
    }

    let host_canon = host_low.trim_end_matches('.');
    let is_loopback = host_canon == "localhost"
        || host_low
            .parse::<std::net::Ipv4Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
        || host_low
            .parse::<std::net::Ipv6Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false);

    if !is_loopback && !authorized {
        bail!(
            "Refusing non-loopback cyberstrike_url '{}' without explicit --authorized",
            trimmed
        );
    }

    Ok(trimmed.trim_end_matches('/').to_string())
}

/// Options controlling defensive CyberStrikeAI bridge and LeanGate explorable-path accuracy
/// when invoking RFCHunt `--all --ensemble` from ModelFusion / `cliide`.
#[derive(Clone, Serialize, Deserialize)]
pub struct CyberStrikeLeanGateOptions {
    pub enable_cyberstrike_ai: bool,
    pub cyberstrike_url: Option<String>,
    /// Bearer token for read-only CyberStrikeAI API. NEVER serialized or written to argv/logs.
    #[serde(default, skip_serializing)]
    pub cyberstrike_token: Option<String>,
    pub cyberstrike_mode: Option<String>,
    pub enable_leangate_path_accuracy: bool,
    pub authorized: bool,
}

impl Default for CyberStrikeLeanGateOptions {
    fn default() -> Self {
        Self {
            enable_cyberstrike_ai: true,
            cyberstrike_url: None,
            cyberstrike_token: None,
            cyberstrike_mode: None,
            enable_leangate_path_accuracy: true,
            authorized: false,
        }
    }
}

impl std::fmt::Debug for CyberStrikeLeanGateOptions {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CyberStrikeLeanGateOptions")
            .field("enable_cyberstrike_ai", &self.enable_cyberstrike_ai)
            .field("cyberstrike_url", &self.cyberstrike_url)
            .field(
                "cyberstrike_token",
                &self.cyberstrike_token.as_ref().map(|_| "[REDACTED]"),
            )
            .field("cyberstrike_mode", &self.cyberstrike_mode)
            .field(
                "enable_leangate_path_accuracy",
                &self.enable_leangate_path_accuracy,
            )
            .field("authorized", &self.authorized)
            .finish()
    }
}

/// Scrubs an optional secret token from subprocess stdout/stderr/log tails (defense-in-depth).
pub fn redact_secret_from_text(text: &str, secret: Option<&str>) -> String {
    match secret.map(str::trim).filter(|s| !s.is_empty()) {
        Some(tok) if text.contains(tok) => text.replace(tok, "[REDACTED]"),
        _ => text.to_string(),
    }
}

/// Defense-in-depth sanitizer ensuring secret CLI tokens are redacted before logging or serialization.
pub fn redact_sensitive_argv(argv: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(argv.len());
    let mut redact_next = false;
    for tok in argv {
        if redact_next {
            out.push("[REDACTED]".to_string());
            redact_next = false;
            continue;
        }
        if tok == "--cyberstrike-token" || tok == "--caldera-key" || tok == "--api-key" {
            out.push(tok.clone());
            redact_next = true;
            continue;
        }
        if tok.starts_with("--cyberstrike-token=") {
            out.push("--cyberstrike-token=[REDACTED]".to_string());
            continue;
        }
        if tok.starts_with("--caldera-key=") {
            out.push("--caldera-key=[REDACTED]".to_string());
            continue;
        }
        if tok.starts_with("--api-key=") {
            out.push("--api-key=[REDACTED]".to_string());
            continue;
        }
        out.push(tok.clone());
    }
    out
}

/// Builds validated argv for `rfc_hunt_swarm.py --all --ensemble` with CyberStrikeAI and LeanGate flags.
/// Strictly omits `cyberstrike_token` from `argv` (token is passed ONLY via child process env `CYBERSTRIKE_API_TOKEN`).
pub fn build_rfchunt_swarm_argv_ex(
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
    cs_opts: &CyberStrikeLeanGateOptions,
) -> Result<(Vec<String>, String, String)> {
    let (mut argv, target_clean, proxy_clean) = build_rfchunt_swarm_argv(
        script_path,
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

    // Validate token if supplied (never pushed into argv)
    if let Some(tok) = cs_opts.cyberstrike_token.as_deref() {
        if !tok.trim().is_empty() {
            validate_cyberstrike_token(tok)?;
        }
    }

    if cs_opts.authorized && !argv.iter().any(|a| a == "--authorized") {
        argv.push("--authorized".to_string());
    }

    if !cs_opts.enable_cyberstrike_ai {
        argv.retain(|a| a != "--cyberstrike-ai" && a != "--enable-cyberstrike-ai");
        if !argv.iter().any(|a| a == "--no-cyberstrike-ai") {
            argv.push("--no-cyberstrike-ai".to_string());
        }
    } else {
        if !argv.iter().any(|a| a == "--cyberstrike-ai" || a == "--enable-cyberstrike-ai") {
            argv.push("--cyberstrike-ai".to_string());
        }
        if let Some(mode_raw) = cs_opts.cyberstrike_mode.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let clean_mode = validate_cyberstrike_mode(mode_raw)?;
            argv.push("--cyberstrike-mode".to_string());
            argv.push(clean_mode);
        }
        if let Some(url_raw) = cs_opts.cyberstrike_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let clean_url = validate_cyberstrike_url(url_raw, cs_opts.authorized)?;
            argv.push("--cyberstrike-url".to_string());
            argv.push(clean_url);
        }
    }

    if !cs_opts.enable_leangate_path_accuracy {
        argv.retain(|a| a != "--leangate-path-accuracy");
        if !argv.iter().any(|a| a == "--no-leangate-path-accuracy") {
            argv.push("--no-leangate-path-accuracy".to_string());
        }
    } else if !argv.iter().any(|a| a == "--leangate-path-accuracy") {
        argv.push("--leangate-path-accuracy".to_string());
    }

    Ok((argv, target_clean, proxy_clean))
}

/// Builds a `tokio::process::Command` for `rfc_hunt_swarm.py --all --ensemble` with CyberStrikeAI
/// and LeanGate flags, passing any validated Bearer token strictly via process-scoped `CYBERSTRIKE_API_TOKEN`.
pub fn build_rfchunt_swarm_command_ex(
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
    cs_opts: &CyberStrikeLeanGateOptions,
) -> Result<(tokio::process::Command, Vec<String>, String, String)> {
    let script = rfchunt_root.join("rfc_hunt_swarm.py");
    let (argv, target_clean, proxy_clean) = build_rfchunt_swarm_argv_ex(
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
        cs_opts,
    )?;

    let mut cmd = tokio::process::Command::new(python_exe);
    cmd.args(&argv)
        .current_dir(rfchunt_root)
        .env("PYTHONPATH", rfchunt_root)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .kill_on_drop(true);
    if let Some(tok) = cs_opts.cyberstrike_token.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let valid_tok = validate_cyberstrike_token(tok)?;
        cmd.env("CYBERSTRIKE_API_TOKEN", valid_tok);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    Ok((cmd, redact_sensitive_argv(&argv), target_clean, proxy_clean))
}

/// Read-only inspection status for local full-clone CyberStrikeAI provisioning under `rfchunt_root`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CyberStrikeInstallStatus {
    pub installed: bool,
    pub is_shallow_clone: bool,
    pub binary_path: Option<String>,
    pub repo_root: Option<String>,
    pub has_go_server_source: bool,
    pub has_config_example: bool,
    pub tools_yaml_count: usize,
    pub roles_yaml_count: usize,
    pub skills_count: usize,
    pub read_only_enforced: bool,
    pub c2_webshell_blocked: bool,
}

fn count_matching_files(dir: &Path, exts: &[&str]) -> usize {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            let p = e.path();
            p.is_file()
                && p.extension()
                    .and_then(|s| s.to_str())
                    .map(|ext| exts.iter().any(|want| ext.eq_ignore_ascii_case(want)))
                    .unwrap_or(false)
        })
        .count()
}

/// Inspects local CyberStrikeAI installation under `<rfchunt_root>/tools/` (strictly read-only).
/// Enforces the full-clone invariant: if `.git/shallow` exists, `is_shallow_clone = true` and `installed = false`.
pub fn inspect_cyberstrike_installation(rfchunt_root: &Path) -> CyberStrikeInstallStatus {
    let repo_candidates = [
        rfchunt_root.join("tools").join("cyberstrike-ai"),
        rfchunt_root.join("tools").join("CyberStrikeAI"),
    ];
    let repo_root = repo_candidates.into_iter().find(|p| p.is_dir());

    let bin_names: &[&str] = if cfg!(windows) {
        &["cyberstrike.exe", "cyberstrike-server.exe"]
    } else {
        &["cyberstrike", "cyberstrike-server"]
    };
    let mut bin_candidates: Vec<PathBuf> = Vec::new();
    for b in bin_names {
        bin_candidates.push(rfchunt_root.join("tools").join("bin").join(b));
        bin_candidates.push(rfchunt_root.join("bin").join(b));
        if let Some(ref rr) = repo_root {
            bin_candidates.push(rr.join(b));
            bin_candidates.push(rr.join("bin").join(b));
        }
    }
    let binary_path = bin_candidates.into_iter().find(|p| p.is_file());

    let mut is_shallow_clone = false;
    let mut has_go_server_source = false;
    let mut has_config_example = false;
    let mut tools_yaml_count = 0usize;
    let mut roles_yaml_count = 0usize;
    let mut skills_count = 0usize;

    if let Some(ref rr) = repo_root {
        is_shallow_clone = rr.join(".git").join("shallow").is_file();
        has_go_server_source = rr.join("go.mod").is_file()
            && (rr.join("cmd").join("server").is_dir() || rr.join("main.go").is_file());
        has_config_example =
            rr.join("config.example.yaml").is_file() || rr.join("config.yaml").is_file();
        tools_yaml_count = count_matching_files(&rr.join("tools"), &["yaml", "yml"]);
        roles_yaml_count = count_matching_files(&rr.join("roles"), &["yaml", "yml"]);
        if let Ok(entries) = std::fs::read_dir(rr.join("skills")) {
            skills_count = entries.flatten().count();
        }
    }

    let installed = !is_shallow_clone && (binary_path.is_some() || repo_root.is_some());
    CyberStrikeInstallStatus {
        installed,
        is_shallow_clone,
        binary_path: binary_path.map(|p| p.to_string_lossy().into_owned()),
        repo_root: repo_root.map(|p| p.to_string_lossy().into_owned()),
        has_go_server_source,
        has_config_example,
        tools_yaml_count,
        roles_yaml_count,
        skills_count,
        read_only_enforced: true,
        c2_webshell_blocked: true,
    }
}

// ---------------------------------------------------------------------------
// LeanGate Explorable Path Accuracy Kernel Mirror & Native Lean 4 Oracle Bridge
// (1-to-1 with formal/lean4/ExplorablePathAccuracyInvariants.lean & Main.lean)
// ---------------------------------------------------------------------------

pub const LEANGATE_LEAN_MODULE: &str = "ExplorablePathAccuracyInvariants";
pub const LEANGATE_LEAN_NAMESPACE: &str = "RFCHunt.ExplorablePathLeanGate";

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.PathStepKind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PathStepKind {
    UntrustedEntry,
    Passthrough,
    AuthGuard,
    Sanitizer,
    SinkCall,
    DeadBranch,
}

impl PathStepKind {
    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim() {
            "untrustedEntry" | "untrusted_entry" => Ok(Self::UntrustedEntry),
            "passthrough" => Ok(Self::Passthrough),
            "authGuard" | "auth_guard" => Ok(Self::AuthGuard),
            "sanitizer" => Ok(Self::Sanitizer),
            "sinkCall" | "sink_call" => Ok(Self::SinkCall),
            "deadBranch" | "dead_branch" => Ok(Self::DeadBranch),
            other => bail!(
                "Unknown PathStepKind '{}': expected untrustedEntry|passthrough|authGuard|sanitizer|sinkCall|deadBranch",
                other
            ),
        }
    }

    pub fn as_lean_str(self) -> &'static str {
        match self {
            Self::UntrustedEntry => "untrustedEntry",
            Self::Passthrough => "passthrough",
            Self::AuthGuard => "authGuard",
            Self::Sanitizer => "sanitizer",
            Self::SinkCall => "sinkCall",
            Self::DeadBranch => "deadBranch",
        }
    }
}

/// Parses a comma-separated list of LeanGate path steps (`"none"` or empty yields empty vec).
pub fn parse_leangate_steps_csv(csv: &str) -> Result<Vec<PathStepKind>> {
    let trimmed = csv.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return Ok(Vec::new());
    }
    trimmed
        .split(',')
        .map(PathStepKind::parse)
        .collect()
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.PathTraceState`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathTraceState {
    pub entry_seen: bool,
    pub tainted: bool,
    pub sink_reached: bool,
    pub dead_seen: bool,
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.stepPath`.
pub fn step_path(st: PathTraceState, k: PathStepKind) -> PathTraceState {
    if st.dead_seen {
        return st;
    }
    match k {
        PathStepKind::UntrustedEntry => PathTraceState {
            entry_seen: true,
            tainted: true,
            ..st
        },
        PathStepKind::Passthrough => st,
        PathStepKind::AuthGuard | PathStepKind::Sanitizer => PathTraceState {
            tainted: false,
            ..st
        },
        PathStepKind::DeadBranch => PathTraceState {
            tainted: false,
            sink_reached: false,
            dead_seen: true,
            ..st
        },
        PathStepKind::SinkCall => {
            if st.entry_seen && st.tainted {
                PathTraceState {
                    sink_reached: true,
                    ..st
                }
            } else {
                st
            }
        }
    }
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.evalPathFrom`.
pub fn eval_path_from(mut st: PathTraceState, steps: &[PathStepKind]) -> PathTraceState {
    for &k in steps {
        st = step_path(st, k);
    }
    st
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.isPathStructurallyExplorable`.
pub fn is_path_structurally_explorable(steps: &[PathStepKind]) -> bool {
    let final_st = eval_path_from(PathTraceState::default(), steps);
    final_st.sink_reached && !final_st.dead_seen
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.PathAccuracyVerdict`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PathAccuracyVerdict {
    #[serde(rename = "VERIFIED_RUNTIME_ACCURATE")]
    VerifiedRuntimeAccurate,
    #[serde(rename = "VERIFIED_STATIC_ACCURATE")]
    VerifiedStaticAccurate,
    #[serde(rename = "UNRESOLVED_NEEDS_PROOF")]
    UnresolvedNeedsProof,
    #[serde(rename = "REFUTED_HALLUCINATED_PATH")]
    RefutedHallucinatedPath,
    #[serde(rename = "REFUTED_MITIGATED_PATH")]
    RefutedMitigatedPath,
    #[serde(rename = "BLOCKED_FORBIDDEN_ACTION")]
    BlockedForbiddenAction,
}

impl PathAccuracyVerdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VerifiedRuntimeAccurate => "VERIFIED_RUNTIME_ACCURATE",
            Self::VerifiedStaticAccurate => "VERIFIED_STATIC_ACCURATE",
            Self::UnresolvedNeedsProof => "UNRESOLVED_NEEDS_PROOF",
            Self::RefutedHallucinatedPath => "REFUTED_HALLUCINATED_PATH",
            Self::RefutedMitigatedPath => "REFUTED_MITIGATED_PATH",
            Self::BlockedForbiddenAction => "BLOCKED_FORBIDDEN_ACTION",
        }
    }

    pub fn parse(raw: &str) -> Result<Self> {
        match raw.trim() {
            "VERIFIED_RUNTIME_ACCURATE" => Ok(Self::VerifiedRuntimeAccurate),
            "VERIFIED_STATIC_ACCURATE" => Ok(Self::VerifiedStaticAccurate),
            "UNRESOLVED_NEEDS_PROOF" => Ok(Self::UnresolvedNeedsProof),
            "REFUTED_HALLUCINATED_PATH" => Ok(Self::RefutedHallucinatedPath),
            "REFUTED_MITIGATED_PATH" => Ok(Self::RefutedMitigatedPath),
            "BLOCKED_FORBIDDEN_ACTION" => Ok(Self::BlockedForbiddenAction),
            other => bail!("Unknown PathAccuracyVerdict '{}'", other),
        }
    }
}

/// Exact 16-field mirror of `RFCHunt.ExplorablePathLeanGate.ExplorablePathInput`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ExplorablePathInput {
    #[serde(default)]
    pub is_forbidden_offensive_path: bool,
    #[serde(default)]
    pub file_exists_in_repo: bool,
    #[serde(default)]
    pub line_in_bounds: bool,
    #[serde(default)]
    pub has_untrusted_entry: bool,
    #[serde(default)]
    pub reaches_sink: bool,
    #[serde(default)]
    pub has_dominating_sanitizer: bool,
    #[serde(default)]
    pub has_dominating_auth_guard: bool,
    #[serde(default)]
    pub has_dead_branch: bool,
    #[serde(default)]
    pub independent_oracles: u64,
    #[serde(default)]
    pub correlated_llm_oracles: u64,
    #[serde(default)]
    pub poe_level: u64,
    #[serde(default)]
    pub runtime_poe_executed: bool,
    #[serde(default)]
    pub runtime_poe_passed: bool,
    #[serde(default)]
    pub static_invariant_witness: bool,
    #[serde(default)]
    pub missing_obligations: u64,
    #[serde(default)]
    pub target_synced_to_latest: bool,
}

impl ExplorablePathInput {
    /// Formats the 16 fields in the exact argument order expected by `rfchunt-lean-oracle leangate`.
    pub fn to_lean_fields(&self) -> [String; 16] {
        let b = |v: bool| if v { "true" } else { "false" }.to_string();
        [
            b(self.is_forbidden_offensive_path),
            b(self.file_exists_in_repo),
            b(self.line_in_bounds),
            b(self.has_untrusted_entry),
            b(self.reaches_sink),
            b(self.has_dominating_sanitizer),
            b(self.has_dominating_auth_guard),
            b(self.has_dead_branch),
            self.independent_oracles.to_string(),
            self.correlated_llm_oracles.to_string(),
            self.poe_level.to_string(),
            b(self.runtime_poe_executed),
            b(self.runtime_poe_passed),
            b(self.static_invariant_witness),
            self.missing_obligations.to_string(),
            b(self.target_synced_to_latest),
        ]
    }
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.evaluateExplorablePathGate`.
pub fn evaluate_explorable_path_gate(x: &ExplorablePathInput) -> PathAccuracyVerdict {
    if x.is_forbidden_offensive_path {
        PathAccuracyVerdict::BlockedForbiddenAction
    } else if !x.file_exists_in_repo || !x.line_in_bounds {
        PathAccuracyVerdict::RefutedHallucinatedPath
    } else if x.has_dominating_sanitizer
        || x.has_dominating_auth_guard
        || x.has_dead_branch
        || !x.has_untrusted_entry
        || !x.reaches_sink
    {
        PathAccuracyVerdict::RefutedMitigatedPath
    } else if x.independent_oracles == 0 || x.missing_obligations > 0 {
        PathAccuracyVerdict::UnresolvedNeedsProof
    } else if x.runtime_poe_executed && x.runtime_poe_passed && x.poe_level >= 3 {
        PathAccuracyVerdict::VerifiedRuntimeAccurate
    } else if x.static_invariant_witness {
        PathAccuracyVerdict::VerifiedStaticAccurate
    } else {
        PathAccuracyVerdict::UnresolvedNeedsProof
    }
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.isVerifiedAccurate`.
pub fn is_verified_accurate(v: PathAccuracyVerdict) -> bool {
    matches!(
        v,
        PathAccuracyVerdict::VerifiedRuntimeAccurate | PathAccuracyVerdict::VerifiedStaticAccurate
    )
}

/// Exact mirror of `RFCHunt.ExplorablePathLeanGate.explorablePathBountyPermitted`.
pub fn explorable_path_bounty_permitted(x: &ExplorablePathInput) -> bool {
    x.target_synced_to_latest
        && evaluate_explorable_path_gate(x) == PathAccuracyVerdict::VerifiedRuntimeAccurate
}

/// Locates the compiled native Lean 4 oracle binary (`rfchunt-lean-oracle[.exe]`) under `rfchunt_root`.
pub fn find_lean_oracle_binary(rfchunt_root: &Path) -> Option<PathBuf> {
    let exe_names: &[&str] = if cfg!(windows) {
        &["rfchunt-lean-oracle.exe", "rfchunt-lean-oracle"]
    } else {
        &["rfchunt-lean-oracle", "rfchunt-lean-oracle.exe"]
    };
    let dirs = [
        rfchunt_root
            .join("formal")
            .join("lean4")
            .join(".lake")
            .join("build")
            .join("bin"),
        rfchunt_root.join("tools").join("bin"),
        rfchunt_root.join("bin"),
    ];
    for dir in &dirs {
        for name in exe_names {
            let cand = dir.join(name);
            if cand.is_file() {
                return Some(cand);
            }
        }
    }
    None
}

/// Subcommands strictly supported by compiled `rfchunt-lean-oracle.exe`.
/// `draft-gate-verify` NEVER calls `rfchunt-lean-oracle.exe`; it routes exclusively
/// through `scripts/rfchunt_bridge_cli.py draft-gate-verify`.
pub const ALLOWED_LEAN_ORACLE_COMMANDS: &[&str] = &[
    "policy",
    "reconcile",
    "framing",
    "pe",
    "leangate",
    "leangate-path",
    "leangate-batch",
];

async fn run_lean_oracle_raw(
    oracle_bin: &Path,
    args: &[String],
    stdin_payload: Option<&str>,
    timeout_secs: u64,
) -> Result<String> {
    use tokio::io::AsyncWriteExt;

    let subcmd = args.first().map(|s| s.trim()).unwrap_or("");
    if !ALLOWED_LEAN_ORACLE_COMMANDS.contains(&subcmd) {
        bail!(
            "Unsupported rfchunt-lean-oracle command '{}': strictly scoped to {:?}",
            subcmd,
            ALLOWED_LEAN_ORACLE_COMMANDS
        );
    }

    let mut cmd = tokio::process::Command::new(oracle_bin);
    cmd.args(args)
        .stdin(if stdin_payload.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }

    let job = WindowsJobObject::new_kill_on_close().ok();
    let mut child = cmd.spawn()?;
    if let Some(ref j) = job {
        let _ = j.assign_child(&child);
    }

    if let Some(payload) = stdin_payload {
        if let Some(mut stdin_pipe) = child.stdin.take() {
            stdin_pipe.write_all(payload.as_bytes()).await?;
            stdin_pipe.shutdown().await?;
        }
    }

    let dur = std::time::Duration::from_secs(timeout_secs.max(5));
    let out = tokio::time::timeout(dur, child.wait_with_output())
        .await
        .map_err(|_| anyhow::anyhow!("rfchunt-lean-oracle timed out after {}s", dur.as_secs()))??;
    drop(job);

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        bail!(
            "rfchunt-lean-oracle failed (exit={:?}): {}",
            out.status.code(),
            stderr.trim()
        );
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn format_steps_csv(steps: &[PathStepKind]) -> String {
    if steps.is_empty() {
        "none".to_string()
    } else {
        steps
            .iter()
            .map(|s| s.as_lean_str())
            .collect::<Vec<_>>()
            .join(",")
    }
}

fn parse_lean_gate_line(line: &str) -> Result<(PathAccuracyVerdict, bool, bool)> {
    let parts: Vec<&str> = line.trim().split('|').collect();
    if parts.len() != 3 {
        bail!("Unexpected rfchunt-lean-oracle leangate output '{}'", line.trim());
    }
    let verdict = PathAccuracyVerdict::parse(parts[0])?;
    let accurate = match parts[1] {
        "true" => true,
        "false" => false,
        other => bail!("Invalid boolean '{}' in LeanGate output", other),
    };
    let bounty = match parts[2] {
        "true" => true,
        "false" => false,
        other => bail!("Invalid boolean '{}' in LeanGate output", other),
    };
    Ok((verdict, accurate, bounty))
}

/// Evaluates `isPathStructurallyExplorable` via the Rust kernel mirror and cross-checks
/// against the compiled native Lean 4 oracle (`rfchunt-lean-oracle leangate-path`) when available.
pub async fn evaluate_leangate_path_with_oracle(
    rfchunt_root: &Path,
    steps: &[PathStepKind],
) -> Result<serde_json::Value> {
    let rust_explorable = is_path_structurally_explorable(steps);
    let steps_csv = format_steps_csv(steps);
    let oracle_bin = find_lean_oracle_binary(rfchunt_root);
    let (oracle_backend, oracle_binary, parity_verified) = if let Some(bin) = oracle_bin {
        let raw = run_lean_oracle_raw(
            &bin,
            &["leangate-path".to_string(), steps_csv.clone()],
            None,
            15,
        )
        .await?;
        let lean_explorable = match raw.trim() {
            "true" => true,
            "false" => false,
            other => bail!("Unexpected leangate-path oracle output '{}'", other),
        };
        if lean_explorable != rust_explorable {
            bail!(
                "LeanGate parity divergence on steps [{}]: lean={} != rust={}",
                steps_csv,
                lean_explorable,
                rust_explorable
            );
        }
        (
            "lean4_compiled_binary",
            Some(bin.to_string_lossy().into_owned()),
            true,
        )
    } else {
        ("rust_kernel_mirror", None, false)
    };

    Ok(serde_json::json!({
        "status": "ok",
        "action": "path",
        "lean_module": LEANGATE_LEAN_MODULE,
        "lean_namespace": LEANGATE_LEAN_NAMESPACE,
        "oracle_backend": oracle_backend,
        "oracle_binary": oracle_binary,
        "parity_verified": parity_verified,
        "steps": steps.iter().map(|s| s.as_lean_str()).collect::<Vec<_>>(),
        "structurally_explorable": rust_explorable
    }))
}

/// Evaluates `evaluateExplorablePathGate` via the Rust kernel mirror and cross-checks
/// against the compiled native Lean 4 oracle (`rfchunt-lean-oracle leangate`) when available.
pub async fn evaluate_leangate_gate_with_oracle(
    rfchunt_root: &Path,
    input: &ExplorablePathInput,
) -> Result<serde_json::Value> {
    let rust_verdict = evaluate_explorable_path_gate(input);
    let rust_accurate = is_verified_accurate(rust_verdict);
    let rust_bounty = explorable_path_bounty_permitted(input);

    let oracle_bin = find_lean_oracle_binary(rfchunt_root);
    let (oracle_backend, oracle_binary, parity_verified) = if let Some(bin) = oracle_bin {
        let mut args = Vec::with_capacity(17);
        args.push("leangate".to_string());
        args.extend(input.to_lean_fields());
        let raw = run_lean_oracle_raw(&bin, &args, None, 15).await?;
        let (lean_verdict, lean_accurate, lean_bounty) = parse_lean_gate_line(&raw)?;
        if (lean_verdict, lean_accurate, lean_bounty) != (rust_verdict, rust_accurate, rust_bounty)
        {
            bail!(
                "LeanGate parity divergence: lean=({:?},{},{}) != rust=({:?},{},{})",
                lean_verdict,
                lean_accurate,
                lean_bounty,
                rust_verdict,
                rust_accurate,
                rust_bounty
            );
        }
        (
            "lean4_compiled_binary",
            Some(bin.to_string_lossy().into_owned()),
            true,
        )
    } else {
        ("rust_kernel_mirror", None, false)
    };

    Ok(serde_json::json!({
        "status": "ok",
        "action": "evaluate",
        "lean_module": LEANGATE_LEAN_MODULE,
        "lean_namespace": LEANGATE_LEAN_NAMESPACE,
        "oracle_backend": oracle_backend,
        "oracle_binary": oracle_binary,
        "parity_verified": parity_verified,
        "verdict": rust_verdict.as_str(),
        "is_verified_accurate": rust_accurate,
        "bounty_permitted": rust_bounty,
        "input": input
    }))
}

/// Runs the exhaustive LeanGate path + gate differential parity matrix (822 cases: 14 path traces
/// + 808 ExplorablePathInput combinations covering every theorem boundary and priority gate)
/// in a single native `rfchunt-lean-oracle leangate-batch` process and verifies 0 divergences
/// against the Rust kernel mirror.
pub async fn verify_leangate_differential_parity(rfchunt_root: &Path) -> Result<serde_json::Value> {
    use PathStepKind::*;

    let path_cases: Vec<Vec<PathStepKind>> = vec![
        vec![],
        vec![SinkCall],
        vec![UntrustedEntry],
        vec![UntrustedEntry, SinkCall],
        vec![UntrustedEntry, Passthrough, SinkCall],
        vec![UntrustedEntry, Sanitizer, SinkCall],
        vec![UntrustedEntry, AuthGuard, SinkCall],
        vec![UntrustedEntry, DeadBranch, SinkCall],
        vec![UntrustedEntry, SinkCall, DeadBranch],
        vec![UntrustedEntry, Sanitizer, UntrustedEntry, SinkCall],
        vec![UntrustedEntry, AuthGuard, UntrustedEntry, SinkCall],
        vec![UntrustedEntry, SinkCall, Sanitizer],
        vec![SinkCall, UntrustedEntry],
        vec![DeadBranch, UntrustedEntry, SinkCall],
    ];

    let mut gate_cases: Vec<ExplorablePathInput> = Vec::with_capacity(808);
    // Group 1: forbidden / file_exists / line_in_bounds priority (8 cases)
    for forb in [false, true] {
        for f_ex in [false, true] {
            for l_in in [false, true] {
                gate_cases.push(ExplorablePathInput {
                    is_forbidden_offensive_path: forb,
                    file_exists_in_repo: f_ex,
                    line_in_bounds: l_in,
                    has_untrusted_entry: true,
                    reaches_sink: true,
                    independent_oracles: 1,
                    poe_level: 3,
                    runtime_poe_executed: true,
                    runtime_poe_passed: true,
                    static_invariant_witness: true,
                    ..Default::default()
                });
            }
        }
    }
    // Group 2: sanitizer / auth_guard / dead_branch / entry / sink (32 cases)
    for san in [false, true] {
        for auth in [false, true] {
            for dead in [false, true] {
                for entry in [false, true] {
                    for sink in [false, true] {
                        gate_cases.push(ExplorablePathInput {
                            file_exists_in_repo: true,
                            line_in_bounds: true,
                            has_untrusted_entry: entry,
                            reaches_sink: sink,
                            has_dominating_sanitizer: san,
                            has_dominating_auth_guard: auth,
                            has_dead_branch: dead,
                            independent_oracles: 1,
                            poe_level: 3,
                            runtime_poe_executed: true,
                            runtime_poe_passed: true,
                            static_invariant_witness: true,
                            ..Default::default()
                        });
                    }
                }
            }
        }
    }
    // Group 3: full oracle/PoE/runtime/static/obligation/sync matrix including rt_exec != rt_pass (768 cases)
    for indep in [0u64, 1, 2] {
        for corr in [0u64, 5] {
            for miss in [0u64, 1] {
                for poe in [0u64, 2, 3, 4] {
                    for rt_exec in [false, true] {
                        for rt_pass in [false, true] {
                            for st_w in [false, true] {
                                for synced in [false, true] {
                                    gate_cases.push(ExplorablePathInput {
                                        file_exists_in_repo: true,
                                        line_in_bounds: true,
                                        has_untrusted_entry: true,
                                        reaches_sink: true,
                                        independent_oracles: indep,
                                        correlated_llm_oracles: corr,
                                        poe_level: poe,
                                        runtime_poe_executed: rt_exec,
                                        runtime_poe_passed: rt_pass,
                                        static_invariant_witness: st_w,
                                        missing_obligations: miss,
                                        target_synced_to_latest: synced,
                                        ..Default::default()
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    let total_cases = path_cases.len() + gate_cases.len();
    let Some(oracle_bin) = find_lean_oracle_binary(rfchunt_root) else {
        return Ok(serde_json::json!({
            "status": "oracle_unavailable",
            "lean_module": LEANGATE_LEAN_MODULE,
            "lean_namespace": LEANGATE_LEAN_NAMESPACE,
            "oracle_backend": "rust_kernel_mirror_only",
            "oracle_binary": serde_json::Value::Null,
            "rfchunt_root": rfchunt_root.to_string_lossy(),
            "path_cases": path_cases.len(),
            "gate_cases": gate_cases.len(),
            "cases_checked": total_cases,
            "mismatches": 0,
            "note": "Compiled rfchunt-lean-oracle binary not found under rfchunt_root"
        }));
    };

    let mut stdin_lines = Vec::with_capacity(total_cases);
    for steps in &path_cases {
        stdin_lines.push(format!("path|{}", format_steps_csv(steps)));
    }
    for gi in &gate_cases {
        stdin_lines.push(format!("gate|{}", gi.to_lean_fields().join(",")));
    }
    let stdin_payload = format!("{}\n", stdin_lines.join("\n"));

    let raw_out = run_lean_oracle_raw(
        &oracle_bin,
        &["leangate-batch".to_string()],
        Some(&stdin_payload),
        30,
    )
    .await?;

    let out_lines: Vec<&str> = raw_out
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .collect();
    if out_lines.len() != total_cases {
        bail!(
            "rfchunt-lean-oracle leangate-batch output count mismatch: expected {}, got {}",
            total_cases,
            out_lines.len()
        );
    }

    let mut divergences: Vec<String> = Vec::new();
    for (idx, steps) in path_cases.iter().enumerate() {
        let rust_ok = is_path_structurally_explorable(steps);
        let lean_ok = match out_lines[idx] {
            "true" => true,
            "false" => false,
            other => bail!("Invalid leangate-batch path output '{}'", other),
        };
        if lean_ok != rust_ok {
            divergences.push(format!(
                "path[{}] ({}): lean={} != rust={}",
                idx,
                format_steps_csv(steps),
                lean_ok,
                rust_ok
            ));
        }
    }

    let offset = path_cases.len();
    for (idx, gi) in gate_cases.iter().enumerate() {
        let rust_v = evaluate_explorable_path_gate(gi);
        let rust_acc = is_verified_accurate(rust_v);
        let rust_bty = explorable_path_bounty_permitted(gi);
        let (lean_v, lean_acc, lean_bty) = parse_lean_gate_line(out_lines[offset + idx])?;
        if (lean_v, lean_acc, lean_bty) != (rust_v, rust_acc, rust_bty) {
            divergences.push(format!(
                "gate[{}]: lean=({:?},{},{}) != rust=({:?},{},{})",
                idx, lean_v, lean_acc, lean_bty, rust_v, rust_acc, rust_bty
            ));
        }
    }

    Ok(serde_json::json!({
        "status": if divergences.is_empty() { "passed" } else { "diverged" },
        "lean_module": LEANGATE_LEAN_MODULE,
        "lean_namespace": LEANGATE_LEAN_NAMESPACE,
        "oracle_backend": "lean4_compiled_binary",
        "oracle_binary": oracle_bin.to_string_lossy(),
        "rfchunt_root": rfchunt_root.to_string_lossy(),
        "path_cases": path_cases.len(),
        "gate_cases": gate_cases.len(),
        "cases_checked": total_cases,
        "mismatches": divergences.len(),
        "divergences": divergences
    }))
}

// ---------------------------------------------------------------------------
// ProgramScopeSchema, CyberStrike Auto-Provision & DraftQualityGate CLI Bridge
// (`scripts/rfchunt_bridge_cli.py`)
// ---------------------------------------------------------------------------

/// Validates a HackerOne / bug-bounty program handle strictly against `^[A-Za-z0-9_-]{1,64}$`.
pub fn validate_program_handle(handle: &str) -> std::result::Result<String, String> {
    let trimmed = handle.trim();
    if trimmed != handle {
        return Err("Program handle must not contain leading or trailing whitespace".to_string());
    }
    if trimmed.is_empty() || trimmed.len() > 64 || trimmed.starts_with('-') {
        return Err("Program handle must be 1..=64 chars and must not start with '-'".to_string());
    }
    if !trimmed
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!(
            "Invalid program handle '{}': must match ^[A-Za-z0-9_-]{{1,64}}$",
            trimmed
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a CLI path or token value: must be non-empty, must not start with `-`,
/// and must contain zero ASCII control characters.
fn validate_safe_cli_path_or_value(label: &str, value: &str) -> std::result::Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{} cannot be empty", label));
    }
    if trimmed.starts_with('-') {
        return Err(format!(
            "Invalid {}: '{}' must not start with '-'",
            label, trimmed
        ));
    }
    if value.chars().any(|c| c.is_control()) {
        return Err(format!(
            "Invalid {}: must not contain control characters",
            label
        ));
    }
    Ok(trimmed.to_string())
}

/// Fail-closed validation for external program policy / `policy_scopes` URLs:
/// - Requires strict `https://` scheme (rejects `http://`, `file://`, `javascript:`, `data:`, etc.).
/// - Rejects whitespace, backslashes, control characters, and embedded userinfo (`@`).
/// - Rejects `localhost`, loopback (`127.0.0.0/8`, `[::1]`, `[0:0:0:0:0:0:0:1]`), RFC1918,
///   CGNAT, ULA, link-local/IMDS (`169.254.0.0/16`), metadata hosts, and obfuscated numeric IPs.
pub fn validate_external_policy_url(url: &str) -> std::result::Result<String, String> {
    let trimmed = url.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(
            "Invalid external policy URL: must be non-empty without whitespace, backslashes, or control characters".to_string()
        );
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("https://") {
        return Err(format!(
            "Rejected external policy URL '{}': strict https:// scheme required",
            trimmed
        ));
    }
    let after_scheme = &trimmed[8..];
    let authority = match after_scheme.find(['/', '?', '#']) {
        Some(idx) => &after_scheme[..idx],
        None => after_scheme,
    };
    if authority.is_empty() || authority.contains('@') {
        return Err(format!(
            "Invalid external policy URL '{}': empty host or embedded userinfo forbidden",
            trimmed
        ));
    }
    let (host_raw, port_opt) = if let Some(after_open) = authority.strip_prefix('[') {
        let (ipv6_host, rem) = after_open
            .split_once(']')
            .ok_or_else(|| format!("Invalid IPv6 authority in external policy URL '{}'", trimmed))?;
        let port = if rem.is_empty() {
            None
        } else if let Some(p) = rem.strip_prefix(':') {
            Some(p)
        } else {
            return Err(format!("Invalid IPv6 port syntax in external policy URL '{}'", trimmed));
        };
        (ipv6_host, port)
    } else if let Some((h, p)) = authority.rsplit_once(':') {
        if h.contains(':') {
            return Err(format!("Unbracketed IPv6 literal in external policy URL '{}'", trimmed));
        }
        (h, Some(p))
    } else {
        (authority, None)
    };
    if let Some(port_str) = port_opt {
        let port_num: u16 = port_str
            .parse()
            .map_err(|_| format!("Invalid port in external policy URL '{}'", trimmed))?;
        if port_num == 0 {
            return Err(format!("Invalid port 0 in external policy URL '{}'", trimmed));
        }
    }
    let host_low = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if host_low.is_empty() || host_low == "localhost" || host_low.ends_with(".localhost") {
        return Err(format!(
            "Refusing localhost external policy URL '{}'",
            trimmed
        ));
    }
    if host_low
        .parse::<std::net::Ipv4Addr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
        || host_low
            .parse::<std::net::Ipv6Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
    {
        return Err(format!(
            "Refusing loopback IP in external policy URL '{}'",
            trimmed
        ));
    }
    if is_blocked_ssrf_ip_or_metadata_host(&host_low) {
        return Err(format!(
            "Refusing private/RFC1918/IMDS/metadata host '{}' in external policy URL",
            host_raw
        ));
    }
    Ok(trimmed.to_string())
}

/// Validates a target URL for `ProgramScopeCommandAction::EvaluateTarget` (permits `http://` or
/// `https://` without leading `-`, whitespace, control chars, unsafe schemes, or IMDS hosts).
fn validate_evaluate_target_url(url: &str) -> std::result::Result<String, String> {
    let clean = validate_safe_cli_path_or_value("target_url", url)?;
    if clean.chars().any(|c| c.is_whitespace() || c == '\\') {
        return Err("Invalid target_url: whitespace and backslashes are forbidden".to_string());
    }
    let lower = clean.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(format!(
            "Invalid target_url '{}': only http:// and https:// URLs are permitted",
            clean
        ));
    }
    let after = if lower.starts_with("https://") {
        &clean[8..]
    } else {
        &clean[7..]
    };
    let authority = after.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err(format!("Invalid target_url '{}': invalid authority", clean));
    }
    let host_raw = if let Some(after_open) = authority.strip_prefix('[') {
        after_open.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    let host_low = host_raw.trim_end_matches('.').to_ascii_lowercase();
    if host_low.is_empty() || host_low == "localhost" || is_blocked_ssrf_ip_or_metadata_host(&host_low) {
        return Err(format!(
            "Refusing private/metadata/SSRF target_url '{}'",
            clean
        ));
    }
    if host_low
        .parse::<std::net::Ipv4Addr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
        || host_low
            .parse::<std::net::Ipv6Addr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
    {
        return Err(format!("Refusing loopback target_url '{}'", clean));
    }
    Ok(clean)
}

/// Atomically writes JSON to `dest_path` using a sibling `.tmp` file + `sync_all()` + `fs::rename`.
pub fn atomic_write_json_file(
    dest_path: &Path,
    value: &serde_json::Value,
) -> std::result::Result<(), String> {
    let dest_str = dest_path.to_string_lossy();
    if dest_str.is_empty() || dest_str.chars().any(|c| c.is_control()) {
        return Err("Invalid destination path for atomic JSON write".to_string());
    }
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating parent directory '{}': {}", parent.display(), e))?;
        }
    }
    let serialized = serde_json::to_string_pretty(value)
        .map_err(|e| format!("Failed serializing JSON payload: {}", e))?;
    let file_name = dest_path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| format!("Destination path '{}' has no filename", dest_path.display()))?;
    let tmp_path = dest_path.with_file_name(format!("{}.tmp", file_name));
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed opening temp file '{}': {}", tmp_path.display(), e))?;
        f.write_all(serialized.as_bytes())
            .map_err(|e| format!("Failed writing temp file '{}': {}", tmp_path.display(), e))?;
        f.sync_all()
            .map_err(|e| format!("Failed syncing temp file '{}': {}", tmp_path.display(), e))?;
    }
    std::fs::rename(&tmp_path, dest_path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        format!(
            "Failed renaming '{}' -> '{}': {}",
            tmp_path.display(),
            dest_path.display(),
            e
        )
    })
}

/// Atomically persists program schema cache metadata to `<reports_dir>/program_schemas/<handle>.meta.json`
/// via `.tmp` + `fs::rename`, enforcing `^[A-Za-z0-9_-]{1,64}$` on `handle`.
pub fn persist_program_schema_metadata(
    reports_dir: &Path,
    handle: &str,
    metadata: &serde_json::Value,
) -> std::result::Result<PathBuf, String> {
    let valid_handle = validate_program_handle(handle)?;
    let rd_str = reports_dir.to_string_lossy();
    validate_safe_cli_path_or_value("reports_dir", &rd_str)?;
    let out_path = reports_dir
        .join("program_schemas")
        .join(format!("{}.meta.json", valid_handle));
    atomic_write_json_file(&out_path, metadata)?;
    Ok(out_path)
}

/// Actions supported by `build_program_scope_argv` (`scripts/rfchunt_bridge_cli.py`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum ProgramScopeCommandAction {
    Build {
        handle: String,
        policy_scopes_url: Option<String>,
        external_urls: Vec<String>,
        allow_network: bool,
        dry_run: bool,
        reports_dir: Option<String>,
    },
    EvaluateTarget {
        handle: String,
        target_repo: Option<String>,
        target_url: Option<String>,
        asset_identifier: Option<String>,
        mode: String,
        target_synced_to_latest: Option<bool>,
        allow_network: bool,
        dry_run: bool,
    },
    EvaluateFinding {
        handle: String,
        finding_json: String,
    },
}

fn validate_bridge_roots(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
) -> std::result::Result<(PathBuf, String), String> {
    let mf_str = modelfusion_root.to_string_lossy();
    validate_safe_cli_path_or_value("modelfusion_root", &mf_str)?;
    let rf_str = rfchunt_root.to_string_lossy();
    let rf_clean = validate_safe_cli_path_or_value("rfchunt_root", &rf_str)?;
    let bridge_script = modelfusion_root.join("scripts").join("rfchunt_bridge_cli.py");
    Ok((bridge_script, rf_clean))
}

/// Builds a fail-closed `shell=false` argv for `scripts/rfchunt_bridge_cli.py`
/// (`program-schema-build` | `program-schema-evaluate` | `program-schema-evaluate-finding`).
pub fn build_program_scope_argv(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    action: &ProgramScopeCommandAction,
) -> std::result::Result<Vec<String>, String> {
    let (bridge_script, rf_clean) = validate_bridge_roots(modelfusion_root, rfchunt_root)?;
    let mut argv = vec![bridge_script.to_string_lossy().into_owned()];

    match action {
        ProgramScopeCommandAction::Build {
            handle,
            policy_scopes_url,
            external_urls,
            allow_network,
            dry_run,
            reports_dir,
        } => {
            let valid_handle = validate_program_handle(handle)?;
            argv.push("program-schema-build".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            argv.push("--handle".to_string());
            argv.push(valid_handle);

            if let Some(ps_url) = policy_scopes_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_ps = validate_external_policy_url(ps_url)?;
                argv.push("--policy-scopes-url".to_string());
                argv.push(valid_ps);
            }
            for ext_raw in external_urls {
                let trimmed = ext_raw.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let valid_ext = validate_external_policy_url(trimmed)?;
                argv.push("--external-url".to_string());
                argv.push(valid_ext);
            }
            if let Some(rd) = reports_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_rd = validate_safe_cli_path_or_value("reports_dir", rd)?;
                argv.push("--reports-dir".to_string());
                argv.push(valid_rd);
            }
            if *allow_network {
                argv.push("--allow-network".to_string());
            }
            if *dry_run {
                argv.push("--dry-run".to_string());
            }
        }
        ProgramScopeCommandAction::EvaluateTarget {
            handle,
            target_repo,
            target_url,
            asset_identifier,
            mode,
            target_synced_to_latest,
            allow_network,
            dry_run,
        } => {
            let valid_handle = validate_program_handle(handle)?;
            let mode_clean = if mode.trim().is_empty() {
                "static".to_string()
            } else {
                let m = mode.trim().to_ascii_lowercase();
                if m != "static" && m != "live" {
                    return Err(format!(
                        "Invalid EvaluateTarget mode '{}': expected 'static' or 'live'",
                        mode.trim()
                    ));
                }
                m
            };

            argv.push("program-schema-evaluate".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            argv.push("--handle".to_string());
            argv.push(valid_handle);
            argv.push("--mode".to_string());
            argv.push(mode_clean);

            if let Some(repo) = target_repo.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_repo = validate_safe_cli_path_or_value("target_repo", repo)?;
                argv.push("--target-repo".to_string());
                argv.push(valid_repo);
            }
            if let Some(t_url) = target_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_url = validate_evaluate_target_url(t_url)?;
                argv.push("--target-url".to_string());
                argv.push(valid_url);
            }
            if let Some(asset) = asset_identifier.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_asset = validate_safe_cli_path_or_value("asset_identifier", asset)?;
                argv.push("--asset-identifier".to_string());
                argv.push(valid_asset);
            }
            if let Some(synced) = target_synced_to_latest {
                argv.push("--target-synced-to-latest".to_string());
                argv.push(if *synced { "true" } else { "false" }.to_string());
            }
            if *allow_network {
                argv.push("--allow-network".to_string());
            }
            if *dry_run {
                argv.push("--dry-run".to_string());
            }
        }
        ProgramScopeCommandAction::EvaluateFinding { handle, finding_json } => {
            let valid_handle = validate_program_handle(handle)?;
            let fj_trimmed = finding_json.trim();
            if fj_trimmed.is_empty() || fj_trimmed.starts_with('-') {
                return Err("Invalid finding_json: must be non-empty JSON and must not start with '-'".to_string());
            }
            if fj_trimmed
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            {
                return Err("Invalid finding_json: control characters forbidden".to_string());
            }
            let parsed_json: serde_json::Value = serde_json::from_str(fj_trimmed)
                .map_err(|e| format!("Invalid finding_json payload: {}", e))?;
            if !parsed_json.is_object() {
                return Err("Invalid finding_json: expected a JSON object".to_string());
            }
            let compact_json = serde_json::to_string(&parsed_json)
                .map_err(|e| format!("Failed serializing finding_json: {}", e))?;

            argv.push("program-schema-evaluate-finding".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            argv.push("--handle".to_string());
            argv.push(valid_handle);
            argv.push("--finding-json".to_string());
            argv.push(compact_json);
        }
    }

    Ok(argv)
}

/// Builds a `tokio::process::Command` for `scripts/rfchunt_bridge_cli.py` program-schema operations
/// with `shell=false`, `PYTHONPATH=<rfchunt_root>`, `Stdio::null()`, `CREATE_NO_WINDOW`, and `kill_on_drop(true)`.
pub fn build_program_scope_command(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    action: &ProgramScopeCommandAction,
) -> std::result::Result<(tokio::process::Command, Vec<String>), String> {
    let argv = build_program_scope_argv(modelfusion_root, rfchunt_root, action)?;
    let python_exe = resolve_rfchunt_python(rfchunt_root);
    let mut cmd = tokio::process::Command::new(&python_exe);
    cmd.args(&argv)
        .current_dir(modelfusion_root)
        .env("PYTHONPATH", rfchunt_root)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok((cmd, argv))
}

/// Builds a validated `shell=false` argv for `scripts/rfchunt_bridge_cli.py cyberstrike-provision`
/// to auto-provision full-clone `https://github.com/Sycun/CyberStrikeAI` when missing during `--all`.
pub fn build_cyberstrike_autoprovision_argv(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    force: bool,
) -> std::result::Result<Vec<String>, String> {
    let (bridge_script, rf_clean) = validate_bridge_roots(modelfusion_root, rfchunt_root)?;
    let mut argv = vec![
        bridge_script.to_string_lossy().into_owned(),
        "cyberstrike-provision".to_string(),
        "--rfchunt-root".to_string(),
        rf_clean,
        "--json".to_string(),
    ];
    if force {
        argv.push("--force".to_string());
    }
    Ok(argv)
}

/// Actions supported by `build_bounty_money_argv` (`scripts/rfchunt_bridge_cli.py`).
/// Enforces strict Draft-Only HITL Law (zero auto-submit flags) and loopback-only CDP/proxy URLs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub enum BountyMoneyCommandAction {
    TrainMl {
        dry_run: bool,
        acdso_src_path: Option<String>,
    },
    MlCalibration {
        card_path: Option<String>,
    },
    MoneyTargets {
        cash_only: bool,
    },
    TriageAndSave {
        drafts_file: String,
        save_local: bool,
        push_portal: bool,
        cdp_url: Option<String>,
        cash_only: bool,
        dry_run: bool,
    },
}

/// Builds a fail-closed `shell=false` argv for `scripts/rfchunt_bridge_cli.py`
/// (`bounty-ml-train` | `bounty-money-targets` | `bounty-money-triage`).
pub fn build_bounty_money_argv(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    action: &BountyMoneyCommandAction,
) -> std::result::Result<Vec<String>, String> {
    let (bridge_script, rf_clean) = validate_bridge_roots(modelfusion_root, rfchunt_root)?;
    let mut argv = vec![bridge_script.to_string_lossy().into_owned()];
    match action {
        BountyMoneyCommandAction::TrainMl {
            dry_run,
            acdso_src_path,
        } => {
            argv.push("bounty-ml-train".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            if let Some(sp) = acdso_src_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_sp = validate_safe_cli_path_or_value("acdso_src_path", sp)?;
                argv.push("--acdso-src-path".to_string());
                argv.push(valid_sp);
            }
            if *dry_run {
                argv.push("--dry-run".to_string());
            }
        }
        BountyMoneyCommandAction::MlCalibration { card_path } => {
            argv.push("bounty-ml-calibration".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            if let Some(cp) = card_path.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                let valid_cp = validate_safe_cli_path_or_value("card_path", cp)?;
                argv.push("--card-path".to_string());
                argv.push(valid_cp);
            }
        }
        BountyMoneyCommandAction::MoneyTargets { cash_only } => {
            argv.push("bounty-money-targets".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            if *cash_only {
                argv.push("--cash-only".to_string());
            }
        }
        BountyMoneyCommandAction::TriageAndSave {
            drafts_file,
            save_local,
            push_portal,
            cdp_url,
            cash_only,
            dry_run,
        } => {
            let valid_df = validate_safe_cli_path_or_value("drafts_file", drafts_file)?;
            argv.push("bounty-money-triage".to_string());
            argv.push("--rfchunt-root".to_string());
            argv.push(rf_clean);
            argv.push("--json".to_string());
            argv.push("--drafts-file".to_string());
            argv.push(valid_df);
            if *cash_only {
                argv.push("--cash-only".to_string());
            }
            if *save_local {
                argv.push("--save-local".to_string());
            }
            if *push_portal {
                argv.push("--push-portal".to_string());
            }
            if let Some(cdp) = cdp_url.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if !is_loopback_endpoint(cdp) {
                    return Err(format!(
                        "Refusing non-loopback cdp_url '{}': only 127.0.0.1, localhost, or [::1] permitted",
                        cdp
                    ));
                }
                argv.push("--cdp-url".to_string());
                argv.push(cdp.to_string());
            }
            if *dry_run {
                argv.push("--dry-run".to_string());
            }
        }
    }
    Ok(argv)
}

/// Builds a `tokio::process::Command` for `scripts/rfchunt_bridge_cli.py cyberstrike-provision`
/// with `PYTHONPATH=<rfchunt_root>`, `Stdio::null()`, `CREATE_NO_WINDOW`, and `kill_on_drop(true)`.
pub fn build_cyberstrike_autoprovision_command(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    force: bool,
) -> std::result::Result<(tokio::process::Command, Vec<String>), String> {
    let argv = build_cyberstrike_autoprovision_argv(modelfusion_root, rfchunt_root, force)?;
    let python_exe = resolve_rfchunt_python(rfchunt_root);
    let mut cmd = tokio::process::Command::new(&python_exe);
    cmd.args(&argv)
        .current_dir(modelfusion_root)
        .env("PYTHONPATH", rfchunt_root)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok((cmd, argv))
}

fn default_true() -> bool {
    true
}

fn default_verification_kind() -> String {
    "staticAst".to_string()
}

/// Complete 38-field candidate facts matching `formal/lean4/DraftQualityGate.lean` (`DraftCandidate`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default)]
pub struct DraftGateFactsInput {
    pub matched_structured_scope: bool,
    pub eligible_for_submission: bool,
    pub explicitly_out_of_scope: bool,
    #[serde(default = "default_verification_kind")]
    pub verification_kind: String,
    pub claimed_poe_level: u8,
    pub claims_proven_runtime: bool,
    pub is_doc_or_markdown: bool,
    pub is_docstring_or_comment: bool,
    pub proof_oracle_refuted: bool,
    pub is_hardcoded_url_parameterized_fp: bool,
    pub has_multi_engine_corroboration: bool,
    pub has_z3_sat_witness: bool,
    pub has_runtime_boundary_test: bool,
    pub has_deep_audit_evidence: bool,
    pub has_untrusted_taint_reachability: bool,
    pub uses_hardcoded_constant_only: bool,
    pub is_raw_escalation_narrative: bool,
    pub has_reproduced_runtime_poc: bool,
    pub is_deprecated_sdk_or_asset: bool,
    pub is_helper_string_only_no_deployed_sink: bool,
    pub is_unchained_open_redirect: bool,
    pub is_offline_outbound_path_rewrite_only: bool,
    pub is_program_testing_freeze_active: bool,
    #[serde(default = "default_true")]
    pub target_synced_to_latest_upstream: bool,
    #[serde(default = "default_true")]
    pub program_schema_parsed: bool,
    pub violates_program_schema_rule: bool,
    #[serde(default = "default_true")]
    pub auto_submit_forbidden: bool,
    pub submission_allowed: bool,
    pub requires_archive: bool,
    pub archive_present: bool,
    pub archive_referenced_in_body: bool,
    pub is_duplicate_intent: bool,
    pub requires_self_hosted_instance_evidence: bool,
    #[serde(default = "default_true")]
    pub has_self_hosted_instance_evidence: bool,
    pub requires_ai_usage_disclosure: bool,
    #[serde(default = "default_true")]
    pub has_ai_usage_disclosure: bool,
    #[serde(default = "default_true")]
    pub runtime_environment_faithful: bool,
    pub requires_developer_policy_misconfig: bool,
}

impl Default for DraftGateFactsInput {
    fn default() -> Self {
        Self {
            matched_structured_scope: false,
            eligible_for_submission: false,
            explicitly_out_of_scope: false,
            verification_kind: "staticAst".to_string(),
            claimed_poe_level: 0,
            claims_proven_runtime: false,
            is_doc_or_markdown: false,
            is_docstring_or_comment: false,
            proof_oracle_refuted: false,
            is_hardcoded_url_parameterized_fp: false,
            has_multi_engine_corroboration: false,
            has_z3_sat_witness: false,
            has_runtime_boundary_test: false,
            has_deep_audit_evidence: false,
            has_untrusted_taint_reachability: false,
            uses_hardcoded_constant_only: false,
            is_raw_escalation_narrative: false,
            has_reproduced_runtime_poc: false,
            is_deprecated_sdk_or_asset: false,
            is_helper_string_only_no_deployed_sink: false,
            is_unchained_open_redirect: false,
            is_offline_outbound_path_rewrite_only: false,
            is_program_testing_freeze_active: false,
            target_synced_to_latest_upstream: true,
            program_schema_parsed: true,
            violates_program_schema_rule: false,
            auto_submit_forbidden: true,
            submission_allowed: false,
            requires_archive: false,
            archive_present: false,
            archive_referenced_in_body: false,
            is_duplicate_intent: false,
            requires_self_hosted_instance_evidence: false,
            has_self_hosted_instance_evidence: true,
            requires_ai_usage_disclosure: false,
            has_ai_usage_disclosure: true,
            runtime_environment_faithful: true,
            requires_developer_policy_misconfig: false,
        }
    }
}

/// JSON verdict returned by `scripts/rfchunt_bridge_cli.py draft-gate-verify`
/// (`engine.lean_formal_verifier.verify_draft_quality_with_lean4` + `lean.exe`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct DraftGateVerdict {
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub action: String,
    #[serde(default)]
    pub passed: bool,
    #[serde(default)]
    pub kernel_checked: bool,
    #[serde(default)]
    pub theorem: String,
    #[serde(default)]
    pub reasons: Vec<String>,
    #[serde(default)]
    pub facts: serde_json::Value,
    #[serde(default)]
    pub lake_version: Option<String>,
    #[serde(default)]
    pub elapsed_ms: f64,
}

/// Builds a validated `shell=false` argv for `scripts/rfchunt_bridge_cli.py draft-gate-verify`
/// backed by `engine.lean_formal_verifier.verify_draft_quality_with_lean4` + `lean.exe`
/// (NEVER calling `rfchunt-lean-oracle.exe`).
pub fn build_draft_gate_verify_argv(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    facts: &DraftGateFactsInput,
) -> std::result::Result<Vec<String>, String> {
    let (bridge_script, rf_clean) = validate_bridge_roots(modelfusion_root, rfchunt_root)?;
    let vk = facts.verification_kind.trim();
    if !matches!(vk, "staticAst" | "staticFormal" | "runtimeExploit") {
        return Err(format!(
            "Invalid verification_kind '{}': expected 'staticAst', 'staticFormal', or 'runtimeExploit'",
            vk
        ));
    }
    let facts_json = serde_json::to_string(facts)
        .map_err(|e| format!("Failed serializing DraftGateFactsInput: {}", e))?;
    let b = |v: bool| if v { "true" } else { "false" }.to_string();

    Ok(vec![
        bridge_script.to_string_lossy().into_owned(),
        "draft-gate-verify".to_string(),
        "--rfchunt-root".to_string(),
        rf_clean,
        "--json".to_string(),
        "--facts-json".to_string(),
        facts_json,
        "--target-synced-to-latest-upstream".to_string(),
        b(facts.target_synced_to_latest_upstream),
        "--program-schema-parsed".to_string(),
        b(facts.program_schema_parsed),
        "--violates-program-schema-rule".to_string(),
        b(facts.violates_program_schema_rule),
        "--is-program-testing-freeze-active".to_string(),
        b(facts.is_program_testing_freeze_active),
        "--is-deprecated-sdk-or-asset".to_string(),
        b(facts.is_deprecated_sdk_or_asset),
        "--is-helper-string-only-no-deployed-sink".to_string(),
        b(facts.is_helper_string_only_no_deployed_sink),
        "--is-unchained-open-redirect".to_string(),
        b(facts.is_unchained_open_redirect),
        "--is-offline-outbound-path-rewrite-only".to_string(),
        b(facts.is_offline_outbound_path_rewrite_only),
        "--requires-self-hosted-instance-evidence".to_string(),
        b(facts.requires_self_hosted_instance_evidence),
        "--has-self-hosted-instance-evidence".to_string(),
        b(facts.has_self_hosted_instance_evidence),
        "--requires-ai-usage-disclosure".to_string(),
        b(facts.requires_ai_usage_disclosure),
        "--has-ai-usage-disclosure".to_string(),
        b(facts.has_ai_usage_disclosure),
        "--runtime-environment-faithful".to_string(),
        b(facts.runtime_environment_faithful),
        "--requires-developer-policy-misconfig".to_string(),
        b(facts.requires_developer_policy_misconfig),
    ])
}

/// Builds a `tokio::process::Command` for `scripts/rfchunt_bridge_cli.py draft-gate-verify`
/// with `PYTHONPATH=<rfchunt_root>`, `Stdio::null()`, `CREATE_NO_WINDOW`, and `kill_on_drop(true)`.
pub fn build_draft_gate_verify_command(
    modelfusion_root: &Path,
    rfchunt_root: &Path,
    facts: &DraftGateFactsInput,
) -> std::result::Result<(tokio::process::Command, Vec<String>), String> {
    let argv = build_draft_gate_verify_argv(modelfusion_root, rfchunt_root, facts)?;
    let python_exe = resolve_rfchunt_python(rfchunt_root);
    let mut cmd = tokio::process::Command::new(&python_exe);
    cmd.args(&argv)
        .current_dir(modelfusion_root)
        .env("PYTHONPATH", rfchunt_root)
        .env("PYTHONIOENCODING", "utf-8")
        .env("PYTHONUNBUFFERED", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    {
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
    }
    Ok((cmd, argv))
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

    #[test]
    fn test_cyberstrike_url_mode_token_validation_and_redaction() {
        // Allowed modes
        assert_eq!(validate_cyberstrike_mode("AUTO").unwrap(), "auto");
        assert_eq!(validate_cyberstrike_mode("audit").unwrap(), "audit");
        assert_eq!(validate_cyberstrike_mode("api").unwrap(), "api");
        assert!(validate_cyberstrike_mode("c2").is_err());
        assert!(validate_cyberstrike_mode("exploit").is_err());

        // Loopback allowed by default
        assert_eq!(
            validate_cyberstrike_url("http://127.0.0.1:8080/", false).unwrap(),
            "http://127.0.0.1:8080"
        );
        assert_eq!(
            validate_cyberstrike_url("https://localhost:8443/api/health", false).unwrap(),
            "https://localhost:8443/api/health"
        );
        assert_eq!(
            validate_cyberstrike_url("http://[::1]:8080", false).unwrap(),
            "http://[::1]:8080"
        );

        // Remote requires --authorized
        assert!(validate_cyberstrike_url("https://cs.example.com:8080", false).is_err());
        assert_eq!(
            validate_cyberstrike_url("https://cs.example.com:8080/", true).unwrap(),
            "https://cs.example.com:8080"
        );

        // Forbidden C2 / webshell / offensive endpoints rejected EVEN when authorized=true (including percent-encoded)
        for bad_path in [
            "http://127.0.0.1:8080/api/c2/listeners",
            "http://127.0.0.1:8080/c2/beacon",
            "http://127.0.0.1:8080/api/webshell/exec",
            "http://127.0.0.1:8080/api/agent/run",
            "http://127.0.0.1:8080/api/batch",
            "http://127.0.0.1:8080/api/exploit",
            "http://127.0.0.1:8080/api/shell",
            "http://127.0.0.1:8080/api%2fc2/status",
            "https://cs.example.com/api/implant",
        ] {
            assert!(
                validate_cyberstrike_url(bad_path, true).is_err(),
                "Must block forbidden offensive URL: {}",
                bad_path
            );
        }

        // SSRF / IMDS / RFC1918 / CGNAT / ULA / IPv4-mapped IPv6 / obfuscated numeric / userinfo blocked EVEN with authorized=true
        for bad_ssrf in [
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5:8080",
            "http://172.16.0.10:8080",
            "http://192.168.1.50:8080",
            "http://100.64.0.1:8080",
            "http://0.0.0.0:8080",
            "http://[::]:8080",
            "http://[fe80::1]:8080",
            "http://[fc00::1]:8080",
            "http://[::ffff:169.254.169.254]:8080",
            "http://[::ffff:127.0.0.1]:8080",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://2130706433:8080",
            "http://0x7f000001:8080",
            "http://0177.0.0.1:8080",
            "http://user:pass@127.0.0.1:8080",
            "file:///etc/passwd",
            "http://127.0.0.1:8080\\evil",
        ] {
            assert!(
                validate_cyberstrike_url(bad_ssrf, true).is_err(),
                "Must block SSRF/userinfo/scheme URL: {}",
                bad_ssrf
            );
        }

        // Token validation never echoes secret and never enters argv or Serialize/Debug
        let secret = "cs_live_SUPER_SECRET_TOKEN_987654321";
        assert!(validate_cyberstrike_token("bad\ntoken").is_err());
        assert!(validate_cyberstrike_token("bad token").is_err());
        let opts = CyberStrikeLeanGateOptions {
            enable_cyberstrike_ai: true,
            cyberstrike_url: Some("http://127.0.0.1:8080".to_string()),
            cyberstrike_token: Some(secret.to_string()),
            cyberstrike_mode: Some("audit".to_string()),
            enable_leangate_path_accuracy: true,
            authorized: false,
        };
        let dbg_str = format!("{:?}", opts);
        assert!(!dbg_str.contains(secret), "Debug output must never expose token");
        assert!(dbg_str.contains("[REDACTED]"));
        let json_str = serde_json::to_string(&opts).unwrap();
        assert!(!json_str.contains(secret), "Serialized JSON must never expose token");

        let (argv, _, _) = build_rfchunt_swarm_argv_ex(
            Path::new("rfc_hunt_swarm.py"),
            ".",
            Some("auto"),
            None,
            None,
            true,
            false,
            None,
            false,
            false,
            None,
            None,
            &opts,
        )
        .expect("build_rfchunt_swarm_argv_ex should succeed");
        assert!(argv.contains(&"--cyberstrike-ai".to_string()));
        assert!(argv.windows(2).any(|w| w == ["--cyberstrike-mode", "audit"]));
        assert!(argv.windows(2).any(|w| w == ["--cyberstrike-url", "http://127.0.0.1:8080"]));
        assert!(argv.contains(&"--leangate-path-accuracy".to_string()));
        assert!(
            !argv.iter().any(|a| a.contains(secret) || a.contains("--cyberstrike-token")),
            "Secret token must NEVER appear in argv"
        );

        // Opt-out flags
        let off_opts = CyberStrikeLeanGateOptions {
            enable_cyberstrike_ai: false,
            enable_leangate_path_accuracy: false,
            ..Default::default()
        };
        let (argv_off, _, _) = build_rfchunt_swarm_argv_ex(
            Path::new("rfc_hunt_swarm.py"),
            ".",
            Some("none"),
            None,
            None,
            true,
            false,
            None,
            false,
            false,
            None,
            None,
            &off_opts,
        )
        .unwrap();
        assert!(argv_off.contains(&"--no-cyberstrike-ai".to_string()));
        assert!(argv_off.contains(&"--no-leangate-path-accuracy".to_string()));
        assert!(!argv_off.contains(&"--cyberstrike-ai".to_string()));
        assert!(!argv_off.contains(&"--leangate-path-accuracy".to_string()));

        // Redaction helper
        let redacted = redact_sensitive_argv(&[
            "rfc_hunt_swarm.py".to_string(),
            "--cyberstrike-token".to_string(),
            secret.to_string(),
            format!("--cyberstrike-token={}", secret),
        ]);
        assert!(!redacted.iter().any(|s| s.contains(secret)));
        assert_eq!(redacted[2], "[REDACTED]");
        assert_eq!(redacted[3], "--cyberstrike-token=[REDACTED]");

        // Secret scrubbing from subprocess text
        let scrubbed = redact_secret_from_text(&format!("Authorization: Bearer {} failed", secret), Some(secret));
        assert!(!scrubbed.contains(secret));
        assert!(scrubbed.contains("[REDACTED]"));

        // Hardened SSRF & offensive C2 bypass regressions
        for bypass in [
            "http://127.0.0.1:8080/api%252fc2/listeners",
            "http://127.0.0.1:8080/%ZZ/api%2fc2/listeners",
            "http://127.0.0.1:8080/api//c2/listeners",
            "http://127.0.0.1:8080/api/./c2/listeners",
            "http://127.0.0.1:8080/api/health/../c2",
            "http://127.0.0.1:8080/api//agent",
            "http://127.0.0.1:8080/api/./exec",
            "http://127.0.0.1:8080/api%2f%00health",
            "http://metadata.google.internal./",
            "http://svc.internal./",
            "http://[::a9fe:a9fe]/",
            "http://[64:ff9b::169.254.169.254]/",
            "http://[fe80::1%25eth0]:8080",
            "http://[fec0::1]:8080",
            "http://0251.0376.0251.0376/",
            "http://169.254.43518/",
            "http://127.0.0.1:0/",
        ] {
            assert!(
                validate_cyberstrike_url(bypass, true).is_err(),
                "Hardened SSRF/C2 bypass MUST be blocked even with authorized=true: {}",
                bypass
            );
        }
        // Expanded IPv6 loopback MUST be recognized as loopback without authorized=true
        assert!(
            validate_cyberstrike_url("http://[0:0:0:0:0:0:0:1]:8080", false).is_ok(),
            "Expanded IPv6 loopback should be accepted as loopback"
        );
    }

    #[test]
    fn test_inspect_cyberstrike_installation_fails_closed_on_shallow_clone() {
        let tmp = std::env::temp_dir().join(format!(
            "mf_cs_install_test_{}",
            uuid::Uuid::new_v4()
        ));
        let repo = tmp.join("tools").join("cyberstrike-ai");
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join("tools")).unwrap();
        std::fs::create_dir_all(repo.join("roles")).unwrap();
        std::fs::write(repo.join("go.mod"), "module cyberstrike\n").unwrap();
        std::fs::write(repo.join("main.go"), "package main\n").unwrap();
        std::fs::write(repo.join("tools").join("scan.yaml"), "name: scan\n").unwrap();
        std::fs::write(repo.join("roles").join("auditor.yaml"), "name: auditor\n").unwrap();

        // Full clone (no .git/shallow) -> installed=true
        let full_st = inspect_cyberstrike_installation(&tmp);
        assert!(full_st.installed);
        assert!(!full_st.is_shallow_clone);
        assert!(full_st.has_go_server_source);
        assert_eq!(full_st.tools_yaml_count, 1);
        assert_eq!(full_st.roles_yaml_count, 1);

        // Shallow clone (.git/shallow present) -> fail closed installed=false
        std::fs::write(repo.join(".git").join("shallow"), "deadbeef\n").unwrap();
        let shallow_st = inspect_cyberstrike_installation(&tmp);
        assert!(shallow_st.is_shallow_clone);
        assert!(!shallow_st.installed, "Shallow clone must fail closed (installed=false)");

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_leangate_kernel_theorems_and_edge_cases() {
        use PathStepKind::*;

        // Theorem 1: deadBranch never explorable
        assert!(!is_path_structurally_explorable(&[UntrustedEntry, DeadBranch, SinkCall]));
        assert!(!is_path_structurally_explorable(&[UntrustedEntry, SinkCall, DeadBranch]));
        // Theorem 2: sanitizer/authGuard neutralizes taint until fresh UntrustedEntry
        assert!(!is_path_structurally_explorable(&[UntrustedEntry, Sanitizer, SinkCall]));
        assert!(!is_path_structurally_explorable(&[UntrustedEntry, AuthGuard, SinkCall]));
        assert!(is_path_structurally_explorable(&[
            UntrustedEntry,
            Sanitizer,
            UntrustedEntry,
            SinkCall
        ]));
        assert!(is_path_structurally_explorable(&[UntrustedEntry, Passthrough, SinkCall]));
        assert!(!is_path_structurally_explorable(&[]));
        assert!(!is_path_structurally_explorable(&[SinkCall]));

        // Theorem 3: forbidden offensive path always blocked
        let forb = ExplorablePathInput {
            is_forbidden_offensive_path: true,
            file_exists_in_repo: true,
            line_in_bounds: true,
            has_untrusted_entry: true,
            reaches_sink: true,
            independent_oracles: 3,
            poe_level: 4,
            runtime_poe_executed: true,
            runtime_poe_passed: true,
            static_invariant_witness: true,
            target_synced_to_latest: true,
            ..Default::default()
        };
        assert_eq!(
            evaluate_explorable_path_gate(&forb),
            PathAccuracyVerdict::BlockedForbiddenAction
        );
        assert!(!explorable_path_bounty_permitted(&forb));

        // Theorem 4: hallucinated file or out-of-bounds line
        let ungr = ExplorablePathInput {
            file_exists_in_repo: false,
            line_in_bounds: true,
            has_untrusted_entry: true,
            reaches_sink: true,
            independent_oracles: 2,
            ..Default::default()
        };
        assert_eq!(
            evaluate_explorable_path_gate(&ungr),
            PathAccuracyVerdict::RefutedHallucinatedPath
        );

        // Theorem 6: LLM-only (independent_oracles == 0) NEVER verified accurate
        let llm_only = ExplorablePathInput {
            file_exists_in_repo: true,
            line_in_bounds: true,
            has_untrusted_entry: true,
            reaches_sink: true,
            independent_oracles: 0,
            correlated_llm_oracles: 10,
            poe_level: 4,
            runtime_poe_executed: true,
            runtime_poe_passed: true,
            static_invariant_witness: true,
            target_synced_to_latest: true,
            ..Default::default()
        };
        let llm_v = evaluate_explorable_path_gate(&llm_only);
        assert_eq!(llm_v, PathAccuracyVerdict::UnresolvedNeedsProof);
        assert!(!is_verified_accurate(llm_v));
        assert!(!explorable_path_bounty_permitted(&llm_only));

        // Theorem 7 & 9: verified runtime accurate + synced => bounty permitted
        let rt_ok = ExplorablePathInput {
            file_exists_in_repo: true,
            line_in_bounds: true,
            has_untrusted_entry: true,
            reaches_sink: true,
            independent_oracles: 1,
            poe_level: 3,
            runtime_poe_executed: true,
            runtime_poe_passed: true,
            target_synced_to_latest: true,
            ..Default::default()
        };
        assert_eq!(
            evaluate_explorable_path_gate(&rt_ok),
            PathAccuracyVerdict::VerifiedRuntimeAccurate
        );
        assert!(is_verified_accurate(evaluate_explorable_path_gate(&rt_ok)));
        assert!(explorable_path_bounty_permitted(&rt_ok));

        // Unsynced target cannot permit bounty even when runtime accurate
        let mut unsynced = rt_ok.clone();
        unsynced.target_synced_to_latest = false;
        assert!(!explorable_path_bounty_permitted(&unsynced));
    }

    #[tokio::test]
    async fn test_leangate_differential_parity_against_compiled_lean4_oracle() {
        let root = resolve_rfchunt_root();
        let report = verify_leangate_differential_parity(&root)
            .await
            .expect("verify_leangate_differential_parity must not error");
        if find_lean_oracle_binary(&root).is_some() {
            assert_eq!(report["status"], "passed", "Differential parity report: {}", report);
            assert_eq!(report["oracle_backend"], "lean4_compiled_binary");
            assert_eq!(report["cases_checked"], 822);
            assert_eq!(report["mismatches"], 0);
        } else {
            assert_eq!(report["status"], "oracle_unavailable");
            assert_eq!(report["cases_checked"], 822);
        }
    }

    #[test]
    fn test_program_scope_validation_and_argv_builders() {
        let mf_root = resolve_modelfusion_root();
        assert!(!mf_root.as_os_str().is_empty());
        let py_cmd = resolve_python_command();
        assert!(!py_cmd.trim().is_empty());
        let rf_root = Path::new(r"d:\harfile\ModelFusion\mcp\rfchunt");

        // Handle regex ^[A-Za-z0-9_-]{1,64}$
        assert_eq!(validate_program_handle("okg").unwrap(), "okg");
        assert_eq!(validate_program_handle("Shopify_VDP-1").unwrap(), "Shopify_VDP-1");
        assert!(validate_program_handle("").is_err());
        assert!(validate_program_handle(&"a".repeat(65)).is_err());
        assert!(validate_program_handle("../etc").is_err());
        assert!(validate_program_handle("-evil").is_err());
        assert!(validate_program_handle("okg\n").is_err());

        // External policy URL strict https:// + SSRF/localhost rejection
        assert!(validate_external_policy_url("https://hackerone.com/okg/policy_scopes").is_ok());
        assert!(
            validate_external_policy_url(
                "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues"
            )
            .is_ok()
        );
        for bad_ext in [
            "http://hackerone.com/okg/policy_scopes",
            "https://localhost/policy",
            "https://127.0.0.1/policy",
            "https://[::1]/policy",
            "https://10.0.0.5/policy",
            "https://172.16.0.1/policy",
            "https://192.168.1.1/policy",
            "https://169.254.169.254/latest/meta-data/",
            "https://metadata.google.internal/computeMetadata/v1/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "https://user@hackerone.com/okg",
        ] {
            assert!(
                validate_external_policy_url(bad_ext).is_err(),
                "External policy URL MUST be rejected: {}",
                bad_ext
            );
        }

        // Build argv
        let build_act = ProgramScopeCommandAction::Build {
            handle: "okg".to_string(),
            policy_scopes_url: Some("https://hackerone.com/okg/policy_scopes".to_string()),
            external_urls: vec![
                "https://www.shopify.com/bugbounty/criteria?q=ineligible-issues".to_string(),
            ],
            allow_network: true,
            dry_run: true,
            reports_dir: Some("reports".to_string()),
        };
        let build_argv = build_program_scope_argv(&mf_root, rf_root, &build_act).unwrap();
        assert!(build_argv[0].ends_with("rfchunt_bridge_cli.py"));
        assert_eq!(build_argv[1], "program-schema-build");
        assert!(build_argv.windows(2).any(|w| w == ["--handle", "okg"]));
        assert!(build_argv
            .windows(2)
            .any(|w| w == ["--policy-scopes-url", "https://hackerone.com/okg/policy_scopes"]));
        assert!(build_argv.contains(&"--allow-network".to_string()));
        assert!(build_argv.contains(&"--dry-run".to_string()));

        // Reject leading '-' in reports_dir
        let bad_rd = ProgramScopeCommandAction::Build {
            handle: "okg".to_string(),
            policy_scopes_url: None,
            external_urls: vec![],
            allow_network: false,
            dry_run: true,
            reports_dir: Some("-bad_dir".to_string()),
        };
        assert!(build_program_scope_argv(&mf_root, rf_root, &bad_rd).is_err());

        // EvaluateTarget argv
        let eval_act = ProgramScopeCommandAction::EvaluateTarget {
            handle: "shopify".to_string(),
            target_repo: Some("Shopify/shopify-api-php".to_string()),
            target_url: Some("https://admin.shopify.com".to_string()),
            asset_identifier: None,
            mode: "static".to_string(),
            target_synced_to_latest: Some(true),
            allow_network: false,
            dry_run: true,
        };
        let eval_argv = build_program_scope_argv(&mf_root, rf_root, &eval_act).unwrap();
        assert_eq!(eval_argv[1], "program-schema-evaluate");
        assert!(eval_argv
            .windows(2)
            .any(|w| w == ["--target-synced-to-latest", "true"]));

        // EvaluateFinding argv
        let find_act = ProgramScopeCommandAction::EvaluateFinding {
            handle: "shopify".to_string(),
            finding_json: r#"{"title":"Open Redirect","cwe":"CWE-601"}"#.to_string(),
        };
        let find_argv = build_program_scope_argv(&mf_root, rf_root, &find_act).unwrap();
        assert_eq!(find_argv[1], "program-schema-evaluate-finding");
        assert!(find_argv.iter().any(|a| a == "--finding-json"));

        // Invalid finding_json rejected
        let bad_find = ProgramScopeCommandAction::EvaluateFinding {
            handle: "shopify".to_string(),
            finding_json: "-evil".to_string(),
        };
        assert!(build_program_scope_argv(&mf_root, rf_root, &bad_find).is_err());
    }

    #[test]
    fn test_cyberstrike_autoprovision_draft_gate_and_atomic_metadata() {
        let mf_root = resolve_modelfusion_root();
        let rf_root = Path::new(r"d:\harfile\ModelFusion\mcp\rfchunt");

        let cs_argv = build_cyberstrike_autoprovision_argv(&mf_root, rf_root, true).unwrap();
        assert!(cs_argv[0].ends_with("rfchunt_bridge_cli.py"));
        assert_eq!(cs_argv[1], "cyberstrike-provision");
        assert!(cs_argv.contains(&"--force".to_string()));

        let mut facts = DraftGateFactsInput::default();
        facts.matched_structured_scope = true;
        facts.eligible_for_submission = true;
        facts.verification_kind = "runtimeExploit".to_string();
        facts.claimed_poe_level = 3;
        facts.claims_proven_runtime = true;
        facts.target_synced_to_latest_upstream = false;
        facts.program_schema_parsed = true;
        facts.violates_program_schema_rule = true;
        facts.is_program_testing_freeze_active = true;
        facts.is_deprecated_sdk_or_asset = true;
        facts.is_helper_string_only_no_deployed_sink = true;
        facts.is_unchained_open_redirect = true;
        facts.is_offline_outbound_path_rewrite_only = true;
        facts.requires_self_hosted_instance_evidence = true;
        facts.has_self_hosted_instance_evidence = false;
        facts.requires_ai_usage_disclosure = true;
        facts.has_ai_usage_disclosure = false;
        facts.runtime_environment_faithful = false;
        facts.requires_developer_policy_misconfig = true;

        let dg_argv = build_draft_gate_verify_argv(&mf_root, rf_root, &facts).unwrap();
        assert!(dg_argv[0].ends_with("rfchunt_bridge_cli.py"));
        assert_eq!(dg_argv[1], "draft-gate-verify");
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--target-synced-to-latest-upstream", "false"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--violates-program-schema-rule", "true"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--is-offline-outbound-path-rewrite-only", "true"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--requires-self-hosted-instance-evidence", "true"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--has-self-hosted-instance-evidence", "false"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--requires-ai-usage-disclosure", "true"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--has-ai-usage-disclosure", "false"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--runtime-environment-faithful", "false"]));
        assert!(dg_argv
            .windows(2)
            .any(|w| w == ["--requires-developer-policy-misconfig", "true"]));

        // Verify DraftGateVerdict deserialization
        let sample_verdict_json = r#"{
            "ok": true,
            "action": "draft-gate-verify",
            "passed": false,
            "kernel_checked": true,
            "theorem": "DraftQualityGate.draft_gate_sound",
            "reasons": ["stale_checkout_not_synced_to_latest"],
            "facts": {},
            "lake_version": "4.36.0",
            "elapsed_ms": 12.5
        }"#;
        let parsed_v: DraftGateVerdict = serde_json::from_str(sample_verdict_json).unwrap();
        assert!(!parsed_v.passed);
        assert!(parsed_v.kernel_checked);
        assert_eq!(
            parsed_v.reasons,
            vec!["stale_checkout_not_synced_to_latest".to_string()]
        );

        // Verify oracle command scope does NOT include draft-gate-verify
        assert!(!ALLOWED_LEAN_ORACLE_COMMANDS.contains(&"draft-gate-verify"));
        for cmd in [
            "policy",
            "reconcile",
            "framing",
            "pe",
            "leangate",
            "leangate-path",
            "leangate-batch",
        ] {
            assert!(ALLOWED_LEAN_ORACLE_COMMANDS.contains(&cmd));
        }

        // Atomic .tmp + fs::rename helper test
        let tmp_reports = std::env::temp_dir().join(format!(
            "mf_schema_meta_atomic_{}",
            uuid::Uuid::new_v4()
        ));
        let meta1 = serde_json::json!({"schema_sha256": "abc123", "version": 1});
        let p1 = persist_program_schema_metadata(&tmp_reports, "okg", &meta1).unwrap();
        assert!(p1.is_file());
        assert!(!p1.with_file_name("okg.meta.json.tmp").exists());
        let meta2 = serde_json::json!({"schema_sha256": "def456", "version": 2});
        let p2 = persist_program_schema_metadata(&tmp_reports, "okg", &meta2).unwrap();
        assert_eq!(p1, p2);
        let read_back: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&p2).unwrap()).unwrap();
        assert_eq!(read_back["version"], 2);
        let _ = std::fs::remove_dir_all(&tmp_reports);
    }

    #[test]
    fn test_bounty_money_and_ml_argv_builders() {
        assert!(ALLOWED_RFCHUNT_SUBCOMMANDS.contains(&"bounty-money"));
        assert!(ALLOWED_RFCHUNT_SUBCOMMANDS.contains(&"train-bounty-ml"));

        let mf_root = resolve_modelfusion_root();
        let rf_root = Path::new(r"d:\harfile\ModelFusion\mcp\rfchunt");

        let train_argv = build_bounty_money_argv(
            &mf_root,
            rf_root,
            &BountyMoneyCommandAction::TrainMl {
                dry_run: true,
                acdso_src_path: Some(r"d:\harfile\acdso\src".to_string()),
            },
        )
        .unwrap();
        assert_eq!(train_argv[1], "bounty-ml-train");
        assert!(train_argv.contains(&"--dry-run".to_string()));
        assert!(train_argv.windows(2).any(|w| w == ["--acdso-src-path", r"d:\harfile\acdso\src"]));

        let cal_argv = build_bounty_money_argv(
            &mf_root,
            rf_root,
            &BountyMoneyCommandAction::MlCalibration {
                card_path: Some("reports/ml_models/acdso_bounty_model_card.json".to_string()),
            },
        )
        .unwrap();
        assert_eq!(cal_argv[1], "bounty-ml-calibration");
        assert!(cal_argv
            .windows(2)
            .any(|w| w == ["--card-path", "reports/ml_models/acdso_bounty_model_card.json"]));

        let targets_argv = build_bounty_money_argv(
            &mf_root,
            rf_root,
            &BountyMoneyCommandAction::MoneyTargets { cash_only: true },
        )
        .unwrap();
        assert_eq!(targets_argv[1], "bounty-money-targets");
        assert!(targets_argv.contains(&"--cash-only".to_string()));

        let triage_argv = build_bounty_money_argv(
            &mf_root,
            rf_root,
            &BountyMoneyCommandAction::TriageAndSave {
                drafts_file: "drafts.json".to_string(),
                save_local: true,
                push_portal: true,
                cdp_url: Some("http://127.0.0.1:9222".to_string()),
                cash_only: true,
                dry_run: true,
            },
        )
        .unwrap();
        assert_eq!(triage_argv[1], "bounty-money-triage");
        assert!(triage_argv.contains(&"--save-local".to_string()));
        assert!(triage_argv.contains(&"--push-portal".to_string()));
        assert!(!triage_argv.iter().any(|a| a.contains("auto-submit") || a.contains("confirm-submit")));

        // Fail-closed on non-loopback CDP URL
        let bad_cdp = build_bounty_money_argv(
            &mf_root,
            rf_root,
            &BountyMoneyCommandAction::TriageAndSave {
                drafts_file: "drafts.json".to_string(),
                save_local: false,
                push_portal: true,
                cdp_url: Some("http://169.254.169.254:9222".to_string()),
                cash_only: true,
                dry_run: true,
            },
        );
        assert!(bad_cdp.is_err());
    }
}
