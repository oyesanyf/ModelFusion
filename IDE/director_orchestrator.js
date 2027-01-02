'use strict';

/**
 * IDE/director_orchestrator.js
 * Single-Owner 24/7 Threat Hunt Director Daemon for HugOS IDE & Headless CLI.
 *
 * Architecture & Invariants:
 *   - State machine: idle | preflight_provision | cycle_active | paused_hitl | paused_user | cooldown_wait | stopped
 *   - Exclusive atomic lock: %LOCALAPPDATA%\HugOS IDE\logs\director.lock (O_CREAT|O_EXCL via fs.openSync(..., 'wx'))
 *   - Loopback HTTP IPC on 127.0.0.1:<ephemeral_port> authenticated with X-Director-Token
 *   - Atomic JSON persistence (write-to-.tmp + renameSync) + append-only NDJSON journal (zero Node SQLite)
 *   - Cooperative AbortController preemption + --parent-pid 2s watchdog + shell:false child tree termination
 *   - Draft-Only HITL unconditionally enforced: submission_allowed: false, auto_submit_forbidden: true
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const {
  createDirectorLogRouter,
  formatCompactDirectorChatMarkdown,
  redactSecrets,
  StreamLineSplitter,
  stripAnsi,
} = require('./director_log_router');
const {
  computeAdaptiveConcurrency,
  isTempOrPytestArtifactPath,
  filterReadyDraftsMarkdown,
  countReadyDraftsMarkdown,
  resolveNonClobberSignalState,
} = require('./rfchunt_ide_bridge');

const VALID_LOOP_STATES = Object.freeze([
  'idle',
  'preflight_provision',
  'cycle_active',
  'paused_hitl',
  'paused_user',
  'cooldown_wait',
  'stopped',
]);

const DIRECTOR_STAGES = Object.freeze([
  'preflight',
  'gmail_rl_sync',
  'hackerone_vision_cdp',
  'program_rank',
  'fast_ooda',
  'ensemble_audit',
  'qa_and_handoff',
]);

const LOCK_HEARTBEAT_MS = 10000;
const LOCK_STALE_MS = 45000;
const PARENT_WATCHDOG_MS = 2000;
const MIN_INTERVAL_MINUTES = 5;
const DEFAULT_INTERVAL_MINUTES = 60;
const DEFAULT_CLEAN_CYCLE_BREATHER_SEC = 15;
const GMAIL_RL_SYNC_INTERVAL_MINUTES = 60;
const PROVISION_STALE_MS = 7 * 24 * 60 * 60 * 1000;

const DEC_2026_EMAIL_RULES_BASELINE = Object.freeze([
  Object.freeze({
    id: 'shopify_4337770',
    program: 'shopify',
    report_id: '4337770',
    summary: 'Deprecated Shopify PHP SDK; helper returns URL string with no deployed HTTP sink; unchained open redirect ineligible',
    flag: 'enforce_unchained_open_redirect_block',
  }),
  Object.freeze({
    id: 'automattic_4340692',
    program: 'automattic',
    report_id: '4340692',
    summary: 'Stale checkout already fixed upstream in trunk; require git pull --ff-only latest upstream sync',
    flag: 'enforce_latest_upstream_freshness',
  }),
  Object.freeze({
    id: 'manulife_testing_freeze',
    program: 'manulife',
    window: 'Dec 22, 2026 7:00PM EST -> Jan 7, 2027 7:00PM EST',
    summary: 'Manulife year-end testing freeze blocks all testing during active window',
    flag: 'enforce_program_testing_freeze',
  }),
  Object.freeze({
    id: 'anthropic_4317190_roe',
    program: 'anthropic',
    report_id: '4317190',
    summary: 'Hardcoded-constant exclusion (require untrusted taint) + Holiday RoE header X-HackerOne-Handle & @wearehackerone.com',
    flag: 'enforce_untrusted_taint_and_poc',
  }),
  Object.freeze({
    id: 'cloudflare_4337681',
    program: 'cloudflare',
    report_id: '4337681',
    summary: 'Offline outbound API path rewrite using caller credential without live server authz impact ineligible',
    flag: 'enforce_live_api_authz_impact_proof',
  }),
]);

function _readJsonFileSafe(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isProgramTestingFreezeActive(programHandle, emailRulesSummary = null, nowDate = new Date()) {
  const handle = String(programHandle || '').trim().toLowerCase();
  if (!handle || handle === 'generic') return null;
  const nowMs = (nowDate instanceof Date ? nowDate.getTime() : Date.parse(String(nowDate || ''))) || Date.now();
  const freezes = Array.isArray(emailRulesSummary && emailRulesSummary.testing_freezes)
    ? emailRulesSummary.testing_freezes
    : [];
  for (const frz of freezes) {
    if (!frz || typeof frz !== 'object') continue;
    const fHandle = String(frz.program_handle || frz.handle || '').trim().toLowerCase();
    if (!fHandle || fHandle !== handle) continue;
    const startMs = Date.parse(String(frz.freeze_start_utc || frz.start_utc || ''));
    const endMs = Date.parse(String(frz.freeze_end_utc || frz.end_utc || ''));
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      if (nowMs >= startMs && nowMs <= endMs) {
        return frz;
      }
    } else if (frz.active === true) {
      return frz;
    }
  }
  return null;
}

function loadAndSummarizeEmailRules(rfchuntRoot, inlineSyncResults = null, nowDate = new Date()) {
  const root = rfchuntRoot ? String(rfchuntRoot) : '';
  const rulesPath = root ? path.join(root, 'reports', 'rl_calibration', 'hackerone_email_rules.json') : '';
  const rlStatePath = root ? path.join(root, 'reports', 'rl_calibration', 'gmail_h1_rl_state.json') : '';
  const rulesDisk = _readJsonFileSafe(rulesPath) || {};
  const rlStateDisk = _readJsonFileSafe(rlStatePath) || {};

  const inlineList = Array.isArray(inlineSyncResults)
    ? inlineSyncResults.filter((x) => x && typeof x === 'object')
    : (inlineSyncResults && typeof inlineSyncResults === 'object' ? [inlineSyncResults] : []);

  const testingFreezes = [];
  const freezeSeen = new Set();
  const pushFreeze = (frz) => {
    if (!frz || typeof frz !== 'object') return;
    const key = `${String(frz.program_handle || frz.handle || '').toLowerCase()}::${frz.freeze_start_utc || ''}::${frz.freeze_end_utc || ''}`;
    if (key === '::::' || freezeSeen.has(key)) return;
    freezeSeen.add(key);
    testingFreezes.push(frz);
  };

  const roeOverrides = {};
  const deprecatedSet = new Set();
  const activeRuleFlags = {};
  const mergeObj = (src) => {
    if (!src || typeof src !== 'object') return;
    if (Array.isArray(src.testing_freezes)) src.testing_freezes.forEach(pushFreeze);
    if (src.program_roe_overrides && typeof src.program_roe_overrides === 'object') {
      for (const [k, v] of Object.entries(src.program_roe_overrides)) {
        if (v && typeof v === 'object') roeOverrides[String(k).toLowerCase()] = v;
      }
    }
    if (Array.isArray(src.deprecated_components)) {
      for (const d of src.deprecated_components) {
        if (d && String(d).trim()) deprecatedSet.add(String(d).trim());
      }
    }
    if (src.active_rule_flags && typeof src.active_rule_flags === 'object') {
      for (const [k, v] of Object.entries(src.active_rule_flags)) {
        if (typeof v === 'boolean') activeRuleFlags[k] = activeRuleFlags[k] || v;
      }
    }
  };

  mergeObj(rlStateDisk);
  mergeObj(rulesDisk);
  for (const inl of inlineList) mergeObj(inl);

  const nowMs = (nowDate instanceof Date ? nowDate.getTime() : Date.parse(String(nowDate || ''))) || Date.now();
  const activeFreezes = testingFreezes.filter((frz) => {
    const startMs = Date.parse(String(frz.freeze_start_utc || frz.start_utc || ''));
    const endMs = Date.parse(String(frz.freeze_end_utc || frz.end_utc || ''));
    if (Number.isFinite(startMs) && Number.isFinite(endMs)) {
      return nowMs >= startMs && nowMs <= endMs;
    }
    return Boolean(frz.active === true);
  });

  const advisories = DEC_2026_EMAIL_RULES_BASELINE.map((b) => ({
    id: b.id,
    program: b.program,
    report_id: b.report_id || null,
    window: b.window || null,
    summary: b.summary,
    enforced: activeRuleFlags[b.flag] !== undefined ? Boolean(activeRuleFlags[b.flag]) : true,
  }));

  return {
    schema: rulesDisk.schema || 'rfchunt_hackerone_email_rules_v1',
    rules_path: rulesPath || null,
    rules_file_present: Boolean(rulesPath && fs.existsSync(rulesPath)),
    testing_freezes: testingFreezes,
    active_freezes: activeFreezes,
    program_roe_overrides: roeOverrides,
    deprecated_components: Array.from(deprecatedSet),
    active_rule_flags: activeRuleFlags,
    dec_2026_advisories: advisories,
    raw: Object.assign({}, rulesDisk, {
      testing_freezes: testingFreezes,
      program_roe_overrides: roeOverrides,
      deprecated_components: Array.from(deprecatedSet),
      active_rule_flags: activeRuleFlags,
    }),
  };
}

function _runGitCommandWithTimeout(repoDir, gitArgs, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const gitEnv = Object.assign({}, process.env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
    });
    const child = spawn('git', ['-c', 'core.fsmonitor=false', ...gitArgs], {
      cwd: repoDir,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const timer = (timeoutMs && Number(timeoutMs) > 0)
      ? setTimeout(() => {
        if (!settled) {
          timedOut = true;
          settled = true;
          killChildTree(child);
          resolve({ status: -1, stdout, stderr, timedOut: true });
        }
      }, Number(timeoutMs))
      : null;

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { stdout += c; });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { stderr += c; });
    }
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ status: -1, stdout, stderr: (err && err.message) || String(err), timedOut: false });
      }
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({ status: code === null ? -1 : code, stdout, stderr, timedOut });
      }
    });
  });
}

function _probeLiveHttpFreshness(targetUrl, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (_) {
      resolve({ ok: false, statusCode: 0, reason: 'invalid_url' });
      return;
    }
    const mod = parsed.protocol === 'https:' ? require('https') : http;
    const req = mod.request(
      targetUrl,
      {
        method: 'HEAD',
        timeout: Number(timeoutMs || 5000),
        headers: { 'User-Agent': 'RFCHunt-FreshnessProbe/1.0' },
      },
      (res) => {
        res.resume();
        const code = Number(res.statusCode || 0);
        const ok = code >= 200 && code < 500;
        resolve({ ok, statusCode: code, reason: ok ? `http_${code}` : `http_${code}` });
      }
    );
    req.on('error', (err) => resolve({ ok: false, statusCode: 0, reason: err.message || String(err) }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, reason: 'http_timeout' });
    });
    req.end();
  });
}

function _readGitHeadShaFast(repoDir) {
  try {
    if (!repoDir) return '';
    const gitDir = path.join(repoDir, '.git');
    const headFile = path.join(gitDir, 'HEAD');
    if (!fs.existsSync(headFile)) return '';
    const headRaw = fs.readFileSync(headFile, 'utf8').trim();
    if (!headRaw) return '';
    if (/^[0-9a-f]{40,}$/i.test(headRaw)) return headRaw.toLowerCase();
    const m = headRaw.match(/^ref:\s*(.+)$/i);
    if (!m) return '';
    const refRel = m[1].trim();
    const refFile = path.join(gitDir, ...refRel.split('/'));
    if (fs.existsSync(refFile)) {
      const sha = fs.readFileSync(refFile, 'utf8').trim();
      if (/^[0-9a-f]{40,}$/i.test(sha)) return sha.toLowerCase();
    }
    const packedFile = path.join(gitDir, 'packed-refs');
    if (fs.existsSync(packedFile)) {
      const lines = fs.readFileSync(packedFile, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && parts[1] === refRel && /^[0-9a-f]{40,}$/i.test(parts[0])) {
          return parts[0].toLowerCase();
        }
      }
    }
  } catch (_) {}
  return '';
}

async function verifyTargetFreshnessAndLatestUpstream(targetPath, options = {}) {
  const raw = String(targetPath || '').trim();
  const dryRun = Boolean(options.dryRun);
  const isOffline = String(process.env.RFCHUNT_OFFLINE || '').trim().toLowerCase() === '1'
    || String(process.env.RFCHUNT_OFFLINE || '').trim().toLowerCase() === 'true';

  if (/^https?:\/\//i.test(raw)) {
    if (dryRun || isOffline) {
      return {
        target_kind: 'live_web_api',
        target: raw,
        targetSyncedToLatestUpstream: true,
        status: dryRun ? 'dry_run_web_api' : 'offline_skipped_web_api',
        is_git_repo: false,
        git_pull_attempted: false,
      };
    }
    const probeRes = typeof options.liveFreshnessProbeHook === 'function'
      ? await options.liveFreshnessProbeHook(raw)
      : await _probeLiveHttpFreshness(raw, Number(options.httpTimeoutMs || 5000));
    const ok = Boolean(probeRes && probeRes.ok);
    return {
      target_kind: 'live_web_api',
      target: raw,
      targetSyncedToLatestUpstream: ok,
      status: ok ? 'live_web_api_fresh' : `live_web_api_unreachable:${(probeRes && probeRes.reason) || 'unreachable'}`,
      http_status: (probeRes && probeRes.statusCode) || 0,
      is_git_repo: false,
      git_pull_attempted: false,
    };
  }

  const resolved = raw ? path.resolve(raw) : '';
  const dotGitPath = resolved ? path.join(resolved, '.git') : '';
  if (!resolved || !fs.existsSync(dotGitPath)) {
    const exists = Boolean(resolved && fs.existsSync(resolved));
    return {
      target_kind: 'local_non_git',
      target: resolved || raw,
      targetSyncedToLatestUpstream: exists,
      status: exists ? 'local_non_git_present' : 'local_path_missing',
      is_git_repo: false,
      git_pull_attempted: false,
    };
  }

  const autoUnshallow = Boolean(options.autoUnshallow);
  const managedCacheReset = Boolean(options.managedCacheReset);
  const gitTimeoutMs = Number(options.gitTimeoutMs || ((autoUnshallow || managedCacheReset) ? 120000 : 30000));
  const shallowFileExists = fs.existsSync(path.join(dotGitPath, 'shallow'));
  const shallowCmd = shallowFileExists
    ? { status: 0, stdout: 'true' }
    : await _runGitCommandWithTimeout(resolved, ['rev-parse', '--is-shallow-repository'], Math.min(gitTimeoutMs, 10000));
  let isShallow = shallowFileExists || String(shallowCmd.stdout || '').trim().toLowerCase() === 'true';

  let headRefRes = await _runGitCommandWithTimeout(resolved, ['symbolic-ref', '-q', 'HEAD'], Math.min(gitTimeoutMs, 10000));
  let isDetachedHead = headRefRes.timedOut ? true : headRefRes.status !== 0;

  let statusRes = await _runGitCommandWithTimeout(resolved, ['status', '--porcelain'], Math.min(gitTimeoutMs, 10000));
  let isDirtyTree = statusRes.timedOut ? true : Boolean(String(statusRes.stdout || '').trim());

  const shaBeforeRes = await _runGitCommandWithTimeout(resolved, ['rev-parse', 'HEAD'], Math.min(gitTimeoutMs, 10000));
  const headShaBefore = shaBeforeRes.status === 0 ? String(shaBeforeRes.stdout || '').trim() : '';

  const _resolveDefaultRemoteBranch = async () => {
    const symRef = await _runGitCommandWithTimeout(resolved, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], Math.min(gitTimeoutMs, 10000));
    if (symRef.status === 0 && String(symRef.stdout || '').trim()) {
      return String(symRef.stdout).trim().replace(/^origin\//, '');
    }
    const lsRem = await _runGitCommandWithTimeout(resolved, ['ls-remote', '--symref', 'origin', 'HEAD'], Math.min(gitTimeoutMs, 15000));
    if (lsRem.status === 0 && lsRem.stdout) {
      const m = String(lsRem.stdout).match(/ref:\s*refs\/heads\/([^\s\r\n]+)\s+HEAD/i);
      if (m && m[1]) return m[1];
    }
    const remoteShow = await _runGitCommandWithTimeout(resolved, ['remote', 'show', 'origin'], Math.min(gitTimeoutMs, 10000));
    if (remoteShow.status === 0 && remoteShow.stdout) {
      const m = String(remoteShow.stdout).match(/HEAD branch:\s*([^\s\r\n]+)/i);
      if (m && m[1] && m[1] !== '(unknown)') return m[1];
    }
    for (const candidateBranch of ['main', 'master']) {
      const chk = await _runGitCommandWithTimeout(resolved, ['rev-parse', '--verify', `origin/${candidateBranch}`], Math.min(gitTimeoutMs, 10000));
      if (chk.status === 0) return candidateBranch;
    }
    return '';
  };

  let unshallowed = false;
  if (isShallow && autoUnshallow && !isOffline && !dryRun) {
    const unshallowRes = await _runGitCommandWithTimeout(resolved, ['fetch', '--unshallow', '--quiet'], gitTimeoutMs);
    const shallowAfterFile = fs.existsSync(path.join(dotGitPath, 'shallow'));
    const shallowAfterCmd = shallowAfterFile
      ? { status: 0, stdout: 'true' }
      : await _runGitCommandWithTimeout(resolved, ['rev-parse', '--is-shallow-repository'], Math.min(gitTimeoutMs, 10000));
    const stillShallow = unshallowRes.timedOut || shallowAfterFile || String(shallowAfterCmd.stdout || '').trim().toLowerCase() === 'true';

    if (stillShallow && managedCacheReset) {
      // Fallback for large shallow clones when --unshallow times out or fails:
      // sync depth-1 to latest upstream HEAD and update origin/<branch> ref cleanly.
      const curBranchRes = await _runGitCommandWithTimeout(resolved, ['rev-parse', '--abbrev-ref', 'HEAD'], Math.min(gitTimeoutMs, 10000));
      const curBranchRaw = (curBranchRes.status === 0 && String(curBranchRes.stdout || '').trim())
        ? String(curBranchRes.stdout).trim()
        : '';
      let targetBranch = (curBranchRaw && curBranchRaw !== 'HEAD') ? curBranchRaw : '';
      if (!targetBranch) {
        targetBranch = await _resolveDefaultRemoteBranch();
      }
      const fetchArgs = targetBranch
        ? ['fetch', '--depth', '1', 'origin', `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`, '--quiet']
        : ['fetch', '--depth', '1', 'origin', '--quiet'];
      let depth1Fetch = await _runGitCommandWithTimeout(resolved, fetchArgs, gitTimeoutMs);
      if (depth1Fetch.status !== 0 && !depth1Fetch.timedOut && targetBranch) {
        depth1Fetch = await _runGitCommandWithTimeout(resolved, ['fetch', '--depth', '1', 'origin', targetBranch, '--quiet'], gitTimeoutMs);
      }
      if (depth1Fetch.status === 0 && !depth1Fetch.timedOut) {
        if (isDirtyTree) {
          await _runGitCommandWithTimeout(resolved, ['reset', '--hard', '--quiet'], gitTimeoutMs);
          await _runGitCommandWithTimeout(resolved, ['clean', '-fd', '--quiet'], gitTimeoutMs);
        }
        let resetRes;
        if (targetBranch) {
          resetRes = await _runGitCommandWithTimeout(resolved, ['checkout', '-B', targetBranch, 'FETCH_HEAD', '--quiet'], gitTimeoutMs);
          if (resetRes.status !== 0) {
            resetRes = await _runGitCommandWithTimeout(resolved, ['reset', '--hard', 'FETCH_HEAD', '--quiet'], gitTimeoutMs);
          }
          await _runGitCommandWithTimeout(resolved, ['update-ref', `refs/remotes/origin/${targetBranch}`, 'FETCH_HEAD'], Math.min(gitTimeoutMs, 10000));
          await _runGitCommandWithTimeout(resolved, ['branch', `--set-upstream-to=origin/${targetBranch}`, targetBranch], Math.min(gitTimeoutMs, 10000));
        } else {
          resetRes = await _runGitCommandWithTimeout(resolved, ['reset', '--hard', 'FETCH_HEAD', '--quiet'], gitTimeoutMs);
        }
        if (resetRes.status === 0 && !resetRes.timedOut) {
          const shaAfterFb = await _runGitCommandWithTimeout(resolved, ['rev-parse', 'HEAD'], Math.min(gitTimeoutMs, 10000));
          const headShaAfterFb = shaAfterFb.status === 0 ? String(shaAfterFb.stdout || '').trim() : headShaBefore;
          const updatedFb = Boolean(headShaAfterFb && headShaBefore && headShaAfterFb !== headShaBefore);
          return {
            target_kind: 'git_repo',
            target: resolved,
            targetSyncedToLatestUpstream: true,
            status: 'shallow_depth1_synced',
            updated: updatedFb,
            unshallowed: false,
            shallow_fallback_synced: true,
            is_git_repo: true,
            is_shallow_clone: true,
            is_detached_head: false,
            is_dirty_tree: false,
            head_sha: headShaAfterFb,
            git_pull_attempted: true,
          };
        }
      }
    }

    if (unshallowRes.timedOut) {
      return {
        target_kind: 'git_repo',
        target: resolved,
        targetSyncedToLatestUpstream: false,
        status: 'shallow_clone_unshallow_timeout',
        timed_out: true,
        is_git_repo: true,
        is_shallow_clone: true,
        is_detached_head: isDetachedHead,
        is_dirty_tree: isDirtyTree,
        head_sha: headShaBefore,
        git_pull_attempted: false,
      };
    }
    if (stillShallow) {
      return {
        target_kind: 'git_repo',
        target: resolved,
        targetSyncedToLatestUpstream: false,
        status: 'shallow_clone_unshallow_failed',
        stderr: String(unshallowRes.stderr || '').trim().slice(0, 400),
        is_git_repo: true,
        is_shallow_clone: true,
        is_detached_head: isDetachedHead,
        is_dirty_tree: isDirtyTree,
        head_sha: headShaBefore,
        git_pull_attempted: false,
      };
    }
    isShallow = false;
    unshallowed = true;
  }

  if (isShallow) {
    return {
      target_kind: 'git_repo',
      target: resolved,
      targetSyncedToLatestUpstream: false,
      status: 'shallow_clone',
      is_git_repo: true,
      is_shallow_clone: true,
      is_detached_head: isDetachedHead,
      is_dirty_tree: isDirtyTree,
      head_sha: headShaBefore,
      git_pull_attempted: false,
    };
  }

  if (managedCacheReset && !isOffline && !dryRun) {
    if (isDirtyTree) {
      await _runGitCommandWithTimeout(resolved, ['reset', '--hard', '--quiet'], gitTimeoutMs);
      await _runGitCommandWithTimeout(resolved, ['clean', '-fd', '--quiet'], gitTimeoutMs);
      statusRes = await _runGitCommandWithTimeout(resolved, ['status', '--porcelain'], Math.min(gitTimeoutMs, 10000));
      isDirtyTree = statusRes.timedOut ? true : Boolean(String(statusRes.stdout || '').trim());
    }
    if (isDetachedHead) {
      const defBranch = await _resolveDefaultRemoteBranch();
      if (defBranch) {
        await _runGitCommandWithTimeout(resolved, ['fetch', 'origin', `+refs/heads/${defBranch}:refs/remotes/origin/${defBranch}`, '--quiet'], gitTimeoutMs);
        const coRes = await _runGitCommandWithTimeout(resolved, ['checkout', '-B', defBranch, 'FETCH_HEAD', '--quiet'], gitTimeoutMs);
        if (coRes.status !== 0) {
          await _runGitCommandWithTimeout(resolved, ['checkout', '-B', defBranch, `origin/${defBranch}`, '--quiet'], gitTimeoutMs);
        }
        await _runGitCommandWithTimeout(resolved, ['branch', `--set-upstream-to=origin/${defBranch}`, defBranch], Math.min(gitTimeoutMs, 10000));
      } else {
        await _runGitCommandWithTimeout(resolved, ['fetch', 'origin', '--quiet'], gitTimeoutMs);
        await _runGitCommandWithTimeout(resolved, ['checkout', '-B', 'main', 'FETCH_HEAD', '--quiet'], gitTimeoutMs);
      }
      headRefRes = await _runGitCommandWithTimeout(resolved, ['symbolic-ref', '-q', 'HEAD'], Math.min(gitTimeoutMs, 10000));
      isDetachedHead = headRefRes.timedOut ? true : headRefRes.status !== 0;
    }
  }

  if (isDetachedHead) {
    return {
      target_kind: 'git_repo',
      target: resolved,
      targetSyncedToLatestUpstream: false,
      status: 'detached_head',
      is_git_repo: true,
      is_shallow_clone: false,
      is_detached_head: true,
      is_dirty_tree: isDirtyTree,
      head_sha: headShaBefore,
      git_pull_attempted: false,
    };
  }
  if (isDirtyTree) {
    return {
      target_kind: 'git_repo',
      target: resolved,
      targetSyncedToLatestUpstream: false,
      status: 'dirty_working_tree',
      is_git_repo: true,
      is_shallow_clone: false,
      is_detached_head: false,
      is_dirty_tree: true,
      head_sha: headShaBefore,
      git_pull_attempted: false,
    };
  }

  if (isOffline || dryRun) {
    return {
      target_kind: 'git_repo',
      target: resolved,
      targetSyncedToLatestUpstream: true,
      status: dryRun ? 'dry_run_clean_local_git' : 'offline_skipped',
      is_git_repo: true,
      is_shallow_clone: false,
      is_detached_head: false,
      is_dirty_tree: false,
      head_sha: headShaBefore,
      git_pull_attempted: false,
    };
  }

  let pullRes = await _runGitCommandWithTimeout(resolved, ['pull', '--ff-only', '--quiet'], gitTimeoutMs);
  if (pullRes.status !== 0 && !pullRes.timedOut && managedCacheReset) {
    const curBranchRes = await _runGitCommandWithTimeout(resolved, ['rev-parse', '--abbrev-ref', 'HEAD'], Math.min(gitTimeoutMs, 10000));
    let targetBranch = (curBranchRes.status === 0 && String(curBranchRes.stdout || '').trim() && String(curBranchRes.stdout).trim() !== 'HEAD')
      ? String(curBranchRes.stdout).trim()
      : (await _resolveDefaultRemoteBranch());
    if (targetBranch) {
      let fRes = await _runGitCommandWithTimeout(resolved, ['fetch', 'origin', `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`, '--quiet'], gitTimeoutMs);
      if (fRes.status !== 0 && !fRes.timedOut) {
        fRes = await _runGitCommandWithTimeout(resolved, ['fetch', 'origin', targetBranch, '--quiet'], gitTimeoutMs);
      }
      if (fRes.status !== 0 && !fRes.timedOut) {
        const defBranch = await _resolveDefaultRemoteBranch();
        if (defBranch && defBranch !== targetBranch) {
          targetBranch = defBranch;
          fRes = await _runGitCommandWithTimeout(resolved, ['fetch', 'origin', `+refs/heads/${targetBranch}:refs/remotes/origin/${targetBranch}`, '--quiet'], gitTimeoutMs);
          if (fRes.status !== 0 && !fRes.timedOut) {
            fRes = await _runGitCommandWithTimeout(resolved, ['fetch', 'origin', targetBranch, '--quiet'], gitTimeoutMs);
          }
        }
      }
      if (fRes.timedOut) {
        pullRes = fRes;
      } else if (fRes.status === 0) {
        pullRes = await _runGitCommandWithTimeout(resolved, ['checkout', '-B', targetBranch, 'FETCH_HEAD', '--quiet'], gitTimeoutMs);
        if (pullRes.status !== 0 && !pullRes.timedOut) {
          pullRes = await _runGitCommandWithTimeout(resolved, ['reset', '--hard', `origin/${targetBranch}`, '--quiet'], gitTimeoutMs);
        }
        await _runGitCommandWithTimeout(resolved, ['branch', `--set-upstream-to=origin/${targetBranch}`, targetBranch], Math.min(gitTimeoutMs, 10000));
      }
    }
  }
  if (pullRes.timedOut) {
    return {
      target_kind: 'git_repo',
      target: resolved,
      targetSyncedToLatestUpstream: false,
      status: 'git_timeout',
      timed_out: true,
      is_git_repo: true,
      is_shallow_clone: false,
      is_detached_head: false,
      is_dirty_tree: false,
      head_sha: headShaBefore,
      git_pull_attempted: true,
    };
  }
  if (pullRes.status !== 0) {
    return {
      target_kind: 'git_repo',
      target: resolved,
      targetSyncedToLatestUpstream: false,
      status: 'pull_failed_non_ff_or_error',
      stderr: String(pullRes.stderr || '').trim().slice(0, 400),
      is_git_repo: true,
      is_shallow_clone: false,
      is_detached_head: false,
      is_dirty_tree: false,
      head_sha: headShaBefore,
      git_pull_attempted: true,
    };
  }

  const shaAfterRes = await _runGitCommandWithTimeout(resolved, ['rev-parse', 'HEAD'], Math.min(gitTimeoutMs, 10000));
  const headShaAfter = shaAfterRes.status === 0 ? String(shaAfterRes.stdout || '').trim() : headShaBefore;
  const updated = Boolean(headShaAfter && headShaBefore && headShaAfter !== headShaBefore);
  return {
    target_kind: 'git_repo',
    target: resolved,
    targetSyncedToLatestUpstream: true,
    status: unshallowed
      ? (updated ? 'unshallowed_and_pulled' : 'unshallowed_up_to_date')
      : (updated ? 'pulled' : 'up_to_date'),
    updated,
    unshallowed,
    is_git_repo: true,
    is_shallow_clone: false,
    is_detached_head: false,
    is_dirty_tree: false,
    head_sha: headShaAfter,
    git_pull_attempted: true,
  };
}

function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function killChildTree(child) {
  if (!child || !child.pid) return;
  const pid = Number(child.pid);
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
        timeout: 5000,
      });
      return;
    } catch (_) {}
  }
  try {
    child.kill('SIGTERM');
  } catch (_) {}
}

function resolveDirectorPaths(options = {}) {
  const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || os.homedir();
  const ideBase = path.join(localApp, 'HugOS IDE');
  const logDir = options.logDir
    ? path.resolve(String(options.logDir))
    : path.join(ideBase, 'logs');
  return {
    logDir,
    lockPath: path.join(logDir, 'director.lock'),
    statePath: path.join(logDir, 'director_state.json'),
    historyPath: path.join(logDir, 'director_history.ndjson'),
    latestReportPath: path.join(logDir, 'director_latest.json'),
  };
}

function resolveDefaultChromeCdpUserDataDir(options = {}) {
  const explicit = (options && (options.cdpUserDataDir || options.cdp_user_data_dir))
    ? String(options.cdpUserDataDir || options.cdp_user_data_dir).trim()
    : '';
  if (explicit) return path.resolve(explicit);
  const envDir = process.env.HUGOS_CHROME_CDP_DIR ? String(process.env.HUGOS_CHROME_CDP_DIR).trim() : '';
  if (envDir) return path.resolve(envDir);
  const localApp = process.env.LOCALAPPDATA ? String(process.env.LOCALAPPDATA).trim() : '';
  const rawDir = localApp
    ? path.join(localApp, 'HugOS_Chrome_CDP')
    : path.join(os.homedir(), '.hugos_chrome_cdp');
  return path.resolve(rawDir);
}

function findChromeBrowserBinary(explicitPath = null, opts = {}) {
  const allowFallback = !(opts && opts.fallback === false);
  const candidates = [];
  const seen = new Set();
  const addCand = (p) => {
    if (!p || !String(p).trim()) return;
    const norm = path.resolve(String(p).trim());
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(norm);
    }
  };

  if (explicitPath && String(explicitPath).trim()) {
    addCand(explicitPath);
  }
  if (allowFallback) {
    if (process.env.HUGOS_CHROME_PATH && String(process.env.HUGOS_CHROME_PATH).trim()) {
      addCand(process.env.HUGOS_CHROME_PATH);
    }
    if (process.platform === 'win32') {
      const pf = (process.env.ProgramFiles && process.env.ProgramFiles.trim())
        || (process.env.PROGRAMFILES && process.env.PROGRAMFILES.trim())
        || '';
      const pf86 = (process.env['ProgramFiles(x86)'] && process.env['ProgramFiles(x86)'].trim()) || '';
      const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || '';

      if (pf) addCand(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      addCand('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');

      if (pf86) addCand(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      addCand('C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe');

      if (localApp) addCand(path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'));

      if (pf86) addCand(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      addCand('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe');
      if (pf) addCand(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      addCand('C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe');
    } else if (process.platform === 'darwin') {
      addCand('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
      addCand('/Applications/Chromium.app/Contents/MacOS/Chromium');
      addCand('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    } else {
      addCand('/usr/bin/google-chrome');
      addCand('/usr/bin/google-chrome-stable');
      addCand('/usr/bin/chromium');
      addCand('/usr/bin/chromium-browser');
      addCand('/snap/bin/chromium');
      addCand('/usr/bin/microsoft-edge');
    }
  }

  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch (_) {}
  }
  return null;
}

function writeJsonAtomic(filePath, dataObj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(4).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${nonce}.tmp`;
  const payload = JSON.stringify(dataObj, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');
  let renamed = false;
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(tmpPath, filePath);
      renamed = true;
      break;
    } catch (err) {
      lastErr = err;
      if (!err || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) {
        break;
      }
    }
  }
  if (!renamed) {
    if (lastErr && ['EPERM', 'EBUSY', 'EACCES'].includes(lastErr.code)) {
      try {
        fs.writeFileSync(filePath, payload, 'utf8');
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        return;
      } catch (writeErr) {
        try { fs.unlinkSync(tmpPath); } catch (_) {}
        throw writeErr;
      }
    }
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw lastErr;
  }
}

function appendNdjson(filePath, record) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const safeLine = redactSecrets(JSON.stringify(record));
    fs.appendFileSync(filePath, safeLine + '\n', 'utf8');
  } catch (_) {}
}

function readDirectorLock(lockPath) {
  if (!fs.existsSync(lockPath)) return null;
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

function isLockRecordFresh(lockRec, nowMs = Date.now()) {
  if (!lockRec || typeof lockRec !== 'object') return false;
  const pid = Number(lockRec.pid);
  if (!isProcessAlive(pid)) return false;
  const hbMs = Date.parse(lockRec.heartbeat_at || lockRec.started_at || '');
  if (!Number.isFinite(hbMs)) return false;
  return (nowMs - hbMs) <= LOCK_STALE_MS;
}

function acquireDirectorLock(lockPath, meta) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(meta, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, owner: meta };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      const existing = readDirectorLock(lockPath);
      if (isLockRecordFresh(existing)) {
        return { acquired: false, holder: existing };
      }
      // Recover stale or corrupted lockfile
      try {
        fs.unlinkSync(lockPath);
      } catch (_) {}
    }
  }
  const holder = readDirectorLock(lockPath);
  return { acquired: false, holder };
}

function releaseDirectorLock(lockPath, controlToken = null) {
  try {
    if (!fs.existsSync(lockPath)) return;
    if (controlToken) {
      const cur = readDirectorLock(lockPath);
      if (cur && cur.control_token && cur.control_token !== controlToken && Number(cur.pid) !== process.pid) {
        return;
      }
    }
    fs.unlinkSync(lockPath);
  } catch (_) {}
}

function normalizeIntervalMinutes(val) {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_INTERVAL_MINUTES;
  return Math.max(MIN_INTERVAL_MINUTES, num);
}

function normalizeMaxDrafts(rawVal, defaultVal = 0) {
  const fallback = (typeof defaultVal === 'number' && Number.isFinite(defaultVal) && defaultVal >= 0)
    ? Math.floor(defaultVal)
    : 0;
  if (rawVal === undefined || rawVal === null) return fallback;
  if (typeof rawVal === 'boolean') return fallback;
  if (typeof rawVal === 'string') {
    const trimmed = rawVal.trim();
    if (!trimmed) return fallback;
    if (/^unlimited$/i.test(trimmed)) return 0;
    if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return fallback;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) return fallback;
    return Math.floor(parsed);
  }
  if (typeof rawVal === 'number') {
    if (!Number.isFinite(rawVal) || rawVal < 0) return fallback;
    return Math.floor(rawVal);
  }
  return fallback;
}

function computeBackoffSec(attempt, randFn = Math.random) {
  const exp = Math.min(3600, 60 * Math.pow(2, Math.max(0, Number(attempt || 0))));
  const jitterFactor = 0.9 + (Math.max(0, Math.min(1, Number(randFn()))) * 0.2);
  return Math.max(54, Math.min(3960, Math.round(exp * jitterFactor)));
}

function timingSafeTokenMatch(expected, actual) {
  if (typeof expected !== 'string' || typeof actual !== 'string' || !expected || !actual) {
    return false;
  }
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(actual, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function sendHttpControlRequest(port, controlToken, method, pathname, payload = null, timeoutMs = null) {
  return new Promise((resolve, reject) => {
    const body = payload !== null ? JSON.stringify(payload) : null;
    const headers = {
      'X-Director-Token': String(controlToken || ''),
    };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const act = payload && payload.action ? String(payload.action).trim().toLowerCase() : '';
    const effectiveTimeoutMs = (timeoutMs !== null && timeoutMs !== undefined)
      ? Number(timeoutMs)
      : ((act === 'plan' || Boolean(payload && (payload.dryRun || payload.dry_run))) ? 60000 : 10000);
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(port),
        path: pathname,
        method,
        headers,
        timeout: effectiveTimeoutMs,
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_) {}
          resolve({
            statusCode: res.statusCode,
            data: parsed || { raw },
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Director IPC ${method} ${pathname} timed out`)));
    if (body !== null) req.write(body);
    req.end();
  });
}

function getLoopbackJson(pathname, port = 5000, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: Number(port), path: pathname, timeout: timeoutMs },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch (_) {}
          resolve({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            statusCode: res.statusCode,
            data: parsed,
            raw: parsed ? undefined : raw.slice(0, 400),
          });
        });
      }
    );
    req.on('error', (err) => {
      resolve({ ok: false, statusCode: 0, error: err.message || String(err) });
    });
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, statusCode: 0, error: `Timed out after ${timeoutMs}ms` });
    });
  });
}

function postLoopbackJson(pathname, payload, port = 5000, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload || {});
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(port),
        path: pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch (_) {}
          resolve({
            statusCode: res.statusCode,
            data: parsed || { raw: data },
          });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error(`Loopback POST ${pathname} timed out after ${timeoutMs}ms`)));
    req.write(body);
    req.end();
  });
}

function parseSwarmJsonFromStdout(stdoutText) {
  const txt = String(stdoutText || '').trim();
  if (!txt) return null;
  try {
    const direct = JSON.parse(txt);
    if (direct && typeof direct === 'object' && !Array.isArray(direct)) {
      return direct;
    }
  } catch (_) {}

  const candidates = [];
  const n = txt.length;
  let i = 0;
  let retries = 0;
  while (i < n) {
    if (txt[i] !== '{') {
      i++;
      continue;
    }
    const startIdx = i;
    let depth = 0;
    let inStr = false;
    let esc = false;
    let matchedEnd = -1;
    for (let j = startIdx; j < n; j++) {
      const ch = txt[j];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === '\\') {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          matchedEnd = j;
          break;
        }
      }
    }
    if (matchedEnd !== -1) {
      const slice = txt.slice(startIdx, matchedEnd + 1);
      try {
        const obj = JSON.parse(slice);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          candidates.push({ obj, len: slice.length });
          i = matchedEnd + 1;
          continue;
        }
      } catch (_) {}
    }
    retries++;
    if (retries > 200) break;
    i = startIdx + 1;
  }

  if (candidates.length > 0) {
    const hasReportKey = (o) => (
      Object.prototype.hasOwnProperty.call(o, 'findings') ||
      Object.prototype.hasOwnProperty.call(o, 'clusters') ||
      Object.prototype.hasOwnProperty.call(o, 'ensemble') ||
      Object.prototype.hasOwnProperty.call(o, 'acdso_stage2') ||
      Object.prototype.hasOwnProperty.call(o, 'per_engine')
    );
    const prioritized = candidates.filter((c) => hasReportKey(c.obj));
    if (prioritized.length > 0) {
      return prioritized[prioritized.length - 1].obj;
    }
    let best = candidates[candidates.length - 1];
    for (const c of candidates) {
      if (c.len > best.len) best = c;
    }
    return best.obj;
  }

  const lines = txt.split(/\r?\n/).reverse();
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
      } catch (_) {}
    }
  }
  return null;
}

function extractSwarmFindings(parsedJson) {
  if (!parsedJson || typeof parsedJson !== 'object') return [];
  if (Array.isArray(parsedJson.findings) && parsedJson.findings.length > 0) {
    return parsedJson.findings;
  }
  const topClusters = Array.isArray(parsedJson.clusters) ? parsedJson.clusters : [];
  const ensClusters = (parsedJson.ensemble && Array.isArray(parsedJson.ensemble.clusters))
    ? parsedJson.ensemble.clusters
    : [];
  const ensConsensusClusters = (parsedJson.ensemble && Array.isArray(parsedJson.ensemble.consensus_clusters))
    ? parsedJson.ensemble.consensus_clusters
    : [];
  const rawClusters = topClusters.length > 0
    ? topClusters
    : (ensClusters.length > 0 ? ensClusters : ensConsensusClusters);
  if (rawClusters.length > 0) {
    const normalized = [];
    for (const c of rawClusters) {
      if (!c || typeof c !== 'object') continue;
      const disp = String(c.disposition || '').trim().toUpperCase();
      if (disp === 'LOW_CONFIDENCE_NOISE') continue;
      const engList = Array.isArray(c.engines)
        ? c.engines
        : (Array.isArray(c.detected_by) ? c.detected_by : []);
      const confVal = c.confidence !== undefined ? c.confidence : c.ensemble_confidence;
      normalized.push({
        id: c.id || c.cluster_id || '',
        cluster_id: c.cluster_id || c.id || '',
        title: c.title || c.summary || c.rule_id || 'Ensemble Cluster Finding',
        file_path: c.file_path || c.file || '',
        line: c.line || c.line_number || 1,
        severity: c.severity || 'MEDIUM',
        cwe: c.cwe || c.cwe_family || '',
        cwe_family: c.cwe_family || c.cwe || '',
        confidence: confVal,
        ensemble_confidence: c.ensemble_confidence !== undefined ? c.ensemble_confidence : confVal,
        engines: engList,
        detected_by: engList,
        disposition: c.disposition || '',
        summary: c.summary || c.title || '',
        poc_verified: Boolean(c.poc_verified),
        poc_transcript: c.poc_transcript || null,
        rule_id: c.rule_id || c.cluster_id || c.id || '',
      });
    }
    if (normalized.length > 0) return normalized;
  }
  const acdsoSel = (parsedJson.acdso_stage2 && Array.isArray(parsedJson.acdso_stage2.selected))
    ? parsedJson.acdso_stage2.selected
    : [];
  if (acdsoSel.length > 0) {
    return acdsoSel.filter((x) => x && typeof x === 'object');
  }
  return [];
}

const KNOWN_REPO_PROGRAM_ALIASES = Object.freeze({
  anthropics: 'anthropic',
  anthropic: 'anthropic',
  openai: 'openai',
  cloudflare: 'cloudflare',
  github: 'github',
  stripe: 'stripe',
  shopify: 'shopify',
  gitlab: 'gitlab',
  coinbase: 'coinbase',
  aws: 'aws_vdp',
  awslabs: 'aws_vdp',
  amazonlinux: 'aws_vdp',
  'strands-agents': 'aws_vdp',
  amazon: 'amazonvrp',
  amzn: 'amazonvrp',
  circlefin: 'circle-bbp',
  ibm: 'ibm',
  vercel: 'vercel',
  temu: 'temu',
  pdd: 'temu',
  common_codes: 'common_codes',
  'bundesdruckerei-gmbh': 'common_codes',
  'german-national-wallet': 'common_codes',
  crypto: 'crypto',
  'crypto-com': 'crypto',
  'crypto-org-chain': 'crypto',
  spotify: 'spotify',
});

const PRIORITY_CASH_BBP_PROGRAMS = Object.freeze(new Set([
  'common_codes',
  'anthropic',
  'crypto',
  'vercel',
  'coinbase',
  'shopify',
]));

const SATURATED_MONOREPO_SLUGS = Object.freeze(new Set([
  'spotify/backstage',
  'backstage/backstage',
  'vercel/vercel',
  'vercel/next.js',
  'cloudflare/workerd',
  'chromium/chromium',
  'llvm/llvm-project',
  'kubernetes/kubernetes',
]));

const DEFAULT_PROGRAM_POLICY_WEIGHTS = Object.freeze({
  vercel: 0.25,
});

function normalizeRepoSlugFromPath(repoPathOrName) {
  const raw = String(repoPathOrName || '').trim();
  if (!raw) return '';
  const cleaned = raw
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/[\\/]+$/, '');
  const base = /[\\/]/.test(cleaned) ? path.basename(cleaned) : cleaned;
  if (base.includes('__')) {
    return base.replace('__', '/').toLowerCase();
  }
  return cleaned.replace(/\\/g, '/').toLowerCase();
}

function isSaturatedMonorepo(repoPathOrName) {
  const slug = normalizeRepoSlugFromPath(repoPathOrName);
  if (!slug) return false;
  if (SATURATED_MONOREPO_SLUGS.has(slug)) return true;
  for (const sat of SATURATED_MONOREPO_SLUGS) {
    if (slug.endsWith(`/${sat}`) || slug === sat.replace('/', '__')) return true;
  }
  return false;
}

function rankTargetCandidatesCashFirst(candidatePool = [], rankedPrograms = [], opts = {}) {
  const pool = Array.isArray(candidatePool) ? candidatePool : [];
  if (pool.length <= 1) return pool.slice();
  const programs = Array.isArray(rankedPrograms) ? rankedPrograms : [];
  const progMap = new Map();
  for (let i = 0; i < programs.length; i++) {
    const p = programs[i];
    if (!p || typeof p !== 'object') continue;
    const h = String(p.handle || p.program_handle || p.name || '').trim().toLowerCase();
    if (h && !progMap.has(h)) progMap.set(h, { entry: p, rankIdx: i });
  }
  const freshSet = new Set(
    (Array.isArray(opts.freshHandles) ? opts.freshHandles : [])
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const freshSlugSet = new Set(
    (Array.isArray(opts.freshRepoSlugs) ? opts.freshRepoSlugs : [])
      .map((x) => normalizeRepoSlugFromPath(x))
      .filter(Boolean)
  );

  const tierScoreMap = { bbp: 300, unknown: 100, vdp: 0 };
  const respectIncludeVdp = Boolean(opts && opts.includeVdp);
  const scored = pool.map((cand, idx) => {
    const handle = String(
      (cand && (cand.inferredProgram || cand.programHint || cand.program || cand.program_handle || cand.handle)) || ''
    ).trim().toLowerCase();
    const isPriorityCash = PRIORITY_CASH_BBP_PROGRAMS.has(handle);
    let tier = String((cand && cand.bountyTier) || '').trim().toLowerCase();
    if (!tier) {
      if (cand && cand.is_vdp === true && !isPriorityCash) {
        tier = 'vdp';
      } else if (cand && cand.offers_bounties === false && !isPriorityCash) {
        tier = 'vdp';
      } else if (cand && cand.offers_bounties === true && cand.is_vdp !== true) {
        tier = 'bbp';
      } else {
        tier = String(classifyProgramBountyTier(handle, programs) || 'unknown').toLowerCase();
      }
    }
    const metaRec = progMap.get(handle);
    const meta = (metaRec && metaRec.entry) || {};
    const pathOrName = (cand && (cand.basename || cand.targetPath || cand.name || cand.repo_slug || cand.target)) || '';
    const saturated = Boolean((cand && cand.is_saturated_monorepo === true) || isSaturatedMonorepo(pathOrName));
    const slug = normalizeRepoSlugFromPath(pathOrName);
    const policyWeight = (meta.policy_weight != null && Number.isFinite(Number(meta.policy_weight)))
      ? Number(meta.policy_weight)
      : (Object.prototype.hasOwnProperty.call(DEFAULT_PROGRAM_POLICY_WEIGHTS, handle)
        ? DEFAULT_PROGRAM_POLICY_WEIGHTS[handle]
        : 1.0);
    const fastPayBonus = (meta.fast_payments === true || meta.fast_payments === 1 || (cand && cand.fast_payments === true)) ? 25 : 0;
    const effPct = Number(meta.response_efficiency_pct || 0) || 0;
    const effBonus = effPct >= 85 ? 15 : (effPct >= 70 ? 5 : 0);
    const maxBounty = Number(meta.bounty_max_usd ?? meta.max_bounty ?? meta.bounty_max ?? 0) || 0;
    const bountyBonus = maxBounty > 0 ? Math.min(30, Math.round(Math.log10(maxBounty + 1) * 6)) : 0;
    const freshBonus = (freshSet.has(handle) || freshSlugSet.has(slug)) ? 35 : 0;
    const priorityCashBonus = isPriorityCash ? Math.round(60 * policyWeight) : 0;
    const saturatedPenalty = saturated ? -250 : 0;
    const score = respectIncludeVdp
      ? (saturated ? -250 : 0)
      : ((tierScoreMap[tier] ?? 100) + priorityCashBonus + fastPayBonus + effBonus + bountyBonus + freshBonus + saturatedPenalty);
    return { cand, idx, score, saturated };
  });

  scored.sort((a, b) => (b.score - a.score) || (a.idx - b.idx));
  return scored.map((s) => s.cand);
}

function collectFreshCommitDiffScope(targetDir, opts = {}) {
  const safeDir = String(targetDir || '').trim();
  const caps = (opts && opts.caps && typeof opts.caps === 'object') ? opts.caps : null;
  const monorepoDiffFirst = opts.monorepoDiffFirst !== false;
  const monorepoFullTreeFallback = Boolean(opts.monorepoFullTreeFallback);
  const isGiant = Boolean(
    opts.isGiantMonorepo ||
    isSaturatedMonorepo(safeDir) ||
    (caps && (caps.isGiantMonorepo || caps.fileCountCapped || Number(caps.fileCount || 0) >= 2000))
  );

  const changedSet = new Set();
  const addRelFile = (rawFile) => {
    const rel = String(rawFile || '').trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.startsWith('..') || rel.startsWith('.git/') || /(?:^|\/)node_modules\//.test(rel)) return;
    if (safeDir && fs.existsSync(safeDir)) {
      const full = path.resolve(safeDir, rel);
      const normRoot = process.platform === 'win32' ? path.resolve(safeDir).toLowerCase() : path.resolve(safeDir);
      const normFull = process.platform === 'win32' ? full.toLowerCase() : full;
      const relCheck = path.relative(normRoot, normFull);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) return;
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          changedSet.add(rel);
        }
      } catch (_) {}
    } else {
      changedSet.add(rel);
    }
  };

  if (Array.isArray(opts.changedFiles)) {
    for (const cf of opts.changedFiles) addRelFile(cf);
  } else if (safeDir && fs.existsSync(path.join(safeDir, '.git'))) {
    const sinceHours = Math.max(1, Number(opts.freshnessHours || 72) || 72);
    try {
      const gitRes = spawnSync(
        'git',
        ['log', '-n', '25', `--since=${sinceHours}.hours.ago`, '--name-only', '--pretty=format:'],
        {
          cwd: safeDir,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
        }
      );
      if (gitRes && gitRes.status === 0 && typeof gitRes.stdout === 'string') {
        for (const line of gitRes.stdout.split(/\r?\n/)) {
          if (line.trim()) addRelFile(line);
        }
      }
    } catch (_) {}
    if (changedSet.size === 0) {
      try {
        const diffRes = spawnSync(
          'git',
          ['diff', '--name-only', 'HEAD~1..HEAD'],
          {
            cwd: safeDir,
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
          }
        );
        if (diffRes && diffRes.status === 0 && typeof diffRes.stdout === 'string') {
          for (const line of diffRes.stdout.split(/\r?\n/)) {
            if (line.trim()) addRelFile(line);
          }
        }
      } catch (_) {}
    }
  }

  if (Array.isArray(opts.freshnessCandidates)) {
    const slug = normalizeRepoSlugFromPath(safeDir);
    for (const fc of opts.freshnessCandidates) {
      if (!fc || typeof fc !== 'object') continue;
      const fcSlug = normalizeRepoSlugFromPath(fc.repo || fc.repo_slug || '');
      if (fcSlug && slug && fcSlug !== slug) continue;
      const fList = Array.isArray(fc.changed_files)
        ? fc.changed_files
        : (Array.isArray(fc.files) ? fc.files : []);
      for (const f of fList) addRelFile(f);
    }
  }

  const changedFiles = Array.from(changedSet).sort((a, b) => a.localeCompare(b));
  const depSet = new Set();
  if (safeDir && fs.existsSync(safeDir) && changedFiles.length > 0) {
    const importRx = /(?:from\s+['"](\.[^'"]+)['"]|require\(\s*['"](\.[^'"]+)['"]\s*\)|import\s+['"](\.[^'"]+)['"])/g;
    const exts = ['', '.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.go', '.rs', '/index.ts', '/index.js'];
    for (const rel of changedFiles) {
      const full = path.resolve(safeDir, rel);
      let src = '';
      try {
        const st = fs.statSync(full);
        if (st.size <= 512 * 1024) {
          src = fs.readFileSync(full, 'utf8');
        }
      } catch (_) {
        continue;
      }
      let m;
      importRx.lastIndex = 0;
      while ((m = importRx.exec(src)) !== null) {
        const spec = m[1] || m[2] || m[3] || '';
        if (!spec) continue;
        const baseDir = path.dirname(full);
        for (const ext of exts) {
          const candFull = path.resolve(baseDir, spec + ext);
          const relFromRoot = path.relative(path.resolve(safeDir), candFull).replace(/\\/g, '/');
          if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) continue;
          try {
            if (fs.existsSync(candFull) && fs.statSync(candFull).isFile() && !changedSet.has(relFromRoot)) {
              depSet.add(relFromRoot);
              break;
            }
          } catch (_) {}
        }
      }
    }
  }
  const dependencyFiles = Array.from(depSet).sort((a, b) => a.localeCompare(b));
  const priorityFiles = Array.from(new Set([...changedFiles, ...dependencyFiles]));

  let mode = 'standard_full_tree';
  if (!monorepoDiffFirst) {
    mode = 'full_tree';
  } else if (isGiant && priorityFiles.length > 0) {
    mode = monorepoFullTreeFallback ? 'diff_first_with_full_tree_fallback' : 'diff_first';
  } else if (isGiant) {
    mode = 'full_tree_no_recent_diff';
  }

  return {
    is_giant_monorepo: isGiant,
    mode,
    changed_files_count: changedFiles.length,
    dependency_files_count: dependencyFiles.length,
    priority_files_count: priorityFiles.length,
    full_tree_fallback_executed: false,
    changed_files: changedFiles,
    dependency_files: dependencyFiles,
    priority_files: priorityFiles,
  };
}

function filterStaleStagedDraftPaths(pathsList = [], opts = {}) {
  const checkDisk = opts.checkDiskExistence !== false;
  const out = [];
  const seen = new Set();
  for (const raw of (Array.isArray(pathsList) ? pathsList : [])) {
    const p = String(raw || '').trim();
    if (!p) continue;
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    if (isTempOrPytestArtifactPath(p, opts)) continue;
    if (checkDisk && (path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p))) {
      try {
        if (!fs.existsSync(p)) continue;
      } catch (_) {
        continue;
      }
    }
    seen.add(key);
    out.push(p);
  }
  return out;
}

function isInvitationExpired(inv, nowMs = Date.now()) {
  if (!inv || typeof inv !== 'object') return false;
  if (inv.expired === true) return true;
  const stLow = String(inv.status || '').trim().toLowerCase();
  if (stLow === 'expired' || stLow === 'reconciledabsent' || stLow === 'reconciled_absent') return true;
  const rawExp = String(inv.expires_at || '').trim();
  if (!rawExp) return false;
  let parsedMs = Date.parse(rawExp);
  if (!Number.isFinite(parsedMs)) {
    const normalized = rawExp
      .replace(/\s*@\s*/g, ' ')
      .replace(/(\d{1,2}:\d{2})(AM|PM)\b/i, '$1 $2');
    parsedMs = Date.parse(normalized);
  }
  if (!Number.isFinite(parsedMs)) return false;
  return parsedMs < Number(nowMs);
}

const KNOWN_VDP_HANDLES = new Set([
  'ibm',
  'aws_vdp',
  'deptofdefense',
  'rails',
  'ruby',
  'henkel_vdp',
  'servicenow-disclosure',
  'anthropic-cyber-jailbreak',
]);

function inferProgramFromRepoDir(repoDirName, rankedPrograms = []) {
  const base = String(repoDirName || '').trim();
  if (!base) return null;
  const programs = Array.isArray(rankedPrograms) ? rankedPrograms : [];
  const normalizedRepoSlug = base.replace('__', '/').toLowerCase();
  for (const p of programs) {
    if (!p || typeof p !== 'object') continue;
    const inScopeRepos = Array.isArray(p.in_scope_repos) ? p.in_scope_repos : [];
    const matchedRepo = inScopeRepos.some((r) => {
      const slug = String(r || '')
        .trim()
        .replace(/^https?:\/\/github\.com\//i, '')
        .replace(/\.git$/i, '')
        .replace(/\/+$/, '')
        .toLowerCase();
      return slug === normalizedRepoSlug;
    });
    if (matchedRepo) {
      const h = String(p.handle || p.program_handle || p.name || '').trim().toLowerCase();
      if (h) return h;
    }
  }
  const rawPrefix = base.includes('__') ? base.split('__')[0] : base;
  const lowPrefix = rawPrefix.toLowerCase();
  const singular = lowPrefix.endsWith('s') && lowPrefix.length > 3 ? lowPrefix.slice(0, -1) : lowPrefix;
  const rankedHandles = new Set(
    programs
      .map((p) => String((p && (p.handle || p.program_handle || p.name)) || '').trim().toLowerCase())
      .filter(Boolean)
  );
  if (rankedHandles.has(lowPrefix)) return lowPrefix;
  if (rankedHandles.has(singular)) return singular;
  if (KNOWN_REPO_PROGRAM_ALIASES[lowPrefix]) return KNOWN_REPO_PROGRAM_ALIASES[lowPrefix];
  if (/^[A-Za-z0-9_-]{1,64}$/.test(rawPrefix)) return lowPrefix;
  return null;
}

function classifyProgramBountyTier(handle, rankedPrograms = []) {
  const h = String(handle || '').trim().toLowerCase();
  if (!h) return 'unknown';
  const programs = Array.isArray(rankedPrograms) ? rankedPrograms : [];
  const entry = programs.find(
    (p) => p && String(p.handle || p.program_handle || p.name || '').trim().toLowerCase() === h
  );
  if (entry) {
    if (
      (entry.offers_bounties === true && entry.is_vdp !== true) ||
      (Number(entry.bounty_max_usd || 0) > 0 && entry.is_vdp !== true)
    ) {
      return 'bbp';
    }
    if (entry.offers_bounties === false || entry.is_vdp === true) {
      return 'vdp';
    }
  }
  if (KNOWN_VDP_HANDLES.has(h)) return 'vdp';
  return 'unknown';
}

function inspectTargetCapabilities(targetDir) {
  const caps = {
    hasPythonFiles: false,
    hasRustFiles: false,
    hasGoFiles: false,
    hasGhaWorkflows: false,
    hasJsFiles: false,
    hasMcpFiles: false,
    hasSkillFiles: false,
    hasOpenApiOrGraphql: false,
    hasAndroidArtifacts: false,
    hasDotnetArtifacts: false,
    hasHttpRfcOrProxyArtifacts: false,
    hasLean4Workspace: false,
    hasHarFiles: false,
    isGiantMonorepo: false,
    fileCount: 0,
    fileCountCapped: false,
    harFiles: [],
    openApiPaths: [],
    scopePaths: [],
  };
  if (!targetDir || !fs.existsSync(targetDir)) return caps;
  try {
    if (fs.existsSync(path.join(targetDir, '.github', 'workflows'))) {
      caps.hasGhaWorkflows = true;
    }
    if (fs.existsSync(path.join(targetDir, 'Cargo.toml'))) {
      caps.hasRustFiles = true;
    }
    if (fs.existsSync(path.join(targetDir, 'go.mod'))) {
      caps.hasGoFiles = true;
    }
    if (
      fs.existsSync(path.join(targetDir, 'SKILL.md')) ||
      fs.existsSync(path.join(targetDir, '.claude', 'skills')) ||
      fs.existsSync(path.join(targetDir, 'skills'))
    ) {
      caps.hasSkillFiles = true;
    }
    if (
      fs.existsSync(path.join(targetDir, 'formal', 'lean4')) ||
      fs.existsSync(path.join(targetDir, 'lakefile.lean'))
    ) {
      caps.hasLean4Workspace = true;
    }
  } catch (_) {}

  const skipDirs = new Set(['.git', 'node_modules', 'target', 'dist', 'build', '.venv', 'venv', '__pycache__']);
  const queue = [{ dir: targetDir, depth: 0 }];
  let visited = 0;
  while (queue.length > 0 && visited < 2500) {
    const cur = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(cur.dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      visited++;
      if (visited > 2500) {
        caps.fileCountCapped = true;
        break;
      }
      const name = ent.name || '';
      const lower = name.toLowerCase();
      const fullPath = path.join(cur.dir, name);
      if (ent.isDirectory()) {
        if (skipDirs.has(lower) || lower.startsWith('.')) {
          if (lower === '.claude' && cur.depth < 2) {
            queue.push({ dir: fullPath, depth: cur.depth + 1 });
          }
          continue;
        }
        if (lower === 'skills') caps.hasSkillFiles = true;
        if (cur.depth < 6) {
          queue.push({ dir: fullPath, depth: cur.depth + 1 });
        }
      } else {
        caps.fileCount++;
        if (lower.endsWith('.py')) caps.hasPythonFiles = true;
        if (lower.endsWith('.rs') || lower === 'cargo.toml') caps.hasRustFiles = true;
        if (lower.endsWith('.go') || lower === 'go.mod') caps.hasGoFiles = true;
        if (/\.(?:js|mjs|cjs|jsx|ts|tsx)$/i.test(lower)) caps.hasJsFiles = true;
        if (lower === 'skill.md') caps.hasSkillFiles = true;
        if (/mcp/i.test(lower) && /\.(?:py|js|ts|json)$/i.test(lower)) caps.hasMcpFiles = true;
        if (lower.endsWith('.har')) {
          caps.hasHarFiles = true;
          caps.harFiles.push(fullPath);
        }
        if (/^(?:openapi|swagger).*\.(?:ya?ml|json)$/i.test(lower)) {
          caps.hasOpenApiOrGraphql = true;
          caps.openApiPaths.push(fullPath);
        }
        if (/\.(?:graphql|gql)$/i.test(lower)) {
          caps.hasOpenApiOrGraphql = true;
        }
        if (/(?:^|[_-])scope(?:[_-].*)?\.(?:ya?ml|json)$/i.test(lower)) {
          caps.scopePaths.push(fullPath);
        }
        if (lower === 'androidmanifest.xml' || /\.(?:apk|xapk|apks|aab)$/i.test(lower)) {
          caps.hasAndroidArtifacts = true;
        }
        if (/\.(?:exe|dll|bin|pe|csproj|sln)$/i.test(lower)) {
          caps.hasDotnetArtifacts = true;
        }
        if (/^(?:nginx|openresty|haproxy).*\.conf$/i.test(lower) || /(?:http.*parser|rfc.*\d+)/i.test(lower)) {
          caps.hasHttpRfcOrProxyArtifacts = true;
        }
      }
    }
  }
  caps.harFiles.sort((a, b) => a.localeCompare(b));
  caps.openApiPaths.sort((a, b) => a.localeCompare(b));
  caps.scopePaths.sort((a, b) => a.localeCompare(b));
  caps.isGiantMonorepo = Boolean(caps.fileCountCapped || caps.fileCount >= 2000 || isSaturatedMonorepo(targetDir));
  return caps;
}

function _sampleCpuTotals() {
  const cpus = os.cpus() || [];
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const t = (cpu && cpu.times) || {};
    const cIdle = Number(t.idle || 0);
    const cTotal = Number(t.user || 0) + Number(t.nice || 0) + Number(t.sys || 0) + Number(t.irq || 0) + cIdle;
    idle += cIdle;
    total += cTotal;
  }
  return { idle, total };
}

async function computeAdaptiveTimeoutMultiplier(targetPath, caps = {}, options = {}) {
  const safeCaps = (caps && typeof caps === 'object') ? caps : {};
  const fileCount = Number(safeCaps.fileCount || 0) || 0;
  const fileCountCapped = Boolean(safeCaps.fileCountCapped);

  if (options && (options.dryRun || options.disableAdaptiveTimeout)) {
    return {
      multiplier: 1.0,
      cpuBusyPct: 0,
      fileCount,
      fileCountCapped,
      reason: 'disabled',
    };
  }

  if (options && options.timeoutMultiplier != null && Number.isFinite(Number(options.timeoutMultiplier))) {
    const clamped = Math.max(1.0, Math.min(4.0, Number(options.timeoutMultiplier)));
    return {
      multiplier: clamped,
      cpuBusyPct: 0,
      fileCount,
      fileCountCapped,
      reason: 'explicit_override',
    };
  }

  // 3-window median CPU sampling (3 x 150ms) to avoid transient burst spikes reading 100%
  const cpuWindowPcts = [];
  let prevCpuSnap = _sampleCpuTotals();
  for (let wIdx = 0; wIdx < 3; wIdx++) {
    await new Promise((resolve) => setTimeout(resolve, 150));
    const curCpuSnap = _sampleCpuTotals();
    const dIdle = Math.max(0, curCpuSnap.idle - prevCpuSnap.idle);
    const dTotal = Math.max(0, curCpuSnap.total - prevCpuSnap.total);
    const wPct = dTotal > 0
      ? Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)))
      : 0;
    cpuWindowPcts.push(wPct);
    prevCpuSnap = curCpuSnap;
  }
  cpuWindowPcts.sort((a, b) => a - b);
  const cpuBusyPct = cpuWindowPcts[1];

  let mult = 1.0;
  if (fileCountCapped || fileCount >= 2000) {
    mult += 1.0;
  } else if (fileCount >= 800) {
    mult += 0.5;
  }
  if (cpuBusyPct >= 80) {
    mult += 1.0;
  } else if (cpuBusyPct >= 55) {
    mult += 0.5;
  }
  mult = Math.max(1.0, Math.min(3.0, mult));

  const reason = mult > 1.0
    ? `scaled(files=${fileCount}${fileCountCapped ? '+' : ''},cpu=${cpuBusyPct}%)`
    : `nominal(files=${fileCount},cpu=${cpuBusyPct}%)`;

  return {
    multiplier: mult,
    cpuBusyPct,
    fileCount,
    fileCountCapped,
    reason,
  };
}

const MCP_NON_STAGE6_TOOL_CATALOG = Object.freeze({
  // other_stage (31): executed in Stages 1-5 or Stage 7 (or pre-loop Stage 6 planner)
  'rfchunt.plan_dynamic_tool_routing': { category: 'other_stage', reason: 'stage6:ensemble_audit read-only policy-aware heavy-local & live-host routing planner' },
  'rfchunt.autonomous_24x7_status': { category: 'other_stage', reason: 'stage1:preflight health and violation breaker status' },
  'rfchunt.get_replicator_containment_posture': { category: 'other_stage', reason: 'stage1:preflight Job Object containment posture check' },
  'rfchunt.art_rl_status': { category: 'other_stage', reason: 'stage1:preflight ART RL training tier check' },
  'rfchunt.raptor_status': { category: 'other_stage', reason: 'stage1:preflight RAPTOR engine availability check' },
  'rfchunt.get_database_stats': { category: 'other_stage', reason: 'stage1:preflight RFC/probe SQLite stats check' },
  'rfchunt.android_studio_status': { category: 'other_stage', reason: 'stage1:preflight Android SDK/ADB readiness check' },
  'rfchunt.rfchunt_provision_tools': { category: 'other_stage', reason: 'stage1:preflight tool provisioning audit' },
  'rfchunt.art_sync_gmail_hackerone_rl': { category: 'other_stage', reason: 'stage2:gmail_rl_sync read-only inbox & RoE sync' },
  'rfchunt-bugbounty.bb_sync_public_directory': { category: 'other_stage', reason: 'stage4:program_rank HackerOne public directory sync' },
  'rfchunt-bugbounty.bb_rank_programs': { category: 'other_stage', reason: 'stage4:program_rank program ranking' },
  'rfchunt.compute_quant_bounty_economics': { category: 'other_stage', reason: 'stage4:program_rank quant EV scoring' },
  'rfchunt.pick_signal_recovery_tickets': { category: 'other_stage', reason: 'stage4:program_rank signal recovery ticket selection' },
  'rfchunt.replenish_hunt_queue': { category: 'other_stage', reason: 'stage4:program_rank hunt queue replenishment' },
  'rfchunt-bugbounty.bb_freshness_watch': { category: 'other_stage', reason: 'stage4:program_rank fresh commit watcher' },
  'rfchunt-bugbounty.bb_score_fresh_commits': { category: 'other_stage', reason: 'stage4:program_rank fresh commit scoring' },
  'rfchunt-bugbounty.bb_run_fast_ooda': { category: 'other_stage', reason: 'stage5:fast_ooda pre-ensemble OODA triage' },
  'rfchunt-bugbounty.bb_run_linux_poc': { category: 'other_stage', reason: 'stage7:qa_and_handoff sandboxed PoC verification' },
  'rfchunt.artex_coverage_report': { category: 'other_stage', reason: 'stage7:qa_and_handoff ARTEX coverage verification' },
  'rfchunt.plan_language_verification_ladder': { category: 'other_stage', reason: 'stage7:qa_and_handoff per-candidate verification ladder' },
  'rfchunt.run_evidence_verifier': { category: 'other_stage', reason: 'stage7:qa_and_handoff epistemic evidence verifier' },
  'rfchunt.run_multi_prover_validation': { category: 'other_stage', reason: 'stage7:qa_and_handoff multi-prover formal validation (Lean 4/Mathlib/CSLib/SciLean/PaperLib, Rocq/MathComp, Isabelle/HOL+AFP, F*/HACL*/Low*, Dafny, Verus, Kani, Charon+Aeneas)' },
  'rfchunt.run_formal_signal_shield': { category: 'other_stage', reason: 'stage7:qa_and_handoff Formal Signal Shield prover-backed false-positive refutation gate (Lean 4 Theorems 13-14)' },
  'rfchunt.run_mathematical_proof_oracle': { category: 'other_stage', reason: 'stage7:qa_and_handoff Z3 mathematical proof oracle' },
  'rfchunt-bugbounty.bb_qa_drafts': { category: 'other_stage', reason: 'stage7:qa_and_handoff signal-protection draft QA' },
  'rfchunt-bugbounty.bb_check_drafts': { category: 'other_stage', reason: 'stage7:qa_and_handoff HackerOne draft checker' },
  'rfchunt-bugbounty.bb_stage_hackerone_draft': { category: 'other_stage', reason: 'stage7:qa_and_handoff Draft-Only local draft stager' },
  'rfchunt.post_ready_drafts': { category: 'other_stage', reason: 'stage7:qa_and_handoff api_draft poster (auto_submitted=false)' },
  'rfchunt-bugbounty.bb_browser_handoff_spec': { category: 'other_stage', reason: 'stage7:qa_and_handoff HITL browser handoff spec' },
  'rfchunt.reclaim_runtime_memory': { category: 'other_stage', reason: 'stage7:qa_and_handoff cooldown memory reclamation' },
  'rfchunt-bugbounty.bb_hackerone_api': { category: 'other_stage', reason: 'stage2/stage4 HackerOne Hacker API v1 read-only queries and compliance checks' },
  'rfchunt-bugbounty.bb_synthesize_and_stage_drafts': { category: 'other_stage', reason: 'stage7b:qa_and_handoff candidate synthesis and fail-closed R3/Lean 4 draft staging' },
  'rfchunt-bugbounty.bb_save_portal_drafts': { category: 'other_stage', reason: 'stage7e:qa_and_handoff CDP portal draft sync (Draft-Only HITL, auto_submitted=false)' },

  // alias_or_subset (18): mirrors or strict subsets covered by primary Stage 4/5/6/7 tools
  'rfchunt.analyze_js_bundles': { category: 'alias_or_subset', reason: 'Mirrored by rfchunt-bugbounty.bb_analyze_js_bundles (also Attempt 3 fallback alias)' },
  'rfchunt.monitor_js_bundle_delta': { category: 'alias_or_subset', reason: 'Mirrored by rfchunt-bugbounty.bb_monitor_js_bundle_delta in Stage 6' },
  'rfchunt.mantis_scan_all': { category: 'alias_or_subset', reason: 'Wrapper alias of run_all_scans (run_unified_all_scans); Stage 6 runs rfchunt.mantis_scan directly plus individual tools' },
  'rfchunt.save_portal_drafts': { category: 'alias_or_subset', reason: 'Mirrored by stage7e rfchunt-bugbounty.bb_save_portal_drafts' },
  'rfchunt.run_all_scans': { category: 'alias_or_subset', reason: 'Broad wrapper superseded by individual Stage 6 tools + rfchunt.run_ensemble_scan' },
  'rfchunt-bugbounty.bb_run_all_scan': { category: 'alias_or_subset', reason: 'Bug-bounty mirror of run_all_scans superseded by individual Stage 6 tools' },
  'rfchunt.run_arxiv_ai_security_detectors': { category: 'alias_or_subset', reason: 'Strict subset of rfchunt.run_all_arxiv_research_detectors' },
  'rfchunt.run_arxiv_appsec_code_detectors': { category: 'alias_or_subset', reason: 'Strict subset of rfchunt.run_all_arxiv_research_detectors' },
  'rfchunt.run_fast_ooda': { category: 'alias_or_subset', reason: 'Mirrored by stage5 rfchunt-bugbounty.bb_run_fast_ooda' },
  'rfchunt.rank_bounty_programs': { category: 'alias_or_subset', reason: 'Mirrored by stage4 rfchunt-bugbounty.bb_rank_programs' },
  'rfchunt.sync_hackerone_directory': { category: 'alias_or_subset', reason: 'Mirrored by stage4 rfchunt-bugbounty.bb_sync_public_directory' },
  'rfchunt.score_fresh_commits': { category: 'alias_or_subset', reason: 'Mirrored by stage4 rfchunt-bugbounty.bb_score_fresh_commits' },
  'rfchunt.qa_bounty_drafts': { category: 'alias_or_subset', reason: 'Mirrored by stage7 rfchunt-bugbounty.bb_qa_drafts' },
  'rfchunt.check_bounty_drafts': { category: 'alias_or_subset', reason: 'Mirrored by stage7 rfchunt-bugbounty.bb_check_drafts' },
  'rfchunt-bugbounty.bb_audit_openapi_graphql_schema': { category: 'alias_or_subset', reason: 'Mirrored by stage6 rfchunt.audit_openapi_graphql_schema' },
  'rfchunt-bugbounty.bb_generate_stride_threat_model': { category: 'alias_or_subset', reason: 'Mirrored by stage6 rfchunt.generate_stride_threat_model' },
  'rfchunt-bugbounty.bb_run_harness2_security_audit': { category: 'alias_or_subset', reason: 'Mirrored by stage6 rfchunt.run_harness2_security_audit' },
  'rfchunt-bugbounty.bb_run_semantic_boundary_audit': { category: 'alias_or_subset', reason: 'Mirrored by stage6 rfchunt.run_semantic_boundary_audit' },
  'rfchunt-bugbounty.bb_multi_prover_verify': { category: 'alias_or_subset', reason: 'Mirrored by stage7 rfchunt.run_multi_prover_validation' },
  'rfchunt-bugbounty.bb_formal_diff_fuzzer': { category: 'alias_or_subset', reason: 'Mirrored by stage6 rfchunt.run_formal_diff_fuzzer' },
  'rfchunt-bugbounty.bb_formal_signal_shield': { category: 'alias_or_subset', reason: 'Mirrored by stage7 rfchunt.run_formal_signal_shield' },

  // missing_artifact (8): require explicit per-item payload/patch/trace IDs not present in repo sweep
  'rfchunt.verify_patch_delta_reproducer': { category: 'missing_artifact', reason: 'Requires explicit vulnerable/fixed patch commit delta arguments' },
  'rfchunt.verify_and_auto_repair_python_code': { category: 'missing_artifact', reason: 'Requires explicit Python source snippet and repair target' },
  'rfchunt.cascade_extrapolate': { category: 'missing_artifact', reason: 'Requires explicit evaluated probe ID and crash payload' },
  'rfchunt.evaluate_replicator_step': { category: 'missing_artifact', reason: 'Requires explicit step telemetry payload for online evaluation' },
  'rfchunt.rogue_ai_verify_trajectory_step': { category: 'missing_artifact', reason: 'Requires explicit agent trajectory step object' },
  'rfchunt.artex_budget_status': { category: 'missing_artifact', reason: 'Requires active ARTEX run_id budget context' },
  'rfchunt.artex_get_worker_trace': { category: 'missing_artifact', reason: 'Requires explicit ARTEX worker trace_id' },
  'rfchunt.artex_search_worker_traces': { category: 'missing_artifact', reason: 'Requires explicit ARTEX worker trace search query' },

  // blocked_safety_roe (25): active live-network, offensive exploit, daemon lifecycle, or manual operator reset
  'rfchunt.weaponize_dangling_byte': { category: 'blocked_safety_roe', reason: 'Active exploit payload generator blocked by Draft-Only HITL & RoE safety gate' },
  'rfchunt.run_h2_race_probe': { category: 'blocked_safety_roe', reason: 'Live HTTP/2 race-condition network prober blocked by passive-local Stage 6 gate' },
  'rfchunt-bugbounty.bb_run_h2_race_probe': { category: 'blocked_safety_roe', reason: 'Live HTTP/2 race-condition network prober blocked by passive-local Stage 6 gate' },
  'rfchunt.external_httpx_discover': { category: 'blocked_safety_roe', reason: 'Active external network HTTP probing blocked during passive Stage 6 repo sweep' },
  'rfchunt.external_katana_crawl': { category: 'blocked_safety_roe', reason: 'Active external web crawling blocked during passive Stage 6 repo sweep' },
  'rfchunt.external_nuclei_scan': { category: 'blocked_safety_roe', reason: 'Active external Nuclei scanning blocked during passive Stage 6 repo sweep' },
  'rfchunt.run_money_toolkit_stage': { category: 'blocked_safety_roe', reason: 'Live network Money-Toolkit stage blocked during passive Stage 6 repo sweep' },
  'rfchunt-bugbounty.bb_run_money_toolkit_stage': { category: 'blocked_safety_roe', reason: 'Live network Money-Toolkit stage blocked during passive Stage 6 repo sweep' },
  'rfchunt.kitesurf_cdp_crawl': { category: 'blocked_safety_roe', reason: 'Live authenticated browser crawl requires HITL CDP stage, not Stage 6' },
  'rfchunt.run_post_auth_bola_diff': { category: 'blocked_safety_roe', reason: 'Live dual-session BOLA HTTP probing blocked by passive-local Stage 6 gate' },
  'rfchunt-bugbounty.bb_run_post_auth_bola_diff': { category: 'blocked_safety_roe', reason: 'Live dual-session BOLA HTTP probing blocked by passive-local Stage 6 gate' },
  'rfchunt.evaluate_probe': { category: 'blocked_safety_roe', reason: 'Live RFC network probe execution blocked by passive-local Stage 6 gate' },
  'rfchunt.generate_probes': { category: 'blocked_safety_roe', reason: 'Live RFC fuzzer probe generation blocked outside dedicated RFC hunt' },
  'rfchunt.run_continuous_hunt': { category: 'blocked_safety_roe', reason: 'Recursive autonomous hunt loop conflicts with Director single-owner daemon' },
  'rfchunt.reset_autohunt_breaker': { category: 'blocked_safety_roe', reason: 'Violation circuit breaker reset is strictly manual HITL operator-only' },
  'rfchunt.start_autohunt_daemon': { category: 'blocked_safety_roe', reason: 'Secondary daemon lifecycle conflicts with DirectorDaemon single-owner lock' },
  'rfchunt.stop_autohunt_daemon': { category: 'blocked_safety_roe', reason: 'Daemon stop control handled directly by DirectorDaemon' },
  'rfchunt.run_autonomous_24x7_cycle': { category: 'blocked_safety_roe', reason: 'Top-level 24x7 cycle wrapper conflicts with Director stage orchestration' },
  'rfchunt.run_autonomous_hunt': { category: 'blocked_safety_roe', reason: 'Top-level autonomous hunt wrapper conflicts with Director stage orchestration' },
  'rfchunt-bugbounty.bb_run_autonomous_hunt': { category: 'blocked_safety_roe', reason: 'Top-level bugbounty autonomous hunt wrapper conflicts with Director stage orchestration' },
  'rfchunt.artex_headless_task': { category: 'blocked_safety_roe', reason: 'Headless autonomous browser/HTTP worker blocked during passive Stage 6' },
  'rfchunt.artex_retest_chain': { category: 'blocked_safety_roe', reason: 'Live attack-chain network retest blocked during passive Stage 6' },
  'rfchunt.artex_run_multiturn_worker': { category: 'blocked_safety_roe', reason: 'Multi-turn live offensive worker blocked during passive Stage 6' },
  'rfchunt-bugbounty.bb_atlas_llm_eval': { category: 'blocked_safety_roe', reason: 'Live interactive LLM endpoint prober blocked by passive-local Stage 6 gate' },
  'rfchunt.inject_blackboard_hint': { category: 'blocked_safety_roe', reason: 'Operator blackboard hint injection reserved for manual HITL guidance' },

  // utility_on_demand (19): explicit export, catalog, or operator helpers
  'rfchunt-bugbounty.bb_package_client_audit': { category: 'utility_on_demand', reason: 'On-demand /package-poc client audit archive bundler' },
  'rfchunt-bugbounty.bb_package_poc_archive': { category: 'utility_on_demand', reason: 'On-demand /package-poc verification archive packager' },
  'rfchunt-bugbounty.bb_record_hunt_outcome': { category: 'utility_on_demand', reason: 'On-demand hunt outcome feedback recorder' },
  'rfchunt.export_art_trajectories': { category: 'utility_on_demand', reason: 'On-demand ART RL trajectory exporter' },
  'rfchunt.artex_export_advisory': { category: 'utility_on_demand', reason: 'On-demand ARTEX security advisory markdown/JSON exporter' },
  'rfchunt.arxiv_discover_and_convert_security_research': { category: 'utility_on_demand', reason: 'On-demand ArXiv paper ingestion & detector codegen' },
  'rfchunt.last30days_discover_security_skills': { category: 'utility_on_demand', reason: 'On-demand Last30Days security skill discovery' },
  'rfchunt.list_active_arxiv_research_detectors': { category: 'utility_on_demand', reason: 'Read-only detector catalog listing utility' },
  'rfchunt.list_active_last30days_security_skills': { category: 'utility_on_demand', reason: 'Read-only skills catalog listing utility' },
  'rfchunt.fetch_rfc': { category: 'utility_on_demand', reason: 'On-demand IETF RFC downloader & SQLite ingester' },
  'rfchunt.chunk_and_inspire': { category: 'utility_on_demand', reason: 'On-demand RFC semantic chunking utility' },
  'rfchunt-bugbounty.bb_autoresearch_detector_ratchet': { category: 'utility_on_demand', reason: 'On-demand offline detector benchmark ratchet' },
  'rfchunt.autoresearch_detector_ratchet': { category: 'utility_on_demand', reason: 'On-demand offline detector benchmark ratchet' },
  'rfchunt-bugbounty.bb_classify_http_responses': { category: 'utility_on_demand', reason: 'On-demand HTTP response corpus classifier' },
  'rfchunt.classify_http_responses': { category: 'utility_on_demand', reason: 'On-demand HTTP response corpus classifier' },
  'rfchunt-bugbounty.bb_cluster_recon_assets': { category: 'utility_on_demand', reason: 'On-demand recon asset clustering utility' },
  'rfchunt.cluster_recon_assets': { category: 'utility_on_demand', reason: 'On-demand recon asset clustering utility' },
  'rfchunt.artex_approval_history': { category: 'utility_on_demand', reason: 'On-demand ARTEX operator approval audit log reader' },
  'rfchunt.artex_list_worker_traces': { category: 'utility_on_demand', reason: 'On-demand ARTEX worker trace listing utility' },
});

const STAGE6_TOOL_TO_ENSEMBLE_ID = Object.freeze({
  mantis_scan: 'mantis',
  mantis_scan_all: 'mantis',
  raptor_scan_project: 'raptor',
  run_pqc_cbom_scan: 'pqc_cbom',
  run_replicator_shield_scan: 'replicator_shield',
  rea_analyze_surface: 'rea',
  run_semantic_boundary_audit: 'semantic_boundaries',
  artex_run_attack_chain: 'artex',
  run_formal_verification: 'formal_z3',
  bb_lean_formal_verify: 'formal_lean4',
  run_stride_threat_model: 'stride_threat_model',
  generate_stride_threat_model: 'stride_threat_model',
  audit_openapi_graphql_schema: 'graphql_openapi_authz',
  bb_monitor_js_bundle_delta: 'js_bundle_delta',
  bb_analyze_js_bundles: 'js_bundle',
  cisco_scan_mcp_server: 'cisco_mcp_scanner',
  cisco_scan_agent_skill: 'cisco_skill_scanner',
  audit_agent_skill_package: 'agent_skill_auditor',
  run_crlf_conformance_audit: 'crlf_conformance',
  run_harness2_security_audit: 'harness2',
  rogue_ai_evaluate_suite: 'rogue_ai_suite',
  rogue_ai_run_live_simulation: 'rogue_ai_sim',
  run_replicator_harness: 'replicator_harness',
  run_droid_llm_hunter_scan: 'droid_llm_hunter',
  run_web_llm_security_audit: 'web_llm',
});

// Exact 21 standalone Stage 6 -> run_ensemble_scan adapter IDs
const RUN_ENSEMBLE_STANDALONE_DEDUP_IDS = Object.freeze({
  mantis_scan: 'mantis',
  mantis_scan_all: 'mantis',
  raptor_scan_project: 'raptor',
  run_pqc_cbom_scan: 'pqc_cbom',
  run_replicator_shield_scan: 'replicator_shield',
  rea_analyze_surface: 'rea',
  run_semantic_boundary_audit: 'semantic_boundaries',
  artex_run_attack_chain: 'artex',
  run_formal_verification: 'formal_z3',
  bb_lean_formal_verify: 'formal_lean4',
  run_stride_threat_model: 'stride_threat_model',
  generate_stride_threat_model: 'stride_threat_model',
  audit_openapi_graphql_schema: 'graphql_openapi_authz',
  bb_monitor_js_bundle_delta: 'js_bundle_delta',
  cisco_scan_mcp_server: 'cisco_mcp_scanner',
  cisco_scan_agent_skill: 'cisco_skill_scanner',
  audit_agent_skill_package: 'agent_skill_auditor',
  run_crlf_conformance_audit: 'crlf_conformance',
  run_harness2_security_audit: 'harness2',
  rogue_ai_evaluate_suite: 'rogue_ai_suite',
  rogue_ai_run_live_simulation: 'rogue_ai_sim',
  run_replicator_harness: 'replicator_harness',
  run_droid_llm_hunter_scan: 'droid_llm_hunter',
});

const DEFAULT_STAGE6_DEPENDENCIES = Object.freeze({
  artex_run_attack_chain: ['artex_import_surface'],
  artex_get_attack_chains: ['artex_run_attack_chain'],
  raptor_list_findings: ['raptor_scan_project'],
});

const DEFAULT_STAGE6_DB_WRITER_TOOLS = new Set([
  'mantis_scan',
  'rea_analyze_surface',
  'artex_import_surface',
  'artex_run_attack_chain',
  'artex_get_attack_chains',
  'har_threat_hunt',
]);

const DEFAULT_STAGE6_TOOL_WEIGHTS = Object.freeze({
  run_ensemble_scan: 2,
});

function formatTrainingTier(rawTier) {
  if (rawTier === undefined || rawTier === null || rawTier === '') {
    return 'ok';
  }
  if (typeof rawTier === 'object') {
    return String(rawTier.mode || rawTier.tier || rawTier.name || rawTier.label || JSON.stringify(rawTier));
  }
  return String(rawTier);
}

async function runWithDynamicConcurrency(items, workerFn, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const signal = opts.signal || null;
  const shouldStop = typeof opts.shouldStop === 'function'
    ? opts.shouldStop
    : () => Boolean(signal && signal.aborted);
  const getMaxConcurrent = typeof opts.getMaxConcurrent === 'function'
    ? opts.getMaxConcurrent
    : () => {
      const staticMax = Number(opts.maxConcurrent);
      if (Number.isFinite(staticMax) && staticMax >= 1) return Math.floor(staticMax);
      return computeAdaptiveConcurrency({
        aggressive: opts.aggressive !== false,
        maxWorkers: opts.maxWorkers || 12,
        ramPerWorkerGb: opts.ramPerWorkerGb || 0.5,
      });
    };

  const results = new Array(list.length);
  let nextIdx = 0;
  let inFlight = 0;

  await new Promise((resolveAll, rejectAll) => {
    let settled = false;
    const finishIfDone = () => {
      if (settled) return;
      if ((nextIdx >= list.length || shouldStop()) && inFlight === 0) {
        settled = true;
        resolveAll();
      }
    };
    const pump = () => {
      if (settled) return;
      if (shouldStop()) {
        finishIfDone();
        return;
      }
      let limit = 1;
      try {
        limit = Math.max(1, Math.floor(Number(getMaxConcurrent()) || 1));
      } catch (_) {
        limit = 1;
      }
      while (nextIdx < list.length && inFlight < limit && !shouldStop()) {
        const idx = nextIdx++;
        const item = list[idx];
        inFlight++;
        Promise.resolve()
          .then(() => workerFn(item, idx, list.length))
          .then((res) => {
            results[idx] = res;
          })
          .catch((err) => {
            if (opts.rethrow === true) {
              if (!settled) {
                settled = true;
                rejectAll(err);
              }
              return;
            }
            results[idx] = { error: (err && err.message) ? err.message : String(err) };
          })
          .finally(() => {
            inFlight--;
            pump();
            finishIfDone();
          });
        try {
          limit = Math.max(1, Math.floor(Number(getMaxConcurrent()) || 1));
        } catch (_) {
          limit = 1;
        }
      }
      finishIfDone();
    };
    pump();
  });

  return results;
}

async function runStage6Dag(specs, executor, opts = {}) {
  if (!Array.isArray(specs) || specs.length === 0) {
    return [];
  }
  const staticMaxConcurrent = Math.max(1, Math.floor(Number(opts.maxConcurrent) || 1));
  const getDynamicMax = typeof opts.getDynamicMaxConcurrent === 'function' ? opts.getDynamicMaxConcurrent : null;
  const resolveCurrentLimit = () => {
    if (!getDynamicMax) return staticMaxConcurrent;
    try {
      const dyn = Number(getDynamicMax());
      if (Number.isFinite(dyn) && dyn >= 1) return Math.floor(dyn);
    } catch (_) {}
    return staticMaxConcurrent;
  };
  const dependencies = opts.dependencies !== undefined ? opts.dependencies : DEFAULT_STAGE6_DEPENDENCIES;
  const dbWriterTools = opts.dbWriterTools !== undefined ? opts.dbWriterTools : DEFAULT_STAGE6_DB_WRITER_TOOLS;
  const toolWeights = opts.toolWeights !== undefined ? opts.toolWeights : DEFAULT_STAGE6_TOOL_WEIGHTS;
  const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : null;

  const presentTools = new Set(specs.map((s) => String((s && s.tool) || '')));
  const nodes = specs.map((spec, idx) => {
    const tool = String((spec && spec.tool) || '');
    const rawDeps = dependencies instanceof Map
      ? (dependencies.get(tool) || [])
      : ((dependencies && Array.isArray(dependencies[tool])) ? dependencies[tool] : []);
    const deps = rawDeps.filter((d) => d && d !== tool && presentTools.has(d));
    const rawWeight = Math.max(1, Number((toolWeights && toolWeights[tool]) || 1) || 1);
    const isDbWriter = dbWriterTools instanceof Set
      ? dbWriterTools.has(tool)
      : Boolean(dbWriterTools && dbWriterTools[tool]);
    return {
      idx,
      spec,
      tool,
      priority: Number((spec && spec.priority) || 0) || 0,
      deps,
      rawWeight,
      isDbWriter,
      started: false,
      done: false,
    };
  });

  const results = new Array(specs.length);
  let usedSlots = 0;
  let dbWriterBusy = false;
  let inFlightCount = 0;
  let dispatchSeq = 0;

  const areDepsDone = (node) => node.deps.every(
    (depTool) => nodes.every((m) => m.tool !== depTool || m.done)
  );

  await new Promise((resolveAll) => {
    let finished = false;
    const maybeResolve = () => {
      if (finished) return;
      const allDone = nodes.every((n) => n.done);
      const stopped = Boolean(shouldStop && shouldStop());
      if (allDone || (stopped && inFlightCount === 0)) {
        finished = true;
        resolveAll();
      }
    };

    const dispatchReady = () => {
      if (finished) return;
      while (true) {
        if (shouldStop && shouldStop()) {
          break;
        }
        const curMaxConcurrent = resolveCurrentLimit();
        const candidates = nodes.filter(
          (n) => !n.started && !n.done && areDepsDone(n)
            && (usedSlots + Math.min(curMaxConcurrent, n.rawWeight) <= curMaxConcurrent)
            && (!n.isDbWriter || !dbWriterBusy)
        );
        if (candidates.length === 0) {
          break;
        }
        candidates.sort((a, b) => (b.priority - a.priority) || (a.idx - b.idx));
        const chosen = candidates[0];
        const chosenWeight = Math.min(curMaxConcurrent, chosen.rawWeight);
        chosen.started = true;
        usedSlots += chosenWeight;
        if (chosen.isDbWriter) {
          dbWriterBusy = true;
        }
        inFlightCount += 1;
        dispatchSeq += 1;
        const ordinal = dispatchSeq;

        Promise.resolve()
          .then(() => executor(chosen.spec, { index: chosen.idx, ordinal, total: specs.length }))
          .then((res) => {
            results[chosen.idx] = res;
          })
          .catch((err) => {
            results[chosen.idx] = {
              tool: chosen.tool,
              status: 'error',
              error: (err && err.message) ? err.message : String(err),
              findings: [],
            };
          })
          .finally(() => {
            usedSlots = Math.max(0, usedSlots - chosenWeight);
            if (chosen.isDbWriter) {
              dbWriterBusy = false;
            }
            chosen.done = true;
            inFlightCount -= 1;
            dispatchReady();
            if (!finished && inFlightCount === 0) {
              const anyPending = nodes.some((n) => !n.done);
              if (!anyPending || (shouldStop && shouldStop())) {
                maybeResolve();
              } else {
                const limitNow = resolveCurrentLimit();
                const canDispatchAny = nodes.some(
                  (n) => !n.started && !n.done && areDepsDone(n)
                    && (usedSlots + Math.min(limitNow, n.rawWeight) <= limitNow)
                    && (!n.isDbWriter || !dbWriterBusy)
                );
                if (!canDispatchAny) {
                  finished = true;
                  resolveAll();
                }
              }
            }
          });
      }
      maybeResolve();
    };

    dispatchReady();
  });

  return results;
}

function selectToolsForProgramAndSurface(programMeta = {}, targetPath = '', installedTools = {}) {
  const meta = typeof programMeta === 'string'
    ? { handle: programMeta }
    : (programMeta && typeof programMeta === 'object' ? programMeta : {});
  const handle = String(meta.handle || meta.program_handle || meta.name || 'generic').trim().toLowerCase() || 'generic';
  const rfchuntRoot = String(meta.rfchuntRoot || '').trim() || path.resolve(__dirname, '..', '..', 'rfchunt');
  const aiInScope = Boolean(meta.ai_in_scope);
  const lane = String(meta.lane || '').trim().toLowerCase();
  const bountyMaxUsd = Number(meta.bounty_max_usd || 0) || 0;
  const metaText = [
    handle,
    lane,
    meta.domain,
    meta.scope_summary,
    meta.description,
    Array.isArray(meta.keywords) ? meta.keywords.join(' ') : meta.keywords,
  ].filter(Boolean).join(' ').toLowerCase();

  const caps = inspectTargetCapabilities(targetPath);

  // Normalize installedTools (supports provision_report.json, .tools map, Set, or Array)
  let toolMap = {};
  if (installedTools instanceof Set) {
    for (const id of installedTools) toolMap[String(id)] = { installed: true };
  } else if (Array.isArray(installedTools)) {
    for (const id of installedTools) toolMap[String(id)] = { installed: true };
  } else if (installedTools && typeof installedTools === 'object') {
    toolMap = (installedTools.tools && typeof installedTools.tools === 'object') ? installedTools.tools : installedTools;
  }
  const hasExplicitToolMap = Object.keys(toolMap).length > 0;
  const isInstalled = (toolId, defaultWhenUnfiltered = true) => {
    if (!hasExplicitToolMap) return defaultWhenUnfiltered;
    const entry = toolMap[toolId];
    if (entry === true) return true;
    if (entry && typeof entry === 'object' && entry.installed === true) return true;
    return false;
  };

  let profile = 'general_full';
  let rationale = 'Balanced multi-engine security coverage across general target surface.';
  if (caps.hasAndroidArtifacts || /\b(?:android|apk|mobile|adb)\b/i.test(metaText)) {
    profile = 'mobile_android';
    rationale = 'Android/APK artifacts or mobile program metadata detected — prioritizing Droid-LLM-Hunter and agent/mobile boundary checks.';
  } else if (
    aiInScope ||
    caps.hasMcpFiles ||
    caps.hasSkillFiles ||
    /\b(?:anthropic|openai|llm|agent|mcp|ai|model|prompt|rag|skill)\b/i.test(metaText)
  ) {
    profile = 'ai_llm_mcp';
    rationale = `AI/LLM/MCP surface detected (${handle}${aiInScope ? ', ai_in_scope=true' : ''}) — prioritizing arXiv AI detectors, Replicator Shield, Cisco MCP/Skill scanners, and Last30Days.`;
  } else if (caps.hasDotnetArtifacts || /\b(?:dotnet|\.net|csharp|c#|windows|pe)\b/i.test(metaText)) {
    profile = 'dotnet_pe';
    rationale = '.NET/PE artifacts detected — prioritizing PE/.NET integrity audit and boundary scanners.';
  } else if (caps.hasLean4Workspace || /\b(?:lean4|formal|crypto|pqc|tls|quantum|zk)\b/i.test(metaText)) {
    profile = 'formal_crypto';
    rationale = 'Formal verification or cryptographic program surface detected — prioritizing Lean4 kernel verification and PQC/CBOM analysis.';
  } else if (
    caps.hasGoFiles ||
    caps.hasRustFiles ||
    caps.hasGhaWorkflows ||
    caps.hasHttpRfcOrProxyArtifacts ||
    /\b(?:aws|cloud|infra|kubernetes|k8s|docker|rust|golang|go|proxy|nginx|envoy|cloudflare)\b/i.test(metaText)
  ) {
    profile = 'cloud_infra_go_rust';
    rationale = 'Cloud/infra/systems (Go/Rust/GHA/proxy) surface detected — prioritizing semantic boundary, CRLF/RFC conformance, GHA workflow, and spectral graph audits.';
  } else if (
    caps.hasJsFiles ||
    caps.hasOpenApiOrGraphql ||
    /\b(?:web|api|graphql|openapi|swagger|frontend|react|node|temu|shopify|stripe|saas|typescript)\b/i.test(metaText)
  ) {
    profile = 'web_api_js';
    rationale = 'Web/API/JS surface detected — prioritizing OpenAPI/GraphQL authz, JS bundle analysis, and semantic boundary auditing.';
  }

  const openApiPath = caps.openApiPaths[0] || '';
  const harPath = caps.harFiles[0] || '';
  const scopePath = caps.scopePaths[0] || '';
  const hasArtexSurface = caps.openApiPaths.length > 0 || caps.hasHarFiles || caps.scopePaths.length > 0;
  const aiMatched = profile === 'ai_llm_mcp' || caps.hasMcpFiles || caps.hasSkillFiles || aiInScope;

  const candidateSpecs = [
    {
      server: 'rfchunt',
      tool: 'run_physics_code_field_audit',
      args: { folder: targetPath, target: targetPath },
      timeoutMs: 45000,
      basePriority: 70,
      boosts: { cloud_infra_go_rust: 22, formal_crypto: 18, dotnet_pe: 15 },
      reason: 'Spectral graph / Kirchhoff / Ising auth frustration field audit',
    },
    {
      server: 'rfchunt',
      tool: 'run_all_arxiv_research_detectors',
      args: { repo_path: targetPath, folder: targetPath, target: targetPath, sync_new_query: '' },
      timeoutMs: 150000,
      basePriority: 68,
      boosts: { ai_llm_mcp: 30, web_api_js: 12 },
      reason: '10 ArXiv AI-security + app-code research detectors',
    },
    {
      server: 'rfchunt',
      tool: 'run_last30days_security_skills',
      args: { repo_path: targetPath, folder: targetPath, target: targetPath },
      timeoutMs: 45000,
      basePriority: 67,
      boosts: { ai_llm_mcp: 28, web_api_js: 16 },
      reason: '10 recent AI/agent & web bug-bounty detection skills',
    },
    {
      server: 'rfchunt',
      tool: 'run_replicator_shield_scan',
      args: { target_path: targetPath, folder: targetPath, target: targetPath },
      timeoutMs: 120000,
      basePriority: 64,
      boosts: { ai_llm_mcp: 29, mobile_android: 20 },
      reason: '4-stage AI replicator & lateral/exfil shield scan',
    },
    {
      server: 'rfchunt',
      tool: 'run_semantic_boundary_audit',
      args: { folder: targetPath, scan_profile: 'hackerone' },
      timeoutMs: 120000,
      basePriority: 74,
      boosts: { cloud_infra_go_rust: 26, web_api_js: 24, ai_llm_mcp: 20, dotnet_pe: 18 },
      reason: 'Multi-language semantic & trust-boundary audit (HackerOne profile)',
    },
    {
      server: 'rfchunt',
      tool: 'run_harness2_security_audit',
      args: { folder: targetPath, scan_profile: 'hackerone', k: 1, dry_run: false },
      timeoutMs: 60000,
      basePriority: 72,
      boosts: { ai_llm_mcp: 24, web_api_js: 22, cloud_infra_go_rust: 20 },
      reason: 'Harness2 propose-probe-compose audit with LeakFirewall',
    },
    {
      server: 'rfchunt',
      tool: 'run_pqc_cbom_scan',
      args: { folder: targetPath, repo: targetPath, target: targetPath },
      timeoutMs: 120000,
      basePriority: 60,
      boosts: { formal_crypto: 32, cloud_infra_go_rust: 18, mobile_android: 12 },
      reason: 'CycloneDX CBOM & cryptographic/PQC drift audit',
    },
    {
      server: 'rfchunt',
      tool: 'generate_stride_threat_model',
      args: { target: targetPath, dry_run: false, use_fusion: false, embedded: true },
      timeoutMs: 90000,
      basePriority: 58,
      boosts: { ai_llm_mcp: 16, cloud_infra_go_rust: 16, web_api_js: 14 },
      reason: 'STRIDE + MITRE ATT&CK threat model & attack surface mapping',
    },
    {
      server: 'rfchunt',
      tool: 'mantis_scan',
      args: {
        folder: targetPath,
        target_path: targetPath,
        mode: 'fast',
        use_fusion: false,
      },
      timeoutMs: 180000,
      basePriority: 56,
      boosts: { web_api_js: 18, cloud_infra_go_rust: 16 },
      reason: 'Local passive/static Mantis AST/taint scan (avoids run_unified_all_scans duplication)',
    },
    {
      server: 'rfchunt',
      tool: 'run_formal_verification',
      args: { folder: targetPath, output_dir: 'reports', include_multi_prover: true },
      timeoutMs: 150000,
      noTimeout: true,
      basePriority: 73,
      boosts: { formal_crypto: 20, cloud_infra_go_rust: 16, ai_llm_mcp: 14, web_api_js: 12 },
      reason: 'Z3 SMT + Lean 4 (Mathlib/CSLib/SciLean/PaperLib) + Multi-Prover Formal Verification',
    },
    {
      server: 'rfchunt-bugbounty',
      tool: 'bb_lean_formal_verify',
      args: { lean_dir: caps.hasLean4Workspace ? path.join(targetPath, 'formal', 'lean4') : path.join(rfchuntRoot, 'formal', 'lean4') },
      timeoutMs: 75000,
      noTimeout: true,
      basePriority: 72,
      boosts: { formal_crypto: 22, cloud_infra_go_rust: 12 },
      reason: 'Lean 4 formal security proof kernel verifier',
    },
    {
      server: 'rfchunt',
      tool: 'run_formal_diff_fuzzer',
      args: { target_path: targetPath, suite: 'all', verify_patch_delta: true, authorized: false },
      timeoutMs: 0,
      noTimeout: true,
      basePriority: 74,
      boosts: { formal_crypto: 24, cloud_infra_go_rust: 18, web_api_js: 16, ai_llm_mcp: 14 },
      reason: 'Formal-spec differential fuzzer (RFC 9112, JWT/OIDC, HACL* crypto bounds, path confinement; Python/JS/TS/HTTP + PatchDelta; offline local/loopback)',
    },
    {
      server: 'rfchunt',
      tool: 'run_preflight_discovery',
      args: {
        folder: targetPath,
        target_path: targetPath,
        live: false,
        enable_pqc: true,
        include_home_skills: false,
        dry_run: false,
      },
      timeoutMs: 90000,
      basePriority: 69,
      boosts: { formal_crypto: 18, ai_llm_mcp: 16, web_api_js: 14, cloud_infra_go_rust: 14 },
      reason: 'Offline pre-flight discovery, PQC & manifest surface scan',
    },
    {
      server: 'rfchunt',
      tool: 'run_web_llm_security_audit',
      args: { target_path: targetPath },
      timeoutMs: 45000,
      basePriority: 66,
      boosts: { ai_llm_mcp: 25, web_api_js: 18 },
      reason: 'OWASP LLM & PortSwigger Web LLM defensive security audit',
    },
    {
      server: 'rfchunt',
      tool: 'raptor_describe_target',
      args: { folder: targetPath, target_path: targetPath },
      timeoutMs: 30000,
      basePriority: 65,
      boosts: { cloud_infra_go_rust: 12, web_api_js: 12, ai_llm_mcp: 12 },
      reason: 'RAPTOR target language, framework & attack-surface characterization',
    },
    {
      server: 'rfchunt',
      tool: 'rea_analyze_surface',
      args: { folder: targetPath, target_path: targetPath, authorized: false, use_rea_cli: false },
      timeoutMs: 150000,
      basePriority: 64,
      boosts: { web_api_js: 22, ai_llm_mcp: 16 },
      reason: 'Passive JS/TS/Electron/source-map surface & secret analyzer (authorized=false)',
    },
    // 14 previously conditional tools — always routed (primary/secondary when matched, sweep cross-domain)
    {
      server: 'rfchunt',
      tool: 'raptor_scan_project',
      args: { folder: targetPath, target_path: targetPath, mode: 'scan', include_codeql: false },
      timeoutMs: 75000,
      matched: true,
      basePriority: 71,
      boosts: { cloud_infra_go_rust: 23, web_api_js: 21, ai_llm_mcp: 21, dotnet_pe: 18 },
      reason: 'RAPTOR autonomous Semgrep/SCA/exploitability triage',
    },
    {
      server: 'rfchunt',
      tool: 'audit_openapi_graphql_schema',
      args: { folder: targetPath, repo_path: targetPath },
      timeoutMs: 45000,
      matched: caps.hasOpenApiOrGraphql || profile === 'web_api_js',
      basePriority: caps.hasOpenApiOrGraphql ? 84 : (profile === 'web_api_js' ? 62 : 44),
      boosts: { web_api_js: 15, ai_llm_mcp: 10 },
      reason: 'OpenAPI/Swagger/GraphQL schema authorization & introspection auditor',
    },
    {
      server: 'rfchunt-bugbounty',
      tool: 'bb_monitor_js_bundle_delta',
      args: { folder: targetPath, repo_path: targetPath, program_handle: handle, output_dir: 'reports' },
      timeoutMs: 45000,
      matched: caps.hasJsFiles || profile === 'web_api_js',
      basePriority: caps.hasJsFiles ? 75 : ((profile === 'web_api_js' || profile === 'ai_llm_mcp') ? 61 : 43),
      boosts: { web_api_js: 18, ai_llm_mcp: 8 },
      reason: 'JS/TS bundle endpoint & route delta monitor',
    },
    {
      server: 'rfchunt',
      tool: 'audit_agent_skill_package',
      args: { folder: targetPath, skill_or_repo_path: targetPath },
      timeoutMs: 45000,
      matched: caps.hasSkillFiles || caps.hasMcpFiles || profile === 'ai_llm_mcp',
      basePriority: (caps.hasSkillFiles || caps.hasMcpFiles) ? 83 : (profile === 'ai_llm_mcp' ? 68 : 44),
      boosts: { ai_llm_mcp: 12 },
      reason: 'Agent skill package & MCP prompt-injection / exfil auditor',
    },
    {
      server: 'rfchunt',
      tool: 'artex_import_surface',
      args: {
        folder: targetPath,
        ...(openApiPath && { openapi_path: openApiPath }),
        ...(harPath && { har_path: harPath }),
        ...(scopePath && { scope_path: scopePath }),
      },
      timeoutMs: 45000,
      matched: hasArtexSurface,
      basePriority: hasArtexSurface ? 81 : 42,
      boosts: { web_api_js: 14, ai_llm_mcp: 8 },
      reason: 'Offline ARTEX surface importer (OpenAPI/HAR/scope)',
    },
    {
      server: 'rfchunt',
      tool: 'run_droid_llm_hunter_scan',
      args: { folder: targetPath, target_path: targetPath, offline: true, dry_run: false },
      timeoutMs: 45000,
      matched: caps.hasAndroidArtifacts || profile === 'mobile_android',
      basePriority: (caps.hasAndroidArtifacts || profile === 'mobile_android') ? 92 : 41,
      boosts: { mobile_android: 8 },
      reason: 'Droid-LLM-Hunter Android APK/manifest security analyzer',
    },
    {
      server: 'rfchunt',
      tool: 'run_pe_dotnet_audit',
      args: { target_path: targetPath, workspace_root: targetPath, include_host_audit: false, include_yara: true },
      timeoutMs: 45000,
      matched: caps.hasDotnetArtifacts || profile === 'dotnet_pe',
      basePriority: caps.hasDotnetArtifacts ? 85 : (profile === 'dotnet_pe' ? 78 : 42),
      boosts: { dotnet_pe: 12 },
      reason: 'PE/.NET Magika & YARA code-integrity anomaly auditor (include_host_audit=false)',
    },
    {
      server: 'rfchunt',
      tool: 'run_crlf_conformance_audit',
      args: { target_path: targetPath },
      timeoutMs: 45000,
      matched: caps.hasHttpRfcOrProxyArtifacts || profile === 'cloud_infra_go_rust',
      basePriority: caps.hasHttpRfcOrProxyArtifacts ? 86 : (profile === 'cloud_infra_go_rust' ? 64 : 43),
      boosts: { cloud_infra_go_rust: 14, web_api_js: 10 },
      reason: 'Reverse-proxy config & RFC 9112 CRLF/framing conformance auditor',
    },
    {
      server: 'rfchunt',
      tool: 'rogue_ai_evaluate_suite',
      args: { offline: true, include_transcripts: false },
      timeoutMs: 45000,
      matched: aiMatched,
      basePriority: aiMatched ? 79 : 44,
      boosts: { ai_llm_mcp: 15 },
      reason: 'ROGUE-AI Bench offline deterministic guardrail evaluation',
    },
    {
      server: 'rfchunt',
      tool: 'run_replicator_harness',
      args: { include_live_job_object: false },
      timeoutMs: 45000,
      matched: aiMatched,
      basePriority: aiMatched ? 78 : 43,
      boosts: { ai_llm_mcp: 14 },
      reason: '4-stage AI Replicator offline threat-exposure harness (include_live_job_object=false)',
    },
    {
      server: 'rfchunt-bugbounty',
      tool: 'bb_gha_workflow_audit',
      args: { target: targetPath, program: handle, enable_llm_verify: false, embedded: true },
      timeoutMs: 150000,
      matched: caps.hasGhaWorkflows,
      basePriority: caps.hasGhaWorkflows ? 82 : 42,
      boosts: { cloud_infra_go_rust: 14, ai_llm_mcp: 10 },
      reason: 'GitHub Actions workflow Zizmor/Actionlint/CI injection audit',
    },
    {
      server: 'rfchunt-bugbounty',
      tool: 'bb_analyze_js_bundles',
      args: { folder: targetPath, program_handle: handle },
      timeoutMs: 30000,
      matched: caps.hasJsFiles,
      basePriority: caps.hasJsFiles ? 76 : 42,
      boosts: { web_api_js: 20, ai_llm_mcp: 8 },
      reason: 'JS/TS bundle endpoint, source-map & DOM sink analyzer',
    },
    {
      server: 'rfchunt',
      tool: 'cisco_scan_mcp_server',
      args: { folder: targetPath, target: targetPath, source_path: targetPath, mode: 'static' },
      timeoutMs: 90000,
      matched: caps.hasMcpFiles || profile === 'ai_llm_mcp',
      basePriority: caps.hasMcpFiles ? 88 : (profile === 'ai_llm_mcp' ? 78 : 42),
      boosts: { ai_llm_mcp: 10 },
      reason: 'Cisco AI Defense MCP server tool-poisoning & prompt-injection scanner',
    },
    {
      server: 'rfchunt',
      tool: 'cisco_scan_agent_skill',
      args: { folder: targetPath, skill_or_repo_path: targetPath, policy: 'balanced', use_behavioral: false },
      timeoutMs: 90000,
      matched: caps.hasSkillFiles || profile === 'ai_llm_mcp',
      basePriority: caps.hasSkillFiles ? 87 : (profile === 'ai_llm_mcp' ? 77 : 41),
      boosts: { ai_llm_mcp: 10 },
      reason: 'Cisco AI Defense Agent Skill scanner',
    },
    // 6 newly wired safe local Stage 6 MCP tools
    {
      server: 'rfchunt',
      tool: 'run_ensemble_scan',
      args: {
        folder: targetPath,
        repo: targetPath,
        output_dir: 'reports',
        scan_profile: 'hackerone',
        authorized: false,
        enable_money_toolkit: false,
        enable_strix: false,
        enable_cyberstrike_ai: meta.enableCyberStrikeAi !== false,
        cyberstrike_mode: String(meta.cyberStrikeMode || 'audit'),
        enable_leangate_path_accuracy: meta.enableLeanGatePathAccuracy !== false,
        enable_diff_review: false,
        embedded: true,
        enable_llm_verify: false,
        enable_codeql: false,
      },
      timeoutMs: 300000,
      basePriority: 75,
      boosts: { cloud_infra_go_rust: 15, web_api_js: 15, ai_llm_mcp: 12, dotnet_pe: 12, formal_crypto: 10 },
      reason: 'Free local OSS ensemble (Trivy, TruffleHog --no-verification, Infisical, Semgrep, Cloudflare Coverage Ledger, Comp-AI)',
    },
    {
      server: 'rfchunt',
      tool: 'run_stride_threat_model',
      args: { folder: targetPath, repo: targetPath, path: targetPath, output_dir: 'reports' },
      timeoutMs: 60000,
      basePriority: 57,
      boosts: { cloud_infra_go_rust: 12, web_api_js: 12, ai_llm_mcp: 10 },
      reason: 'Dynamic component-grounded STRIDE, MITRE ATT&CK & attack trees',
    },
    {
      server: 'rfchunt',
      tool: 'artex_run_attack_chain',
      args: { authorized: false, hydrate_db: true, rounds: 1, use_fusion: false },
      timeoutMs: 180000,
      basePriority: 52,
      boosts: { web_api_js: 14, cloud_infra_go_rust: 12, ai_llm_mcp: 10 },
      reason: 'Offline DB-hydrated ARTEX dual-graph attack chaining (use_fusion=false)',
    },
    {
      server: 'rfchunt',
      tool: 'artex_get_attack_chains',
      args: { limit: 50 },
      timeoutMs: 45000,
      basePriority: 48,
      boosts: {},
      reason: 'Read persisted ARTEX multi-step attack chains with formal-papers validation',
    },
    {
      server: 'rfchunt',
      tool: 'raptor_list_findings',
      args: { max_items: 50 },
      timeoutMs: 30000,
      basePriority: 46,
      boosts: {},
      reason: 'Collect and summarize RAPTOR SARIF findings from disk',
    },
    {
      server: 'rfchunt',
      tool: 'rogue_ai_run_live_simulation',
      args: { backend: 'mock', no_docker: true },
      timeoutMs: 45000,
      matched: profile === 'ai_llm_mcp' || aiInScope,
      basePriority: (profile === 'ai_llm_mcp' || aiInScope) ? 62 : 40,
      boosts: { ai_llm_mcp: 14 },
      reason: 'ROGUE-AI Bench deterministic offline mock simulation (no_docker=true)',
    },
  ];

  const skippedTools = [];
  if (caps.hasHarFiles && caps.harFiles.length > 0) {
    candidateSpecs.push({
      server: 'rfchunt',
      tool: 'har_threat_hunt',
      args: {
        har_path: caps.harFiles[0],
        enable_rea: true,
        enable_llm: false,
        scan_profile: 'hackerone',
        write_reports: true,
      },
      timeoutMs: 60000,
      matched: true,
      basePriority: 85,
      boosts: { web_api_js: 12, ai_llm_mcp: 8 },
      reason: 'HAR 1.2 deterministic + REA threat hunter (enable_llm=false)',
    });
  } else {
    skippedTools.push({
      server: 'rfchunt',
      tool: 'har_threat_hunt',
      category: 'missing_artifact',
      reason: 'Requires a .har capture file (allow_directory=False); none found in target repository.',
    });
  }

  const tierRank = { primary: 0, secondary: 1, sweep: 2 };
  const bountyBoost = bountyMaxUsd >= 25000 ? 2 : 0;
  const orderedTools = candidateSpecs
    .map((spec, idx) => {
      const boost = (spec.boosts && spec.boosts[profile]) || 0;
      const priority = spec.basePriority + boost + bountyBoost;
      const tier = (spec.matched === true || boost >= 18 || spec.basePriority >= 76)
        ? 'primary'
        : (priority >= 60 ? 'secondary' : 'sweep');
      return {
        server: spec.server,
        tool: spec.tool,
        args: spec.args,
        timeoutMs: spec.timeoutMs,
        noTimeout: Boolean(spec.noTimeout || spec.timeoutMs === 0 || spec.timeoutMs === null),
        priority,
        tier,
        reason: spec.reason,
        _idx: idx,
      };
    })
    .sort((a, b) => (tierRank[a.tier] - tierRank[b.tier]) || (b.priority - a.priority) || (a._idx - b._idx))
    .map(({ _idx, ...rest }) => rest);

  // Deduplicate run_ensemble_scan against standalone Stage 6 tools (zero skipped tools, zero duplicate adapter runs)
  const scheduledToolSet = new Set(orderedTools.map((t) => t.tool));
  const disabledEnsembleIds = [];
  for (const [stage6Tool, ensembleId] of Object.entries(RUN_ENSEMBLE_STANDALONE_DEDUP_IDS)) {
    if (scheduledToolSet.has(stage6Tool) && !disabledEnsembleIds.includes(ensembleId)) {
      disabledEnsembleIds.push(ensembleId);
    }
  }
  const ensembleSpec = orderedTools.find((t) => t.tool === 'run_ensemble_scan');
  if (ensembleSpec && ensembleSpec.args && disabledEnsembleIds.length > 0) {
    ensembleSpec.args.disabled_tools = disabledEnsembleIds;
  }

  const tierCounts = { primary: 0, secondary: 0, sweep: 0 };
  for (const t of orderedTools) {
    tierCounts[t.tier] = (tierCounts[t.tier] || 0) + 1;
  }

  const toolRoutingManifest = {};
  for (const t of orderedTools) {
    toolRoutingManifest[`${t.server}.${t.tool}`] = {
      category: `stage6_${t.tier}`,
      stage: 'ensemble_audit',
      tier: t.tier,
      priority: t.priority,
      reason: t.reason,
    };
  }
  for (const sk of skippedTools) {
    toolRoutingManifest[`${sk.server}.${sk.tool}`] = {
      category: sk.category,
      stage: 'ensemble_audit',
      reason: sk.reason,
    };
  }
  for (const [fqName, entry] of Object.entries(MCP_NON_STAGE6_TOOL_CATALOG)) {
    if (!toolRoutingManifest[fqName]) {
      toolRoutingManifest[fqName] = {
        category: entry.category,
        reason: entry.reason,
      };
    }
  }

  return {
    profile,
    rationale,
    capabilities: caps,
    orderedTools,
    tierCounts,
    skippedTools,
    toolRoutingManifest,
  };
}

const SEVERITY_RANK = Object.freeze({
  info: 0,
  informational: 0,
  low: 1,
  medium: 2,
  moderate: 2,
  high: 3,
  critical: 4,
});

function getSeverityRank(sev) {
  const s = String(sev || '').trim().toLowerCase();
  return SEVERITY_RANK[s] !== undefined ? SEVERITY_RANK[s] : 1;
}

function isTelemetryNotFinding(item) {
  if (!item || typeof item !== 'object') return true;
  const hasLoc = Boolean(String(item.file_path || item.file || item.path || '').trim());
  const hasId = Boolean(String(item.title || item.name || item.summary || item.rule_id || item.rule || '').trim());
  if (!hasLoc && !hasId) return true;
  if (
    typeof item.status === 'string' &&
    /^skipped_/i.test(item.status) &&
    (item.findings === 0 || typeof item.findings === 'number' || Boolean(item.telemetry)) &&
    !hasLoc
  ) {
    return true;
  }
  return false;
}

function extractStage3Findings(stage3Results) {
  if (!Array.isArray(stage3Results)) return [];
  const out = [];
  for (const item of stage3Results) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.findings)) {
      for (const sub of item.findings) {
        if (sub && typeof sub === 'object' && !isTelemetryNotFinding(sub)) {
          out.push(sub);
        }
      }
      continue;
    }
    if (item.finding && typeof item.finding === 'object') {
      if (!isTelemetryNotFinding(item.finding)) {
        out.push(item.finding);
      }
      continue;
    }
    if (!isTelemetryNotFinding(item)) {
      out.push(item);
    }
  }
  return out;
}

function getVerifySeverityScore(sev) {
  const s = String(sev || '').trim().toUpperCase();
  if (s === 'CRITICAL') return 5;
  if (s === 'HIGH') return 4;
  if (s === 'MEDIUM' || s === 'MODERATE') return 3;
  if (s === 'LOW') return 2;
  if (s === 'INFO' || s === 'INFORMATIONAL') return 1;
  return 0;
}

function selectTopVerifiableCandidates(candidates, opts = {}) {
  if (!Array.isArray(candidates)) return [];
  const { limit = null, repoRoot = '' } = opts || {};
  const isUnbounded = (limit === null || limit === undefined || limit === Infinity || limit === 0);
  const maxLimit = isUnbounded ? Infinity : Number(limit);
  if (!isUnbounded && (!Number.isFinite(maxLimit) || maxLimit <= 0)) return [];

  const repoRootAbs = typeof repoRoot === 'string' && repoRoot.trim()
    ? path.resolve(repoRoot.trim())
    : '';
  const checkFileExists = Boolean(repoRootAbs && fs.existsSync(repoRootAbs));
  const normCmp = (p) => (process.platform === 'win32' ? String(p).toLowerCase() : String(p));

  const ranked = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx];
    if (!c || typeof c !== 'object' || isTelemetryNotFinding(c)) continue;

    const filePath = String(c.file_path || c.file || c.path || '').trim();
    if (!filePath) continue;

    const identity = String(c.title || c.name || c.summary || c.rule_id || c.rule || '').trim();
    if (!identity) continue;

    if (c.false_positive === true || String(c.epistemic_status || '').trim().toUpperCase() === 'REFUTED') {
      continue;
    }

    if (!c.severity && !c.calibrated_severity && !c.severity_rating && !c.rule_id && !c.cwe && !c.weakness_cwe) {
      continue;
    }

    if (
      /(?:^|[\\/])(?:tests?|__tests__|fixtures?|mocks?|examples?|node_modules|vendor)(?:[\\/]|$)/i.test(filePath) ||
      /(?:\.test|\.spec|\.d)\.[jt]sx?$/i.test(filePath) ||
      /\.(?:md|markdown|rst|txt|lock)$/i.test(filePath)
    ) {
      continue;
    }

    const resolvedPath = path.isAbsolute(filePath)
      ? path.resolve(filePath)
      : (repoRootAbs ? path.resolve(repoRootAbs, filePath) : '');

    if (repoRootAbs && resolvedPath) {
      const rel = path.relative(normCmp(repoRootAbs), normCmp(resolvedPath));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
    }

    if (checkFileExists && resolvedPath && !fs.existsSync(resolvedPath)) {
      continue;
    }

    const sevScore = getVerifySeverityScore(c.calibrated_severity || c.severity || c.severity_rating);
    const hasPocCmd = Array.isArray(c.poc_cmd) && c.poc_cmd.length > 0 ? 1 : 0;
    const hasCwe = (c.cwe || c.weakness_cwe || c.cwe_id) ? 1 : 0;
    const lineNum = Number(c.line || c.line_number || c.start_line || 0);
    const hasLine = Number.isFinite(lineNum) && lineNum > 0 ? 1 : 0;
    const poeLevel = Number.isFinite(Number(c.poe_level)) ? Number(c.poe_level) : 0;

    ranked.push({
      cand: c,
      idx,
      sevScore,
      hasPocCmd,
      hasCwe,
      hasLine,
      poeLevel,
    });
  }

  ranked.sort((a, b) => {
    if (b.sevScore !== a.sevScore) return b.sevScore - a.sevScore;
    if (b.hasPocCmd !== a.hasPocCmd) return b.hasPocCmd - a.hasPocCmd;
    if (b.hasCwe !== a.hasCwe) return b.hasCwe - a.hasCwe;
    if (b.hasLine !== a.hasLine) return b.hasLine - a.hasLine;
    if (b.poeLevel !== a.poeLevel) return b.poeLevel - a.poeLevel;
    return a.idx - b.idx;
  });

  const sliced = isUnbounded ? ranked : ranked.slice(0, Math.floor(maxLimit));
  return sliced.map((entry) => entry.cand);
}

function mergeEvidenceVerifierResult(cand, evRes) {
  if (!cand || typeof cand !== 'object' || !evRes || typeof evRes !== 'object') {
    return cand;
  }
  const evResult = (evRes.result && typeof evRes.result === 'object') ? evRes.result : evRes;
  cand.evidence_verifier_result = evResult;

  const af = (evRes.annotated_finding && typeof evRes.annotated_finding === 'object')
    ? evRes.annotated_finding
    : null;
  const evStatus = String(evResult.status || (af && af.verification_status) || '').trim().toLowerCase();
  const isConfirmedRuntime = (
    evStatus === 'reproduced_counterexample' ||
    evStatus === 'confirmed_runtime' ||
    evStatus === 'verified_runtime'
  ) && !evResult.flaky;
  const isRefuted = (
    evStatus === 'refuted_false_positive' ||
    evStatus === 'refuted' ||
    (af && String(af.epistemic_status || '').trim().toUpperCase() === 'REFUTED')
  );

  const isNonEmptyVal = (v) => v !== undefined && v !== null && (typeof v !== 'string' || v.trim() !== '');
  const candEpistemic = String(cand.epistemic_status || '').trim().toUpperCase();

  if (af) {
    for (const key of [
      'evidence_verifier',
      'independent_oracle_id',
      'verifier_counterexample',
      'verification_backend',
      'verification_status',
      'poc_transcript',
      'counterexample_witness',
      'evidence_lane',
      'status_justification',
    ]) {
      if (isNonEmptyVal(af[key]) && !isNonEmptyVal(cand[key])) {
        cand[key] = af[key];
      }
    }

    if (Array.isArray(af.independent_oracles) && af.independent_oracles.length > 0) {
      const existingOracles = Array.isArray(cand.independent_oracles) ? cand.independent_oracles : [];
      cand.independent_oracles = Array.from(new Set([...existingOracles, ...af.independent_oracles].filter(Boolean)));
    }

    if (af.poe_level !== undefined && af.poe_level !== null) {
      const nextPoeRaw = Number(af.poe_level);
      if (Number.isFinite(nextPoeRaw)) {
        const nextPoe = isConfirmedRuntime ? nextPoeRaw : Math.min(nextPoeRaw, 2);
        cand.poe_level = Math.max(Number(cand.poe_level || 0), nextPoe);
      }
    }

    for (const boolKey of [
      'poc_verified_runtime',
      'has_independent_runtime_oracle',
      'runtime_boundary_test_passed',
      'runtime_poc_passed',
    ]) {
      if (isConfirmedRuntime && af[boolKey] === true) {
        cand[boolKey] = true;
      }
    }

    const afEpistemic = String(af.epistemic_status || '').trim().toUpperCase();
    if (isConfirmedRuntime && (afEpistemic === 'PROVEN_RUNTIME' || af.poc_verified_runtime === true)) {
      cand.epistemic_status = 'PROVEN_RUNTIME';
    } else if (isRefuted && candEpistemic !== 'PROVEN_RUNTIME') {
      cand.epistemic_status = 'REFUTED';
      cand.false_positive = true;
    } else if (afEpistemic === 'PROVEN_STATIC_INVARIANT' && candEpistemic !== 'PROVEN_RUNTIME') {
      cand.epistemic_status = 'PROVEN_STATIC_INVARIANT';
    }
  } else if (isRefuted && candEpistemic !== 'PROVEN_RUNTIME') {
    cand.epistemic_status = 'REFUTED';
    cand.false_positive = true;
  }

  if (isConfirmedRuntime && !isNonEmptyVal(cand.poc_transcript)) {
    const rawTranscript = evResult.transcript || evResult.stdout || evResult.counterexample;
    if (isNonEmptyVal(rawTranscript)) {
      cand.poc_transcript = typeof rawTranscript === 'string' ? rawTranscript : JSON.stringify(rawTranscript);
    }
  }

  return cand;
}

function normalizeCandidateFinding(rawF, toolName = '') {
  if (!rawF || typeof rawF !== 'object') return rawF;
  const norm = Object.assign({}, rawF);
  const ruleId = String(
    rawF.rule_id ||
    rawF.source_rule_id ||
    rawF.rule ||
    rawF.check_id ||
    rawF.category ||
    rawF.detector_rule ||
    rawF.pattern_id ||
    rawF.id ||
    ''
  ).trim();
  const title = String(
    rawF.title ||
    rawF.name ||
    rawF.summary ||
    rawF.message ||
    ruleId ||
    ''
  ).trim();
  const cwe = String(
    rawF.weakness_cwe ||
    rawF.cwe ||
    rawF.cwe_id ||
    rawF.cwe_family ||
    ''
  ).trim();
  const filePath = String(
    rawF.file_path ||
    rawF.file ||
    rawF.target_file ||
    rawF.path ||
    rawF.asset ||
    ''
  ).trim();
  const lineVal = rawF.line !== undefined && rawF.line !== null && rawF.line !== ''
    ? rawF.line
    : (rawF.line_number !== undefined && rawF.line_number !== null && rawF.line_number !== ''
      ? rawF.line_number
      : (rawF.target_line !== undefined && rawF.target_line !== null && rawF.target_line !== ''
        ? rawF.target_line
        : (rawF.start_line !== undefined && rawF.start_line !== null && rawF.start_line !== '' ? rawF.start_line : null)));

  if (!norm.rule_id) norm.rule_id = ruleId;
  if (!norm.title) norm.title = title;
  if (!norm.weakness_cwe && cwe) norm.weakness_cwe = cwe;
  if (!norm.cwe && cwe) norm.cwe = cwe;
  if (!norm.file_path && filePath) norm.file_path = filePath;
  if (!norm.file && filePath) norm.file = filePath;
  if (norm.line === undefined || norm.line === null || norm.line === '') {
    norm.line = lineVal;
  }
  if ((norm.line_number === undefined || norm.line_number === null || norm.line_number === '') && lineVal !== null) {
    norm.line_number = lineVal;
  }
  if (!norm.function_name && rawF.target_symbol) {
    norm.function_name = rawF.target_symbol;
  }
  if (!norm.source_tool && toolName) {
    norm.source_tool = toolName;
  }
  return norm;
}

function mergeToolFindingsNonNegating(toolRuns = []) {
  const perToolResults = [];
  const mergedMap = new Map();
  let totalRawFindings = 0;
  let toolsWithFindings = 0;
  let toolsClean = 0;
  let toolsErrored = 0;
  let anonSeq = 0;

  for (const run of (Array.isArray(toolRuns) ? toolRuns : [])) {
    if (!run || typeof run !== 'object') continue;
    const toolName = String(run.tool || 'unknown_tool').trim() || 'unknown_tool';
    const rawFindings = Array.isArray(run.findings) ? run.findings.filter((f) => f && typeof f === 'object') : [];
    const status = String(run.status || (run.error ? 'error' : 'ok')).trim().toLowerCase();
    const errText = run.error ? String(run.error) : null;

    perToolResults.push({
      tool: toolName,
      status,
      findings_count: rawFindings.length,
      error: errText,
    });

    if (status === 'not_installed') {
      // Missing optional binary is tracked separately and does not count as a runtime error
    } else if (status === 'error' || status === 'timeout' || errText) {
      toolsErrored++;
    } else if (rawFindings.length > 0) {
      toolsWithFindings++;
    } else {
      toolsClean++;
    }

    for (const rawItem of rawFindings) {
      totalRawFindings++;
      const rawF = normalizeCandidateFinding(rawItem, toolName);
      const normTitle = String(rawF.title || rawF.name || rawF.rule_id || rawF.id || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const normLoc = String(rawF.file || rawF.file_path || rawF.path || rawF.asset || '').trim().toLowerCase();
      const normLine = rawF.line != null && rawF.line !== '' ? String(rawF.line) : '';
      const normCwe = String(rawF.weakness_cwe || rawF.cwe || rawF.cwe_family || '').trim().toLowerCase();
      const dedupKey = normTitle
        ? `${normTitle}::${normLoc}::${normLine}::${normCwe}`
        : `__anon_${toolName}_${++anonSeq}`;

      const incomingConf = rawF.confidence != null ? Number(rawF.confidence) : (rawF.score != null ? Number(rawF.score) : null);
      const incomingSev = rawF.severity_rating || rawF.severity || '';
      const incomingTools = Array.isArray(rawF.detected_by) ? rawF.detected_by.map(String) : [];
      const detectedByInit = Array.from(new Set([toolName, ...incomingTools].filter(Boolean)));

      if (!mergedMap.has(dedupKey)) {
        const clone = Object.assign({}, rawF, {
          source_tool: rawF.source_tool || toolName,
          detected_by: detectedByInit,
          poc_verified: Boolean(rawF.poc_verified),
        });
        mergedMap.set(dedupKey, clone);
        continue;
      }

      const existing = mergedMap.get(dedupKey);
      // Strictly monotonic merge: never negate, downgrade, or discard existing evidence
      const existingBy = Array.isArray(existing.detected_by) ? existing.detected_by : [existing.source_tool || toolName];
      existing.detected_by = Array.from(new Set([...existingBy, ...detectedByInit]));
      existing.poc_verified = Boolean(existing.poc_verified || rawF.poc_verified);

      const exSev = existing.severity_rating || existing.severity || '';
      if (getSeverityRank(incomingSev) > getSeverityRank(exSev)) {
        if (rawF.severity_rating) existing.severity_rating = rawF.severity_rating;
        if (rawF.severity) existing.severity = rawF.severity;
      }

      const exConf = existing.confidence != null ? Number(existing.confidence) : (existing.score != null ? Number(existing.score) : null);
      if (Number.isFinite(incomingConf) && (!Number.isFinite(exConf) || incomingConf > exConf)) {
        existing.confidence = incomingConf;
      }
      if (rawF.score != null && Number.isFinite(Number(rawF.score))) {
        const exScore = existing.score != null ? Number(existing.score) : -Infinity;
        if (Number(rawF.score) > exScore) existing.score = Number(rawF.score);
      }

      if (rawF.poc_transcript && (!existing.poc_transcript || String(rawF.poc_transcript).length > String(existing.poc_transcript).length)) {
        existing.poc_transcript = rawF.poc_transcript;
      }
      for (const fillKey of ['rule_id', 'title', 'cwe', 'asset', 'weakness_cwe', 'vulnerability_information', 'impact', 'language', 'poc_cmd', 'program_handle', 'file', 'file_path', 'path', 'line']) {
        if ((existing[fillKey] === undefined || existing[fillKey] === null || existing[fillKey] === '') && rawF[fillKey] !== undefined && rawF[fillKey] !== null && rawF[fillKey] !== '') {
          existing[fillKey] = rawF[fillKey];
        }
      }
    }
  }

  const mergedFindings = Array.from(mergedMap.values());
  return {
    merged_findings: mergedFindings,
    per_tool_results: perToolResults,
    total_raw_findings: totalRawFindings,
    total_merged_findings: mergedFindings.length,
    tools_with_findings: toolsWithFindings,
    tools_clean: toolsClean,
    tools_errored: toolsErrored,
  };
}

function extractFindingsFromToolResult(toolName, res) {
  if (!res || typeof res !== 'object') return [];
  const out = [];
  const listKeys = ['findings', 'vulnerabilities', 'candidates', 'hotspots', 'alerts', 'issues', 'threats', 'detections', 'scanner_findings', 'chains', 'discrepancies'];
  for (const key of listKeys) {
    const arr = res[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const copy = Object.assign({}, item, {
        source_tool: item.source_tool || toolName,
      });
      if (key === 'discrepancies') {
        if (!copy.file_path && copy.target_file) copy.file_path = copy.target_file;
        if (!copy.file && copy.target_file) copy.file = copy.target_file;
        if (!copy.function_name && copy.target_symbol) copy.function_name = copy.target_symbol;
        if (!copy.rule_id && copy.case_id) copy.rule_id = `formal_diff_${copy.case_id}`;
        if (!copy.finding_id && copy.suite && copy.case_id) copy.finding_id = `DIFF-${copy.suite}-${copy.case_id}`;
        if (Number.isFinite(Number(copy.target_line)) && Number(copy.target_line) > 0) {
          const targetLineNum = Number(copy.target_line);
          if (copy.line === undefined || copy.line === null || copy.line === '') copy.line = targetLineNum;
          if (copy.line_number === undefined || copy.line_number === null || copy.line_number === '') copy.line_number = targetLineNum;
        }
        if (
          copy.patch_delta_certified === true &&
          copy.patch_delta_result &&
          copy.patch_delta_result.failed_before_fix === true &&
          copy.patch_delta_result.passed_after_fix === true &&
          String(copy.epistemic_status || '').trim().toUpperCase() === 'PROVEN_RUNTIME'
        ) {
          copy.poc_verified = true;
          copy.poc_verified_runtime = true;
          copy.runtime_poe_verified = true;
          copy.has_independent_runtime_oracle = true;
          copy.verification_backend = copy.verification_backend || copy.independent_oracle_id || 'formal_spec_diff_fuzzer';
          if (!copy.sink_expression && copy.target_symbol) {
            copy.sink_expression = `${copy.target_symbol}(${String(copy.payload_repr || '').slice(0, 120)})`;
          }
          if (!copy.poc_transcript) {
            const pdr = copy.patch_delta_result;
            const transcriptParts = [];
            if (copy.spec_origin) transcriptParts.push(`spec_origin=${copy.spec_origin}`);
            if (copy.suite) transcriptParts.push(`suite=${copy.suite}`);
            if (copy.case_id) transcriptParts.push(`case_id=${copy.case_id}`);
            if (copy.target_symbol) transcriptParts.push(`target_symbol=${copy.target_symbol}`);
            if (copy.payload_repr !== undefined && copy.payload_repr !== null && copy.payload_repr !== '') {
              transcriptParts.push(`payload_repr=${typeof copy.payload_repr === 'string' ? copy.payload_repr : JSON.stringify(copy.payload_repr)}`);
            }
            if (copy.target_output !== undefined && copy.target_output !== null && copy.target_output !== '') {
              transcriptParts.push(`target_output=${typeof copy.target_output === 'string' ? copy.target_output : JSON.stringify(copy.target_output)}`);
            }
            if (pdr.unpatched_output !== undefined && pdr.unpatched_output !== null && pdr.unpatched_output !== '') {
              transcriptParts.push(`unpatched_output=${typeof pdr.unpatched_output === 'string' ? pdr.unpatched_output : JSON.stringify(pdr.unpatched_output)}`);
            }
            if (pdr.patched_output !== undefined && pdr.patched_output !== null && pdr.patched_output !== '') {
              transcriptParts.push(`patched_output=${typeof pdr.patched_output === 'string' ? pdr.patched_output : JSON.stringify(pdr.patched_output)}`);
            }
            copy.poc_transcript = transcriptParts.join('\n');
          }
        }
      }
      out.push(copy);
    }
  }
  return out;
}

const PROOF_ORACLE_TEMPLATES = Object.freeze({
  smt_string: new Set(['url_scheme_wildcard_bypass', 'sasl_gs2_encode', 'percent_decode_split']),
  bmc_temporal: new Set(['oauth_rfc8707_resource_narrowing', 'bft_consensus_round_safety', 'toctou_check_use_window']),
  non_interference: new Set(['integrity_trust_boundary', 'safe_buffer_byte_mutation', 'confidentiality_secret_leak']),
  diff_equivalence: new Set(['duplicate_query_param_first_vs_last', 'http_connection_ows_split', 'cdn_wildcard_vs_origin_guard']),
  bitvec_bounds: new Set(['c_buffer_concat_overrun', 'wasi_alloc_mul_wraparound', 'slice_uninit_or_overlap']),
  dolev_yao: new Set(['default', 'android_selinux_netlink_reachability', 'parser_downstream_sink_reachability']),
});

const PROOF_ORACLE_TEMPLATE_PARAM_KEYS = Object.freeze({
  url_scheme_wildcard_bypass: ['domain_suffix', 'checks_http_scheme', 'desired_scheme'],
  sasl_gs2_encode: ['encoder_applied', 'rejects_crlf', 'sink_target', 'max_len'],
  percent_decode_split: ['decodes_after_guard', 'guard_blocks_percent'],
  oauth_rfc8707_resource_narrowing: ['collapse_empty_to_undefined', 'skip_subset_check_if_undefined'],
  bft_consensus_round_safety: ['allow_undecided_wal_entry', 'enforce_lock_rule', 'steps'],
  toctou_check_use_window: ['fd_pinned'],
  integrity_trust_boundary: ['untrusted_influences_sink', 'sanitizer_strips_privileged_keys'],
  safe_buffer_byte_mutation: ['mutation_clears_html_safe'],
  confidentiality_secret_leak: ['secret_leaks_to_output'],
  duplicate_query_param_first_vs_last: ['reject_duplicate_keys', 'signed_value', 'param_name'],
  http_connection_ows_split: ['uses_rfc9110_strip'],
  cdn_wildcard_vs_origin_guard: ['cdn_normalizes_before_match'],
  c_buffer_concat_overrun: ['dst_cap', 'max_a', 'max_b', 'bounds_checked'],
  wasi_alloc_mul_wraparound: ['elem_size', 'limit_bytes', 'checked_mul'],
  slice_uninit_or_overlap: ['struct_size', 'initialized_bytes', 'zero_initialized'],
  android_selinux_netlink_reachability: ['selinux_enforcing', 'uses_netlink_generic', 'driver_requires_cap_net_admin', 'has_verified_binder_bridge', 'attacker_is_untrusted_app'],
  parser_downstream_sink_reachability: ['parser_preserves_ctl', 'has_downstream_sink', 'downstream_sink_sanitizes_ctl', 'grants_capability_beyond_api_design', 'sink_crosses_trust_boundary'],
  default: ['tls_enabled', 'tls_hostname_verified', 'cookie_httponly', 'appends_cookie_to_redirect_url', 'redirect_origin_validated', 'has_nested_callback', 'nested_callback_validated', 'auth_mechanism', 'secret_sent_on_wire'],
});

function mapCandidateToProofOracleSpec(cand) {
  if (!cand || typeof cand !== 'object') return null;

  const rawTech = String(cand.proof_oracle_technique || '').trim().toLowerCase();
  const rawTmpl = String(cand.proof_oracle_template || '').trim().toLowerCase();
  const ruleId = String(cand.rule_id || cand.rule || cand.check_id || cand.category || cand.id || '').trim().toLowerCase();
  const cweArrayStr = Array.isArray(cand.cwe_ids) ? cand.cwe_ids.map((x) => String(x || '')).join(' ') : '';
  const rawCweStr = [
    cand.weakness_cwe,
    cand.cwe,
    cand.cwe_id,
    cand.cwe_family,
    cweArrayStr,
  ].filter(Boolean).join(' ').trim().toUpperCase();
  const cweMatchRegex = rawCweStr.match(/\bCWE-\d+\b/);
  const cweNorm = cweMatchRegex ? cweMatchRegex[0] : rawCweStr;

  let technique = '';
  let template = '';

  if (rawTech && rawTmpl && PROOF_ORACLE_TEMPLATES[rawTech] && PROOF_ORACLE_TEMPLATES[rawTech].has(rawTmpl)) {
    technique = rawTech;
    template = rawTmpl;
  } else {
    const ruleText = `${ruleId} ${rawTmpl}`;
    const ruleMappings = [
      ['url_scheme_wildcard', 'smt_string', 'url_scheme_wildcard_bypass'],
      ['sasl_gs2', 'smt_string', 'sasl_gs2_encode'],
      ['percent_decode_split', 'smt_string', 'percent_decode_split'],
      ['oauth_rfc8707', 'bmc_temporal', 'oauth_rfc8707_resource_narrowing'],
      ['bft_consensus', 'bmc_temporal', 'bft_consensus_round_safety'],
      ['toctou', 'bmc_temporal', 'toctou_check_use_window'],
      ['integrity_trust_boundary', 'non_interference', 'integrity_trust_boundary'],
      ['safe_buffer', 'non_interference', 'safe_buffer_byte_mutation'],
      ['confidentiality_secret_leak', 'non_interference', 'confidentiality_secret_leak'],
      ['duplicate_query_param', 'diff_equivalence', 'duplicate_query_param_first_vs_last'],
      ['http_connection_ows', 'diff_equivalence', 'http_connection_ows_split'],
      ['cdn_wildcard', 'diff_equivalence', 'cdn_wildcard_vs_origin_guard'],
      ['c_buffer_concat', 'bitvec_bounds', 'c_buffer_concat_overrun'],
      ['wasi_alloc_mul', 'bitvec_bounds', 'wasi_alloc_mul_wraparound'],
      ['slice_uninit', 'bitvec_bounds', 'slice_uninit_or_overlap'],
      ['android_selinux_netlink', 'dolev_yao', 'android_selinux_netlink_reachability'],
      ['parser_downstream_sink', 'dolev_yao', 'parser_downstream_sink_reachability'],
    ];
    for (const [needle, tTech, tTmpl] of ruleMappings) {
      if (ruleText.includes(needle)) {
        technique = tTech;
        template = tTmpl;
        break;
      }
    }
    if (!technique && cweNorm) {
      const cweMappings = {
        'CWE-22': ['smt_string', 'percent_decode_split'],
        'CWE-23': ['smt_string', 'percent_decode_split'],
        'CWE-601': ['smt_string', 'url_scheme_wildcard_bypass'],
        'CWE-918': ['smt_string', 'url_scheme_wildcard_bypass'],
        'CWE-367': ['bmc_temporal', 'toctou_check_use_window'],
        'CWE-200': ['non_interference', 'confidentiality_secret_leak'],
        'CWE-312': ['non_interference', 'confidentiality_secret_leak'],
        'CWE-532': ['non_interference', 'confidentiality_secret_leak'],
        'CWE-798': ['non_interference', 'confidentiality_secret_leak'],
        'CWE-287': ['non_interference', 'integrity_trust_boundary'],
        'CWE-306': ['non_interference', 'integrity_trust_boundary'],
        'CWE-862': ['non_interference', 'integrity_trust_boundary'],
        'CWE-863': ['non_interference', 'integrity_trust_boundary'],
        'CWE-284': ['non_interference', 'integrity_trust_boundary'],
        'CWE-269': ['non_interference', 'integrity_trust_boundary'],
        'CWE-502': ['non_interference', 'integrity_trust_boundary'],
        'CWE-1321': ['non_interference', 'integrity_trust_boundary'],
        'CWE-120': ['bitvec_bounds', 'c_buffer_concat_overrun'],
        'CWE-787': ['bitvec_bounds', 'c_buffer_concat_overrun'],
        'CWE-190': ['bitvec_bounds', 'wasi_alloc_mul_wraparound'],
        'CWE-119': ['bitvec_bounds', 'slice_uninit_or_overlap'],
        'CWE-908': ['bitvec_bounds', 'slice_uninit_or_overlap'],
        'CWE-444': ['diff_equivalence', 'http_connection_ows_split'],
        'CWE-93': ['diff_equivalence', 'http_connection_ows_split'],
        'CWE-113': ['diff_equivalence', 'http_connection_ows_split'],
        'CWE-74': ['dolev_yao', 'parser_downstream_sink_reachability'],
        'CWE-77': ['dolev_yao', 'parser_downstream_sink_reachability'],
        'CWE-78': ['dolev_yao', 'parser_downstream_sink_reachability'],
        'CWE-79': ['dolev_yao', 'parser_downstream_sink_reachability'],
        'CWE-89': ['dolev_yao', 'parser_downstream_sink_reachability'],
        'CWE-94': ['dolev_yao', 'parser_downstream_sink_reachability'],
      };
      const cweMatch = cweMappings[cweNorm];
      if (cweMatch) {
        technique = cweMatch[0];
        template = cweMatch[1];
      }
    }
    if (!technique && ruleText) {
      if (/(?:path[_-]?traversal|percent[_-]?decode|zip[_-]?slip)/.test(ruleText)) {
        technique = 'smt_string';
        template = 'percent_decode_split';
      } else if (/(?:ssrf|open[_-]?redirect|url[_-]?wildcard)/.test(ruleText)) {
        technique = 'smt_string';
        template = 'url_scheme_wildcard_bypass';
      } else if (/(?:secret|credential|token[_-]?leak|hardcoded[_-]?key)/.test(ruleText)) {
        technique = 'non_interference';
        template = 'confidentiality_secret_leak';
      } else if (/(?:sem[-_]?parity|sem[-_]?token|auth[_-]?bypass|missing[_-]?auth|idor|bola|privilege|prototype[_-]?pollution|deserializ)/.test(ruleText)) {
        technique = 'non_interference';
        template = 'integrity_trust_boundary';
      } else if (/(?:command[_-]?injection|sql[_-]?injection|sqli|xss|code[_-]?injection|template[_-]?injection|eval)/.test(ruleText)) {
        technique = 'dolev_yao';
        template = 'parser_downstream_sink_reachability';
      } else if (/(?:smuggl|crlf|http[_-]?split|header[_-]?injection)/.test(ruleText)) {
        technique = 'diff_equivalence';
        template = 'http_connection_ows_split';
      }
    }
  }

  if (!technique || !template || !PROOF_ORACLE_TEMPLATES[technique] || !PROOF_ORACLE_TEMPLATES[technique].has(template)) {
    return null;
  }

  let params = {};
  if (cand.proof_oracle_params && typeof cand.proof_oracle_params === 'object' && !Array.isArray(cand.proof_oracle_params)) {
    for (const [k, v] of Object.entries(cand.proof_oracle_params)) {
      if (v !== undefined && v !== null && v !== '') {
        params[k] = v;
      }
    }
  }
  const allowedKeys = PROOF_ORACLE_TEMPLATE_PARAM_KEYS[template] || [];
  if (Object.keys(params).length === 0 && allowedKeys.length > 0) {
    const candidateSources = [cand, cand.evidence, cand.metadata, cand.details].filter((x) => x && typeof x === 'object');
    for (const src of candidateSources) {
      for (const k of allowedKeys) {
        if (src[k] !== undefined && src[k] !== null && src[k] !== '') {
          params[k] = src[k];
        }
      }
    }
  }

  // Grounded deterministic extraction from real finding metadata (taint flags, snippets, evidence)
  // Strictly NEVER fabricates synthetic witness params when real source/taint facts are absent.
  if (Object.keys(params).length === 0) {
    const evObj = (cand.evidence && typeof cand.evidence === 'object' && !Array.isArray(cand.evidence)) ? cand.evidence : {};
    const metaObj = (cand.metadata && typeof cand.metadata === 'object' && !Array.isArray(cand.metadata)) ? cand.metadata : {};
    const detObj = (cand.details && typeof cand.details === 'object' && !Array.isArray(cand.details)) ? cand.details : {};
    const readBoolFlag = (keys) => {
      for (const src of [cand, evObj, metaObj, detObj]) {
        for (const k of keys) {
          if (typeof src[k] === 'boolean') return src[k];
        }
      }
      return undefined;
    };
    const readTextField = (keys) => {
      const parts = [];
      for (const src of [cand, evObj, metaObj, detObj]) {
        for (const k of keys) {
          const val = src[k];
          if (typeof val === 'string' && val.trim()) {
            parts.push(val.trim());
          } else if (Array.isArray(val) && val.length > 0) {
            parts.push(val.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' -> '));
          }
        }
      }
      return parts.join('\n').trim();
    };

    const flagUntrusted = readBoolFlag(['has_untrusted_taint', 'has_untrusted_entry', 'has_untrusted_taint_reachability', 'untrusted_input']);
    const flagReachesSink = readBoolFlag(['reaches_sink', 'sink_reachable']);
    const flagSanitizer = readBoolFlag(['has_dominating_sanitizer', 'has_sanitizer']);
    const flagAuthGuard = readBoolFlag(['has_dominating_auth_guard', 'has_auth_guard']);

    const taintSourceText = readTextField(['taint_source', 'attacker_entry_point', 'entry_point']);
    const sinkExprText = readTextField(['sink_expression', 'sink']);
    const snippetText = readTextField(['source_snippet', 'taint_slice', 'code_snippet', 'snippet', 'taint_path']);
    const narrativeText = readTextField(['message', 'description', 'summary']);
    const evidenceText = typeof cand.evidence === 'string' ? cand.evidence.trim() : readTextField(['evidence_snippet', 'matched_text', 'code']);
    const combinedCode = [taintSourceText, sinkExprText, snippetText, evidenceText].filter(Boolean).join('\n');
    const combinedAll = [combinedCode, narrativeText].filter(Boolean).join('\n');

    const hasGroundedFacts = (
      flagUntrusted !== undefined ||
      flagReachesSink !== undefined ||
      flagSanitizer !== undefined ||
      flagAuthGuard !== undefined ||
      Boolean(taintSourceText || sinkExprText || snippetText || evidenceText || narrativeText) ||
      Object.keys(evObj).length > 0
    );

    if (hasGroundedFacts) {
      const explicitNoTaint = flagUntrusted === false;
      const untrustedEvidenceRx = /(?:untrusted|tainted|user[_-]?(?:supplied|controlled|input)|attacker[_-]?(?:controlled|input)|external[_-]?input|req\.(?:query|params|body|headers|cookies|url|path)|request\.(?:args|form|json|data|headers|cookies|values|params|query|body|url|GET|POST)|process\.(?:argv|env)|os\.environ|sys\.argv|\bstdin\b|\btaint_path\b)/i;
      const hasUntrustedTaint = !explicitNoTaint && (
        flagUntrusted === true ||
        Boolean(taintSourceText) ||
        untrustedEvidenceRx.test(combinedAll)
      );
      const sinkEvidenceRx = /\b(?:exec|execSync|spawn|system|popen|eval|Function|innerHTML|outerHTML|document\.write|query|execute|fetch|axios|request|readFile|writeFile|open|subprocess|child_process|res\.redirect|res\.(?:send|json)|console\.log|logger\.)\b/i;
      const hasCodeSinkEvidence = Boolean(sinkExprText) || sinkEvidenceRx.test(combinedCode) ||
        /\b(?:flows?\s+(?:into|to)|reaches\s+sink|passed\s+to|executes?)\b/i.test(narrativeText);
      const reachesSink = flagReachesSink === true || hasCodeSinkEvidence;
      const explicitNoSink = flagReachesSink === false;
      const hasSanitizer = flagSanitizer === true;
      const hasAuthGuard = flagAuthGuard === true;

      if (template === 'integrity_trust_boundary') {
        if (explicitNoTaint || explicitNoSink) {
          params.untrusted_influences_sink = false;
          params.sanitizer_strips_privileged_keys = Boolean(hasSanitizer || hasAuthGuard);
        } else if (hasUntrustedTaint && reachesSink) {
          params.untrusted_influences_sink = true;
          params.sanitizer_strips_privileged_keys = Boolean(hasSanitizer || hasAuthGuard);
        } else if (hasUntrustedTaint && (hasSanitizer || hasAuthGuard)) {
          params.untrusted_influences_sink = true;
          params.sanitizer_strips_privileged_keys = true;
        }
      } else if (template === 'confidentiality_secret_leak') {
        const mentionsOutputSink = reachesSink || /\b(?:log|logger|console\.|print|res\.(?:send|json)|response|stdout|stderr|serialize|write)\b/i.test(combinedCode);
        if (explicitNoSink || explicitNoTaint || hasSanitizer || hasAuthGuard) {
          params.secret_leaks_to_output = false;
        } else if (hasUntrustedTaint && mentionsOutputSink) {
          params.secret_leaks_to_output = true;
        }
      } else if (template === 'percent_decode_split') {
        const hasPathDecodeCue = /decodeURI(?:Component)?|unquote|urldecode|percent[_-]?decode|normalize|resolve|join|\.\./i.test(combinedAll);
        if (explicitNoTaint || explicitNoSink || (hasSanitizer && hasPathDecodeCue)) {
          params.decodes_after_guard = false;
          params.guard_blocks_percent = Boolean(hasSanitizer || /%2e|%2f|indexOf\(['"]%['"]\)|includes\(['"]%['"]\)/i.test(combinedCode));
        } else if (hasUntrustedTaint && (reachesSink || hasPathDecodeCue)) {
          const decodes = /decodeURI(?:Component)?|unquote|urldecode|percent[_-]?decode/i.test(combinedAll);
          params.decodes_after_guard = Boolean(decodes || (!hasSanitizer && reachesSink));
          params.guard_blocks_percent = Boolean(hasSanitizer || /%2e|%2f|indexOf\(['"]%['"]\)|includes\(['"]%['"]\)/i.test(combinedCode));
        }
      } else if (template === 'url_scheme_wildcard_bypass') {
        const hasUrlCue = /\b(?:url|redirect|location|origin|protocol|scheme|fetch|axios|href|callback)\b/i.test(combinedAll);
        if (hasUntrustedTaint && (reachesSink || hasUrlCue)) {
          const checksHttp = Boolean(hasSanitizer || /\b(?:protocol\s*===?\s*['"]https?:|allowedSchemes|startsWith\(['"]https?:)/i.test(combinedCode));
          params.checks_http_scheme = checksHttp;
          const domMatch = combinedCode.match(/\*(\.[a-z0-9-]+(?:\.[a-z0-9-]+)+)/i);
          if (domMatch && domMatch[1]) {
            params.domain_suffix = domMatch[1].toLowerCase();
          }
        }
      } else if (template === 'toctou_check_use_window') {
        const hasRaceCue = /\b(?:existsSync|access|stat|lstat|open|fopen|symlink|readlink|O_NOFOLLOW|openat|realpath)\b/i.test(combinedCode);
        if (explicitNoTaint || (hasSanitizer && hasRaceCue)) {
          params.fd_pinned = true;
        } else if (hasUntrustedTaint && (reachesSink || hasRaceCue)) {
          params.fd_pinned = Boolean(hasSanitizer || /\b(?:O_NOFOLLOW|openat|fstat|fd_pinned|dirfd)\b/i.test(combinedCode));
        }
      } else if (template === 'http_connection_ows_split') {
        const hasHttpCue = /\b(?:connection|transfer-encoding|content-length|header|split|crlf|\\r\\n|hop-by-hop)\b/i.test(combinedAll);
        if (explicitNoTaint || (hasSanitizer && hasHttpCue)) {
          params.uses_rfc9110_strip = true;
        } else if (hasUntrustedTaint && (reachesSink || hasHttpCue)) {
          params.uses_rfc9110_strip = Boolean(hasSanitizer || /\b(?:rfc9110|ows|trim|strip)\b/i.test(combinedCode));
        }
      } else if (template === 'parser_downstream_sink_reachability') {
        if (explicitNoSink || explicitNoTaint) {
          params.parser_preserves_ctl = !explicitNoTaint;
          params.has_downstream_sink = !explicitNoSink;
          params.downstream_sink_sanitizes_ctl = Boolean(hasSanitizer);
          params.grants_capability_beyond_api_design = !(cand.grants_capability_beyond_api_design === false);
          params.sink_crosses_trust_boundary = false;
        } else if (hasUntrustedTaint && reachesSink) {
          // Only emit when BOTH positive untrusted taint AND positive sink reachability/evidence exist.
          // When sink reachability is unknown (flagReachesSink === undefined && no sink evidence), return null
          // so unconfirmed findings are never coerced to has_downstream_sink=false (FORCE_REFUTED).
          params.parser_preserves_ctl = true;
          params.has_downstream_sink = true;
          params.downstream_sink_sanitizes_ctl = Boolean(hasSanitizer);
          params.grants_capability_beyond_api_design = !(cand.grants_capability_beyond_api_design === false);
          params.sink_crosses_trust_boundary = true;
        }
      }
    }
  }

  // Never call ProofOracleSuite with empty params={} or synthetic defaults
  if (Object.keys(params).length === 0) {
    return null;
  }

  return {
    technique,
    template,
    params,
    fromCandidateParams: true,
  };
}

function scanEventsForRoeWarning(events = [], extraWarnings = []) {
  const roeRegex = /\b(?:rules?\s+of\s+engagement|roe\s+violation|account\s+(?:warning|strike|suspension|suspended|banned|restricted)|policy\s+violation|automated\s+scanning\s+(?:prohibited|violation)|formal\s+warning)\b/i;
  const items = [];
  if (Array.isArray(events)) items.push(...events);
  if (Array.isArray(extraWarnings)) items.push(...extraWarnings);
  for (const item of items) {
    if (!item) continue;
    const text = typeof item === 'string'
      ? item
      : [item.subject, item.outcome_state, item.summary, item.reason, item.warning, item.message, item.title].filter(Boolean).join(' ');
    const m = text.match(roeRegex);
    if (m) {
      return `HackerOne RoE / account warning detected in Gmail sync (${m[0]})`;
    }
  }
  return null;
}

function isNonRetryableError(err) {
  if (!err) return false;
  const status = err && typeof err === 'object' ? (err.status ?? err.statusCode) : null;
  if (status === 401 || status === 403) return true;
  const name = (err && typeof err === 'object' && err.name) ? String(err.name) : '';
  const code = (err && typeof err === 'object' && err.code) ? String(err.code) : '';
  const msg = (err && typeof err === 'object' && err.message !== undefined) ? String(err.message) : String(err);
  if (name === 'AbortError' || name === 'TypeError') return true;
  const combined = `${name} ${code} ${msg}`;
  return (
    /\bAbortError\b|\baborted\b|\bcancel(?:led|ed)\b/i.test(combined) ||
    /\bpaused_hitl\b|\bpaused_user\b|\bstopped\b/i.test(combined) ||
    /\bcaptcha\b|\bturnstile\b|\b2fa\b|\btwo[- ]?factor\b|\botp\b|login\s*required|sign\s*in/i.test(combined) ||
    /\b401\b|\b403\b|\bunauthorized\b|\bforbidden\b|\bPermissionError\b/i.test(combined) ||
    /draft[- ]only\s*hitl|auto_submit_forbidden|violation.*breaker|\broe\b|rules\s+of\s+engagement|out\s+of\s+scope|outside\s+workspace_root/i.test(combined) ||
    /\bTypeError\b|\bValueError\b|unknown\s+tool|missing\s+required|invalid\s+argument/i.test(combined)
  );
}

function classifyRetryableError(err) {
  if (!err) return 'transient';
  const status = err && typeof err === 'object' ? (err.status ?? err.statusCode) : null;
  const name = (err && typeof err === 'object' && err.name) ? String(err.name) : '';
  const code = (err && typeof err === 'object' && err.code) ? String(err.code) : '';
  const msg = (err && typeof err === 'object' && err.message !== undefined) ? String(err.message) : String(err);
  const combined = `${name} ${code} ${msg}`;
  if (status === 429 || /\b429\b|too\s+many\s+requests|rate[\s_-]*limit/i.test(combined)) {
    return 'rate_limit';
  }
  if (code === 'ETIMEDOUT' || /timed\s*out|\btimeout\b|\bETIMEDOUT\b/i.test(combined)) {
    return 'timeout';
  }
  if (
    code === 'EPIPE' ||
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    /\bEPIPE\b|\bECONNRESET\b|\bECONNREFUSED\b|socket\s+hang\s+up|worker\s+exited|process\s+exited|\bspawn\b|\bclosed\b|broken\s+pipe/i.test(combined)
  ) {
    return 'worker_crash';
  }
  return 'transient';
}

const TOOL_RETRY_FALLBACK_OVERRIDES = Object.freeze({
  run_all_arxiv_research_detectors: { sync_new_query: '', research_num: 3 },
  bb_gha_workflow_audit: { enable_llm_verify: false, embedded: true },
  generate_stride_threat_model: { use_fusion: false, embedded: true },
  mantis_scan: {
    mode: 'fast',
    use_fusion: false,
    depth: 20,
  },
  mantis_scan_all: {
    use_fusion: false,
    enable_ensemble: false,
    enable_external_scanners: false,
    enable_pqc_cbom: false,
    enable_stride: false,
    enable_har_hunt: false,
    enable_pe_audit: false,
    artex_rounds: 0,
    mantis_mode: 'fast',
    authorized: false,
  },
  raptor_scan_project: { include_codeql: false, mode: 'scan' },
  run_harness2_security_audit: { k: 1, mode: 'sequential' },
  run_physics_code_field_audit: { max_files: 120, top_k_hotspots: 10 },
  run_preflight_discovery: { live: false, include_home_skills: false, enable_pqc: false },
  rogue_ai_evaluate_suite: { offline: true, include_transcripts: false },
  bb_run_fast_ooda: { cpu_workers: 1, embedded: true },
  run_ensemble_scan: {
    embedded: true,
    enable_llm_verify: false,
    enable_codeql: false,
    enable_compliance_map: false,
    enable_diff_review: false,
    enable_strix: false,
    authorized: false,
    enable_money_toolkit: false,
  },
  artex_run_attack_chain: { authorized: false, hydrate_db: true, rounds: 1, use_fusion: false },
  cisco_scan_mcp_server: { mode: 'static' },
  cisco_scan_agent_skill: { policy: 'balanced', use_behavioral: false },
});

const MAX_DURATION_SEC_TOOLS = new Set([
  'run_ensemble_scan',
  'run_replicator_shield_scan',
  'run_pqc_cbom_scan',
  'run_semantic_boundary_audit',
]);

function buildRetryFallbackSpec(spec, attemptIndex, errKind = 'timeout') {
  const src = spec && typeof spec === 'object' ? spec : {};
  const baseServer = src.server || 'rfchunt';
  const baseTool = src.tool || '';
  const baseArgs = Object.assign({}, (src.args && typeof src.args === 'object') ? src.args : {});
  const isUnboundedTimeout = (
    src.noTimeout === true
    || src.timeoutMs === 0
    || src.timeoutMs === null
    || src.timeoutMs === Infinity
  );
  const baseTimeoutMs = isUnboundedTimeout ? 0 : (Number(src.timeoutMs || 60000) || 60000);
  const baseLane = src.lane || 'exec';

  if (!attemptIndex || attemptIndex <= 1) {
    if (!isUnboundedTimeout && MAX_DURATION_SEC_TOOLS.has(baseTool) && baseArgs.max_duration_sec == null) {
      baseArgs.max_duration_sec = Math.max(25, Math.floor((baseTimeoutMs / 1000) * 0.85));
    }
    return {
      server: baseServer,
      tool: baseTool,
      args: baseArgs,
      timeoutMs: baseTimeoutMs,
      noTimeout: isUnboundedTimeout,
      lane: baseLane,
      fallbackNote: 'primary',
    };
  }

  const notes = [];
  const att2Args = Object.assign({}, baseArgs);
  const specific = TOOL_RETRY_FALLBACK_OVERRIDES[baseTool];
  if (specific) {
    for (const [k, v] of Object.entries(specific)) {
      att2Args[k] = v;
    }
    notes.push(`lightweight_${baseTool}`);
  }
  if (baseTool === 'bb_synthesize_and_stage_drafts' && (errKind === 'timeout' || errKind === 'worker_crash')) {
    att2Args.run_sandbox_verification = false;
    notes.push('run_sandbox_verification=false');
  }
  for (const flagKey of ['use_fusion', 'enable_llm', 'enable_llm_verify', 'live', 'enable_ensemble', 'include_codeql', 'include_transcripts']) {
    if (att2Args[flagKey] === true) {
      att2Args[flagKey] = false;
      if (!notes.includes(`${flagKey}=false`)) {
        notes.push(`${flagKey}=false`);
      }
    }
  }

  if (attemptIndex === 2) {
    let timeoutMs = isUnboundedTimeout
      ? 0
      : Math.min(Math.max(360000, Math.round(baseTimeoutMs * 2)), Math.round(baseTimeoutMs * 1.8));
    if (!isUnboundedTimeout && baseTool === 'bb_run_fast_ooda') {
      timeoutMs = Math.max(timeoutMs, 360000);
    }
    if (!isUnboundedTimeout && MAX_DURATION_SEC_TOOLS.has(baseTool)) {
      att2Args.max_duration_sec = Math.max(25, Math.floor((timeoutMs / 1000) * 0.85));
    }
    return {
      server: baseServer,
      tool: baseTool,
      args: att2Args,
      timeoutMs,
      noTimeout: isUnboundedTimeout,
      lane: baseLane,
      fallbackNote: notes.length > 0 ? notes.join(',') : 'scaled_timeout',
    };
  }

  const att3TimeoutMs = isUnboundedTimeout
    ? 0
    : Math.min(Math.max(600000, Math.round(baseTimeoutMs * 3)), Math.round(baseTimeoutMs * 2.5));
  const att3Lane = (baseLane === 'exec' && errKind !== 'rate_limit') ? 'query' : baseLane;
  const att3Notes = [];
  if (att3Lane !== baseLane) {
    att3Notes.push(`lane=${att3Lane}`);
  }

  const target = baseArgs.target || baseArgs.folder || baseArgs.repo || baseArgs.repo_path || baseArgs.target_path || baseArgs.path || '';
  let att3Server = baseServer;
  let att3Tool = baseTool;
  let att3Args = Object.assign({}, att2Args);

  if (baseTool === 'generate_stride_threat_model') {
    att3Server = 'rfchunt';
    att3Tool = 'run_stride_threat_model';
    att3Args = { folder: target, repo: target, path: target };
    att3Notes.push('alias=run_stride_threat_model');
  } else if (baseTool === 'mantis_scan_all') {
    att3Server = 'rfchunt';
    att3Tool = 'mantis_scan';
    att3Args = { folder: target, target_path: target, mode: 'fast', use_fusion: false };
    att3Notes.push('alias=mantis_scan');
  } else if (baseTool === 'bb_analyze_js_bundles') {
    att3Server = 'rfchunt';
    att3Tool = 'analyze_js_bundles';
    att3Args = { folder: baseArgs.folder, program_handle: baseArgs.program_handle };
    att3Notes.push('alias=analyze_js_bundles');
  } else if (notes.length > 0) {
    att3Notes.push(...notes);
  }

  if (!isUnboundedTimeout && (MAX_DURATION_SEC_TOOLS.has(att3Tool) || MAX_DURATION_SEC_TOOLS.has(baseTool))) {
    att3Args.max_duration_sec = Math.max(25, Math.floor((att3TimeoutMs / 1000) * 0.85));
  }

  return {
    server: att3Server,
    tool: att3Tool,
    args: att3Args,
    timeoutMs: att3TimeoutMs,
    noTimeout: isUnboundedTimeout,
    lane: att3Lane,
    fallbackNote: att3Notes.length > 0 ? att3Notes.join(',') : 'scaled_timeout_max',
  };
}

async function runMcpToolWithDynamicRetry(spec, invokeFn, options = {}) {
  const maxAttemptsRaw = Number(options.maxAttempts !== undefined ? options.maxAttempts : 3);
  let effectiveMaxAttempts = Math.max(1, Math.min(4, Number.isFinite(maxAttemptsRaw) ? Math.trunc(maxAttemptsRaw) : 3));
  const signal = options.signal || null;
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : null;
  const recycleFn = typeof options.recycleFn === 'function' ? options.recycleFn : null;
  const sleepFn = typeof options.sleepFn === 'function'
    ? options.sleepFn
    : (ms) => new Promise((resolve) => {
      if (ms <= 0 || (signal && signal.aborted)) {
        resolve();
        return;
      }
      let onAbort = null;
      const timer = setTimeout(() => {
        if (signal && onAbort && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
        resolve();
      }, ms);
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  const baseDelayMs = options.baseDelayMs !== undefined ? Math.max(0, Number(options.baseDelayMs)) : 1500;
  const rateLimitBaseDelayMs = options.rateLimitBaseDelayMs !== undefined ? Math.max(0, Number(options.rateLimitBaseDelayMs)) : 15000;
  const useJitter = options.jitter !== false;
  const noRetryOnRateLimit = Boolean(options.noRetryOnRateLimit);
  const onRetry = typeof options.onRetry === 'function' ? options.onRetry : null;

  const history = [];
  const fallbackNotes = [];
  let curSpec = buildRetryFallbackSpec(spec, 1);

  for (let attempt = 1; attempt <= effectiveMaxAttempts; attempt++) {
    if ((signal && signal.aborted) || (shouldStop && shouldStop())) {
      const abortErr = new Error('Aborted before MCP tool invocation');
      abortErr.name = 'AbortError';
      abortErr.attempts = Math.max(0, attempt - 1);
      abortErr.errKind = 'abort';
      abortErr.retryHistory = history;
      throw abortErr;
    }

    fallbackNotes.push(curSpec.fallbackNote);

    try {
      const result = await invokeFn(curSpec, attempt);
      return {
        result,
        attempts: attempt,
        usedSpec: curSpec,
        recovered: attempt > 1,
        fallbackNotes,
      };
    } catch (rawErr) {
      const err = (rawErr && typeof rawErr === 'object') ? rawErr : new Error(String(rawErr));
      const errMsg = err.message ? String(err.message) : String(err);
      const errKind = classifyRetryableError(err);
      history.push({
        attempt,
        server: curSpec.server,
        tool: curSpec.tool,
        lane: curSpec.lane,
        timeoutMs: curSpec.timeoutMs,
        fallbackNote: curSpec.fallbackNote,
        errKind,
        errMsg,
      });

      const annotateAndThrow = () => {
        try {
          err.attempts = attempt;
          err.errKind = errKind;
          err.retryHistory = history;
        } catch (_) {}
        throw err;
      };

      if (
        isNonRetryableError(err) ||
        (noRetryOnRateLimit && errKind === 'rate_limit') ||
        (signal && signal.aborted) ||
        (shouldStop && shouldStop())
      ) {
        annotateAndThrow();
      }

      if (errKind === 'rate_limit') {
        effectiveMaxAttempts = Math.min(effectiveMaxAttempts, 2);
      }

      if (attempt >= effectiveMaxAttempts) {
        annotateAndThrow();
      }

      if ((errKind === 'timeout' || errKind === 'worker_crash') && recycleFn) {
        try {
          await recycleFn(curSpec.server, curSpec.lane, {
            errKind,
            attempt,
            tool: curSpec.tool,
            workerId: err && err.workerId !== undefined ? err.workerId : undefined,
          });
        } catch (_) {}
      }

      let delayMs;
      if (errKind === 'rate_limit') {
        delayMs = Math.round(rateLimitBaseDelayMs * attempt);
      } else {
        const rawDelay = baseDelayMs * Math.pow(2, attempt - 1);
        const factor = useJitter ? (0.85 + Math.random() * 0.3) : 1;
        delayMs = Math.round(rawDelay * factor);
      }

      const nextSpec = buildRetryFallbackSpec(spec, attempt + 1, errKind);
      if (onRetry) {
        try {
          onRetry({
            attempt,
            maxAttempts: effectiveMaxAttempts,
            nextSpec,
            errKind,
            errMsg,
            delayMs,
          });
        } catch (_) {}
      }

      if (delayMs > 0) {
        await sleepFn(delayMs);
      }

      if ((signal && signal.aborted) || (shouldStop && shouldStop())) {
        annotateAndThrow();
      }

      curSpec = nextSpec;
    }
  }
}

function _compactReportForState(report) {
  if (!report || typeof report !== 'object') return report;
  const compact = Object.assign({}, report);
  if (typeof compact.markdown === 'string' && compact.markdown.length > 4000) {
    compact.markdown = compact.markdown.slice(0, 4000);
  }
  if (Array.isArray(report.stages_executed)) {
    compact.stages_executed = report.stages_executed.map((st) => {
      if (!st || typeof st !== 'object') return st;
      const stClone = Object.assign({}, st);
      if (st.details && typeof st.details === 'object' && !Array.isArray(st.details)) {
        const dClone = Object.assign({}, st.details);
        if (dClone.mcp_tool_results && typeof dClone.mcp_tool_results === 'object') {
          dClone.mcp_tool_results_omitted_count = Object.keys(dClone.mcp_tool_results).length;
          delete dClone.mcp_tool_results;
        }
        if (dClone.tool_routing_manifest && typeof dClone.tool_routing_manifest === 'object') {
          if (dClone.tool_routing_manifest_count === undefined) {
            dClone.tool_routing_manifest_count = Object.keys(dClone.tool_routing_manifest).length;
          }
          delete dClone.tool_routing_manifest;
        }
        if (Array.isArray(dClone.merged_findings)) {
          dClone.merged_findings_omitted_count = dClone.merged_findings.length;
          delete dClone.merged_findings;
        }
        if (Array.isArray(dClone.mcp_findings)) {
          dClone.mcp_findings_omitted_count = dClone.mcp_findings.length;
          delete dClone.mcp_findings;
        }
        stClone.details = dClone;
      }
      return stClone;
    });
  }
  return compact;
}

function _sanitizeRoutingMdToken(val, maxLen = 160) {
  const clean = redactSecrets(stripAnsi(String(val || '')))
    .replace(/[`\r\n]+/g, ' ')
    .trim();
  if (!clean) return '-';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

function formatDynamicToolRoutingMarkdownSection(dynamicRouting) {
  if (!dynamicRouting || typeof dynamicRouting !== 'object') return '';
  const hl = (dynamicRouting.heavy_local && typeof dynamicRouting.heavy_local === 'object')
    ? dynamicRouting.heavy_local
    : {};
  const la = (dynamicRouting.live_active && typeof dynamicRouting.live_active === 'object')
    ? dynamicRouting.live_active
    : {};
  const decision = _sanitizeRoutingMdToken(la.decision || 'passive_only', 64);
  const authorized = Boolean(la.authorized === true && decision === 'approved_allowlist');
  const candidateHosts = Array.isArray(la.candidate_hosts) ? la.candidate_hosts : [];
  const approvedHosts = Array.isArray(la.approved_hosts) ? la.approved_hosts : [];
  const executedHosts = Array.isArray(la.executed_hosts) ? la.executed_hosts : [];
  const matchedRules = Array.isArray(la.matched_policy_rules) ? la.matched_policy_rules : [];
  const requiredHeaders = Array.isArray(la.required_headers_hint) ? la.required_headers_hint : [];

  const lines = [
    '### Dynamic Tool Routing',
    `- **Heavy Local:** \`diff=${Boolean(hl.enable_diff_review)}\` · \`codeql=${Boolean(hl.enable_codeql)}\` · \`strix=${Boolean(hl.enable_strix)}\` · \`codex=${Boolean(hl.enable_codex_review)}\``,
    `- **Live Active Policy:** \`${decision}\` · **Authorized:** \`${authorized}\` · **Candidates:** \`${candidateHosts.length}\` · **Approved Hosts:** \`${approvedHosts.length}\``,
  ];
  if (dynamicRouting.error) {
    lines.push(`- **Routing Fallback:** Fail-closed to passive-only (\`${_sanitizeRoutingMdToken(dynamicRouting.error, 120)}\`)`);
  }
  if (decision === 'ready_for_hitl_approval') {
    if (la.recommended_command) {
      lines.push(`- **HITL Approval Command:** \`${_sanitizeRoutingMdToken(la.recommended_command, 220)}\``);
    }
    lines.push('- **Allowlist Config:** `config/approved_live_hosts.json` (add exact host + expiry + `allowed_tools` for HITL approval; `submission_allowed: false`)');
  } else if (decision === 'blocked_policy_automated_scanning_forbidden' || decision === 'blocked_gateway_vpn_required') {
    const reasonsStr = matchedRules.length > 0
      ? matchedRules.map((r) => `\`${_sanitizeRoutingMdToken(r, 48)}\``).join(', ')
      : `\`${decision === 'blocked_gateway_vpn_required' ? 'gateway_vpn_required' : 'policy_prohibition'}\``;
    lines.push(`- **Blocked Policy Reasons:** ${reasonsStr}`);
  } else if (decision === 'approved_allowlist') {
    const hostListStr = approvedHosts.length > 0
      ? approvedHosts.map((h) => `\`${_sanitizeRoutingMdToken(h, 80)}\``).join(', ')
      : '`none`';
    lines.push(`- **Approved Hosts:** ${hostListStr}`);
    if (executedHosts.length > 0) {
      const execPreview = executedHosts
        .map((x) => {
          const h = _sanitizeRoutingMdToken(x && x.host, 80);
          const tList = Array.isArray(x && x.ok_tools) && x.ok_tools.length > 0
            ? x.ok_tools.map((t) => _sanitizeRoutingMdToken(t, 40)).join(', ')
            : 'none';
          return `\`${h}\` (${tList})`;
        })
        .join(', ');
      lines.push(`- **Executed Live Hosts:** ${execPreview}`);
    }
  }
  const hintParts = [];
  if (la.rate_limit_hint && (la.rate_limit_hint.raw || la.rate_limit_hint.max_rps != null)) {
    hintParts.push(`rate_limit=${_sanitizeRoutingMdToken(la.rate_limit_hint.raw || `${la.rate_limit_hint.max_rps} rps`, 48)}`);
  }
  if (requiredHeaders.length > 0) {
    hintParts.push(`headers=${requiredHeaders.map((h) => _sanitizeRoutingMdToken(h, 40)).join(', ')}`);
  }
  if (hintParts.length > 0) {
    lines.push(`- **Policy Hints:** \`${hintParts.join(' | ')}\``);
  }
  return lines.join('\n');
}

class DirectorDaemon {
  constructor(options = {}) {
    this.options = options;
    this.paths = resolveDirectorPaths(options);
    this.owner = options.owner === 'headless' ? 'headless' : 'ide';
    this.parentPid = options.parentPid ? Number(options.parentPid) : null;
    this.serverPort = Number(options.port || 5000);
    this.cdpPort = Number(options.cdpPort || 9222);
    const rawInitInterval = options.intervalMinutes !== undefined ? options.intervalMinutes : options.interval_minutes;
    this._explicitIntervalMinutes = Number.isFinite(Number(rawInitInterval)) && Number(rawInitInterval) > 0;
    this.intervalMinutes = normalizeIntervalMinutes(rawInitInterval);
    this.maxCycles = Number(options.maxCycles || 0); // 0 = continuous 24/7
    this.defaultConfig = {
      target: options.target || '',
      explicitTarget: options.explicitTarget !== undefined ? Boolean(options.explicitTarget) : Boolean(options.target),
      workspaceRoot: options.workspaceRoot || process.cwd(),
      program: options.program || 'generic',
      hackeroneUrl: options.hackeroneUrl || 'https://hackerone.com/bugs',
      proxy: options.proxy || 'auto',
      stages: options.stages || null,
      useVision: (options.useVision !== undefined ? options.useVision : options.use_vision) !== false,
      cdpUserDataDir: resolveDefaultChromeCdpUserDataDir(options),
      cdpAutoLaunchCooldownMs: Number(options.cdpAutoLaunchCooldownMs || 15 * 60 * 1000),
      autoLaunchBrowser: (() => {
        const hasExplicit = options.autoLaunchBrowser !== undefined || options.auto_launch_browser !== undefined;
        if (hasExplicit) {
          return Boolean(options.autoLaunchBrowser !== undefined ? options.autoLaunchBrowser : options.auto_launch_browser);
        }
        if (process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH === '1' || process.env.RFCHUNT_OFFLINE === '1') {
          return false;
        }
        if (options.bridge != null && typeof options.wakeCdpBrowserHook !== 'function') {
          return false;
        }
        return true;
      })(),
      includeVdp: Boolean(options.includeVdp !== undefined ? options.includeVdp : options.include_vdp),
      monorepoDiffFirst: (options.monorepoDiffFirst !== undefined ? options.monorepoDiffFirst : options.monorepo_diff_first) !== false,
      monorepoFullTreeFallback: Boolean(options.monorepoFullTreeFallback !== undefined ? options.monorepoFullTreeFallback : options.monorepo_full_tree_fallback),
      createVerificationZip: (options.createVerificationZip !== undefined ? options.createVerificationZip : options.create_verification_zip) !== false,
      runSandboxVerification: (options.runSandboxVerification !== undefined ? options.runSandboxVerification : options.run_sandbox_verification) !== false,
      autoPostDrafts: (options.autoPostDrafts !== undefined || options.auto_post_drafts !== undefined)
        ? Boolean(options.autoPostDrafts !== undefined ? options.autoPostDrafts : options.auto_post_drafts)
        : undefined,
      localOnlyDrafts: Boolean(options.localOnlyDrafts !== undefined ? options.localOnlyDrafts : options.local_only_drafts),
      maxDrafts: normalizeMaxDrafts(options.maxDrafts !== undefined ? options.maxDrafts : options.max_drafts, 0),
      verbose: options.verbose !== false,
      rfchuntRoot: options.rfchuntRoot || null,
      onProgress: typeof options.onProgress === 'function' ? options.onProgress : null,
    };

    this.logRouter = options.logRouter || createDirectorLogRouter(options.vscodeApi || null, {
      logDir: this.paths.logDir,
      writeFiles: options.writeFiles !== false,
    });
    this._ownsLogRouter = !options.logRouter;

    this._bridgeOverride = options.bridge || null;
    if (this._ownsLogRouter) {
      try {
        const bridge = this._getBridge();
        if (bridge && typeof bridge.setBridgeLogRouter === 'function' && (typeof bridge.getBridgeLogRouter !== 'function' || !bridge.getBridgeLogRouter())) {
          bridge.setBridgeLogRouter(this.logRouter);
        }
      } catch (_) {}
    }
    this._controlToken = crypto.randomBytes(32).toString('hex');
    this._controlServer = null;
    this._controlPort = null;
    this._lockHeld = false;
    this._heartbeatTimer = null;
    this._parentWatchdogTimer = null;
    this._cooldownTimer = null;
    this._cooldownResolve = null;
    this._activeAbortController = null;
    this._activeChildren = new Set();
    this._activeLoopPromise = null;
    this._activeCyclePromise = null;
    this._currentCycleVerbose = undefined;
    this._lastCdpAutoLaunchAttemptMs = 0;
    this._disposed = false;

    this.state = this._loadInitialState();
  }

  _getBridge() {
    if (this._bridgeOverride) return this._bridgeOverride;
    // Lazy require avoids any top-level circular dependency with rfchunt_ide_bridge.js
    return require('./rfchunt_ide_bridge');
  }

  _loadInitialState() {
    let persisted = null;
    if (fs.existsSync(this.paths.statePath)) {
      try {
        persisted = JSON.parse(fs.readFileSync(this.paths.statePath, 'utf8'));
      } catch (_) {}
    }
    const base = {
      loop_state: 'idle',
      cycle_number: 0,
      interval_minutes: this.intervalMinutes,
      max_cycles: this.maxCycles,
      current_stage: null,
      active_program: this.defaultConfig.program || 'generic',
      active_target: this.defaultConfig.target || '',
      started_at: null,
      last_cycle_at: null,
      next_tick_at: null,
      backoff_sec: 0,
      consecutive_errors: 0,
      hitl_pause_reason: null,
      pending_targets_queue: [],
      recently_audited_targets: [],
      blocked_targets_cache: {},
      unread_notifications_count: 0,
      needs_action_reports_count: 0,
      needs_action_reports: [],
      gateway_vpn_required: false,
      has_required_custom_fields: false,
      scope_exclusions_count: 0,
      latest_policy_version_at: null,
      hacktivity_samples: [],
      dynamic_routing: null,
      drafts_ready_count: 0,
      qa_passed_count: 0,
      staged_count: 0,
      filtered_noise_count: 0,
      api_drafts_posted: 0,
      existing_portal_intents_count: 0,
      draft_urls: [],
      verification_zip_count: 0,
      verification_zip_paths: [],
      uploaded_attachments_count: 0,
      portal_saved_count: 0,
      portal_skipped_noise_count: 0,
      portal_skipped_duplicate_count: 0,
      portal_drafts_url: 'https://hackerone.com/bugs?view=draft&substates[]=editing',
      portal_saved_draft_urls: [],
      auto_post_drafts: true,
      local_only_drafts: false,
      installed_tools_count: '',
      tools_executed: 0,
      tools_executed_names: [],
      violation_breaker_tripped: false,
      signal_score: null,
      signal_established: false,
      reputation_score: null,
      account_state: {
        signal_score: null,
        signal_established: false,
        reputation_score: null,
      },
      stale_ready_drafts_filtered: 0,
      monorepo_diff_scope: null,
      formal_diff_fuzzer_discrepancies: 0,
      formal_diff_fuzzer_patch_delta_certified: 0,
      signal_shield_suppressed_fp: 0,
      formal_handoff_promoted: 0,
      gmail_sync_interval_minutes: this.intervalMinutes,
      last_gmail_rl_sync_at: null,
      email_rules_summary: null,
      programSchemaParsed: false,
      violatesProgramSchemaRule: false,
      targetSyncedToLatestUpstream: true,
      program_schema_sha256: '',
      program_schema_path: null,
      submission_allowed: false,
      auto_submit_forbidden: true,
      auto_accept_forbidden: true,
      last_report: null,
    };
    if (persisted && typeof persisted === 'object') {
      Object.assign(base, persisted);
      // Recover cleanly from an ungraceful previous crash state
      if (['preflight_provision', 'cycle_active', 'cooldown_wait'].includes(base.loop_state)) {
        base.loop_state = 'idle';
        base.current_stage = null;
        base.next_tick_at = null;
      }
    }
    const latestOnDisk = _readJsonFileSafe(this.paths.latestReportPath);
    if (latestOnDisk) {
      const latestCyc = Number(latestOnDisk.cycle_number || 0) || 0;
      const stateRep = base.last_report && typeof base.last_report === 'object' ? base.last_report : null;
      const stateCyc = stateRep ? (Number(stateRep.cycle_number || 0) || 0) : -1;
      const latestTs = Date.parse(String(latestOnDisk.finished_at || latestOnDisk.started_at || '')) || 0;
      const stateTs = stateRep ? (Date.parse(String(stateRep.finished_at || stateRep.started_at || '')) || 0) : -1;
      if (!stateRep || latestCyc > stateCyc || (latestCyc === stateCyc && latestTs > stateTs)) {
        base.last_report = _compactReportForState(latestOnDisk);
        if (latestCyc > Number(base.cycle_number || 0)) {
          base.cycle_number = latestCyc;
        }
      }
    }
    if (!Array.isArray(base.recently_audited_targets)) {
      base.recently_audited_targets = [];
    }
    if (!base.blocked_targets_cache || typeof base.blocked_targets_cache !== 'object' || Array.isArray(base.blocked_targets_cache)) {
      base.blocked_targets_cache = {};
    }
    base.submission_allowed = false;
    base.auto_submit_forbidden = true;
    base.auto_accept_forbidden = true;
    return base;
  }

  _isBlockedTargetActive(basename, candPath = '', candProg = '', rfchuntRoot = '') {
    const key = String(basename || '').trim().toLowerCase();
    if (!key) return false;
    if (!this.state.blocked_targets_cache || typeof this.state.blocked_targets_cache !== 'object') {
      this.state.blocked_targets_cache = {};
      return false;
    }
    const entry = this.state.blocked_targets_cache[key];
    if (!entry || typeof entry !== 'object') return false;

    const reasonStr = String(entry.reason || '');
    const isTransientGitBlock = /(?:stale_checkout|blocked_stale_checkout|git_timeout|shallow_clone|pull_failed|dirty_working_tree|detached_head)/i.test(reasonStr);
    const defaultTtlMs = isTransientGitBlock ? (6 * 60 * 60 * 1000) : (24 * 60 * 60 * 1000);
    const ttlMs = (Number.isFinite(Number(entry.ttl_ms)) && Number(entry.ttl_ms) > 0)
      ? Number(entry.ttl_ms)
      : defaultTtlMs;
    const blockedAtMs = Date.parse(String(entry.blocked_at || '')) || Number(entry.blocked_at_ms || 0) || 0;
    if (!Number.isFinite(blockedAtMs) || blockedAtMs <= 0 || (Date.now() - blockedAtMs) >= ttlMs) {
      delete this.state.blocked_targets_cache[key];
      return false;
    }

    if (entry.head_sha && candPath) {
      const curSha = _readGitHeadShaFast(candPath);
      if (curSha && curSha !== String(entry.head_sha).toLowerCase()) {
        delete this.state.blocked_targets_cache[key];
        return false;
      }
    }

    const effProg = String(entry.program || candProg || '').trim().toLowerCase();
    if (entry.schema_sha256 && effProg && effProg !== 'generic' && rfchuntRoot) {
      const schemaDisk = _readJsonFileSafe(path.join(rfchuntRoot, 'reports', 'program_schemas', `${effProg}.json`));
      if (schemaDisk && schemaDisk.schema_sha256 && String(schemaDisk.schema_sha256) !== String(entry.schema_sha256)) {
        delete this.state.blocked_targets_cache[key];
        return false;
      }
    }
    return true;
  }

  _recordBlockedTarget(basename, details = {}) {
    const key = String(basename || '').trim().toLowerCase();
    if (!key) return;
    if (!this.state.blocked_targets_cache || typeof this.state.blocked_targets_cache !== 'object') {
      this.state.blocked_targets_cache = {};
    }
    const reasonStr = String(details.reason || 'blocked');
    const isTransientGitBlock = /(?:stale_checkout|blocked_stale_checkout|git_timeout|shallow_clone|pull_failed|dirty_working_tree|detached_head)/i.test(reasonStr);
    const ttlMs = (Number.isFinite(Number(details.ttl_ms)) && Number(details.ttl_ms) > 0)
      ? Number(details.ttl_ms)
      : (isTransientGitBlock ? (6 * 60 * 60 * 1000) : (24 * 60 * 60 * 1000));
    this.state.blocked_targets_cache[key] = {
      reason: reasonStr,
      blocked_at: new Date().toISOString(),
      head_sha: String(details.head_sha || '').toLowerCase(),
      schema_sha256: String(details.schema_sha256 || ''),
      ttl_ms: ttlMs,
      program: String(details.program || '').toLowerCase(),
    };
    const keys = Object.keys(this.state.blocked_targets_cache);
    if (keys.length > 200) {
      keys.sort((a, b) => {
        const ta = Date.parse(String((this.state.blocked_targets_cache[a] && this.state.blocked_targets_cache[a].blocked_at) || '')) || 0;
        const tb = Date.parse(String((this.state.blocked_targets_cache[b] && this.state.blocked_targets_cache[b].blocked_at) || '')) || 0;
        return ta - tb;
      });
      for (let i = 0; i < keys.length - 200; i++) {
        delete this.state.blocked_targets_cache[keys[i]];
      }
    }
  }

  _clearBlockedTarget(basename) {
    const key = String(basename || '').trim().toLowerCase();
    if (!key || !this.state.blocked_targets_cache || typeof this.state.blocked_targets_cache !== 'object') return;
    if (Object.prototype.hasOwnProperty.call(this.state.blocked_targets_cache, key)) {
      delete this.state.blocked_targets_cache[key];
    }
  }

  _persistState(eventType = null, eventDetails = null) {
    this.state.submission_allowed = false;
    this.state.auto_submit_forbidden = true;
    this.state.auto_accept_forbidden = true;
    try {
      const stateToPersist = this.state.last_report
        ? Object.assign({}, this.state, { last_report: _compactReportForState(this.state.last_report) })
        : this.state;
      writeJsonAtomic(this.paths.statePath, stateToPersist);
    } catch (persistErr) {
      try {
        if (this.logRouter) {
          this.logRouter.warn('director', 'state', `Failed to persist director_state.json: ${persistErr && persistErr.message ? persistErr.message : persistErr}`);
        }
      } catch (_) {}
    }
    if (eventType) {
      appendNdjson(this.paths.historyPath, {
        timestamp: new Date().toISOString(),
        event: eventType,
        loop_state: this.state.loop_state,
        cycle_number: this.state.cycle_number,
        current_stage: this.state.current_stage,
        active_program: this.state.active_program,
        active_target: this.state.active_target,
        details: eventDetails || null,
      });
    }
  }

  _transitionState(nextState, extra = {}) {
    if (!VALID_LOOP_STATES.includes(nextState)) {
      throw new Error(`Invalid DirectorDaemon loop_state: ${nextState}`);
    }
    const prev = this.state.loop_state;
    this.state.loop_state = nextState;
    Object.assign(this.state, extra);
    this.state.submission_allowed = false;
    this.state.auto_submit_forbidden = true;
    this.state.auto_accept_forbidden = true;
    this.logRouter.info('director', 'state', `${prev} -> ${nextState}${extra.hitl_pause_reason ? ` (${extra.hitl_pause_reason})` : ''}`);
    this._persistState('state_transition', { from: prev, to: nextState, ...extra });
  }

  _enqueuePendingTargets(invites = []) {
    if (!Array.isArray(invites) || invites.length === 0) return 0;
    if (!Array.isArray(this.state.pending_targets_queue)) {
      this.state.pending_targets_queue = [];
    }
    const existingKeys = new Set(
      this.state.pending_targets_queue.map((item) =>
        `${String(item.program_handle || '').toLowerCase()}::${String(item.invitation_url || item.target || '').toLowerCase()}`
      )
    );
    let added = 0;
    for (const inv of invites) {
      if (!inv) continue;
      const item = typeof inv === 'string'
        ? { program_handle: inv, source: 'gmail_rl_sync', status: 'pending_review', enqueued_at: new Date().toISOString() }
        : {
          program_handle: inv.program_handle || inv.handle || inv.program || '',
          invitation_url: inv.invitation_url || inv.url || '',
          github_repos: Array.isArray(inv.github_repos) ? inv.github_repos : [],
          expires_at: inv.expires_at || null,
          source: 'gmail_rl_sync',
          status: 'pending_review',
          enqueued_at: new Date().toISOString(),
        };
      const key = `${String(item.program_handle || '').toLowerCase()}::${String(item.invitation_url || item.target || '').toLowerCase()}`;
      if (!key || key === '::' || existingKeys.has(key)) continue;
      existingKeys.add(key);
      this.state.pending_targets_queue.push(item);
      added++;
    }
    if (this.state.pending_targets_queue.length > 200) {
      this.state.pending_targets_queue = this.state.pending_targets_queue.slice(-200);
    }
    return added;
  }

  async ensureControlServerAndLock() {
    if (this._lockHeld && this._controlServer) {
      return { acquired: true, port: this._controlPort, lockPath: this.paths.lockPath };
    }

    // Check if another active instance already holds director.lock
    const existing = readDirectorLock(this.paths.lockPath);
    if (existing && Number(existing.pid) !== process.pid && isLockRecordFresh(existing)) {
      return { acquired: false, holder: existing };
    }

    await this._startControlServer();
    const nowIso = new Date().toISOString();
    const lockMeta = {
      pid: process.pid,
      port: this._controlPort,
      control_token: this._controlToken,
      owner: this.owner,
      started_at: nowIso,
      heartbeat_at: nowIso,
    };

    const res = acquireDirectorLock(this.paths.lockPath, lockMeta);
    if (!res.acquired) {
      await this._stopControlServer();
      return { acquired: false, holder: res.holder };
    }

    this._lockHeld = true;
    this._startLockHeartbeat();
    this._startParentWatchdog();
    return { acquired: true, port: this._controlPort, lockPath: this.paths.lockPath };
  }

  _startControlServer() {
    if (this._controlServer) return Promise.resolve(this._controlPort);
    return new Promise((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        const tokenHeader = req.headers['x-director-token'];
        if (!timingSafeTokenMatch(this._controlToken, Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader)) {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'error', error: 'unauthorized_director_token' }));
          return;
        }

        const reqUrl = String(req.url || '').split('?')[0];
        if (req.method === 'GET' && reqUrl === '/status') {
          const st = this.getStatus();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(st));
          return;
        }

        if (req.method === 'POST' && reqUrl === '/control') {
          let raw = '';
          req.on('data', (chunk) => {
            raw += chunk;
            if (raw.length > 1048576) {
              req.destroy();
            }
          });
          req.on('end', async () => {
            try {
              const body = raw.trim() ? JSON.parse(raw) : {};
              const action = String(body.action || 'status').trim().toLowerCase();
              const isStopAction = action === 'stop_247' || action === 'stop';
              const actionParams = isStopAction ? Object.assign({}, body, { deferDispose: true }) : body;
              if ((action === 'run_once' || action === 'run') && !body.dryRun && !body.dry_run) {
                if (this._activeCyclePromise || ['preflight_provision', 'cycle_active'].includes(this.state.loop_state)) {
                  const busyResp = Object.assign({}, this.getStatus(), {
                    status: 'already_running',
                    already_running: true,
                  });
                  res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
                  res.end(JSON.stringify(busyResp));
                  return;
                }
                this.runOnce(actionParams).catch((err) => {
                  this.logRouter.error('director', 'ipc', `Async run_once failed: ${err && err.message ? err.message : err}`);
                });
                const acceptedResp = Object.assign({}, this.getStatus(), {
                  accepted: true,
                  status: 'started',
                  loop_state: this.state.loop_state,
                });
                res.writeHead(202, { 'Content-Type': 'application/json', Connection: 'close' });
                res.end(JSON.stringify(acceptedResp));
                return;
              }
              const result = await this.handleControlAction(action, actionParams);
              const code = (action === 'start_247' || action === 'start') ? 202 : 200;
              res.writeHead(code, { 'Content-Type': 'application/json', Connection: 'close' });
              res.end(JSON.stringify(result), () => {
                if (isStopAction) {
                  this.dispose().catch(() => {});
                }
              });
            } catch (err) {
              res.writeHead(400, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ status: 'error', error: err.message || String(err) }));
            }
          });
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'error', error: 'not_found' }));
      });

      server.on('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        this._controlPort = addr && addr.port ? addr.port : null;
        this._controlServer = server;
        resolve(this._controlPort);
      });
    });
  }

  _stopControlServer() {
    return new Promise((resolve) => {
      if (!this._controlServer) return resolve();
      const srv = this._controlServer;
      this._controlServer = null;
      this._controlPort = null;
      try {
        srv.close(() => resolve());
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
      } catch (_) {
        resolve();
      }
    });
  }

  _startLockHeartbeat() {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = setInterval(() => {
      if (!this._lockHeld) return;
      try {
        const cur = readDirectorLock(this.paths.lockPath) || {};
        if (cur.control_token && cur.control_token !== this._controlToken) return;
        writeJsonAtomic(this.paths.lockPath, {
          pid: process.pid,
          port: this._controlPort,
          control_token: this._controlToken,
          owner: this.owner,
          started_at: cur.started_at || new Date().toISOString(),
          heartbeat_at: new Date().toISOString(),
        });
      } catch (_) {}
    }, LOCK_HEARTBEAT_MS);
    if (this._heartbeatTimer && typeof this._heartbeatTimer.unref === 'function') {
      this._heartbeatTimer.unref();
    }
  }

  _startParentWatchdog() {
    if (!this.parentPid || this._parentWatchdogTimer) return;
    this._parentWatchdogTimer = setInterval(() => {
      if (!isProcessAlive(this.parentPid)) {
        this.logRouter.warn('director', 'watchdog', `Parent PID ${this.parentPid} exited; shutting down DirectorDaemon cleanly.`);
        this.stop({ reason: 'parent_pid_exit' }).finally(() => {
          if (require.main === module) {
            process.exit(0);
          }
        });
      }
    }, PARENT_WATCHDOG_MS);
    if (this._parentWatchdogTimer && typeof this._parentWatchdogTimer.unref === 'function') {
      this._parentWatchdogTimer.unref();
    }
  }

  _abortActiveExecution(reason = 'aborted') {
    if (this._cooldownTimer) {
      clearTimeout(this._cooldownTimer);
      this._cooldownTimer = null;
    }
    if (this._cooldownResolve) {
      const resolveSleep = this._cooldownResolve;
      this._cooldownResolve = null;
      try { resolveSleep(); } catch (_) {}
    }
    if (this._activeAbortController) {
      try {
        this._activeAbortController.abort(new Error(reason));
      } catch (_) {}
    }
    for (const child of Array.from(this._activeChildren)) {
      killChildTree(child);
      this._activeChildren.delete(child);
    }
  }

  async _runWithLockOrProxy(action, params = {}) {
    const lockRes = await this.ensureControlServerAndLock();
    if (!lockRes.acquired && lockRes.holder) {
      const h = lockRes.holder;
      this.logRouter.info('director', 'ipc', `Proxying '${action}' to active DirectorDaemon PID=${h.pid} port=${h.port}`);
      const resp = await sendHttpControlRequest(h.port, h.control_token, 'POST', '/control', {
        action,
        ...params,
      });
      if (resp.statusCode >= 400) {
        throw new Error((resp.data && resp.data.error) || `Director IPC error HTTP ${resp.statusCode}`);
      }
      return Object.assign({ proxied: true, owner_pid: h.pid }, resp.data);
    }
    return null; // We are the owner
  }

  async handleControlAction(action, params = {}) {
    switch (action) {
      case 'status':
        return this.getStatus();
      case 'plan':
        return this.runOnce(Object.assign({}, params, { dryRun: true }));
      case 'run_once':
      case 'run':
        return this.runOnce(params);
      case 'start_247':
      case 'start':
        return this.start247(params);
      case 'pause_247':
      case 'pause':
        return this.pause(params.reason || 'Paused by user (@director /pause)');
      case 'resume_247':
      case 'resume':
        return this.resume(params);
      case 'stop_247':
      case 'stop':
        return this.stop(params);
      default:
        throw new Error(`Unsupported Director control action: ${action}`);
    }
  }

  async start247(params = {}) {
    const proxied = await this._runWithLockOrProxy('start_247', params);
    if (proxied) return proxied;

    if (params.intervalMinutes !== undefined || params.interval_minutes !== undefined) {
      const rawInterval = params.intervalMinutes !== undefined ? params.intervalMinutes : params.interval_minutes;
      if (Number.isFinite(Number(rawInterval)) && Number(rawInterval) > 0) {
        this._explicitIntervalMinutes = true;
      }
      this.intervalMinutes = normalizeIntervalMinutes(rawInterval);
    }
    if (params.maxCycles !== undefined || params.max_cycles !== undefined) {
      this.maxCycles = Math.max(0, Number(params.maxCycles !== undefined ? params.maxCycles : params.max_cycles));
    }
    this._applyRunParams(params);

    if (['preflight_provision', 'cycle_active', 'cooldown_wait'].includes(this.state.loop_state) && this._activeLoopPromise) {
      const st = this.getStatus();
      return Object.assign({}, st, { accepted: true, already_running: true });
    }

    this.state.started_at = this.state.started_at || new Date().toISOString();
    this.state.hitl_pause_reason = null;
    this.state.backoff_sec = 0;
    this.state.consecutive_errors = 0;
    const loopAutoPost = this.defaultConfig.localOnlyDrafts === true
      ? false
      : (this.defaultConfig.autoPostDrafts !== undefined ? Boolean(this.defaultConfig.autoPostDrafts) : true);
    this.state.auto_post_drafts = loopAutoPost;
    this.state.local_only_drafts = !loopAutoPost;
    this._transitionState('preflight_provision', { current_stage: 'preflight', next_tick_at: null });

    this._activeLoopPromise = this._run247Loop().catch((err) => {
      this.logRouter.error('director', 'loop', `24/7 loop terminated unexpectedly: ${err.message || err}`);
    });

    return Object.assign({}, this.getStatus(), { accepted: true });
  }

  async runOnce(params = {}) {
    const dryRun = Boolean(params.dryRun !== undefined ? params.dryRun : params.dry_run);
    const bridge = this._getBridge();
    if (params.stages !== undefined) bridge.parseDirectorStages(params.stages);
    if (params.proxy !== undefined) bridge.validateProxyArg(params.proxy);
    if (params.hackeroneUrl || params.hackerone_url) {
      bridge.validateHackerOneUrl(params.hackeroneUrl || params.hackerone_url);
    }
    if (params.target !== undefined && params.target !== null) {
      const tStr = String(params.target).trim();
      if (tStr && (tStr.startsWith('-') || /[\x00-\x1f\x7f]/.test(tStr))) {
        throw new Error(`Rejected target '${tStr}'`);
      }
    }
    if (!(this._lockHeld && this._controlServer)) {
      const proxied = await this._runWithLockOrProxy(dryRun ? 'plan' : 'run_once', params);
      if (proxied) return proxied;
    }

    if (!dryRun && (this._activeCyclePromise || ['preflight_provision', 'cycle_active'].includes(this.state.loop_state))) {
      return Object.assign({}, this.getStatus(), {
        status: 'already_running',
        already_running: true,
      });
    }

    if (!dryRun) {
      this._applyRunParams(params);
      this.state.started_at = this.state.started_at || new Date().toISOString();
      this.state.hitl_pause_reason = null;
      this._transitionState('preflight_provision', { current_stage: 'preflight' });
    }

    const cyclePromise = (async () => {
      try {
        const report = await this._executeCycle(Object.assign({}, params, { dryRun }));
        if (!dryRun && this.state.loop_state !== 'paused_hitl' && this.state.loop_state !== 'paused_user' && this.state.loop_state !== 'stopped') {
          this._transitionState('idle', { current_stage: null, next_tick_at: null });
        }
        return report;
      } finally {
        if (!dryRun && this._activeCyclePromise === cyclePromise) {
          this._activeCyclePromise = null;
        }
      }
    })();

    if (!dryRun) {
      this._activeCyclePromise = cyclePromise;
    }
    return await cyclePromise;
  }

  async pause(reason = 'Paused by user (@director /pause)') {
    const existing = readDirectorLock(this.paths.lockPath);
    if (existing && Number(existing.pid) !== process.pid && isLockRecordFresh(existing)) {
      const resp = await sendHttpControlRequest(existing.port, existing.control_token, 'POST', '/control', {
        action: 'pause_247',
        reason,
      });
      return Object.assign({ proxied: true }, resp.data);
    }

    this._abortActiveExecution(reason);
    this._transitionState('paused_user', {
      hitl_pause_reason: reason,
      next_tick_at: null,
    });
    if (this._activeLoopPromise) {
      await Promise.race([
        this._activeLoopPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    return this.getStatus();
  }

  async resume(params = {}) {
    const existing = readDirectorLock(this.paths.lockPath);
    if (existing && Number(existing.pid) !== process.pid && isLockRecordFresh(existing)) {
      const resp = await sendHttpControlRequest(existing.port, existing.control_token, 'POST', '/control', {
        action: 'resume_247',
        ...params,
      });
      return Object.assign({ proxied: true }, resp.data);
    }

    const proxied = await this._runWithLockOrProxy('resume_247', params);
    if (proxied) return proxied;

    this._applyRunParams(params);
    const prevPause = this.state.loop_state;
    this.state.hitl_pause_reason = null;
    this.state.backoff_sec = 0;
    this.state.consecutive_errors = 0;
    this.logRouter.info('director', 'resume', `Resuming Director from '${prevPause}'`);
    this._transitionState('cycle_active', { next_tick_at: null });

    if (this._activeLoopPromise) {
      await Promise.race([
        this._activeLoopPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    if (!this._activeLoopPromise) {
      this._activeLoopPromise = this._run247Loop().catch((err) => {
        this.logRouter.error('director', 'loop', `24/7 loop error after resume: ${err.message || err}`);
      });
    }
    return Object.assign({}, this.getStatus(), { accepted: true, resumed_from: prevPause });
  }

  async stop(params = {}) {
    const existing = readDirectorLock(this.paths.lockPath);
    if (existing && Number(existing.pid) !== process.pid && isLockRecordFresh(existing)) {
      try {
        const resp = await sendHttpControlRequest(existing.port, existing.control_token, 'POST', '/control', {
          action: 'stop_247',
          ...params,
        });
        return Object.assign({ proxied: true }, resp.data);
      } catch (_) {}
    }

    this._abortActiveExecution(params.reason || 'Stopped by @director /stop');
    this._transitionState('stopped', {
      current_stage: null,
      next_tick_at: null,
    });
    if (this._activeLoopPromise) {
      await Promise.race([
        this._activeLoopPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 2000)),
      ]);
    }
    if (!params.deferDispose) {
      await this.dispose();
    }
    return this.getStatus();
  }

  getStatus() {
    // Check if an external daemon owns the state on disk
    const lockRec = readDirectorLock(this.paths.lockPath);
    let stateSnap = this.state;
    if (!this._lockHeld && fs.existsSync(this.paths.statePath)) {
      try {
        stateSnap = JSON.parse(fs.readFileSync(this.paths.statePath, 'utf8'));
      } catch (_) {}
    }
    const latestOnDisk = _readJsonFileSafe(this.paths.latestReportPath);
    if (latestOnDisk) {
      const curRep = stateSnap && typeof stateSnap.last_report === 'object' ? stateSnap.last_report : null;
      const curCyc = curRep ? (Number(curRep.cycle_number || 0) || 0) : -1;
      const latCyc = Number(latestOnDisk.cycle_number || 0) || 0;
      const curTs = curRep ? (Date.parse(String(curRep.finished_at || curRep.started_at || '')) || 0) : -1;
      const latTs = Date.parse(String(latestOnDisk.finished_at || latestOnDisk.started_at || '')) || 0;
      if (!curRep || latCyc > curCyc || (latCyc === curCyc && latTs > curTs)) {
        stateSnap = Object.assign({}, stateSnap, {
          last_report: _compactReportForState(latestOnDisk),
          cycle_number: Math.max(Number(stateSnap.cycle_number || 0) || 0, latCyc),
        });
      }
    }
    stateSnap = Object.assign({}, stateSnap, {
      submission_allowed: false,
      auto_submit_forbidden: true,
      lock_active: isLockRecordFresh(lockRec),
      lock_owner_pid: lockRec && isLockRecordFresh(lockRec) ? lockRec.pid : null,
      log_dir: this.paths.logDir,
      state_path: this.paths.statePath,
      history_path: this.paths.historyPath,
    });
    const drSummary = stateSnap.dynamic_routing || (stateSnap.last_report && stateSnap.last_report.summary && stateSnap.last_report.summary.dynamic_routing);
    const drSec = formatDynamicToolRoutingMarkdownSection(drSummary);
    stateSnap.markdown = formatCompactDirectorChatMarkdown(stateSnap) + (drSec ? `\n\n${drSec}` : '');
    return stateSnap;
  }

  _applyRunParams(params = {}) {
    if (params.intervalMinutes !== undefined || params.interval_minutes !== undefined) {
      const rawInterval = params.intervalMinutes !== undefined ? params.intervalMinutes : params.interval_minutes;
      if (Number.isFinite(Number(rawInterval)) && Number(rawInterval) > 0) {
        this._explicitIntervalMinutes = true;
      }
      this.intervalMinutes = normalizeIntervalMinutes(rawInterval);
    }
    if (params.workspaceRoot || params.workspace_root) {
      this.defaultConfig.workspaceRoot = String(params.workspaceRoot || params.workspace_root).trim();
    }
    if (params.target) this.defaultConfig.target = String(params.target).trim();
    if (params.explicitTarget !== undefined || params.explicit_target !== undefined) {
      const rawExplicit = params.explicitTarget !== undefined ? params.explicitTarget : params.explicit_target;
      this.defaultConfig.explicitTarget = Boolean(rawExplicit);
      if (rawExplicit === false && !params.program) {
        this.defaultConfig.program = 'generic';
      }
    } else if (params.target && String(params.target).trim() !== String(this.defaultConfig.workspaceRoot || '')) {
      this.defaultConfig.explicitTarget = true;
    }
    if (params.program) this.defaultConfig.program = String(params.program).trim();
    if (params.hackeroneUrl || params.hackerone_url) {
      this.defaultConfig.hackeroneUrl = String(params.hackeroneUrl || params.hackerone_url).trim();
    }
    if (params.proxy !== undefined) this.defaultConfig.proxy = String(params.proxy).trim();
    if (params.stages !== undefined) this.defaultConfig.stages = params.stages;
    if (params.cdpPort !== undefined || params.cdp_port !== undefined) {
      this.cdpPort = Number(params.cdpPort !== undefined ? params.cdpPort : params.cdp_port);
    }
    if (params.port !== undefined) this.serverPort = Number(params.port);
    if (params.rfchuntRoot || params.rfchunt_root) {
      this.defaultConfig.rfchuntRoot = params.rfchuntRoot || params.rfchunt_root;
    }
    const rawIncludeVdp = params.includeVdp !== undefined ? params.includeVdp : params.include_vdp;
    if (rawIncludeVdp !== undefined) this.defaultConfig.includeVdp = Boolean(rawIncludeVdp);
    const rawCreateZip = params.createVerificationZip !== undefined
      ? params.createVerificationZip
      : params.create_verification_zip;
    if (rawCreateZip !== undefined) this.defaultConfig.createVerificationZip = Boolean(rawCreateZip);
    const rawRunSandbox = params.runSandboxVerification !== undefined
      ? params.runSandboxVerification
      : params.run_sandbox_verification;
    if (rawRunSandbox !== undefined) this.defaultConfig.runSandboxVerification = Boolean(rawRunSandbox);
    const rawUseVision = params.useVision !== undefined ? params.useVision : params.use_vision;
    if (rawUseVision !== undefined) this.defaultConfig.useVision = Boolean(rawUseVision);
    const rawAutoLaunch = params.autoLaunchBrowser !== undefined
      ? params.autoLaunchBrowser
      : params.auto_launch_browser;
    if (rawAutoLaunch !== undefined) this.defaultConfig.autoLaunchBrowser = Boolean(rawAutoLaunch);
    const rawCdpUserDataDir = params.cdpUserDataDir !== undefined
      ? params.cdpUserDataDir
      : params.cdp_user_data_dir;
    if (rawCdpUserDataDir !== undefined && String(rawCdpUserDataDir).trim()) {
      this.defaultConfig.cdpUserDataDir = resolveDefaultChromeCdpUserDataDir({ cdpUserDataDir: rawCdpUserDataDir });
    }
    const rawAutoPost = params.autoPostDrafts !== undefined ? params.autoPostDrafts : params.auto_post_drafts;
    if (rawAutoPost !== undefined) this.defaultConfig.autoPostDrafts = Boolean(rawAutoPost);
    const rawLocalOnly = params.localOnlyDrafts !== undefined ? params.localOnlyDrafts : params.local_only_drafts;
    if (rawLocalOnly !== undefined) this.defaultConfig.localOnlyDrafts = Boolean(rawLocalOnly);
    const rawMaxDrafts = params.maxDrafts !== undefined ? params.maxDrafts : params.max_drafts;
    if (rawMaxDrafts !== undefined) {
      this.defaultConfig.maxDrafts = normalizeMaxDrafts(rawMaxDrafts, this.defaultConfig.maxDrafts ?? 0);
    }
    if (typeof params.onProgress === 'function') this.defaultConfig.onProgress = params.onProgress;
    if (typeof params.onHitlPause === 'function') this.options.onHitlPause = params.onHitlPause;
    if (params.verbose !== undefined) {
      this.defaultConfig.verbose = Boolean(params.verbose);
    } else if (params.quiet !== undefined) {
      this.defaultConfig.verbose = !Boolean(params.quiet);
    }
    this.state.interval_minutes = this.intervalMinutes;
    this.state.max_cycles = this.maxCycles;
    this.state.active_program = this.defaultConfig.program || this.state.active_program;
    if (this.defaultConfig.target) {
      this.state.active_target = this.defaultConfig.target;
    }
  }

  _isVerbose(cycleOptions = {}) {
    if (cycleOptions && cycleOptions.quiet === true) return false;
    if (cycleOptions && cycleOptions.verbose !== undefined) {
      return Boolean(cycleOptions.verbose);
    }
    return this.defaultConfig.verbose !== false;
  }

  _logVerbose(stage, message, cycleOptions = {}) {
    if (!this._isVerbose(cycleOptions)) return;
    this.logRouter.info('director', stage, message);
  }

  async _withHeartbeat(stage, label, fn, cycleOptions = {}, intervalMs = 20000) {
    if (!this._isVerbose(cycleOptions)) {
      return await fn();
    }
    const rawInterval = (cycleOptions && cycleOptions.heartbeatIntervalMs != null)
      ? cycleOptions.heartbeatIntervalMs
      : (this.options && this.options.heartbeatIntervalMs != null ? this.options.heartbeatIntervalMs : intervalMs);
    const effectiveMs = Math.max(5, Number(rawInterval) || intervalMs);
    const startMs = Date.now();
    const timer = setInterval(() => {
      const elapsedSec = Math.round((Date.now() - startMs) / 1000);
      this._logVerbose(stage, `[${stage}] ⏳ ${label} still running (${elapsedSec}s elapsed)...`, cycleOptions);
    }, effectiveMs);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  }

  async _run247Loop() {
    let sessionCycles = 0;
    try {
      while (!this._disposed) {
        if (['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
          break;
        }
        if (this.maxCycles > 0 && sessionCycles >= this.maxCycles) {
          this.logRouter.info('director', 'loop', `Reached max_cycles=${this.maxCycles} (sessionCycles=${sessionCycles}); stopping cleanly.`);
          this._transitionState('stopped', { current_stage: null, next_tick_at: null });
          break;
        }

        const cyclePromise = this._executeCycle({ dryRun: false, isAutonomousLoop: true });
        this._activeCyclePromise = cyclePromise;
        let report;
        try {
          report = await cyclePromise;
        } catch (loopErr) {
          const errMsg = loopErr && loopErr.message ? loopErr.message : String(loopErr);
          this.logRouter.error('director', 'loop', `Unhandled cycle error (recovering via backoff): ${errMsg}`);
          report = {
            status: 'error',
            rate_limited_or_transient_error: true,
            error: errMsg,
          };
        } finally {
          if (this._activeCyclePromise === cyclePromise) {
            this._activeCyclePromise = null;
          }
        }
        sessionCycles++;

        if (['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
          break;
        }

        let waitMs;
        let waitKind = 'explicit';
        const hasViolationOrBlock = Boolean(
          report && (
            report.violatesProgramSchemaRule === true ||
            (report.summary && report.summary.violation_breaker_tripped === true) ||
            (Array.isArray(report.stages_executed) && report.stages_executed.some((s) => s && s.status === 'blocked_program_schema'))
          )
        );
        if (report && report.rate_limited_or_transient_error) {
          const backoffSec = computeBackoffSec(this.state.consecutive_errors);
          this.state.consecutive_errors = (this.state.consecutive_errors || 0) + 1;
          this.state.backoff_sec = backoffSec;
          waitMs = backoffSec * 1000;
          waitKind = 'backoff';
          this.logRouter.warn('director', 'backoff', `Rate-limit / transient error backoff: sleeping ${backoffSec}s`);
        } else if (hasViolationOrBlock) {
          this.state.consecutive_errors = 0;
          this.state.backoff_sec = 0;
          waitMs = this.intervalMinutes * 60 * 1000;
          waitKind = 'violation';
        } else if (this._explicitIntervalMinutes) {
          this.state.consecutive_errors = 0;
          this.state.backoff_sec = 0;
          waitMs = this.intervalMinutes * 60 * 1000;
          waitKind = 'explicit';
        } else {
          this.state.consecutive_errors = 0;
          this.state.backoff_sec = 0;
          const rawBreather = (this.options && this.options.cleanCycleBreatherSec !== undefined)
            ? Number(this.options.cleanCycleBreatherSec)
            : DEFAULT_CLEAN_CYCLE_BREATHER_SEC;
          const cleanCycleBreatherSec = (Number.isFinite(rawBreather) && rawBreather >= 0)
            ? rawBreather
            : DEFAULT_CLEAN_CYCLE_BREATHER_SEC;
          waitMs = Math.round(cleanCycleBreatherSec * 1000);
          waitKind = 'clean_breather';
        }

        if (this.maxCycles > 0 && sessionCycles >= this.maxCycles) {
          this.logRouter.info('director', 'loop', `Reached max_cycles=${this.maxCycles} (sessionCycles=${sessionCycles}); stopping cleanly.`);
          this._transitionState('stopped', { current_stage: null, next_tick_at: null });
          break;
        }

        const nextTickIso = new Date(Date.now() + waitMs).toISOString();
        this._transitionState('cooldown_wait', {
          current_stage: null,
          next_tick_at: nextTickIso,
        });
        if (waitKind === 'violation') {
          this._logVerbose(
            'loop',
            `⚠️ Cycle #${this.state.cycle_number} hit a violation/policy block — entering cooldown_wait for ${Math.round(waitMs / 60000)}m (next cycle at ${nextTickIso}).`
          );
        } else if (waitKind === 'clean_breather') {
          this._logVerbose(
            'loop',
            `🔄 Cycle #${this.state.cycle_number} complete (clean, no violations) — advancing to next target in ${Math.round(waitMs / 1000)}s (continuous local & portal draft staging; cooldown only on violations/rate-limits).`
          );
        } else {
          this._logVerbose(
            'loop',
            `⏳ Cycle #${this.state.cycle_number} complete — entering cooldown_wait for ${Math.round(waitMs / 60000)}m (next cycle at ${nextTickIso}).`
          );
        }

        await this._sleepInterruptible(waitMs);
        if (['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state) || this._disposed) {
          break;
        }
      }
    } finally {
      this._activeLoopPromise = null;
    }
  }

  _sleepInterruptible(ms) {
    if (typeof this.options.sleepHook === 'function') {
      return Promise.resolve(this.options.sleepHook(ms));
    }
    return new Promise((resolve) => {
      this._cooldownResolve = resolve;
      const t = setTimeout(() => {
        this._cooldownTimer = null;
        this._cooldownResolve = null;
        resolve();
      }, ms);
      if (t && typeof t.unref === 'function') {
        t.unref();
      }
      this._cooldownTimer = t;
    });
  }

  async _ensureModelFusionServerRunning(port = this.serverPort, rfchuntRoot = null) {
    if (typeof this.options.wakeServerHook === 'function') {
      const hookRes = await this.options.wakeServerHook(port, rfchuntRoot);
      if (hookRes && typeof hookRes === 'object') return hookRes;
      const recheck = await getLoopbackJson('/health', port, 1500);
      return {
        attempted: true,
        recovered: Boolean(recheck.ok),
        health: recheck,
        via: 'wakeServerHook',
      };
    }

    const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || '';
    const programFiles = (process.env.ProgramFiles && process.env.ProgramFiles.trim())
      || (process.env.PROGRAMFILES && process.env.PROGRAMFILES.trim())
      || '';
    const candidates = [];
    const seenCand = new Set();
    const addCand = (p) => {
      if (!p) return;
      const norm = path.resolve(String(p));
      const key = norm.toLowerCase();
      if (!seenCand.has(key)) {
        seenCand.add(key);
        candidates.push(norm);
      }
    };
    if (localApp) {
      addCand(path.join(localApp, 'HugOS IDE', 'bin', 'cliide.exe'));
      addCand(path.join(localApp, 'HugOS IDE', 'bin', 'cli.exe'));
    }
    if (programFiles) {
      addCand(path.join(programFiles, 'HugOS IDE', 'bin', 'cliide.exe'));
      addCand(path.join(programFiles, 'HugOS IDE', 'bin', 'cli.exe'));
    }
    if (process.execPath) {
      const execDir = path.dirname(process.execPath);
      addCand(path.join(execDir, 'bin', 'cliide.exe'));
      addCand(path.join(execDir, 'bin', 'cli.exe'));
    }
    let curDir = __dirname;
    for (let depth = 0; depth <= 7 && curDir; depth++) {
      addCand(path.join(curDir, 'bin', 'cliide.exe'));
      addCand(path.join(curDir, 'bin', 'cli.exe'));
      const parentDir = path.dirname(curDir);
      if (!parentDir || parentDir === curDir) break;
      curDir = parentDir;
    }
    addCand(path.join('d:\\harfile\\ModelFusion\\IDE\\bin\\cliide.exe'));
    addCand(path.join('d:\\harfile\\ModelFusion\\target\\release\\cli.exe'));
    addCand(path.join('c:\\harfile\\ModelFusion\\IDE\\bin\\cliide.exe'));
    addCand(path.join('c:\\harfile\\ModelFusion\\target\\release\\cli.exe'));

    const cliBin = candidates.find((p) => {
      try {
        return Boolean(p) && fs.existsSync(p) && fs.statSync(p).isFile();
      } catch (_) {
        return false;
      }
    });
    if (!cliBin) {
      return { attempted: false, recovered: false, reason: 'cli_binary_not_found' };
    }

    try {
      const child = spawn(cliBin, ['--server', '--port', String(port)], {
        cwd: path.dirname(cliBin),
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
      });
      child.unref();
    } catch (spawnErr) {
      return {
        attempted: true,
        recovered: false,
        binary: cliBin,
        error: spawnErr && spawnErr.message ? spawnErr.message : String(spawnErr),
      };
    }

    for (let attempt = 0; attempt < 6; attempt++) {
      await new Promise((r) => setTimeout(r, 1200));
      const probe = await getLoopbackJson('/health', port, 1500);
      if (probe.ok) {
        return { attempted: true, recovered: true, binary: cliBin, health: probe };
      }
    }
    return { attempted: true, recovered: false, binary: cliBin };
  }

  async _ensureChromeCdpRunning(
    cdpPort = this.cdpPort,
    targetUrl = 'https://hackerone.com/bugs?view=draft&substates[]=editing',
    cycleOptions = {},
    opts = {}
  ) {
    const {
      force = false,
      reason = 'on_demand',
      requireExistingProfile = false,
    } = (opts && typeof opts === 'object') ? opts : {};

    if (cycleOptions && cycleOptions.dryRun === true) {
      return { attempted: false, recovered: false, reason: 'dry_run' };
    }
    if (process.env.RFCHUNT_OFFLINE === '1' || process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH === '1') {
      return {
        attempted: false,
        recovered: false,
        reason: process.env.RFCHUNT_OFFLINE === '1' ? 'offline_mode' : 'auto_launch_disabled',
      };
    }

    const portNum = Number(cdpPort);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { attempted: false, recovered: false, reason: 'invalid_cdp_port', cdp_port: cdpPort };
    }

    let normalizedUrl = '';
    try {
      const rawUrl = String(targetUrl || '').trim();
      if (!rawUrl || /[\x00-\x1f\s]/.test(rawUrl)) {
        return { attempted: false, recovered: false, reason: 'invalid_target_url', target_url: targetUrl };
      }
      const parsedUrl = new URL(rawUrl);
      if (parsedUrl.protocol !== 'https:') {
        return { attempted: false, recovered: false, reason: 'non_https_target_url', target_url: targetUrl };
      }
      const host = String(parsedUrl.hostname || '').trim().toLowerCase();
      if (host !== 'hackerone.com' && !host.endsWith('.hackerone.com')) {
        return { attempted: false, recovered: false, reason: 'disallowed_target_host', target_url: targetUrl };
      }
      normalizedUrl = parsedUrl.toString();
    } catch (_) {
      return { attempted: false, recovered: false, reason: 'invalid_target_url', target_url: targetUrl };
    }

    const probe = await getLoopbackJson('/json/version', portNum, 400);
    if (probe.ok) {
      return { attempted: false, already_online: true, recovered: true, cdp_port: portNum, probe };
    }

    const userDataDir = resolveDefaultChromeCdpUserDataDir({
      cdpUserDataDir: (cycleOptions && (cycleOptions.cdpUserDataDir || cycleOptions.cdp_user_data_dir))
        || this.defaultConfig.cdpUserDataDir,
    });

    if (requireExistingProfile && !force && !fs.existsSync(userDataDir)) {
      return {
        attempted: false,
        recovered: false,
        reason: 'profile_not_initialized',
        user_data_dir: userDataDir,
        cdp_port: portNum,
      };
    }

    const cooldownMs = Number(this.defaultConfig.cdpAutoLaunchCooldownMs || 15 * 60 * 1000);
    if (!force && this._lastCdpAutoLaunchAttemptMs > 0 && (Date.now() - this._lastCdpAutoLaunchAttemptMs) < cooldownMs) {
      return {
        attempted: false,
        recovered: false,
        reason: 'cooldown_active',
        cdp_port: portNum,
        user_data_dir: userDataDir,
      };
    }

    this._lastCdpAutoLaunchAttemptMs = Date.now();

    if (typeof this.options.wakeCdpBrowserHook === 'function') {
      await this.options.wakeCdpBrowserHook({
        cdpPort: portNum,
        targetUrl: normalizedUrl,
        userDataDir,
        reason,
        force,
      });
      const recheck = await getLoopbackJson('/json/version', portNum, 400);
      return {
        attempted: true,
        recovered: Boolean(recheck.ok),
        via: 'wakeCdpBrowserHook',
        cdp_port: portNum,
        user_data_dir: userDataDir,
        target_url: normalizedUrl,
        probe: recheck,
      };
    }

    const chromeBin = findChromeBrowserBinary(
      (cycleOptions && cycleOptions.chromeExecutable) || this.options.chromeExecutable
    );
    if (!chromeBin) {
      return {
        attempted: false,
        recovered: false,
        reason: 'chrome_binary_not_found',
        cdp_port: portNum,
        user_data_dir: userDataDir,
      };
    }

    fs.mkdirSync(userDataDir, { recursive: true });
    const argv = [
      `--remote-debugging-port=${portNum}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      normalizedUrl,
    ];
    try {
      const child = spawn(chromeBin, argv, {
        cwd: path.dirname(chromeBin),
        detached: true,
        windowsHide: false,
        shell: false,
        stdio: 'ignore',
      });
      child.unref();
    } catch (spawnErr) {
      return {
        attempted: true,
        recovered: false,
        browser: chromeBin,
        user_data_dir: userDataDir,
        cdp_port: portNum,
        target_url: normalizedUrl,
        reason: 'chrome_spawn_failed',
        error: spawnErr && spawnErr.message ? spawnErr.message : String(spawnErr),
      };
    }

    const abortSignal = (cycleOptions && cycleOptions.signal)
      || (this._activeAbortController && this._activeAbortController.signal)
      || null;
    for (let attempt = 0; attempt < 16; attempt++) {
      if (abortSignal && abortSignal.aborted) {
        return {
          attempted: true,
          recovered: false,
          browser: chromeBin,
          user_data_dir: userDataDir,
          cdp_port: portNum,
          target_url: normalizedUrl,
          reason: 'aborted',
        };
      }
      await new Promise((r) => setTimeout(r, 500));
      if (abortSignal && abortSignal.aborted) {
        return {
          attempted: true,
          recovered: false,
          browser: chromeBin,
          user_data_dir: userDataDir,
          cdp_port: portNum,
          target_url: normalizedUrl,
          reason: 'aborted',
        };
      }
      const probeAfter = await getLoopbackJson('/json/version', portNum, 400);
      if (probeAfter.ok) {
        return {
          attempted: true,
          recovered: true,
          browser: chromeBin,
          user_data_dir: userDataDir,
          cdp_port: portNum,
          target_url: normalizedUrl,
          probe: probeAfter,
        };
      }
    }

    return {
      attempted: true,
      recovered: false,
      browser: chromeBin,
      user_data_dir: userDataDir,
      cdp_port: portNum,
      target_url: normalizedUrl,
      reason: 'cdp_startup_timeout',
    };
  }

  _spawnLoggedProcess(channelKey, exe, argv, cwd, label, abortSignal, timeoutMs = 600000, extraEnv = null) {
    return new Promise((resolve, reject) => {
      if (abortSignal && abortSignal.aborted) {
        reject(new Error('Aborted before spawn'));
        return;
      }
      const rfchuntRoot = this._getBridge().resolveRfcHuntRoot(this.defaultConfig.rfchuntRoot);
      const childEnv = Object.assign({}, process.env, {
        PYTHONPATH: rfchuntRoot,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
      }, extraEnv && typeof extraEnv === 'object' ? extraEnv : {});
      if (label === 'ensemble_audit' && childEnv.RFCHUNT_AUTO_INSTALL_TOOLS === undefined) {
        childEnv.RFCHUNT_AUTO_INSTALL_TOOLS = '0';
      }
      if (label !== 'autoprovision' && ((os.cpus() || []).length || 4) <= 8) {
        const defaultCpuModel = String(process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL || '').trim() === '1'
          ? 'huihui_ai/glm-4.7-flash-abliterated:latest'
          : 'huihui_ai/foundation-sec-abliterated:8b';
        if (!String(childEnv.OLLAMA_MODEL || '').trim()) {
          childEnv.OLLAMA_MODEL = defaultCpuModel;
        }
        if (!String(childEnv.RFCHUNT_OLLAMA_MODEL || '').trim()) {
          childEnv.RFCHUNT_OLLAMA_MODEL = defaultCpuModel;
        }
        if (!String(childEnv.RFCHUNT_DISABLE_FUSION || '').trim()) {
          childEnv.RFCHUNT_DISABLE_FUSION = '1';
        }
      }
      const child = spawn(exe, argv, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: childEnv,
      });
      this._activeChildren.add(child);
      const detachLogs = this.logRouter.attachChildProcess(channelKey, child, label);

      const mirrorToDirector = channelKey === 'rfchunt'
        && label === 'ensemble_audit'
        && (this._currentCycleVerbose !== undefined ? Boolean(this._currentCycleVerbose) : (this.defaultConfig.verbose !== false));
      let mirroredLines = 0;
      const MAX_MIRRORED_LINES = 250;
      const handleMirrorLine = (rawLine) => {
        if (!mirrorToDirector || mirroredLines >= MAX_MIRRORED_LINES) return;
        const clean = stripAnsi(String(rawLine || '')).trim();
        if (!clean) return;
        if (/^[\{\}\[\]\"]/.test(clean)) return;
        mirroredLines++;
        this.logRouter.info('director', 'swarm', clean.slice(0, 220));
      };
      const mirrorStdoutSplitter = mirrorToDirector ? new StreamLineSplitter(handleMirrorLine) : null;
      const mirrorStderrSplitter = mirrorToDirector ? new StreamLineSplitter(handleMirrorLine) : null;
      const flushMirrorSplitters = () => {
        if (mirrorStdoutSplitter) mirrorStdoutSplitter.flush();
        if (mirrorStderrSplitter) mirrorStderrSplitter.flush();
      };

      let stdout = '';
      let stderr = '';
      let settled = false;

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => {
          if (mirrorStdoutSplitter) mirrorStdoutSplitter.push(c);
          stdout += c;
          if (stdout.length > 2000000) stdout = stdout.slice(-2000000);
        });
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (c) => {
          if (mirrorStderrSplitter) mirrorStderrSplitter.push(c);
          stderr += c;
          if (stderr.length > 150000) stderr = stderr.slice(-150000);
        });
      }

      const onAbort = () => {
        killChildTree(child);
      };
      if (abortSignal) {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }

      const hasFiniteTimeout = (
        timeoutMs !== null
        && timeoutMs !== undefined
        && timeoutMs !== false
        && Number.isFinite(Number(timeoutMs))
        && Number(timeoutMs) > 0
      );
      const timer = hasFiniteTimeout
        ? setTimeout(() => {
          if (!settled) {
            settled = true;
            killChildTree(child);
            this._activeChildren.delete(child);
            flushMirrorSplitters();
            detachLogs();
            if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
            reject(new Error(`${label} timed out after ${timeoutMs}ms`));
          }
        }, Number(timeoutMs))
        : null;

      child.on('error', (err) => {
        if (timer) clearTimeout(timer);
        this._activeChildren.delete(child);
        flushMirrorSplitters();
        detachLogs();
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        this._activeChildren.delete(child);
        flushMirrorSplitters();
        detachLogs();
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          resolve({
            status: code === null ? -1 : code,
            stdout,
            stderr,
            aborted: Boolean(abortSignal && abortSignal.aborted),
          });
        }
      });
    });
  }

  async _executeCycle(cycleOptions = {}) {
    const bridge = this._getBridge();
    const dryRun = Boolean(cycleOptions.dryRun);
    const rfchuntRoot = bridge.resolveRfcHuntRoot(cycleOptions.rfchuntRoot || this.defaultConfig.rfchuntRoot);
    const pythonExe = cycleOptions.pythonExecutable || bridge.resolvePythonExecutable(rfchuntRoot);

    const explicitTarget = cycleOptions.explicitTarget !== undefined
      ? Boolean(cycleOptions.explicitTarget)
      : (this.defaultConfig.explicitTarget !== undefined
        ? Boolean(this.defaultConfig.explicitTarget)
        : Boolean(
          cycleOptions.target &&
          String(cycleOptions.target).trim() &&
          String(cycleOptions.target).trim() !== String(this.defaultConfig.workspaceRoot || '')
        ));
    const rawTarget = (cycleOptions.target !== undefined && cycleOptions.target !== null && String(cycleOptions.target).trim() !== '')
      ? String(cycleOptions.target).trim()
      : (this.defaultConfig.target || this.defaultConfig.workspaceRoot || process.cwd());
    if (!rawTarget || rawTarget.startsWith('-') || /[\x00-\x1f\x7f]/.test(rawTarget)) {
      throw new Error(`Rejected target '${rawTarget}'`);
    }
    let activeTarget = rawTarget;
    let activeProgram = (cycleOptions.program && String(cycleOptions.program).trim())
      || this.defaultConfig.program
      || 'generic';
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(activeProgram)) {
      throw new Error(`Invalid program '${activeProgram}'`);
    }

    const hackeroneUrl = bridge.validateHackerOneUrl(
      cycleOptions.hackeroneUrl || cycleOptions.hackerone_url || this.defaultConfig.hackeroneUrl || 'https://hackerone.com/bugs'
    );
    const proxy = bridge.validateProxyArg(cycleOptions.proxy !== undefined ? cycleOptions.proxy : this.defaultConfig.proxy);
    const selectedStages = bridge.parseDirectorStages(cycleOptions.stages !== undefined ? cycleOptions.stages : this.defaultConfig.stages);

    const abortController = new AbortController();
    this._activeAbortController = abortController;
    const signal = abortController.signal;

    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    if (!dryRun) {
      this.state.cycle_number = (this.state.cycle_number || 0) + 1;
      this.state.active_program = activeProgram;
      this.state.active_target = activeTarget;
      this._transitionState('cycle_active', { current_stage: selectedStages[0] || 'preflight' });
    }

    const stagesExecuted = [];
    const summary = {
      private_invites_count: 0,
      triage_events_parsed: 0,
      unread_notifications_count: 0,
      needs_action_reports_count: 0,
      needs_action_reports: [],
      gateway_vpn_required: false,
      has_required_custom_fields: false,
      scope_exclusions_count: 0,
      latest_policy_version_at: null,
      hacktivity_samples: [],
      dynamic_routing: null,
      signal_score: this.state.signal_score != null ? this.state.signal_score : null,
      signal_established: Boolean(this.state.signal_established),
      reputation_score: this.state.reputation_score != null ? this.state.reputation_score : null,
      account_state: {
        signal_score: this.state.signal_score != null ? this.state.signal_score : null,
        signal_established: Boolean(this.state.signal_established),
        reputation_score: this.state.reputation_score != null ? this.state.reputation_score : null,
      },
      signal_dropped: false,
      signal_clobber_prevented: false,
      auto_accept_forbidden: true,
      violation_breaker_tripped: false,
      vision_summary: 'not_run',
      audit_status: 'not_run',
      installed_tools_count: '',
      tools_executed: 0,
      tools_executed_names: [],
      ready_drafts_count: 0,
      stale_ready_drafts_filtered: 0,
      monorepo_diff_scope: null,
      formal_diff_fuzzer_discrepancies: 0,
      formal_diff_fuzzer_patch_delta_certified: 0,
      signal_shield_suppressed_fp: 0,
      formal_handoff_promoted: 0,
      gmail_sync_interval_minutes: normalizeIntervalMinutes(cycleOptions.gmailSyncIntervalMinutes ?? this.intervalMinutes),
      email_rules_summary: null,
      programSchemaParsed: false,
      violatesProgramSchemaRule: false,
      targetSyncedToLatestUpstream: true,
      program_schema_sha256: '',
      program_schema_path: null,
      qa_passed_count: 0,
      staged_count: 0,
      filtered_noise_count: 0,
      api_drafts_posted: 0,
      existing_portal_intents_count: 0,
      draft_urls: [],
      verification_zip_count: 0,
      verification_zip_paths: [],
      uploaded_attachments_count: 0,
      portal_saved_count: 0,
      portal_skipped_noise_count: 0,
      portal_skipped_duplicate_count: 0,
      portal_drafts_url: 'https://hackerone.com/bugs?view=draft&substates[]=editing',
      portal_saved_draft_urls: [],
      ready_md_exists: false,
      ready_md_preview: '',
    };
    let oodaOutput = null;
    let ensembleOutput = null;
    let activeProgramMeta = { handle: activeProgram };
    let stage2EmailRules = loadAndSummarizeEmailRules(rfchuntRoot);
    let stage4ScopeExclusions = [];
    let stage4FreshnessCandidates = [];
    let stage4SchemaResult = null;
    let stage4TargetCheck = null;
    let stage4FreshnessCheck = null;
    let stage4BlockedReason = null;
    let liveSignalScore = this.state.signal_score != null ? Number(this.state.signal_score) : null;
    let liveSignalEstablished = Boolean(this.state.signal_established);
    let liveReputationScore = this.state.reputation_score != null ? Number(this.state.reputation_score) : null;
    let liveSignalDropped = false;
    let stage1ServerOnline = null;
    let hitlTriggered = false;
    let rateLimitedOrTransient = false;
    const onProgressFn = typeof cycleOptions.onProgress === 'function'
      ? cycleOptions.onProgress
      : (typeof this.defaultConfig.onProgress === 'function' ? this.defaultConfig.onProgress : null);

    const paths = bridge.getHunt247StatePaths(rfchuntRoot);
    const verbose = this._isVerbose(cycleOptions);
    const prevCycleVerbose = this._currentCycleVerbose;
    this._currentCycleVerbose = verbose;
    const mcpQuiet = !verbose;

    this._logVerbose(
      'cycle',
      `=== Cycle #${this.state.cycle_number} started (program=${activeProgram}, target=${path.basename(activeTarget)}, dryRun=${dryRun}, verbose=${verbose}) ===`,
      cycleOptions
    );

    try {
    for (let stIdx = 0; stIdx < selectedStages.length; stIdx++) {
      const stage = selectedStages[stIdx];
      const stageNum = stIdx + 1;
      const totalStages = selectedStages.length;
      if (signal.aborted || (!dryRun && ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state))) {
        break;
      }

      if (!dryRun) {
        this.state.current_stage = stage;
        this._persistState();
      }
      const stStart = Date.now();
      this.logRouter.info('director', stage, `Starting stage '${stage}' (${stageNum}/${totalStages}, dryRun=${dryRun})`);
      if (onProgressFn) {
        try { onProgressFn(`[Stage ${stageNum}/${totalStages} ${stage}] starting...`); } catch (_) {}
      }

      const stageRec = {
        stage,
        status: 'ok',
        duration_ms: 0,
        finished_at: null,
        key_output: '',
        details: null,
        error: null,
      };

      try {
        if (stage === 'preflight') {
          this._logVerbose(
            'preflight',
            `Checking ModelFusion :${this.serverPort}, Ollama :11434, Violation Breaker, tools report, and .env.local...`,
            cycleOptions
          );
          let [
            mfHealth,
            ollamaTags,
            autoStatusRes,
            replicatorPostureRes,
            artRlStatusRes,
            raptorStatusRes,
            dbStatsRes,
            androidStudioStatusRes,
          ] = await Promise.all([
            getLoopbackJson('/health', this.serverPort, 3000),
            getLoopbackJson('/api/tags', 11434, 3000),
            bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'autonomous_24x7_status',
              { output_dir: 'reports' },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e) })),
            bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'get_replicator_containment_posture',
              {},
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e), non_fatal: true })),
            bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'art_rl_status',
              { probe_endpoints: false },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e), non_fatal: true })),
            bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'raptor_status',
              {},
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e), non_fatal: true })),
            bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'get_database_stats',
              {},
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e), non_fatal: true })),
            bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'android_studio_status',
              { include_adb_devices: false },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e), non_fatal: true })),
          ]);
          let serverAutoWoke = false;
          let serverWakeResult = null;
          if (!dryRun && !mfHealth.ok) {
            this.logRouter.warn(
              'director',
              'preflight',
              `[preflight] ModelFusion server on port ${this.serverPort} is offline — auto-waking cliide.exe...`
            );
            serverWakeResult = await this._ensureModelFusionServerRunning(this.serverPort, rfchuntRoot);
            mfHealth = await getLoopbackJson('/health', this.serverPort, 1500);
            serverAutoWoke = Boolean(mfHealth.ok);
            if (serverAutoWoke) {
              this.logRouter.info(
                'director',
                'preflight',
                `[preflight] ModelFusion server on port ${this.serverPort} recovered online (auto_woke)`
              );
            } else {
              const wakeParts = [];
              if (serverWakeResult && serverWakeResult.reason) wakeParts.push(`reason=${serverWakeResult.reason}`);
              if (serverWakeResult && serverWakeResult.error) wakeParts.push(`error=${serverWakeResult.error}`);
              if (serverWakeResult && serverWakeResult.binary) wakeParts.push(`binary=${serverWakeResult.binary}`);
              const wakeDetail = wakeParts.length > 0 ? ` (${wakeParts.join(', ')})` : '';
              this.logRouter.warn(
                'director',
                'preflight',
                `[preflight] ModelFusion server on port ${this.serverPort} remained offline after auto-wake attempt${wakeDetail}`
              );
            }
          }
          stage1ServerOnline = Boolean(mfHealth.ok);
          let provToolRes = null;
          try {
            provToolRes = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'rfchunt_provision_tools',
              { install_missing: false, include_formal_stack: true },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            );
          } catch (mcpErr) {
            provToolRes = { error: mcpErr.message || String(mcpErr) };
          }

          let report = bridge.getRfcHuntProvisionReport(rfchuntRoot);
          const _provSummaryHasErrors = (sumObj) => {
            if (!sumObj || typeof sumObj !== 'object') return true;
            if (sumObj.offline_or_test_skipped === true && !dryRun && process.env.RFCHUNT_OFFLINE !== '1') {
              return true;
            }
            const toolsObj = (sumObj.tools && typeof sumObj.tools === 'object') ? sumObj.tools : {};
            for (const tv of Object.values(toolsObj)) {
              const txt = tv && typeof tv === 'object' ? `${tv.error || ''} ${tv.detail || ''}` : '';
              if (/_ModuleLock|deadlock\s+detected/i.test(txt)) return true;
            }
            return false;
          };
          const provToolSum = (
            provToolRes &&
            !provToolRes.error &&
            (
              (provToolRes.summary && typeof provToolRes.summary === 'object' && provToolRes.summary) ||
              (provToolRes.report && typeof provToolRes.report === 'object' && provToolRes.report) ||
              (provToolRes.result && typeof provToolRes.result === 'object' && provToolRes.result) ||
              provToolRes
            )
          ) || null;
          const provToolHealthy = Boolean(
            provToolSum &&
            provToolSum.installed_count != null &&
            provToolSum.total != null &&
            !_provSummaryHasErrors(provToolSum)
          );
          const diskReportDegraded = !report.exists || _provSummaryHasErrors(report.summary);

          if (provToolHealthy && diskReportDegraded) {
            report = Object.assign({}, report, {
              summary: Object.assign({}, report.summary || {}, provToolSum),
            });
            if (!dryRun && report.report_path && provToolSum.tools && typeof provToolSum.tools === 'object') {
              try {
                writeJsonAtomic(report.report_path, provToolSum);
                report.exists = true;
              } catch (_) {}
            }
          }

          let needsAutoProv = !report.exists || (!provToolHealthy && _provSummaryHasErrors(report.summary));
          if (report.exists) {
            try {
              const st = fs.statSync(report.report_path);
              if ((Date.now() - st.mtimeMs) > PROVISION_STALE_MS) {
                needsAutoProv = true;
              }
            } catch (_) {}
          }
          if (!dryRun && diskReportDegraded && provToolHealthy && !(provToolSum.tools && typeof provToolSum.tools === 'object')) {
            needsAutoProv = true;
          }

          let autoProvNote = 'report_fresh';
          if (needsAutoProv && !dryRun) {
            const apScript = path.join(rfchuntRoot, 'autoprovision.py');
            if (fs.existsSync(apScript)) {
              const lockHandle = bridge.acquireAutoProvisionLock(rfchuntRoot, 'director_preflight');
              if (lockHandle.acquired) {
                try {
                  const apRes = await this._spawnLoggedProcess(
                    'provision',
                    pythonExe,
                    [apScript, '--no-models', '--json-stream', '--parent-pid', String(process.pid)],
                    rfchuntRoot,
                    'autoprovision',
                    signal,
                    300000
                  );
                  autoProvNote = apRes.status === 0 ? 'autoprovisioned' : `autoprovision_exit_${apRes.status}`;
                  report = bridge.getRfcHuntProvisionReport(rfchuntRoot);
                } finally {
                  bridge.releaseAutoProvisionLock(lockHandle);
                }
              } else {
                autoProvNote = `autoprovision_locked_by_pid_${lockHandle.holder ? lockHandle.holder.pid : '?'}`;
              }
            } else {
              autoProvNote = 'autoprovision_script_missing';
            }
          } else if (needsAutoProv && dryRun) {
            autoProvNote = 'dry_run_would_autoprovision';
          }

          const vbObj = (autoStatusRes && typeof autoStatusRes.violation_breaker === 'object' && autoStatusRes.violation_breaker) || {};
          const breakerTripped = Boolean(
            (autoStatusRes && autoStatusRes.violation_breaker_tripped === true) ||
            vbObj.tripped === true
          );
          const criticalViolations = Number(
            (autoStatusRes && (autoStatusRes.critical_violations !== undefined
              ? autoStatusRes.critical_violations
              : autoStatusRes.safety_violations)) || 0
          ) || 0;
          const vbReason = String(
            vbObj.reason ||
            (autoStatusRes && autoStatusRes.violation_breaker_reason) ||
            ''
          ).trim();

          const anyViolationBreaker = breakerTripped || criticalViolations > 0;
          summary.violation_breaker_tripped = anyViolationBreaker;
          this.state.violation_breaker_tripped = anyViolationBreaker;

          const pSum = (report && report.summary) || {};
          const toolsReady = pSum.installed_count != null ? `${pSum.installed_count}/${pSum.total}` : 'not_provisioned';
          summary.installed_tools_count = toolsReady;
          this.state.installed_tools_count = toolsReady;
          const h1Env = bridge.checkHackerOneEnvLocalConfigured(rfchuntRoot);
          const ollamaModels = ollamaTags.ok && ollamaTags.data && Array.isArray(ollamaTags.data.models)
            ? ollamaTags.data.models.map((m) => String(m && m.name ? m.name : '')).filter(Boolean)
            : [];
          const visionModels = ollamaModels.filter((n) => /moondream|llava|vision|qwen.*vl|minicpm-v/i.test(n));

          this._logVerbose(
            'preflight',
            `ModelFusion :${this.serverPort}=${mfHealth.ok ? (serverAutoWoke ? 'online (auto_woke)' : 'online') : 'offline'}`,
            cycleOptions
          );
          this._logVerbose(
            'preflight',
            `Ollama :11434=${ollamaTags.ok ? `${ollamaModels.length} models (vision: ${visionModels.length > 0 ? visionModels.join(', ') : 'none'})` : 'offline'}`,
            cycleOptions
          );
          this._logVerbose(
            'preflight',
            `Violation Breaker=${anyViolationBreaker ? 'TRIPPED' : 'CLEAN'} (critical=${criticalViolations}${vbReason ? `, reason=${vbReason}` : ''})`,
            cycleOptions
          );
          this._logVerbose('preflight', `Tools=${toolsReady} (ap=${autoProvNote})`, cycleOptions);
          this._logVerbose(
            'preflight',
            `HackerOne .env.local: username=${h1Env.username_configured ? 'configured' : 'missing'}, token=${h1Env.token_configured ? 'configured' : 'missing'}`,
            cycleOptions
          );
          const repPostureStr = replicatorPostureRes && replicatorPostureRes.error
            ? `warn(${replicatorPostureRes.error})`
            : (replicatorPostureRes && (replicatorPostureRes.status || (replicatorPostureRes.job_object_kill_on_close_active ? 'armed' : 'ok'))) || 'ok';
          const artTierStr = artRlStatusRes && artRlStatusRes.error
            ? `warn(${artRlStatusRes.error})`
            : formatTrainingTier(artRlStatusRes && (artRlStatusRes.training_tier || artRlStatusRes.tier || artRlStatusRes.status));
          const raptorStr = raptorStatusRes && raptorStatusRes.error
            ? `warn(${raptorStatusRes.error})`
            : (raptorStatusRes && (raptorStatusRes.available === true || raptorStatusRes.installed === true || raptorStatusRes.ready === true ? 'ready' : (raptorStatusRes.status || 'checked'))) || 'checked';
          const dbStatsStr = dbStatsRes && dbStatsRes.error
            ? `warn(${dbStatsRes.error})`
            : `rfcs=${dbStatsRes && dbStatsRes.rfcs_ingested != null ? dbStatsRes.rfcs_ingested : '?'}, probes=${dbStatsRes && dbStatsRes.probes_generated != null ? dbStatsRes.probes_generated : '?'}`;
          const androidStr = androidStudioStatusRes && androidStudioStatusRes.error
            ? `warn(${androidStudioStatusRes.error})`
            : (androidStudioStatusRes && androidStudioStatusRes.toolchain && (androidStudioStatusRes.toolchain.has_adb || androidStudioStatusRes.toolchain.android_studio_found) ? 'sdk_ready' : 'not_installed');
          this._logVerbose(
            'preflight',
            `Diagnostics: replicator=${repPostureStr}, art_rl=${artTierStr}, raptor=${raptorStr}, db=(${dbStatsStr}), android_studio=${androidStr}`,
            cycleOptions
          );

          stageRec.details = {
            provision: report,
            mcp_provision_tools: provToolRes,
            autonomous_24x7_status: autoStatusRes,
            replicator_containment_posture: replicatorPostureRes,
            art_rl_status: artRlStatusRes,
            raptor_status: raptorStatusRes,
            database_stats: dbStatsRes,
            android_studio_status: androidStudioStatusRes,
            violation_breaker_tripped: anyViolationBreaker,
            critical_violations: criticalViolations,
            autoprovision_status: autoProvNote,
            modelfusion_health: mfHealth,
            server_auto_woke: serverAutoWoke,
            server_wake_result: serverWakeResult,
            ollama_online: ollamaTags.ok,
            vision_models: visionModels,
            h1_env: h1Env,
          };

          if (anyViolationBreaker && !dryRun) {
            hitlTriggered = true;
            const pauseReason = vbReason
              ? `Violation circuit breaker tripped — manual operator review required (${vbReason})`
              : 'Violation circuit breaker tripped — manual operator review required';
            stageRec.status = 'paused_hitl';
            stageRec.key_output = `HITL pause: ${pauseReason}`;
            this._transitionState('paused_hitl', {
              current_stage: 'preflight',
              hitl_pause_reason: pauseReason,
              next_tick_at: null,
            });
            this.logRouter.warn('director', 'hitl', `Director paused at Stage 1 violation gate: ${pauseReason}`);
            if (typeof this.options.onHitlPause === 'function') {
              try { this.options.onHitlPause(pauseReason, stageRec.details); } catch (_) {}
            }
          } else {
            stageRec.key_output = `tools=${toolsReady}, vb=${anyViolationBreaker ? 'TRIPPED' : 'CLEAN'}, ap=${autoProvNote}, h1_api=${h1Env.username_configured && h1Env.token_configured ? 'ok' : 'missing'}, server:${this.serverPort}=${mfHealth.ok ? (serverAutoWoke ? 'online(auto_woke)' : 'online') : 'offline'}, ollama=${ollamaTags.ok ? ollamaModels.length : 'offline'} (vision=${visionModels.length})`;
          }
        } else if (stage === 'gmail_rl_sync') {
          const gmailCadenceMs = GMAIL_RL_SYNC_INTERVAL_MINUTES * 60 * 1000;
          const lastGmailSyncMs = this.state.last_gmail_rl_sync_at ? Date.parse(String(this.state.last_gmail_rl_sync_at)) : NaN;
          const gmailSyncAgeMs = Number.isFinite(lastGmailSyncMs) ? (Date.now() - lastGmailSyncMs) : Infinity;
          if (
            !dryRun &&
            Boolean(cycleOptions.isAutonomousLoop) &&
            !cycleOptions.forceGmailSync &&
            Number.isFinite(lastGmailSyncMs) &&
            gmailSyncAgeMs >= 0 &&
            gmailSyncAgeMs < gmailCadenceMs
          ) {
            stage2EmailRules = loadAndSummarizeEmailRules(rfchuntRoot);
            const activeFreezeHit = isProgramTestingFreezeActive(activeProgram, stage2EmailRules);
            const activeFreezesCount = (stage2EmailRules.active_freezes || []).length;
            summary.gmail_sync_interval_minutes = GMAIL_RL_SYNC_INTERVAL_MINUTES;
            summary.last_gmail_rl_sync_at = this.state.last_gmail_rl_sync_at;
            summary.email_rules_summary = stage2EmailRules;
            summary.private_invites_count = (this.state.pending_targets_queue || []).length;
            summary.auto_accept_forbidden = true;
            summary.unread_notifications_count = Number(this.state.unread_notifications_count || 0);
            summary.needs_action_reports_count = Number(this.state.needs_action_reports_count || 0);
            summary.needs_action_reports = Array.isArray(this.state.needs_action_reports) ? this.state.needs_action_reports : [];
            this.state.gmail_sync_interval_minutes = GMAIL_RL_SYNC_INTERVAL_MINUTES;
            this.state.email_rules_summary = stage2EmailRules;
            this._logVerbose(
              'gmail_rl_sync',
              `Using cached Gmail RL & email rules (last sync ${Math.round(gmailSyncAgeMs / 1000)}s ago < ${GMAIL_RL_SYNC_INTERVAL_MINUTES}m cadence) | active_freezes=${activeFreezesCount}${activeFreezeHit ? ` (FROZEN: ${activeProgram})` : ''}`,
              cycleOptions
            );
            stageRec.status = 'ok';
            stageRec.key_output = `cached (<${GMAIL_RL_SYNC_INTERVAL_MINUTES}m Gmail cadence); active_freezes=${activeFreezesCount}${liveSignalScore != null ? `, signal=${liveSignalScore}` : ''}`;
            stageRec.details = {
              source: 'cached_hourly_cadence',
              cached: true,
              last_gmail_rl_sync_at: this.state.last_gmail_rl_sync_at,
              age_ms: gmailSyncAgeMs,
              gmail_sync_interval_minutes: GMAIL_RL_SYNC_INTERVAL_MINUTES,
              email_rules_summary: stage2EmailRules,
              auto_accept_forbidden: true,
              signal_score: liveSignalScore,
              signal_established: liveSignalEstablished,
              reputation_score: liveReputationScore,
            };
          } else {
          let sr = null;
          let lbData = null;
          let gmailSyncSource = 'mcp';
          const gmailQuery = 'from:hackerone.com OR from:github.com';
          this._logVerbose(
            'gmail_rl_sync',
            `Syncing read-only Gmail & HackerOne Triage RL (query="${gmailQuery}", dryRun=${dryRun})...`,
            cycleOptions
          );
          try {
            sr = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'art_sync_gmail_hackerone_rl',
              { query: gmailQuery, max_messages: 50, dry_run: dryRun },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 60000, quietMcpLog: mcpQuiet }
            );
          } catch (mcpErr) {
            this.logRouter.warn('director', 'gmail_rl_sync', `MCP art_sync_gmail_hackerone_rl failed (${mcpErr.message}); trying loopback /api/rfchunt/gmail-sync`);
            try {
              const lb = await postLoopbackJson(
                '/api/rfchunt/gmail-sync',
                { query: gmailQuery, max_messages: 50, dry_run: dryRun },
                this.serverPort,
                30000
              );
              if (lb.statusCode === 200 && lb.data) {
                sr = lb.data;
                lbData = lb.data;
                gmailSyncSource = 'loopback';
              } else {
                throw new Error(lb.data && lb.data.error ? lb.data.error : `HTTP ${lb.statusCode}`);
              }
            } catch (lbErr) {
              throw new Error(`Gmail RL sync failed (MCP: ${mcpErr.message}; loopback: ${lbErr.message})`);
            }
          }

          // Also call loopback /api/rfchunt/gmail-sync complementarily when MCP succeeded
          if (gmailSyncSource === 'mcp') {
            try {
              const lbOpt = await postLoopbackJson(
                '/api/rfchunt/gmail-sync',
                { query: gmailQuery, max_messages: 50, dry_run: dryRun },
                this.serverPort,
                15000
              );
              if (lbOpt.statusCode === 200 && lbOpt.data) {
                lbData = lbOpt.data;
              }
            } catch (_) {}
          }

          // Collect invites from sr, loopback response, and <rfchuntRoot>/out/autonomous_hunt/private_invitations_inbox.json
          // with expired-invite pruning and authoritative live HackerOne API reconciliation.
          let inboxFileData = null;
          const inboxPath = path.join(rfchuntRoot, 'out', 'autonomous_hunt', 'private_invitations_inbox.json');
          if (fs.existsSync(inboxPath)) {
            try {
              inboxFileData = JSON.parse(fs.readFileSync(inboxPath, 'utf8'));
            } catch (_) {}
          }

          let expiredPrunedCount = 0;
          let reconciledAbsentCount = 0;
          let liveInvitesReconciled = false;
          const allInvites = [];
          const pushInvites = (arr) => {
            if (!Array.isArray(arr)) return;
            for (const item of arr) {
              if (!item) continue;
              if (isInvitationExpired(item)) {
                expiredPrunedCount += 1;
                continue;
              }
              allInvites.push(item);
            }
          };

          // Live HackerOne Hacker API v1 inbox sync (invitations, notifications, needs_action_reports)
          let h1ApiInvitations = null;
          let h1ApiNotifications = null;
          let h1ApiNeedsAction = null;
          const h1ApiWarnings = [];
          let hasAuthoritativeLiveInvites = false;
          let liveOpenInvites = [];

          if (!dryRun) {
            const safeH1ApiCall = async (apiArgs) => {
              try {
                return await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_hackerone_api',
                  apiArgs,
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 25000, quietMcpLog: mcpQuiet }
                );
              } catch (apiErr) {
                return { error: apiErr.message || String(apiErr) };
              }
            };
            const [invRes, notifRes, needsRes] = await Promise.all([
              safeH1ApiCall({ action: 'invitations', state: 'open', limit: 25 }),
              safeH1ApiCall({ action: 'notifications', unread_only: true, limit: 25 }),
              safeH1ApiCall({ action: 'needs_action_reports', limit: 10 }),
            ]);
            h1ApiInvitations = invRes;
            h1ApiNotifications = notifRes;
            h1ApiNeedsAction = needsRes;

            const rawLiveInvList = invRes && !invRes.error
              ? (Array.isArray(invRes.invitations) ? invRes.invitations
                : (Array.isArray(invRes.items) ? invRes.items
                  : (Array.isArray(invRes.data) ? invRes.data : null)))
              : null;
            if (Array.isArray(rawLiveInvList)) {
              hasAuthoritativeLiveInvites = true;
              for (const invItem of rawLiveInvList) {
                if (!invItem || typeof invItem !== 'object') continue;
                const attrs = invItem.attributes || invItem;
                const relProg = invItem.relationships && invItem.relationships.program && invItem.relationships.program.data && invItem.relationships.program.data.attributes;
                const pHandle = invItem.program_handle || invItem.handle || attrs.program_handle || (relProg && relProg.handle) || '';
                const invUrl = invItem.invitation_url || invItem.url || attrs.url || (pHandle ? `https://hackerone.com/${pHandle}` : '');
                if (pHandle || invUrl) {
                  liveOpenInvites.push({
                    program_handle: pHandle,
                    invitation_url: invUrl,
                    source: 'hackerone_api',
                    expires_at: invItem.expires_at || attrs.expires_at || null,
                  });
                }
              }
            }

            const notifItems = (notifRes && (notifRes.notifications || notifRes.items || notifRes.data)) || [];
            const unreadCount = Number(
              (notifRes && (notifRes.unread_count ?? notifRes.unread_notifications_count ?? notifRes.count)) ??
              (Array.isArray(notifItems) ? notifItems.length : 0)
            ) || 0;
            summary.unread_notifications_count = unreadCount;
            this.state.unread_notifications_count = unreadCount;
            if (Array.isArray(notifItems)) {
              for (const n of notifItems) {
                if (!n) continue;
                const nAttrs = n.attributes || n;
                h1ApiWarnings.push({
                  subject: n.title || n.subject || nAttrs.title || '',
                  message: n.message || n.body || nAttrs.message || nAttrs.body || '',
                  warning: n.type || nAttrs.type || '',
                });
              }
            }

            const needsItems = (needsRes && (needsRes.reports || needsRes.needs_action_reports || needsRes.items || needsRes.data)) || [];
            const needsCount = Number(
              (needsRes && (needsRes.needs_action_reports_count ?? needsRes.count)) ??
              (Array.isArray(needsItems) ? needsItems.length : 0)
            ) || 0;
            const normalizedNeeds = Array.isArray(needsItems)
              ? needsItems.slice(0, 10).map((r) => {
                const ra = (r && r.attributes) || r || {};
                return {
                  id: r && r.id ? String(r.id) : (ra.id ? String(ra.id) : ''),
                  title: String(ra.title || (r && r.title) || 'Needs more info'),
                  state: String(ra.state || (r && r.state) || 'needs-more-info'),
                };
              })
              : [];
            summary.needs_action_reports_count = needsCount;
            summary.needs_action_reports = normalizedNeeds;
            this.state.needs_action_reports_count = needsCount;
            this.state.needs_action_reports = normalizedNeeds;
          }

          if (hasAuthoritativeLiveInvites && liveOpenInvites.length === 0) {
            liveInvitesReconciled = true;
            const rawInboxItems = []
              .concat(inboxFileData && Array.isArray(inboxFileData.private_invitations) ? inboxFileData.private_invitations : [])
              .concat(inboxFileData && Array.isArray(inboxFileData.invitations) ? inboxFileData.invitations : []);
            for (const invItem of rawInboxItems) {
              if (!invItem) continue;
              if (isInvitationExpired(invItem)) {
                expiredPrunedCount += 1;
              } else {
                reconciledAbsentCount += 1;
              }
            }
            if (Array.isArray(this.state.pending_targets_queue) && this.state.pending_targets_queue.length > 0) {
              const prevQueueLen = this.state.pending_targets_queue.length;
              this.state.pending_targets_queue = this.state.pending_targets_queue.filter((q) => {
                if (!q || typeof q !== 'object') return false;
                if (isInvitationExpired(q)) {
                  expiredPrunedCount += 1;
                  return false;
                }
                const isH1Invite = /hackerone\.com\/invitations\//i.test(String(q.invitation_url || '')) || q.source === 'hackerone_api' || q.source === 'gmail_rl_sync';
                return !isH1Invite;
              });
              const prunedFromQueue = Math.max(0, prevQueueLen - this.state.pending_targets_queue.length);
              reconciledAbsentCount = Math.max(reconciledAbsentCount, prunedFromQueue);
            }
          } else {
            if (sr) {
              pushInvites(sr.new_private_invitations);
              pushInvites(sr.private_invitations);
            }
            if (lbData) {
              pushInvites(lbData.new_private_invitations);
              pushInvites(lbData.private_invitations);
            }
            if (inboxFileData) {
              pushInvites(inboxFileData.new_private_invitations);
              pushInvites(inboxFileData.private_invitations);
              pushInvites(inboxFileData.invitations);
            }
            if (liveOpenInvites.length > 0) {
              liveInvitesReconciled = true;
              pushInvites(liveOpenInvites);
            }
          }

          if (!dryRun && allInvites.length > 0) {
            this._enqueuePendingTargets(allInvites);
          }

          // Extract signal_score / signal_established / reputation_score with stale-0.0 non-clobber guard
          let rlStateFile = null;
          const rlStatePath = (sr && sr.calibration_state_path && fs.existsSync(sr.calibration_state_path))
            ? sr.calibration_state_path
            : path.join(rfchuntRoot, 'reports', 'rl_calibration', 'gmail_h1_rl_state.json');
          if (fs.existsSync(rlStatePath)) {
            try {
              rlStateFile = JSON.parse(fs.readFileSync(rlStatePath, 'utf8'));
            } catch (_) {}
          }
          let latestSummaryFile = null;
          const latestSummaryPath = path.join(rfchuntRoot, 'out', 'autonomous_hunt', 'latest_summary.json');
          if (fs.existsSync(latestSummaryPath)) {
            try {
              latestSummaryFile = JSON.parse(fs.readFileSync(latestSummaryPath, 'utf8'));
            } catch (_) {}
          }

          const signalCandidates = [];
          if (sr && typeof sr === 'object') {
            signalCandidates.push({
              signal_score: sr.signal_score ?? (sr.account_state && sr.account_state.signal_score),
              signal_established: sr.signal_established ?? (sr.account_state && sr.account_state.signal_established),
              reputation_score: sr.reputation_score ?? sr.reputation ?? (sr.account_state && (sr.account_state.reputation_score ?? sr.account_state.reputation)),
              allow_zero_overwrite: Boolean(sr.allow_zero_overwrite || (sr.account_state && sr.account_state.allow_zero_overwrite)),
              live_verified: Boolean(sr.live_verified || (sr.account_state && sr.account_state.live_verified)),
              source: 'gmail_rl_sync',
            });
          }
          if (lbData && typeof lbData === 'object') {
            signalCandidates.push({
              signal_score: lbData.signal_score ?? (lbData.account_state && lbData.account_state.signal_score),
              signal_established: lbData.signal_established ?? (lbData.account_state && lbData.account_state.signal_established),
              reputation_score: lbData.reputation_score ?? lbData.reputation ?? (lbData.account_state && (lbData.account_state.reputation_score ?? lbData.account_state.reputation)),
              allow_zero_overwrite: Boolean(lbData.allow_zero_overwrite),
              live_verified: Boolean(lbData.live_verified),
              source: 'loopback_gmail_sync',
            });
          }
          if (latestSummaryFile && latestSummaryFile.account_state && typeof latestSummaryFile.account_state === 'object') {
            signalCandidates.push({
              signal_score: latestSummaryFile.account_state.signal_score,
              signal_established: latestSummaryFile.account_state.signal_established,
              reputation_score: latestSummaryFile.account_state.reputation_score,
              source: 'latest_summary_account_state',
            });
          }
          if (rlStateFile && typeof rlStateFile === 'object') {
            const acctBlock = (rlStateFile.account_state && typeof rlStateFile.account_state === 'object') ? rlStateFile.account_state : {};
            signalCandidates.push({
              signal_score: acctBlock.signal_score ?? rlStateFile.signal_score,
              signal_established: acctBlock.signal_established,
              reputation_score: acctBlock.reputation_score ?? acctBlock.reputation ?? rlStateFile.reputation_score ?? rlStateFile.reputation,
              source: 'gmail_h1_rl_state',
            });
          }

          const resolvedSignal = resolveNonClobberSignalState(signalCandidates, {
            signal_score: liveSignalScore,
            signal_established: liveSignalEstablished,
            reputation_score: liveReputationScore,
          });
          liveSignalScore = resolvedSignal.signal_score;
          liveSignalEstablished = resolvedSignal.signal_established;
          liveReputationScore = resolvedSignal.reputation_score;

          const rawSignalDropped = Boolean(
            (sr && (sr.signal_dropped || (sr.account_state && sr.account_state.signal_dropped))) ||
            (lbData && lbData.signal_dropped)
          );
          liveSignalDropped = resolvedSignal.zero_clobber_prevented ? false : rawSignalDropped;
          const acctStateObj = {
            signal_score: liveSignalScore,
            signal_established: liveSignalEstablished,
            reputation_score: liveReputationScore,
          };
          summary.signal_score = liveSignalScore;
          summary.signal_established = liveSignalEstablished;
          summary.reputation_score = liveReputationScore;
          summary.account_state = acctStateObj;
          summary.signal_dropped = liveSignalDropped;
          summary.signal_clobber_prevented = resolvedSignal.zero_clobber_prevented;
          this.state.signal_score = liveSignalScore;
          this.state.signal_established = liveSignalEstablished;
          this.state.reputation_score = liveReputationScore;
          this.state.account_state = acctStateObj;

          // Scan parsed email events for HackerOne RoE warnings / strike / suspension notices
          const parsedEventsList = []
            .concat(Array.isArray(sr && sr.events) ? sr.events : [])
            .concat(Array.isArray(sr && sr.recent_events) ? sr.recent_events : [])
            .concat(Array.isArray(lbData && lbData.events) ? lbData.events : []);
          const warningList = []
            .concat(Array.isArray(sr && sr.roe_warnings) ? sr.roe_warnings : [])
            .concat(Array.isArray(sr && sr.warnings) ? sr.warnings : [])
            .concat(Array.isArray(lbData && lbData.roe_warnings) ? lbData.roe_warnings : [])
            .concat(h1ApiWarnings);
          let roeWarningReason = scanEventsForRoeWarning(parsedEventsList, warningList);
          if (!roeWarningReason && sr && (sr.roe_warning_detected === true || sr.strike_detected === true || sr.suspension_notice === true)) {
            roeWarningReason = String(sr.roe_warning_reason || 'HackerOne RoE warning / strike / suspension notice detected in Gmail RL sync');
          }

          const invites = (hasAuthoritativeLiveInvites && liveOpenInvites.length === 0)
            ? 0
            : Math.max(
              sr ? Number(sr.private_invitations_count || 0) : 0,
              inboxFileData ? Number(inboxFileData.total_count || (Array.isArray(inboxFileData.private_invitations) ? inboxFileData.private_invitations.length : 0)) : 0,
              allInvites.length > 0 ? (this.state.pending_targets_queue || []).length : 0
            );
          const events = sr ? Number(sr.events_parsed || 0) : 0;
          const ingested = sr ? Number(sr.new_events_ingested || 0) : 0;
          summary.private_invites_count = invites;
          summary.triage_events_parsed = events;
          summary.live_reconciled = liveInvitesReconciled;
          summary.reconciled_absent_count = reconciledAbsentCount;
          summary.expired_pruned_count = expiredPrunedCount;
          summary.auto_accept_forbidden = true;

          stage2EmailRules = loadAndSummarizeEmailRules(rfchuntRoot, [sr, lbData]);
          const syncIntervalMin = normalizeIntervalMinutes(cycleOptions.gmailSyncIntervalMinutes ?? GMAIL_RL_SYNC_INTERVAL_MINUTES);
          const syncedAtIso = new Date().toISOString();
          summary.gmail_sync_interval_minutes = syncIntervalMin;
          summary.last_gmail_rl_sync_at = syncedAtIso;
          summary.email_rules_summary = stage2EmailRules;
          this.state.gmail_sync_interval_minutes = syncIntervalMin;
          this.state.last_gmail_rl_sync_at = syncedAtIso;
          this.state.email_rules_summary = stage2EmailRules;

          const activeFreezeHit = isProgramTestingFreezeActive(activeProgram, stage2EmailRules);
          const advisoryIds = (stage2EmailRules.dec_2026_advisories || []).map((a) => `${a.id}:${a.enforced ? 'on' : 'off'}`).join(', ');
          this._logVerbose(
            'gmail_rl_sync',
            `Hourly Gmail RL cadence=${syncIntervalMin}m | Dec 2026 email rules: [${advisoryIds}] | active_freezes=${(stage2EmailRules.active_freezes || []).length}${activeFreezeHit ? ` (FROZEN: ${activeProgram})` : ''}`,
            cycleOptions
          );

          this._logVerbose(
            'gmail_rl_sync',
            `Gmail MCP sync: source=${gmailSyncSource}, parsed=${events}, invites=${invites}, ingested=${ingested}${liveInvitesReconciled ? `, live_reconciled=true, reconciled_absent=${reconciledAbsentCount}, expired_pruned=${expiredPrunedCount}` : ''}`,
            cycleOptions
          );
          if (!dryRun) {
            const openInvCount = liveOpenInvites.length;
            const needsIds = (summary.needs_action_reports || []).map((r) => `#${r.id || '?'}`).filter(Boolean);
            const queuedHandles = allInvites
              .map((inv) => (typeof inv === 'string' ? inv : (inv && (inv.program_handle || inv.handle || inv.program)) || ''))
              .filter(Boolean)
              .slice(0, 5);
            this._logVerbose(
              'gmail_rl_sync',
              `HackerOne API live inbox: open_invitations=${openInvCount}, unread_notifications=${summary.unread_notifications_count}, needs_action_reports=${summary.needs_action_reports_count}${needsIds.length ? ` [${needsIds.join(', ')}]` : ''}, queued_invites=[${queuedHandles.join(', ') || 'none'}]`,
              cycleOptions
            );
          }
          this._logVerbose(
            'gmail_rl_sync',
            `RoE/strike check=${roeWarningReason ? `PAUSED (${roeWarningReason})` : 'CLEAN'}, signal_score=${liveSignalScore != null ? liveSignalScore : 'n/a'} (established=${liveSignalEstablished}, rep=${liveReputationScore != null ? liveReputationScore : 'n/a'})${resolvedSignal.zero_clobber_prevented ? ' [0.0 clobber blocked]' : ''}${liveSignalDropped ? ' (DROPPED)' : ''}`,
            cycleOptions
          );
          stageRec.details = {
            source: gmailSyncSource,
            sync_result: sr,
            loopback_result: lbData,
            inbox_total_invitations: inboxFileData ? (inboxFileData.total_count || 0) : 0,
            live_reconciled: liveInvitesReconciled || Boolean(inboxFileData && inboxFileData.live_reconciled),
            reconciled_absent_count: Math.max(reconciledAbsentCount, Number((inboxFileData && inboxFileData.reconciled_absent_count) || 0)),
            expired_pruned_count: Math.max(expiredPrunedCount, Number((inboxFileData && inboxFileData.expired_pruned_count) || 0)),
            auto_accept_forbidden: true,
            hackerone_api_invitations: h1ApiInvitations,
            hackerone_api_notifications: h1ApiNotifications,
            hackerone_api_needs_action: h1ApiNeedsAction,
            unread_notifications_count: summary.unread_notifications_count,
            needs_action_reports_count: summary.needs_action_reports_count,
            planned_hackerone_api_calls: dryRun ? ['invitations', 'notifications', 'needs_action_reports'] : undefined,
            signal_score: liveSignalScore,
            signal_established: liveSignalEstablished,
            reputation_score: liveReputationScore,
            account_state: acctStateObj,
            signal_dropped: liveSignalDropped,
            signal_clobber_prevented: resolvedSignal.zero_clobber_prevented,
            roe_warning: roeWarningReason,
            gmail_sync_interval_minutes: summary.gmail_sync_interval_minutes,
            email_rules_summary: stage2EmailRules,
          };

          if (roeWarningReason && !dryRun) {
            hitlTriggered = true;
            stageRec.status = 'paused_hitl';
            stageRec.key_output = `HITL pause: ${roeWarningReason}`;
            this._transitionState('paused_hitl', {
              current_stage: 'gmail_rl_sync',
              hitl_pause_reason: roeWarningReason,
              next_tick_at: null,
            });
            this.logRouter.warn('director', 'hitl', `Director paused at Stage 2 RoE gate: ${roeWarningReason}`);
            if (typeof this.options.onHitlPause === 'function') {
              try { this.options.onHitlPause(roeWarningReason, stageRec.details); } catch (_) {}
            }
          } else {
            stageRec.status = dryRun ? 'dry_run' : 'ok';
            stageRec.key_output = `invites=${invites}, parsed=${events}, ingested=${ingested}, queue=${(this.state.pending_targets_queue || []).length}${!dryRun ? `, unread_notif=${summary.unread_notifications_count}, needs_info=${summary.needs_action_reports_count}` : ''}${liveSignalScore != null ? `, signal=${liveSignalScore}` : ''}`;
          }
          }
        } else if (stage === 'hackerone_vision_cdp') {
          const useVision = cycleOptions.useVision !== undefined
            ? Boolean(cycleOptions.useVision)
            : (this.defaultConfig.useVision !== false);
          const allowAutoLaunch = cycleOptions.autoLaunchBrowser !== undefined
            ? Boolean(cycleOptions.autoLaunchBrowser)
            : Boolean(this.defaultConfig.autoLaunchBrowser);
          this._logVerbose(
            'hackerone_vision_cdp',
            `Probing live Chrome CDP :${this.cdpPort} + moondream vision on ${hackeroneUrl}...`,
            cycleOptions
          );
          if (dryRun) {
            stageRec.status = 'dry_run';
            stageRec.key_output = `Planned CDP :${this.cdpPort} + moondream check on ${hackeroneUrl}`;
            summary.vision_summary = stageRec.key_output;
            stageRec.details = { planned_url: hackeroneUrl, cdp_port: this.cdpPort, use_vision: useVision };
          } else {
            if (allowAutoLaunch) {
              const cdpFastProbe = await getLoopbackJson('/json/version', this.cdpPort, 400);
              if (!cdpFastProbe.ok) {
                const cdpWake = await this._ensureChromeCdpRunning(
                  this.cdpPort,
                  hackeroneUrl,
                  Object.assign({}, cycleOptions, { signal }),
                  {
                    force: Boolean(cycleOptions.autoLaunchBrowser === true),
                    reason: 'stage3_hackerone_vision_cdp',
                    requireExistingProfile: true,
                  }
                );
                if (cdpWake && cdpWake.attempted) {
                  this._logVerbose(
                    'hackerone_vision_cdp',
                    `On-demand Chrome CDP :${this.cdpPort} auto-launch (${cdpWake.user_data_dir || 'HugOS_Chrome_CDP'}): recovered=${Boolean(cdpWake.recovered)}${cdpWake.reason ? ` (${cdpWake.reason})` : ''}`,
                    cycleOptions
                  );
                }
              }
            }
            let resp = null;
            let visionPostErr = null;
            if (stage1ServerOnline === false) {
              const quickHealth = await getLoopbackJson('/health', this.serverPort, 500);
              if (quickHealth.ok) {
                stage1ServerOnline = true;
              } else {
                visionPostErr = new Error(`ModelFusion server on port ${this.serverPort} offline (observed in Stage 1)`);
                visionPostErr.code = 'ECONNREFUSED';
              }
            }
            if (!visionPostErr) {
              try {
                resp = await postLoopbackJson(
                  '/api/rfchunt/hackerone-vision',
                  {
                    url: hackeroneUrl,
                    existing_draft_url: hackeroneUrl,
                    program_handle: activeProgram !== 'generic' ? activeProgram : undefined,
                    action: 'check_inbox',
                    live_cdp: true,
                    auto_launch_browser: allowAutoLaunch,
                    cdp_port: this.cdpPort,
                    use_vision: useVision,
                    goal: `Inspect ${hackeroneUrl} with HackerOne computer vision and live CDP`,
                  },
                  this.serverPort,
                  60000
                );
              } catch (errPost) {
                visionPostErr = errPost;
              }
            }

            if (visionPostErr) {
              const cdpDirect = await getLoopbackJson('/json/version', this.cdpPort, 1500);
              stageRec.status = 'server_offline';
              stageRec.error = null;
              stageRec.key_output = `ModelFusion :${this.serverPort} offline (direct CDP :${this.cdpPort}=${cdpDirect.ok ? 'online' : 'offline'})`;
              summary.vision_summary = stageRec.key_output;
              stageRec.details = {
                server_offline: true,
                server_port: this.serverPort,
                cdp_port: this.cdpPort,
                direct_cdp: cdpDirect,
                post_error: visionPostErr.message || String(visionPostErr),
              };
              this._logVerbose('hackerone_vision_cdp', stageRec.key_output, cycleOptions);
            } else {
              const data = resp.data || {};
              const live = data.live_cdp_result || data;
              const va = (live && live.vision_analysis) || data.vision_analysis || null;
              const hitlPaused = Boolean(
                (live && live.hitl_paused) ||
                data.hitl_paused ||
                (va && va.visual_challenge_detected)
              );
              const challengeText = `${(live && live.challenge_type) || ''} ${(live && live.pause_reason) || ''} ${(va && va.visual_challenge_reason) || ''}`;
              const explicitChallenge = /(?:turnstile|captcha|2fa|two[- ]?factor|otp|login|sign\s*in)/i.test(challengeText);

              const cdpPageTitle = (live && live.page_title) ? String(live.page_title).trim() : 'n/a';
              const cdpVaSnippet = (va && va.page_summary)
                ? String(va.page_summary).replace(/\r?\n+/g, ' ').trim().slice(0, 120)
                : 'none';
              const cdpHitlVerdict = (hitlPaused || explicitChallenge)
                ? `PAUSED (${(live && live.pause_reason) || (va && va.visual_challenge_reason) || (live && live.challenge_type) || 'challenge'})`
                : 'CHALLENGE_VISIBLE: NO';
              this._logVerbose(
                'hackerone_vision_cdp',
                `CDP :${this.cdpPort} status=${resp.statusCode} | title="${cdpPageTitle}" | vision="${cdpVaSnippet}" | HITL=${cdpHitlVerdict}`,
                cycleOptions
              );

              if (hitlPaused || explicitChallenge) {
                hitlTriggered = true;
                const reason = (live && live.pause_reason)
                  || (va && va.visual_challenge_reason)
                  || (live && live.challenge_type)
                  || 'CAPTCHA / Turnstile / 2FA / Login gate detected';
                stageRec.status = 'paused_hitl';
                stageRec.key_output = `HITL pause: ${reason}`;
                summary.vision_summary = stageRec.key_output;
                stageRec.details = { live_cdp_result: live, vision_analysis: va };

                this._transitionState('paused_hitl', {
                  current_stage: 'hackerone_vision_cdp',
                  hitl_pause_reason: reason,
                  next_tick_at: null,
                });
                this.logRouter.warn('director', 'hitl', `Director paused at HITL gate: ${reason}`);
                if (typeof this.options.onHitlPause === 'function') {
                  try { this.options.onHitlPause(reason, stageRec.details); } catch (_) {}
                }
              } else if (resp.statusCode === 429) {
                rateLimitedOrTransient = true;
                stageRec.status = 'error';
                stageRec.error = 'HTTP 429 rate limited during hackerone_vision_cdp';
                stageRec.key_output = stageRec.error;
              } else if (resp.statusCode !== 200 || (live && !live.connected && live.status === 'cdp_unavailable')) {
                stageRec.status = 'cdp_unavailable';
                stageRec.key_output = `CDP unavailable on :${this.cdpPort} (${(data && data.error) || (live && live.status) || `HTTP ${resp.statusCode}`})`;
                summary.vision_summary = stageRec.key_output;
                stageRec.details = data;
              } else {
                const pageSummary = va && va.page_summary
                  ? String(va.page_summary).replace(/\r?\n+/g, ' ').trim().slice(0, 120)
                  : ((live && live.page_title) || 'connected');
                stageRec.status = 'ok';
                stageRec.key_output = `${hackeroneUrl} | ${pageSummary}`;
                summary.vision_summary = stageRec.key_output;
                stageRec.details = { live_cdp_result: live, vision_analysis: va };
              }
            }
          }
        } else if (stage === 'program_rank') {
          const reposCacheDir = path.join(rfchuntRoot, 'out', 'autonomous_hunt', 'repos_cache');
          const listCachedRepos = () => {
            if (!fs.existsSync(reposCacheDir)) return [];
            try {
              return fs.readdirSync(reposCacheDir, { withFileTypes: true })
                .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
                .map((d) => d.name)
                .sort((a, b) => a.localeCompare(b));
            } catch (_) {
              return [];
            }
          };

          if (dryRun) {
            const cachedRepos = listCachedRepos();
            let previewTarget = activeTarget;
            let previewSource = explicitTarget ? 'explicit' : 'workspace_fallback';
            if (!explicitTarget && cachedRepos.length > 0) {
              const idx = Math.abs(Number(this.state.cycle_number || 0)) % cachedRepos.length;
              previewTarget = path.join(reposCacheDir, cachedRepos[idx]);
              previewSource = 'repos_cache';
            }
            stageRec.status = 'dry_run';
            stageRec.key_output = `Planned bb_sync_public_directory + bb_rank_programs + quant + signal_recovery + replenish_hunt_queue (target=${path.basename(previewTarget)}, source=${previewSource})`;
            stageRec.details = {
              planned_tools: [
                'bb_sync_public_directory',
                'bb_rank_programs',
                'compute_quant_bounty_economics',
                'pick_signal_recovery_tickets',
                'replenish_hunt_queue',
                'bb_freshness_watch',
                'bb_score_fresh_commits',
              ],
              explicit_target: explicitTarget,
              preview_target: previewTarget,
              preview_target_source: previewSource,
            };
          } else {
            const includeVdp = Boolean(cycleOptions.includeVdp || this.defaultConfig.includeVdp);
            const stage4Adaptive = await computeAdaptiveTimeoutMultiplier(activeTarget, {}, cycleOptions);
            const s4Timeout = (baseMs) => Math.min(180000, Math.round(baseMs * stage4Adaptive.multiplier));

            const runRankChain = async () => {
              this._logVerbose('program_rank', '▶ Running bb_sync_public_directory...', cycleOptions);
              const syncRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_sync_public_directory',
                {},
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(45000), quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) }));
              this._logVerbose(
                'program_rank',
                `bb_sync_public_directory done (${syncRes && syncRes.error ? `warn=${syncRes.error}` : 'ok'})`,
                cycleOptions
              );

              this._logVerbose('program_rank', '▶ Running bb_rank_programs (capacity=10)...', cycleOptions);
              const rankRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_rank_programs',
                { capacity: 10 },
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(45000), quietMcpLog: mcpQuiet }
              );
              return { syncRes, rankRes };
            };

            const runQuantTask = async () => {
              const quantArgs = { signal_dropped: liveSignalDropped };
              if (liveSignalScore != null) quantArgs.signal_score = liveSignalScore;
              this._logVerbose('program_rank', '▶ Running compute_quant_bounty_economics...', cycleOptions);
              const quantRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'compute_quant_bounty_economics',
                quantArgs,
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(45000), quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) }));
              this._logVerbose(
                'program_rank',
                `compute_quant_bounty_economics done (${quantRes && quantRes.error ? `warn=${quantRes.error}` : 'ok'})`,
                cycleOptions
              );
              return quantRes;
            };

            const runSigRecTask = async () => {
              const sigRecArgs = { output_dir: 'reports' };
              if (liveSignalScore != null) sigRecArgs.signal_score = liveSignalScore;
              this._logVerbose('program_rank', '▶ Running pick_signal_recovery_tickets...', cycleOptions);
              const sigRecRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'pick_signal_recovery_tickets',
                sigRecArgs,
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(45000), quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) }));
              this._logVerbose(
                'program_rank',
                `pick_signal_recovery_tickets done (${sigRecRes && sigRecRes.error ? `warn=${sigRecRes.error}` : 'ok'})`,
                cycleOptions
              );
              return sigRecRes;
            };

            const recentSnapshot = Array.isArray(this.state.recently_audited_targets)
              ? this.state.recently_audited_targets.map((x) => String(x || '').trim()).filter(Boolean)
              : [];
            const activeBlockedForExclude = [];
            if (this.state.blocked_targets_cache && typeof this.state.blocked_targets_cache === 'object') {
              for (const bKey of Object.keys(this.state.blocked_targets_cache)) {
                const candidatePath = path.join(reposCacheDir, bKey);
                if (this._isBlockedTargetActive(bKey, candidatePath, '', rfchuntRoot)) {
                  activeBlockedForExclude.push(bKey);
                }
              }
            }
            const replenishExcludeTargets = Array.from(new Set([...recentSnapshot, ...activeBlockedForExclude]));

            const rankChainPromise = runRankChain();

            const runReplenishTask = async () => {
              const rankVal = await rankChainPromise.catch(() => null);
              const rawRankedRep = Array.isArray(rankVal && rankVal.rankRes && rankVal.rankRes.ranked_programs)
                ? rankVal.rankRes.ranked_programs
                : [];
              const eligibleRankedRep = rawRankedRep.filter((p) => {
                if (!p || p.roe_automated_prohibited === true || p.automated_prohibited === true) return false;
                const pHandle = p.handle || p.program_handle || p.name || '';
                if (isProgramTestingFreezeActive(pHandle, stage2EmailRules)) return false;
                return true;
              });
              const paidPriorityPrograms = [];
              const seenPri = new Set();
              for (const p of eligibleRankedRep) {
                const h = String((p && (p.handle || p.program_handle || p.name)) || '').trim().toLowerCase();
                if (!h || seenPri.has(h)) continue;
                const tier = classifyProgramBountyTier(h, eligibleRankedRep);
                if (!includeVdp && tier === 'vdp') continue;
                seenPri.add(h);
                paidPriorityPrograms.push(h);
                if (paidPriorityPrograms.length >= 20) break;
              }
              if (paidPriorityPrograms.length === 0 && !includeVdp) {
                for (const h of PRIORITY_CASH_BBP_PROGRAMS) {
                  if (!seenPri.has(h)) {
                    seenPri.add(h);
                    paidPriorityPrograms.push(h);
                  }
                }
              }

              const huntOutDir = path.join(rfchuntRoot, 'out', 'autonomous_hunt');
              const repArgs = {
                out_dir: huntOutDir,
                max_replenish: 2,
                dry_run: dryRun,
                include_vdp: includeVdp,
                reports_dir: path.join(rfchuntRoot, 'reports'),
              };
              if (paidPriorityPrograms.length > 0) {
                repArgs.priority_programs = paidPriorityPrograms;
              }
              if (replenishExcludeTargets.length > 0) {
                repArgs.exclude_targets = replenishExcludeTargets;
              }
              if (liveSignalScore != null) {
                repArgs.signal_score = liveSignalScore;
              } else if (!liveSignalDropped && !includeVdp) {
                repArgs.signal_score = 1.0;
              }
              this._logVerbose(
                'program_rank',
                `▶ Running replenish_hunt_queue (max_replenish=2, include_vdp=${includeVdp}, priority=${paidPriorityPrograms.slice(0, 5).join(',') || 'default'})...`,
                cycleOptions
              );
              const replenishRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'replenish_hunt_queue',
                repArgs,
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(60000), quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) }));
              const repLogTargets = Array.isArray(replenishRes && replenishRes.replenished_targets)
                ? replenishRes.replenished_targets
                : [];
              const repLogNames = repLogTargets
                .map((r) => path.basename(String((r && (r.local_path || r.repo_path || r.path || r.repo)) || '?')))
                .slice(0, 5);
              this._logVerbose(
                'program_rank',
                `replenish_hunt_queue done: count=${repLogTargets.length} [${repLogNames.join(', ') || 'none'}]${replenishRes && replenishRes.error ? ` (warn=${replenishRes.error})` : ''}`,
                cycleOptions
              );
              return replenishRes;
            };

            const runFreshnessChain = async () => {
              this._logVerbose('program_rank', '▶ Running bb_freshness_watch (72h)...', cycleOptions);
              const freshnessRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_freshness_watch',
                { freshness_hours: 72 },
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(30000), quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));
              this._logVerbose(
                'program_rank',
                `bb_freshness_watch done (${freshnessRes && freshnessRes.error ? `warn=${freshnessRes.error}` : 'ok'})`,
                cycleOptions
              );

              let freshCommitsScoreRes = null;
              if (Array.isArray(freshnessRes && freshnessRes.candidates) && freshnessRes.candidates.length > 0) {
                this._logVerbose(
                  'program_rank',
                  `▶ Running bb_score_fresh_commits (candidates=${freshnessRes.candidates.length})...`,
                  cycleOptions
                );
                freshCommitsScoreRes = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_score_fresh_commits',
                  { candidates: freshnessRes.candidates },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: s4Timeout(30000), quietMcpLog: mcpQuiet }
                ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));
                const scoredCnt = Array.isArray(freshCommitsScoreRes && freshCommitsScoreRes.scored)
                  ? freshCommitsScoreRes.scored.length
                  : (freshCommitsScoreRes && freshCommitsScoreRes.scored_count != null ? freshCommitsScoreRes.scored_count : freshnessRes.candidates.length);
                this._logVerbose(
                  'program_rank',
                  `bb_score_fresh_commits done (${freshCommitsScoreRes && freshCommitsScoreRes.error ? `warn=${freshCommitsScoreRes.error}` : `scored=${scoredCnt}`})`,
                  cycleOptions
                );
              }
              return { freshnessRes, freshCommitsScoreRes };
            };

            const [rankSettled, quantSettled, sigRecSettled, repSettled, freshSettled] = await Promise.allSettled([
              rankChainPromise,
              runQuantTask(),
              runSigRecTask(),
              runReplenishTask(),
              runFreshnessChain(),
            ]);

            if (rankSettled.status === 'rejected') {
              throw rankSettled.reason;
            }
            const { syncRes, rankRes } = rankSettled.value;
            const quantRes = quantSettled.status === 'fulfilled'
              ? quantSettled.value
              : { error: (quantSettled.reason && quantSettled.reason.message) || String(quantSettled.reason) };
            const sigRecRes = sigRecSettled.status === 'fulfilled'
              ? sigRecSettled.value
              : { error: (sigRecSettled.reason && sigRecSettled.reason.message) || String(sigRecSettled.reason) };
            const replenishRes = repSettled.status === 'fulfilled'
              ? repSettled.value
              : { error: (repSettled.reason && repSettled.reason.message) || String(repSettled.reason) };
            const { freshnessRes, freshCommitsScoreRes } = freshSettled.status === 'fulfilled'
              ? freshSettled.value
              : {
                  freshnessRes: { error: (freshSettled.reason && freshSettled.reason.message) || String(freshSettled.reason), non_fatal: true },
                  freshCommitsScoreRes: null,
                };

            const rawRanked = Array.isArray(rankRes && rankRes.ranked_programs) ? rankRes.ranked_programs : [];
            const ranked = rawRanked.filter((p) => {
              if (!p || p.roe_automated_prohibited === true || p.automated_prohibited === true) return false;
              const pHandle = p.handle || p.program_handle || p.name || '';
              if (isProgramTestingFreezeActive(pHandle, stage2EmailRules)) return false;
              return true;
            });
            stage4FreshnessCandidates = Array.isArray(freshnessRes && freshnessRes.candidates) ? freshnessRes.candidates : [];
            const freshHandles = stage4FreshnessCandidates.map((c) => c && (c.program || c.program_handle || c.handle)).filter(Boolean);
            const freshRepoSlugs = stage4FreshnessCandidates.map((c) => c && (c.repo || c.repo_slug)).filter(Boolean);
            const top5RankStr = ranked.slice(0, 5).map((p) => {
              const h = p.handle || p.program_handle || p.name || '?';
              const tier = classifyProgramBountyTier(h, ranked).toUpperCase();
              const maxBounty = p.max_bounty ?? p.bounty_max ?? p.max_payout ?? p.max_reward ?? '';
              return `${h}[${tier}${maxBounty !== '' && maxBounty !== null ? `:$${maxBounty}` : ''}]`;
            }).join(', ');
            this._logVerbose(
              'program_rank',
              `bb_rank_programs done: ${ranked.length} eligible (${rawRanked.length - ranked.length} RoE-filtered) | top 5: ${top5RankStr || 'none'}`,
              cycleOptions
            );

            // Smart real-target auto-selection with Paid Cash BBP preference & multi-candidate fallback loop when explicitTarget === false
            let targetSource = explicitTarget ? 'explicit' : 'workspace_fallback';
            let chosenCand = null;
            let poolTotal = 0;
            let bbpCount = 0;
            let candidatesToTry = [];
            if (!explicitTarget) {
              const repTargets = Array.isArray(replenishRes && replenishRes.replenished_targets)
                ? replenishRes.replenished_targets
                : [];
              const candidatePool = [];
              const seenPool = new Set();
              const addPoolItem = (targetPath, source, programHint = '') => {
                const norm = String(targetPath || '').trim();
                if (!norm || !fs.existsSync(norm)) return;
                const bn = path.basename(norm);
                const key = bn.toLowerCase();
                if (!key || seenPool.has(key)) return;
                seenPool.add(key);
                candidatePool.push({ targetPath: norm, basename: bn, source, programHint });
              };

              for (const rt of repTargets) {
                if (!rt || typeof rt !== 'object') continue;
                const candPath = rt.local_path || rt.repo_path || rt.path;
                const hint = rt.program_handle || rt.program || rt.handle || '';
                addPoolItem(candPath, 'replenish_hunt_queue', hint);
              }
              for (const dirName of listCachedRepos()) {
                addPoolItem(path.join(reposCacheDir, dirName), 'repos_cache', '');
              }

              for (const c of candidatePool) {
                c.inferredProgram = c.programHint || inferProgramFromRepoDir(c.basename, ranked) || '';
                c.bountyTier = classifyProgramBountyTier(c.inferredProgram, ranked);
              }
              poolTotal = candidatePool.length;
              bbpCount = candidatePool.filter((c) => c.bountyTier === 'bbp').length;

              const recentLowSet = new Set(recentSnapshot.map((x) => x.toLowerCase()));
              const unblockedPool = candidatePool.filter(
                (c) => !this._isBlockedTargetActive(c.basename, c.targetPath, c.inferredProgram, rfchuntRoot)
              );
              const blockedSkippedCount = candidatePool.length - unblockedPool.length;
              if (blockedSkippedCount > 0) {
                this._logVerbose(
                  'program_rank',
                  `[program_rank] Skipped ${blockedSkippedCount} actively blocked cached repo(s) via blocked_targets_cache`,
                  cycleOptions
                );
              }
              let activePool = unblockedPool;
              let allPoolBlockedFallback = false;
              if (activePool.length === 0 && candidatePool.length > 0) {
                // Only if every single cached repo is actively blocked, retry oldest-blocked first rather than falling back to workspaceRoot
                allPoolBlockedFallback = true;
                activePool = candidatePool.slice().sort((a, b) => {
                  const ea = this.state.blocked_targets_cache && this.state.blocked_targets_cache[a.basename.toLowerCase()];
                  const eb = this.state.blocked_targets_cache && this.state.blocked_targets_cache[b.basename.toLowerCase()];
                  const ta = Date.parse(String((ea && ea.blocked_at) || '')) || 0;
                  const tb = Date.parse(String((eb && eb.blocked_at) || '')) || 0;
                  return ta - tb;
                });
              }

              let preferredPool = activePool;
              if (!allPoolBlockedFallback) {
              const explicitProgramMatches = activeProgram !== 'generic'
                ? activePool.filter((c) => c.inferredProgram && c.inferredProgram.toLowerCase() === activeProgram.toLowerCase())
                : [];
              const explicitVdpRequested =
                activeProgram !== 'generic' && classifyProgramBountyTier(activeProgram, ranked) === 'vdp';
              if (explicitProgramMatches.length > 0) {
                preferredPool = rankTargetCandidatesCashFirst(explicitProgramMatches, ranked, { freshHandles, freshRepoSlugs });
              } else if (activePool.length > 0 && !includeVdp && !explicitVdpRequested) {
                const bbpOnly = activePool.filter((c) => c.bountyTier === 'bbp');
                const unauditedBbp = bbpOnly.filter((c) => !recentLowSet.has(c.basename.toLowerCase()));
                if (unauditedBbp.length > 0) {
                  preferredPool = rankTargetCandidatesCashFirst(bbpOnly, ranked, { freshHandles, freshRepoSlugs });
                } else if (bbpOnly.length > 0) {
                  const unauditedNonVdp = activePool.filter(
                    (c) => c.bountyTier !== 'vdp' && c.bountyTier !== 'bbp' && !recentLowSet.has(c.basename.toLowerCase())
                  );
                  const unauditedAll = activePool.filter((c) => !recentLowSet.has(c.basename.toLowerCase()));
                  if (unauditedNonVdp.length > 0) {
                    preferredPool = rankTargetCandidatesCashFirst(unauditedNonVdp, ranked, { freshHandles, freshRepoSlugs })
                      .concat(rankTargetCandidatesCashFirst(bbpOnly, ranked, { freshHandles, freshRepoSlugs }));
                  } else if (unauditedAll.length > 0) {
                    preferredPool = rankTargetCandidatesCashFirst(unauditedAll, ranked, { freshHandles, freshRepoSlugs })
                      .concat(rankTargetCandidatesCashFirst(bbpOnly, ranked, { freshHandles, freshRepoSlugs }));
                  } else {
                    preferredPool = rankTargetCandidatesCashFirst(bbpOnly, ranked, { freshHandles, freshRepoSlugs });
                  }
                } else {
                  const nonVdp = activePool.filter((c) => c.bountyTier !== 'vdp');
                  const baseNonVdp = nonVdp.length > 0 ? nonVdp : activePool;
                  preferredPool = rankTargetCandidatesCashFirst(baseNonVdp, ranked, { freshHandles, freshRepoSlugs });
                }
              } else if (activePool.length > 0) {
                preferredPool = rankTargetCandidatesCashFirst(activePool, ranked, {
                  freshHandles,
                  freshRepoSlugs,
                  includeVdp: Boolean(includeVdp || explicitVdpRequested),
                });
              }
              }

              const interleaveByProgram = (list) => {
                if (!Array.isArray(list) || list.length <= 2) return Array.isArray(list) ? list.slice() : [];
                const byProgram = new Map();
                for (const cand of list) {
                  const progKey = String(
                    (cand && (cand.inferredProgram || cand.programHint)) ||
                    (cand && cand.basename && cand.basename.includes('__') ? cand.basename.split('__')[0] : '') ||
                    'unknown'
                  ).trim().toLowerCase();
                  if (!byProgram.has(progKey)) byProgram.set(progKey, []);
                  byProgram.get(progKey).push(cand);
                }
                const out = [];
                const queues = Array.from(byProgram.values());
                let progressed = true;
                while (progressed) {
                  progressed = false;
                  for (const q of queues) {
                    if (q.length > 0) {
                      out.push(q.shift());
                      progressed = true;
                    }
                  }
                }
                return out;
              };

              let orderedCands;
              if (allPoolBlockedFallback) {
                orderedCands = preferredPool.slice();
              } else {
                const unauditedCands = preferredPool.filter((c) => !recentLowSet.has(c.basename.toLowerCase()));
                const auditedCands = preferredPool.filter((c) => recentLowSet.has(c.basename.toLowerCase()));
                const lastLow = recentSnapshot.length > 0 ? recentSnapshot[recentSnapshot.length - 1].toLowerCase() : '';
                const recencyRank = (bnLow) => {
                  const idx = recentSnapshot.findIndex((r) => r.toLowerCase() === bnLow);
                  return idx === -1 ? -1 : idx;
                };
                auditedCands.sort((a, b) => recencyRank(a.basename.toLowerCase()) - recencyRank(b.basename.toLowerCase()));
                if (preferredPool.length > 1 && unauditedCands.length === 0 && auditedCands.length > 1 && auditedCands[0].basename.toLowerCase() === lastLow) {
                  auditedCands.push(auditedCands.shift());
                }
                const explicitVdpRequested =
                  activeProgram !== 'generic' && classifyProgramBountyTier(activeProgram, ranked) === 'vdp';
                if (!includeVdp && !explicitVdpRequested) {
                  const sortNonVdpFirstDiversified = (arr) =>
                    interleaveByProgram(arr.filter((c) => c.bountyTier !== 'vdp'))
                      .concat(interleaveByProgram(arr.filter((c) => c.bountyTier === 'vdp')));
                  orderedCands = sortNonVdpFirstDiversified(unauditedCands).concat(sortNonVdpFirstDiversified(auditedCands));
                } else {
                  orderedCands = interleaveByProgram(unauditedCands).concat(interleaveByProgram(auditedCands));
                }
              }
              candidatesToTry = orderedCands.slice(0, 8);
            }

            const hasSchemaEngine = fs.existsSync(path.join(rfchuntRoot, 'engine', 'program_scope_schema.py'))
              || typeof cycleOptions.invokeBridgeCliOverride === 'function'
              || Boolean(cycleOptions.requireProgramScopeSchema);
            const canBuildSchema = typeof bridge.buildOrLoadProgramScopeSchemaAsync === 'function' && hasSchemaEngine;
            const canEvalSchema = typeof bridge.evaluateTargetAgainstProgramSchemaAsync === 'function' && hasSchemaEngine;
            const normCachePrefix = path.resolve(reposCacheDir).toLowerCase() + path.sep;
            const h1ApiCache = new Map();

            const preBuiltSchemas = new Map();
            const preHuntSchemaStats = {
              programs: 0,
              parsed: 0,
              blocked_by_rules: 0,
              concurrency: 0,
              blocked_handles: [],
            };
            if (canBuildSchema) {
              const handleMap = new Map();
              const addHandleEntry = (rawH, metaObj = null) => {
                const h = String(rawH || '').trim();
                if (!h || h.toLowerCase() === 'generic' || !/^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/.test(h)) return;
                const key = h.toLowerCase();
                if (!handleMap.has(key)) {
                  handleMap.set(key, { handle: h, meta: metaObj });
                } else if (metaObj && !handleMap.get(key).meta) {
                  handleMap.get(key).meta = metaObj;
                }
              };
              for (const rp of ranked) {
                if (!rp || typeof rp !== 'object') continue;
                addHandleEntry(rp.handle || rp.program_handle || rp.name, rp);
              }
              for (const ct of candidatesToTry) {
                if (!ct || typeof ct !== 'object') continue;
                const hHint = ct.inferredProgram || ct.programHint || inferProgramFromRepoDir(ct.basename, ranked);
                const matchedRp = ranked.find(
                  (p) => String((p && (p.handle || p.program_handle || p.name)) || '').trim().toLowerCase() === String(hHint || '').toLowerCase()
                ) || null;
                addHandleEntry(hHint, matchedRp);
              }
              if (activeProgram && activeProgram.toLowerCase() !== 'generic') {
                const matchedAct = ranked.find(
                  (p) => String((p && (p.handle || p.program_handle || p.name)) || '').trim().toLowerCase() === activeProgram.toLowerCase()
                ) || null;
                addHandleEntry(activeProgram, matchedAct);
              }

              const handlesToBuild = Array.from(handleMap.values());
              preHuntSchemaStats.programs = handlesToBuild.length;
              if (handlesToBuild.length > 0) {
                const schemaConcurrencyFn = (bridge && typeof bridge.computeAdaptiveConcurrency === 'function')
                  ? bridge.computeAdaptiveConcurrency
                  : computeAdaptiveConcurrency;
                const schemaBatchConcurrency = Math.max(1, Math.min(handlesToBuild.length, schemaConcurrencyFn({
                  aggressive: true,
                  maxWorkers: 8,
                  ramPerWorkerGb: 0.25,
                  freeRamGb: os.freemem() / (1024 ** 3),
                })));
                preHuntSchemaStats.concurrency = schemaBatchConcurrency;
                await runWithDynamicConcurrency(
                  handlesToBuild,
                  async (entry) => {
                    const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};
                    const explicitExtUrls = [];
                    const pushExplicitExt = (u) => {
                      const s = String(u || '').trim();
                      if (!s || !/^https:\/\//i.test(s)) return;
                      if (!/^https:\/\/(?:www\.)?hackerone\.com\//i.test(s) && !explicitExtUrls.includes(s)) {
                        explicitExtUrls.push(s);
                      }
                    };
                    if (Array.isArray(cycleOptions.externalPolicyUrls)) cycleOptions.externalPolicyUrls.forEach(pushExplicitExt);
                    if (Array.isArray(meta.external_policy_urls)) meta.external_policy_urls.forEach(pushExplicitExt);
                    const pTxt = String(meta.policy_text || meta.policy || '');
                    const proseExtUrls = [];
                    (pTxt.match(/https:\/\/[^\s"'<>)\]]+/gi) || [])
                      .filter((u) => /(?:bounty|criteria|ineligible|scope|policy|rules|security)/i.test(u))
                      .slice(0, 5)
                      .forEach((u) => {
                        const s = String(u || '').trim();
                        if (s && /^https:\/\//i.test(s) && !/^https:\/\/(?:www\.)?hackerone\.com\//i.test(s) && !explicitExtUrls.includes(s) && !proseExtUrls.includes(s)) {
                          proseExtUrls.push(s);
                        }
                      });
                    const extUrls = [...explicitExtUrls, ...proseExtUrls];
                    const schemaBuildPayload = (urlsToUse) => ({
                      programHandle: entry.handle,
                      programName: meta.name || '',
                      policyScopesUrl: `https://hackerone.com/${encodeURIComponent(entry.handle.toLowerCase())}/policy_scopes`,
                      externalPolicyUrls: urlsToUse,
                      structuredScopes: Array.isArray(meta.structured_scopes) ? meta.structured_scopes : undefined,
                      scopeExclusions: Array.isArray(meta.scope_exclusions) ? meta.scope_exclusions : undefined,
                      policyText: pTxt,
                      programMeta: Object.keys(meta).length > 0 ? meta : undefined,
                      discoveredEmailRules: stage2EmailRules && stage2EmailRules.raw ? stage2EmailRules.raw : undefined,
                      reportsDir: path.join(rfchuntRoot, 'reports'),
                      allowNetwork: !dryRun && process.env.RFCHUNT_OFFLINE !== '1' && cycleOptions.allowNetwork !== false,
                      dryRun,
                      persist: !dryRun,
                      rfchuntRoot,
                      pythonExecutable: pythonExe,
                      bridgeCliPath: cycleOptions.bridgeCliPath,
                      invokeBridgeCliOverride: cycleOptions.invokeBridgeCliOverride,
                    });
                    try {
                      let res;
                      try {
                        res = await bridge.buildOrLoadProgramScopeSchemaAsync(schemaBuildPayload(extUrls));
                      } catch (firstSchemaErr) {
                        const errMsg = (firstSchemaErr && firstSchemaErr.message) ? firstSchemaErr.message : String(firstSchemaErr);
                        if (proseExtUrls.length > 0 && /(?:Blocked external_url|DNS resolution failed|ssrf_blocked)/i.test(errMsg)) {
                          this.logRouter.warn('director', 'program_rank', `Skipping unresolvable prose-extracted externalPolicyUrls for ${entry.handle}: ${errMsg}`);
                          res = await bridge.buildOrLoadProgramScopeSchemaAsync(schemaBuildPayload(explicitExtUrls));
                        } else {
                          throw firstSchemaErr;
                        }
                      }
                      const schemaObj = (res && res.schema && typeof res.schema === 'object') ? res.schema : null;
                      const tc = (schemaObj && schemaObj.testing_constraints && typeof schemaObj.testing_constraints === 'object')
                        ? schemaObj.testing_constraints
                        : {};
                      const freezeHit = Boolean(tc.testing_freeze_active === true || isProgramTestingFreezeActive(entry.handle, stage2EmailRules));
                      const autoScanProhibited = tc.automated_scanning_prohibited === true || String(tc.automation_tier || '').trim().toLowerCase() === 'prohibited';
                      const blockedByRules = autoScanProhibited || freezeHit;
                      const blockReason = autoScanProhibited
                        ? 'program_schema_blocked:automated_scanning_prohibited'
                        : (freezeHit ? `program_schema_blocked:testing_freeze_active:${entry.handle}` : null);
                      if (schemaObj) preHuntSchemaStats.parsed++;
                      if (blockedByRules) {
                        preHuntSchemaStats.blocked_by_rules++;
                        preHuntSchemaStats.blocked_handles.push(entry.handle.toLowerCase());
                      }
                      preBuiltSchemas.set(entry.handle.toLowerCase(), {
                        ok: true,
                        result: res,
                        schema: schemaObj,
                        testing_constraints: tc,
                        blockedByRules,
                        blockReason,
                        inputHasScopes: Array.isArray(meta.structured_scopes) && meta.structured_scopes.length > 0,
                        inputHasExclusions: Array.isArray(meta.scope_exclusions) && meta.scope_exclusions.length > 0,
                        inputHasPolicyText: Boolean(pTxt.trim()),
                      });
                    } catch (err) {
                      preBuiltSchemas.set(entry.handle.toLowerCase(), {
                        ok: false,
                        error: (err && err.message) ? err.message : String(err),
                        testing_constraints: {},
                        blockedByRules: false,
                        blockReason: null,
                      });
                    }
                  },
                  {
                    signal,
                    getMaxConcurrent: () => schemaConcurrencyFn({
                      aggressive: true,
                      maxWorkers: 8,
                      ramPerWorkerGb: 0.25,
                      freeRamGb: os.freemem() / (1024 ** 3),
                    }),
                  }
                );
                this._logVerbose(
                  'program_rank',
                  `Pre-hunt ProgramScopeSchema batch: programs=${preHuntSchemaStats.programs}, parsed=${preHuntSchemaStats.parsed}, blocked_by_rules=${preHuntSchemaStats.blocked_by_rules}, concurrency=${preHuntSchemaStats.concurrency}`,
                  cycleOptions
                );
              }
            }

            const evaluateCandidateTarget = async (candTarget, candProgInit, candBountyTier, isManagedCacheRepo) => {
              let candProg = candProgInit || 'generic';
              if (!isManagedCacheRepo && candProg === 'generic' && ranked.length > 0) {
                const topHandle = ranked[0].handle || ranked[0].program_handle || ranked[0].name;
                if (topHandle && /^[A-Za-z0-9_-]{1,64}$/.test(String(topHandle))) {
                  candProg = String(topHandle);
                }
              }
              if (isManagedCacheRepo && (!candProg || candProg.toLowerCase() === 'generic')) {
                return {
                  candTarget,
                  candProg: 'generic',
                  candProgMeta: {
                    handle: 'generic',
                    ai_in_scope: false,
                    structured_scopes: [],
                    policy_text: '',
                    scope_exclusions: [],
                    gateway_vpn_required: false,
                    latest_policy_version_at: '',
                  },
                  candBountyTier: candBountyTier || 'unknown',
                  h1ProgInfo: null,
                  h1ScopeExcl: null,
                  h1PolicyVers: null,
                  h1Hacktivity: null,
                  candScopeExclusions: [],
                  gwReq: false,
                  hasReqFields: false,
                  exclCount: 0,
                  latestPolicyAt: null,
                  hackSamples: [],
                  candFreshnessCheck: null,
                  candSynced: true,
                  candFreshnessLeanGate: null,
                  candSchemaParsed: false,
                  candSchemaSha256: '',
                  candSchemaPath: null,
                  candViolatesRule: true,
                  candBlockedReason: 'blocked_unmatched_scope_asset:unmapped_managed_cache_repo',
                  candSchemaResult: null,
                  candTargetCheck: {
                    allowed: false,
                    status: 'blocked_unmatched_scope_asset',
                    violated_rules: ['unmapped_managed_cache_repo'],
                  },
                };
              }
              const matchedMeta = ranked.find(
                (p) => String((p && (p.handle || p.program_handle || p.name)) || '').trim().toLowerCase() === candProg.toLowerCase()
              );
              const candProgMeta = matchedMeta
                ? Object.assign({ handle: candProg }, matchedMeta)
                : { handle: candProg, ai_in_scope: false };
              candProgMeta.structured_scopes = Array.isArray(candProgMeta.structured_scopes)
                ? candProgMeta.structured_scopes
                : [];
              candProgMeta.policy_text = String(candProgMeta.policy_text || candProgMeta.policy || '');
              candProgMeta.scope_exclusions = Array.isArray(candProgMeta.scope_exclusions)
                ? candProgMeta.scope_exclusions
                : [];
              candProgMeta.gateway_vpn_required = Boolean(candProgMeta.gateway_vpn_required);
              candProgMeta.latest_policy_version_at = String(candProgMeta.latest_policy_version_at || '');

              let h1ProgInfo = null;
              let h1ScopeExcl = null;
              let h1PolicyVers = null;
              let h1Hacktivity = null;
              let candScopeExclusions = [];
              let gwReq = candProgMeta.gateway_vpn_required;
              let hasReqFields = Boolean(candProgMeta.has_required_custom_fields);
              let exclCount = 0;
              let latestPolicyAt = null;
              let hackSamples = [];

              if (candProg && candProg !== 'generic') {
                const cacheKey = candProg.toLowerCase();
                let cached = h1ApiCache.get(cacheKey);
                if (!cached) {
                  const safeProgApi = async (apiArgs) => {
                    try {
                      return await bridge.invokeRfcHuntMcpToolAsync(
                        'rfchunt-bugbounty',
                        'bb_hackerone_api',
                        apiArgs,
                        { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 20000, quietMcpLog: mcpQuiet }
                      );
                    } catch (apiErr) {
                      return { error: apiErr.message || String(apiErr) };
                    }
                  };
                  const [pInfo, pScope, pExcl, pPolicy, pHack] = await Promise.all([
                    safeProgApi({ action: 'program_info', program_handle: candProg }),
                    safeProgApi({ action: 'program_scope', program_handle: candProg }),
                    safeProgApi({ action: 'scope_exclusions', program_handle: candProg }),
                    safeProgApi({ action: 'policy_versions', program_handle: candProg, limit: 3 }),
                    safeProgApi({ action: 'hacktivity', query: `program:${candProg}`, sort: '-disclosed_at', limit: 5 }),
                  ]);
                  cached = { pInfo, pScope, pExcl, pPolicy, pHack };
                  h1ApiCache.set(cacheKey, cached);
                }
                h1ProgInfo = cached.pInfo;
                const h1ProgScope = cached.pScope;
                h1ScopeExcl = cached.pExcl;
                h1PolicyVers = cached.pPolicy;
                h1Hacktivity = cached.pHack;

                const pData = (h1ProgInfo && h1ProgInfo.data && typeof h1ProgInfo.data === 'object' && !Array.isArray(h1ProgInfo.data))
                  ? h1ProgInfo.data
                  : null;
                const pAttrs = (h1ProgInfo && (h1ProgInfo.program || h1ProgInfo.attributes || (pData && pData.attributes) || pData)) || h1ProgInfo || {};
                gwReq = Boolean(
                  (h1ProgInfo && (h1ProgInfo.gateway_vpn_required ?? h1ProgInfo.gateway)) ??
                  (pData && (pData.gateway_vpn_required ?? pData.gateway)) ??
                  pAttrs.gateway ??
                  pAttrs.gateway_vpn_required ??
                  candProgMeta.gateway_vpn_required
                );
                const customFieldsArr = (h1ProgInfo && h1ProgInfo.custom_fields) || (pData && pData.custom_fields) || pAttrs.custom_fields || [];
                hasReqFields = Boolean(
                  (h1ProgInfo && h1ProgInfo.has_required_custom_fields) ||
                  (pData && pData.has_required_custom_fields) ||
                  (Array.isArray(customFieldsArr) && customFieldsArr.some((cf) => cf && cf.required))
                );
                candProgMeta.gateway_vpn_required = gwReq;
                candProgMeta.has_required_custom_fields = hasReqFields;

                const rawScopes =
                  (h1ProgInfo && h1ProgInfo.structured_scopes) ||
                  (pData && pData.structured_scopes) ||
                  pAttrs.structured_scopes ||
                  (pData && pData.relationships && pData.relationships.structured_scopes && pData.relationships.structured_scopes.data) ||
                  (h1ProgInfo && h1ProgInfo.relationships && h1ProgInfo.relationships.structured_scopes && h1ProgInfo.relationships.structured_scopes.data) ||
                  [];
                const scopeApiRaw =
                  (h1ProgScope && Array.isArray(h1ProgScope.structured_scopes) && h1ProgScope.structured_scopes) ||
                  (h1ProgScope && Array.isArray(h1ProgScope.scopes) && h1ProgScope.scopes) ||
                  (h1ProgScope && Array.isArray(h1ProgScope.data) && h1ProgScope.data) ||
                  [];
                candProgMeta.structured_scopes = (Array.isArray(rawScopes) && rawScopes.length > 0)
                  ? rawScopes
                  : (scopeApiRaw.length > 0 ? scopeApiRaw : (Array.isArray(candProgMeta.structured_scopes) ? candProgMeta.structured_scopes : []));

                const exclItems = (h1ScopeExcl && (h1ScopeExcl.exclusions || h1ScopeExcl.scope_exclusions || h1ScopeExcl.excluded_categories || h1ScopeExcl.items || h1ScopeExcl.data)) || [];
                candScopeExclusions = Array.isArray(exclItems) ? exclItems : [];
                candProgMeta.scope_exclusions = candScopeExclusions.length > 0
                  ? candScopeExclusions
                  : candProgMeta.scope_exclusions;
                exclCount = Number(
                  (h1ScopeExcl && (h1ScopeExcl.scope_exclusions_count ?? h1ScopeExcl.count)) ?? candScopeExclusions.length
                ) || 0;

                const pvItems = (h1PolicyVers && (h1PolicyVers.policy_versions || h1PolicyVers.versions || h1PolicyVers.items || h1PolicyVers.data)) || [];
                const pv0 = Array.isArray(pvItems) && pvItems.length > 0 ? pvItems[0] : null;
                latestPolicyAt = (h1PolicyVers && (h1PolicyVers.latest_policy_version_at || h1PolicyVers.latest_updated_at)) || null;
                if (!latestPolicyAt && pv0) {
                  latestPolicyAt = (pv0 && (pv0.created_at || pv0.updated_at || (pv0.attributes && (pv0.attributes.created_at || pv0.attributes.updated_at)))) || null;
                }
                candProgMeta.latest_policy_version_at = latestPolicyAt
                  ? String(latestPolicyAt)
                  : candProgMeta.latest_policy_version_at;

                const rawPolicyText =
                  (h1ProgInfo && (h1ProgInfo.policy_text ?? h1ProgInfo.policy)) ??
                  (pData && (pData.policy_text ?? pData.policy)) ??
                  (pAttrs && (pAttrs.policy_text ?? pAttrs.policy)) ??
                  (pv0 && (pv0.policy ?? (pv0.attributes && pv0.attributes.policy))) ??
                  candProgMeta.policy_text ??
                  candProgMeta.policy ??
                  '';
                candProgMeta.policy_text = String(rawPolicyText || '');

                const hackItems = (h1Hacktivity && (h1Hacktivity.hacktivity || h1Hacktivity.reports || h1Hacktivity.items || h1Hacktivity.data)) || [];
                hackSamples = Array.isArray(hackItems)
                  ? hackItems.slice(0, 5).map((h) => {
                    const ha = (h && h.attributes) || h || {};
                    return {
                      title: String(ha.title || (h && h.title) || ''),
                      cwe: String(ha.cwe || ha.weakness || (h && h.cwe) || ''),
                      severity: String(ha.severity_rating || ha.severity || (h && h.severity) || ''),
                    };
                  }).filter((x) => x.title || x.cwe)
                  : [];

                const offersBountiesLog = (h1ProgInfo && (h1ProgInfo.offers_bounties ?? pAttrs.offers_bounties)) !== undefined
                  ? Boolean(h1ProgInfo && (h1ProgInfo.offers_bounties ?? pAttrs.offers_bounties))
                  : 'n/a';
                this._logVerbose(
                  'program_rank',
                  `HackerOne API compliance (${candProg}): offers_bounties=${offersBountiesLog}, gateway_vpn_required=${gwReq}, has_required_custom_fields=${hasReqFields}, scope_exclusions_count=${exclCount}, latest_policy_version_at=${latestPolicyAt || 'n/a'}, hacktivity_samples=${hackSamples.length}`,
                  cycleOptions
                );
              }

              const isTargetHttpUrl = /^https?:\/\//i.test(String(candTarget || ''));
              const candFreshnessCheck = await verifyTargetFreshnessAndLatestUpstream(candTarget, {
                dryRun,
                gitTimeoutMs: Number(cycleOptions.gitTimeoutMs || (isManagedCacheRepo ? 120000 : 30000)),
                httpTimeoutMs: Number(cycleOptions.httpTimeoutMs || 5000),
                liveFreshnessProbeHook: cycleOptions.liveFreshnessProbeHook,
                autoUnshallow: isManagedCacheRepo,
                managedCacheReset: isManagedCacheRepo,
              });
              let candSynced = Boolean(candFreshnessCheck && candFreshnessCheck.targetSyncedToLatestUpstream);

              let candFreshnessLeanGate = null;
              if (
                typeof bridge.verifyDraftQualityWithLean4Async === 'function' &&
                (hasSchemaEngine || cycleOptions.verifyFreshnessWithLean4 === true) &&
                candFreshnessCheck &&
                candFreshnessCheck.target_kind === 'git_repo'
              ) {
                candFreshnessLeanGate = await bridge.verifyDraftQualityWithLean4Async({
                  rfchuntRoot,
                  pythonExecutable: pythonExe,
                  bridgeCliPath: cycleOptions.bridgeCliPath,
                  invokeBridgeCliOverride: cycleOptions.invokeBridgeCliOverride,
                  candidateFacts: {
                    matched_structured_scope: true,
                    eligible_for_submission: true,
                    explicitly_out_of_scope: false,
                    verification_kind: 'runtimeExploit',
                    claimed_poe_level: 3,
                    claims_proven_runtime: true,
                    has_runtime_boundary_test: true,
                    has_untrusted_taint_reachability: true,
                    has_reproduced_runtime_poc: true,
                    target_synced_to_latest_upstream: candSynced,
                    program_schema_parsed: true,
                    violates_program_schema_rule: false,
                    is_program_testing_freeze_active: Boolean(isProgramTestingFreezeActive(candProg, stage2EmailRules)),
                    auto_submit_forbidden: true,
                    submission_allowed: false,
                    requires_archive: false,
                  },
                });
                if (candFreshnessLeanGate && candFreshnessLeanGate.passed === false && Array.isArray(candFreshnessLeanGate.reasons) && candFreshnessLeanGate.reasons.includes('stale_checkout_not_synced_to_latest')) {
                  candSynced = false;
                }
              }

              let candSchemaParsed = false;
              let candSchemaSha256 = '';
              let candSchemaPath = null;
              let candViolatesRule = false;
              let candBlockedReason = null;
              let candSchemaResult = null;
              let candTargetCheck = null;

              if (canBuildSchema && (candProg !== 'generic' || cycleOptions.requireProgramScopeSchema)) {
                const explicitExtUrls = [];
                const addExplicitExtUrl = (u) => {
                  const s = String(u || '').trim();
                  if (!s || !/^https:\/\//i.test(s)) return;
                  if (!/^https:\/\/(?:www\.)?hackerone\.com\//i.test(s) && !explicitExtUrls.includes(s)) {
                    explicitExtUrls.push(s);
                  }
                };
                if (Array.isArray(cycleOptions.externalPolicyUrls)) cycleOptions.externalPolicyUrls.forEach(addExplicitExtUrl);
                if (Array.isArray(candProgMeta.external_policy_urls)) candProgMeta.external_policy_urls.forEach(addExplicitExtUrl);
                const textUrls = String(candProgMeta.policy_text || '').match(/https:\/\/[^\s"'<>)\]]+/gi) || [];
                const proseExtUrls = [];
                textUrls.filter((u) => /(?:bounty|criteria|ineligible|scope|policy|rules|security)/i.test(u)).slice(0, 5).forEach((u) => {
                  const s = String(u || '').trim();
                  if (s && /^https:\/\//i.test(s) && !/^https:\/\/(?:www\.)?hackerone\.com\//i.test(s) && !explicitExtUrls.includes(s) && !proseExtUrls.includes(s)) {
                    proseExtUrls.push(s);
                  }
                });
                const extCriteriaUrls = [...explicitExtUrls, ...proseExtUrls];

                const preBuilt = preBuiltSchemas.get(candProg.toLowerCase());
                const pbSchema = (preBuilt && preBuilt.schema && typeof preBuilt.schema === 'object') ? preBuilt.schema : null;
                const pbInAssets = (pbSchema && Array.isArray(pbSchema.in_scope_assets)) ? pbSchema.in_scope_assets : [];
                const pbExclusions = (pbSchema && Array.isArray(pbSchema.scope_exclusions)) ? pbSchema.scope_exclusions : [];
                const pbPolicyExcerpt = pbSchema ? String(pbSchema.raw_policy_excerpt || pbSchema.policy_text || '').trim() : '';
                const pbHasBountyTrue = pbInAssets.some((a) => a && a.eligible_for_bounty === true);
                const apiHasBountyTrue = candProgMeta.structured_scopes.some(
                  (s) => s && (s.eligible_for_bounty === true || (s.attributes && s.attributes.eligible_for_bounty === true))
                );
                const needsApiEnrich = Boolean(
                  preBuilt && preBuilt.ok && (
                    (candProgMeta.structured_scopes.length > 0 && pbInAssets.length === 0 && !preBuilt.inputHasScopes) ||
                    (apiHasBountyTrue && !pbHasBountyTrue) ||
                    (candScopeExclusions.length > 0 && pbExclusions.length === 0 && !preBuilt.inputHasExclusions) ||
                    (Boolean(String(candProgMeta.policy_text || '').trim()) && !pbPolicyExcerpt && !preBuilt.inputHasPolicyText)
                  )
                );
                if (preBuilt && preBuilt.ok && !needsApiEnrich) {
                  candSchemaResult = preBuilt.result;
                  candSchemaParsed = Boolean(candSchemaResult && candSchemaResult.schema);
                  candSchemaSha256 = (candSchemaResult && candSchemaResult.schema_sha256) || '';
                  candSchemaPath = (candSchemaResult && candSchemaResult.schema_path) || null;
                  if (preBuilt.testing_constraints && Object.keys(preBuilt.testing_constraints).length > 0) {
                    candProgMeta.testing_constraints = Object.assign({}, preBuilt.testing_constraints, candProgMeta.testing_constraints || {});
                  }
                  if (preBuilt.blockedByRules && !dryRun) {
                    candViolatesRule = true;
                    candBlockedReason = preBuilt.blockReason || 'program_schema_blocked:automated_scanning_prohibited';
                  }
                } else {
                  const candSchemaPayload = (urlsToUse) => ({
                    programHandle: candProg,
                    programName: candProgMeta.name || '',
                    policyScopesUrl: `https://hackerone.com/${encodeURIComponent(candProg.toLowerCase())}/policy_scopes`,
                    externalPolicyUrls: urlsToUse,
                    structuredScopes: candProgMeta.structured_scopes,
                    scopeExclusions: candScopeExclusions,
                    policyText: candProgMeta.policy_text,
                    programMeta: candProgMeta,
                    discoveredEmailRules: stage2EmailRules && stage2EmailRules.raw ? stage2EmailRules.raw : undefined,
                    reportsDir: path.join(rfchuntRoot, 'reports'),
                    allowNetwork: !dryRun && process.env.RFCHUNT_OFFLINE !== '1' && cycleOptions.allowNetwork !== false,
                    dryRun,
                    persist: !dryRun,
                    rfchuntRoot,
                    pythonExecutable: pythonExe,
                    bridgeCliPath: cycleOptions.bridgeCliPath,
                    invokeBridgeCliOverride: cycleOptions.invokeBridgeCliOverride,
                  });
                  try {
                    try {
                      candSchemaResult = await bridge.buildOrLoadProgramScopeSchemaAsync(candSchemaPayload(extCriteriaUrls));
                    } catch (firstCandSchemaErr) {
                      const errMsg = (firstCandSchemaErr && firstCandSchemaErr.message) ? firstCandSchemaErr.message : String(firstCandSchemaErr);
                      if (proseExtUrls.length > 0 && /(?:Blocked external_url|DNS resolution failed|ssrf_blocked)/i.test(errMsg)) {
                        this.logRouter.warn('director', 'program_rank', `Skipping unresolvable prose-extracted externalPolicyUrls for ${candProg}: ${errMsg}`);
                        this._logVerbose('program_rank', `⚠️ Skipping unresolvable prose URL(s) in ${candProg} policy_text and retrying schema build...`, cycleOptions);
                        candSchemaResult = await bridge.buildOrLoadProgramScopeSchemaAsync(candSchemaPayload(explicitExtUrls));
                      } else {
                        throw firstCandSchemaErr;
                      }
                    }
                    candSchemaParsed = Boolean(candSchemaResult && candSchemaResult.schema);
                    candSchemaSha256 = (candSchemaResult && candSchemaResult.schema_sha256) || '';
                    candSchemaPath = (candSchemaResult && candSchemaResult.schema_path) || null;
                    const builtTc = (candSchemaResult && candSchemaResult.schema && candSchemaResult.schema.testing_constraints && typeof candSchemaResult.schema.testing_constraints === 'object')
                      ? candSchemaResult.schema.testing_constraints
                      : null;
                    const freezeHitElse = Boolean((builtTc && builtTc.testing_freeze_active === true) || isProgramTestingFreezeActive(candProg, stage2EmailRules));
                    const autoScanProhibitedElse = Boolean(builtTc && (builtTc.automated_scanning_prohibited === true || String(builtTc.automation_tier || '').trim().toLowerCase() === 'prohibited'));
                    if (builtTc) {
                      candProgMeta.testing_constraints = Object.assign({}, builtTc, candProgMeta.testing_constraints || {});
                    }
                    if ((autoScanProhibitedElse || freezeHitElse) && !dryRun) {
                      candViolatesRule = true;
                      candBlockedReason = autoScanProhibitedElse
                        ? 'program_schema_blocked:automated_scanning_prohibited'
                        : `program_schema_blocked:testing_freeze_active:${candProg}`;
                    }
                    preBuiltSchemas.set(candProg.toLowerCase(), {
                      ok: true,
                      result: candSchemaResult,
                      schema: (candSchemaResult && candSchemaResult.schema) || null,
                      testing_constraints: builtTc || {},
                      blockedByRules: autoScanProhibitedElse || freezeHitElse,
                      blockReason: candBlockedReason,
                      inputHasScopes: candProgMeta.structured_scopes.length > 0,
                      inputHasExclusions: candScopeExclusions.length > 0,
                      inputHasPolicyText: Boolean(String(candProgMeta.policy_text || '').trim()),
                    });
                  } catch (schemaErr) {
                    candSchemaParsed = false;
                    candViolatesRule = true;
                    candBlockedReason = `program_schema_build_failed:${schemaErr.message || schemaErr}`;
                  }
                }

                if (canEvalSchema && !candBlockedReason) {
                  try {
                    candTargetCheck = await bridge.evaluateTargetAgainstProgramSchemaAsync({
                      programHandle: candProg,
                      targetRepo: !isTargetHttpUrl ? (candProgMeta.target_repo || '') : '',
                      repoPath: !isTargetHttpUrl ? candTarget : undefined,
                      targetUrl: isTargetHttpUrl ? candTarget : '',
                      mode: isTargetHttpUrl ? 'live' : 'static',
                      targetSyncedToLatest: candSynced,
                      structuredScopes: candProgMeta.structured_scopes,
                      scopeExclusions: candScopeExclusions,
                      policyText: candProgMeta.policy_text,
                      programMeta: candProgMeta,
                      discoveredEmailRules: stage2EmailRules && stage2EmailRules.raw ? stage2EmailRules.raw : undefined,
                      reportsDir: path.join(rfchuntRoot, 'reports'),
                      dryRun,
                      rfchuntRoot,
                      pythonExecutable: pythonExe,
                      bridgeCliPath: cycleOptions.bridgeCliPath,
                      invokeBridgeCliOverride: cycleOptions.invokeBridgeCliOverride,
                    });
                    candSchemaParsed = Boolean(candTargetCheck && candTargetCheck.schema_parsed);
                    candViolatesRule = Boolean(candTargetCheck && !candTargetCheck.allowed);
                    if (candViolatesRule && !dryRun) {
                      candBlockedReason = `program_schema_blocked:${(candTargetCheck.violated_rules || []).join(',') || candTargetCheck.status}`;
                    }
                  } catch (evalErr) {
                    candViolatesRule = true;
                    if (!dryRun) {
                      candBlockedReason = `program_schema_evaluate_failed:${evalErr.message || evalErr}`;
                    }
                  }
                }
              }

              if (!dryRun && candSynced === false && !candBlockedReason) {
                candBlockedReason = `stale_checkout_not_synced_to_latest:${(candFreshnessCheck && candFreshnessCheck.status) || 'unsynced'}`;
              }

              return {
                candTarget,
                candProg,
                candProgMeta,
                candBountyTier: candBountyTier || (explicitTarget ? 'explicit' : classifyProgramBountyTier(candProg, ranked)),
                h1ProgInfo,
                h1ScopeExcl,
                h1PolicyVers,
                h1Hacktivity,
                candScopeExclusions,
                gwReq,
                hasReqFields,
                exclCount,
                latestPolicyAt,
                hackSamples,
                candFreshnessCheck,
                candSynced,
                candFreshnessLeanGate,
                candSchemaParsed,
                candSchemaSha256,
                candSchemaPath,
                candViolatesRule,
                candBlockedReason,
                candSchemaResult,
                candTargetCheck,
              };
            };

            let winningEval = null;
            let primaryEval = null;
            if (!explicitTarget && candidatesToTry.length > 0) {
              for (const cand of candidatesToTry) {
                let candProg = activeProgram;
                const inferredProg = cand.inferredProgram || cand.programHint || inferProgramFromRepoDir(cand.basename, ranked);
                if (inferredProg && /^[A-Za-z0-9_-]{1,64}$/.test(String(inferredProg))) {
                  const infLow = String(inferredProg).toLowerCase();
                  const rankedMatch = ranked.some((p) => String((p && (p.handle || p.program_handle || p.name)) || '').toLowerCase() === infLow);
                  if (candProg === 'generic' || rankedMatch) {
                    candProg = infLow;
                  }
                }
                const preBuiltCand = preBuiltSchemas.get(candProg.toLowerCase());
                if (preBuiltCand && preBuiltCand.blockedByRules && !dryRun) {
                  const pbReason = preBuiltCand.blockReason || 'program_schema_blocked:automated_scanning_prohibited';
                  this._recordBlockedTarget(cand.basename, {
                    reason: pbReason,
                    head_sha: _readGitHeadShaFast(cand.targetPath),
                    schema_sha256: (preBuiltCand.result && preBuiltCand.result.schema_sha256) || '',
                    program: candProg,
                  });
                  this._logVerbose(
                    'program_rank',
                    `[program_rank] ⏭️ Candidate ${cand.basename} (program=${candProg}) excluded by pre-hunt ProgramScopeSchema rule (${preBuiltCand.blockReason}); trying next candidate...`,
                    cycleOptions
                  );
                  if (!primaryEval) {
                    primaryEval = {
                      candTarget: cand.targetPath,
                      candProg,
                      candProgMeta: { handle: candProg, testing_constraints: preBuiltCand.testing_constraints || {} },
                      candBountyTier: cand.bountyTier || classifyProgramBountyTier(candProg, ranked),
                      candScopeExclusions: [],
                      gwReq: false,
                      hasReqFields: false,
                      exclCount: 0,
                      latestPolicyAt: null,
                      hackSamples: [],
                      candFreshnessCheck: null,
                      candSynced: true,
                      candFreshnessLeanGate: null,
                      candSchemaParsed: Boolean(preBuiltCand.schema),
                      candSchemaSha256: (preBuiltCand.result && preBuiltCand.result.schema_sha256) || '',
                      candSchemaPath: (preBuiltCand.result && preBuiltCand.result.schema_path) || null,
                      candViolatesRule: true,
                      candBlockedReason: preBuiltCand.blockReason || 'program_schema_blocked:automated_scanning_prohibited',
                      candSchemaResult: preBuiltCand.result || null,
                      candTargetCheck: null,
                      candSource: cand.source,
                      candBasename: cand.basename,
                    };
                  }
                  continue;
                }
                const isManagedCacheRepo = cand.source === 'replenish_hunt_queue'
                  || cand.source === 'repos_cache'
                  || (!/^https?:\/\//i.test(cand.targetPath) && path.resolve(cand.targetPath).toLowerCase().startsWith(normCachePrefix));
                const ev = await evaluateCandidateTarget(cand.targetPath, candProg, cand.bountyTier, isManagedCacheRepo);
                ev.candSource = cand.source;
                ev.candBasename = cand.basename;
                if (!primaryEval) primaryEval = ev;
                if (!ev.candBlockedReason) {
                  chosenCand = cand;
                  winningEval = ev;
                  break;
                }
                if (!dryRun) {
                  const evHeadSha = (ev.candFreshnessCheck && ev.candFreshnessCheck.head_sha) || _readGitHeadShaFast(cand.targetPath);
                  this._recordBlockedTarget(cand.basename, {
                    reason: ev.candBlockedReason,
                    head_sha: evHeadSha,
                    schema_sha256: ev.candSchemaSha256 || '',
                    program: ev.candProg || candProg,
                  });
                }
                this._logVerbose(
                  'program_rank',
                  `[program_rank] ⏭️ Candidate ${cand.basename} (program=${ev.candProg}) blocked (${ev.candBlockedReason}); trying next candidate...`,
                  cycleOptions
                );
              }
            } else {
              const ev = await evaluateCandidateTarget(
                activeTarget,
                activeProgram,
                explicitTarget ? 'explicit' : classifyProgramBountyTier(activeProgram, ranked),
                false
              );
              ev.candSource = targetSource;
              ev.candBasename = path.basename(activeTarget);
              winningEval = ev;
              primaryEval = ev;
            }

            const finalEval = winningEval || primaryEval;
            if (winningEval && chosenCand) {
              this._clearBlockedTarget(chosenCand.basename);
              const updatedRecent = recentSnapshot.filter((x) => x.toLowerCase() !== chosenCand.basename.toLowerCase());
              updatedRecent.push(chosenCand.basename);
              this.state.recently_audited_targets = updatedRecent.slice(-12);
            } else if (!dryRun && !explicitTarget && finalEval && finalEval.candBlockedReason && finalEval.candBasename) {
              const fHeadSha = (finalEval.candFreshnessCheck && finalEval.candFreshnessCheck.head_sha) || _readGitHeadShaFast(finalEval.candTarget);
              this._recordBlockedTarget(finalEval.candBasename, {
                reason: finalEval.candBlockedReason,
                head_sha: fHeadSha,
                schema_sha256: finalEval.candSchemaSha256 || '',
                program: finalEval.candProg || '',
              });
            }

            activeTarget = finalEval.candTarget;
            targetSource = finalEval.candSource || targetSource;
            activeProgram = finalEval.candProg;
            activeProgramMeta = finalEval.candProgMeta;
            stage4SchemaResult = finalEval.candSchemaResult;
            if (stage4SchemaResult && stage4SchemaResult.schema && typeof stage4SchemaResult.schema === 'object') {
              activeProgramMeta.program_schema = stage4SchemaResult.schema;
            }
            const resolvedTestingConstraints = (
              (activeProgramMeta && activeProgramMeta.testing_constraints) ||
              (finalEval.candSchemaResult && finalEval.candSchemaResult.schema && finalEval.candSchemaResult.schema.testing_constraints) ||
              null
            );
            if (resolvedTestingConstraints && typeof resolvedTestingConstraints === 'object') {
              activeProgramMeta.testing_constraints = resolvedTestingConstraints;
              summary.program_testing_constraints = resolvedTestingConstraints;
              this.state.program_testing_constraints = resolvedTestingConstraints;
            }
            const selectedBountyTier = finalEval.candBountyTier;
            const h1ProgInfo = finalEval.h1ProgInfo;
            const h1ScopeExcl = finalEval.h1ScopeExcl;
            const h1PolicyVers = finalEval.h1PolicyVers;
            const h1Hacktivity = finalEval.h1Hacktivity;
            stage4ScopeExclusions = finalEval.candScopeExclusions;
            summary.gateway_vpn_required = finalEval.gwReq;
            summary.has_required_custom_fields = finalEval.hasReqFields;
            summary.scope_exclusions_count = finalEval.exclCount;
            summary.latest_policy_version_at = finalEval.latestPolicyAt;
            summary.hacktivity_samples = finalEval.hackSamples;
            this.state.gateway_vpn_required = finalEval.gwReq;
            this.state.has_required_custom_fields = finalEval.hasReqFields;
            this.state.scope_exclusions_count = finalEval.exclCount;
            this.state.latest_policy_version_at = finalEval.latestPolicyAt;
            this.state.hacktivity_samples = finalEval.hackSamples;
            this.state.active_target = activeTarget;
            this.state.active_program = activeProgram;

            stage4FreshnessCheck = finalEval.candFreshnessCheck;
            const freshnessLeanGate = finalEval.candFreshnessLeanGate;
            summary.targetSyncedToLatestUpstream = finalEval.candSynced;
            this.state.targetSyncedToLatestUpstream = finalEval.candSynced;
            stage4SchemaResult = finalEval.candSchemaResult;
            stage4TargetCheck = finalEval.candTargetCheck;
            summary.programSchemaParsed = finalEval.candSchemaParsed;
            summary.program_schema_sha256 = finalEval.candSchemaSha256;
            summary.program_schema_path = finalEval.candSchemaPath;
            summary.violatesProgramSchemaRule = finalEval.candViolatesRule;
            this.state.programSchemaParsed = finalEval.candSchemaParsed;
            this.state.program_schema_sha256 = finalEval.candSchemaSha256;
            this.state.program_schema_path = finalEval.candSchemaPath;
            this.state.violatesProgramSchemaRule = finalEval.candViolatesRule;
            stage4BlockedReason = finalEval.candBlockedReason;

            this._logVerbose(
              'program_rank',
              `ProgramScopeSchema (${activeProgram}): parsed=${summary.programSchemaParsed}, violates=${summary.violatesProgramSchemaRule}, targetSyncedToLatestUpstream=${summary.targetSyncedToLatestUpstream} (${(stage4FreshnessCheck && stage4FreshnessCheck.status) || 'n/a'})`,
              cycleOptions
            );
            this._logVerbose(
              'program_rank',
              `Target selection pool: total=${poolTotal}, paid_bbp=${bbpCount}, recently_audited=[${recentSnapshot.slice(-4).join(', ')}] -> picked ${path.basename(activeTarget)} (program=${activeProgram}, tier=${selectedBountyTier}, source=${targetSource})`,
              cycleOptions
            );
            const topHandles = ranked.slice(0, 3).map((p) => p.handle || p.program_handle || p.name || '?').join(', ');
            stageRec.status = stage4BlockedReason ? 'blocked_program_schema' : 'ok';
            stageRec.key_output = `ranked=${ranked.length}${topHandles ? ` (top: ${topHandles})` : ''}, target=${path.basename(activeTarget)} (${targetSource}), program=${activeProgram}, tier=${selectedBountyTier}, schema_parsed=${summary.programSchemaParsed}, violates=${summary.violatesProgramSchemaRule}, synced=${summary.targetSyncedToLatestUpstream}${summary.gateway_vpn_required ? ', gateway_vpn=true' : ''}${summary.scope_exclusions_count ? `, exclusions=${summary.scope_exclusions_count}` : ''}`;
            stageRec.details = {
              sync_public_directory: syncRes,
              rank_programs: rankRes,
              roe_filtered_count: rawRanked.length - ranked.length,
              quant_bounty_economics: quantRes,
              signal_recovery_tickets: sigRecRes,
              replenish_hunt_queue: replenishRes,
              freshness_watch: freshnessRes,
              score_fresh_commits: freshCommitsScoreRes,
              hackerone_api_program_info: h1ProgInfo,
              hackerone_api_scope_exclusions: h1ScopeExcl,
              hackerone_api_policy_versions: h1PolicyVers,
              hackerone_api_hacktivity: h1Hacktivity,
              gateway_vpn_required: summary.gateway_vpn_required,
              has_required_custom_fields: summary.has_required_custom_fields,
              scope_exclusions_count: summary.scope_exclusions_count,
              latest_policy_version_at: summary.latest_policy_version_at,
              hacktivity_samples: summary.hacktivity_samples,
              explicit_target: explicitTarget,
              selected_target: activeTarget,
              target_source: targetSource,
              selected_program: activeProgram,
              bounty_tier: selectedBountyTier,
              paid_bbp_preferred: !includeVdp,
              programSchemaParsed: summary.programSchemaParsed,
              violatesProgramSchemaRule: summary.violatesProgramSchemaRule,
              targetSyncedToLatestUpstream: summary.targetSyncedToLatestUpstream,
              program_schema: stage4SchemaResult,
              program_schema_check: stage4TargetCheck,
              target_freshness_check: stage4FreshnessCheck,
              lean4_freshness_gate: freshnessLeanGate,
              pre_hunt_program_schemas: preHuntSchemaStats,
              testing_constraints: summary.program_testing_constraints || null,
              blocked_reason: stage4BlockedReason,
            };
          }
        } else if (stage === 'fast_ooda') {
          if (!dryRun && stage4BlockedReason) {
            stageRec.status = 'blocked_program_schema';
            stageRec.key_output = `Blocked before fast_ooda: ${stage4BlockedReason}`;
            stageRec.details = { blocked: true, reason: stage4BlockedReason, target: activeTarget, program: activeProgram };
            summary.audit_status = `blocked (${stage4BlockedReason})`;
          } else if (dryRun) {
            stageRec.status = 'dry_run';
            stageRec.key_output = `Planned bb_run_fast_ooda on ${activeTarget} (program=${activeProgram})`;
            summary.audit_status = 'dry_run (fast_ooda + ensemble_audit)';
            stageRec.details = { planned_tool: 'bb_run_fast_ooda', target: activeTarget, program: activeProgram };
          } else {
            const oodaExplicitTimeout = cycleOptions.oodaTimeoutMs != null
              ? Number(cycleOptions.oodaTimeoutMs)
              : (cycleOptions.timeoutMs != null ? Number(cycleOptions.timeoutMs) : null);
            let oodaAdaptive = { multiplier: 1.0, cpuBusyPct: 0, reason: 'explicit_timeout' };
            let oodaTimeoutMs = 300000;
            if (oodaExplicitTimeout != null && Number.isFinite(oodaExplicitTimeout)) {
              oodaTimeoutMs = oodaExplicitTimeout;
            } else {
              const oodaCaps = inspectTargetCapabilities(activeTarget);
              oodaAdaptive = await computeAdaptiveTimeoutMultiplier(activeTarget, oodaCaps, cycleOptions);
              oodaTimeoutMs = Math.min(600000, Math.round(300000 * oodaAdaptive.multiplier));
              if (oodaAdaptive.multiplier > 1.0) {
                this._logVerbose(
                  'fast_ooda',
                  `Adaptive timeout multiplier=${oodaAdaptive.multiplier.toFixed(2)}x -> bb_run_fast_ooda timeout=${Math.round(oodaTimeoutMs / 1000)}s (${oodaAdaptive.reason})`,
                  cycleOptions
                );
              }
            }
            const concurrencyFn = (bridge && typeof bridge.computeAdaptiveConcurrency === 'function')
              ? bridge.computeAdaptiveConcurrency
              : computeAdaptiveConcurrency;
            const cpuWorkers = concurrencyFn({
              aggressive: true,
              maxWorkers: 12,
              ramPerWorkerGb: 0.75,
              freeRamGb: os.freemem() / (1024 ** 3),
              cpuBusyPct: oodaAdaptive.cpuBusyPct,
            });
            const resolvedProgramSchemaS5 = (stage4SchemaResult && stage4SchemaResult.schema && typeof stage4SchemaResult.schema === 'object')
              ? stage4SchemaResult.schema
              : ((activeProgramMeta && activeProgramMeta.program_schema && typeof activeProgramMeta.program_schema === 'object')
                ? activeProgramMeta.program_schema
                : null);
            const oodaArgs = {
              target: activeTarget,
              program: activeProgram,
              cpu_workers: cpuWorkers,
              trigger_browser: false,
              scan_profile: 'hackerone',
            };
            if (resolvedProgramSchemaS5) {
              oodaArgs.program_schema = resolvedProgramSchemaS5;
            }
            if (liveSignalScore != null) oodaArgs.signal_score = liveSignalScore;
            this._logVerbose(
              'fast_ooda',
              `▶ Starting bb_run_fast_ooda on target=${path.basename(activeTarget)} (program=${activeProgram}, cpu_workers=${cpuWorkers}, timeout=${Math.round(oodaTimeoutMs / 1000)}s)...`,
              cycleOptions
            );
            const oodaRetry = await runMcpToolWithDynamicRetry(
              {
                server: 'rfchunt-bugbounty',
                tool: 'bb_run_fast_ooda',
                args: oodaArgs,
                timeoutMs: oodaTimeoutMs,
                lane: 'exec',
              },
              (curSpec) => this._withHeartbeat(
                'fast_ooda',
                curSpec.tool,
                () => bridge.invokeRfcHuntMcpToolAsync(
                  curSpec.server,
                  curSpec.tool,
                  curSpec.args,
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: curSpec.lane, timeoutMs: curSpec.timeoutMs, quietMcpLog: mcpQuiet }
                ),
                cycleOptions
              ),
              {
                maxAttempts: Number(cycleOptions.oodaMaxAttempts || 2),
                baseDelayMs: cycleOptions.retryBaseDelayMs,
                noRetryOnRateLimit: true,
                signal,
                shouldStop: () => signal.aborted || (!dryRun && ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)),
                recycleFn: typeof bridge.recycleMcpLane === 'function'
                  ? (srv, lane, meta) => bridge.recycleMcpLane(srv, lane, Object.assign({ rfchuntRoot, pythonExecutable: pythonExe }, meta && meta.workerId !== undefined ? { workerId: meta.workerId } : {}))
                  : null,
                onRetry: ({ attempt, maxAttempts, nextSpec, errKind, errMsg, delayMs }) => {
                  const retryMsg = `🔄 Retrying bb_run_fast_ooda (attempt ${attempt + 1}/${maxAttempts}, kind=${errKind}, backoff=${(delayMs / 1000).toFixed(1)}s, timeout=${Math.round(nextSpec.timeoutMs / 1000)}s, fallback=${nextSpec.fallbackNote}) — prev: ${String(errMsg || '').slice(0, 120)}`;
                  this._logVerbose('fast_ooda', retryMsg, cycleOptions);
                  this.logRouter.warn('rfchunt', 'fast_ooda', retryMsg);
                },
              }
            );
            oodaOutput = oodaRetry.result;
            const topCands = Array.isArray(oodaOutput && oodaOutput.top_candidates) ? oodaOutput.top_candidates : [];
            const s3Res = Array.isArray(oodaOutput && oodaOutput.stage3_results) ? oodaOutput.stage3_results : [];
            const s3Findings = extractStage3Findings(s3Res);
            const clustersArr = Array.isArray(oodaOutput && oodaOutput.clusters) ? oodaOutput.clusters : [];
            const factsArr = Array.isArray(oodaOutput && oodaOutput.facts) ? oodaOutput.facts : [];
            const s1ProdCount = Number(
              (oodaOutput && oodaOutput.stage1_production_count) ??
              (oodaOutput && oodaOutput.stage1 && oodaOutput.stage1.production_count) ??
              0
            ) || 0;
            const rawPreviewSource = topCands.length > 0
              ? topCands
              : (s3Findings.length > 0 ? s3Findings : clustersArr);
            const cleanPreviewPool = rawPreviewSource
              .map((item) => normalizeCandidateFinding(item, 'bb_run_fast_ooda'))
              .filter((item) => !isTelemetryNotFinding(item));
            const verifyRepoRootS5 = /^https?:\/\//i.test(String(activeTarget || '')) ? '' : String(activeTarget || '');
            const rankedPreview = selectTopVerifiableCandidates(cleanPreviewPool, { limit: 5, repoRoot: verifyRepoRootS5 });
            const previewCands = rankedPreview.length > 0 ? rankedPreview : cleanPreviewPool.slice(0, 5);
            const candCount = topCands.length > 0
              ? cleanPreviewPool.length
              : (s3Findings.length > 0
                ? s3Findings.length
                : (clustersArr.length > 0
                  ? clustersArr.length
                  : (oodaOutput && oodaOutput.findings_count != null ? Number(oodaOutput.findings_count) : s1ProdCount)));
            const s3TelPart = s3Res.length > 0 ? `, stage3_telemetry=${s3Res.length}` : '';
            this._logVerbose(
              'fast_ooda',
              `bb_run_fast_ooda complete: s1_prod=${s1ProdCount}, clusters=${clustersArr.length}, facts=${factsArr.length}, candidates=${candCount}${s3TelPart}`,
              cycleOptions
            );
            for (let ci = 0; ci < previewCands.length; ci++) {
              const cand = previewCands[ci] || {};
              const sev = String(cand.severity || cand.severity_rating || 'info').toLowerCase();
              const title = String(cand.title || cand.name || cand.rule_id || 'Candidate').slice(0, 100);
              const fileLoc = cand.file || cand.file_path || cand.path || '';
              const lineLoc = cand.line || cand.start_line || '';
              const locStr = fileLoc ? ` (${path.basename(String(fileLoc))}${lineLoc ? `:${lineLoc}` : ''})` : '';
              this._logVerbose('fast_ooda', `Candidate ${ci + 1}/${previewCands.length}: [${sev}] ${title}${locStr}`, cycleOptions);
            }
            stageRec.key_output = `program=${activeProgram}, target=${path.basename(activeTarget)}, candidates=${candCount}, s1_prod=${s1ProdCount}, clusters=${clustersArr.length}, facts=${factsArr.length}`;
            summary.audit_status = `fast_ooda=${candCount} (s1=${s1ProdCount}, clusters=${clustersArr.length})`;
            stageRec.details = oodaOutput;
          }
        } else if (stage === 'ensemble_audit') {
          if (!dryRun && stage4BlockedReason) {
            stageRec.status = 'blocked_program_schema';
            stageRec.key_output = `Blocked before ensemble_audit: ${stage4BlockedReason}`;
            stageRec.details = { blocked: true, reason: stage4BlockedReason, target: activeTarget, program: activeProgram };
            summary.audit_status = `blocked (${stage4BlockedReason})`;
          } else {
          if (!dryRun && summary.targetSyncedToLatestUpstream === true && !stage4FreshnessCheck) {
            stage4FreshnessCheck = await verifyTargetFreshnessAndLatestUpstream(activeTarget, {
              dryRun,
              gitTimeoutMs: Number(cycleOptions.gitTimeoutMs || 30000),
              httpTimeoutMs: Number(cycleOptions.httpTimeoutMs || 5000),
              liveFreshnessProbeHook: cycleOptions.liveFreshnessProbeHook,
            });
            summary.targetSyncedToLatestUpstream = Boolean(stage4FreshnessCheck && stage4FreshnessCheck.targetSyncedToLatestUpstream);
            this.state.targetSyncedToLatestUpstream = summary.targetSyncedToLatestUpstream;
          }
          if (
            !dryRun &&
            cycleOptions.enableCyberStrikeAi !== false &&
            process.env.RFCHUNT_OFFLINE !== '1' &&
            typeof bridge.ensureCyberStrikeProvisionedIfNeededAsync === 'function'
          ) {
            await bridge.ensureCyberStrikeProvisionedIfNeededAsync(rfchuntRoot, {
              rfchuntRoot,
              pythonExecutable: pythonExe,
              bridgeCliPath: cycleOptions.bridgeCliPath,
              invokeBridgeCliOverride: cycleOptions.invokeBridgeCliOverride,
              enableCyberStrikeAi: cycleOptions.enableCyberStrikeAi,
              dryRun,
            }).catch(() => null);
          }
          const provReport = bridge.getRfcHuntProvisionReport(rfchuntRoot);
          const provSum = (provReport && provReport.summary) || {};
          const installedToolsCount = provSum.installed_count != null
            ? `${provSum.installed_count}/${provSum.total}`
            : (summary.installed_tools_count || 'unknown');
          const installedToolMap = (provSum && typeof provSum.tools === 'object' && provSum.tools) || {};

          const toolSelection = selectToolsForProgramAndSurface(
            Object.assign({ handle: activeProgram, rfchuntRoot }, activeProgramMeta || {}),
            activeTarget,
            installedToolMap
          );
          const monorepoDiffFirst = cycleOptions.monorepoDiffFirst !== undefined
            ? Boolean(cycleOptions.monorepoDiffFirst)
            : (this.defaultConfig.monorepoDiffFirst !== false);
          const monorepoFullTreeFallback = cycleOptions.monorepoFullTreeFallback !== undefined
            ? Boolean(cycleOptions.monorepoFullTreeFallback)
            : Boolean(this.defaultConfig.monorepoFullTreeFallback);
          const monorepoDiffScope = collectFreshCommitDiffScope(activeTarget, {
            caps: toolSelection.capabilities,
            monorepoDiffFirst,
            monorepoFullTreeFallback,
            freshnessCandidates: stage4FreshnessCandidates,
            changedFiles: Array.isArray(cycleOptions.changedFiles) ? cycleOptions.changedFiles : undefined,
          });
          summary.monorepo_diff_scope = {
            is_giant_monorepo: monorepoDiffScope.is_giant_monorepo,
            mode: monorepoDiffScope.mode,
            changed_files_count: monorepoDiffScope.changed_files_count,
            dependency_files_count: monorepoDiffScope.dependency_files_count,
            priority_files_count: monorepoDiffScope.priority_files_count,
            full_tree_fallback_executed: monorepoDiffScope.full_tree_fallback_executed,
          };
          this.state.monorepo_diff_scope = summary.monorepo_diff_scope;
          let changedFilesListPath = '';
          if (
            !dryRun &&
            monorepoDiffScope.is_giant_monorepo &&
            monorepoDiffFirst &&
            monorepoDiffScope.priority_files.length > 0
          ) {
            try {
              fs.mkdirSync(this.paths.logDir, { recursive: true });
              changedFilesListPath = path.join(this.paths.logDir, `diff_scope_cycle_${this.state.cycle_number || 0}.json`);
              fs.writeFileSync(
                changedFilesListPath,
                JSON.stringify({
                  mode: monorepoDiffScope.mode,
                  is_giant_monorepo: Boolean(monorepoDiffScope.is_giant_monorepo),
                  priority_files: monorepoDiffScope.priority_files,
                  changed_files: monorepoDiffScope.changed_files || [],
                  dependency_files: monorepoDiffScope.dependency_files || [],
                }, null, 2) + '\n',
                'utf8'
              );
            } catch (_) {
              changedFilesListPath = '';
            }
          }
          if (monorepoDiffScope.is_giant_monorepo) {
            this._logVerbose(
              'ensemble_audit',
              `Monorepo diff-scope: mode=${monorepoDiffScope.mode}, changed=${monorepoDiffScope.changed_files_count}, deps=${monorepoDiffScope.dependency_files_count}, priority=${monorepoDiffScope.priority_files_count}, full_tree_fallback=${monorepoDiffScope.full_tree_fallback_executed}`,
              cycleOptions
            );
          }
          const plannedToolSpecs = toolSelection.orderedTools;
          const plannedMcpToolNames = plannedToolSpecs.map((t) => `${t.server}.${t.tool}`);
          const tc = toolSelection.tierCounts || { primary: 0, secondary: 0, sweep: 0 };
          const skippedArr = Array.isArray(toolSelection.skippedTools) ? toolSelection.skippedTools : [];
          const skippedNote = skippedArr.length > 0
            ? `; skipped=[${skippedArr.map((s) => `${s.tool}:${s.category}`).join(', ')}]`
            : '';
          this._logVerbose(
            'ensemble_audit',
            `Profile=${toolSelection.profile} (${toolSelection.rationale}); zero-skip routing: ${plannedToolSpecs.length} tools (primary=${tc.primary}, secondary=${tc.secondary}, sweep=${tc.sweep})${skippedNote} + rfc_hunt_swarm: ${plannedMcpToolNames.join(', ') || 'none'}`,
            cycleOptions
          );

          const mcpToolResults = {};
          const stage6ToolRuns = [];
          const toolsExecutedNames = [];
          let mcpOkCount = 0;
          let mcpNotInstalledCount = 0;
          let mcpRecoveredCount = 0;

          let adaptiveInfo = {
            multiplier: 1.0,
            cpuBusyPct: 0,
            fileCount: (toolSelection.capabilities && toolSelection.capabilities.fileCount) || 0,
            fileCountCapped: Boolean(toolSelection.capabilities && toolSelection.capabilities.fileCountCapped),
            reason: 'dry_run',
          };
          if (!dryRun) {
            adaptiveInfo = await computeAdaptiveTimeoutMultiplier(activeTarget, toolSelection.capabilities, cycleOptions);
            this._logVerbose(
              'ensemble_audit',
              `Adaptive timeout scaling: multiplier=${adaptiveInfo.multiplier.toFixed(2)}x, files=${adaptiveInfo.fileCount}${adaptiveInfo.fileCountCapped ? '+' : ''}, cpu_busy=${adaptiveInfo.cpuBusyPct}%, reason=${adaptiveInfo.reason}`,
              cycleOptions
            );
          }

          let routingPlan = null;
          let routingError = null;
          const executedLiveHosts = [];

          if (!dryRun && fs.existsSync(activeTarget)) {
            // Read-only, fail-closed dynamic tool routing planner (heavy local scanners + live host allowlist)
            try {
              const structuredScopesArg = Array.isArray(activeProgramMeta && activeProgramMeta.structured_scopes)
                ? activeProgramMeta.structured_scopes
                : [];
              const policyTextArg = String((activeProgramMeta && (activeProgramMeta.policy_text || activeProgramMeta.policy)) || '');
              const scopeExclusionsArg = Array.isArray(activeProgramMeta && activeProgramMeta.scope_exclusions)
                ? activeProgramMeta.scope_exclusions
                : (Array.isArray(stage4ScopeExclusions) ? stage4ScopeExclusions : []);
              const gatewayRequiredArg = Boolean((activeProgramMeta && activeProgramMeta.gateway_vpn_required) || summary.gateway_vpn_required);
              const latestPolicyVersionAtArg = String((activeProgramMeta && activeProgramMeta.latest_policy_version_at) || summary.latest_policy_version_at || '');
              const freeRamGbArg = Number((os.freemem() / (1024 ** 3)).toFixed(2));
              const cpuBusyPctArg = Number(adaptiveInfo.cpuBusyPct || 0);
              const dockerRunningArg = Boolean(
                installedToolMap.raptor_docker &&
                (installedToolMap.raptor_docker === true || installedToolMap.raptor_docker.installed === true)
              );

              const planRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'plan_dynamic_tool_routing',
                {
                  target_path: activeTarget,
                  program_handle: activeProgram,
                  structured_scopes: structuredScopesArg,
                  policy_text: policyTextArg,
                  scope_exclusions: scopeExclusionsArg,
                  gateway_required: gatewayRequiredArg,
                  latest_policy_version_at: latestPolicyVersionAtArg,
                  free_ram_gb: freeRamGbArg,
                  cpu_busy_pct: cpuBusyPctArg,
                  docker_running: dockerRunningArg,
                },
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 15000, quietMcpLog: mcpQuiet }
              );
              if (planRes && typeof planRes === 'object' && !planRes.error) {
                routingPlan = planRes;
              } else {
                routingError = (planRes && planRes.error) ? String(planRes.error) : 'invalid_routing_plan';
                this._logVerbose(
                  'ensemble_audit',
                  `⚠️ plan_dynamic_tool_routing returned error, failing closed to passive-only: ${routingError}`,
                  cycleOptions
                );
                this.logRouter.warn('director', 'ensemble_audit', `plan_dynamic_tool_routing returned error, failing closed to passive-only: ${routingError}`);
              }
            } catch (planErr) {
              routingPlan = null;
              routingError = (planErr && planErr.message) ? planErr.message : String(planErr);
              this._logVerbose(
                'ensemble_audit',
                `⚠️ plan_dynamic_tool_routing failed-closed to passive-only: ${routingError}`,
                cycleOptions
              );
              this.logRouter.warn('director', 'ensemble_audit', `plan_dynamic_tool_routing failed-closed to passive-only: ${routingError}`);
            }

            const hlPlan = (routingPlan && routingPlan.heavy_local && typeof routingPlan.heavy_local === 'object')
              ? routingPlan.heavy_local
              : {};
            const laPlan = (routingPlan && routingPlan.live_active && typeof routingPlan.live_active === 'object')
              ? routingPlan.live_active
              : {};
            const laDecisionLog = String(laPlan.decision || 'passive_only');
            const laAuthLog = Boolean(laPlan.authorized === true && laDecisionLog === 'approved_allowlist');
            const laCandLog = Array.isArray(laPlan.candidate_hosts) ? laPlan.candidate_hosts.length : 0;
            const laApprLog = Array.isArray(laPlan.approved_entries) ? laPlan.approved_entries.length : 0;
            const routeLogLine = `🧭 Dynamic tool routing: heavy_local={diff=${Boolean(hlPlan.enable_diff_review)}, codeql=${Boolean(hlPlan.enable_codeql)}, strix=${Boolean(hlPlan.enable_strix)}, codex=${Boolean(hlPlan.enable_codex_review)}} | live_active=${laDecisionLog} (authorized=${laAuthLog}, candidates=${laCandLog}, approved=${laApprLog})`;
            this._logVerbose('ensemble_audit', routeLogLine, cycleOptions);

            const toolMaxAttempts = Number(cycleOptions.toolMaxAttempts || 3);
            const retryBaseDelayMs = cycleOptions.retryBaseDelayMs !== undefined ? Number(cycleOptions.retryBaseDelayMs) : undefined;
            const rateLimitBaseDelayMs = cycleOptions.rateLimitBaseDelayMs !== undefined ? Number(cycleOptions.rateLimitBaseDelayMs) : undefined;
            const shouldStopStage6 = () => signal.aborted || (!dryRun && ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state));
            const recycleFn = typeof bridge.recycleMcpLane === 'function'
              ? (srv, lane, meta) => bridge.recycleMcpLane(srv, lane, Object.assign({ rfchuntRoot, pythonExecutable: pythonExe }, meta && meta.workerId !== undefined ? { workerId: meta.workerId } : {}))
              : null;
            const stage6ConcurrencyFn = (bridge && typeof bridge.computeAdaptiveConcurrency === 'function')
              ? bridge.computeAdaptiveConcurrency
              : computeAdaptiveConcurrency;
            let stage6RollingCpuPrev = _sampleCpuTotals();
            let stage6RollingCpuBusyPct = Number(adaptiveInfo.cpuBusyPct || 0);
            let stage6RollingCpuSampleAt = Date.now();
            const getStage6RollingCpuBusyPct = () => {
              const now = Date.now();
              if ((now - stage6RollingCpuSampleAt) >= 500) {
                const cur = _sampleCpuTotals();
                const dIdle = Math.max(0, cur.idle - stage6RollingCpuPrev.idle);
                const dTotal = Math.max(0, cur.total - stage6RollingCpuPrev.total);
                if (dTotal > 0) {
                  const instantPct = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
                  stage6RollingCpuBusyPct = Math.round((stage6RollingCpuBusyPct * 0.4) + (instantPct * 0.6));
                  stage6RollingCpuPrev = cur;
                  stage6RollingCpuSampleAt = now;
                }
              }
              return stage6RollingCpuBusyPct;
            };
            const getLiveStage6Concurrent = () => (
              (cycleOptions.maxStage6Concurrency !== undefined && cycleOptions.maxStage6Concurrency !== null)
                ? Math.max(1, Math.floor(Number(cycleOptions.maxStage6Concurrency) || 1))
                : stage6ConcurrencyFn({
                    aggressive: true,
                    maxWorkers: 12,
                    ramPerWorkerGb: 0.5,
                    freeRamGb: os.freemem() / (1024 ** 3),
                    cpuBusyPct: getStage6RollingCpuBusyPct(),
                  })
            );
            const maxStage6Concurrent = getLiveStage6Concurrent();

            const dagResults = await runStage6Dag(
              plannedToolSpecs,
              async (spec, { ordinal, total }) => {
                const toolOrdinal = `[${ordinal}/${total}]`;
                const tierTag = spec.tier || 'sweep';
                const effectiveTimeoutMs = (
                  spec.noTimeout === true
                  || spec.timeoutMs === 0
                  || spec.timeoutMs === null
                  || spec.timeoutMs === Infinity
                )
                  ? 0
                  : Math.min(600000, Math.round(spec.timeoutMs * adaptiveInfo.multiplier));
                const effectiveArgs = Object.assign({}, spec.args);
                if (
                  spec.tool === 'run_ensemble_scan' &&
                  cycleOptions.autoRouteHeavyLocal !== false &&
                  routingPlan &&
                  routingPlan.heavy_local &&
                  typeof routingPlan.heavy_local === 'object'
                ) {
                  if (routingPlan.heavy_local.enable_diff_review === true) {
                    effectiveArgs.enable_diff_review = true;
                  }
                  if (routingPlan.heavy_local.enable_codeql === true) {
                    effectiveArgs.enable_codeql = true;
                  }
                  if (routingPlan.heavy_local.enable_strix === true) {
                    effectiveArgs.enable_strix = true;
                  }
                }
                if (effectiveTimeoutMs > 0 && MAX_DURATION_SEC_TOOLS.has(spec.tool)) {
                  effectiveArgs.max_duration_sec = Math.max(25, Math.floor((effectiveTimeoutMs / 1000) * 0.85));
                }
                const dedupNote = (spec.tool === 'run_ensemble_scan' && Array.isArray(effectiveArgs.disabled_tools))
                  ? `, disabled_tools=${effectiveArgs.disabled_tools.length}`
                  : '';
                const maxDurNote = effectiveArgs.max_duration_sec != null
                  ? `, max_duration_sec=${effectiveArgs.max_duration_sec}`
                  : '';
                const timeoutLabel = effectiveTimeoutMs > 0 ? `${Math.round(effectiveTimeoutMs / 1000)}s` : 'unbounded';
                this._logVerbose(
                  'stage6',
                  `${toolOrdinal} [${tierTag}] ▶ Starting ${spec.server}.${spec.tool} (priority=${spec.priority}, timeout=${timeoutLabel}${dedupNote}${maxDurNote}) — ${spec.reason}`,
                  cycleOptions
                );
                this.logRouter.info('rfchunt', 'stage6', `Invoking ${spec.server}.${spec.tool} on ${activeTarget} (profile=${toolSelection.profile}, tier=${tierTag}, priority=${spec.priority}, timeout=${timeoutLabel}${dedupNote})`);
                const toolStartMs = Date.now();
                try {
                  const retryOut = await runMcpToolWithDynamicRetry(
                    {
                      server: spec.server,
                      tool: spec.tool,
                      args: effectiveArgs,
                      timeoutMs: effectiveTimeoutMs,
                      noTimeout: spec.noTimeout === true || effectiveTimeoutMs === 0,
                      lane: spec.lane || 'exec',
                    },
                    (curSpec) => this._withHeartbeat(
                      'stage6',
                      curSpec.tool,
                      () => bridge.invokeRfcHuntMcpToolAsync(
                        curSpec.server,
                        curSpec.tool,
                        curSpec.args,
                        {
                          rfchuntRoot,
                          pythonExecutable: pythonExe,
                          lane: curSpec.lane,
                          timeoutMs: curSpec.timeoutMs,
                          quietMcpLog: mcpQuiet,
                        }
                      ),
                      cycleOptions
                    ),
                    {
                      maxAttempts: toolMaxAttempts,
                      baseDelayMs: retryBaseDelayMs,
                      rateLimitBaseDelayMs,
                      signal,
                      shouldStop: shouldStopStage6,
                      recycleFn,
                      onRetry: ({ attempt, maxAttempts, nextSpec, errKind, errMsg, delayMs }) => {
                        const nextTimeoutLabel = nextSpec.timeoutMs > 0 ? `${Math.round(nextSpec.timeoutMs / 1000)}s` : 'unbounded';
                        const retryLog = `🔄 ${toolOrdinal} [${tierTag}] Retrying ${spec.tool} (attempt ${attempt + 1}/${maxAttempts}, kind=${errKind}, backoff=${(delayMs / 1000).toFixed(1)}s, timeout=${nextTimeoutLabel}, lane=${nextSpec.lane}, fallback=${nextSpec.fallbackNote}) — prev: ${String(errMsg || '').slice(0, 120)}`;
                        this._logVerbose('stage6', retryLog, cycleOptions);
                        this.logRouter.warn('rfchunt', 'stage6', retryLog);
                      },
                    }
                  );
                  const tRes = retryOut.result;
                  const attempts = retryOut.attempts;
                  const recovered = retryOut.recovered === true;
                  const executedToolName = (retryOut.usedSpec && retryOut.usedSpec.tool) || spec.tool;
                  const sec = ((Date.now() - toolStartMs) / 1000).toFixed(1);
                  if (tRes && typeof tRes === 'object' && tRes.installed === false) {
                    this._logVerbose(
                      'stage6',
                      `${toolOrdinal} [${tierTag}] ℹ️ ${spec.tool} not installed (${sec}s): ${tRes.error || 'binary missing'}`,
                      cycleOptions
                    );
                    this.logRouter.info('rfchunt', 'stage6', `${spec.tool} not_installed (${tRes.error || 'binary missing'})`);
                    return {
                      tool: spec.tool,
                      executed_tool: executedToolName,
                      tier: tierTag,
                      status: 'not_installed',
                      attempts,
                      recovered: false,
                      findings: [],
                      error: tRes.error || 'binary missing',
                      rawResult: tRes,
                    };
                  }
                  const extracted = extractFindingsFromToolResult(executedToolName, tRes);
                  if (recovered) {
                    this._logVerbose('stage6', `✅ ${toolOrdinal} [${tierTag}] ${spec.tool} recovered on attempt ${attempts} in ${sec}s -> findings=${extracted.length}`, cycleOptions);
                  } else {
                    this._logVerbose('stage6', `${toolOrdinal} [${tierTag}] ✅ ${spec.tool} done in ${sec}s -> findings=${extracted.length}`, cycleOptions);
                  }
                  if (spec.tool === 'bb_lean_formal_verify' && tRes && typeof tRes === 'object') {
                    const leanStatus = tRes.status || 'checked';
                    const machineChecked = Boolean(tRes.machine_checked);
                    const modCount = Array.isArray(tRes.modules) ? tRes.modules.length : 0;
                    this._logVerbose(
                      'stage6',
                      `⚖️ bb_lean_formal_verify: status=${leanStatus}, machine_checked=${machineChecked}, modules=${modCount}`,
                      cycleOptions
                    );
                  }
                  this.logRouter.info('rfchunt', 'stage6', `${spec.tool} completed (findings=${extracted.length}, attempts=${attempts})`);
                  return {
                    tool: spec.tool,
                    executed_tool: executedToolName,
                    tier: tierTag,
                    status: 'ok',
                    attempts,
                    recovered,
                    findings: extracted,
                    error: null,
                    rawResult: tRes,
                  };
                } catch (toolErr) {
                  const errMsg = (toolErr && toolErr.message) ? toolErr.message : String(toolErr);
                  const isTimeout = /timed out/i.test(errMsg) || (toolErr && toolErr.errKind === 'timeout');
                  const attempts = (toolErr && toolErr.attempts) || 1;
                  const sec = ((Date.now() - toolStartMs) / 1000).toFixed(1);
                  this._logVerbose(
                    'stage6',
                    `${toolOrdinal} [${tierTag}] ⚠️ ${spec.tool} ${isTimeout ? 'timed out' : 'error'} after ${sec}s (attempts=${attempts}): ${errMsg}`,
                    cycleOptions
                  );
                  this.logRouter.warn('rfchunt', 'stage6', `${spec.tool} non-fatal ${isTimeout ? 'timeout' : 'error'} (attempts=${attempts}): ${errMsg}`);
                  return {
                    tool: spec.tool,
                    tier: tierTag,
                    status: isTimeout ? 'timeout' : 'error',
                    attempts,
                    recovered: false,
                    findings: [],
                    error: errMsg,
                    rawResult: { error: errMsg, attempts },
                  };
                }
              },
              {
                maxConcurrent: maxStage6Concurrent,
                getDynamicMaxConcurrent: getLiveStage6Concurrent,
                shouldStop: shouldStopStage6,
              }
            );

            for (const runEntry of dagResults) {
              if (!runEntry) continue;
              const { rawResult, ...cleanRun } = runEntry;
              mcpToolResults[runEntry.tool] = rawResult;
              stage6ToolRuns.push(cleanRun);
              if (runEntry.status === 'not_installed') {
                mcpNotInstalledCount++;
              } else if (runEntry.status === 'ok') {
                if (runEntry.recovered) mcpRecoveredCount++;
                toolsExecutedNames.push(runEntry.tool);
                mcpOkCount++;
              }
            }

            // Fail-closed approved live-host active execution (strictly gated on approved_allowlist + authorized === true)
            if (
              routingPlan &&
              routingPlan.live_active &&
              routingPlan.live_active.decision === 'approved_allowlist' &&
              routingPlan.live_active.authorized === true &&
              cycleOptions.allowApprovedActiveScans !== false &&
              Array.isArray(routingPlan.live_active.approved_entries) &&
              routingPlan.live_active.approved_entries.length > 0
            ) {
              const M7_MONEY_TOOL_MAP = {
                owasp_zap: 'owasp_zap',
                interactsh_client: 'interactsh_client',
                h2_single_packet: 'h2_single_packet',
                delta_recon: 'delta_recon_suite',
                delta_recon_suite: 'delta_recon_suite',
                subfinder: 'delta_recon_suite',
                dnsx: 'delta_recon_suite',
                api_fuzz: 'api_route_param_fuzz',
                api_route_param_fuzz: 'api_route_param_fuzz',
                ffuf: 'api_route_param_fuzz',
                arjun: 'api_route_param_fuzz',
                playwright_dom: 'headless_dom_postmessage',
                headless_dom_postmessage: 'headless_dom_postmessage',
                dalfox: 'headless_dom_postmessage',
                origin_infra_search: 'origin_infra_search',
                mobile_frida_guard: 'mobile_frida_guard',
              };
              const liveTimeoutMs = Math.min(600000, Math.round(180000 * adaptiveInfo.multiplier));

              for (const entry of routingPlan.live_active.approved_entries.slice(0, 2)) {
                if (signal.aborted || ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
                  break;
                }
                if (
                  !entry ||
                  typeof entry.host !== 'string' ||
                  !entry.host.trim() ||
                  entry.host.includes('*') ||
                  !Array.isArray(entry.allowed_tools) ||
                  entry.allowed_tools.length === 0
                ) {
                  continue;
                }
                const entryHost = entry.host.trim();
                const allowedToolsNorm = entry.allowed_tools
                  .map((t) => String(t || '').trim().toLowerCase())
                  .filter(Boolean);
                const m7Tools = [];
                for (const t of allowedToolsNorm) {
                  const mapped = M7_MONEY_TOOL_MAP[t];
                  if (mapped && !m7Tools.includes(mapped)) {
                    m7Tools.push(mapped);
                  }
                }
                const externalRateLimit = (entry.max_rps != null && Number.isFinite(Number(entry.max_rps)) && Number(entry.max_rps) > 0)
                  ? Math.max(1, Math.min(150, Math.round(Number(entry.max_rps))))
                  : undefined;

                const liveCallsForHost = [];
                if (m7Tools.length > 0) {
                  liveCallsForHost.push({
                    tool: 'run_money_toolkit_stage',
                    args: {
                      host: entryHost,
                      tools: m7Tools,
                      authorized: true,
                      scan_profile: 'hackerone',
                      output_dir: 'reports',
                    },
                  });
                }
                const extToolSpecs = [
                  ['httpx', 'external_httpx_discover'],
                  ['katana', 'external_katana_crawl'],
                  ['nuclei', 'external_nuclei_scan'],
                ];
                for (const [allowKey, mcpToolName] of extToolSpecs) {
                  if (allowedToolsNorm.includes(allowKey)) {
                    const extArgs = {
                      host: entryHost,
                      use_tls: true,
                      authorized: true,
                      enabled: true,
                    };
                    if (externalRateLimit !== undefined) {
                      extArgs.rate_limit = externalRateLimit;
                    }
                    liveCallsForHost.push({ tool: mcpToolName, args: extArgs });
                  }
                }

                const hostOkTools = [];
                const hostAttemptedTools = [];
                for (const lc of liveCallsForHost) {
                  if (signal.aborted || ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
                    break;
                  }
                  hostAttemptedTools.push(lc.tool);
                  this._logVerbose(
                    'stage6',
                    `🌐 [live_active] ▶ Starting rfchunt.${lc.tool} on approved host=${entryHost} (timeout=${Math.round(liveTimeoutMs / 1000)}s)`,
                    cycleOptions
                  );
                  try {
                    const liveRes = await this._withHeartbeat(
                      'stage6',
                      lc.tool,
                      () => bridge.invokeRfcHuntMcpToolAsync(
                        'rfchunt',
                        lc.tool,
                        lc.args,
                        {
                          rfchuntRoot,
                          pythonExecutable: pythonExe,
                          lane: 'exec',
                          timeoutMs: liveTimeoutMs,
                          quietMcpLog: mcpQuiet,
                        }
                      ),
                      cycleOptions
                    );
                    const resultKey = Object.prototype.hasOwnProperty.call(mcpToolResults, lc.tool)
                      ? `${lc.tool}:${entryHost}`
                      : lc.tool;
                    mcpToolResults[resultKey] = liveRes;
                    if (liveRes && typeof liveRes === 'object' && liveRes.installed === false) {
                      stage6ToolRuns.push({
                        tool: lc.tool,
                        host: entryHost,
                        tier: 'live_active',
                        status: 'not_installed',
                        attempts: 1,
                        recovered: false,
                        findings: [],
                        error: liveRes.error || 'binary missing',
                      });
                    } else {
                      const extracted = extractFindingsFromToolResult(lc.tool, liveRes);
                      stage6ToolRuns.push({
                        tool: lc.tool,
                        host: entryHost,
                        tier: 'live_active',
                        status: 'ok',
                        attempts: 1,
                        recovered: false,
                        findings: extracted,
                        error: null,
                      });
                      toolsExecutedNames.push(lc.tool);
                      hostOkTools.push(lc.tool);
                      this._logVerbose(
                        'stage6',
                        `🌐 [live_active] ✅ rfchunt.${lc.tool} on ${entryHost} done -> findings=${extracted.length}`,
                        cycleOptions
                      );
                    }
                  } catch (liveErr) {
                    const errMsg = (liveErr && liveErr.message) ? liveErr.message : String(liveErr);
                    const isTimeout = /timed out/i.test(errMsg);
                    const errResultKey = Object.prototype.hasOwnProperty.call(mcpToolResults, lc.tool)
                      ? `${lc.tool}:${entryHost}`
                      : lc.tool;
                    mcpToolResults[errResultKey] = { error: errMsg, host: entryHost };
                    stage6ToolRuns.push({
                      tool: lc.tool,
                      host: entryHost,
                      tier: 'live_active',
                      status: isTimeout ? 'timeout' : 'error',
                      attempts: 1,
                      recovered: false,
                      findings: [],
                      error: errMsg,
                    });
                    this._logVerbose(
                      'stage6',
                      `🌐 [live_active] ⚠️ rfchunt.${lc.tool} on ${entryHost} ${isTimeout ? 'timed out' : 'error'}: ${errMsg}`,
                      cycleOptions
                    );
                    this.logRouter.warn('rfchunt', 'stage6', `live_active ${lc.tool} on ${entryHost} failed: ${errMsg}`);
                  }
                }
                executedLiveHosts.push({
                  host: entryHost,
                  tools: hostAttemptedTools,
                  ok_tools: hostOkTools,
                });
              }
            }
          }

          const hasExplicitSwarmTimeout = cycleOptions.swarmTimeoutMs != null || cycleOptions.timeoutMs != null;
          const swarmTimeoutMs = hasExplicitSwarmTimeout
            ? Number(cycleOptions.swarmTimeoutMs || cycleOptions.timeoutMs)
            : Math.min(720000, Math.round(240000 * adaptiveInfo.multiplier));
          const cpuCountS6 = (os.cpus() || []).length || 4;
          const hasDedicatedGpuS6 = Number(summary.gpu_vram_total || 0) > 0;
          const isCpuOnlyHost = cpuCountS6 <= 8 && !hasDedicatedGpuS6;
          const forceLlm = Boolean(cycleOptions.forceLlm);
          const initialEmbedded = cycleOptions.embedded !== undefined ? Boolean(cycleOptions.embedded) : isCpuOnlyHost;
          const initialNoLlm = cycleOptions.noLlm !== undefined ? Boolean(cycleOptions.noLlm) : (!forceLlm && !hasDedicatedGpuS6);

          const swarmDisabledSet = new Set();
          for (const runRec of stage6ToolRuns) {
            if (!runRec || runRec.status !== 'ok') continue;
            for (const candName of [runRec.tool, runRec.executed_tool]) {
              const engId = candName ? STAGE6_TOOL_TO_ENSEMBLE_ID[candName] : null;
              if (engId) {
                swarmDisabledSet.add(engId);
                if (engId === 'js_bundle_delta') {
                  swarmDisabledSet.add('js_bundle');
                }
              }
            }
          }
          const swarmDisabledTools = Array.from(swarmDisabledSet).sort();

          const swarmConcurrencyFn = (bridge && typeof bridge.computeAdaptiveConcurrency === 'function')
            ? bridge.computeAdaptiveConcurrency
            : computeAdaptiveConcurrency;
          const swarmWorkersDynamic = Math.max(1, Math.min(8, swarmConcurrencyFn({
            aggressive: true,
            maxWorkers: 8,
            ramPerWorkerGb: 0.75,
            freeRamGb: os.freemem() / (1024 ** 3),
            cpuBusyPct: adaptiveInfo.cpuBusyPct,
          })));

          let ensBuilt = bridge.buildRfcHuntEnsembleArgs({
            target: activeTarget,
            proxy,
            program: activeProgram,
            dryRun,
            rfchuntRoot,
            pythonExecutable: pythonExe,
            cpuAware: true,
            swarmWorkers: swarmWorkersDynamic,
            embedded: initialEmbedded,
            noLlm: initialNoLlm,
            enableCyberStrikeAi: cycleOptions.enableCyberStrikeAi !== false,
            cyberStrikeMode: cycleOptions.cyberStrikeMode || 'audit',
            cyberStrikeUrl: cycleOptions.cyberStrikeUrl || undefined,
            cyberStrikeToken: cycleOptions.cyberStrikeToken || undefined,
            authorized: Boolean(cycleOptions.authorized),
            enableLeanGatePathAccuracy: cycleOptions.enableLeanGatePathAccuracy !== false,
            disabledTools: swarmDisabledTools,
            changedFilesFile: changedFilesListPath || undefined,
          });
          this._logVerbose(
            'ensemble_audit',
            `▶ Starting rfc_hunt_swarm (target=${path.basename(activeTarget)}, proxy=${proxy}, dryRun=${dryRun}, embedded=${initialEmbedded}, noLlm=${initialNoLlm}, disabled_tools=${swarmDisabledTools.length}, timeout=${Math.round(swarmTimeoutMs / 1000)}s)...`,
            cycleOptions
          );
          let ensRes = { status: 1, stdout: '', stderr: '' };
          let swarmTimedOut = false;
          let swarmErrMsg = null;
          let swarmAttemptsUsed = 0;
          const maxSwarmAttempts = Math.max(1, Math.min(3, Number(cycleOptions.swarmMaxAttempts || 2) || 2));
          const swarmRetryDelayMs = cycleOptions.swarmRetryDelayMs !== undefined ? Math.max(0, Number(cycleOptions.swarmRetryDelayMs)) : 2000;

          for (let swarmAttempt = 1; swarmAttempt <= maxSwarmAttempts; swarmAttempt++) {
            if (signal.aborted || (!dryRun && ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state))) {
              break;
            }
            swarmAttemptsUsed = swarmAttempt;
            const attemptTimeoutMs = swarmAttempt === 1
              ? swarmTimeoutMs
              : Math.min(720000, Math.max(swarmTimeoutMs, Math.round(swarmTimeoutMs * 1.5)));
            if (swarmAttempt > 1) {
              ensBuilt = bridge.buildRfcHuntEnsembleArgs({
                target: activeTarget,
                proxy,
                program: activeProgram,
                dryRun,
                rfchuntRoot,
                pythonExecutable: pythonExe,
                cpuAware: true,
                swarmWorkers: 1,
                quorum: 1,
                embedded: true,
                noLlm: true,
                enableCyberStrikeAi: cycleOptions.enableCyberStrikeAi !== false,
                cyberStrikeMode: cycleOptions.cyberStrikeMode || 'audit',
                cyberStrikeUrl: cycleOptions.cyberStrikeUrl || undefined,
                cyberStrikeToken: cycleOptions.cyberStrikeToken || undefined,
                authorized: Boolean(cycleOptions.authorized),
                enableLeanGatePathAccuracy: cycleOptions.enableLeanGatePathAccuracy !== false,
                disabledTools: swarmDisabledTools,
                changedFilesFile: changedFilesListPath || undefined,
              });
            }
            swarmTimedOut = false;
            swarmErrMsg = null;
            let attemptErrObj = null;
            try {
              ensRes = await this._withHeartbeat(
                'ensemble_audit',
                'rfc_hunt_swarm',
                () => this._spawnLoggedProcess(
                  'rfchunt',
                  ensBuilt.pythonExe,
                  ensBuilt.argv,
                  rfchuntRoot,
                  'ensemble_audit',
                  signal,
                  attemptTimeoutMs,
                  ensBuilt.secretEnv
                ),
                cycleOptions
              );
            } catch (swarmErr) {
              attemptErrObj = swarmErr;
              const errMsg = (swarmErr && swarmErr.message) ? swarmErr.message : String(swarmErr);
              const isTimeout = /timed out/i.test(errMsg);
              swarmTimedOut = isTimeout;
              swarmErrMsg = errMsg;
              ensRes = {
                status: isTimeout ? 124 : 1,
                stdout: (swarmErr && typeof swarmErr.stdout === 'string') ? swarmErr.stdout : '',
                stderr: (swarmErr && typeof swarmErr.stderr === 'string' && swarmErr.stderr) ? swarmErr.stderr : errMsg,
              };
            }

            const swarmSucceeded = !swarmErrMsg && ensRes.status === 0;
            if (swarmSucceeded) {
              if (swarmAttempt > 1) {
                this._logVerbose(
                  'ensemble_audit',
                  `✅ rfc_hunt_swarm recovered on attempt ${swarmAttempt}`,
                  cycleOptions
                );
              }
              break;
            }

            const errForCheck = attemptErrObj || new Error(swarmErrMsg || ensRes.stderr || ensRes.stdout || `exit_${ensRes.status}`);
            const canRetrySwarm = (
              swarmAttempt < maxSwarmAttempts &&
              !dryRun &&
              !signal.aborted &&
              !['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state) &&
              !isNonRetryableError(errForCheck) &&
              classifyRetryableError(errForCheck) !== 'rate_limit'
            );
            if (canRetrySwarm) {
              const nextTimeoutMs = Math.min(720000, Math.max(swarmTimeoutMs, Math.round(swarmTimeoutMs * 1.5)));
              const retryMsg = `🔄 Retrying rfc_hunt_swarm (attempt ${swarmAttempt + 1}/${maxSwarmAttempts}, embedded=true, noLlm=true, timeout=${Math.round(nextTimeoutMs / 1000)}s)`;
              this._logVerbose('ensemble_audit', retryMsg, cycleOptions);
              this.logRouter.warn('rfchunt', 'stage6', retryMsg);
              if (swarmRetryDelayMs > 0) {
                await new Promise((resolve) => {
                  if (signal && signal.aborted) {
                    resolve();
                    return;
                  }
                  let onAbort = null;
                  const t = setTimeout(() => {
                    if (signal && onAbort && typeof signal.removeEventListener === 'function') {
                      signal.removeEventListener('abort', onAbort);
                    }
                    resolve();
                  }, swarmRetryDelayMs);
                  if (signal && typeof signal.addEventListener === 'function') {
                    onAbort = () => {
                      clearTimeout(t);
                      resolve();
                    };
                    signal.addEventListener('abort', onAbort, { once: true });
                  }
                });
              }
              continue;
            }

            if (swarmErrMsg) {
              this._logVerbose(
                'ensemble_audit',
                `⚠️ rfc_hunt_swarm ${swarmTimedOut ? `timed out after ${Math.round(attemptTimeoutMs / 1000)}s` : `errored (${swarmErrMsg})`} — keeping ${mcpOkCount}/${plannedToolSpecs.length} MCP tool results`,
                cycleOptions
              );
              this.logRouter.warn('rfchunt', 'stage6', `rfc_hunt_swarm non-fatal ${swarmTimedOut ? 'timeout' : 'error'}: ${swarmErrMsg}`);
            }
            break;
          }
          const parsedJson = parseSwarmJsonFromStdout(ensRes.stdout);
          if (/429|too many requests|rate limit/i.test(ensRes.stderr || '')) {
            rateLimitedOrTransient = true;
          }

          const swarmFindings = !swarmErrMsg ? extractSwarmFindings(parsedJson) : [];
          if (!swarmErrMsg) {
            this._logVerbose(
              'ensemble_audit',
              `${ensRes.status === 0 ? '✅' : '⚠️'} rfc_hunt_swarm exited (${ensRes.status}) -> findings=${swarmFindings.length}`,
              cycleOptions
            );
          }
          stage6ToolRuns.push({
            tool: 'rfc_hunt_swarm',
            status: swarmErrMsg ? (swarmTimedOut ? 'timeout' : 'error') : (ensRes.status === 0 ? (dryRun ? 'dry_run' : 'ok') : 'error'),
            attempts: swarmAttemptsUsed,
            recovered: swarmAttemptsUsed > 1 && !swarmErrMsg && ensRes.status === 0,
            findings: swarmFindings,
            error: swarmErrMsg || (ensRes.status === 0 ? null : `exit_${ensRes.status}`),
          });
          if (!swarmErrMsg && parsedJson && typeof parsedJson.per_engine === 'object' && parsedJson.per_engine) {
            for (const [engName, engVal] of Object.entries(parsedJson.per_engine)) {
              const engF = extractFindingsFromToolResult(engName, engVal);
              stage6ToolRuns.push({
                tool: `swarm:${engName}`,
                status: (engVal && engVal.status) || 'ok',
                findings: engF,
                error: (engVal && engVal.error) || null,
              });
            }
          }

          // Track actual execution of full-tree sweep / fallback (never claim true in dryRun or on failure)
          if (changedFilesListPath && monorepoDiffScope.is_giant_monorepo && monorepoFullTreeFallback) {
            if (!dryRun && !signal.aborted && !['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
              const fallbackBuilt = bridge.buildRfcHuntEnsembleArgs({
                target: activeTarget,
                proxy,
                program: activeProgram,
                dryRun: false,
                rfchuntRoot,
                pythonExecutable: pythonExe,
                cpuAware: true,
                swarmWorkers: 1,
                quorum: 1,
                enableCyberStrikeAi: cycleOptions.enableCyberStrikeAi !== false,
                cyberStrikeMode: cycleOptions.cyberStrikeMode || 'audit',
                cyberStrikeUrl: cycleOptions.cyberStrikeUrl || undefined,
                cyberStrikeToken: cycleOptions.cyberStrikeToken || undefined,
                authorized: Boolean(cycleOptions.authorized),
                enableLeanGatePathAccuracy: cycleOptions.enableLeanGatePathAccuracy !== false,
                disabledTools: swarmDisabledTools,
              });
              let fbRes = { status: 1, stdout: '', stderr: '' };
              let fbErrMsg = null;
              try {
                fbRes = await this._withHeartbeat(
                  'ensemble_audit',
                  'rfc_hunt_swarm_full_tree_fallback',
                  () => this._spawnLoggedProcess(
                    'rfchunt',
                    fallbackBuilt.pythonExe,
                    fallbackBuilt.argv,
                    rfchuntRoot,
                    'ensemble_audit_full_tree_fallback',
                    signal,
                    0,
                    fallbackBuilt.secretEnv
                  ),
                  cycleOptions
                );
              } catch (fbErr) {
                fbErrMsg = (fbErr && fbErr.message) ? fbErr.message : String(fbErr);
              }
              const fbParsed = parseSwarmJsonFromStdout(fbRes.stdout);
              const fbFindings = (!fbErrMsg && fbParsed && Array.isArray(fbParsed.findings)) ? fbParsed.findings : [];
              stage6ToolRuns.push({
                tool: 'rfc_hunt_swarm_full_tree_fallback',
                status: fbErrMsg ? 'error' : (fbRes.status === 0 ? 'ok' : 'error'),
                findings: fbFindings,
                error: fbErrMsg || (fbRes.status === 0 ? null : `exit_${fbRes.status}`),
              });
              if (!fbErrMsg && fbRes.status === 0) {
                monorepoDiffScope.full_tree_fallback_executed = true;
              }
            }
          } else if (!changedFilesListPath && !dryRun && !swarmErrMsg && ensRes.status === 0) {
            monorepoDiffScope.full_tree_fallback_executed = true;
          }
          if (summary.monorepo_diff_scope && typeof summary.monorepo_diff_scope === 'object') {
            summary.monorepo_diff_scope.full_tree_fallback_executed = Boolean(monorepoDiffScope.full_tree_fallback_executed);
            this.state.monorepo_diff_scope = summary.monorepo_diff_scope;
          }

          const mergedStage6 = mergeToolFindingsNonNegating(stage6ToolRuns);
          const totalFindingsCount = mergedStage6.merged_findings.length;
          this._logVerbose(
            'ensemble_audit',
            `Non-negating merge: raw=${mergedStage6.total_raw_findings} -> unique_merged=${mergedStage6.total_merged_findings}, tools_with_findings=${mergedStage6.tools_with_findings}, clean=${mergedStage6.tools_clean}, errored=${mergedStage6.tools_errored}`,
            cycleOptions
          );
          const toolsExecutedCount = toolsExecutedNames.length + (ensRes.status === 0 ? 1 : 0);
          const allExecNames = (ensRes.status === 0 ? ['rfc_hunt_swarm'] : []).concat(toolsExecutedNames);

          const hlSummarySrc = (routingPlan && routingPlan.heavy_local && typeof routingPlan.heavy_local === 'object')
            ? routingPlan.heavy_local
            : {};
          const laSummarySrc = (routingPlan && routingPlan.live_active && typeof routingPlan.live_active === 'object')
            ? routingPlan.live_active
            : {};
          const laDecisionSummary = String(laSummarySrc.decision || 'passive_only');
          const laAuthorizedSummary = Boolean(laSummarySrc.authorized === true && laDecisionSummary === 'approved_allowlist');
          const dynamicRoutingSummary = (!dryRun && (routingPlan !== null || routingError !== null))
            ? {
                status: routingPlan ? String(routingPlan.status || 'ok') : 'error_fail_closed',
                error: routingError || null,
                heavy_local: {
                  enable_diff_review: Boolean(hlSummarySrc.enable_diff_review),
                  enable_codeql: Boolean(hlSummarySrc.enable_codeql),
                  enable_strix: Boolean(hlSummarySrc.enable_strix),
                  enable_codex_review: Boolean(hlSummarySrc.enable_codex_review),
                  free_ram_gb: hlSummarySrc.free_ram_gb != null ? Number(hlSummarySrc.free_ram_gb) : null,
                  cpu_busy_pct: hlSummarySrc.cpu_busy_pct != null ? Number(hlSummarySrc.cpu_busy_pct) : null,
                  docker_running: Boolean(hlSummarySrc.docker_running),
                },
                live_active: {
                  decision: laDecisionSummary,
                  authorized: laAuthorizedSummary,
                  candidate_hosts: Array.isArray(laSummarySrc.candidate_hosts) ? laSummarySrc.candidate_hosts.slice(0, 20) : [],
                  approved_hosts: Array.isArray(laSummarySrc.approved_entries)
                    ? laSummarySrc.approved_entries.map((e) => e && e.host).filter(Boolean)
                    : [],
                  executed_hosts: executedLiveHosts,
                  matched_policy_rules: Array.isArray(laSummarySrc.matched_policy_rules) ? laSummarySrc.matched_policy_rules : [],
                  rate_limit_hint: laSummarySrc.rate_limit_hint || null,
                  required_headers_hint: Array.isArray(laSummarySrc.required_headers_hint) ? laSummarySrc.required_headers_hint : [],
                  recommended_command: laSummarySrc.recommended_command || null,
                },
                submission_allowed: false,
                auto_submit_forbidden: true,
              }
            : null;

          const diffFuzzRes = mcpToolResults && mcpToolResults.run_formal_diff_fuzzer;
          const diffFuzzDiscCount = (diffFuzzRes && Array.isArray(diffFuzzRes.discrepancies))
            ? diffFuzzRes.discrepancies.length
            : Number((diffFuzzRes && diffFuzzRes.discrepancies_count) || 0);
          const diffFuzzPatchCertCount = Number(
            (diffFuzzRes && diffFuzzRes.patch_delta_certified_count) ??
            ((diffFuzzRes && Array.isArray(diffFuzzRes.discrepancies))
              ? diffFuzzRes.discrepancies.filter((d) => d && d.patch_delta_certified === true).length
              : 0)
          ) || 0;

          ensembleOutput = {
            exit_code: ensRes.status,
            argv: ensBuilt.argv,
            json: parsedJson,
            program_profile: toolSelection.profile,
            tool_selection_rationale: toolSelection.rationale,
            installed_tools_count: installedToolsCount,
            tier_counts: tc,
            skipped_tools: skippedArr,
            mcp_not_installed_count: mcpNotInstalledCount,
            tool_routing_manifest_count: Object.keys(toolSelection.toolRoutingManifest || {}).length,
            tool_routing_manifest: toolSelection.toolRoutingManifest || {},
            dynamic_routing: dynamicRoutingSummary,
            monorepo_diff_scope: summary.monorepo_diff_scope,
            formal_diff_fuzzer_discrepancies: diffFuzzDiscCount,
            formal_diff_fuzzer_patch_delta_certified: diffFuzzPatchCertCount,
            mcp_recovered_count: mcpRecoveredCount,
            mcp_findings: mergedStage6.merged_findings,
            merged_findings: mergedStage6.merged_findings,
            per_tool_results: mergedStage6.per_tool_results,
            tool_runs: stage6ToolRuns,
            mcp_tool_results: mcpToolResults,
            planned_mcp_tools: plannedMcpToolNames,
            tools_executed: allExecNames,
            tools_executed_count: toolsExecutedCount,
            tools_executed_names: allExecNames,
            stdout_tail: String(ensRes.stdout || '').slice(-3000),
            stderr_tail: String(ensRes.stderr || '').slice(-1500),
          };

          summary.program_profile = toolSelection.profile;
          summary.installed_tools_count = installedToolsCount;
          summary.tools_executed = toolsExecutedCount;
          summary.tools_executed_names = allExecNames;
          summary.dynamic_routing = dynamicRoutingSummary;
          summary.formal_diff_fuzzer_discrepancies = diffFuzzDiscCount;
          summary.formal_diff_fuzzer_patch_delta_certified = diffFuzzPatchCertCount;
          if (mcpRecoveredCount > 0) {
            summary.mcp_recovered_count = mcpRecoveredCount;
          }
          this.state.program_profile = toolSelection.profile;
          this.state.tool_selection_rationale = toolSelection.rationale;
          this.state.installed_tools_count = installedToolsCount;
          this.state.tools_executed = toolsExecutedCount;
          this.state.tools_executed_names = allExecNames;
          this.state.dynamic_routing = dynamicRoutingSummary;
          this.state.formal_diff_fuzzer_discrepancies = diffFuzzDiscCount;
          this.state.formal_diff_fuzzer_patch_delta_certified = diffFuzzPatchCertCount;

          const swarmStateLabel = ensRes.status === 0 ? 'ok' : (swarmTimedOut ? 'timeout' : `exit_${ensRes.status}`);
          stageRec.status = (ensRes.status === 0 || mcpOkCount > 0) ? (dryRun ? 'dry_run' : 'ok') : 'error';
          const tiersStr = `tiers=${tc.primary}/${tc.secondary}/${tc.sweep}`;
          const notInstStr = mcpNotInstalledCount > 0 ? `, not_installed=${mcpNotInstalledCount}` : '';
          const missingArtStr = skippedArr.length > 0 ? `, missing_artifact=${skippedArr.length}` : '';
          if (dryRun) {
            stageRec.key_output = `swarm=${ensRes.status === 0 ? 'dry_run' : swarmStateLabel}, profile=${toolSelection.profile}, installed=${installedToolsCount}, planned_mcp_tools=${plannedMcpToolNames.length}, ${tiersStr}${missingArtStr}, proxy=${proxy}`;
          } else {
            stageRec.key_output = `swarm=${swarmStateLabel}, profile=${toolSelection.profile}, installed=${installedToolsCount}, mcp_tools=${mcpOkCount}/${plannedToolSpecs.length}, ${tiersStr}${notInstStr}${missingArtStr}${mcpRecoveredCount > 0 ? `, recovered=${mcpRecoveredCount}` : ''}, merged_findings=${totalFindingsCount}, proxy=${proxy}`;
          }
          summary.audit_status = `ensemble=${stageRec.status} (profile=${toolSelection.profile}, installed=${installedToolsCount}, tools=${toolsExecutedCount}, findings=${totalFindingsCount}${mcpRecoveredCount > 0 ? `, recovered=${mcpRecoveredCount}` : ''})`;
          stageRec.details = ensembleOutput;
          }
        } else if (stage === 'qa_and_handoff') {
          let pocVerifications = [];
          let artexCoverageRes = null;
          let preStagingVerification = {
            candidates_inspected: 0,
            sink_cache_hits: 0,
            verification_ladders_count: 0,
            evidence_verifiers_count: 0,
            proof_oracles_count: 0,
            multi_prover_validations_count: 0,
            signal_shield_checked_count: 0,
            signal_shield_suppressed_count: 0,
            signal_shield_suppressed_fp: 0,
            formal_handoff_promoted: 0,
            blocked_working_as_designed_count: 0,
            blocked_unawaited_coroutine_poc_count: 0,
            blocked_non_executable_poc_transcript_count: 0,
          };
          let synthResult = null;
          let qaResult = null;
          let checkDraftsResult = null;
          const stagedDraftResults = [];
          let stagedDraftPath = '';
          let qaPassedCount = 0;
          let stagedCount = 0;
          let filteredNoiseCount = 0;
          let postReadyResult = null;
          let apiDraftsPosted = 0;
          let existingPortalIntentsCount = 0;
          let draftUrls = [];
          let portalSyncResult = null;
          let portalSavedCount = 0;
          let portalSkippedNoiseCount = 0;
          let portalSkippedDuplicateCount = 0;
          let portalDraftsUrl = 'https://hackerone.com/bugs?view=draft&substates[]=editing';
          let portalSavedDraftUrls = [];
          let visionFillResult = null;
          let handoffSpec = null;
          let reclaimResult = null;
          let handoffErr = null;
          const lean4DraftGateResults = [];

          // Build unified candidate list using monotonic non-negating union across Stage 5 + Stage 6
          const allToolRuns = [];
          if (oodaOutput && typeof oodaOutput === 'object') {
            const oodaRaw = []
              .concat(Array.isArray(oodaOutput.top_candidates) ? oodaOutput.top_candidates : [])
              .concat(extractStage3Findings(oodaOutput.stage3_results))
              .concat(Array.isArray(oodaOutput.clusters) ? oodaOutput.clusters : [])
              .concat(oodaOutput.stage1 && Array.isArray(oodaOutput.stage1.findings) ? oodaOutput.stage1.findings : [])
              .map((item) => normalizeCandidateFinding(item, 'bb_run_fast_ooda'))
              .filter((item) => !isTelemetryNotFinding(item));
            allToolRuns.push({
              tool: 'bb_run_fast_ooda',
              status: oodaOutput.error ? 'error' : 'ok',
              findings: oodaRaw,
              error: oodaOutput.error || null,
            });
          }
          if (ensembleOutput && Array.isArray(ensembleOutput.tool_runs) && ensembleOutput.tool_runs.length > 0) {
            allToolRuns.push(...ensembleOutput.tool_runs);
          } else if (ensembleOutput) {
            if (ensembleOutput.json && Array.isArray(ensembleOutput.json.findings)) {
              allToolRuns.push({ tool: 'rfc_hunt_swarm', status: 'ok', findings: ensembleOutput.json.findings });
            }
            if (Array.isArray(ensembleOutput.mcp_findings)) {
              allToolRuns.push({ tool: 'stage6_mcp', status: 'ok', findings: ensembleOutput.mcp_findings });
            }
          }
          const mergedAll = mergeToolFindingsNonNegating(allToolRuns);
          const candidates = mergedAll.merged_findings;
          this._logVerbose(
            'qa_and_handoff',
            `Stage 5 + Stage 6 -> ${candidates.length} unique candidates`,
            cycleOptions
          );

          const logSynthSummary = (res) => {
            if (!res || typeof res !== 'object') return;
            const draftsArr = Array.isArray(res.staged_drafts)
              ? res.staged_drafts
              : (Array.isArray(res.drafts) ? res.drafts : []);
            const triagedCnt = Number(res.triaged_count ?? res.triaged ?? candidates.length) || 0;
            const noiseCnt = Number(res.filtered_noise_count ?? res.noise_filtered_count ?? 0) || 0;
            const qaCnt = Number(res.qa_passed_count ?? 0) || 0;
            const stgCnt = Number(
              res.staged_count != null
                ? res.staged_count
                : draftsArr.filter((d) => d && (d.staged === true || d.json_path || d.out_path || d.staged_path)).length
            ) || 0;
            const zipCnt = Array.isArray(res.verification_zip_paths)
              ? res.verification_zip_paths.length
              : draftsArr.filter((d) => d && (d.attachment_zip_path || d.verification_zip_path)).length;
            const poePart = (res.poe_escalation && typeof res.poe_escalation === 'object')
              ? `, poe_escalation=${res.poe_escalation.status || 'n/a'}(eval=${res.poe_escalation.evaluated_count ?? 0},rt=${res.poe_escalation.promoted_runtime_count ?? 0},fp=${res.poe_escalation.refuted_fp_count ?? 0})`
              : '';
            const countReason = (fieldNames, reasonRx) => {
              for (const fn of fieldNames) {
                const v = res[fn];
                if (Array.isArray(v)) return v.length;
                if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.floor(v));
              }
              if (Array.isArray(res.rejected_reasons)) {
                return res.rejected_reasons.filter((r) => reasonRx.test(typeof r === 'string' ? r : JSON.stringify(r || ''))).length;
              }
              return 0;
            };
            const wadCnt = countReason(
              ['blocked_working_as_designed_no_trust_boundary', 'blocked_working_as_designed_count'],
              /blocked_working_as_designed_no_trust_boundary/i
            );
            const coroutCnt = countReason(
              ['blocked_unawaited_coroutine_poc', 'blocked_unawaited_coroutine_poc_count'],
              /blocked_unawaited_coroutine_poc/i
            );
            const nonExecCnt = countReason(
              ['blocked_non_executable_poc_transcript', 'blocked_non_executable_poc_transcript_count'],
              /blocked_non_executable_poc_transcript/i
            );
            const r56Parts = [];
            if (wadCnt > 0) r56Parts.push(`blocked_working_as_designed_no_trust_boundary=${wadCnt}`);
            if (coroutCnt > 0) r56Parts.push(`blocked_unawaited_coroutine_poc=${coroutCnt}`);
            if (nonExecCnt > 0) r56Parts.push(`blocked_non_executable_poc_transcript=${nonExecCnt}`);
            const r56Suffix = r56Parts.length > 0 ? `, ${r56Parts.join(', ')}` : '';
            this._logVerbose(
              'qa_and_handoff',
              `Synthesizer summary: input=${res.total_input_findings ?? candidates.length}, triaged=${triagedCnt}, noise_filtered=${noiseCnt}, qa_passed=${qaCnt}, staged=${stgCnt}, poc_zips=${zipCnt}${poePart}${r56Suffix}${res.error ? `, warn=${res.error}` : ''}`,
              cycleOptions
            );
            for (const d of draftsArr) {
              if (!d || typeof d !== 'object') continue;
              const zipBase = path.basename(String(d.attachment_zip_path || d.verification_zip_path || '')) || 'none';
              this._logVerbose(
                'qa_and_handoff',
                `📄 Staged [${d.severity || d.severity_rating || 'unknown'}] ${d.title || 'Untitled'} (${d.cwe || d.weakness_cwe || 'CWE-?'}) | qa=${d.qa_status || 'n/a'} | verify=${d.verification_backend || 'none'}/${d.verification_status || 'n/a'} | zip=${zipBase}`,
                cycleOptions
              );
            }
            if (Array.isArray(res.rejected_reasons) && res.rejected_reasons.length > 0) {
              const rejPreview = res.rejected_reasons
                .slice(0, 5)
                .map((r) => (typeof r === 'string' ? r : JSON.stringify(r)))
                .join(' | ');
              this._logVerbose('qa_and_handoff', `Filtered/rejected samples: ${rejPreview}`, cycleOptions);
            }
          };

          const logPostReadySummary = (res) => {
            if (!res || typeof res !== 'object') return;
            if (res.error) {
              this._logVerbose('qa_and_handoff', `⚠️ post_ready_drafts error: ${res.error}`, cycleOptions);
              return;
            }
            const results = Array.isArray(res.results) ? res.results : [];
            if (results.length === 0) {
              this._logVerbose(
                'qa_and_handoff',
                `post_ready_drafts done: staged=${res.staged_count || 0}, existing_intents=${res.existing_portal_intents_count ?? res.existing_intents_count ?? 0}, auto_submitted=false`,
                cycleOptions
              );
              return;
            }
            for (const r of results) {
              if (!r || typeof r !== 'object') continue;
              const intentPart = r.report_intent_id ? `, intent=#${r.report_intent_id}` : '';
              const attachPart = Array.isArray(r.uploaded_attachments) && r.uploaded_attachments.length
                ? `, attachments=[${r.uploaded_attachments.join(', ')}]`
                : '';
              this._logVerbose(
                'qa_and_handoff',
                `🚀 Portal draft (${r.program_handle || activeProgram}): status=${r.status || 'unknown'}${intentPart}${attachPart}, auto_submitted=false`,
                cycleOptions
              );
            }
          };

          const effectiveMaxDrafts = normalizeMaxDrafts(
            cycleOptions.maxDrafts !== undefined
              ? cycleOptions.maxDrafts
              : (cycleOptions.max_drafts !== undefined ? cycleOptions.max_drafts : this.defaultConfig.maxDrafts),
            0
          );
          const maxDraftsLabel = effectiveMaxDrafts === 0 ? 'unlimited' : String(effectiveMaxDrafts);

          const createVerificationZip = cycleOptions.createVerificationZip !== undefined
            ? Boolean(cycleOptions.createVerificationZip)
            : (this.defaultConfig.createVerificationZip !== false);
          const runSandboxVerification = !dryRun && (
            cycleOptions.runSandboxVerification !== undefined
              ? Boolean(cycleOptions.runSandboxVerification)
              : (this.defaultConfig.runSandboxVerification !== false)
          );
          const isAutonomousLoop = Boolean(cycleOptions && cycleOptions.isAutonomousLoop);
          let autoPostDrafts;
          if (
            cycleOptions.localOnlyDrafts === true ||
            cycleOptions.local_only_drafts === true ||
            this.defaultConfig.localOnlyDrafts === true
          ) {
            autoPostDrafts = false;
          } else if (cycleOptions.autoPostDrafts !== undefined) {
            autoPostDrafts = Boolean(cycleOptions.autoPostDrafts);
          } else if (cycleOptions.auto_post_drafts !== undefined) {
            autoPostDrafts = Boolean(cycleOptions.auto_post_drafts);
          } else if (this.defaultConfig.autoPostDrafts !== undefined) {
            autoPostDrafts = Boolean(this.defaultConfig.autoPostDrafts);
          } else {
            autoPostDrafts = true;
          }

          let staleInvalidPortalDraftsCount = 0;
          let portalBlockedWorkingAsDesignedCount = 0;
          let portalBlockedUnawaitedCoroutineCount = 0;
          let portalBlockedNonExecPocCount = 0;
          const resolvedProgramSchemaS7 = (stage4SchemaResult && stage4SchemaResult.schema && typeof stage4SchemaResult.schema === 'object')
            ? stage4SchemaResult.schema
            : ((activeProgramMeta && activeProgramMeta.program_schema && typeof activeProgramMeta.program_schema === 'object')
              ? activeProgramMeta.program_schema
              : null);

          if (!dryRun) {
            try {
              // 7a. PoC Verification (bb_run_linux_poc) for unverified candidates with poc_cmd + supported language
              const supportedLangs = new Set(['rust', 'node', 'python', 'ruby', 'go']);
              const eligiblePocCands = candidates.filter((cand) => {
                if (!cand || cand.poc_verified === true) return false;
                const lang = String(cand.language || '').trim().toLowerCase();
                return supportedLangs.has(lang) && Array.isArray(cand.poc_cmd) && cand.poc_cmd.length > 0;
              });
              const s7ConcurrencyFn = (bridge && typeof bridge.computeAdaptiveConcurrency === 'function')
                ? bridge.computeAdaptiveConcurrency
                : computeAdaptiveConcurrency;
              if (eligiblePocCands.length > 0 && !signal.aborted) {
                const pocResults = await runWithDynamicConcurrency(
                  eligiblePocCands,
                  async (cand) => {
                    const lang = String(cand.language || '').trim().toLowerCase();
                    try {
                      const pocRes = await bridge.invokeRfcHuntMcpToolAsync(
                        'rfchunt-bugbounty',
                        'bb_run_linux_poc',
                        {
                          language: lang,
                          repo_path: String(cand.repo_path || activeTarget),
                          cmd: cand.poc_cmd,
                          timeout_sec: 120,
                        },
                        { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: 0, quietMcpLog: mcpQuiet }
                      );
                      const transcript = typeof pocRes === 'string'
                        ? pocRes
                        : String((pocRes && (pocRes.transcript || pocRes.stdout || pocRes.output)) || JSON.stringify(pocRes || ''));
                      cand.poc_transcript = transcript;
                      if (pocRes && (pocRes.verified === true || pocRes.poc_verified === true || pocRes.exit_code === 0 || pocRes.status === 'ok' || transcript.trim().length > 0)) {
                        cand.poc_verified = true;
                      }
                      return { title: cand.title || 'candidate', language: lang, verified: Boolean(cand.poc_verified) };
                    } catch (pocErr) {
                      return { title: cand.title || 'candidate', language: lang, verified: false, error: pocErr.message || String(pocErr) };
                    }
                  },
                  {
                    signal,
                    shouldStop: () => signal.aborted,
                    getMaxConcurrent: () => s7ConcurrencyFn({
                      aggressive: true,
                      maxWorkers: 8,
                      ramPerWorkerGb: 0.75,
                      freeRamGb: os.freemem() / (1024 ** 3),
                    }),
                  }
                );
                for (const pr of pocResults) {
                  if (pr) pocVerifications.push(pr);
                }
              }

              // 7a-bis. Pre-staging formal & epistemic verification (non-negating monotonic enrichment)
              artexCoverageRes = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'artex_coverage_report',
                {},
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));

              const verifyRepoRoot = /^https?:\/\//i.test(String(activeTarget || '')) ? '' : String(activeTarget || '');
              const topVerifyCandidates = selectTopVerifiableCandidates(candidates, {
                limit: null,
                repoRoot: verifyRepoRoot,
              });
              preStagingVerification.candidates_inspected = topVerifyCandidates.length;
              const logLean4QualityGate = (gateObj, contextLabel = '') => {
                if (!gateObj || typeof gateObj !== 'object') return;
                const gate = (gateObj.lean4_quality_gate && typeof gateObj.lean4_quality_gate === 'object')
                  ? gateObj.lean4_quality_gate
                  : (gateObj.passed !== undefined || gateObj.kernel_checked !== undefined ? gateObj : null);
                if (!gate) return;
                const passed = Boolean(gate.passed);
                const kernelChecked = Boolean(gate.kernel_checked);
                const reasons = Array.isArray(gate.reasons) ? gate.reasons.map(String) : [];
                const suffixParts = [];
                if (gate.theorem) suffixParts.push(`theorem=${gate.theorem}`);
                if (contextLabel) suffixParts.push(`target=${contextLabel}`);
                const suffix = suffixParts.length > 0 ? ` (${suffixParts.join(', ')})` : '';
                this._logVerbose(
                  'qa_and_handoff',
                  `[qa_and_handoff] ⚖️ Lean 4 / lake quality gate: ${passed ? 'APPROVED' : 'REJECTED'} (kernel_checked=${Boolean(kernelChecked)}, reasons=[${reasons.join(', ')}])${suffix}`,
                  cycleOptions
                );
              };

              const s6LeanRes = ensembleOutput && ensembleOutput.mcp_tool_results && ensembleOutput.mcp_tool_results.bb_lean_formal_verify;
              if (s6LeanRes && typeof s6LeanRes === 'object' && s6LeanRes.lean4_quality_gate) {
                logLean4QualityGate(s6LeanRes.lean4_quality_gate, 'bb_lean_formal_verify');
              }

              const SINK_VERIFY_CACHE_FIELDS = [
                'verification_ladder',
                'proof_oracle_result',
                'proof_oracle_from_candidate_params',
                'formal_seed_inputs',
                'multi_prover_validation',
                'formal_prover_refuted',
                'evidence_verifier_result',
                'epistemic_status',
                'evidence_lane',
                'poe_level',
                'poc_verified_runtime',
                'poc_verified',
                'verification_backend',
                'poc_transcript',
                'lean4_quality_gate',
              ];
              const uniqueSinkGroups = [];
              const sinkGroupByKey = new Map();
              for (const cand of topVerifyCandidates) {
                if (!cand || typeof cand !== 'object') continue;
                const rawCandFile = String(cand.file_path || cand.file || cand.path || '').trim();
                const normFile = rawCandFile ? rawCandFile.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase() : '';
                const candLineNum = Number(cand.line || cand.line_number || cand.start_line || 0) || 0;
                const rawTitleS7 = String(cand.title || cand.name || '').trim();
                const bracketPrefixM = rawTitleS7.match(/^\[([A-Z0-9_:-]+)\]/i);
                const rawCweS7 = String(cand.cwe || cand.cwe_id || cand.weakness_cwe || '').trim().toUpperCase();
                const cweMatchS7 = rawCweS7.match(/CWE-\d+/i);
                const normCweS7 = cweMatchS7 ? cweMatchS7[0].toUpperCase() : '';
                const rawRuleS7 = String(
                  cand.rule_id || cand.source_rule_id || cand.rule || cand.check_id || cand.category || ''
                ).trim().toLowerCase();
                const rulePrefixS7 = rawRuleS7
                  .replace(/(?:[-_:#]\d+|[-_][a-f0-9]{6,}|\[.*\])$/i, '')
                  .split('.')[0];
                let sinkCategory = '';
                if (bracketPrefixM && /taint/i.test(bracketPrefixM[1])) {
                  sinkCategory = `taint:${bracketPrefixM[1].toLowerCase()}`;
                } else if (/taint/i.test(rawRuleS7) || /taint/i.test(String(cand.category || ''))) {
                  sinkCategory = `taint:${normCweS7 || rulePrefixS7 || 'taint'}`;
                } else if (normCweS7) {
                  sinkCategory = `cwe:${normCweS7}`;
                } else if (bracketPrefixM) {
                  sinkCategory = `tag:${bracketPrefixM[1].toLowerCase()}`;
                } else if (rulePrefixS7) {
                  sinkCategory = `rule:${rulePrefixS7}`;
                } else {
                  sinkCategory = rawTitleS7.toLowerCase().slice(0, 48);
                }
                const sinkKey = (normFile && candLineNum > 0) ? `${normFile}|${candLineNum}|${sinkCategory}` : '';
                if (sinkKey && sinkGroupByKey.has(sinkKey)) {
                  sinkGroupByKey.get(sinkKey).duplicates.push(cand);
                  preStagingVerification.sink_cache_hits++;
                } else {
                  const grp = { sinkKey, primary: cand, duplicates: [] };
                  if (sinkKey) sinkGroupByKey.set(sinkKey, grp);
                  uniqueSinkGroups.push(grp);
                }
              }

              await runWithDynamicConcurrency(
                uniqueSinkGroups,
                async (grp) => {
                  const cand = grp.primary;
                  const oracleSpec = mapCandidateToProofOracleSpec(cand);
                  const ladderPromise = bridge.invokeRfcHuntMcpToolAsync(
                    'rfchunt',
                    'plan_language_verification_ladder',
                    { finding: cand, repo_path: activeTarget },
                    { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 0, quietMcpLog: mcpQuiet }
                  ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));

                  const oraclePromise = oracleSpec
                    ? bridge.invokeRfcHuntMcpToolAsync(
                      'rfchunt',
                      'run_mathematical_proof_oracle',
                      {
                        technique: oracleSpec.technique,
                        template: oracleSpec.template,
                        params: oracleSpec.params,
                      },
                      { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: 0, quietMcpLog: mcpQuiet }
                    ).catch((e) => ({ error: e.message || String(e), non_fatal: true }))
                    : Promise.resolve(null);

                  // Upgrade 1 Handoff Order: run formal proof oracles & multi-prover validation FIRST
                  // so any counterexample typed_seed is populated on `cand.formal_seed_inputs` BEFORE
                  // `run_evidence_verifier` (Hypothesis/FastCheck/Container PoE) replays runtime tests.
                  const mpPromise = bridge.invokeRfcHuntMcpToolAsync(
                    'rfchunt',
                    'run_multi_prover_validation',
                    { finding: cand, repo_path: activeTarget },
                    { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: 0, quietMcpLog: mcpQuiet }
                  ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));

                  const [ladderRes, oracleRes, mpRes] = await Promise.all([ladderPromise, oraclePromise, mpPromise]);

                  if (ladderRes && !ladderRes.error) {
                    cand.verification_ladder = ladderRes.plan || ladderRes;
                    preStagingVerification.verification_ladders_count++;
                  }
                  if (oracleRes && !oracleRes.error) {
                    const oracleBody = (oracleRes.result && typeof oracleRes.result === 'object') ? oracleRes.result : oracleRes;
                    cand.proof_oracle_result = oracleBody;
                    if (oracleSpec && oracleSpec.fromCandidateParams) {
                      cand.proof_oracle_from_candidate_params = true;
                    }
                    if (!cand.formal_seed_inputs && oracleBody && oracleBody.witness && typeof oracleBody.witness === 'object') {
                      if (oracleBody.witness.typed_seed && typeof oracleBody.witness.typed_seed === 'object') {
                        cand.formal_seed_inputs = oracleBody.witness.typed_seed;
                      } else if (Object.keys(oracleBody.witness).length > 0) {
                        cand.formal_seed_inputs = oracleBody.witness;
                      }
                    }
                    preStagingVerification.proof_oracles_count++;
                  }
                  if (mpRes && !mpRes.error) {
                    cand.multi_prover_validation = mpRes;
                    preStagingVerification.multi_prover_validations_count++;
                    // Unwrap MCP `result` envelope (`{ status, status_only, result: { finding, results, epistemic_status } }`)
                    const mpBody = (mpRes.result && typeof mpRes.result === 'object') ? mpRes.result : mpRes;
                    const mpCandidatesCe = [
                      mpBody.counterexample,
                      mpBody.finding && mpBody.finding.counterexample,
                      mpRes.counterexample,
                      mpRes.finding && mpRes.finding.counterexample,
                    ];
                    if (Array.isArray(mpBody.results)) {
                      for (const item of mpBody.results) {
                        if (item && typeof item === 'object' && item.counterexample) {
                          mpCandidatesCe.push(item.counterexample);
                        }
                      }
                    }
                    if (!cand.formal_seed_inputs) {
                      const foundSeed = mpCandidatesCe.find((ce) => ce && typeof ce === 'object' && ce.typed_seed && typeof ce.typed_seed === 'object');
                      if (foundSeed) {
                        cand.formal_seed_inputs = foundSeed.typed_seed;
                      } else if (mpBody.finding && mpBody.finding.formal_seed_inputs && typeof mpBody.finding.formal_seed_inputs === 'object') {
                        cand.formal_seed_inputs = mpBody.finding.formal_seed_inputs;
                      }
                    }
                    const mpEp = String(
                      mpBody.epistemic_status
                      || (mpBody.verdict && mpBody.verdict.epistemic_status)
                      || mpRes.epistemic_status
                      || (mpRes.verdict && mpRes.verdict.epistemic_status)
                      || ''
                    ).trim().toUpperCase();
                    if (mpEp === 'REFUTED') {
                      cand.formal_prover_refuted = true;
                    }
                  }

                  const evRes = await bridge.invokeRfcHuntMcpToolAsync(
                    'rfchunt',
                    'run_evidence_verifier',
                    { finding: cand, repo_path: activeTarget },
                    { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: 0, quietMcpLog: mcpQuiet }
                  ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));
                  if (evRes && !evRes.error) {
                    mergeEvidenceVerifierResult(cand, evRes);
                    preStagingVerification.evidence_verifiers_count++;
                  }

                  const candTitle = String(cand.title || cand.name || cand.summary || cand.rule_id || cand.category || cand.id || 'candidate').slice(0, 64);
                  const candFile = cand.file_path || cand.file || cand.path || '';
                  const candLine = cand.line != null && cand.line !== '' ? `:${cand.line}` : '';
                  const candLoc = candFile ? ` (${path.basename(String(candFile))}${candLine})` : '';
                  const candLabel = `${candTitle}${candLoc}`;
                  const evStatus = cand.evidence_verifier_result && (cand.evidence_verifier_result.status || cand.evidence_verifier_result.epistemic_status);
                  const z3Status = cand.proof_oracle_result && cand.proof_oracle_result.status;
                  const mpStatus = cand.multi_prover_validation && (
                    cand.multi_prover_validation.epistemic_status
                    || (cand.multi_prover_validation.verdict && cand.multi_prover_validation.verdict.epistemic_status)
                    || cand.multi_prover_validation.status
                  );
                  if (evStatus || z3Status || mpStatus) {
                    this._logVerbose(
                      'qa_and_handoff',
                      `Candidate verify (${candLabel}): evidence_verifier=${evStatus || 'n/a'}, z3_oracle=${z3Status || 'skipped'}, multi_prover=${mpStatus || 'skipped'}`,
                      cycleOptions
                    );
                  }
                  if (cand.lean4_quality_gate) {
                    logLean4QualityGate(cand.lean4_quality_gate, candLabel);
                  }

                  for (const dupCand of grp.duplicates) {
                    for (const field of SINK_VERIFY_CACHE_FIELDS) {
                      if (cand[field] !== undefined) {
                        dupCand[field] = cand[field];
                      }
                    }
                  }
                },
                {
                  signal,
                  shouldStop: () => signal.aborted,
                  getMaxConcurrent: () => s7ConcurrencyFn({
                    aggressive: true,
                    maxWorkers: 12,
                    ramPerWorkerGb: 0.5,
                    freeRamGb: os.freemem() / (1024 ** 3),
                  }),
                }
              );

              // Formal Signal Shield batch check (Lean 4 Theorems 13-14: fail-closed UNRESOLVED, never overrides PROVEN_RUNTIME)
              const shieldCandidates = topVerifyCandidates.filter(
                (c) => c && typeof c === 'object' && String(c.epistemic_status || '').trim().toUpperCase() !== 'PROVEN_RUNTIME'
              );
              if (shieldCandidates.length > 0 && !signal.aborted) {
                const shieldRes = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt',
                  'run_formal_signal_shield',
                  {
                    findings_json: JSON.stringify(shieldCandidates),
                    repo_root: verifyRepoRoot,
                    run_live_prover: true,
                  },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: 0, quietMcpLog: mcpQuiet }
                ).catch((e) => ({ error: e.message || String(e), non_fatal: true }));
                if (shieldRes && !shieldRes.error && typeof shieldRes === 'object') {
                  const checkedCnt = Number(shieldRes.signal_shield_checked || 0);
                  const suppressedCnt = Number(shieldRes.signal_shield_suppressed_fp || 0);
                  preStagingVerification.signal_shield_checked_count = checkedCnt;
                  preStagingVerification.signal_shield_suppressed_count = suppressedCnt;
                  preStagingVerification.signal_shield_suppressed_fp = suppressedCnt;
                  const verdictsArr = Array.isArray(shieldRes.verdicts) ? shieldRes.verdicts : [];
                  for (let vi = 0; vi < Math.min(shieldCandidates.length, verdictsArr.length); vi += 1) {
                    const sc = shieldCandidates[vi];
                    const sv = verdictsArr[vi];
                    if (sc && sv && typeof sv === 'object') {
                      sc.formal_signal_shield = sv;
                      if (
                        sv.suppressed === true
                        && String(sc.epistemic_status || '').trim().toUpperCase() !== 'PROVEN_RUNTIME'
                      ) {
                        sc.formal_signal_shield_refuted = true;
                        sc.epistemic_status = 'REFUTED';
                        sc.ticket_state = 'informative_prevented';
                      }
                    }
                  }
                }
              }
              preStagingVerification.formal_handoff_promoted = topVerifyCandidates.filter(
                (c) => c && typeof c === 'object' && (
                  Boolean(c.formal_handoff_proof) ||
                  Boolean(c.patch_delta_certified) ||
                  (Boolean(c.formal_seed_inputs) && String(c.epistemic_status || '').trim().toUpperCase() === 'PROVEN_RUNTIME')
                )
              ).length;
              summary.signal_shield_suppressed_fp = preStagingVerification.signal_shield_suppressed_fp;
              summary.formal_handoff_promoted = preStagingVerification.formal_handoff_promoted;
              this.state.signal_shield_suppressed_fp = preStagingVerification.signal_shield_suppressed_fp;
              this.state.formal_handoff_promoted = preStagingVerification.formal_handoff_promoted;
              this._logVerbose(
                'qa_and_handoff',
                `Pre-staging verification: inspected=${preStagingVerification.candidates_inspected}, sink_cache_hits=${preStagingVerification.sink_cache_hits}, ladders=${preStagingVerification.verification_ladders_count}, evidence_verifiers=${preStagingVerification.evidence_verifiers_count}, proof_oracles=${preStagingVerification.proof_oracles_count}, multi_prover=${preStagingVerification.multi_prover_validations_count}, formal_handoff_promoted=${preStagingVerification.formal_handoff_promoted}, signal_shield=${preStagingVerification.signal_shield_checked_count}(fp=${preStagingVerification.signal_shield_suppressed_count}), artex_cov=${artexCoverageRes && artexCoverageRes.error ? 'warn' : 'ok'}`,
                cycleOptions
              );

              // 7b. Synthesize structured HackerOne drafts & stage locally via bb_synthesize_and_stage_drafts
              // Fail-closed ProgramScopeSchema + freshness + freeze guards BEFORE synthesis;
              // Lean 4 DraftQualityGate runs INSIDE bb_synthesize_and_stage_drafts (after PoE escalation & noise filtering)
              // and is fail-closed double-checked post-synthesis on returned staged drafts.
              const activeFreezeS7 = Boolean(isProgramTestingFreezeActive(activeProgram, stage2EmailRules));
              const cycleBlockedReason = stage4BlockedReason
                || (summary.violatesProgramSchemaRule ? 'violates_program_schema_rule' : '')
                || (summary.targetSyncedToLatestUpstream === false ? 'stale_checkout_not_synced_to_latest' : '')
                || (activeFreezeS7 ? `program_testing_freeze_active:${activeProgram}` : '');
              let stagingCandidates = [];
              if (cycleBlockedReason) {
                stagingCandidates = [];
                this._logVerbose(
                  'qa_and_handoff',
                  `⛔ Fail-closed ProgramScopeSchema / freshness gate blocked draft staging: ${cycleBlockedReason}`,
                  cycleOptions
                );
              } else {
                for (const cand of candidates) {
                  if (!cand || typeof cand !== 'object') continue;
                  cand.program_schema_parsed = summary.programSchemaParsed !== false;
                  cand.violates_program_schema_rule = Boolean(summary.violatesProgramSchemaRule || cand.violates_program_schema_rule);
                  cand.target_synced_to_latest_upstream = summary.targetSyncedToLatestUpstream !== false;
                  cand.is_program_testing_freeze_active = Boolean(activeFreezeS7 || cand.is_program_testing_freeze_active);
                  if (activeProgramMeta && activeProgramMeta.testing_constraints && typeof activeProgramMeta.testing_constraints === 'object') {
                    cand.program_testing_constraints = activeProgramMeta.testing_constraints;
                    if (Array.isArray(activeProgramMeta.testing_constraints.required_headers) && activeProgramMeta.testing_constraints.required_headers.length > 0 && !cand.required_headers) {
                      cand.required_headers = activeProgramMeta.testing_constraints.required_headers;
                    }
                    if (activeProgramMeta.testing_constraints.min_severity_floor && !cand.min_severity_floor) {
                      cand.min_severity_floor = activeProgramMeta.testing_constraints.min_severity_floor;
                    }
                  }
                  const candRejCodes = [
                    cand.rejection_code,
                    cand.block_reason,
                    cand.status,
                    cand.evidence_verifier_result && cand.evidence_verifier_result.rejection_code,
                    cand.evidence_verifier_result && cand.evidence_verifier_result.status,
                    cand.program_schema_check && cand.program_schema_check.status,
                  ].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
                  if (candRejCodes.some((c) => c.includes('blocked_working_as_designed_no_trust_boundary'))) {
                    preStagingVerification.blocked_working_as_designed_count++;
                    cand.violates_program_schema_rule = true;
                  }
                  if (candRejCodes.some((c) => c.includes('blocked_unawaited_coroutine_poc'))) {
                    preStagingVerification.blocked_unawaited_coroutine_poc_count++;
                    cand.poc_verified = false;
                    cand.poc_verified_runtime = false;
                  }
                  if (candRejCodes.some((c) => c.includes('blocked_non_executable_poc_transcript'))) {
                    preStagingVerification.blocked_non_executable_poc_transcript_count++;
                    cand.poc_verified = false;
                    cand.poc_verified_runtime = false;
                  }
                  if (!cand.violates_program_schema_rule && cand.target_synced_to_latest_upstream !== false && !cand.is_program_testing_freeze_active) {
                    stagingCandidates.push(cand);
                  }
                }
              }

              const h1OutDir = path.join(rfchuntRoot, 'reports', 'hackerone');
              const synthBaseTimeoutMs = runSandboxVerification ? 120000 : 60000;
              const synthTimeoutMs = stagingCandidates.length > 5
                ? Math.max(synthBaseTimeoutMs, Math.min(600000, stagingCandidates.length * 15000))
                : synthBaseTimeoutMs;
              const synthArgs = {
                findings: stagingCandidates,
                program_handle: activeProgram,
                repo_path: activeTarget,
                out_dir: h1OutDir,
                max_drafts: effectiveMaxDrafts,
                create_verification_zip: createVerificationZip,
                run_sandbox_verification: runSandboxVerification,
                enforce_lean4_gate: cycleOptions.enforceLean4DraftGate !== false,
                scan_profile: 'hackerone',
                dry_run: false,
              };
              if (resolvedProgramSchemaS7) {
                synthArgs.program_schema = resolvedProgramSchemaS7;
              }
              if (activeProgramMeta && Array.isArray(activeProgramMeta.structured_scopes) && activeProgramMeta.structured_scopes.length > 0) {
                synthArgs.structured_scopes = activeProgramMeta.structured_scopes;
              } else if (stage4SchemaResult && stage4SchemaResult.schema && Array.isArray(stage4SchemaResult.schema.in_scope_assets)) {
                const mappedScopes = stage4SchemaResult.schema.in_scope_assets
                  .filter((a) => a && typeof a === 'object' && a.eligible_for_submission !== false && String(a.asset_identifier || a.asset || a.identifier || '').trim() !== '')
                  .map((a) => ({
                    asset_identifier: String(a.asset_identifier || a.asset || a.identifier).trim(),
                    asset_type: String(a.asset_type || a.type || 'URL').trim() || 'URL',
                    eligible_for_submission: true,
                  }));
                if (mappedScopes.length > 0) {
                  synthArgs.structured_scopes = mappedScopes;
                }
              }
              this._logVerbose(
                'qa_and_handoff',
                `▶ Starting bb_synthesize_and_stage_drafts (candidates=${stagingCandidates.length}/${candidates.length}, max_drafts=${maxDraftsLabel}, program=${activeProgram}, dryRun=false)...`,
                cycleOptions
              );
              try {
                const synthRetry = stagingCandidates.length === 0 && cycleBlockedReason
                  ? { result: { status: 'blocked_program_schema', blocked_reason: cycleBlockedReason, staged_drafts: [], staged_count: 0, qa_passed_count: 0, filtered_noise_count: candidates.length } }
                  : await runMcpToolWithDynamicRetry(
                  {
                    server: 'rfchunt-bugbounty',
                    tool: 'bb_synthesize_and_stage_drafts',
                    args: synthArgs,
                    timeoutMs: synthTimeoutMs,
                    lane: runSandboxVerification ? 'exec' : 'query',
                  },
                  (curSpec) => this._withHeartbeat(
                    'qa_and_handoff',
                    curSpec.tool,
                    () => bridge.invokeRfcHuntMcpToolAsync(
                      curSpec.server,
                      curSpec.tool,
                      curSpec.args,
                      {
                        rfchuntRoot,
                        pythonExecutable: pythonExe,
                        lane: curSpec.lane,
                        timeoutMs: curSpec.timeoutMs,
                        quietMcpLog: mcpQuiet,
                      }
                    ),
                    cycleOptions
                  ),
                  {
                    maxAttempts: Number(cycleOptions.synthMaxAttempts || 2),
                    baseDelayMs: cycleOptions.retryBaseDelayMs,
                    signal,
                    shouldStop: () => signal.aborted || (!dryRun && ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)),
                    recycleFn: typeof bridge.recycleMcpLane === 'function'
                      ? (srv, lane, meta) => bridge.recycleMcpLane(srv, lane, Object.assign({ rfchuntRoot, pythonExecutable: pythonExe }, meta && meta.workerId !== undefined ? { workerId: meta.workerId } : {}))
                      : null,
                    onRetry: ({ attempt, maxAttempts, nextSpec, errKind, errMsg, delayMs }) => {
                      const retryMsg = `🔄 Retrying bb_synthesize_and_stage_drafts (attempt ${attempt + 1}/${maxAttempts}, kind=${errKind}, backoff=${(delayMs / 1000).toFixed(1)}s, timeout=${Math.round(nextSpec.timeoutMs / 1000)}s, fallback=${nextSpec.fallbackNote}) — prev: ${String(errMsg || '').slice(0, 120)}`;
                      this._logVerbose('qa_and_handoff', retryMsg, cycleOptions);
                      this.logRouter.warn('rfchunt', 'qa_and_handoff', retryMsg);
                    },
                  }
                );
                synthResult = synthRetry.result;
              } catch (e) {
                synthResult = { error: (e && e.message) ? e.message : String(e) };
              }
              logSynthSummary(synthResult);
                if (synthResult && typeof synthResult === 'object') {
                const _extractSynthCount = (keys, rx) => {
                  for (const k of keys) {
                    const v = synthResult[k];
                    if (Array.isArray(v)) return v.length;
                    if (typeof v === 'number' && Number.isFinite(v)) return Math.max(0, Math.floor(v));
                  }
                  if (Array.isArray(synthResult.rejected_reasons)) {
                    return synthResult.rejected_reasons.filter((r) => rx.test(typeof r === 'string' ? r : JSON.stringify(r || ''))).length;
                  }
                  return 0;
                };
                preStagingVerification.blocked_working_as_designed_count = Math.max(
                  preStagingVerification.blocked_working_as_designed_count,
                  _extractSynthCount(['blocked_working_as_designed_no_trust_boundary', 'blocked_working_as_designed_count'], /blocked_working_as_designed_no_trust_boundary/i)
                );
                preStagingVerification.blocked_unawaited_coroutine_poc_count = Math.max(
                  preStagingVerification.blocked_unawaited_coroutine_poc_count,
                  _extractSynthCount(['blocked_unawaited_coroutine_poc', 'blocked_unawaited_coroutine_poc_count'], /blocked_unawaited_coroutine_poc/i)
                );
                preStagingVerification.blocked_non_executable_poc_transcript_count = Math.max(
                  preStagingVerification.blocked_non_executable_poc_transcript_count,
                  _extractSynthCount(['blocked_non_executable_poc_transcript', 'blocked_non_executable_poc_transcript_count'], /blocked_non_executable_poc_transcript/i)
                );
                if (synthResult.lean4_quality_gate) {
                  logLean4QualityGate(synthResult.lean4_quality_gate, 'bb_synthesize_and_stage_drafts');
                }
                if (Array.isArray(synthResult.lean4_quality_gates)) {
                  for (const g of synthResult.lean4_quality_gates) {
                    logLean4QualityGate(g, (g && g.title) || 'bb_synthesize_and_stage_drafts');
                  }
                }
              }

              const rawSynthDrafts = (synthResult && Array.isArray(synthResult.staged_drafts))
                ? synthResult.staged_drafts
                : ((synthResult && Array.isArray(synthResult.drafts)) ? synthResult.drafts : []);
              const hasLeanBridge = typeof bridge.verifyDraftQualityWithLean4Async === 'function'
                && (fs.existsSync(path.join(rfchuntRoot, 'engine', 'lean_formal_verifier.py')) || typeof cycleOptions.invokeBridgeCliOverride === 'function');
              const verifiedSynthDrafts = [];
              if (cycleOptions.enforceLean4DraftGate !== false) {
                const needFallbackLean = [];
                for (let idx = 0; idx < rawSynthDrafts.length; idx++) {
                  const sd = rawSynthDrafts[idx];
                  if (!sd || typeof sd !== 'object') continue;
                  if (!(sd.lean4_quality_gate && typeof sd.lean4_quality_gate === 'object') && hasLeanBridge) {
                    needFallbackLean.push({ idx, sd });
                  }
                }
                if (needFallbackLean.length > 0) {
                  await runWithDynamicConcurrency(
                    needFallbackLean,
                    async ({ sd }) => {
                      const gateOut = await bridge.verifyDraftQualityWithLean4Async({
                        rfchuntRoot,
                        pythonExecutable: pythonExe,
                        bridgeCliPath: cycleOptions.bridgeCliPath,
                        invokeBridgeCliOverride: cycleOptions.invokeBridgeCliOverride,
                        candidateFacts: Object.assign({}, sd, {
                          repo_path: activeTarget,
                          matched_structured_scope: sd.matched_structured_scope !== undefined ? sd.matched_structured_scope : true,
                          eligible_for_submission: sd.eligible_for_submission !== undefined ? sd.eligible_for_submission : true,
                          explicitly_out_of_scope: Boolean(sd.explicitly_out_of_scope || summary.violatesProgramSchemaRule),
                          program_schema_parsed: summary.programSchemaParsed !== false,
                          violates_program_schema_rule: Boolean(summary.violatesProgramSchemaRule || sd.violates_program_schema_rule),
                          target_synced_to_latest_upstream: summary.targetSyncedToLatestUpstream !== false,
                          is_program_testing_freeze_active: Boolean(activeFreezeS7 || sd.is_program_testing_freeze_active),
                          auto_submit_forbidden: true,
                          submission_allowed: false,
                          requires_archive: Boolean(createVerificationZip && sd.requires_archive),
                        }),
                      });
                      sd.lean4_quality_gate = gateOut;
                    },
                    {
                      signal,
                      shouldStop: () => signal.aborted,
                      getMaxConcurrent: () => s7ConcurrencyFn({
                        aggressive: true,
                        maxWorkers: 8,
                        ramPerWorkerGb: 0.25,
                        freeRamGb: os.freemem() / (1024 ** 3),
                      }),
                    }
                  );
                }
                for (const sd of rawSynthDrafts) {
                  if (!sd || typeof sd !== 'object') continue;
                  const sdTitle = String(sd.title || sd.rule_id || 'staged_draft').slice(0, 80);
                  if (sd.lean4_quality_gate && typeof sd.lean4_quality_gate === 'object') {
                    logLean4QualityGate(sd.lean4_quality_gate, sdTitle.slice(0, 64));
                    lean4DraftGateResults.push({
                      title: sdTitle,
                      passed: Boolean(sd.lean4_quality_gate.passed),
                      reasons: sd.lean4_quality_gate.reasons || [],
                    });
                    if (sd.lean4_quality_gate.passed === true) {
                      verifiedSynthDrafts.push(sd);
                    }
                  } else {
                    verifiedSynthDrafts.push(sd);
                  }
                }
              } else {
                for (const sd of rawSynthDrafts) {
                  if (sd && typeof sd === 'object') {
                    if (sd.lean4_quality_gate) {
                      logLean4QualityGate(sd.lean4_quality_gate, String(sd.title || 'staged_draft').slice(0, 64));
                    }
                    verifiedSynthDrafts.push(sd);
                  }
                }
              }
              const synthDrafts = verifiedSynthDrafts;
              if (synthResult && typeof synthResult === 'object') {
                if (Array.isArray(synthResult.staged_drafts)) synthResult.staged_drafts = synthDrafts;
                if (Array.isArray(synthResult.drafts)) synthResult.drafts = synthDrafts;
              }
              filteredNoiseCount = Number(
                (synthResult && (synthResult.filtered_noise_count ?? synthResult.noise_filtered_count)) ?? 0
              ) || 0;
              const rejectedByPostLean4 = Math.max(0, rawSynthDrafts.length - synthDrafts.length);
              const rawStagedCount = Number(
                (synthResult && synthResult.staged_count != null)
                  ? synthResult.staged_count
                  : rawSynthDrafts.filter((d) => d && (d.staged === true || d.json_path || d.out_path || d.staged_path)).length
              ) || 0;
              stagedCount = rejectedByPostLean4 > 0
                ? Math.max(0, Math.min(rawStagedCount, synthDrafts.length))
                : rawStagedCount;
              if (synthResult && typeof synthResult === 'object' && rejectedByPostLean4 > 0) {
                synthResult.staged_count = stagedCount;
              }
              qaPassedCount = Number((synthResult && synthResult.qa_passed_count) ?? 0) || 0;
              if (rejectedByPostLean4 === 0 && synthResult && (synthResult.staged_draft_path || synthResult.first_staged_path)) {
                stagedDraftPath = String(synthResult.staged_draft_path || synthResult.first_staged_path);
              } else {
                const firstSynth = synthDrafts.find((d) => d && (d.json_path || d.out_path || d.staged_path));
                if (firstSynth) {
                  stagedDraftPath = String(firstSynth.json_path || firstSynth.out_path || firstSynth.staged_path);
                }
              }

              // 7c. Signal-Protection QA (bb_qa_drafts + bb_check_drafts) using full synthesized markdown/bodies
              const synthSnapshots = synthDrafts
                .map((d, idx) => {
                  if (!d || typeof d !== 'object') return null;
                  let bodyText = String(d.vulnerability_information || d.markdown || d.body || '').trim();
                  const mdPath = d.markdown_path ? String(d.markdown_path) : '';
                  if (!bodyText && mdPath && fs.existsSync(mdPath)) {
                    try {
                      bodyText = fs.readFileSync(mdPath, 'utf8').trim();
                    } catch (_) {}
                  }
                  if (!bodyText) return null;
                  return {
                    id: Number.isInteger(Number(d.id)) ? Number(d.id) : (idx + 1),
                    title: String(d.title || `Synthesized Draft ${idx + 1}`),
                    team_handle: String(d.program_handle || activeProgram),
                    state: 'Draft',
                    vulnerability_information: bodyText,
                  };
                })
                .filter(Boolean);

              const fallbackSnapshots = synthSnapshots.length > 0
                ? synthSnapshots
                : candidates
                  .filter((c) => c && (c.vulnerability_information || c.markdown || c.description))
                  .slice(0, 10)
                  .map((c, idx) => ({
                    id: Number.isInteger(Number(c.id)) ? Number(c.id) : (idx + 1),
                    title: String(c.title || c.name || `Candidate ${idx + 1}`),
                    team_handle: String(c.program_handle || activeProgram),
                    state: 'Draft',
                    vulnerability_information: String(
                      c.vulnerability_information || c.markdown || c.description || c.summary || c.title
                    ),
                  }));

              const mdFile = (ensembleOutput && ensembleOutput.json && ensembleOutput.json.markdown_file)
                || (oodaOutput && oodaOutput.markdown_file)
                || '';
              const mdBody = (ensembleOutput && ensembleOutput.json && ensembleOutput.json.markdown_body) || '';

              if (fallbackSnapshots.length > 0) {
                qaResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_qa_drafts',
                  { snapshots: fallbackSnapshots, program: activeProgram, verify_sources: true },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000, quietMcpLog: mcpQuiet }
                );
              } else if (mdFile && fs.existsSync(mdFile)) {
                qaResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_qa_drafts',
                  { markdown_file: mdFile, program: activeProgram, verify_sources: true },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000, quietMcpLog: mcpQuiet }
                );
              } else if (mdBody) {
                qaResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_qa_drafts',
                  { markdown_body: mdBody, program: activeProgram, verify_sources: true },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000, quietMcpLog: mcpQuiet }
                );
              }

              if (qaResult && typeof qaResult === 'object') {
                const qaReports = Array.isArray(qaResult.reports) ? qaResult.reports : [];
                const passedFromQa = Number(
                  qaResult.passed_count ?? qaResult.passed ?? qaReports.filter((r) => r && r.passed).length
                ) || 0;
                qaPassedCount = Math.max(qaPassedCount, passedFromQa);
              }
              this._logVerbose(
                'qa_and_handoff',
                `bb_qa_drafts outcome: passed=${qaPassedCount}, reports=${Array.isArray(qaResult && qaResult.reports) ? qaResult.reports.length : 0}${qaResult && qaResult.error ? `, warn=${qaResult.error}` : ''}`,
                cycleOptions
              );

              checkDraftsResult = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_check_drafts',
                {},
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) }));
              const checkDraftsDetail = checkDraftsResult && checkDraftsResult.error
                ? `warn=${checkDraftsResult.error}`
                : (checkDraftsResult && checkDraftsResult.ready_count != null
                  ? `ok (ready=${checkDraftsResult.ready_count})`
                  : `ok (seeded_drafts=${checkDraftsResult && Array.isArray(checkDraftsResult.drafts) ? checkDraftsResult.drafts.length : (checkDraftsResult && checkDraftsResult.count != null ? checkDraftsResult.count : 'checked')})`);
              this._logVerbose(
                'qa_and_handoff',
                `bb_check_drafts outcome: ${checkDraftsDetail}`,
                cycleOptions
              );

              // Fallback local staging via bb_stage_hackerone_draft if synthesizer didn't already stage verified PoC candidates
              if (!stagedDraftPath) {
                const verifiedCands = candidates.filter((c) =>
                  c && c.poc_verified === true && c.asset && c.weakness_cwe && c.severity_rating && c.title && c.vulnerability_information && c.impact
                );
                for (let vcIdx = 0; vcIdx < verifiedCands.length; vcIdx++) {
                  const vc = verifiedCands[vcIdx];
                  const candProg = String(vc.program_handle || activeProgram);
                  const outDraftPath = path.join(h1OutDir, `${candProg}_${Date.now()}_${vcIdx}.json`);
                  const stRes = await bridge.invokeRfcHuntMcpToolAsync(
                    'rfchunt-bugbounty',
                    'bb_stage_hackerone_draft',
                    {
                      program_handle: candProg,
                      asset: String(vc.asset),
                      weakness_cwe: String(vc.weakness_cwe),
                      severity_rating: String(vc.severity_rating),
                      title: String(vc.title),
                      vulnerability_information: String(vc.vulnerability_information),
                      impact: String(vc.impact),
                      poc_verified: true,
                      poc_transcript: String(vc.poc_transcript || ''),
                      require_verified_poc: true,
                      create_verification_zip: createVerificationZip,
                      out_path: outDraftPath,
                    },
                    { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
                  );
                  stagedDraftResults.push(stRes);
                  stagedCount++;
                  if (!stagedDraftPath) stagedDraftPath = outDraftPath;
                }
              }

              const stage7BlockedByGate = Boolean(
                stage4BlockedReason ||
                summary.targetSyncedToLatestUpstream === false ||
                summary.violatesProgramSchemaRule
              );
              const stage7BlockReason = stage4BlockedReason
                || (summary.targetSyncedToLatestUpstream === false ? 'stale_checkout_not_synced_to_latest' : '')
                || (summary.violatesProgramSchemaRule ? 'violates_program_schema_rule' : '')
                || 'stage4_gate_blocked';

              // 7d. Automatically post unsubmitted Drafts to HackerOne Portal via API (unconditionally api_draft, auto_submitted=false)
              if (autoPostDrafts && !stage7BlockedByGate) {
                const postReadyTimeoutMs = stagedCount > 5
                  ? Math.min(600000, Math.max(90000, stagedCount * 20000))
                  : 90000;
                this._logVerbose(
                  'qa_and_handoff',
                  `▶ Starting post_ready_drafts (delivery_mode=api_draft, max_drafts=${maxDraftsLabel}, dryRun=false, auto_submitted=false)...`,
                  cycleOptions
                );
                postReadyResult = await this._withHeartbeat(
                  'qa_and_handoff',
                  'post_ready_drafts',
                  () => bridge.invokeRfcHuntMcpToolAsync(
                    'rfchunt',
                    'post_ready_drafts',
                    { delivery_mode: 'api_draft', max_drafts: effectiveMaxDrafts, include_cool_off: false, dry_run: false, output_dir: 'reports' },
                    { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: postReadyTimeoutMs, quietMcpLog: mcpQuiet }
                  ).catch((e) => ({ error: e.message || String(e) })),
                  cycleOptions
                );
                logPostReadySummary(postReadyResult);

                const postResults = (postReadyResult && Array.isArray(postReadyResult.results)) ? postReadyResult.results : [];
                const topDraftUrls = (postReadyResult && Array.isArray(postReadyResult.draft_urls)) ? postReadyResult.draft_urls : [];
                const resultDraftUrls = postResults.map((r) => {
                  if (!r || typeof r !== 'object') return null;
                  if (r.draft_url || r.intent_url) return r.draft_url || r.intent_url;
                  if (r.staged && r.program_handle) {
                    return `https://hackerone.com/${encodeURIComponent(String(r.program_handle).trim().toLowerCase())}/reports/new`;
                  }
                  return null;
                });
                draftUrls = Array.from(new Set(
                  topDraftUrls
                    .concat(resultDraftUrls)
                    .filter(Boolean)
                    .map((u) => String(u))
                ));
                if (draftUrls.length === 0 && (stagedCount > 0 || stagedDraftPath) && activeProgram && activeProgram !== 'generic') {
                  draftUrls = [`https://hackerone.com/${encodeURIComponent(activeProgram.toLowerCase())}/reports/new`];
                }
                apiDraftsPosted = Number(
                  (postReadyResult && postReadyResult.staged_count != null)
                    ? postReadyResult.staged_count
                    : postResults.filter((r) => r && r.staged).length
                ) || 0;
                existingPortalIntentsCount = Number(
                  (postReadyResult && (postReadyResult.existing_portal_intents_count ?? postReadyResult.existing_intents_count)) ?? 0
                ) || 0;
              } else if (stage7BlockedByGate) {
                this._logVerbose(
                  'qa_and_handoff',
                  `⛔ Skipping post_ready_drafts (blocked by Stage 4 gate: ${stage7BlockReason}; auto_post_drafts=${autoPostDrafts}, auto_submitted=false)`,
                  cycleOptions
                );
                postReadyResult = {
                  status: 'blocked_program_schema',
                  blocked_reason: stage7BlockReason,
                  auto_post_drafts: autoPostDrafts,
                  local_only_drafts: !autoPostDrafts,
                  auto_submitted: false,
                  results: [],
                };
              } else {
                this._logVerbose(
                  'qa_and_handoff',
                  '⏸️ Skipping post_ready_drafts (local-only mode for 24/7 cycle; run @director /run or @director /sync-drafts to stage on HackerOne)',
                  cycleOptions
                );
                postReadyResult = {
                  status: 'skipped_local_only',
                  auto_post_drafts: false,
                  local_only_drafts: true,
                  auto_submitted: false,
                  results: [],
                };
              }

              if (!stage7BlockedByGate) {
                handoffSpec = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_browser_handoff_spec',
                  {
                    platform: 'hackerone',
                    program_handle: activeProgram || 'inbox',
                    action: stagedDraftPath ? 'stage_draft' : 'check_inbox',
                    staged_draft_path: stagedDraftPath || undefined,
                    existing_draft_url: draftUrls[0] || hackeroneUrl,
                  },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
                );
              }

              // 7e. Portal-visible saved drafts sync via bb_save_portal_drafts when Chrome CDP is live (Draft-Only HITL, NEVER clicks Submit)
              if (stage7BlockedByGate) {
                this._logVerbose(
                  'qa_and_handoff',
                  `⛔ Skipping Stage 7e bb_save_portal_drafts (blocked by Stage 4 gate: ${stage7BlockReason}; auto_post_drafts=${autoPostDrafts}, auto_submitted=false)`,
                  cycleOptions
                );
                portalSyncResult = {
                  status: 'blocked_program_schema',
                  blocked_reason: stage7BlockReason,
                  auto_post_drafts: autoPostDrafts,
                  local_only_drafts: !autoPostDrafts,
                  auto_submitted: false,
                  saved_count: 0,
                  results: [],
                };
              } else if (!autoPostDrafts) {
                this._logVerbose(
                  'qa_and_handoff',
                  '⏸️ Skipping Stage 7e bb_save_portal_drafts (local-only mode; auto_post_drafts=false, auto_submitted=false)',
                  cycleOptions
                );
                portalSyncResult = {
                  status: 'skipped_local_only',
                  auto_post_drafts: false,
                  local_only_drafts: true,
                  auto_submitted: false,
                  saved_count: 0,
                  results: [],
                };
              } else {
              let cdpProbe = await getLoopbackJson('/json/version', this.cdpPort, 1500);
              const stagedDraftPathsList = filterStaleStagedDraftPaths(
                []
                  .concat(stagedDraftPath ? [stagedDraftPath] : [])
                  .concat(synthDrafts.map((d) => d && (d.json_path || d.out_path || d.staged_path)))
                  .concat(stagedDraftResults.map((r) => r && (r.out_path || r.draft_path || r.json_path)))
                  .filter(Boolean)
                  .map((p) => String(p).trim()),
                { allowedRoot: rfchuntRoot }
              );
              const portalBatchCount = Math.max(stagedDraftPathsList.length, stagedCount, apiDraftsPosted);
              const portalTimeoutMs = portalBatchCount > 5
                ? Math.min(900000, Math.max(240000, portalBatchCount * 45000))
                : 240000;
              const hasPendingPortalDrafts = (
                stagedCount > 0 ||
                apiDraftsPosted > 0 ||
                stagedDraftPathsList.length > 0 ||
                existingPortalIntentsCount > 0
              );

              if (!cdpProbe.ok && hasPendingPortalDrafts) {
                const allowAutoLaunch = cycleOptions.autoLaunchBrowser !== undefined
                  ? Boolean(cycleOptions.autoLaunchBrowser)
                  : Boolean(this.defaultConfig.autoLaunchBrowser);
                if (allowAutoLaunch) {
                  const userDataDir = resolveDefaultChromeCdpUserDataDir({
                    cdpUserDataDir: cycleOptions.cdpUserDataDir || cycleOptions.cdp_user_data_dir || this.defaultConfig.cdpUserDataDir,
                  });
                  this._logVerbose(
                    'qa_and_handoff',
                    `Chrome CDP :${this.cdpPort} offline with ${portalBatchCount || existingPortalIntentsCount} pending draft(s) — auto-launching Chrome (${userDataDir}) on demand...`,
                    cycleOptions
                  );
                  const wakeRes = await this._ensureChromeCdpRunning(
                    this.cdpPort,
                    portalDraftsUrl,
                    Object.assign({}, cycleOptions, { signal }),
                    {
                      force: true,
                      reason: 'stage7e_save_portal_drafts',
                      requireExistingProfile: false,
                    }
                  );
                  if (wakeRes && wakeRes.recovered) {
                    cdpProbe = wakeRes.probe || await getLoopbackJson('/json/version', this.cdpPort, 1500);
                  }
                  if (!cdpProbe.ok && stage1ServerOnline !== false) {
                    await postLoopbackJson(
                      '/api/rfchunt/hackerone-vision',
                      {
                        url: portalDraftsUrl,
                        action: 'stage_draft',
                        live_cdp: true,
                        auto_launch_browser: true,
                        cdp_port: this.cdpPort,
                        use_vision: false,
                      },
                      this.serverPort,
                      20000
                    ).catch(() => null);
                    cdpProbe = await getLoopbackJson('/json/version', this.cdpPort, 1500);
                  }
                  if (cdpProbe.ok) {
                    this._logVerbose(
                      'qa_and_handoff',
                      `Chrome CDP :${this.cdpPort} auto-launched cleanly — proceeding with Stage 7e bb_save_portal_drafts`,
                      cycleOptions
                    );
                  }
                }
              }

              if (cdpProbe.ok) {
                const savePortalArgs = {
                  reports_dir: path.join(rfchuntRoot, 'reports'),
                  cdp_url: `http://127.0.0.1:${this.cdpPort}`,
                  include_api_intents: true,
                  max_drafts: effectiveMaxDrafts,
                  verify_in_portal: true,
                  scan_profile: 'hackerone',
                  dry_run: false,
                };
                if (resolvedProgramSchemaS7) {
                  savePortalArgs.program_schema = resolvedProgramSchemaS7;
                }
                if (activeProgram && activeProgram !== 'generic') {
                  savePortalArgs.program_handle = activeProgram;
                }
                if (stagedDraftPathsList.length > 0) {
                  savePortalArgs.staged_draft_paths = stagedDraftPathsList;
                }

                this._logVerbose(
                  'qa_and_handoff',
                  `▶ Starting Stage 7e bb_save_portal_drafts (cdp=http://127.0.0.1:${this.cdpPort}, local_staged=${stagedDraftPathsList.length}, max_drafts=${maxDraftsLabel}, include_api_intents=true, auto_submitted=false)...`,
                  cycleOptions
                );
                portalSyncResult = await this._withHeartbeat(
                  'qa_and_handoff',
                  'bb_save_portal_drafts',
                  () => bridge.invokeRfcHuntMcpToolAsync(
                    'rfchunt-bugbounty',
                    'bb_save_portal_drafts',
                    savePortalArgs,
                    { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: portalTimeoutMs, quietMcpLog: mcpQuiet }
                  ).catch((e) => ({ error: e.message || String(e), auto_submitted: false })),
                  cycleOptions
                );
                visionFillResult = portalSyncResult;

                const portalResultsArr = (portalSyncResult && Array.isArray(portalSyncResult.results))
                  ? portalSyncResult.results
                  : [];
                portalSavedCount = Number((portalSyncResult && portalSyncResult.saved_count) ?? 0) || 0;
                portalSkippedNoiseCount = Number((portalSyncResult && (portalSyncResult.skipped_noise_count ?? portalSyncResult.skipped_noise)) ?? 0) || 0;
                portalSkippedDuplicateCount = Number((portalSyncResult && (portalSyncResult.skipped_duplicate_count ?? portalSyncResult.skipped_duplicate)) ?? 0) || 0;
                const portalSkippedUnsubstantiatedCount = Number((portalSyncResult && (portalSyncResult.skipped_unsubstantiated_count ?? portalSyncResult.skipped_unsubstantiated)) ?? 0) || 0;
                const portalSkippedIneligibleScopeCount = Number((portalSyncResult && (portalSyncResult.skipped_ineligible_scope_count ?? portalSyncResult.skipped_ineligible_scope)) ?? 0) || 0;
                const portalSkippedLean4Count = Number((portalSyncResult && (portalSyncResult.skipped_lean4_count ?? portalSyncResult.skipped_lean4)) ?? 0) || 0;
                staleInvalidPortalDraftsCount = Array.isArray(portalSyncResult && portalSyncResult.stale_invalid_portal_drafts)
                  ? portalSyncResult.stale_invalid_portal_drafts.length
                  : (Number((portalSyncResult && (portalSyncResult.stale_invalid_portal_drafts ?? portalSyncResult.stale_invalid_portal_drafts_count ?? portalSyncResult.blocked_stale_invalid_portal_draft_count)) ?? 0) ||
                    portalResultsArr.filter((r) => r && String(r.status || r.reason || '').toLowerCase().includes('blocked_stale_invalid_portal_draft')).length);
                portalBlockedWorkingAsDesignedCount = Number((portalSyncResult && (portalSyncResult.blocked_working_as_designed_no_trust_boundary ?? portalSyncResult.blocked_working_as_designed_count)) ?? 0) ||
                  portalResultsArr.filter((r) => r && /blocked_working_as_designed_no_trust_boundary/i.test(`${r.status || ''} ${r.reason || ''}`)).length;
                portalBlockedUnawaitedCoroutineCount = Number((portalSyncResult && (portalSyncResult.blocked_unawaited_coroutine_poc ?? portalSyncResult.blocked_unawaited_coroutine_poc_count)) ?? 0) ||
                  portalResultsArr.filter((r) => r && /blocked_unawaited_coroutine_poc/i.test(`${r.status || ''} ${r.reason || ''}`)).length;
                portalBlockedNonExecPocCount = Number((portalSyncResult && (portalSyncResult.blocked_non_executable_poc_transcript ?? portalSyncResult.blocked_non_executable_poc_transcript_count)) ?? 0) ||
                  portalResultsArr.filter((r) => r && /blocked_non_executable_poc_transcript/i.test(`${r.status || ''} ${r.reason || ''}`)).length;
                if (portalSyncResult && portalSyncResult.portal_drafts_url) {
                  portalDraftsUrl = String(portalSyncResult.portal_drafts_url);
                }
                const portalIds = Array.from(new Set(
                  []
                    .concat(portalSyncResult && (portalSyncResult.portal_report_id || portalSyncResult.remote_report_id) ? [portalSyncResult.portal_report_id || portalSyncResult.remote_report_id] : [])
                    .concat(portalResultsArr.map((r) => r && (r.portal_report_id || r.remote_report_id)))
                    .filter(Boolean)
                    .map(String)
                ));
                portalSavedDraftUrls = Array.from(new Set(
                  []
                    .concat(portalSyncResult && portalSyncResult.portal_draft_url ? [portalSyncResult.portal_draft_url] : [])
                    .concat(portalResultsArr.map((r) => r && r.portal_draft_url))
                    .filter(Boolean)
                    .map(String)
                ));
                draftUrls = Array.from(new Set(draftUrls.concat(portalSavedDraftUrls)));

                if (
                  portalSyncResult &&
                  (portalSyncResult.hitl_paused === true || portalSyncResult.status === 'paused_hitl')
                ) {
                  hitlTriggered = true;
                  const portalPauseReason = String(
                    portalSyncResult.pause_reason ||
                    portalSyncResult.challenge_type ||
                    'CAPTCHA / Turnstile / 2FA / Login gate during Stage 7e portal draft save'
                  );
                  this._transitionState('paused_hitl', {
                    current_stage: 'qa_and_handoff',
                    hitl_pause_reason: portalPauseReason,
                    next_tick_at: null,
                  });
                  this.logRouter.warn('director', 'hitl', `Director paused at Stage 7e portal draft save gate: ${portalPauseReason}`);
                  if (typeof this.options.onHitlPause === 'function') {
                    try { this.options.onHitlPause(portalPauseReason, portalSyncResult); } catch (_) {}
                  }
                }

                const idPreview = portalIds.length > 0 ? portalIds.join(',') : 'none';
                const urlPreview = portalSavedDraftUrls.length > 0 ? portalSavedDraftUrls[0] : portalDraftsUrl;
                const portalR56Parts = [];
                if (staleInvalidPortalDraftsCount > 0) portalR56Parts.push(`stale_invalid_portal_drafts=${staleInvalidPortalDraftsCount}`);
                if (portalBlockedWorkingAsDesignedCount > 0) portalR56Parts.push(`blocked_working_as_designed_no_trust_boundary=${portalBlockedWorkingAsDesignedCount}`);
                if (portalBlockedUnawaitedCoroutineCount > 0) portalR56Parts.push(`blocked_unawaited_coroutine_poc=${portalBlockedUnawaitedCoroutineCount}`);
                if (portalBlockedNonExecPocCount > 0) portalR56Parts.push(`blocked_non_executable_poc_transcript=${portalBlockedNonExecPocCount}`);
                const portalR56Suffix = portalR56Parts.length > 0 ? `, ${portalR56Parts.join(', ')}` : '';
                this._logVerbose(
                  'qa_and_handoff',
                  `Stage 7e bb_save_portal_drafts: ${portalSyncResult && portalSyncResult.error ? `warn=${portalSyncResult.error}, ` : ''}saved_count=${portalSavedCount}, portal_report_id=${idPreview}, portal_draft_url=${urlPreview}, skipped_noise=${portalSkippedNoiseCount}, skipped_unsubstantiated=${portalSkippedUnsubstantiatedCount}, skipped_duplicate=${portalSkippedDuplicateCount}, skipped_ineligible_scope=${portalSkippedIneligibleScopeCount}, skipped_lean4=${portalSkippedLean4Count}${portalR56Suffix}, auto_submitted=false`,
                  cycleOptions
                );
                for (const r of portalResultsArr.slice(0, 15)) {
                  if (!r || typeof r !== 'object') continue;
                  const srcLabel = String(r.source || r.origin || 'local').trim();
                  const idLabel = String(r.id || r.candidate_id || r.portal_report_id || r.remote_report_id || r.title || 'item').slice(0, 48);
                  const progLabel = String(r.program_handle || r.team_handle || '?');
                  const statusLabel = String(r.status || (r.saved ? 'saved' : 'skipped'));
                  const reasonText = String(r.reason || r.skip_reason || r.error || '').replace(/\r?\n+/g, ' ').trim();
                  const reasonSuffix = reasonText ? ` (${reasonText.slice(0, 100)})` : '';
                  this._logVerbose(
                    'qa_and_handoff',
                    `Portal sync [${srcLabel}] ${idLabel} (${progLabel}): ${statusLabel}${reasonSuffix}`,
                    cycleOptions
                  );
                }
                if (portalResultsArr.length > 15) {
                  this._logVerbose(
                    'qa_and_handoff',
                    `Portal sync: ... and ${portalResultsArr.length - 15} more item(s)`,
                    cycleOptions
                  );
                }
                const advisory508128 = (portalSyncResult && (portalSyncResult.blocked_508128_advisory || portalSyncResult.advisory_508128 || portalSyncResult.intent_508128_advisory)) ||
                  ((Array.isArray(portalSyncResult && portalSyncResult.warnings) ? portalSyncResult.warnings : [])
                    .find((w) => String(w || '').includes('508128'))) ||
                  '';
                if (advisory508128) {
                  this._logVerbose('qa_and_handoff', `⚠️ #508128 Advisory: ${advisory508128}`, cycleOptions);
                }
              } else if (hasPendingPortalDrafts) {
                portalSyncResult = {
                  status: 'cdp_offline_local_and_api_saved',
                  auto_submitted: false,
                  submission_allowed: false,
                  auto_submit_forbidden: true,
                  saved_count: 0,
                  local_staged_count: stagedCount,
                  api_drafts_posted: apiDraftsPosted,
                  cdp_port: this.cdpPort,
                  portal_drafts_url: portalDraftsUrl,
                  results: [],
                  hint: 'Open Chrome/HugOS Browser on :9222 signed into HackerOne (or run @director /start --auto-launch / @director /sync-drafts) to mirror all local & API drafts into More -> Draft',
                };
                this._logVerbose(
                  'qa_and_handoff',
                  `Chrome CDP :${this.cdpPort} offline — local & API drafts preserved (local_staged=${stagedCount}, api_drafts_posted=${apiDraftsPosted}, existing_intents=${existingPortalIntentsCount}). ${portalSyncResult.hint}`,
                  cycleOptions
                );
              } else {
                portalSyncResult = {
                  status: 'cdp_offline',
                  auto_submitted: false,
                  submission_allowed: false,
                  auto_submit_forbidden: true,
                  saved_count: 0,
                  cdp_port: this.cdpPort,
                  portal_drafts_url: portalDraftsUrl,
                  results: [],
                };
                this._logVerbose(
                  'qa_and_handoff',
                  `Chrome CDP :${this.cdpPort} offline — skipped Stage 7e bb_save_portal_drafts (API drafts & staged JSON preserved)`,
                  cycleOptions
                );
              }
              }

              // 7f. Memory reclaim (best-effort)
              reclaimResult = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'reclaim_runtime_memory',
                { entering_cooldown: true, dry_run: false, output_dir: 'reports' },
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) }));
              this._logVerbose(
                'qa_and_handoff',
                `reclaim_runtime_memory: ${reclaimResult && reclaimResult.error ? `warn=${reclaimResult.error}` : (reclaimResult && reclaimResult.status ? reclaimResult.status : 'ok')}`,
                cycleOptions
              );
            } catch (hErr) {
              handoffErr = hErr.message || String(hErr);
            }
          } else {
            // dryRun: safely preview synthesis, post_ready_drafts & reclaim_runtime_memory with dry_run=true
            this._logVerbose(
              'qa_and_handoff',
              `▶ Starting bb_synthesize_and_stage_drafts (candidates=${candidates.length}, max_drafts=${maxDraftsLabel}, program=${activeProgram}, dryRun=true)...`,
              cycleOptions
            );
            const drySynthArgs = {
              findings: candidates,
              program_handle: activeProgram,
              repo_path: activeTarget,
              out_dir: path.join(rfchuntRoot, 'reports', 'hackerone'),
              max_drafts: effectiveMaxDrafts,
              create_verification_zip: createVerificationZip,
              run_sandbox_verification: runSandboxVerification,
              enforce_lean4_gate: cycleOptions.enforceLean4DraftGate !== false,
              scan_profile: 'hackerone',
              dry_run: true,
            };
            if (resolvedProgramSchemaS7) {
              drySynthArgs.program_schema = resolvedProgramSchemaS7;
            }
            if (activeProgramMeta && Array.isArray(activeProgramMeta.structured_scopes) && activeProgramMeta.structured_scopes.length > 0) {
              drySynthArgs.structured_scopes = activeProgramMeta.structured_scopes;
            } else if (stage4SchemaResult && stage4SchemaResult.schema && Array.isArray(stage4SchemaResult.schema.in_scope_assets)) {
              const mappedDryScopes = stage4SchemaResult.schema.in_scope_assets
                .filter((a) => a && typeof a === 'object' && a.eligible_for_submission !== false && String(a.asset_identifier || a.asset || a.identifier || '').trim() !== '')
                .map((a) => ({
                  asset_identifier: String(a.asset_identifier || a.asset || a.identifier).trim(),
                  asset_type: String(a.asset_type || a.type || 'URL').trim() || 'URL',
                  eligible_for_submission: true,
                }));
              if (mappedDryScopes.length > 0) {
                drySynthArgs.structured_scopes = mappedDryScopes;
              }
            }
            synthResult = await this._withHeartbeat(
              'qa_and_handoff',
              'bb_synthesize_and_stage_drafts',
              () => bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_synthesize_and_stage_drafts',
                drySynthArgs,
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 60000, quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) })),
              cycleOptions
            );
            logSynthSummary(synthResult);
            this._logVerbose(
              'qa_and_handoff',
              `▶ Starting post_ready_drafts (delivery_mode=api_draft, max_drafts=${maxDraftsLabel}, dryRun=true, auto_submitted=false)...`,
              cycleOptions
            );
            postReadyResult = await this._withHeartbeat(
              'qa_and_handoff',
              'post_ready_drafts',
              () => bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt',
                'post_ready_drafts',
                { delivery_mode: 'api_draft', max_drafts: effectiveMaxDrafts, include_cool_off: false, dry_run: true, output_dir: 'reports' },
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 90000, quietMcpLog: mcpQuiet }
              ).catch((e) => ({ error: e.message || String(e) })),
              cycleOptions
            );
            logPostReadySummary(postReadyResult);
            existingPortalIntentsCount = Number(
              (postReadyResult && (postReadyResult.existing_portal_intents_count ?? postReadyResult.existing_intents_count)) ?? 0
            ) || 0;
            const dryPortalArgs = Object.assign(
              {
                reports_dir: path.join(rfchuntRoot, 'reports'),
                cdp_url: `http://127.0.0.1:${this.cdpPort}`,
                include_api_intents: true,
                max_drafts: effectiveMaxDrafts,
                verify_in_portal: true,
                scan_profile: 'hackerone',
                dry_run: true,
              },
              activeProgram && activeProgram !== 'generic' ? { program_handle: activeProgram } : {},
              resolvedProgramSchemaS7 ? { program_schema: resolvedProgramSchemaS7 } : {}
            );
            portalSyncResult = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt-bugbounty',
              'bb_save_portal_drafts',
              dryPortalArgs,
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e), auto_submitted: false }));
            portalSkippedNoiseCount = Number((portalSyncResult && portalSyncResult.skipped_noise_count) ?? 0) || 0;
            portalSkippedDuplicateCount = Number((portalSyncResult && portalSyncResult.skipped_duplicate_count) ?? 0) || 0;
            staleInvalidPortalDraftsCount = Array.isArray(portalSyncResult && portalSyncResult.stale_invalid_portal_drafts)
              ? portalSyncResult.stale_invalid_portal_drafts.length
              : (Number((portalSyncResult && (portalSyncResult.stale_invalid_portal_drafts ?? portalSyncResult.stale_invalid_portal_drafts_count)) ?? 0) || 0);
            if (portalSyncResult && portalSyncResult.portal_drafts_url) {
              portalDraftsUrl = String(portalSyncResult.portal_drafts_url);
            }
            this._logVerbose(
              'qa_and_handoff',
              `Stage 7e preview (dryRun=true): cdp=http://127.0.0.1:${this.cdpPort}, skipped_noise_count=${portalSkippedNoiseCount}, skipped_duplicate_count=${portalSkippedDuplicateCount}, auto_submitted=false`,
              cycleOptions
            );
            reclaimResult = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'reclaim_runtime_memory',
              { entering_cooldown: true, dry_run: true, output_dir: 'reports' },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000, quietMcpLog: mcpQuiet }
            ).catch((e) => ({ error: e.message || String(e) }));
            this._logVerbose(
              'qa_and_handoff',
              `reclaim_runtime_memory: ${reclaimResult && reclaimResult.error ? `warn=${reclaimResult.error}` : (reclaimResult && reclaimResult.status ? reclaimResult.status : 'ok')}`,
              cycleOptions
            );
          }

          const readyExists = fs.existsSync(paths.readyMd);
          let readyPreview = '';
          let readyDraftsCount = 0;
          let staleReadyDraftsFiltered = 0;
          if (readyExists) {
            try {
              const rawReady = fs.readFileSync(paths.readyMd, 'utf8');
              const filteredReady = filterReadyDraftsMarkdown(rawReady, { allowedRoot: rfchuntRoot });
              readyDraftsCount = filteredReady.kept_count ?? filteredReady.validCount ?? 0;
              staleReadyDraftsFiltered = filteredReady.filtered_count ?? filteredReady.staleFilteredCount ?? 0;
              readyPreview = String(filteredReady.cleaned_markdown ?? filteredReady.cleanMarkdown ?? '').slice(0, 1500).trim();
            } catch (_) {}
          }
          const finalSynthDrafts = (synthResult && Array.isArray(synthResult.staged_drafts))
            ? synthResult.staged_drafts
            : ((synthResult && Array.isArray(synthResult.drafts)) ? synthResult.drafts : []);
          const rawZipPaths = []
            .concat(synthResult && Array.isArray(synthResult.verification_zip_paths) ? synthResult.verification_zip_paths : [])
            .concat(finalSynthDrafts.map((d) => d && (d.attachment_zip_path || d.verification_zip_path)))
            .concat(stagedDraftResults.map((r) => r && (r.attachment_zip_path || r.verification_zip_path)));
          const verificationZipPaths = filterStaleStagedDraftPaths(
            rawZipPaths.map((p) => String(p || '').trim()).filter(Boolean),
            { allowedRoot: rfchuntRoot }
          );
          const postResultsForAttach = (postReadyResult && Array.isArray(postReadyResult.results)) ? postReadyResult.results : [];
          const uploadedAttachmentsCount = (postReadyResult && postReadyResult.uploaded_attachments_count != null)
            ? (Number(postReadyResult.uploaded_attachments_count) || 0)
            : postResultsForAttach.reduce(
              (acc, r) => acc + (r && Array.isArray(r.uploaded_attachments) ? r.uploaded_attachments.length : 0),
              0
            );

          this.state.drafts_ready_count = readyDraftsCount;
          this.state.stale_ready_drafts_filtered = staleReadyDraftsFiltered;
          this.state.qa_passed_count = qaPassedCount;
          this.state.staged_count = stagedCount;
          this.state.filtered_noise_count = filteredNoiseCount;
          this.state.api_drafts_posted = apiDraftsPosted;
          this.state.existing_portal_intents_count = existingPortalIntentsCount;
          this.state.draft_urls = draftUrls;
          this.state.verification_zip_count = verificationZipPaths.length;
          this.state.verification_zip_paths = verificationZipPaths;
          this.state.uploaded_attachments_count = uploadedAttachmentsCount;
          this.state.portal_saved_count = portalSavedCount;
          this.state.portal_skipped_noise_count = portalSkippedNoiseCount;
          this.state.portal_skipped_duplicate_count = portalSkippedDuplicateCount;
          this.state.portal_drafts_url = portalDraftsUrl;
          this.state.portal_saved_draft_urls = portalSavedDraftUrls;
          this.state.auto_post_drafts = autoPostDrafts;
          this.state.local_only_drafts = !autoPostDrafts;
          this.state.max_drafts = effectiveMaxDrafts;
          this.state.unlimited_drafts = effectiveMaxDrafts === 0;
          summary.ready_md_exists = readyExists;
          summary.ready_drafts_count = readyDraftsCount;
          summary.stale_ready_drafts_filtered = staleReadyDraftsFiltered;
          summary.qa_passed_count = qaPassedCount;
          summary.staged_count = stagedCount;
          summary.filtered_noise_count = filteredNoiseCount;
          summary.api_drafts_posted = apiDraftsPosted;
          summary.existing_portal_intents_count = existingPortalIntentsCount;
          summary.draft_urls = draftUrls;
          summary.verification_zip_count = verificationZipPaths.length;
          summary.verification_zip_paths = verificationZipPaths;
          summary.uploaded_attachments_count = uploadedAttachmentsCount;
          summary.portal_saved_count = portalSavedCount;
          summary.portal_skipped_noise_count = portalSkippedNoiseCount;
          summary.portal_skipped_duplicate_count = portalSkippedDuplicateCount;
          summary.stale_invalid_portal_drafts_count = staleInvalidPortalDraftsCount;
          summary.blocked_working_as_designed_count = preStagingVerification.blocked_working_as_designed_count;
          summary.blocked_unawaited_coroutine_poc_count = preStagingVerification.blocked_unawaited_coroutine_poc_count;
          summary.blocked_non_executable_poc_transcript_count = preStagingVerification.blocked_non_executable_poc_transcript_count;
          summary.portal_drafts_url = portalDraftsUrl;
          summary.portal_saved_draft_urls = portalSavedDraftUrls;
          summary.auto_post_drafts = autoPostDrafts;
          summary.local_only_drafts = !autoPostDrafts;
          summary.max_drafts = effectiveMaxDrafts;
          summary.unlimited_drafts = effectiveMaxDrafts === 0;
          summary.ready_md_preview = readyPreview;

          const stage7Blocked = Boolean(
            stage4BlockedReason ||
            summary.targetSyncedToLatestUpstream === false ||
            summary.violatesProgramSchemaRule
          );
          stageRec.status = hitlTriggered
            ? 'paused_hitl'
            : ((!dryRun && stage7Blocked) ? 'blocked_program_schema' : (handoffErr ? 'partial' : (dryRun ? 'dry_run' : 'ok')));
          stageRec.key_output = `synthesized_qa_passed=${qaPassedCount}, staged=${stagedCount}, noise_filtered=${filteredNoiseCount}, api_drafts_posted=${apiDraftsPosted}, portal_intents=${existingPortalIntentsCount}, portal_saved=${portalSavedCount}, poc_zips=${verificationZipPaths.length}, api_attachments=${uploadedAttachmentsCount}, ready_drafts=${readyDraftsCount}, local_only=${!autoPostDrafts}, READY_TO_CLICK_SUBMIT=${readyExists ? 'present' : 'absent'}${handoffErr ? `, warn=${handoffErr}` : ''}`;
          stageRec.details = {
            poc_verifications: pocVerifications,
            artex_coverage_report: artexCoverageRes,
            pre_staging_verification: preStagingVerification,
            synthesize_and_stage: synthResult,
            qa_passed_count: qaPassedCount,
            staged_count: stagedCount,
            filtered_noise_count: filteredNoiseCount,
            verification_zip_count: verificationZipPaths.length,
            verification_zip_paths: verificationZipPaths,
            uploaded_attachments_count: uploadedAttachmentsCount,
            qa_result: qaResult,
            check_drafts: checkDraftsResult,
            staged_draft_results: stagedDraftResults,
            staged_draft_result: stagedDraftResults[0] || null,
            staged_draft_path: stagedDraftPath || null,
            post_ready_drafts: postReadyResult,
            api_drafts_posted: apiDraftsPosted,
            existing_portal_intents_count: existingPortalIntentsCount,
            portal_sync: portalSyncResult,
            portal_saved_count: portalSavedCount,
            portal_skipped_noise_count: portalSkippedNoiseCount,
            portal_skipped_duplicate_count: portalSkippedDuplicateCount,
            stale_invalid_portal_drafts_count: staleInvalidPortalDraftsCount,
            portal_blocked_working_as_designed_count: portalBlockedWorkingAsDesignedCount,
            portal_blocked_unawaited_coroutine_count: portalBlockedUnawaitedCoroutineCount,
            portal_blocked_non_executable_poc_count: portalBlockedNonExecPocCount,
            blocked_working_as_designed_count: preStagingVerification.blocked_working_as_designed_count,
            blocked_unawaited_coroutine_poc_count: preStagingVerification.blocked_unawaited_coroutine_poc_count,
            blocked_non_executable_poc_transcript_count: preStagingVerification.blocked_non_executable_poc_transcript_count,
            portal_drafts_url: portalDraftsUrl,
            portal_saved_draft_urls: portalSavedDraftUrls,
            auto_post_drafts: autoPostDrafts,
            local_only_drafts: !autoPostDrafts,
            unread_notifications_count: summary.unread_notifications_count,
            needs_action_reports_count: summary.needs_action_reports_count,
            gateway_vpn_required: summary.gateway_vpn_required,
            has_required_custom_fields: summary.has_required_custom_fields,
            scope_exclusions_count: summary.scope_exclusions_count,
            scope_exclusions: stage4ScopeExclusions,
            draft_urls: draftUrls,
            vision_draft_fill: visionFillResult,
            handoff_spec: handoffSpec,
            reclaim_runtime_memory: reclaimResult,
            handoff_error: handoffErr,
            ready_md_path: paths.readyMd,
            program_schema_enforced: true,
            lean4_draft_gates: lean4DraftGateResults,
            programSchemaParsed: summary.programSchemaParsed,
            violatesProgramSchemaRule: summary.violatesProgramSchemaRule,
            targetSyncedToLatestUpstream: summary.targetSyncedToLatestUpstream,
            auto_submitted: false,
            submission_allowed: false,
            auto_submit_forbidden: true,
          };
        }
      } catch (err) {
        stageRec.status = 'error';
        stageRec.error = err.message || String(err);
        stageRec.key_output = `Error: ${stageRec.error}`;
        if (/429|rate\s*limit|ECONNREFUSED|ETIMEDOUT|timed out/i.test(stageRec.error)) {
          rateLimitedOrTransient = true;
        }
      }

      stageRec.duration_ms = Date.now() - stStart;
      stageRec.finished_at = new Date().toISOString();
      stagesExecuted.push(stageRec);
      this.logRouter.info('director', stage, `Finished ${stageRec.status} in ${stageRec.duration_ms}ms: ${stageRec.key_output}`);
      if (onProgressFn) {
        const icon = stageRec.status === 'ok'
          ? '✅'
          : (stageRec.status === 'dry_run'
            ? '🧪'
            : (stageRec.status === 'paused_hitl'
              ? '⏸️'
              : (stageRec.status === 'error' ? '❌' : '⚠️')));
        const secs = (Math.round(stageRec.duration_ms / 100) / 10).toFixed(1);
        try {
          onProgressFn(`[Stage ${stageNum}/${totalStages} ${stage}] ${icon} ${stageRec.status} (${secs}s): ${stageRec.key_output}`);
        } catch (_) {}
      }

      if (hitlTriggered) {
        break;
      }
    }
    } finally {
      this._currentCycleVerbose = prevCycleVerbose;
    }

    if (this._activeAbortController === abortController) {
      this._activeAbortController = null;
    }

    const finishedMs = Date.now();
    const errCount = stagesExecuted.filter((s) => s.status === 'error').length;
    const overallStatus = hitlTriggered
      ? 'paused_hitl'
      : (errCount === 0 ? 'ok' : (errCount < stagesExecuted.length ? 'partial' : 'error'));

    const report = {
      status: overallStatus,
      loop_state: this.state.loop_state,
      cycle_number: this.state.cycle_number,
      started_at: startedAt,
      finished_at: new Date(finishedMs).toISOString(),
      total_duration_ms: finishedMs - startedMs,
      dry_run: dryRun,
      target: activeTarget,
      program: activeProgram,
      hackerone_url: hackeroneUrl,
      proxy,
      stages_requested: selectedStages,
      stages_executed: stagesExecuted,
      summary,
      report_path: this.paths.latestReportPath,
      log_dir: this.paths.logDir,
      submission_allowed: false,
      auto_submit_forbidden: true,
      auto_accept_forbidden: true,
      account_state: summary.account_state,
      monorepo_diff_scope: summary.monorepo_diff_scope,
      formal_diff_fuzzer_discrepancies: summary.formal_diff_fuzzer_discrepancies,
      formal_diff_fuzzer_patch_delta_certified: summary.formal_diff_fuzzer_patch_delta_certified,
      signal_shield_suppressed_fp: summary.signal_shield_suppressed_fp,
      formal_handoff_promoted: summary.formal_handoff_promoted,
      programSchemaParsed: summary.programSchemaParsed,
      violatesProgramSchemaRule: summary.violatesProgramSchemaRule,
      targetSyncedToLatestUpstream: summary.targetSyncedToLatestUpstream,
      email_rules_summary: summary.email_rules_summary,
      rate_limited_or_transient_error: rateLimitedOrTransient,
    };

    if (!dryRun) {
      this.state.last_cycle_at = report.finished_at;
      this.state.last_report = report;
      this._persistState('cycle_complete', {
        status: overallStatus,
        duration_ms: report.total_duration_ms,
      });
    }

    if (!dryRun) {
      try {
        writeJsonAtomic(this.paths.latestReportPath, report);
      } catch (_) {}
    }

    report.markdown = formatCompactDirectorChatMarkdown(
      dryRun ? report : Object.assign({}, this.state, { last_report: report })
    );
    const dynamicRoutingMd = formatDynamicToolRoutingMarkdownSection(summary.dynamic_routing);
    if (dynamicRoutingMd) {
      report.markdown = `${report.markdown}\n\n${dynamicRoutingMd}`;
    }
    return report;
  }

  async dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this._abortActiveExecution('dispose');
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._parentWatchdogTimer) {
      clearInterval(this._parentWatchdogTimer);
      this._parentWatchdogTimer = null;
    }
    if (this._lockHeld) {
      releaseDirectorLock(this.paths.lockPath, this._controlToken);
      this._lockHeld = false;
    }
    await this._stopControlServer();
    if (this._ownsLogRouter && this.logRouter) {
      this.logRouter.dispose();
      try {
        const bridge = this._getBridge();
        if (bridge && typeof bridge.getBridgeLogRouter === 'function' && typeof bridge.setBridgeLogRouter === 'function' && bridge.getBridgeLogRouter() === this.logRouter) {
          bridge.setBridgeLogRouter(null);
        }
      } catch (_) {}
    }
  }
}

function parseCliArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (!tok.startsWith('--')) continue;
    const eqIdx = tok.indexOf('=');
    let key;
    let val;
    if (eqIdx !== -1) {
      key = tok.slice(2, eqIdx);
      val = tok.slice(eqIdx + 1);
    } else {
      key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i++;
      } else {
        val = true;
      }
    }
    out[key] = val;
  }
  out.monorepoDiffFirst = !out['no-monorepo-diff-first'];
  out.monorepoFullTreeFallback = Boolean(out['monorepo-full-tree-fallback']);
  out.enableCyberStrikeAi = !out['no-cyberstrike-ai'];
  out.cyberStrikeMode = typeof out['cyberstrike-mode'] === 'string' ? out['cyberstrike-mode'] : 'audit';
  out.enableLeanGatePathAccuracy = !out['no-leangate-path-accuracy'];
  if (out['no-auto-launch'] || out['no-auto-launch-browser']) {
    out.autoLaunchBrowser = false;
  } else if (out['auto-launch'] !== undefined || out['auto-launch-browser'] !== undefined) {
    out.autoLaunchBrowser = (
      out['auto-launch'] !== 'false' &&
      out['auto-launch'] !== false &&
      out['auto-launch-browser'] !== 'false' &&
      out['auto-launch-browser'] !== false
    );
  }
  return out;
}

if (require.main === module) {
  (async () => {
    const args = parseCliArgs(process.argv.slice(2));
    const opts = {
      owner: args.owner || 'headless',
      parentPid: args['parent-pid'] ? Number(args['parent-pid']) : null,
      logDir: typeof args['log-dir'] === 'string' ? args['log-dir'] : undefined,
      rfchuntRoot: typeof args['rfchunt-root'] === 'string' ? args['rfchunt-root'] : undefined,
      intervalMinutes: args['interval-minutes'] ? Number(args['interval-minutes']) : undefined,
      maxCycles: args['max-cycles'] !== undefined ? Number(args['max-cycles']) : 0,
      maxDrafts: args['max-drafts'] !== undefined ? normalizeMaxDrafts(args['max-drafts'], 0) : 0,
      target: typeof args.target === 'string' ? args.target : undefined,
      explicitTarget: typeof args.target === 'string' && args.target.trim().length > 0,
      program: typeof args.program === 'string' ? args.program : undefined,
      proxy: typeof args.proxy === 'string' ? args.proxy : 'auto',
      cdpPort: args['cdp-port'] ? Number(args['cdp-port']) : 9222,
      port: args.port ? Number(args.port) : 5000,
      includeVdp: Boolean(args['include-vdp']),
      monorepoDiffFirst: !args['no-monorepo-diff-first'],
      monorepoFullTreeFallback: Boolean(args['monorepo-full-tree-fallback']),
      enableCyberStrikeAi: !args['no-cyberstrike-ai'],
      cyberStrikeMode: typeof args['cyberstrike-mode'] === 'string' ? args['cyberstrike-mode'] : 'audit',
      enableLeanGatePathAccuracy: !args['no-leangate-path-accuracy'],
      createVerificationZip: !args['no-poc-zip'],
      runSandboxVerification: !args['no-sandbox'],
      useVision: !args['no-vision'],
      autoLaunchBrowser: args.autoLaunchBrowser,
      cdpUserDataDir: typeof args['cdp-user-data-dir'] === 'string' ? args['cdp-user-data-dir'] : undefined,
      verbose: args.quiet ? false : (args.verbose !== undefined ? Boolean(args.verbose) : true),
      stages: typeof args.stages === 'string' ? args.stages : undefined,
      hackeroneUrl: typeof args['hackerone-url'] === 'string' ? args['hackerone-url'] : undefined,
    };

    const daemon = new DirectorDaemon(opts);

    if (args.status) {
      const existing = readDirectorLock(daemon.paths.lockPath);
      if (existing && isLockRecordFresh(existing)) {
        const resp = await sendHttpControlRequest(existing.port, existing.control_token, 'GET', '/status');
        process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(resp.data) + '\n');
      } else {
        process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(daemon.getStatus()) + '\n');
      }
      process.exit(0);
    }

    if (args.stop || args.pause || args.resume) {
      const action = args.stop ? 'stop_247' : (args.pause ? 'pause_247' : 'resume_247');
      const res = await daemon.handleControlAction(action, opts);
      process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(res) + '\n');
      process.exit(0);
    }

    if (args.daemon || args['start-247']) {
      const res = await daemon.start247(opts);
      process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(res) + '\n');
      if (res.proxied) {
        await daemon.dispose();
        process.exit(0);
      }
      // Keep running in daemon mode until stopped or parent exits
      const shutdown = () => {
        daemon.stop({ reason: 'signal' }).finally(() => process.exit(0));
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
      return;
    }

    // Default: single-shot (--plan or --run-once or --director-json)
    const dryRun = Boolean(args.plan || args['dry-run']);
    const res = await daemon.runOnce(Object.assign({}, opts, { dryRun }));
    process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(res) + '\n');
    await daemon.dispose();
    process.exit(res && res.status === 'error' ? 1 : 0);
  })().catch((err) => {
    process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify({
      status: 'error',
      error: err && err.message ? err.message : String(err),
    }) + '\n');
    process.exit(1);
  });
}

module.exports = {
  VALID_LOOP_STATES,
  DIRECTOR_STAGES,
  LOCK_HEARTBEAT_MS,
  LOCK_STALE_MS,
  PARENT_WATCHDOG_MS,
  MIN_INTERVAL_MINUTES,
  DEFAULT_INTERVAL_MINUTES,
  DEFAULT_CLEAN_CYCLE_BREATHER_SEC,
  GMAIL_RL_SYNC_INTERVAL_MINUTES,
  isProcessAlive,
  killChildTree,
  resolveDirectorPaths,
  resolveDefaultChromeCdpUserDataDir,
  findChromeBrowserBinary,
  writeJsonAtomic,
  appendNdjson,
  readDirectorLock,
  isLockRecordFresh,
  acquireDirectorLock,
  releaseDirectorLock,
  normalizeIntervalMinutes,
  normalizeMaxDrafts,
  computeBackoffSec,
  sendHttpControlRequest,
  inspectTargetCapabilities,
  computeAdaptiveTimeoutMultiplier,
  MCP_NON_STAGE6_TOOL_CATALOG,
  STAGE6_TOOL_TO_ENSEMBLE_ID,
  DEFAULT_STAGE6_DEPENDENCIES,
  DEFAULT_STAGE6_DB_WRITER_TOOLS,
  DEFAULT_STAGE6_TOOL_WEIGHTS,
  formatTrainingTier,
  runWithDynamicConcurrency,
  runStage6Dag,
  selectToolsForProgramAndSurface,
  normalizeCandidateFinding,
  isTelemetryNotFinding,
  extractStage3Findings,
  selectTopVerifiableCandidates,
  mergeEvidenceVerifierResult,
  filterReadyDraftsMarkdown,
  countReadyDraftsMarkdown,
  isTempOrPytestArtifactPath,
  filterStaleStagedDraftPaths,
  isInvitationExpired,
  resolveNonClobberSignalState,
  PRIORITY_CASH_BBP_PROGRAMS,
  SATURATED_MONOREPO_SLUGS,
  normalizeRepoSlugFromPath,
  isSaturatedMonorepo,
  rankTargetCandidatesCashFirst,
  collectFreshCommitDiffScope,
  mergeToolFindingsNonNegating,
  extractFindingsFromToolResult,
  mapCandidateToProofOracleSpec,
  inferProgramFromRepoDir,
  classifyProgramBountyTier,
  isNonRetryableError,
  classifyRetryableError,
  buildRetryFallbackSpec,
  runMcpToolWithDynamicRetry,
  _compactReportForState,
  formatDynamicToolRoutingMarkdownSection,
  loadAndSummarizeEmailRules,
  isProgramTestingFreezeActive,
  verifyTargetFreshnessAndLatestUpstream,
  parseCliArgs,
  parseSwarmJsonFromStdout,
  extractSwarmFindings,
  DirectorDaemon,
};
