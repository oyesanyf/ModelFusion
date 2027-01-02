'use strict';

/**
 * IDE/rfchunt_ide_bridge.js
 * HugOS IDE Native Bridge for RFCHunt MCP & HackerOne Interactive Computer Use.
 *
 * Security & Environment Invariants:
 * - Strictly `shell: false` & `windowsHide: true` when spawning RFCHunt stdio MCP servers or tools.
 * - Loopback-only HTTP endpoints (`127.0.0.1` / `localhost` / `::1`) for local ModelFusion calls & proxies.
 * - Strict `https://hackerone.com/...` URL allowlist for HackerOne portal targets.
 * - Unconditional Draft-Only HITL (`submission_allowed: false`, `auto_submit_forbidden: true`, zero `submit_approved_draft`).
 * - Never bypasses Cloudflare Turnstile, CAPTCHA, 2FA, or login prompts (always pauses for HITL).
 * - Strictly read-only Gmail sync (delegates to `art_sync_gmail_hackerone_rl` / `/api/rfchunt/gmail-sync`).
 * - Zero Windows Registry or system PATH mutations (process-scoped env only).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const {
  StreamLineSplitter,
  formatCompactDirectorChatMarkdown,
} = require('./director_log_router');

const VALID_ACTIONS = Object.freeze([
  'inspect_scope',
  'check_inbox',
  'stage_draft',
]);

const HITL_INVARIANTS = Object.freeze([
  'Never bypass Cloudflare Turnstile, CAPTCHA, 2FA, or login gates.',
  'Draft-Only HITL enforced: never auto-submits reports (manual browser Submit only).',
  'Verify poc_verified === true (verbatim Linux PoC transcript) before staging drafts.',
  'Explicit human confirmation required inside visible browser pane.',
]);

const STOP_WORDS = new Set([
  'process', 'hackerone', 'hacker1', 'interactive', 'workflow', 'for', 'on', 'to', 'the',
  'a', 'an', 'in', 'with', 'program', 'handle', 'action', 'inspect', 'scope', 'check',
  'inbox', 'stage', 'draft', 'report', 'reports', 'triage', 'rfchunt',
  'bugbounty', 'bug', 'bounty', 'computer', 'use', 'and', 'review', 'staged', 'drafts',
  'pause', 'at', 'hitl', 'captcha', 'gates', 'inspect_scope', 'check_inbox', 'stage_draft',
  'hackerone-interactive', 'h1-interactive', 'h1-draft',
  'bugbounty-interactive', '@agent', '@hackerone', '@rfchunt', '/hackerone', '/hackerone-interactive',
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

const AUTOPROVISION_HEARTBEAT_MS = 10000;
const AUTOPROVISION_STALE_MS = 45000;

let _sharedLogRouter = null;
function setBridgeLogRouter(router) {
  _sharedLogRouter = router || null;
}
function getBridgeLogRouter() {
  if (_sharedLogRouter) return _sharedLogRouter;
  if (typeof globalThis !== 'undefined' && globalThis.__hugosDirectorLogRouter) {
    return globalThis.__hugosDirectorLogRouter;
  }
  return null;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function isValidRfcHuntRoot(dirPath) {
  if (!dirPath) return false;
  const hasEntry =
    fs.existsSync(path.join(dirPath, 'mcp_server.py')) ||
    fs.existsSync(path.join(dirPath, 'bugbounty_mcp_server.py')) ||
    fs.existsSync(path.join(dirPath, 'hunt.py'));
  const hasEngine = fs.existsSync(path.join(dirPath, 'engine', 'host_containment.py'));
  return hasEntry && hasEngine;
}

function resolveRfcHuntRoot(explicitRoot) {
  if (explicitRoot && String(explicitRoot).trim() && isValidRfcHuntRoot(String(explicitRoot).trim())) {
    return String(explicitRoot).trim();
  }
  const envRoot = process.env.RFCHUNT_ROOT;
  if (envRoot && envRoot.trim() && isValidRfcHuntRoot(envRoot.trim())) return envRoot.trim();
  const exeDir = process.execPath ? path.dirname(process.execPath) : '';
  const candidates = [
    // Bundled IDE / extension-relative paths (`resources/app/mcp/rfchunt`)
    path.resolve(__dirname, '..', '..', '..', 'mcp', 'rfchunt'),
    // Repo-relative paths (`IDE/rfchunt_ide_bridge.js` -> `mcp/rfchunt`, or `IDE/vscode/extensions/copilot/dist` -> `mcp/rfchunt`)
    path.resolve(__dirname, '..', 'mcp', 'rfchunt'),
    path.resolve(__dirname, '..', '..', 'mcp', 'rfchunt'),
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'mcp', 'rfchunt'),
    ...(exeDir ? [
      path.join(exeDir, 'resources', 'app', 'mcp', 'rfchunt'),
      path.join(exeDir, 'mcp', 'rfchunt'),
    ] : []),
    path.join(process.cwd(), 'mcp', 'rfchunt'),
    // Legacy external fallbacks
    path.resolve(__dirname, '..', '..', 'rfchunt'),
    path.resolve(__dirname, '..', 'rfchunt'),
    'd:\\harfile\\rfchunt',
    'c:\\harfile\\rfchunt',
  ];
  for (const cand of candidates) {
    if (isValidRfcHuntRoot(cand)) {
      return cand;
    }
  }
  return path.resolve(__dirname, '..', '..', '..', 'mcp', 'rfchunt');
}

function isWritableDir(dirPath) {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    fs.accessSync(dirPath, fs.constants.W_OK);
    const probe = path.join(dirPath, `.rfchunt_probe_${process.pid}_${Date.now()}`);
    const fd = fs.openSync(probe, 'w');
    fs.closeSync(fd);
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

function resolveWritableDbPath(rfchuntRoot) {
  const envDb = process.env.RFCHUNT_DB_PATH;
  if (envDb && envDb.trim()) {
    const resolved = envDb.trim();
    try { fs.mkdirSync(path.dirname(resolved), { recursive: true }); } catch (_) {}
    return resolved;
  }
  const rootStr = String(rfchuntRoot || '').trim();
  const isProtected = /(?:^|[\\/])program files(?:\s*\(x86\))?(?:[\\/]|$)/i.test(rootStr);
  if (rootStr && !isProtected && isWritableDir(rootStr)) {
    return path.join(rootStr, 'terminator.db');
  }
  const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || path.join(os.homedir(), 'AppData', 'Local');
  const fallbackDir = path.join(localApp, 'HugOS IDE', 'rfchunt');
  try { fs.mkdirSync(fallbackDir, { recursive: true }); } catch (_) {}
  return path.join(fallbackDir, 'terminator.db');
}

function resolvePythonExecutable(rfchuntRoot) {
  if (process.env.RFCHUNT_PYTHON && process.env.RFCHUNT_PYTHON.trim()) {
    return process.env.RFCHUNT_PYTHON.trim();
  }
  const venvPy = path.join(rfchuntRoot, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(venvPy)) return venvPy;
  const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || path.join(os.homedir(), 'AppData', 'Local');
  const corePy = path.join(localApp, 'Python', 'pythoncore-3.14-64', 'python.exe');
  if (fs.existsSync(corePy)) return corePy;
  if (fs.existsSync('C:\\Python314\\python.exe')) return 'C:\\Python314\\python.exe';
  return 'python';
}

function resolveBridgeCliScript(explicitRoot = null, options = {}) {
  const optPath = options && (options.bridgeCliPath || options.bridge_cli_path);
  if (optPath && String(optPath).trim()) {
    return path.resolve(String(optPath).trim());
  }
  const rfchuntRoot = resolveRfcHuntRoot(explicitRoot || (options && options.rfchuntRoot));
  const exeDir = process.execPath ? path.dirname(process.execPath) : '';
  const candidates = [
    path.resolve(__dirname, '..', 'scripts', 'rfchunt_bridge_cli.py'),
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'scripts', 'rfchunt_bridge_cli.py'),
    path.resolve(rfchuntRoot, '..', '..', 'scripts', 'rfchunt_bridge_cli.py'),
    path.join(process.cwd(), 'scripts', 'rfchunt_bridge_cli.py'),
    ...(exeDir ? [
      path.join(exeDir, 'scripts', 'rfchunt_bridge_cli.py'),
      path.join(exeDir, 'resources', 'app', 'scripts', 'rfchunt_bridge_cli.py'),
    ] : []),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
        return cand;
      }
    } catch (_) {}
  }
  return candidates[0];
}

function isTempOrPytestArtifactPath(rawPath, opts = {}) {
  const s = String(rawPath || '').trim();
  if (!s) return false;
  const norm = s.replace(/\\/g, '/');
  const low = norm.toLowerCase();

  if (/(?:^|\/)(?:pytest-of-[^/]+|pytest[-_][^/]*|_pytest|rfchunt_gate[^/]*|rfchunt_swarm_[^/]*|test_synthesize_[^/]*|test_ready_submit[^/]*|test_draft_hygiene[^/]*|tmp_path[^/]*)(?:\/|$)/i.test(norm)) {
    return true;
  }

  const allowedRoot = opts && opts.allowedRoot ? String(opts.allowedRoot).trim() : '';
  if (allowedRoot) {
    try {
      const absRoot = path.resolve(allowedRoot);
      const absPath = path.isAbsolute(s) ? path.resolve(s) : path.resolve(absRoot, s);
      const cmpRoot = process.platform === 'win32' ? absRoot.toLowerCase() : absRoot;
      const cmpPath = process.platform === 'win32' ? absPath.toLowerCase() : absPath;
      const rel = path.relative(cmpRoot, cmpPath);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        const relNorm = rel.replace(/\\/g, '/');
        return /(?:^|\/)(?:tmp|temp|pytest[^/]*|_pytest|rfchunt_gate[^/]*|rfchunt_swarm_[^/]*|test_synthesize_[^/]*|tmp_path[^/]*)(?:\/|$)/i.test(relNorm);
      }
    } catch (_) {}
  }

  if (/(?:^|\/)(?:appdata\/local\/temp|windows\/temp|private\/tmp|var\/tmp|tmp|temp)(?:\/|$)/i.test(low)) {
    return true;
  }
  try {
    const sysTmp = path.resolve(os.tmpdir()).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
    const resolvedLow = path.resolve(s).replace(/\\/g, '/').toLowerCase();
    if (sysTmp && (low === sysTmp || low.startsWith(`${sysTmp}/`) || resolvedLow === sysTmp || resolvedLow.startsWith(`${sysTmp}/`))) {
      return true;
    }
  } catch (_) {}
  return false;
}

function _extractArtifactPathsFromBlock(blockText) {
  const paths = [];
  const txt = String(blockText || '');
  const pushPath = (raw) => {
    const p = String(raw || '').trim();
    if (!p || /^https?:\/\//i.test(p)) return;
    if (!paths.includes(p)) paths.push(p);
  };
  const backtickRx = /`([^`\r\n]+?\.(?:md|zip|json))`/gi;
  let m;
  while ((m = backtickRx.exec(txt)) !== null) {
    pushPath(m[1]);
  }
  const labeledRx = /(?:Staged\s+Markdown|Staged\s+Draft|Verification\s+Archive(?:\s*\(\.zip\))?|Local\s+Draft|Draft\s+JSON|draft|archive|markdown|json|path|file|zip|poc)\s*:\s*`?([^\s`)\r\n]+?\.(?:md|zip|json))`?/gi;
  while ((m = labeledRx.exec(txt)) !== null) {
    pushPath(m[1]);
  }
  const driveOrUnixRx = /`([A-Za-z]:[\\/][^`\r\n]+?\.(?:md|zip|json)|\/[^`\s\r\n]+?\.(?:md|zip|json))`/gi;
  while ((m = driveOrUnixRx.exec(txt)) !== null) {
    pushPath(m[1]);
  }
  return paths;
}

function _isArtifactBlockStaleOrTemp(blockText, opts = {}) {
  const checkDisk = opts.requireExistingFiles !== false && opts.checkDiskExistence !== false;
  const allowedRoot = opts && opts.allowedRoot ? String(opts.allowedRoot).trim() : '';
  const refs = _extractArtifactPathsFromBlock(blockText);
  if (refs.length === 0) {
    if (/(?:AppData[\\/]Local[\\/]Temp[\\/]|pytest-of-|rfchunt_gate|rfchunt_swarm_|test_synthesize_)/i.test(String(blockText || ''))) {
      return { stale: true, reason: 'temp_or_pytest_path', paths: [] };
    }
    return { stale: false, reason: '', paths: [] };
  }
  for (const refPath of refs) {
    if (isTempOrPytestArtifactPath(refPath, opts)) {
      return { stale: true, reason: `temp_or_pytest_path:${refPath}`, paths: refs };
    }
    if (checkDisk) {
      const isAbs = path.isAbsolute(refPath) || /^[A-Za-z]:[\\/]/.test(refPath);
      const diskPath = isAbs ? refPath : (allowedRoot ? path.resolve(allowedRoot, refPath) : null);
      if (diskPath) {
        if (isTempOrPytestArtifactPath(diskPath, opts)) {
          return { stale: true, reason: `temp_or_pytest_path:${refPath}`, paths: refs };
        }
        try {
          if (!fs.existsSync(diskPath)) {
            return { stale: true, reason: `missing_on_disk:${refPath}`, paths: refs };
          }
        } catch (_) {
          return { stale: true, reason: `missing_on_disk:${refPath}`, paths: refs };
        }
      }
    }
  }
  return { stale: false, reason: '', paths: refs };
}

function filterReadyDraftsMarkdown(rawMarkdown, opts = {}) {
  const raw = String(rawMarkdown || '');
  if (!raw.trim()) {
    return {
      kept_count: 0,
      validCount: 0,
      filtered_count: 0,
      staleFilteredCount: 0,
      entries: [],
      filteredEntries: [],
      filtered_reasons: [],
      cleaned_markdown: '',
      cleanMarkdown: '',
    };
  }

  const lines = raw.split(/\r?\n/);
  const hasBulletEntries = lines.some((l) => /^-\s+\*\*\[/.test(l));
  const headerLines = [];
  const blocks = [];

  if (hasBulletEntries) {
    // Bullet-entry mode: split each `- **[...]` item independently; never count bare `##` section headers as drafts.
    let cur = null;
    for (const line of lines) {
      if (/^-\s+\*\*\[/.test(line)) {
        if (cur) blocks.push(cur);
        cur = { kind: 'bullet', lines: [line] };
      } else if (cur && (/^\s+-\s+/.test(line) || /^\s{2,}\S/.test(line))) {
        cur.lines.push(line);
      } else {
        if (cur) {
          blocks.push(cur);
          cur = null;
        }
        headerLines.push(line);
      }
    }
    if (cur) blocks.push(cur);
  } else {
    // Pure heading mode (P6.4 compatibility): `##` / `###` headings represent individual draft sections.
    let cur = null;
    for (const line of lines) {
      if (/^#{2,3}\s+/.test(line)) {
        if (cur) blocks.push(cur);
        cur = { kind: 'heading', lines: [line] };
      } else if (cur) {
        cur.lines.push(line);
      } else {
        headerLines.push(line);
      }
    }
    if (cur) blocks.push(cur);
  }

  const entries = [];
  const filteredEntries = [];
  const filteredReasons = [];
  for (const blk of blocks) {
    const text = blk.lines.join('\n').trim();
    if (!text) continue;
    const chk = _isArtifactBlockStaleOrTemp(text, opts);
    if (chk.stale) {
      filteredEntries.push({ text, reason: chk.reason, paths: chk.paths });
      filteredReasons.push(chk.reason);
    } else {
      entries.push(text);
    }
  }

  const cleanParts = [];
  const headTrim = headerLines.join('\n').trim();
  if (headTrim) cleanParts.push(headTrim);
  if (entries.length > 0) {
    cleanParts.push(entries.join('\n\n'));
  } else if (filteredEntries.length > 0) {
    cleanParts.push('- *(No valid QA-verified drafts ready to submit; stale/temp entries filtered.)*');
  }
  const cleanMdOut = cleanParts.join('\n\n').trim();
  return {
    kept_count: entries.length,
    validCount: entries.length,
    filtered_count: filteredEntries.length,
    staleFilteredCount: filteredEntries.length,
    entries,
    filteredEntries,
    filtered_reasons: filteredReasons,
    cleaned_markdown: cleanMdOut,
    cleanMarkdown: cleanMdOut,
  };
}

function countReadyDraftsMarkdown(rawMarkdown, opts = {}) {
  return filterReadyDraftsMarkdown(rawMarkdown, opts).validCount;
}

function resolveNonClobberSignalState(candidates = [], prevState = {}, options = {}) {
  let listInput = candidates;
  let prevInput = prevState;
  let optsInput = options;
  if (!Array.isArray(candidates) && candidates && typeof candidates === 'object') {
    const obj = candidates;
    prevInput = {
      signal_score: obj.previousSignal ?? obj.prevSignal ?? obj.previous_signal ?? null,
      signal_established: obj.previousEstablished ?? obj.previous_established ?? false,
      reputation_score: obj.previousReputation ?? obj.previous_reputation ?? null,
    };
    listInput = [
      {
        signal_score: obj.incomingSignal ?? obj.signal_score ?? null,
        signal_established: obj.incomingEstablished ?? obj.signal_established,
        reputation_score: obj.incomingReputation ?? obj.reputation_score ?? null,
        allow_zero_overwrite: Boolean(obj.allowZeroOverwrite || obj.allow_zero_overwrite),
        live_verified: Boolean(obj.liveVerified || obj.live_verified),
        source: obj.source || 'incoming',
      },
    ];
    optsInput = {
      allowZeroOverwrite: Boolean(obj.allowZeroOverwrite || obj.allow_zero_overwrite || obj.liveVerified || obj.live_verified),
    };
  }
  const prev = (prevInput && typeof prevInput === 'object') ? prevInput : {};
  const prevSigRaw = prev.signal_score;
  const prevSig = (prevSigRaw !== null && prevSigRaw !== undefined && prevSigRaw !== '' && Number.isFinite(Number(prevSigRaw)))
    ? Number(prevSigRaw)
    : null;
  const prevEst = Boolean(prev.signal_established) || (prevSig !== null && Math.abs(prevSig) > 1e-9);
  const prevRepRaw = prev.reputation_score;
  const prevRep = (prevRepRaw !== null && prevRepRaw !== undefined && prevRepRaw !== '' && Number.isFinite(Number(prevRepRaw)))
    ? Number(prevRepRaw)
    : null;

  const list = Array.isArray(listInput) ? listInput.filter((c) => c && typeof c === 'object') : [];
  const hasOtherNonZero = list.some((c) => {
    const v = c.signal_score;
    return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Math.abs(Number(v)) > 1e-9;
  });
  const establishedNonZeroBaseline = (prevSig !== null && Math.abs(prevSig) > 1e-9) || prevEst || hasOtherNonZero;

  let chosenSig = prevSig;
  let chosenEst = prevEst;
  let chosenRep = prevRep;
  let chosenSource = prevSig !== null ? 'previous_state' : 'none';
  let zeroClobberPrevented = false;

  for (const cand of list) {
    const allowZero = Boolean(cand.allow_zero_overwrite || cand.live_verified || (optsInput && optsInput.allowZeroOverwrite));
    const rawSig = cand.signal_score;
    if (rawSig !== null && rawSig !== undefined && rawSig !== '' && typeof rawSig !== 'boolean' && Number.isFinite(Number(rawSig))) {
      const numSig = Number(rawSig);
      if (Math.abs(numSig) < 1e-9 && !allowZero && establishedNonZeroBaseline) {
        zeroClobberPrevented = true;
      } else {
        chosenSig = numSig;
        chosenSource = String(cand.source || 'candidate');
        if (cand.signal_established !== undefined && cand.signal_established !== null) {
          chosenEst = Boolean(cand.signal_established);
        } else if (Math.abs(numSig) > 1e-9) {
          chosenEst = true;
        }
        break;
      }
    }
  }

  if (!chosenEst) {
    for (const cand of list) {
      if (cand.signal_established === true) {
        chosenEst = true;
        break;
      }
    }
  }

  const hasPositiveRepBaseline = (prevRep !== null && prevRep > 0) || list.some((c) => {
    const v = c.reputation_score;
    return v !== null && v !== undefined && v !== '' && typeof v !== 'boolean' && Number.isFinite(Number(v)) && Number(v) > 0;
  });
  for (const cand of list) {
    const allowZero = Boolean(cand.allow_zero_overwrite || cand.live_verified || (optsInput && optsInput.allowZeroOverwrite));
    const rawRep = cand.reputation_score;
    if (rawRep !== null && rawRep !== undefined && rawRep !== '' && typeof rawRep !== 'boolean' && Number.isFinite(Number(rawRep))) {
      const numRep = Number(rawRep);
      if (numRep === 0 && !allowZero && hasPositiveRepBaseline) {
        continue;
      }
      chosenRep = numRep;
      break;
    }
  }

  return {
    signal_score: chosenSig,
    signal_established: Boolean(chosenEst),
    reputation_score: chosenRep,
    zero_overwrite_blocked: zeroClobberPrevented,
    zero_clobber_prevented: zeroClobberPrevented,
    source: chosenSource,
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

function acquireAutoProvisionLock(rfchuntRoot, owner = 'ide') {
  const root = resolveRfcHuntRoot(rfchuntRoot);
  const toolsDir = path.join(root, 'tools');
  const lockPath = path.join(toolsDir, '.autoprovision.lock');
  fs.mkdirSync(toolsDir, { recursive: true });

  for (let attempt = 0; attempt < 4; attempt++) {
    const nowIso = new Date().toISOString();
    const meta = {
      pid: process.pid,
      owner,
      started_at: nowIso,
      heartbeat_at: nowIso,
    };
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, JSON.stringify(meta, null, 2) + '\n', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      const timer = setInterval(() => {
        try {
          if (!fs.existsSync(lockPath)) return;
          const tmp = `${lockPath}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify({
            pid: process.pid,
            owner,
            started_at: meta.started_at,
            heartbeat_at: new Date().toISOString(),
          }, null, 2) + '\n', 'utf8');
          fs.renameSync(tmp, lockPath);
        } catch (_) {}
      }, AUTOPROVISION_HEARTBEAT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
      return { acquired: true, lockPath, owner, timer, pid: process.pid };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch (_) {}
      const hbMs = existing ? Date.parse(existing.heartbeat_at || existing.started_at || '') : NaN;
      const alive = existing && existing.pid ? isProcessAlive(existing.pid) : false;
      const fresh = alive && Number.isFinite(hbMs) && (Date.now() - hbMs) <= AUTOPROVISION_STALE_MS;
      if (fresh) {
        return { acquired: false, lockPath, holder: existing };
      }
      try { fs.unlinkSync(lockPath); } catch (_) {}
    }
  }
  let holder = null;
  try { holder = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
  return { acquired: false, lockPath, holder };
}

function releaseAutoProvisionLock(handle) {
  if (!handle) return;
  if (handle.timer) {
    clearInterval(handle.timer);
    handle.timer = null;
  }
  if (!handle.acquired || !handle.lockPath) return;
  try {
    if (fs.existsSync(handle.lockPath)) {
      let cur = null;
      try { cur = JSON.parse(fs.readFileSync(handle.lockPath, 'utf8')); } catch (_) {}
      if (!cur || Number(cur.pid) === Number(handle.pid || process.pid)) {
        fs.unlinkSync(handle.lockPath);
      }
    }
  } catch (_) {}
}

function detectCaptchaOrTwoFactor(docOrHtml = null) {
  const html = typeof docOrHtml === 'string'
    ? docOrHtml
    : (docOrHtml && docOrHtml.documentElement ? docOrHtml.documentElement.innerHTML : '');
  if (!html) return { detected: false, type: '', reason: '' };
  if (/challenges\.cloudflare\.com|cf-turnstile|cf-challenge/i.test(html)) {
    return { detected: true, type: 'Cloudflare Turnstile', reason: 'Cloudflare Turnstile verification challenge detected' };
  }
  if (/hcaptcha\.com\/1\/api|class=["'][^"']*h-captcha/i.test(html)) {
    return { detected: true, type: 'hCaptcha', reason: 'hCaptcha verification challenge detected' };
  }
  if (/class=["'][^"']*g-recaptcha|src=["'][^"']*recaptcha\/api|g-recaptcha-response/i.test(html)) {
    return { detected: true, type: 'reCAPTCHA', reason: 'Google reCAPTCHA verification challenge detected' };
  }
  if (/two[- ]?(?:factor|step)\s+verification|enter\s+(?:the\s+)?(?:security|verification|6-digit|sms)\s+code|authenticator\s+app/i.test(html)) {
    return { detected: true, type: '2FA Verification Code', reason: 'Two-factor authentication challenge detected' };
  }
  return { detected: false, type: '', reason: '' };
}

function parseHackerOneInteractiveGoal(goal = '', targetUrl = '', docOrHtml = null, draftOverride = null) {
  const cleanGoal = String(goal || '').trim();
  const lowerGoal = cleanGoal.toLowerCase();

  const action = /(?:check_inbox|\binbox\b|\/bugs\b|\btriage\b)/i.test(lowerGoal)
    ? 'check_inbox'
    : /(?:inspect_scope|\bscope\b|\bpolicy\b)/i.test(lowerGoal)
      ? 'inspect_scope'
      : 'stage_draft';

  let programHandle = '';
  const urlStr = String(targetUrl || '').trim();
  const urlHandleMatch = urlStr.match(/hackerone\.com\/([A-Za-z0-9_-]{2,64})(?:\/|$|\?)/i);
  if (urlHandleMatch && !/^(?:bugs|reports|hacktivity|directory|users)$/i.test(urlHandleMatch[1])) {
    programHandle = urlHandleMatch[1];
  }
  if (!programHandle) {
    const paramMatch = cleanGoal.match(/(?:program|handle|--program)=([A-Za-z0-9_-]{2,64})/i);
    if (paramMatch) programHandle = paramMatch[1];
  }
  if (!programHandle) {
    for (const rawTok of cleanGoal.split(/\s+/)) {
      const tok = rawTok.replace(/^["',;:]+|["',;:]+$/g, '');
      if (/^[A-Za-z0-9_-]{2,64}$/.test(tok) && !STOP_WORDS.has(tok.toLowerCase()) && !/\.json$/i.test(tok)) {
        programHandle = tok;
        break;
      }
    }
  }

  let stagedDraftPath = '';
  const draftParam = cleanGoal.match(/(?:draft|--draft|staged_draft_path)=([^\s"']+)/i);
  if (draftParam) {
    stagedDraftPath = draftParam[1];
  } else {
    const jsonTok = cleanGoal.match(/([^\s"']+\.json)/i);
    if (jsonTok) stagedDraftPath = jsonTok[1];
  }

  const explicitUrlMatch = cleanGoal.match(/https:\/\/(?:www\.)?hackerone\.com\/[^\s"']+/i);
  const resolvedUrl = (urlStr && /^https:\/\/(?:www\.)?hackerone\.com\//i.test(urlStr))
    ? urlStr
    : explicitUrlMatch
      ? explicitUrlMatch[0]
      : (action === 'check_inbox'
        ? 'https://hackerone.com/bugs'
        : programHandle
          ? (action === 'inspect_scope'
            ? `https://hackerone.com/${encodeURIComponent(programHandle)}`
            : `https://hackerone.com/${encodeURIComponent(programHandle)}/reports/new?type=team&report_type=vulnerability`)
          : 'https://hackerone.com/bugs');

  const captchaCheck = detectCaptchaOrTwoFactor(docOrHtml);
  const htmlStr = typeof docOrHtml === 'string'
    ? docOrHtml
    : (docOrHtml && docOrHtml.documentElement ? docOrHtml.documentElement.innerHTML : '');
  const loginDetected = /(?:sign\s*in\s+to\s+hackerone|users\/sign_in|two[- ]factor\s+authentication|verify\s+you\s+are\s+human)/i.test(htmlStr);

  let diskDraft = null;
  if (!draftOverride && stagedDraftPath && fs.existsSync(stagedDraftPath)) {
    try {
      diskDraft = JSON.parse(fs.readFileSync(stagedDraftPath, 'utf8'));
    } catch (_) {}
  }

  const draft = Object.assign({
    status: 'pending_rfchunt_stage',
    asset: programHandle ? `https://${programHandle}.com` : '',
    weakness_cwe: '',
    severity_rating: 'Medium',
    title: '',
    vulnerability_information: '',
    impact: '',
    poc_verified: false,
    quality_gate_issues: [],
  }, diskDraft || {}, draftOverride && typeof draftOverride === 'object' ? draftOverride : {});

  return {
    platform: 'hackerone',
    programHandle: programHandle || 'inbox',
    action,
    targetUrl: resolvedUrl,
    stagedDraftPath,
    captchaDetected: Boolean(captchaCheck.detected),
    captchaType: captchaCheck.type || (loginDetected ? 'HackerOne Login / 2FA' : ''),
    captchaReason: captchaCheck.reason || (loginDetected ? 'Authenticated HackerOne session required' : ''),
    loginDetected,
    draft,
    hitlInvariants: Array.from(HITL_INVARIANTS),
  };
}

function classifyMcpLane(toolName, explicitLane = null) {
  if (explicitLane === 'query' || explicitLane === 'exec') {
    return explicitLane;
  }
  const name = String(toolName || '').trim();
  if (/(?:fast_ooda|linux_poc|run_all_scan|ensemble_scan|autonomous_24x7_cycle|har_threat_hunt|attack_chain|multiturn_worker|kitesurf|formal_diff_fuzzer|formal_signal_shield|run_multi_prover_validation|bb_multi_prover_verify|run_formal_verification|bb_lean_formal_verify|raptor_(?:scan_folder|scan_project|scan_all|scan_url|scan_host|agentic|codeql|sca|crypto|openant|analyze_sarif|binary))/i.test(name)) {
    return 'exec';
  }
  return 'query';
}

function getMcpServerScriptArgs(serverKey, rfchuntRoot) {
  if (serverKey === 'rfchunt-bugbounty') {
    return [path.join(rfchuntRoot, 'bugbounty_mcp_server.py')];
  }
  if (serverKey === 'rfchunt') {
    return [
      path.join(rfchuntRoot, 'mcp_server.py'),
      '--db',
      resolveWritableDbPath(rfchuntRoot),
    ];
  }
  if (serverKey === 'raptor') {
    return [
      path.join(rfchuntRoot, 'raptor_mcp_server.py'),
      '--db',
      resolveWritableDbPath(rfchuntRoot),
    ];
  }
  throw new Error(`Unsupported RFCHunt MCP server key: ${serverKey}`);
}

function computeAdaptiveConcurrency(opts = {}) {
  const o = (opts && typeof opts === 'object') ? opts : {};
  const freeRamGb = (o.freeRamGb !== undefined && o.freeRamGb !== null && Number.isFinite(Number(o.freeRamGb)))
    ? Number(o.freeRamGb)
    : (os.freemem() / (1024 ** 3));
  let cpuBusyPct = (o.cpuBusyPct !== undefined && o.cpuBusyPct !== null && Number.isFinite(Number(o.cpuBusyPct)))
    ? Number(o.cpuBusyPct)
    : 0;
  if (Array.isArray(o.cpuSamples) && o.cpuSamples.length > 0) {
    const validSamples = o.cpuSamples
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v))
      .map((v) => Math.max(0, Math.min(100, v)))
      .sort((a, b) => a - b);
    if (validSamples.length > 0) {
      cpuBusyPct = validSamples[Math.floor(validSamples.length / 2)];
    }
  }
  const logicalCores = (o.logicalCores !== undefined && o.logicalCores !== null && Number.isFinite(Number(o.logicalCores)) && Number(o.logicalCores) >= 1)
    ? Math.floor(Number(o.logicalCores))
    : Math.max(1, (os.cpus() || []).length || 2);
  const physicalCores = (o.physicalCores !== undefined && o.physicalCores !== null && Number.isFinite(Number(o.physicalCores)) && Number(o.physicalCores) >= 1)
    ? Math.floor(Number(o.physicalCores))
    : Math.max(1, Math.floor(logicalCores / 2));
  const minRamHeadroomGb = (o.minRamHeadroomGb !== undefined && o.minRamHeadroomGb !== null && Number.isFinite(Number(o.minRamHeadroomGb)))
    ? Number(o.minRamHeadroomGb)
    : 4;
  const ramPerWorkerGb = (o.ramPerWorkerGb !== undefined && o.ramPerWorkerGb !== null && Number.isFinite(Number(o.ramPerWorkerGb)) && Number(o.ramPerWorkerGb) > 0)
    ? Number(o.ramPerWorkerGb)
    : 0.5;

  if (freeRamGb < 6) {
    return 1;
  }
  const ramCap = Math.max(1, Math.floor((freeRamGb - minRamHeadroomGb) / ramPerWorkerGb));

  if (o.aggressive === true) {
    const aggMax = (o.maxWorkers !== undefined && o.maxWorkers !== null && Number.isFinite(Number(o.maxWorkers)) && Number(o.maxWorkers) >= 1)
      ? Math.floor(Number(o.maxWorkers))
      : 16;
    if (cpuBusyPct >= 85) {
      // High-core / high-RAM workstations (>=16 physical cores and >=16 GB free RAM)
      // avoid single-burst 100% collapses to 1 worker while still throttling gracefully.
      if (physicalCores >= 16 && freeRamGb >= 16) {
        const highCoreFloor = cpuBusyPct >= 95
          ? Math.max(2, Math.floor(physicalCores / 8))
          : Math.max(2, Math.floor(physicalCores / 4));
        return Math.max(1, Math.min(aggMax, ramCap, Math.max(2, highCoreFloor)));
      }
      return 1;
    }
    if (freeRamGb < 16 || cpuBusyPct >= 65) {
      return Math.max(1, Math.min(aggMax, 4, physicalCores, ramCap));
    }
    if (freeRamGb < 32 || cpuBusyPct >= 55) {
      return Math.max(1, Math.min(aggMax, 8, physicalCores, ramCap));
    }
    const highCoreCap = Math.max(physicalCores, Math.floor(logicalCores * 0.75));
    return Math.max(1, Math.min(aggMax, 16, highCoreCap, ramCap));
  }

  if (cpuBusyPct >= 85) {
    return 1;
  }
  const maxWorkers = (o.maxWorkers !== undefined && o.maxWorkers !== null && Number.isFinite(Number(o.maxWorkers)) && Number(o.maxWorkers) >= 1)
    ? Math.floor(Number(o.maxWorkers))
    : 4;
  const hardCap = Math.max(1, Math.min(maxWorkers, physicalCores, ramCap));
  if (freeRamGb < 16 || cpuBusyPct >= 45) {
    return Math.min(2, hardCap);
  }
  return hardCap;
}

function computeDynamicConcurrency(opts = {}) {
  return computeAdaptiveConcurrency(Object.assign({ aggressive: true }, opts));
}

class McpLaneWorker {
  constructor(serverKey, lane, config = {}) {
    this.serverKey = serverKey;
    this.lane = lane; // 'query' | 'exec'
    this.workerId = config.workerId !== undefined ? config.workerId : 0;
    this.rfchuntRoot = resolveRfcHuntRoot(config.rfchuntRoot);
    this.pythonExe = config.pythonExecutable || resolvePythonExecutable(this.rfchuntRoot);
    this.child = null;
    this.initialized = false;
    this.initializingPromise = null;
    this.nextId = 10;
    this.inFlight = new Map();
    this._activeCalls = 0;
    this.queue = [];
    this.busy = false;
    this.crashCount = 0;
    this.backoffUntil = 0;
    this.disposed = false;
  }

  get inFlightCount() {
    return this._activeCalls;
  }

  _setStreamRefState(active) {
    const method = active ? 'ref' : 'unref';
    try {
      if (this.child && typeof this.child[method] === 'function') this.child[method]();
      if (this.child && this.child.stdin && typeof this.child.stdin[method] === 'function') this.child.stdin[method]();
      if (this.child && this.child.stdout && typeof this.child.stdout[method] === 'function') this.child.stdout[method]();
      if (this.child && this.child.stderr && typeof this.child.stderr[method] === 'function') this.child.stderr[method]();
    } catch (_) {}
  }

  _spawnAndInit() {
    if (this.disposed) {
      return Promise.reject(new Error('McpLaneWorker has been disposed'));
    }
    if (this.child && this.initialized && !this.child.killed && this.child.exitCode === null) {
      return Promise.resolve();
    }
    if (this.initializingPromise) {
      return this.initializingPromise;
    }

    const now = Date.now();
    if (now < this.backoffUntil) {
      const waitMs = this.backoffUntil - now;
      this.initializingPromise = new Promise((r) => setTimeout(r, waitMs))
        .then(() => {
          this.initializingPromise = null;
          return this._spawnAndInit();
        });
      return this.initializingPromise;
    }

    this.initializingPromise = new Promise((resolve, reject) => {
      let scriptArgs;
      try {
        scriptArgs = getMcpServerScriptArgs(this.serverKey, this.rfchuntRoot);
      } catch (e) {
        this.initializingPromise = null;
        reject(e);
        return;
      }
      if (!fs.existsSync(scriptArgs[0])) {
        this.initializingPromise = null;
        reject(new Error(`RFCHunt MCP server script not found: ${scriptArgs[0]}`));
        return;
      }

      const laneEnv = Object.assign({}, process.env, {
        PYTHONPATH: this.rfchuntRoot,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
      });
      const persistedEnv = loadPersistentRfcHuntEnvVars(this.rfchuntRoot);
      const persistH1User = persistedEnv.HACKERONE_API_USERNAME || persistedEnv.HACKERONE_USERNAME || '';
      const persistH1Token = persistedEnv.HACKERONE_API_TOKEN || persistedEnv.HACKERONE_API_KEY || '';
      if (!laneEnv.HACKERONE_API_USERNAME && persistH1User) {
        laneEnv.HACKERONE_API_USERNAME = persistH1User;
      }
      if (!laneEnv.HACKERONE_API_TOKEN && persistH1Token) {
        laneEnv.HACKERONE_API_TOKEN = persistH1Token;
      }
      if (!laneEnv.RFCHUNT_GMAIL_ACCESS_TOKEN && persistedEnv.RFCHUNT_GMAIL_ACCESS_TOKEN) {
        laneEnv.RFCHUNT_GMAIL_ACCESS_TOKEN = persistedEnv.RFCHUNT_GMAIL_ACCESS_TOKEN;
      }
      if (!laneEnv.GMAIL_TOKEN_PATH && persistedEnv.GMAIL_TOKEN_PATH) {
        laneEnv.GMAIL_TOKEN_PATH = persistedEnv.GMAIL_TOKEN_PATH;
      }
      if (this.lane === 'exec' && laneEnv.RFCHUNT_AUTO_INSTALL_TOOLS === undefined) {
        laneEnv.RFCHUNT_AUTO_INSTALL_TOOLS = '0';
      }

      const child = spawn(this.pythonExe, scriptArgs, {
        cwd: this.rfchuntRoot,
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: laneEnv,
      });
      this.child = child;
      this.initialized = false;

      const label = `${this.serverKey}-${this.lane}`;
      const router = getBridgeLogRouter();
      const stderrSplitter = new StreamLineSplitter((line) => {
        if (router) {
          router.info('rfchunt', label, line);
        }
      });

      const stdoutSplitter = new StreamLineSplitter((line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('{')) return;
        let msg;
        try {
          msg = JSON.parse(trimmed);
        } catch (_) {
          return;
        }
        if (msg && msg.id != null && this.inFlight.has(msg.id)) {
          const pending = this.inFlight.get(msg.id);
          this.inFlight.delete(msg.id);
          if (pending.timer) clearTimeout(pending.timer);
          if (this.inFlight.size === 0) {
            this._setStreamRefState(false);
          }
          if (msg.error) {
            pending.reject(new Error(`RFCHunt MCP error: ${JSON.stringify(msg.error)}`));
          } else {
            pending.resolve(msg);
          }
        }
      });

      if (child.stdout) {
        child.stdout.on('data', (chunk) => stdoutSplitter.push(chunk));
      }
      if (child.stderr) {
        child.stderr.on('data', (chunk) => stderrSplitter.push(chunk));
      }

      const handleDeath = (reason) => {
        stdoutSplitter.flush();
        stderrSplitter.flush();
        const isCurrentChild = (this.child === child);
        const wasInit = this.initialized;
        if (isCurrentChild) {
          this.initialized = false;
          this.child = null;
        }
        if (isCurrentChild) {
          for (const [id, pending] of this.inFlight.entries()) {
            if (pending.timer) clearTimeout(pending.timer);
            pending.reject(new Error(`MCP lane '${label}' closed (${reason})`));
            this.inFlight.delete(id);
          }
        }
        if (!this.disposed && !child.__recycledOnTimeout) {
          this.crashCount += 1;
          const delay = Math.min(10000, 500 * Math.pow(2, Math.min(4, this.crashCount - 1)));
          this.backoffUntil = Date.now() + delay;
          if (router) {
            router.warn('rfchunt', label, `Worker exited (${reason}); respawn backoff ${delay}ms`);
          }
        } else if (child.__recycledOnTimeout && router) {
          router.warn('rfchunt', label, `Recycled stalled worker (${reason}); ready for immediate respawn`);
        }
        if (isCurrentChild && !wasInit) {
          this.initializingPromise = null;
          reject(new Error(`MCP lane '${label}' failed during initialize (${reason})`));
        }
      };

      child.on('error', (err) => handleDeath(err.message || 'spawn error'));
      child.on('close', (code) => handleDeath(`exit=${code}`));

      // Send initialize RPC id=1
      this._sendRpcInternal(child, 1, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: `hugos-ide-${label}`, version: '1.0.0' },
      }, 20000)
        .then(() => {
          this.initialized = true;
          this.crashCount = 0;
          this.backoffUntil = 0;
          this.initializingPromise = null;
          if (this.inFlight.size === 0) {
            this._setStreamRefState(false);
          }
          resolve();
        })
        .catch((err) => {
          this.initializingPromise = null;
          try { child.kill(); } catch (_) {}
          reject(err);
        });
    });

    return this.initializingPromise;
  }

  _killChildTree(ch) {
    if (!ch) return;
    if (process.platform === 'win32' && ch.pid) {
      try {
        spawnSync('taskkill', ['/PID', String(ch.pid), '/T', '/F'], {
          shell: false,
          windowsHide: true,
          stdio: 'ignore',
          timeout: 3000,
        });
      } catch (_) {}
    }
    try { ch.kill(); } catch (_) {}
  }

  _sendRpcInternal(child, id, method, params, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!child || child.killed || child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
        reject(new Error(`MCP worker '${this.serverKey}-${this.lane}' stdin unavailable`));
        return;
      }
      this._setStreamRefState(true);
      const hasFiniteTimeout = (
        timeoutMs !== null
        && timeoutMs !== undefined
        && timeoutMs !== false
        && Number.isFinite(Number(timeoutMs))
        && Number(timeoutMs) > 0
      );
      const timer = hasFiniteTimeout
        ? setTimeout(() => {
          this.inFlight.delete(id);
          child.__recycledOnTimeout = true;
          if (this.child === child) {
            this.child = null;
          }
          this.initialized = false;
          this.backoffUntil = 0;
          for (const [remId, pending] of this.inFlight.entries()) {
            if (pending.timer) clearTimeout(pending.timer);
            this.inFlight.delete(remId);
            pending.reject(new Error(`RFCHunt MCP worker '${this.serverKey}-${this.lane}' recycled after '${method}' timeout (${timeoutMs}ms)`));
          }
          this._setStreamRefState(false);
          this._killChildTree(child);
          reject(new Error(`RFCHunt MCP '${method}' timed out after ${timeoutMs}ms on lane ${this.lane}`));
        }, Number(timeoutMs))
        : null;

      this.inFlight.set(id, { resolve, reject, timer });
      const line = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: params || {},
      }) + '\n';

      try {
        child.stdin.write(line);
      } catch (err) {
        this.inFlight.delete(id);
        if (timer) clearTimeout(timer);
        if (this.inFlight.size === 0) {
          this._setStreamRefState(false);
        }
        reject(err);
      }
    });
  }

  callTool(toolName, toolArgs, timeoutMs = 30000) {
    if (this.disposed) {
      return Promise.reject(new Error('McpLaneWorker has been disposed'));
    }
    this._activeCalls += 1;
    return new Promise((resolve, reject) => {
      this.queue.push({ toolName, toolArgs, timeoutMs, resolve, reject });
      this._drainQueue();
    }).finally(() => {
      this._activeCalls = Math.max(0, this._activeCalls - 1);
    });
  }

  async _drainQueue() {
    if (this.busy || this.queue.length === 0) return;
    this.busy = true;
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift();
        try {
          await this._spawnAndInit();
          const reqId = this.nextId++;
          const resp = await this._sendRpcInternal(
            this.child,
            reqId,
            'tools/call',
            { name: job.toolName, arguments: job.toolArgs || {} },
            job.timeoutMs
          );
          const text = resp.result && Array.isArray(resp.result.content) && resp.result.content[0]
            ? resp.result.content[0].text
            : '';
          try {
            job.resolve(JSON.parse(text));
          } catch (_) {
            job.resolve({ raw_text: text, result: resp.result });
          }
        } catch (err) {
          if (err && typeof err === 'object' && err.workerId === undefined) {
            try { err.workerId = this.workerId; } catch (_) {}
          }
          job.reject(err);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  recycle(reason = 'manual_recycle') {
    if (this.disposed) return false;
    const hadChild = Boolean(this.child);
    if (this.child) {
      const ch = this.child;
      ch.__recycledOnTimeout = true;
      if (this.child === ch) {
        this.child = null;
      }
      this.initialized = false;
      this.initializingPromise = null;
      for (const [id, pending] of this.inFlight.entries()) {
        if (pending.timer) clearTimeout(pending.timer);
        this.inFlight.delete(id);
        pending.reject(new Error(`RFCHunt MCP worker '${this.serverKey}-${this.lane}' recycled (${reason})`));
      }
      this._setStreamRefState(false);
      this._killChildTree(ch);
    }
    this.initialized = false;
    this.crashCount = 0;
    this.backoffUntil = 0;
    return hadChild;
  }

  dispose() {
    this.disposed = true;
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job.reject(new Error('RfcHuntMcpClient disposed'));
    }
    for (const [id, pending] of this.inFlight.entries()) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(new Error('RfcHuntMcpClient disposed'));
      this.inFlight.delete(id);
    }
    if (this.child) {
      const ch = this.child;
      this.child = null;
      this.initialized = false;
      this._killChildTree(ch);
    }
  }
}

class McpLanePool {
  constructor(serverKey, lane, config = {}) {
    this.serverKey = serverKey;
    this.lane = lane; // 'query' | 'exec'
    this.rfchuntRoot = resolveRfcHuntRoot(config.rfchuntRoot);
    this.pythonExe = config.pythonExecutable || resolvePythonExecutable(this.rfchuntRoot);
    this.maxSize = this._resolveMaxSize(config);
    this.workers = [];
    this._nextWorkerId = 0;
    this._rrCursor = 0;
    this.disposed = false;
  }

  _resolveMaxSize(config = {}) {
    if (this.lane === 'query') {
      if (config.queryPoolSize !== undefined && config.queryPoolSize !== null) {
        const q = Number(config.queryPoolSize);
        if (Number.isFinite(q) && q >= 1) return Math.floor(q);
      }
      return Math.max(2, computeAdaptiveConcurrency(Object.assign({}, config, {
        aggressive: true,
        ramPerWorkerGb: 0.25,
        maxWorkers: 8,
      })));
    }
    if (config.execPoolSize !== undefined && config.execPoolSize !== null) {
      const e = Number(config.execPoolSize);
      if (Number.isFinite(e) && e >= 1) return Math.floor(e);
    }
    if (config.maxWorkers !== undefined && config.maxWorkers !== null) {
      const m = Number(config.maxWorkers);
      if (Number.isFinite(m) && m >= 1) return Math.floor(m);
    }
    return computeAdaptiveConcurrency(Object.assign({}, config, {
      aggressive: true,
      ramPerWorkerGb: 0.75,
      maxWorkers: 12,
    }));
  }

  _selectWorker() {
    if (this.disposed) {
      throw new Error(`McpLanePool '${this.serverKey}-${this.lane}' has been disposed`);
    }
    const now = Date.now();
    const activeWorkers = this.workers.filter((w) => w && !w.disposed);

    const idleReady = activeWorkers.find(
      (w) => w.inFlightCount === 0 && w.child && w.initialized && !w.child.killed && w.child.exitCode === null
    );
    if (idleReady) return idleReady;

    const idleNoBackoff = activeWorkers.find((w) => w.inFlightCount === 0 && now >= w.backoffUntil);
    if (idleNoBackoff) return idleNoBackoff;

    const liveFreeRamGb = os.freemem() / (1024 ** 3);
    if (activeWorkers.length < this.maxSize && (activeWorkers.length === 0 || liveFreeRamGb >= 4)) {
      const worker = new McpLaneWorker(this.serverKey, this.lane, {
        rfchuntRoot: this.rfchuntRoot,
        pythonExecutable: this.pythonExe,
        workerId: this._nextWorkerId++,
      });
      this.workers.push(worker);
      return worker;
    }

    const n = activeWorkers.length;
    let best = activeWorkers[0];
    let bestLoad = best.inFlightCount;
    const startIdx = this._rrCursor % n;
    for (let offset = 0; offset < n; offset++) {
      const cand = activeWorkers[(startIdx + offset) % n];
      const load = cand.inFlightCount;
      if (offset === 0 || load < bestLoad) {
        best = cand;
        bestLoad = load;
      }
    }
    this._rrCursor = (this._rrCursor + 1) % n;
    return best;
  }

  callTool(toolName, toolArgs, timeoutMs = 30000) {
    const worker = this._selectWorker();
    return worker.callTool(toolName, toolArgs, timeoutMs);
  }

  recycle(reason = 'manual_recycle', opts = {}) {
    if (this.disposed) return false;
    const targetId = (opts && opts.workerId !== undefined && opts.workerId !== null)
      ? Number(opts.workerId)
      : null;
    let recycledAny = false;
    for (const w of this.workers) {
      if (!w || w.disposed) continue;
      if (targetId !== null && w.workerId !== targetId) continue;
      if (w.recycle(reason) || targetId !== null) {
        recycledAny = true;
      }
    }
    return recycledAny;
  }

  dispose() {
    this.disposed = true;
    for (const w of this.workers) {
      try { w.dispose(); } catch (_) {}
    }
    this.workers = [];
  }
}

class RfcHuntMcpClient {
  constructor(options = {}) {
    this.options = options;
    this.lanes = new Map();
  }

  _getLanePool(serverKey, lane, options = {}) {
    const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot || this.options.rfchuntRoot);
    const pythonExe = options.pythonExecutable || this.options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
    const key = `${serverKey}::${lane}::${rfchuntRoot}::${pythonExe}`;
    if (!this.lanes.has(key)) {
      this.lanes.set(key, new McpLanePool(serverKey, lane, {
        rfchuntRoot,
        pythonExecutable: pythonExe,
        queryPoolSize: options.queryPoolSize !== undefined ? options.queryPoolSize : this.options.queryPoolSize,
        execPoolSize: options.execPoolSize !== undefined ? options.execPoolSize : this.options.execPoolSize,
        maxWorkers: options.maxWorkers !== undefined ? options.maxWorkers : this.options.maxWorkers,
        freeRamGb: options.freeRamGb !== undefined ? options.freeRamGb : this.options.freeRamGb,
        cpuBusyPct: options.cpuBusyPct !== undefined ? options.cpuBusyPct : this.options.cpuBusyPct,
        physicalCores: options.physicalCores !== undefined ? options.physicalCores : this.options.physicalCores,
      }));
    }
    return this.lanes.get(key);
  }

  _getLaneWorker(serverKey, lane, options = {}) {
    return this._getLanePool(serverKey, lane, options);
  }

  async invokeTool(serverKey, toolName, toolArgs = {}, options = {}) {
    const lane = classifyMcpLane(toolName, options.lane);
    const defaultTimeout = lane === 'exec' ? 300000 : 30000;
    const rawTimeout = options.timeoutMs;
    const timeoutMs = (rawTimeout === 0 || rawTimeout === null || rawTimeout === Infinity || rawTimeout === false)
      ? 0
      : (rawTimeout !== undefined ? Number(rawTimeout) : defaultTimeout);
    const pool = this._getLanePool(serverKey, lane, options);
    return pool.callTool(toolName, toolArgs, timeoutMs);
  }

  recycleLane(serverKey, lane = 'exec', options = {}) {
    const targetPrefix = `${serverKey}::${lane}::`;
    let recycled = false;
    if (options.rfchuntRoot || options.pythonExecutable) {
      const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot || this.options.rfchuntRoot);
      const pythonExe = options.pythonExecutable || this.options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
      const exactKey = `${serverKey}::${lane}::${rfchuntRoot}::${pythonExe}`;
      const p = this.lanes.get(exactKey);
      if (p) {
        p.recycle('explicit_lane_recycle', options);
        recycled = true;
      }
      return recycled;
    }
    for (const [k, p] of this.lanes.entries()) {
      if (k.startsWith(targetPrefix)) {
        p.recycle('explicit_lane_recycle', options);
        recycled = true;
      }
    }
    return recycled;
  }

  dispose() {
    for (const p of this.lanes.values()) {
      p.dispose();
    }
    this.lanes.clear();
  }
}

let _sharedMcpClient = null;
function getSharedMcpPool(options = {}) {
  if (!_sharedMcpClient) {
    _sharedMcpClient = new RfcHuntMcpClient(options);
  }
  return _sharedMcpClient;
}
function disposeMcpPool() {
  if (_sharedMcpClient) {
    _sharedMcpClient.dispose();
    _sharedMcpClient = null;
  }
}
function recycleMcpLane(serverKey, lane = 'exec', options = {}) {
  const pool = options.mcpClient instanceof RfcHuntMcpClient ? options.mcpClient : _sharedMcpClient;
  if (!pool || typeof pool.recycleLane !== 'function') return false;
  return pool.recycleLane(serverKey, lane, options);
}

/**
 * Synchronous one-shot RFCHunt MCP call (for sync legacy callers).
 * Strictly `shell: false`, `windowsHide: true`, process-scoped `PYTHONPATH`.
 */
function invokeRfcHuntMcpTool(serverKey, toolName, toolArgs = {}, options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const timeoutMs = Number(options.timeoutMs || 20000);
  const scriptArgs = getMcpServerScriptArgs(serverKey, rfchuntRoot);

  if (!fs.existsSync(scriptArgs[0])) {
    throw new Error(`RFCHunt MCP server script not found: ${scriptArgs[0]}`);
  }

  const rpcPayload = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'hugos-ide-rfchunt-bridge', version: '1.0.0' },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: toolArgs || {},
      },
    }),
  ].join('\n') + '\n';

  const res = spawnSync(pythonExe, scriptArgs, {
    input: rpcPayload,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: timeoutMs,
    env: Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
  });

  if (res.error) throw res.error;

  const responses = String(res.stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{'))
    .map((l) => {
      try { return JSON.parse(l); } catch (_) { return null; }
    })
    .filter(Boolean);

  const callResp = responses.find((r) => r.id === 2);
  if (!callResp) {
    throw new Error(`No JSON-RPC response for tool '${toolName}' (exit=${res.status}): ${String(res.stderr || '').slice(0, 400)}`);
  }
  if (callResp.error) {
    throw new Error(`RFCHunt MCP tool '${toolName}' failed: ${JSON.stringify(callResp.error)}`);
  }
  const text = callResp.result && Array.isArray(callResp.result.content) && callResp.result.content[0]
    ? callResp.result.content[0].text
    : '';
  try {
    return JSON.parse(text);
  } catch (_) {
    return { raw_text: text, result: callResp.result };
  }
}

/**
 * Async RFCHunt MCP call routed through the 2-lane persistent stdio pool (`query` vs `exec`).
 */
async function invokeRfcHuntMcpToolAsync(serverKey, toolName, toolArgs = {}, options = {}) {
  const pool = options.mcpClient instanceof RfcHuntMcpClient ? options.mcpClient : getSharedMcpPool(options);
  const router = getBridgeLogRouter();
  const lane = classifyMcpLane(toolName, options.lane);
  const emitWireLog = Boolean(router && options.quietMcpLog !== true);
  const startedAt = Date.now();
  if (emitWireLog) {
    router.info('director', 'mcp', `→ [${lane}] ${serverKey}.${toolName}`);
  }
  try {
    const res = await pool.invokeTool(serverKey, toolName, toolArgs, options);
    if (emitWireLog) {
      const elapsedMs = Date.now() - startedAt;
      router.info('director', 'mcp', `← [${lane}] ${serverKey}.${toolName} ok (${elapsedMs}ms)`);
    }
    return res;
  } catch (err) {
    if (emitWireLog) {
      const elapsedMs = Date.now() - startedAt;
      const errMsg = err && err.message ? err.message : String(err);
      router.warn('director', 'mcp', `← [${lane}] ${serverKey}.${toolName} failed (${elapsedMs}ms): ${errMsg}`);
    }
    throw err;
  }
}

function postLoopbackJson(pathname, payload, port = 5000, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(payload || {});
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
      timeout: timeoutMs,
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try {
          resolve({ statusCode: res.statusCode, data: JSON.parse(data) });
        } catch (_) {
          resolve({ statusCode: res.statusCode, data: { raw: data } });
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error(`Loopback POST ${pathname} timed out after ${timeoutMs}ms`));
    });
    req.write(body);
    req.end();
  });
}

function validateHackerOneUrl(url) {
  const trimmed = String(url || '').trim();
  if (!trimmed) {
    throw new Error('HackerOne URL cannot be empty');
  }
  if (/[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('HackerOne URL must not contain whitespace or control characters');
  }
  const lower = trimmed.toLowerCase();
  const allowed = lower === 'https://hackerone.com'
    || lower === 'https://www.hackerone.com'
    || lower.startsWith('https://hackerone.com/')
    || lower.startsWith('https://www.hackerone.com/');
  if (!allowed) {
    throw new Error(`Rejected URL '${trimmed}': strict allowlist permits only https://hackerone.com/... URLs`);
  }
  return trimmed;
}

function buildHitlHackerOneMarkdown(ctx, handoffSpec = null, computerUseRes = null, liveCdpResult = null) {
  const draft = ctx.draft || {};
  const pocBadge = draft.poc_verified
    ? '✅ `poc_verified: true` (Linux PoC Attached · Draft-Only HITL)'
    : '⚠️ `poc_verified: false` (**Draft Staging Only** — run `bb_run_linux_poc` first)';
  const lines = [
    '### 🛡️ HugOS IDE · HackerOne Interactive Computer Use (Draft-Only HITL)',
    '',
    `- **Program:** \`${ctx.programHandle}\``,
    `- **Action:** \`${ctx.action}\``,
    `- **Target URL:** ${ctx.targetUrl}`,
    `- **PoC Gate:** ${pocBadge}`,
    '- **Auto-Submit:** `false` (`submission_allowed: false`, manual browser submission only)',
  ];
  if (ctx.stagedDraftPath) {
    lines.push(`- **Staged Draft JSON:** \`${ctx.stagedDraftPath}\``);
  }
  if (ctx.captchaDetected || ctx.loginDetected) {
    lines.push(`- **⏸️ INTERACTION PAUSED:** ${ctx.captchaType} detected (${ctx.captchaReason}). Complete manually in the visible browser pane — never bypass.`);
  }
  if (liveCdpResult && typeof liveCdpResult === 'object') {
    lines.push('', '#### 🌐 Live CDP Browser Session');
    lines.push(`- **CDP Status:** \`${liveCdpResult.status || 'unknown'}\` (connected=${Boolean(liveCdpResult.connected)}, endpoint=\`${liveCdpResult.cdp_endpoint || 'http://127.0.0.1:9222'}\`)`);
    if (liveCdpResult.current_url) {
      lines.push(`- **Live URL:** ${liveCdpResult.current_url}`);
    }
    if (liveCdpResult.page_title) {
      lines.push(`- **Page Title:** ${liveCdpResult.page_title}`);
    }
    if (liveCdpResult.hitl_paused) {
      lines.push(`- **⏸️ INTERACTION PAUSED (LIVE CDP):** ${liveCdpResult.challenge_type || 'HITL Gate'} — ${liveCdpResult.pause_reason || 'Complete verification manually in the visible browser window.'}`);
    }
    if (liveCdpResult.inbox_counts && Object.keys(liveCdpResult.inbox_counts).length > 0) {
      lines.push(`- **Live Inbox Counts:** \`${JSON.stringify(liveCdpResult.inbox_counts)}\``);
    }
    if (Array.isArray(liveCdpResult.visible_reports) && liveCdpResult.visible_reports.length > 0) {
      lines.push('', '**Visible HackerOne Reports:**');
      for (const rep of liveCdpResult.visible_reports.slice(0, 10)) {
        lines.push(`- \`#${rep.id || '?'}\` — ${rep.title || rep.row_summary || rep.url}`);
      }
    }
    if (Array.isArray(liveCdpResult.scope_items) && liveCdpResult.scope_items.length > 0) {
      lines.push('', `**Extracted Scope Items (${liveCdpResult.scope_items.length}):**`);
      for (const item of liveCdpResult.scope_items.slice(0, 10)) {
        lines.push(`- \`${item.summary || JSON.stringify(item)}\``);
      }
    }
    if (Array.isArray(liveCdpResult.draft_fields_filled) && liveCdpResult.draft_fields_filled.length > 0) {
      lines.push(`- **Draft Fields Populated (HITL Safe, Submit NOT Clicked):** \`${liveCdpResult.draft_fields_filled.join(', ')}\``);
    }
    if (liveCdpResult.screenshot_path) {
      lines.push(`- **Viewport Screenshot:** \`${liveCdpResult.screenshot_path}\``);
    }
    if (liveCdpResult.vision_analysis && typeof liveCdpResult.vision_analysis === 'object') {
      const va = liveCdpResult.vision_analysis;
      lines.push('', `#### 👁️ Computer Vision Analysis (\`${va.model_used || 'moondream:latest'}\`)`);
      if (va.visual_challenge_detected) {
        lines.push(`- **⛔ VISUAL HITL CHALLENGE DETECTED:** ${va.visual_challenge_reason || 'CAPTCHA / Turnstile / Login gate visible — complete manually in browser.'}`);
      } else {
        lines.push('- **✅ Visual Challenge Check:** Clear (no Turnstile, CAPTCHA, 2FA, or Login gate detected)');
      }
      if (va.page_summary) {
        lines.push(`- **Page Summary:** ${String(va.page_summary).replace(/\r?\n+/g, ' ').trim()}`);
      }
      if (va.recommended_next_action) {
        lines.push(`- **Recommended Next Action:** ${va.recommended_next_action}`);
      }
      if (Array.isArray(va.grounded_elements) && va.grounded_elements.length > 0) {
        lines.push('', '**Grounded UI Elements:**');
        for (const el of va.grounded_elements) {
          const box = el.bounding_box
            ? `[ymin=${el.bounding_box.ymin}, xmin=${el.bounding_box.xmin}, ymax=${el.bounding_box.ymax}, xmax=${el.bounding_box.xmax}]`
            : 'not_found';
          const coords = Array.isArray(el.click_coordinates) && el.click_coordinates.length === 2
            ? `(${el.click_coordinates[0]}, ${el.click_coordinates[1]})`
            : 'n/a';
          lines.push(`- \`${el.target_query || 'target'}\`: bbox \`${box}\`, click=\`${coords}\``);
        }
      }
    }
    if (liveCdpResult.vision_click_executed && typeof liveCdpResult.vision_click_executed === 'object') {
      const vc = liveCdpResult.vision_click_executed;
      if (vc.blocked) {
        lines.push(`- **🛡️ Fail-Closed Click Guard:** Blocked click on \`${vc.target}\` (${vc.reason})`);
      } else if (vc.clicked) {
        lines.push(`- **🖱️ Safe Vision Click Executed:** \`${vc.target}\` at \`(${vc.x}, ${vc.y})\``);
      } else if (vc.error) {
        lines.push(`- **⚠️ Vision Click Failed:** \`${vc.target}\` — ${vc.error}`);
      }
    }
  }
  if (draft.title || draft.asset || draft.weakness_cwe) {
    lines.push('', '#### RFCHunt Staged Draft Summary');
    if (draft.title) lines.push(`- **Title:** ${draft.title}`);
    if (draft.asset) lines.push(`- **Asset:** \`${draft.asset}\``);
    if (draft.weakness_cwe) lines.push(`- **Weakness:** \`${draft.weakness_cwe}\``);
    if (draft.severity_rating) lines.push(`- **Severity:** \`${draft.severity_rating}\``);
  }
  if (Array.isArray(draft.quality_gate_issues) && draft.quality_gate_issues.length > 0) {
    lines.push('', '#### ⚠️ Quality Gate Warnings');
    for (const issue of draft.quality_gate_issues) {
      lines.push(`- ${issue}`);
    }
  }
  const steps = (handoffSpec && Array.isArray(handoffSpec.browser_steps)) ? handoffSpec.browser_steps : [];
  if (steps.length > 0) {
    lines.push('', '#### Interactive Browser / Computer Use Steps');
    steps.forEach((s, idx) => lines.push(`${idx + 1}. ${s}`));
  }
  if (computerUseRes && computerUseRes.final_message) {
    lines.push('', `> **Computer Use Engine:** ${computerUseRes.final_message}`);
  }
  lines.push('', '**HITL Invariants:** Never bypass Cloudflare Turnstile / CAPTCHA / 2FA · Draft-Only mode (`submission_allowed: false`) · Human clicks Submit Report manually in visible browser.');
  return lines.join('\n');
}

async function runHackerOneInteractiveInIde(options = {}) {
  if (options.action === 'submit_approved_draft') {
    throw new Error('Draft-Only HITL enforced: action "submit_approved_draft" is permanently disabled');
  }
  const goal = options.goal || '';
  const ctx = parseHackerOneInteractiveGoal(
    goal,
    options.existingDraftUrl || options.targetUrl || '',
    options.docOrHtml || null,
    options.draftOverride || null
  );
  if (options.programHandle) ctx.programHandle = String(options.programHandle).trim();
  if (options.action) {
    if (!VALID_ACTIONS.includes(options.action)) {
      throw new Error(`Invalid HackerOne interactive action '${options.action}'. Allowed: ${VALID_ACTIONS.join(', ')}`);
    }
    ctx.action = options.action;
  }
  if (options.stagedDraftPath) ctx.stagedDraftPath = String(options.stagedDraftPath).trim();

  let handoffSpec = null;
  let mcpError = null;
  try {
    handoffSpec = await invokeRfcHuntMcpToolAsync(
      'rfchunt-bugbounty',
      'bb_browser_handoff_spec',
      {
        platform: 'hackerone',
        program_handle: ctx.programHandle,
        action: ctx.action,
        staged_draft_path: ctx.stagedDraftPath || undefined,
        existing_draft_url: ctx.targetUrl,
      },
      Object.assign({}, options, { lane: 'query' })
    );
  } catch (err) {
    mcpError = err.message || String(err);
  }

  let computerUseResponse = null;
  let liveCdpResult = null;
  if (!options.skipLoopback) {
    const port = Number(options.port || 5000);
    const liveCdp = options.liveCdp !== false;
    const cdpPort = Number(options.cdpPort || 9222);
    const autoLaunchBrowser = Boolean(options.autoLaunchBrowser);
    const fillDraftFields = Boolean(options.fillDraftFields);
    const useVision = Boolean(options.useVision || options.use_vision);
    const visionModel = options.visionModel || options.vision_model || undefined;
    const visionTarget = options.visionTarget || options.vision_target || undefined;
    const executeVisionClick = Boolean(options.executeVisionClick || options.execute_vision_click);
    const reqTimeoutMs = Number(options.timeoutMs || (useVision ? 60000 : (autoLaunchBrowser ? 25000 : 10000)));
    try {
      const h1Resp = await postLoopbackJson(
        '/api/rfchunt/hackerone-interactive',
        {
          program_handle: ctx.programHandle,
          action: ctx.action,
          staged_draft_path: ctx.stagedDraftPath || null,
          existing_draft_url: ctx.targetUrl,
          live_cdp: liveCdp,
          cdp_port: cdpPort,
          auto_launch_browser: autoLaunchBrowser,
          fill_draft_fields: fillDraftFields,
          use_vision: useVision,
          vision_model: visionModel,
          vision_target: visionTarget,
          execute_vision_click: executeVisionClick,
          goal: (handoffSpec && handoffSpec.modelfusion_computer_use && handoffSpec.modelfusion_computer_use.http_payload.goal)
            || goal
            || `Process HackerOne interactive workflow for ${ctx.programHandle} ${ctx.action}`,
        },
        port,
        reqTimeoutMs
      );
      if (h1Resp.statusCode === 200 && h1Resp.data && h1Resp.data.status === 'ok') {
        liveCdpResult = h1Resp.data.live_cdp_result || null;
        computerUseResponse = h1Resp.data.computer_use_result || h1Resp.data;
      } else {
        const fallbackResp = await postLoopbackJson(
          '/api/computer-use',
          {
            goal: `Process HackerOne interactive workflow for ${ctx.programHandle} ${ctx.action} ${ctx.targetUrl}`,
            max_steps: 5,
            dry_run: true,
          },
          port
        );
        computerUseResponse = (fallbackResp.data && fallbackResp.data.result) || fallbackResp.data;
      }
    } catch (_) {
      computerUseResponse = null;
    }
  }

  const markdown = buildHitlHackerOneMarkdown(ctx, handoffSpec, computerUseResponse, liveCdpResult);
  return {
    status: 'ok',
    context: ctx,
    handoff_spec: handoffSpec,
    mcp_error: mcpError,
    live_cdp_result: liveCdpResult,
    computer_use_result: computerUseResponse,
    markdown,
    submission_allowed: false,
    auto_submit_forbidden: true,
  };
}

/**
 * Runs local computer vision (moondream:latest / Ollama VLM) + live Chromium CDP
 * on any allowlisted `https://hackerone.com/...` URL via loopback `:5000`.
 */
async function runHackerOneVisionUrlHunt(options = {}) {
  if (options.action === 'submit_approved_draft') {
    throw new Error('Draft-Only HITL enforced: action "submit_approved_draft" is permanently disabled');
  }
  const goal = String(options.goal || options.prompt || '').trim();
  const explicitUrl = String(options.url || options.existingDraftUrl || options.targetUrl || '').trim();
  const anyUrlInGoal = goal.match(/https?:\/\/[^\s"']+/i);
  const ctx = parseHackerOneInteractiveGoal(
    goal,
    explicitUrl || (anyUrlInGoal ? anyUrlInGoal[0] : ''),
    options.docOrHtml || null,
    options.draftOverride || null
  );
  if (options.programHandle) ctx.programHandle = String(options.programHandle).trim();
  if (options.action) {
    if (!VALID_ACTIONS.includes(options.action)) {
      throw new Error(`Invalid HackerOne vision action '${options.action}'. Allowed: ${VALID_ACTIONS.join(', ')}`);
    }
    ctx.action = options.action;
  } else if (!goal && !options.action) {
    ctx.action = 'inspect_scope';
  }

  const candidateUrl = explicitUrl || (anyUrlInGoal ? anyUrlInGoal[0] : ctx.targetUrl);
  const validatedUrl = validateHackerOneUrl(candidateUrl);
  ctx.targetUrl = validatedUrl;

  const vtMatch = goal.match(/--(?:vision-target|target)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);
  const vmMatch = goal.match(/--(?:vision-model|model)(?:=|\s+)([^\s]+)/i);
  const visionTarget = options.visionTarget || options.vision_target || (vtMatch ? (vtMatch[1] || vtMatch[2] || vtMatch[3]) : undefined);
  const visionModel = options.visionModel || options.vision_model || (vmMatch ? vmMatch[1] : undefined);
  const executeVisionClick = Boolean(options.executeVisionClick || options.execute_vision_click || /--click\b/i.test(goal));
  const fillDraftFields = Boolean(options.fillDraftFields || options.fill_draft_fields);
  const stagedDraftPath = options.stagedDraftPath || options.staged_draft_path || ctx.stagedDraftPath || undefined;

  let liveCdpResult = null;
  let computerUseResponse = null;
  let loopbackError = null;

  if (!options.skipLoopback) {
    const port = Number(options.port || 5000);
    const cdpPort = Number(options.cdpPort || 9222);
    const autoLaunchBrowser = options.autoLaunchBrowser !== false;
    const timeoutMs = Number(options.timeoutMs || 60000);
    try {
      const resp = await postLoopbackJson(
        '/api/rfchunt/hackerone-vision',
        {
          url: validatedUrl,
          existing_draft_url: validatedUrl,
          program_handle: ctx.programHandle && ctx.programHandle !== 'inbox' ? ctx.programHandle : undefined,
          action: ctx.action,
          staged_draft_path: stagedDraftPath,
          fill_draft_fields: fillDraftFields,
          live_cdp: true,
          auto_launch_browser: autoLaunchBrowser,
          cdp_port: cdpPort,
          use_vision: true,
          vision_model: visionModel,
          vision_target: visionTarget,
          execute_vision_click: executeVisionClick,
          goal: goal || `Inspect ${validatedUrl} with HackerOne computer vision and live CDP`,
        },
        port,
        timeoutMs
      );
      if (resp.statusCode === 200 && resp.data && resp.data.status === 'ok') {
        liveCdpResult = resp.data.live_cdp_result || null;
        computerUseResponse = resp.data.computer_use_result || resp.data;
      } else {
        loopbackError = (resp.data && resp.data.error) || `HTTP ${resp.statusCode}`;
      }
    } catch (err) {
      loopbackError = err.message || String(err);
    }
  }

  let markdown = buildHitlHackerOneMarkdown(ctx, null, computerUseResponse, liveCdpResult);
  if (loopbackError) {
    markdown += `\n\n> ⚠️ **ModelFusion Loopback Notice:** ${loopbackError}`;
  }
  return {
    status: loopbackError ? 'error' : 'ok',
    target_url: validatedUrl,
    context: ctx,
    live_cdp_result: liveCdpResult,
    vision_analysis: liveCdpResult ? liveCdpResult.vision_analysis : null,
    vision_click_executed: liveCdpResult ? liveCdpResult.vision_click_executed : null,
    computer_use_result: computerUseResponse,
    error: loopbackError,
    markdown,
    submission_allowed: false,
    auto_submit_forbidden: true,
  };
}

function getRfcHuntProvisionReport(explicitRoot) {
  const rfchuntRoot = resolveRfcHuntRoot(explicitRoot);
  const reportPath = path.join(rfchuntRoot, 'tools', 'provision_report.json');
  if (!fs.existsSync(reportPath)) {
    return { exists: false, report_path: reportPath, summary: null };
  }
  try {
    const summary = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    return { exists: true, report_path: reportPath, summary };
  } catch (err) {
    return { exists: true, report_path: reportPath, summary: null, error: err.message };
  }
}

function _detectAutoprovisionAlreadyRunning(stdoutText) {
  const lines = String(stdoutText || '').split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      const obj = JSON.parse(t);
      if (obj && obj.status === 'already_running') {
        return obj;
      }
    } catch (_) {}
  }
  return null;
}

function runRfcHuntAutoProvision(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const scriptPath = path.join(rfchuntRoot, 'autoprovision.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`RFCHunt autoprovision.py not found at ${scriptPath}`);
  }
  // Pre-check lock & recover stale dead-PID locks, then release BEFORE spawning autoprovision.py
  // so autoprovision.py itself atomically acquires tools/.autoprovision.lock with its own child PID
  // (holding the lock in the parent causes autoprovision.py to see the live parent PID and exit immediately).
  const lockHandle = acquireAutoProvisionLock(rfchuntRoot, 'bridge_sync');
  if (!lockHandle.acquired) {
    const report = getRfcHuntProvisionReport(rfchuntRoot);
    return {
      status: 'already_running',
      exit_code: 0,
      rfchunt_root: rfchuntRoot,
      script: scriptPath,
      report_path: report.report_path,
      summary: report.summary,
      holder: lockHandle.holder,
      cyberstrike_ai: inspectCyberStrikeInstallation(rfchuntRoot),
      leangate_oracle_binary: findLeanOracleBinary(rfchuntRoot),
      stdout: '',
      stderr: '',
      markdown: `ℹ️ \`autoprovision.py\` is already running (PID \`${lockHandle.holder ? lockHandle.holder.pid : '?'}\`). Streaming live logs to \`rfchunt Provisioning\`.`,
    };
  }
  releaseAutoProvisionLock(lockHandle);

  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const argv = [scriptPath, '--json-stream', '--parent-pid', String(process.pid)];
  if (options.force) argv.push('--force');
  if (options.noModels) argv.push('--no-models');
  if (options.noDocker) argv.push('--no-docker');

  const timeoutMs = (
    options.timeoutMs !== undefined
    && options.timeoutMs !== null
    && Number.isFinite(Number(options.timeoutMs))
    && Number(options.timeoutMs) > 0
  )
    ? Number(options.timeoutMs)
    : 0;
  const syncOpts = {
    cwd: rfchuntRoot,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
  };
  if (timeoutMs > 0) syncOpts.timeout = timeoutMs;
  const res = spawnSync(pythonExe, argv, syncOpts);
  if (res.error) throw res.error;

  const stdoutStr = String(res.stdout || '');
  const stderrStr = String(res.stderr || '');
  const router = getBridgeLogRouter();
  if (router) {
    for (const line of stdoutStr.split(/\r?\n/)) {
      if (line.trim()) router.info('provision', 'autoprovision', line);
    }
    for (const line of stderrStr.split(/\r?\n/)) {
      if (line.trim()) router.warn('provision', 'autoprovision', line);
    }
  }

  const alreadyRunningObj = _detectAutoprovisionAlreadyRunning(stdoutStr);
  const report = getRfcHuntProvisionReport(rfchuntRoot);
  const sum = report.summary || {};
  const ready = sum.installed_count != null ? `${sum.installed_count}/${sum.total}` : 'unknown';
  const statusVal = alreadyRunningObj ? 'already_running' : (res.status === 0 ? 'ok' : 'error');
  const markdown = alreadyRunningObj
    ? `ℹ️ \`autoprovision.py\` is already running (PID \`${(alreadyRunningObj.lock && alreadyRunningObj.lock.pid) || '?'}\`). Streaming live logs to \`rfchunt Provisioning\`.`
    : [
        '### ⚡ HugOS IDE · RFCHunt Tool Auto-Provisioning (`autoprovision.py`)',
        '',
        `- **Exit Code:** \`${res.status}\``,
        `- **Tools Ready:** \`${ready}\` (newly installed: \`${sum.newly_installed_count ?? 0}\`)`,
        `- **Report:** \`${report.report_path}\``,
      ].join('\n');

  return {
    status: statusVal,
    exit_code: res.status,
    rfchunt_root: rfchuntRoot,
    script: scriptPath,
    report_path: report.report_path,
    summary: report.summary,
    holder: alreadyRunningObj ? alreadyRunningObj.lock : undefined,
    cyberstrike_ai: inspectCyberStrikeInstallation(rfchuntRoot),
    leangate_oracle_binary: findLeanOracleBinary(rfchuntRoot),
    stdout: stdoutStr,
    stderr: stderrStr,
    markdown,
  };
}

const FORBIDDEN_CYBERSTRIKE_PATH_TOKENS = Object.freeze([
  '/api/c2',
  '/c2/',
  'webshell',
  'implant',
  'beacon',
  '/api/agent',
  '/api/batch',
  '/api/exploit',
  '/api/attack',
  '/api/exec',
  '/api/shell',
  'reverse_shell',
  'post_exploit',
]);

const ALLOWED_CYBERSTRIKE_MODES = Object.freeze(['auto', 'audit', 'api']);

function validateCyberStrikeMode(mode) {
  if (mode === undefined || mode === null || String(mode).trim() === '') {
    return 'auto';
  }
  const clean = String(mode).trim().toLowerCase();
  if (!ALLOWED_CYBERSTRIKE_MODES.includes(clean)) {
    throw new Error(`Unsupported cyberstrike_mode '${mode}': expected 'auto', 'audit', or 'api'`);
  }
  return clean;
}

function validateCyberStrikeToken(token) {
  const s = String(token || '').trim();
  if (!s) {
    throw new Error('Invalid cyberstrike_token: must not be empty');
  }
  if (s.length > 4096 || /[\s\x00-\x1f\x7f]/.test(s)) {
    throw new Error('Invalid cyberstrike_token: must not contain whitespace/control characters or exceed 4096 chars');
  }
  return s;
}

function _percentDecodeOnceLower(input) {
  return String(input || '')
    .replace(/%([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .toLowerCase();
}

function _percentDecodeIterativeLower(input) {
  let cur = String(input || '').toLowerCase();
  for (let i = 0; i < 6; i++) {
    const next = _percentDecodeOnceLower(cur);
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function _normalizeUrlRestLower(restLower) {
  const s = String(restLower || '');
  let splitIdx = s.length;
  const qIdx = s.indexOf('?');
  const hIdx = s.indexOf('#');
  if (qIdx !== -1 && qIdx < splitIdx) splitIdx = qIdx;
  if (hIdx !== -1 && hIdx < splitIdx) splitIdx = hIdx;
  const pathPart = s.slice(0, splitIdx);
  const suffixPart = s.slice(splitIdx);
  const stack = [];
  for (const seg of pathPart.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  const normPath = stack.length ? `/${stack.join('/')}` : '/';
  return { normalized: `${normPath}${suffixPart}`, segments: stack };
}

function _parseIpv6Segments(rawHost) {
  let s = String(rawHost || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!s || !s.includes(':') || s.includes('%')) return null;
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4Parts = tail.split('.');
    if (v4Parts.length !== 4 || !v4Parts.every((p) => /^\d+$/.test(p) && Number(p) >= 0 && Number(p) <= 255)) {
      return null;
    }
    const [a, b, c, d] = v4Parts.map(Number);
    const hi = ((a << 8) | b).toString(16);
    const lo = ((c << 8) | d).toString(16);
    s = `${s.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseSide = (part) => {
    if (!part) return [];
    const groups = part.split(':');
    const out = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  if (halves.length === 1) {
    const segs = parseSide(halves[0]);
    return segs && segs.length === 8 ? segs : null;
  }
  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right || left.length + right.length >= 8) return null;
  const zeros = new Array(8 - left.length - right.length).fill(0);
  return [...left, ...zeros, ...right];
}

function _isIpv6Loopback(rawHost) {
  const segs = _parseIpv6Segments(rawHost);
  if (!segs) return false;
  return segs[0] === 0 && segs[1] === 0 && segs[2] === 0 && segs[3] === 0
    && segs[4] === 0 && segs[5] === 0 && segs[6] === 0 && segs[7] === 1;
}

function _isBlockedSsrfHost(hostname) {
  const rawTrim = String(hostname || '').trim().replace(/^\[|\]$/g, '').toLowerCase();
  if (!rawTrim || rawTrim.includes('%')) return true;
  const h = rawTrim.replace(/\.+$/, '');
  if (!h) return true;
  // Block cloud metadata hostnames (including trailing-dot, *.internal, *.local, metadata.*, instance-data)
  if (h === 'metadata' || h === 'instance-data' || h.endsWith('.internal') || h.endsWith('.local') || h.startsWith('metadata.')) {
    return true;
  }
  if (/^\d+$/.test(h) || /^0x[0-9a-f]+$/i.test(h)) return true;
  const parts = h.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|\d+)$/i.test(p))) {
    if (parts.length < 4 || parts.some((p) => /^0x/i.test(p) || (p.length > 1 && p.startsWith('0')))) {
      return true;
    }
    const nums = parts.map((p) => Number(p));
    if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = nums;
    if (a === 127) return false;
    if (a === 0 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && (b & 0xc0) === 64) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (rawTrim.includes(':')) {
    const segs = _parseIpv6Segments(rawTrim);
    if (!segs) return true;
    const isLoop = segs[0] === 0 && segs[1] === 0 && segs[2] === 0 && segs[3] === 0
      && segs[4] === 0 && segs[5] === 0 && segs[6] === 0 && segs[7] === 1;
    if (isLoop) return false;
    const isUnspec = segs.every((x) => x === 0);
    const isMapped = segs[0] === 0 && segs[1] === 0 && segs[2] === 0 && segs[3] === 0 && segs[4] === 0 && segs[5] === 0xffff;
    const isCompat = segs[0] === 0 && segs[1] === 0 && segs[2] === 0 && segs[3] === 0 && segs[4] === 0 && segs[5] === 0;
    const isNat64 = (segs[0] === 0x0064 && segs[1] === 0xff9b && segs[2] === 0 && segs[3] === 0 && segs[4] === 0 && segs[5] === 0)
      || (segs[0] === 0x0064 && segs[1] === 0xff9b && segs[2] === 0x0001);
    const is6to4 = segs[0] === 0x2002;
    const isTeredo = segs[0] === 0x2001 && segs[1] === 0x0000;
    const isDiscard = segs[0] === 0x0100 && segs[1] === 0 && segs[2] === 0 && segs[3] === 0;
    const isDoc = segs[0] === 0x2001 && segs[1] === 0x0db8;
    const isUla = (segs[0] & 0xfe00) === 0xfc00;
    const isLinkLocal = (segs[0] & 0xffc0) === 0xfe80;
    const isSiteLocal = (segs[0] & 0xffc0) === 0xfec0;
    const isMulticast = (segs[0] & 0xff00) === 0xff00;
    return isUnspec || isMapped || isCompat || isNat64 || is6to4 || isTeredo || isDiscard || isDoc || isUla || isLinkLocal || isSiteLocal || isMulticast;
  }
  return false;
}

function redactSecretFromText(text, secret) {
  const s = String(text || '');
  const tok = secret ? String(secret).trim() : '';
  if (!tok || !s.includes(tok)) return s;
  return s.split(tok).join('[REDACTED]');
}

function validateCyberStrikeUrl(rawUrl, authorized = false) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 1024 || /[\s\\\x00-\x1f\x7f]/.test(s)) {
    throw new Error('Invalid cyberstrike_url: must be a non-empty URL without whitespace, backslashes, or control characters');
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    throw new Error(`Invalid cyberstrike_url '${s}'`);
  }
  const scheme = String(parsed.protocol || '').toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') {
    throw new Error(`Invalid cyberstrike_url '${s}': only http:// or https:// allowed`);
  }
  const afterScheme = s.slice(scheme.length + 2);
  const restStartIdx = afterScheme.search(/[/?#]/);
  const rawAuthority = restStartIdx === -1 ? afterScheme : afterScheme.slice(0, restStartIdx);
  const rawAfterAuthority = restStartIdx === -1 ? '' : afterScheme.slice(restStartIdx);
  if (!rawAuthority || parsed.username || parsed.password || rawAuthority.includes('@')) {
    throw new Error('Invalid cyberstrike_url: empty host or embedded userinfo credentials are forbidden');
  }
  let rawHost = '';
  let rawPort = '';
  if (rawAuthority.startsWith('[')) {
    const closeIdx = rawAuthority.indexOf(']');
    if (closeIdx === -1) throw new Error(`Invalid IPv6 authority in cyberstrike_url '${s}'`);
    rawHost = rawAuthority.slice(1, closeIdx).toLowerCase();
    const rem = rawAuthority.slice(closeIdx + 1);
    if (rem) {
      if (!rem.startsWith(':')) throw new Error(`Invalid IPv6 port in cyberstrike_url '${s}'`);
      rawPort = rem.slice(1);
    }
  } else {
    const colonIdx = rawAuthority.lastIndexOf(':');
    if (colonIdx !== -1) {
      rawHost = rawAuthority.slice(0, colonIdx).toLowerCase();
      rawPort = rawAuthority.slice(colonIdx + 1);
    } else {
      rawHost = rawAuthority.toLowerCase();
    }
  }
  if (rawPort !== '') {
    if (!/^\d+$/.test(rawPort)) throw new Error(`Invalid port in cyberstrike_url '${s}'`);
    const pNum = Number(rawPort);
    if (!Number.isInteger(pNum) || pNum < 1 || pNum > 65535) {
      throw new Error(`Invalid port ${rawPort} in cyberstrike_url '${s}'`);
    }
  }
  const rawRest = rawAfterAuthority || `${parsed.pathname || ''}${parsed.search || ''}${parsed.hash || ''}`;
  const lowRaw = rawRest.toLowerCase();
  const lowDec = _percentDecodeIterativeLower(rawRest);
  if (/[\x00-\x1f\x7f\\]/.test(lowDec)) {
    throw new Error('Invalid cyberstrike_url: percent-decoded control character or backslash forbidden');
  }
  const normRaw = _normalizeUrlRestLower(lowRaw);
  const normDec = _normalizeUrlRestLower(lowDec);
  const parsedRestLow = `${parsed.pathname || ''}${parsed.search || ''}${parsed.hash || ''}`.toLowerCase();
  for (const badTok of FORBIDDEN_CYBERSTRIKE_PATH_TOKENS) {
    if (
      lowRaw.includes(badTok)
      || lowDec.includes(badTok)
      || normRaw.normalized.includes(badTok)
      || normDec.normalized.includes(badTok)
      || parsedRestLow.includes(badTok)
    ) {
      throw new Error(`Rejected forbidden offensive CyberStrikeAI endpoint token '${badTok}' (strictly read-only defensive mode)`);
    }
  }
  for (const seg of [...normRaw.segments, ...normDec.segments]) {
    if (seg === 'c2' || seg === 'webshell' || seg === 'implant' || seg === 'beacon') {
      throw new Error(`Rejected forbidden offensive CyberStrikeAI path segment '${seg}' (strictly read-only defensive mode)`);
    }
  }
  const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (_isBlockedSsrfHost(rawHost) || _isBlockedSsrfHost(host)) {
    throw new Error(`Rejected private/metadata/SSRF CyberStrikeAI host '${rawHost || parsed.hostname}'`);
  }
  const hostCanon = host.replace(/\.+$/, '');
  const isLoopback = hostCanon === 'localhost'
    || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
    || _isIpv6Loopback(host);
  if (!isLoopback && !authorized) {
    throw new Error(`Rejected non-loopback cyberstrike_url '${s}' without explicit --authorized`);
  }
  return s.replace(/\/+$/, '');
}

function inspectCyberStrikeInstallation(explicitRoot) {
  const rfchuntRoot = resolveRfcHuntRoot(explicitRoot);
  const repoCands = [
    path.join(rfchuntRoot, 'tools', 'cyberstrike-ai'),
    path.join(rfchuntRoot, 'tools', 'CyberStrikeAI'),
  ];
  const repoRoot = repoCands.find((p) => fs.existsSync(p) && fs.statSync(p).isDirectory()) || null;
  const binNames = process.platform === 'win32'
    ? ['cyberstrike.exe', 'cyberstrike-server.exe']
    : ['cyberstrike', 'cyberstrike-server'];
  const binCands = [];
  for (const b of binNames) {
    binCands.push(path.join(rfchuntRoot, 'tools', 'bin', b));
    binCands.push(path.join(rfchuntRoot, 'bin', b));
    if (repoRoot) {
      binCands.push(path.join(repoRoot, b));
      binCands.push(path.join(repoRoot, 'bin', b));
    }
  }
  const binaryPath = binCands.find((p) => fs.existsSync(p) && fs.statSync(p).isFile()) || null;
  let isShallowClone = false;
  let hasGoServerSource = false;
  let toolsYamlCount = 0;
  let rolesYamlCount = 0;
  if (repoRoot) {
    isShallowClone = fs.existsSync(path.join(repoRoot, '.git', 'shallow'));
    hasGoServerSource = fs.existsSync(path.join(repoRoot, 'go.mod')) && (
      fs.existsSync(path.join(repoRoot, 'cmd', 'server')) || fs.existsSync(path.join(repoRoot, 'main.go'))
    );
    try {
      const td = path.join(repoRoot, 'tools');
      if (fs.existsSync(td)) toolsYamlCount = fs.readdirSync(td).filter((f) => /\.ya?ml$/i.test(f)).length;
    } catch (_) {}
    try {
      const rd = path.join(repoRoot, 'roles');
      if (fs.existsSync(rd)) rolesYamlCount = fs.readdirSync(rd).filter((f) => /\.ya?ml$/i.test(f)).length;
    } catch (_) {}
  }
  const installed = !isShallowClone && Boolean(binaryPath || repoRoot);
  return {
    installed,
    is_shallow_clone: isShallowClone,
    binary_path: binaryPath,
    repo_root: repoRoot,
    has_go_server_source: hasGoServerSource,
    tools_yaml_count: toolsYamlCount,
    roles_yaml_count: rolesYamlCount,
    read_only_enforced: true,
    c2_webshell_blocked: true,
  };
}

function findLeanOracleBinary(explicitRoot) {
  const rfchuntRoot = resolveRfcHuntRoot(explicitRoot);
  const exeNames = process.platform === 'win32'
    ? ['rfchunt-lean-oracle.exe', 'rfchunt-lean-oracle']
    : ['rfchunt-lean-oracle', 'rfchunt-lean-oracle.exe'];
  const dirs = [
    path.join(rfchuntRoot, 'formal', 'lean4', '.lake', 'build', 'bin'),
    path.join(rfchuntRoot, 'tools', 'bin'),
    path.join(rfchuntRoot, 'bin'),
  ];
  for (const d of dirs) {
    for (const name of exeNames) {
      const cand = path.join(d, name);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
}

function validateProxyArg(proxy) {
  if (proxy === undefined || proxy === null || String(proxy).trim() === '') {
    return 'auto';
  }
  const p = String(proxy).trim();
  if (p.length > 512 || /[\s\x00-\x1f\x7f]/.test(p)) {
    throw new Error(`Invalid proxy argument '${p}': must not contain whitespace or control characters`);
  }
  if (p === 'auto' || p === 'none') {
    return p;
  }
  if (/^(?:https?|socks5):\/\/\S+$/i.test(p)) {
    let parsed;
    try {
      parsed = new URL(p);
    } catch (_) {
      throw new Error(`Invalid proxy URL '${p}'`);
    }
    const host = String(parsed.hostname || '').toLowerCase();
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
    if (!isLoopback) {
      throw new Error(`Rejected non-loopback proxy '${p}': only loopback proxies (127.0.0.1, localhost, [::1]) allowed`);
    }
    return p;
  }
  throw new Error(`Invalid proxy argument '${p}': expected 'auto', 'none', or loopback http:// / https:// / socks5:// URL`);
}

function buildRfcHuntEnsembleMarkdown(result) {
  const lines = [
    '### 🔬 HugOS IDE · RFCHunt All-Engine Ensemble Audit (`--all --ensemble --proxy`)',
    '',
    `- **Status:** \`${result.status}\` (exit=${result.exit_code})`,
    `- **Target:** \`${result.target}\``,
    `- **Proxy:** \`${result.proxy}\``,
    `- **Dry Run:** \`${Boolean(result.dry_run)}\``,
  ];
  if (result.program) lines.push(`- **Program Profile:** \`${result.program}\``);
  if (result.output_dir) lines.push(`- **Output Dir:** \`${result.output_dir}\``);
  if (Array.isArray(result.argv)) {
    lines.push(`- **Argv:** \`${result.argv.join(' ')}\``);
  }
  if (result.stdout_tail) {
    lines.push('', '#### Execution Output (Tail)', '```text', result.stdout_tail.trim().slice(-1500), '```');
  }
  if (result.stderr_tail && result.stderr_tail.trim()) {
    lines.push('', '#### Diagnostics (Stderr Tail)', '```text', result.stderr_tail.trim().slice(-800), '```');
  }
  return lines.join('\n');
}

/**
 * Builds validated argv for `rfc_hunt_swarm.py --all --ensemble ... --json`.
 * Emits `--no-auto-proxy` instead of `--proxy none` when `proxy === 'none'`.
 */
function buildRfcHuntEnsembleArgs(options = {}) {
  const target = String(options.target || '').trim();
  if (!target) {
    throw new Error('target is required for RFCHunt ensemble audit');
  }
  if (target.startsWith('-') || /[\x00-\x1f\x7f]/.test(target)) {
    throw new Error(`Rejected target '${target}': must not start with '-' or contain control characters`);
  }
  const proxy = validateProxyArg(options.proxy);

  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const scriptPath = path.join(rfchuntRoot, 'rfc_hunt_swarm.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`RFCHunt rfc_hunt_swarm.py not found at ${scriptPath}`);
  }
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);

  const argv = [scriptPath, '--all', '--ensemble'];
  if (proxy === 'none') {
    argv.push('--no-auto-proxy');
  } else {
    argv.push('--proxy', proxy);
  }
  argv.push(target);

  let program = '';
  if (options.program && String(options.program).trim()) {
    program = String(options.program).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(program)) {
      throw new Error(`Invalid program '${program}': only ASCII alphanumeric, '_' and '-' allowed`);
    }
    argv.push('--program', program);
  }
  let outputDir = '';
  if (options.outputDir && String(options.outputDir).trim()) {
    outputDir = String(options.outputDir).trim();
    if (outputDir.startsWith('-') || /[\x00-\x1f\x7f]/.test(outputDir)) {
      throw new Error(`Invalid outputDir '${outputDir}'`);
    }
    argv.push('--output-dir', outputDir);
  }
  if (options.dryRun) argv.push('--dry-run');
  if (options.embedded) argv.push('--embedded');

  const cpuCount = (os.cpus() || []).length || 4;
  let effectiveModel = options.model && String(options.model).trim() ? String(options.model).trim() : '';
  if (!effectiveModel && options.cpuAware && cpuCount <= 8 && !options.noLlm) {
    effectiveModel = pickDefaultCpuOllamaModel();
  }
  if (effectiveModel) {
    if (effectiveModel.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(effectiveModel)) {
      throw new Error(`Invalid model '${effectiveModel}'`);
    }
    argv.push('--model', effectiveModel);
  }
  if (options.noLlm) argv.push('--no-llm');
  if (options.stride) argv.push('--stride');
  const rawQuorum = (options.quorum !== undefined && options.quorum !== null) ? options.quorum : 1;
  const q = Number(rawQuorum);
  if (!Number.isInteger(q) || q < 1 || q > 16) {
    throw new Error(`Invalid quorum '${options.quorum}': expected integer 1..16`);
  }
  argv.push('--quorum', String(q));

  const swarmWorkers = options.swarmWorkers !== undefined && options.swarmWorkers !== null
    ? Number(options.swarmWorkers)
    : (options.cpuAware && cpuCount <= 8 ? 1 : null);
  if (swarmWorkers !== null && Number.isInteger(swarmWorkers) && swarmWorkers >= 1) {
    argv.push('--swarm-workers', String(swarmWorkers));
  }

  const maxRepos = options.maxRepos !== undefined && options.maxRepos !== null
    ? Number(options.maxRepos)
    : (options.cpuAware && cpuCount <= 8 ? 2 : null);
  if (maxRepos !== null && Number.isInteger(maxRepos) && maxRepos >= 1) {
    argv.push('--max-repos', String(maxRepos));
  }

  const rawDisabled = Array.isArray(options.disabledTools)
    ? options.disabledTools
    : (typeof options.disabledTools === 'string' && options.disabledTools.trim()
      ? options.disabledTools.split(',')
      : []);
  if (rawDisabled.length > 0) {
    const sanitizedSet = new Set();
    for (const item of rawDisabled) {
      const tok = String(item || '').trim();
      if (/^[A-Za-z0-9_.-]{1,100}$/.test(tok)) {
        sanitizedSet.add(tok);
      }
    }
    if (sanitizedSet.size > 0) {
      argv.push('--disabled-tools', Array.from(sanitizedSet).sort().join(','));
    }
  }

  const rawChangedFiles = String(options.changedFilesFile || options.changed_files_file || '').trim();
  if (rawChangedFiles) {
    if (rawChangedFiles.startsWith('-') || /[\x00-\x1f\x7f]/.test(rawChangedFiles)) {
      throw new Error(`Invalid changedFilesFile '${rawChangedFiles}': must not start with '-' or contain control characters`);
    }
    argv.push('--changed-files-file', rawChangedFiles);
  }

  // Defensive read-only CyberStrikeAI & LeanGate explorable-path accuracy flags.
  // Secret Bearer token is NEVER placed in argv (returned strictly in secretEnv for child CYBERSTRIKE_API_TOKEN).
  const secretEnv = {};
  const rawCsToken = options.cyberStrikeToken || options.cyberstrikeToken || options.cyberstrike_token;
  if (rawCsToken !== undefined && rawCsToken !== null && String(rawCsToken).trim() !== '') {
    secretEnv.CYBERSTRIKE_API_TOKEN = validateCyberStrikeToken(rawCsToken);
  }
  const isAuthorized = Boolean(options.authorized);
  if (isAuthorized) {
    argv.push('--authorized');
  }
  const disableCs = options.noCyberStrikeAi === true || options.enableCyberStrikeAi === false || options.enable_cyberstrike_ai === false;
  const rawCsMode = options.cyberStrikeMode || options.cyberstrikeMode || options.cyberstrike_mode;
  const rawCsUrl = options.cyberStrikeUrl || options.cyberstrikeUrl || options.cyberstrike_url;
  if (disableCs) {
    argv.push('--no-cyberstrike-ai');
  } else if (options.enableCyberStrikeAi === true || options.enable_cyberstrike_ai === true || rawCsMode || rawCsUrl) {
    argv.push('--cyberstrike-ai');
    if (rawCsMode && String(rawCsMode).trim()) {
      argv.push('--cyberstrike-mode', validateCyberStrikeMode(rawCsMode));
    }
    if (rawCsUrl && String(rawCsUrl).trim()) {
      argv.push('--cyberstrike-url', validateCyberStrikeUrl(rawCsUrl, isAuthorized));
    }
  }
  const disableLg = options.noLeanGatePathAccuracy === true || options.enableLeanGatePathAccuracy === false || options.enable_leangate_path_accuracy === false;
  if (disableLg) {
    argv.push('--no-leangate-path-accuracy');
  } else if (options.enableLeanGatePathAccuracy === true || options.enable_leangate_path_accuracy === true) {
    argv.push('--leangate-path-accuracy');
  }

  argv.push('--json');

  return { rfchuntRoot, scriptPath, pythonExe, argv, target, proxy, program, outputDir, secretEnv };
}

function spawnAsyncProcess(exe, argv, cwd, env, timeoutMs = 0, logChannel = null, logLabel = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, argv, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const router = logChannel ? getBridgeLogRouter() : null;
    const detachLogs = router ? router.attachChildProcess(logChannel, child, logLabel || 'process') : null;

    let stdout = '';
    let stderr = '';
    let settled = false;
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
            if (detachLogs) detachLogs();
            try { child.kill(); } catch (_) {}
            reject(new Error(`Process timed out after ${Number(timeoutMs)}ms`));
          }
        }, Number(timeoutMs))
      : null;

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.length > 2000000) stdout = stdout.slice(-2000000);
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
        if (stderr.length > 100000) stderr = stderr.slice(-100000);
      });
    }
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      if (detachLogs) detachLogs();
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (detachLogs) detachLogs();
      if (!settled) {
        settled = true;
        resolve({ status: code === null ? -1 : code, stdout, stderr });
      }
    });
  });
}

async function runRfcHuntAutoProvisionAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const scriptPath = path.join(rfchuntRoot, 'autoprovision.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`RFCHunt autoprovision.py not found at ${scriptPath}`);
  }
  // Pre-check lock & clean up any stale dead-PID lock, then release BEFORE spawning autoprovision.py
  // so autoprovision.py atomically acquires tools/.autoprovision.lock with its own child PID.
  const lockHandle = acquireAutoProvisionLock(rfchuntRoot, 'ide_async');
  if (!lockHandle.acquired) {
    const report = getRfcHuntProvisionReport(rfchuntRoot);
    return {
      status: 'already_running',
      exit_code: 0,
      rfchunt_root: rfchuntRoot,
      script: scriptPath,
      report_path: report.report_path,
      summary: report.summary,
      holder: lockHandle.holder,
      cyberstrike_ai: inspectCyberStrikeInstallation(rfchuntRoot),
      leangate_oracle_binary: findLeanOracleBinary(rfchuntRoot),
      stdout: '',
      stderr: '',
      markdown: `ℹ️ \`autoprovision.py\` is already running (PID \`${lockHandle.holder ? lockHandle.holder.pid : '?'}\`). View progress in the \`rfchunt Provisioning\` OutputChannel.`,
    };
  }
  releaseAutoProvisionLock(lockHandle);

  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const argv = [scriptPath, '--json-stream', '--parent-pid', String(process.pid)];
  if (options.force) argv.push('--force');
  if (options.noModels !== false) argv.push('--no-models');
  if (options.noDocker) argv.push('--no-docker');

  const timeoutMs = (
    options.timeoutMs !== undefined
    && options.timeoutMs !== null
    && Number.isFinite(Number(options.timeoutMs))
    && Number(options.timeoutMs) > 0
  )
    ? Number(options.timeoutMs)
    : 0;
  const res = await spawnAsyncProcess(
    pythonExe,
    argv,
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
    timeoutMs,
    'provision',
    'autoprovision'
  );

  const stdoutStr = String(res.stdout || '');
  const stderrStr = String(res.stderr || '');
  const alreadyRunningObj = _detectAutoprovisionAlreadyRunning(stdoutStr);
  const report = getRfcHuntProvisionReport(rfchuntRoot);
  const sum = report.summary || {};
  const ready = sum.installed_count != null ? `${sum.installed_count}/${sum.total}` : 'unknown';
  const statusVal = alreadyRunningObj ? 'already_running' : (res.status === 0 ? 'ok' : 'error');
  const markdown = alreadyRunningObj
    ? `ℹ️ \`autoprovision.py\` is already running (PID \`${(alreadyRunningObj.lock && alreadyRunningObj.lock.pid) || '?'}\`). View progress in the \`rfchunt Provisioning\` OutputChannel.`
    : [
        '### ⚡ HugOS IDE · RFCHunt Tool Auto-Provisioning (`autoprovision.py`)',
        '',
        `- **Exit Code:** \`${res.status}\``,
        `- **Tools Ready:** \`${ready}\` (newly installed: \`${sum.newly_installed_count ?? 0}\`)`,
        `- **Report:** \`${report.report_path}\``,
      ].join('\n');

  return {
    status: statusVal,
    exit_code: res.status,
    rfchunt_root: rfchuntRoot,
    script: scriptPath,
    report_path: report.report_path,
    summary: report.summary,
    holder: alreadyRunningObj ? alreadyRunningObj.lock : undefined,
    cyberstrike_ai: inspectCyberStrikeInstallation(rfchuntRoot),
    leangate_oracle_binary: findLeanOracleBinary(rfchuntRoot),
    stdout: stdoutStr,
    stderr: stderrStr,
    markdown,
  };
}

function runRfcHuntAllEnsembleProxy(options = {}) {
  const { rfchuntRoot, scriptPath, pythonExe, argv, target, proxy, program, outputDir, secretEnv } = buildRfcHuntEnsembleArgs(options);

  const timeoutMs = (
    options.timeoutMs !== undefined
    && options.timeoutMs !== null
    && Number.isFinite(Number(options.timeoutMs))
    && Number(options.timeoutMs) > 0
  )
    ? Number(options.timeoutMs)
    : 0;
  const syncOpts = {
    cwd: rfchuntRoot,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }, secretEnv || {}),
  };
  if (timeoutMs > 0) syncOpts.timeout = timeoutMs;
  const res = spawnSync(pythonExe, argv, syncOpts);
  if (res.error) throw res.error;

  const stdoutStr = String(res.stdout || '');
  const stderrStr = String(res.stderr || '');
  const result = {
    status: res.status === 0 ? 'ok' : 'error',
    exit_code: res.status,
    rfchunt_root: rfchuntRoot,
    script: scriptPath,
    argv,
    target,
    proxy,
    program: program || null,
    output_dir: outputDir || null,
    dry_run: Boolean(options.dryRun),
    stdout_tail: stdoutStr.slice(-4000),
    stderr_tail: stderrStr.slice(-2000),
  };
  result.markdown = buildRfcHuntEnsembleMarkdown(result);
  return result;
}

async function ensureCyberStrikeProvisionedIfNeededAsync(rfchuntRoot, options = {}) {
  const root = resolveRfcHuntRoot(rfchuntRoot || options.rfchuntRoot);
  const enableCs = (
    options.noCyberStrikeAi !== true &&
    options.enableCyberStrikeAi !== false &&
    options.enable_cyberstrike_ai !== false
  );
  const dryRun = Boolean(options.dryRun || options.dry_run);
  const isOffline = isOfflineEnvironment();
  const installBefore = inspectCyberStrikeInstallation(root);
  const needsProvision = !installBefore.installed || Boolean(installBefore.is_shallow_clone);

  if (!enableCs) {
    return { attempted: false, reason: 'disabled', installation: installBefore };
  }
  if (!needsProvision) {
    return { attempted: false, reason: 'already_installed_full_clone', installation: installBefore };
  }
  if (isOffline || dryRun) {
    return {
      attempted: false,
      reason: isOffline ? 'offline_skipped' : 'dry_run_skipped',
      installation: installBefore,
    };
  }

  const lockHandle = acquireAutoProvisionLock(root, 'cyberstrike_provision');
  if (!lockHandle.acquired) {
    return {
      attempted: false,
      reason: 'autoprovision_lock_active',
      holder: lockHandle.holder,
      installation: installBefore,
    };
  }
  releaseAutoProvisionLock(lockHandle);

  const router = getBridgeLogRouter();
  if (router) {
    router.info('provision', 'cyberstrike', `Auto-provisioning full-clone CyberStrikeAI under ${root} (shallow=${installBefore.is_shallow_clone}, installed=${installBefore.installed})`);
  }

  try {
    const provRes = await runBridgeCliJsonAsync(
      'cyberstrike-provision',
      {
        rfchunt_root: root,
        force: Boolean(installBefore.is_shallow_clone || options.force),
      },
      {
        rfchuntRoot: root,
        pythonExecutable: options.pythonExecutable,
        bridgeCliPath: options.bridgeCliPath || options.bridge_cli_path,
        timeoutMs: Number(options.provisionTimeoutMs || 300000),
        logChannel: 'provision',
        logLabel: 'cyberstrike-provision',
        invokeBridgeCliOverride: options.invokeBridgeCliOverride,
        extraArgs: installBefore.is_shallow_clone || options.force ? ['--force'] : [],
      }
    );
    const installAfter = inspectCyberStrikeInstallation(root);
    return {
      attempted: true,
      status: (provRes && provRes.status) || 'ok',
      result: provRes,
      installation: installAfter,
    };
  } catch (err) {
    return {
      attempted: true,
      status: 'error',
      error: err && err.message ? err.message : String(err),
      installation: inspectCyberStrikeInstallation(root),
    };
  }
}

async function runRfcHuntAllEnsembleProxyAsync(options = {}) {
  const preRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const cyberStrikeProvision = await ensureCyberStrikeProvisionedIfNeededAsync(preRoot, options);
  const { rfchuntRoot, scriptPath, pythonExe, argv, target, proxy, program, outputDir, secretEnv } = buildRfcHuntEnsembleArgs(options);
  const timeoutMs = (
    options.timeoutMs !== undefined
    && options.timeoutMs !== null
    && Number.isFinite(Number(options.timeoutMs))
    && Number(options.timeoutMs) > 0
  )
    ? Number(options.timeoutMs)
    : 0;
  const res = await spawnAsyncProcess(
    pythonExe,
    argv,
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }, secretEnv || {}),
    timeoutMs,
    'rfchunt',
    'ensemble_audit'
  );

  const stdoutStr = String(res.stdout || '');
  const stderrStr = String(res.stderr || '');
  const result = {
    status: res.status === 0 ? 'ok' : 'error',
    exit_code: res.status,
    rfchunt_root: rfchuntRoot,
    script: scriptPath,
    argv,
    target,
    proxy,
    program: program || null,
    output_dir: outputDir || null,
    dry_run: Boolean(options.dryRun),
    cyberstrike_provision: cyberStrikeProvision,
    stdout_tail: stdoutStr.slice(-4000),
    stderr_tail: stderrStr.slice(-2000),
  };
  result.markdown = buildRfcHuntEnsembleMarkdown(result);
  return result;
}

async function runCyberStrikeAuditAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  let install = inspectCyberStrikeInstallation(rfchuntRoot);
  const action = String(options.action || 'audit').trim().toLowerCase();
  if (action === 'status') {
    const markdown = [
      '### 🛡️ HugOS IDE · CyberStrikeAI Installation & Defensive Guardrails',
      '',
      `- **Installed:** \`${install.installed}\` · **Full Clone (Non-Shallow):** \`${!install.is_shallow_clone}\``,
      `- **Binary:** \`${install.binary_path || 'not compiled'}\``,
      `- **Repo Root:** \`${install.repo_root || 'not cloned'}\``,
      `- **YAML Tools / Roles:** \`${install.tools_yaml_count}\` tools · \`${install.roles_yaml_count}\` roles`,
      '- **Defensive Boundary:** `read_only_enforced=true`, `c2_webshell_blocked=true` (zero C2, zero webshells, zero implants)',
    ].join('\n');
    return { status: 'ok', action: 'status', rfchunt_root: rfchuntRoot, installation: install, markdown };
  }

  const rawTarget = String(options.target || '.').trim();
  if (!rawTarget || rawTarget.startsWith('-') || /[\x00-\x1f\x7f]/.test(rawTarget)) {
    throw new Error(`Invalid CyberStrikeAI audit target '${rawTarget}'`);
  }
  const target = /^https?:\/\//i.test(rawTarget) ? rawTarget : path.resolve(rawTarget);
  const mode = validateCyberStrikeMode(options.mode || options.cyberStrikeMode || 'audit');
  const authorized = Boolean(options.authorized);
  const rawUrl = options.cyberStrikeUrl || options.cyberstrikeUrl || options.cyberstrike_url || options.apiUrl || options.api_url || '';
  const apiUrl = String(rawUrl).trim() ? validateCyberStrikeUrl(rawUrl, authorized) : '';
  const rawToken = options.cyberStrikeToken || options.cyberstrikeToken || options.cyberstrike_token || options.apiToken || options.api_token;
  const secretEnv = {};
  if (rawToken !== undefined && rawToken !== null && String(rawToken).trim() !== '') {
    secretEnv.CYBERSTRIKE_API_TOKEN = validateCyberStrikeToken(rawToken);
  }
  const enableLeanGate = options.enableLeanGate !== false && options.enableLeanGatePathAccuracy !== false;

  if (options.dryRun) {
    const markdown = [
      '### 🛡️ HugOS IDE · CyberStrikeAI Defensive Audit (Dry Run)',
      '',
      `- **Target:** \`${target}\` · **Mode:** \`${mode}\` · **LeanGate:** \`${enableLeanGate}\``,
      `- **API URL:** \`${apiUrl || 'offline-only'}\` · **Authorized:** \`${authorized}\``,
      `- **Full-Clone Ready:** \`${install.installed}\` (shallow=\`${install.is_shallow_clone}\`)`,
    ].join('\n');
    return {
      status: 'ok',
      dry_run: true,
      target,
      mode,
      api_url: apiUrl || null,
      enable_leangate: enableLeanGate,
      installation: install,
      read_only_enforced: true,
      c2_webshell_blocked: true,
      markdown,
    };
  }

  let cyberStrikeProvision = null;
  if (
    options.autoProvision !== false &&
    options.enable_cyberstrike_ai !== false &&
    options.enableCyberStrikeAi !== false &&
    (!install.installed || install.is_shallow_clone) &&
    !isOfflineEnvironment() &&
    (mode !== 'audit' || fs.existsSync(resolveBridgeCliScript(rfchuntRoot, options)) || typeof options.invokeBridgeCliOverride === 'function')
  ) {
    cyberStrikeProvision = await ensureCyberStrikeProvisionedIfNeededAsync(rfchuntRoot, options);
    if (cyberStrikeProvision && cyberStrikeProvision.installation) {
      install = cyberStrikeProvision.installation;
    }
  }

  const bridgePy = path.join(rfchuntRoot, 'engine', 'cyberstrike_ai_bridge.py');
  if (!fs.existsSync(bridgePy)) {
    throw new Error(`RFCHunt CyberStrikeAI bridge not found at ${bridgePy}`);
  }
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const pyCode = [
    'import json, os, sys',
    'from pathlib import Path',
    'from engine.cyberstrike_ai_bridge import CyberStrikeAIBridge',
    'res = CyberStrikeAIBridge.run(',
    '    os.environ["MF_CS_TARGET"],',
    '    api_url=os.environ.get("MF_CS_URL") or None,',
    '    api_token=os.environ.get("CYBERSTRIKE_API_TOKEN") or None,',
    '    mode=os.environ.get("MF_CS_MODE", "audit"),',
    '    authorized=os.environ.get("MF_CS_AUTH") == "1",',
    '    auto_install=False,',
    '    enable_leangate=os.environ.get("MF_CS_LG", "1") == "1",',
    '    repo_root=Path(os.environ["MF_RFCHUNT_ROOT"]),',
    ')',
    'print(json.dumps(res, ensure_ascii=False))',
  ].join('\n');

  const childEnv = Object.assign({}, process.env, {
    PYTHONPATH: rfchuntRoot,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    RFCHUNT_OFFLINE: mode === 'audit' ? '1' : (process.env.RFCHUNT_OFFLINE || '0'),
    MF_RFCHUNT_ROOT: rfchuntRoot,
    MF_CS_TARGET: target,
    MF_CS_URL: apiUrl,
    MF_CS_MODE: mode,
    MF_CS_AUTH: authorized ? '1' : '0',
    MF_CS_LG: enableLeanGate ? '1' : '0',
  }, secretEnv);

  const res = await spawnAsyncProcess(pythonExe, ['-c', pyCode], rfchuntRoot, childEnv, 60000, 'rfchunt', 'cyberstrike_ai');
  const safeStdout = redactSecretFromText(res.stdout || '', secretEnv.CYBERSTRIKE_API_TOKEN);
  const safeStderr = redactSecretFromText(res.stderr || '', secretEnv.CYBERSTRIKE_API_TOKEN);
  let parsed = null;
  const outLines = safeStdout.trim().split(/\r?\n/).reverse();
  for (const line of outLines) {
    if (line.trim().startsWith('{')) {
      try { parsed = JSON.parse(line.trim()); break; } catch (_) {}
    }
  }
  const statusStr = res.status === 0 && parsed ? 'ok' : 'error';
  const findingsCount = parsed ? Number(parsed.total_findings || (Array.isArray(parsed.findings) ? parsed.findings.length : 0)) : 0;
  const lgSummary = parsed && parsed.leangate_path_accuracy ? parsed.leangate_path_accuracy : {};
  const refutedTotal = lgSummary.refuted_count != null
    ? Number(lgSummary.refuted_count || 0)
    : (
        Number(lgSummary.hallucinated_refuted_count || 0)
        + Number(lgSummary.mitigated_refuted_count || 0)
        + Number(lgSummary.blocked_forbidden_count || 0)
      );
  const markdown = redactSecretFromText([
    '### 🛡️ HugOS IDE · CyberStrikeAI Defensive Read-Only Audit',
    '',
    `- **Status:** \`${parsed ? (parsed.status || statusStr) : statusStr}\` · **Mode:** \`${mode}\` · **Target:** \`${target}\``,
    `- **Findings:** \`${findingsCount}\` · **Dropped Count:** \`${parsed && parsed.dropped_count != null ? parsed.dropped_count : 0}\` · **Read-Only Enforced:** \`true\``,
    `- **LeanGate Path Accuracy:** enabled=\`${enableLeanGate}\` · verified_accurate=\`${Number(lgSummary.verified_accurate_count || 0)}\` · refuted=\`${refutedTotal}\``,
  ].join('\n'), secretEnv.CYBERSTRIKE_API_TOKEN);

  return {
    status: statusStr,
    exit_code: res.status,
    rfchunt_root: rfchuntRoot,
    installation: install,
    result: parsed,
    stderr_tail: safeStderr.slice(-800),
    markdown,
  };
}

const PROGRAM_HANDLE_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/;

function isOfflineEnvironment() {
  const raw = String(process.env.RFCHUNT_OFFLINE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function validateProgramHandle(rawHandle) {
  const h = String(rawHandle || '').trim();
  if (!h || !PROGRAM_HANDLE_RE.test(h)) {
    throw new Error(`Invalid program handle '${rawHandle}': must match ^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$`);
  }
  return h;
}

function validateExternalPolicyUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s || s.length > 2048 || /[\s\\\x00-\x1f\x7f]/.test(s)) {
    throw new Error('Invalid external policy URL: must be a non-empty HTTPS URL without whitespace, backslashes, or control characters');
  }
  let parsed;
  try {
    parsed = new URL(s);
  } catch (_) {
    throw new Error(`Invalid external policy URL '${s}'`);
  }
  const scheme = String(parsed.protocol || '').toLowerCase();
  if (scheme !== 'https:') {
    throw new Error(`Rejected external policy URL '${s}': strictly https:// required`);
  }
  const afterScheme = s.slice(scheme.length + 2);
  const restStartIdx = afterScheme.search(/[/?#]/);
  const rawAuthority = restStartIdx === -1 ? afterScheme : afterScheme.slice(0, restStartIdx);
  if (!rawAuthority || parsed.username || parsed.password || rawAuthority.includes('@')) {
    throw new Error('Invalid external policy URL: empty host or embedded credentials forbidden');
  }
  const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '').toLowerCase().replace(/\.+$/, '');
  if (
    !host ||
    host === 'localhost' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    _isIpv6Loopback(host) ||
    _isBlockedSsrfHost(host)
  ) {
    throw new Error(`Rejected SSRF/private/loopback host in external policy URL: '${host || parsed.hostname}'`);
  }
  return s;
}

function writeProgramSchemaAtomic(reportsDir, handle, schemaObj) {
  const validHandle = validateProgramHandle(handle);
  const dir = path.join(path.resolve(String(reportsDir || 'reports')), 'program_schemas');
  fs.mkdirSync(dir, { recursive: true });
  const schemaPath = path.join(dir, `${validHandle.toLowerCase()}.json`);
  const tmpPath = `${schemaPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(schemaObj, null, 2) + '\n', 'utf8');
  try {
    fs.renameSync(tmpPath, schemaPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
  return schemaPath;
}

function _parseLastJsonObject(stdoutText) {
  const txt = String(stdoutText || '').trim();
  if (!txt) return null;
  try {
    const whole = JSON.parse(txt);
    if (whole && typeof whole === 'object') return whole;
  } catch (_) {}
  const lines = txt.split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') return parsed;
      } catch (_) {}
    }
  }
  return null;
}

function runBridgeCliJsonAsync(subcommand, payloadObj = {}, options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  if (typeof options.invokeBridgeCliOverride === 'function') {
    return Promise.resolve(options.invokeBridgeCliOverride(subcommand, payloadObj, options));
  }
  const bridgeCli = resolveBridgeCliScript(rfchuntRoot, options);
  if (!fs.existsSync(bridgeCli)) {
    return Promise.reject(new Error(`ModelFusion bridge CLI not found at ${bridgeCli}`));
  }
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const extraArgs = Array.isArray(options.extraArgs) ? options.extraArgs : [];
  const argv = [bridgeCli, subcommand, '--stdin', ...extraArgs];
  const timeoutMs = Number(options.timeoutMs || 60000);
  const isOffline = isOfflineEnvironment();
  const childEnv = Object.assign({}, process.env, {
    PYTHONPATH: rfchuntRoot,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
    RFCHUNT_ROOT: rfchuntRoot,
    RFCHUNT_OFFLINE: isOffline ? '1' : (process.env.RFCHUNT_OFFLINE || '0'),
  });

  return new Promise((resolve, reject) => {
    const child = spawn(pythonExe, argv, {
      cwd: rfchuntRoot,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
    });
    const quietStdoutLog = options.quietStdoutLog !== undefined ? Boolean(options.quietStdoutLog) : true;
    const router = options.logChannel ? getBridgeLogRouter() : null;
    let detachLogs = null;
    if (router) {
      if (!quietStdoutLog) {
        detachLogs = router.attachChildProcess(options.logChannel, child, options.logLabel || subcommand);
      } else {
        const compLabel = String(options.logLabel || subcommand);
        const stderrSplitter = new StreamLineSplitter((line) => {
          const lvl = /\b(?:traceback|exception|fatal|error)\b/i.test(line) ? 'ERROR' : 'WARN';
          router.log(options.logChannel, lvl, compLabel, line);
        });
        const onStderrLine = (chunk) => stderrSplitter.push(chunk);
        if (child.stderr) {
          child.stderr.on('data', onStderrLine);
        }
        detachLogs = () => {
          try {
            if (child.stderr) child.stderr.removeListener('data', onStderrLine);
            stderrSplitter.flush();
          } catch (_) {}
        };
      }
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = timeoutMs > 0
      ? setTimeout(() => {
        if (!settled) {
          settled = true;
          if (detachLogs) detachLogs();
          if (process.platform === 'win32' && child.pid) {
            try {
              spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
                shell: false,
                windowsHide: true,
                stdio: 'ignore',
                timeout: 3000,
              });
            } catch (_) {}
          }
          try { child.kill(); } catch (_) {}
          reject(new Error(`rfchunt_bridge_cli.py '${subcommand}' timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs)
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
      if (detachLogs) detachLogs();
      if (!settled) { settled = true; reject(err); }
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (detachLogs) detachLogs();
      if (settled) return;
      settled = true;
      const parsed = _parseLastJsonObject(stdout);
      if (code !== 0 && (!parsed || parsed.error)) {
        const msg = (parsed && parsed.error) || stderr.trim() || stdout.trim() || `exit=${code}`;
        reject(new Error(`rfchunt_bridge_cli.py '${subcommand}' failed (rc=${code}): ${msg.slice(0, 600)}`));
        return;
      }
      if (!parsed) {
        reject(new Error(`rfchunt_bridge_cli.py '${subcommand}' returned invalid JSON: ${stdout.slice(0, 300)}`));
        return;
      }
      if (router && quietStdoutLog) {
        const compLabel = String(options.logLabel || subcommand);
        const hVal = parsed.program_handle
          || (parsed.schema && parsed.schema.program_handle)
          || (parsed.check && parsed.check.program_handle)
          || (payloadObj && payloadObj.program_handle)
          || '';
        const shaVal = String(
          parsed.schema_sha256
          || (parsed.schema && parsed.schema.schema_sha256)
          || (parsed.check && parsed.check.schema_sha256)
          || ''
        ).slice(0, 12);
        let summaryMsg;
        if (subcommand === 'program-schema-build') {
          summaryMsg = `[program-schema-build] handle=${hVal || '?'} ok=${!parsed.error} sha=${shaVal || 'n/a'}`;
        } else if (subcommand === 'program-schema-evaluate') {
          const chk = (parsed.check && typeof parsed.check === 'object') ? parsed.check : parsed;
          summaryMsg = `[program-schema-evaluate] handle=${hVal || '?'} allowed=${Boolean(chk.allowed)} status=${chk.status || parsed.status || 'ok'}`;
        } else {
          summaryMsg = `[${subcommand}] status=${parsed.status || (parsed.passed !== undefined ? `passed=${parsed.passed}` : 'ok')}`;
        }
        router.info(options.logChannel, compLabel, summaryMsg);
      }
      resolve(parsed);
    });
    if (child.stdin) {
      child.stdin.end(JSON.stringify(payloadObj || {}) + '\n', 'utf8');
    }
  });
}

function _formatProgramScopeSchemaMarkdown(schemaObj, schemaPath = '', extraNote = '') {
  const s = schemaObj && typeof schemaObj === 'object' ? schemaObj : {};
  const handle = s.program_handle || 'unknown';
  const sha = s.schema_sha256 || '';
  const inAssets = Array.isArray(s.in_scope_assets) ? s.in_scope_assets : [];
  const outAssets = Array.isArray(s.out_of_scope_assets) ? s.out_of_scope_assets : [];
  const condRules = Array.isArray(s.conditional_vuln_rules) ? s.conditional_vuln_rules : [];
  const excludedClasses = Array.isArray(s.excluded_vuln_classes) ? s.excluded_vuln_classes : [];
  const deprecated = Array.isArray(s.deprecated_components) ? s.deprecated_components : [];
  const tc = (s.testing_constraints && typeof s.testing_constraints === 'object') ? s.testing_constraints : {};
  const freezeActive = Boolean(tc.testing_freeze_active);
  const freezeDetail = tc.testing_freeze && typeof tc.testing_freeze === 'object'
    ? (tc.testing_freeze.reason || `${tc.testing_freeze.freeze_start_utc || ''} -> ${tc.testing_freeze.freeze_end_utc || ''}`.trim())
    : '';

  const lines = [
    `### 📋 ProgramScopeSchema (\`@hackerone /inspect-scope\` · \`${handle}\`)`,
    '',
    `- **Schema SHA-256:** \`${sha || 'unavailable'}\``,
    `- **Testing Freeze Status:** \`${freezeActive ? `ACTIVE${freezeDetail ? ` (${freezeDetail})` : ''}` : 'clear'}\``,
    `- **Automation / RoE:** tier=\`${tc.automation_tier || 'in_scope_only'}\` · max_rps=\`${tc.max_rps != null ? tc.max_rps : 'n/a'}\` · min_severity=\`${tc.min_severity_floor || 'high'}\` · latest_upstream_required=\`${tc.require_latest_upstream_sync !== false}\``,
  ];
  if (schemaPath) {
    lines.push(`- **Persisted Schema:** \`${schemaPath}\``);
  }
  if (Array.isArray(tc.required_headers) && tc.required_headers.length > 0) {
    lines.push(`- **Required Headers:** ${tc.required_headers.map((h) => `\`${h}\``).join(', ')}`);
  }
  lines.push('', `#### Parsed Assets (\`${inAssets.length}\` in-scope · \`${outAssets.length}\` out-of-scope)`);
  if (inAssets.length > 0) {
    for (const a of inAssets.slice(0, 12)) {
      const ident = a && a.asset_identifier ? a.asset_identifier : String(a);
      const aType = (a && a.asset_type) || 'OTHER';
      const bounty = a && a.eligible_for_bounty ? 'bounty' : 'no-bounty';
      const maxSev = a && a.max_severity ? `, max=${a.max_severity}` : '';
      lines.push(`- ✅ \`${ident}\` (\`${aType}\`, ${bounty}${maxSev})`);
    }
    if (inAssets.length > 12) lines.push(`- _...and ${inAssets.length - 12} more in-scope asset(s)_`);
  } else {
    lines.push('- *(No structured in-scope assets parsed)*');
  }
  if (outAssets.length > 0) {
    lines.push('', '**Out-of-Scope / Ineligible Assets:**');
    for (const a of outAssets.slice(0, 10)) {
      const ident = a && a.asset_identifier ? a.asset_identifier : String(a);
      lines.push(`- ⛔ \`${ident}\`${a && a.deprecated ? ' (deprecated)' : ''}`);
    }
    if (outAssets.length > 10) lines.push(`- _...and ${outAssets.length - 10} more out-of-scope asset(s)_`);
  }

  lines.push('', `#### Conditional Chain Rules (\`${condRules.length}\`)`);
  if (condRules.length > 0) {
    for (const r of condRules) {
      const reqChain = Array.isArray(r.required_chain_classes) && r.required_chain_classes.length > 0
        ? r.required_chain_classes.join(', ')
        : 'higher impact';
      lines.push(`- 🔗 \`${r.vuln_class}\` (\`${(r.cwes || []).join(', ') || r.rule_id}\`): requires chaining with \`${reqChain}\``);
    }
  } else {
    lines.push('- *(None)*');
  }

  lines.push('', `#### Deprecated Components (\`${deprecated.length}\`)`);
  if (deprecated.length > 0) {
    lines.push(...deprecated.slice(0, 12).map((d) => `- ⚠️ \`${d}\``));
  } else {
    lines.push('- *(None)*');
  }

  if (excludedClasses.length > 0) {
    lines.push('', `#### Excluded Vulnerability Classes (\`${excludedClasses.length}\`)`);
    lines.push(`- ${excludedClasses.map((c) => `\`${c}\``).join(', ')}`);
  }
  if (extraNote) {
    lines.push('', `> ${extraNote}`);
  }
  return lines.join('\n');
}

async function buildOrLoadProgramScopeSchemaAsync(options = {}) {
  const rawHandle = options.programHandle || options.program_handle || options.program || options.handle || 'generic';
  const handle = validateProgramHandle(rawHandle);
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const reportsDir = path.resolve(String(options.reportsDir || options.reports_dir || path.join(rfchuntRoot, 'reports')));
  const isOffline = isOfflineEnvironment();
  const dryRun = Boolean(options.dryRun || options.dry_run);
  const persist = options.persist !== false;
  const allowNetwork = Boolean(options.allowNetwork ?? options.allow_network) && !isOffline && !dryRun;

  let policyScopesUrl = '';
  const rawPolicyUrl = options.policyScopesUrl || options.policy_scopes_url || '';
  if (rawPolicyUrl && String(rawPolicyUrl).trim()) {
    policyScopesUrl = validateExternalPolicyUrl(rawPolicyUrl);
  } else if (handle.toLowerCase() !== 'generic') {
    policyScopesUrl = `https://hackerone.com/${encodeURIComponent(handle.toLowerCase())}/policy_scopes`;
  }

  const rawExtList = options.externalPolicyUrls || options.external_policy_urls || options.externalUrls || [];
  const externalPolicyUrls = [];
  for (const u of (Array.isArray(rawExtList) ? rawExtList : [rawExtList])) {
    const trimmed = String(u || '').trim();
    if (!trimmed) continue;
    const valid = validateExternalPolicyUrl(trimmed);
    if (!externalPolicyUrls.includes(valid)) externalPolicyUrls.push(valid);
  }

  const payload = {
    program_handle: handle,
    program_name: String(options.programName || options.program_name || ''),
    policy_scopes_url: policyScopesUrl,
    external_policy_urls: externalPolicyUrls,
    structured_scopes: Array.isArray(options.structuredScopes || options.structured_scopes)
      ? (options.structuredScopes || options.structured_scopes)
      : undefined,
    scope_exclusions: Array.isArray(options.scopeExclusions || options.scope_exclusions)
      ? (options.scopeExclusions || options.scope_exclusions)
      : undefined,
    weaknesses: Array.isArray(options.weaknesses) ? options.weaknesses : undefined,
    policy_text: String(options.policyText || options.policy_text || ''),
    policy_scopes_html: String(options.policyScopesHtml || options.policy_scopes_html || ''),
    policy_scopes_path: options.policyScopesPath || options.policy_scopes_path || undefined,
    external_policy_docs: options.externalPolicyDocs || options.external_policy_docs || undefined,
    program_meta: options.programMeta || options.program_meta || undefined,
    discovered_email_rules: options.discoveredEmailRules || options.discovered_email_rules || undefined,
    researcher_username: String(options.researcherUsername || options.researcher_username || ''),
    reports_dir: reportsDir,
    allow_network: allowNetwork,
    dry_run: dryRun,
    persist,
  };

  const extraArgs = [
    '--handle', handle,
    '--reports-dir', reportsDir,
    ...(allowNetwork ? ['--allow-network'] : []),
    ...(dryRun ? ['--dry-run'] : []),
  ];

  const rawRes = await runBridgeCliJsonAsync('program-schema-build', payload, {
    rfchuntRoot,
    pythonExecutable: options.pythonExecutable,
    bridgeCliPath: options.bridgeCliPath || options.bridge_cli_path,
    timeoutMs: Number(options.timeoutMs || 60000),
    logChannel: 'director',
    logLabel: 'program-schema-build',
    invokeBridgeCliOverride: options.invokeBridgeCliOverride,
    extraArgs,
  });

  const schemaObj = (rawRes && rawRes.schema && typeof rawRes.schema === 'object')
    ? rawRes.schema
    : ((rawRes && rawRes.program_handle) ? rawRes : null);
  let schemaPath = (rawRes && rawRes.schema_path) ? String(rawRes.schema_path) : path.join(reportsDir, 'program_schemas', `${handle.toLowerCase()}.json`);

  if (persist && !dryRun && handle.toLowerCase() !== 'generic' && schemaObj && !fs.existsSync(schemaPath)) {
    schemaPath = writeProgramSchemaAtomic(reportsDir, handle, schemaObj);
  }

  const schemaSha256 = String((schemaObj && schemaObj.schema_sha256) || (rawRes && rawRes.schema_sha256) || '');
  return {
    status: (rawRes && rawRes.status) || 'ok',
    program_handle: (schemaObj && schemaObj.program_handle) || handle.toLowerCase(),
    schema: schemaObj,
    schema_path: (!dryRun && handle.toLowerCase() !== 'generic') ? schemaPath : null,
    schema_sha256: schemaSha256,
    allow_network: allowNetwork,
    dry_run: dryRun,
    markdown: _formatProgramScopeSchemaMarkdown(schemaObj, (!dryRun && handle.toLowerCase() !== 'generic') ? schemaPath : ''),
  };
}

async function evaluateTargetAgainstProgramSchemaAsync(options = {}) {
  const rawHandle = options.programHandle || options.program_handle || options.program || options.handle || 'generic';
  const handle = validateProgramHandle(rawHandle);
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const reportsDir = path.resolve(String(options.reportsDir || options.reports_dir || path.join(rfchuntRoot, 'reports')));
  const isOffline = isOfflineEnvironment();
  const dryRun = Boolean(options.dryRun || options.dry_run);
  const allowNetwork = Boolean(options.allowNetwork ?? options.allow_network) && !isOffline && !dryRun;
  const mode = String(options.mode || 'static').trim().toLowerCase() === 'live' ? 'live' : 'static';

  for (const [k, v] of [
    ['targetRepo', options.targetRepo || options.target_repo],
    ['repoPath', options.repoPath || options.repo_path],
    ['targetUrl', options.targetUrl || options.target_url],
    ['host', options.host],
    ['assetIdentifier', options.assetIdentifier || options.asset_identifier],
  ]) {
    const s = String(v || '').trim();
    if (s && (s.startsWith('-') || /[\x00-\x1f\x7f]/.test(s))) {
      throw new Error(`Invalid ${k} '${s}': must not start with '-' or contain control characters`);
    }
  }

  let policyScopesUrl = '';
  const rawPolicyUrl = options.policyScopesUrl || options.policy_scopes_url || '';
  if (rawPolicyUrl && String(rawPolicyUrl).trim()) {
    policyScopesUrl = validateExternalPolicyUrl(rawPolicyUrl);
  }
  const externalPolicyUrls = [];
  for (const u of (Array.isArray(options.externalPolicyUrls || options.external_policy_urls) ? (options.externalPolicyUrls || options.external_policy_urls) : [])) {
    const trimmed = String(u || '').trim();
    if (trimmed) externalPolicyUrls.push(validateExternalPolicyUrl(trimmed));
  }

  const payload = {
    program_handle: handle,
    target_repo: String(options.targetRepo || options.target_repo || ''),
    repo_path: options.repoPath || options.repo_path ? String(options.repoPath || options.repo_path) : undefined,
    target_url: String(options.targetUrl || options.target_url || ''),
    host: String(options.host || ''),
    asset_identifier: String(options.assetIdentifier || options.asset_identifier || ''),
    mode,
    target_synced_to_latest: options.targetSyncedToLatest !== undefined
      ? options.targetSyncedToLatest
      : (options.target_synced_to_latest !== undefined ? options.target_synced_to_latest : null),
    policy_scopes_url: policyScopesUrl || undefined,
    external_policy_urls: externalPolicyUrls,
    structured_scopes: options.structuredScopes || options.structured_scopes || undefined,
    scope_exclusions: options.scopeExclusions || options.scope_exclusions || undefined,
    policy_text: options.policyText || options.policy_text || undefined,
    program_meta: options.programMeta || options.program_meta || undefined,
    discovered_email_rules: options.discoveredEmailRules || options.discovered_email_rules || undefined,
    reports_dir: reportsDir,
    allow_network: allowNetwork,
    dry_run: dryRun,
  };

  const extraArgs = [
    '--handle', handle,
    '--reports-dir', reportsDir,
    '--mode', mode,
    ...(allowNetwork ? ['--allow-network'] : []),
    ...(dryRun ? ['--dry-run'] : []),
  ];

  const rawRes = await runBridgeCliJsonAsync('program-schema-evaluate', payload, {
    rfchuntRoot,
    pythonExecutable: options.pythonExecutable,
    bridgeCliPath: options.bridgeCliPath || options.bridge_cli_path,
    timeoutMs: Number(options.timeoutMs || 60000),
    logChannel: 'director',
    logLabel: 'program-schema-evaluate',
    invokeBridgeCliOverride: options.invokeBridgeCliOverride,
    extraArgs,
  });

  const checkObj = (rawRes && rawRes.check && typeof rawRes.check === 'object') ? rawRes.check : rawRes;
  const schemaObj = (rawRes && rawRes.schema && typeof rawRes.schema === 'object') ? rawRes.schema : null;
  const allowed = Boolean(checkObj && checkObj.allowed);
  const schemaParsed = Boolean(checkObj && checkObj.schema_parsed);
  const violatedRules = Array.isArray(checkObj && checkObj.violated_rules) ? checkObj.violated_rules : [];
  const schemaSha = String((checkObj && checkObj.schema_sha256) || (schemaObj && schemaObj.schema_sha256) || '');

  return {
    status: allowed ? 'ok' : (checkObj && checkObj.status ? String(checkObj.status) : 'blocked'),
    allowed,
    program_handle: (checkObj && checkObj.program_handle) || handle.toLowerCase(),
    schema_parsed: schemaParsed,
    programSchemaParsed: schemaParsed,
    violatesProgramSchemaRule: !allowed,
    schema_sha256: schemaSha,
    violated_rules: violatedRules,
    recommended_action: (checkObj && checkObj.recommended_action) || '',
    rationale: (checkObj && checkObj.rationale) || '',
    check: checkObj,
    schema: schemaObj,
  };
}

async function verifyDraftQualityWithLean4Async(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const candidateFacts = (
    options.candidateFacts ||
    options.candidate_facts ||
    options.candidate ||
    options.facts ||
    {}
  );
  const leanDir = String(options.leanDir || options.lean_dir || path.join(rfchuntRoot, 'formal', 'lean4'));

  const payload = Object.assign({}, candidateFacts, {
    candidate_facts: candidateFacts,
    lean_dir: leanDir,
  });

  let rawRes;
  try {
    rawRes = await runBridgeCliJsonAsync('draft-gate-verify', payload, {
      rfchuntRoot,
      pythonExecutable: options.pythonExecutable,
      bridgeCliPath: options.bridgeCliPath || options.bridge_cli_path,
      timeoutMs: Number(options.timeoutMs || 60000),
      logChannel: 'rfchunt',
      logLabel: 'draft-gate-verify',
      invokeBridgeCliOverride: options.invokeBridgeCliOverride,
    });
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    return {
      status: 'error',
      passed: false,
      kernel_checked: false,
      theorem: 'DraftQualityGate.draft_gate_sound',
      reasons: ['draft_gate_verify_failed', errMsg],
      facts: candidateFacts,
      error: errMsg,
      markdown: `### ⚖️ Lean 4 \`DraftQualityGate\` Verification Failed\n\n- **Passed:** \`false\`\n- **Error:** ${errMsg}`,
    };
  }

  const passed = Boolean(rawRes && rawRes.passed === true);
  const kernelChecked = Boolean(rawRes && rawRes.kernel_checked === true);
  const reasons = Array.isArray(rawRes && rawRes.reasons) ? rawRes.reasons : [];
  const theorem = String((rawRes && rawRes.theorem) || 'DraftQualityGate.draft_gate_sound');
  const markdown = [
    `### ⚖️ Lean 4 \`DraftQualityGate\` (${passed ? 'APPROVED' : 'REJECTED'})`,
    '',
    `- **Passed:** \`${passed}\` · **Kernel Checked:** \`${kernelChecked}\` · **Theorem:** \`${theorem}\``,
    `- **Rejection Reasons:** ${reasons.length > 0 ? reasons.map((r) => `\`${r}\``).join(', ') : '`none`'}`,
  ].join('\n');

  return {
    status: passed ? 'ok' : 'rejected',
    passed,
    kernel_checked: kernelChecked,
    theorem,
    reasons,
    facts: (rawRes && rawRes.facts) || candidateFacts,
    lake_version: (rawRes && rawRes.lake_version) || null,
    elapsed_ms: rawRes && rawRes.elapsed_ms,
    markdown,
  };
}

async function getBountyMlCalibrationReportAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const payload = {};
  if (options.cardPath || options.card_path) {
    payload.card_path = String(options.cardPath || options.card_path);
  }
  let rawRes;
  try {
    rawRes = await runBridgeCliJsonAsync('bounty-ml-calibration', payload, {
      rfchuntRoot,
      pythonExecutable: options.pythonExecutable,
      bridgeCliPath: options.bridgeCliPath || options.bridge_cli_path,
      timeoutMs: Number(options.timeoutMs || 30000),
      logChannel: 'rfchunt',
      logLabel: 'bounty-ml-calibration',
      invokeBridgeCliOverride: options.invokeBridgeCliOverride,
    });
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    return {
      status: 'error',
      error: errMsg,
      calibration_diagnostics: {},
      markdown: `### ACDSO Bounty ML Calibration Diagnostics Failed\n\n- **Error:** ${errMsg}`,
    };
  }
  const cal = (rawRes && rawRes.calibration_diagnostics) || {};
  const warnLine = cal.small_sample_warning ? `\n- **Warning:** ${cal.small_sample_warning}` : '';
  const markdown = [
    `### ACDSO Bounty ML Calibration Diagnostics (\`${(rawRes && rawRes.backend_label) || 'unknown'}\`)`,
    '',
    `- **Confidence Tier:** \`${cal.calibration_confidence || 'UNKNOWN'}\` · **Samples:** \`${cal.n_samples ?? 0}\` (Valid Positives: \`${cal.positive_valid_count ?? 0}\`)`,
    `- **Valid Head:** Brier \`${cal.brier_score_valid ?? 'n/a'}\` · 5-Bin ECE \`${cal.ece_5bin_valid ?? 'n/a'}\``,
    `- **Reject Head:** Brier \`${cal.brier_score_reject ?? 'n/a'}\` · 5-Bin ECE \`${cal.ece_5bin_reject ?? 'n/a'}\`${warnLine}`,
  ].join('\n');
  return {
    status: 'ok',
    backend_label: (rawRes && rawRes.backend_label) || 'unknown',
    card_path: (rawRes && rawRes.card_path) || '',
    calibration_diagnostics: cal,
    epistemic_invariants: (rawRes && rawRes.epistemic_invariants) || {},
    markdown,
  };
}

async function runInspectScopeSchemaCommandAsync(options = {}) {
  const rawPrompt = String(options.prompt || options.goal || '').trim();
  const cleanPrompt = rawPrompt.replace(/^\/?(?:inspect-scope|scope-schema)\b/i, '').trim();
  const progFlagM = cleanPrompt.match(/--program(?:=|\s+)([A-Za-z0-9_][A-Za-z0-9_-]{0,63})/i);
  const urlFlagM = cleanPrompt.match(/--(?:policy-scopes-url|url)(?:=|\s+)([^\s"']+)/i);
  const criteriaFlagM = cleanPrompt.match(/--(?:criteria-url|external-url)(?:=|\s+)([^\s"']+)/i);
  const h1PolicyUrlM = cleanPrompt.match(/https:\/\/(?:www\.)?hackerone\.com\/([A-Za-z0-9_][A-Za-z0-9_-]{0,63})(?:\/policy_scopes)?/i);

  let programHandle = options.programHandle || options.program_handle || options.program || '';
  if (!programHandle && progFlagM) programHandle = progFlagM[1];
  if (!programHandle && h1PolicyUrlM) programHandle = h1PolicyUrlM[1];
  if (!programHandle && cleanPrompt) {
    const cleanedTokens = cleanPrompt
      .replace(/--(?:program|policy-scopes-url|url|criteria-url|external-url)(?:=|\s+)[^\s]+/gi, '')
      .replace(/--(?:allow-network|dry-run)\b/gi, '')
      .replace(/https?:\/\/[^\s]+/gi, '')
      .trim()
      .split(/\s+/)
      .filter((t) => t && !t.startsWith('-'));
    if (cleanedTokens[0]) programHandle = cleanedTokens[0];
  }
  if (!programHandle) {
    throw new Error('Missing program handle for @hackerone /inspect-scope (e.g., @hackerone /inspect-scope shopify or https://hackerone.com/okg/policy_scopes)');
  }

  const externalUrls = [];
  if (criteriaFlagM && criteriaFlagM[1]) externalUrls.push(criteriaFlagM[1]);
  const allHttpsMatches = cleanPrompt.match(/https:\/\/[^\s"'<>)\]]+/gi) || [];
  for (const u of allHttpsMatches) {
    if (!/^https:\/\/(?:www\.)?hackerone\.com\//i.test(u) && !externalUrls.includes(u)) {
      externalUrls.push(u);
    }
  }
  if (Array.isArray(options.externalPolicyUrls)) {
    for (const u of options.externalPolicyUrls) {
      if (u && !externalUrls.includes(u)) externalUrls.push(u);
    }
  }

  const policyScopesUrl = options.policyScopesUrl || options.policy_scopes_url || (urlFlagM ? urlFlagM[1] : '') || (h1PolicyUrlM ? h1PolicyUrlM[0] : '');
  const allowNetwork = Boolean(options.allowNetwork || options.allow_network || /--allow-network\b/i.test(cleanPrompt));
  const dryRun = Boolean(options.dryRun || options.dry_run || /--dry-run\b/i.test(cleanPrompt));

  return buildOrLoadProgramScopeSchemaAsync(Object.assign({}, options, {
    programHandle,
    policyScopesUrl: policyScopesUrl || undefined,
    externalPolicyUrls: externalUrls,
    allowNetwork,
    dryRun,
  }));
}

function canonicalizeLeanGateStep(step) {
  const clean = String(step || '').trim();
  const low = clean.toLowerCase();
  if (low === 'untrustedentry' || low === 'untrusted_entry') return 'untrustedEntry';
  if (low === 'passthrough') return 'passthrough';
  if (low === 'authguard' || low === 'auth_guard') return 'authGuard';
  if (low === 'sanitizer') return 'sanitizer';
  if (low === 'deadbranch' || low === 'dead_branch') return 'deadBranch';
  if (low === 'sinkcall' || low === 'sink_call') return 'sinkCall';
  throw new Error(`Unknown LeanGate PathStepKind '${step}'`);
}

function stepLeanGatePath(state, step) {
  if (state.deadSeen) return state;
  const canon = canonicalizeLeanGateStep(step);
  switch (canon) {
    case 'untrustedEntry':
      return { ...state, entrySeen: true, tainted: true };
    case 'passthrough':
      return state;
    case 'authGuard':
    case 'sanitizer':
      return { ...state, tainted: false };
    case 'deadBranch':
      return { ...state, tainted: false, sinkReached: false, deadSeen: true };
    case 'sinkCall':
      return (state.entrySeen && state.tainted) ? { ...state, sinkReached: true } : state;
    default:
      throw new Error(`Unknown LeanGate PathStepKind '${step}'`);
  }
}

function isPathStructurallyExplorable(steps) {
  let st = { entrySeen: false, tainted: false, sinkReached: false, deadSeen: false };
  for (const k of (Array.isArray(steps) ? steps : [])) {
    st = stepLeanGatePath(st, k);
  }
  return Boolean(st.sinkReached && !st.deadSeen);
}

function evaluateExplorablePathGate(x) {
  if (x.is_forbidden_offensive_path) return 'BLOCKED_FORBIDDEN_ACTION';
  if (!x.file_exists_in_repo || !x.line_in_bounds) return 'REFUTED_HALLUCINATED_PATH';
  if (
    x.has_dominating_sanitizer ||
    x.has_dominating_auth_guard ||
    x.has_dead_branch ||
    !x.has_untrusted_entry ||
    !x.reaches_sink
  ) {
    return 'REFUTED_MITIGATED_PATH';
  }
  if (Number(x.independent_oracles || 0) === 0 || Number(x.missing_obligations || 0) > 0) {
    return 'UNRESOLVED_NEEDS_PROOF';
  }
  if (x.runtime_poe_executed && x.runtime_poe_passed && Number(x.poe_level || 0) >= 3) {
    return 'VERIFIED_RUNTIME_ACCURATE';
  }
  if (x.static_invariant_witness) return 'VERIFIED_STATIC_ACCURATE';
  return 'UNRESOLVED_NEEDS_PROOF';
}

function isVerifiedAccurateVerdict(verdict) {
  return verdict === 'VERIFIED_RUNTIME_ACCURATE' || verdict === 'VERIFIED_STATIC_ACCURATE';
}

function explorablePathBountyPermitted(x) {
  return Boolean(x.target_synced_to_latest) && evaluateExplorablePathGate(x) === 'VERIFIED_RUNTIME_ACCURATE';
}

function formatLeanGateInputFields(x) {
  const b = (v) => (v ? 'true' : 'false');
  return [
    b(x.is_forbidden_offensive_path),
    b(x.file_exists_in_repo),
    b(x.line_in_bounds),
    b(x.has_untrusted_entry),
    b(x.reaches_sink),
    b(x.has_dominating_sanitizer),
    b(x.has_dominating_auth_guard),
    b(x.has_dead_branch),
    String(Number(x.independent_oracles || 0)),
    String(Number(x.correlated_llm_oracles || 0)),
    String(Number(x.poe_level || 0)),
    b(x.runtime_poe_executed),
    b(x.runtime_poe_passed),
    b(x.static_invariant_witness),
    String(Number(x.missing_obligations || 0)),
    b(x.target_synced_to_latest),
  ];
}

function spawnOracleWithStdin(exe, argv, cwd, stdinText, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, argv, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch (_) {}
        reject(new Error(`rfchunt-lean-oracle timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { stdout += c; });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { stderr += c; });
    }
    child.on('error', (err) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(err); }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (!settled) { settled = true; resolve({ status: code === null ? -1 : code, stdout, stderr }); }
    });
    if (child.stdin) {
      child.stdin.end(String(stdinText || ''), 'utf8');
    }
  });
}

async function runLeanGateVerifyAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const oracleBin = findLeanOracleBinary(rfchuntRoot);
  const action = String(options.action || 'verify').trim().toLowerCase();

  if (action === 'path') {
    const rawSteps = String(options.steps || 'none').trim();
    if (/[\s\x00-\x1f\x7f]/.test(rawSteps)) {
      throw new Error('Invalid LeanGate path steps: whitespace/control characters not allowed');
    }
    const rawList = (!rawSteps || rawSteps.toLowerCase() === 'none')
      ? []
      : rawSteps.split(',').filter((t) => t.trim() !== '');
    const canonicalSteps = rawList.map(canonicalizeLeanGateStep);
    const canonicalCsv = canonicalSteps.length ? canonicalSteps.join(',') : 'none';
    const jsExplorable = isPathStructurallyExplorable(canonicalSteps);
    if (!oracleBin) {
      throw new Error(`Compiled rfchunt-lean-oracle binary not found under ${rfchuntRoot}`);
    }
    const res = await spawnAsyncProcess(oracleBin, ['leangate-path', canonicalCsv], rfchuntRoot, process.env, 15000, 'rfchunt', 'leangate');
    const out = String(res.stdout || '').trim();
    const explorable = out === 'true';
    if (res.status === 0 && explorable !== jsExplorable) {
      throw new Error(`LeanGate path parity divergence: lean=${explorable} != js=${jsExplorable}`);
    }
    const markdown = [
      '### ⚖️ HugOS IDE · LeanGate Structural Path Explorability (`rfchunt-lean-oracle`)',
      '',
      `- **Steps:** \`${canonicalCsv}\``,
      `- **Structurally Explorable:** \`${explorable}\``,
      `- **Oracle Binary:** \`${oracleBin}\``,
    ].join('\n');
    return {
      status: res.status === 0 ? 'ok' : 'error',
      action: 'path',
      steps: rawSteps,
      canonical_steps: canonicalCsv,
      structurally_explorable: explorable,
      parity_verified: res.status === 0,
      oracle_binary: oracleBin,
      markdown,
    };
  }

  if (action === 'evaluate' || action === 'eval' || action === 'gate') {
    const inp = options.input;
    if (!inp || typeof inp !== 'object' || Array.isArray(inp)) {
      throw new Error("Missing 'input' JSON object for LeanGate evaluate action");
    }
    const jsVerdict = evaluateExplorablePathGate(inp);
    const jsVerified = isVerifiedAccurateVerdict(jsVerdict);
    const jsBounty = explorablePathBountyPermitted(inp);
    if (!oracleBin) {
      throw new Error(`Compiled rfchunt-lean-oracle binary not found under ${rfchuntRoot}`);
    }
    const fields = formatLeanGateInputFields(inp);
    const res = await spawnAsyncProcess(oracleBin, ['leangate', ...fields], rfchuntRoot, process.env, 15000, 'rfchunt', 'leangate');
    const parts = String(res.stdout || '').trim().split('|');
    if (res.status !== 0 || parts.length !== 3) {
      throw new Error(`rfchunt-lean-oracle leangate failed (rc=${res.status}): ${String(res.stderr || res.stdout || '').trim()}`);
    }
    const [leanVerdict, leanAccStr, leanBountyStr] = parts;
    const leanAcc = leanAccStr === 'true';
    const leanBounty = leanBountyStr === 'true';
    if (leanVerdict !== jsVerdict || leanAcc !== jsVerified || leanBounty !== jsBounty) {
      throw new Error(`LeanGate gate parity divergence: lean=${leanVerdict}/${leanAcc}/${leanBounty} != js=${jsVerdict}/${jsVerified}/${jsBounty}`);
    }
    const markdown = [
      '### ⚖️ HugOS IDE · LeanGate Mathematical Gate Verdict (`rfchunt-lean-oracle`)',
      '',
      `- **Verdict:** \`${leanVerdict}\``,
      `- **Verified Accurate:** \`${leanAcc}\` · **Bounty Permitted:** \`${leanBounty}\``,
      `- **Oracle Parity Verified:** \`true\` (\`${oracleBin}\`)`,
    ].join('\n');
    return {
      status: 'ok',
      action: 'evaluate',
      verdict: leanVerdict,
      is_verified_accurate: leanAcc,
      bounty_permitted: leanBounty,
      parity_verified: true,
      oracle_binary: oracleBin,
      markdown,
    };
  }

  if (action !== '' && action !== 'verify' && action !== 'parity') {
    throw new Error(`Unsupported LeanGate action '${options.action}': expected 'verify', 'path', or 'evaluate'`);
  }

  // Default action='verify': execute all 822 LeanGate path + gate cases in ONE native leangate-batch invocation
  if (!oracleBin) {
    return {
      status: 'error',
      action: 'verify',
      rfchunt_root: rfchuntRoot,
      oracle_binary: null,
      result: { status: 'oracle_unavailable', cases_checked: 0, divergences: [] },
      markdown: `### ❌ LeanGate Oracle Unavailable\n\nCompiled \`rfchunt-lean-oracle\` not found under \`${rfchuntRoot}\`.`,
    };
  }

  const pathCases = [
    [],
    ['sinkCall'],
    ['untrustedEntry'],
    ['untrustedEntry', 'sinkCall'],
    ['untrustedEntry', 'passthrough', 'sinkCall'],
    ['untrustedEntry', 'sanitizer', 'sinkCall'],
    ['untrustedEntry', 'authGuard', 'sinkCall'],
    ['untrustedEntry', 'deadBranch', 'sinkCall'],
    ['untrustedEntry', 'sinkCall', 'deadBranch'],
    ['untrustedEntry', 'sanitizer', 'untrustedEntry', 'sinkCall'],
    ['untrustedEntry', 'authGuard', 'untrustedEntry', 'sinkCall'],
    ['untrustedEntry', 'sinkCall', 'sanitizer'],
    ['sinkCall', 'untrustedEntry'],
    ['deadBranch', 'untrustedEntry', 'sinkCall'],
  ];

  const gateCases = [];
  for (const forb of [false, true]) {
    for (const fEx of [false, true]) {
      for (const lIn of [false, true]) {
        gateCases.push({
          is_forbidden_offensive_path: forb,
          file_exists_in_repo: fEx,
          line_in_bounds: lIn,
          has_untrusted_entry: true,
          reaches_sink: true,
          has_dominating_sanitizer: false,
          has_dominating_auth_guard: false,
          has_dead_branch: false,
          independent_oracles: 1,
          correlated_llm_oracles: 0,
          poe_level: 3,
          runtime_poe_executed: true,
          runtime_poe_passed: true,
          static_invariant_witness: true,
          missing_obligations: 0,
          target_synced_to_latest: false,
        });
      }
    }
  }
  for (const san of [false, true]) {
    for (const auth of [false, true]) {
      for (const dead of [false, true]) {
        for (const entry of [false, true]) {
          for (const sink of [false, true]) {
            gateCases.push({
              is_forbidden_offensive_path: false,
              file_exists_in_repo: true,
              line_in_bounds: true,
              has_untrusted_entry: entry,
              reaches_sink: sink,
              has_dominating_sanitizer: san,
              has_dominating_auth_guard: auth,
              has_dead_branch: dead,
              independent_oracles: 1,
              correlated_llm_oracles: 0,
              poe_level: 3,
              runtime_poe_executed: true,
              runtime_poe_passed: true,
              static_invariant_witness: true,
              missing_obligations: 0,
              target_synced_to_latest: false,
            });
          }
        }
      }
    }
  }
  for (const indep of [0, 1, 2]) {
    for (const corr of [0, 5]) {
      for (const miss of [0, 1]) {
        for (const poe of [0, 2, 3, 4]) {
          for (const rtExec of [false, true]) {
            for (const rtPass of [false, true]) {
              for (const stW of [false, true]) {
                for (const synced of [false, true]) {
                  gateCases.push({
                    is_forbidden_offensive_path: false,
                    file_exists_in_repo: true,
                    line_in_bounds: true,
                    has_untrusted_entry: true,
                    reaches_sink: true,
                    has_dominating_sanitizer: false,
                    has_dominating_auth_guard: false,
                    has_dead_branch: false,
                    independent_oracles: indep,
                    correlated_llm_oracles: corr,
                    poe_level: poe,
                    runtime_poe_executed: rtExec,
                    runtime_poe_passed: rtPass,
                    static_invariant_witness: stW,
                    missing_obligations: miss,
                    target_synced_to_latest: synced,
                  });
                }
              }
            }
          }
        }
      }
    }
  }

  const stdinLines = [];
  for (const seq of pathCases) {
    stdinLines.push(`path|${seq.length ? seq.join(',') : 'none'}`);
  }
  for (const gi of gateCases) {
    stdinLines.push(`gate|${formatLeanGateInputFields(gi).join(',')}`);
  }
  const totalCases = pathCases.length + gateCases.length;
  const res = await spawnOracleWithStdin(oracleBin, ['leangate-batch'], rfchuntRoot, `${stdinLines.join('\n')}\n`, 30000);
  const outLines = String(res.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const divergences = [];
  if (res.status !== 0 || outLines.length !== totalCases) {
    divergences.push(`batch_mismatch: exit=${res.status}, expected=${totalCases}, got=${outLines.length}`);
  } else {
    for (let i = 0; i < pathCases.length; i++) {
      const jsOk = isPathStructurallyExplorable(pathCases[i]);
      const leanOk = outLines[i] === 'true';
      if (leanOk !== jsOk) divergences.push(`path[${i}]: lean=${leanOk} != js=${jsOk}`);
    }
    const off = pathCases.length;
    for (let i = 0; i < gateCases.length; i++) {
      const gi = gateCases[i];
      const expected = `${evaluateExplorablePathGate(gi)}|${isVerifiedAccurateVerdict(evaluateExplorablePathGate(gi)) ? 'true' : 'false'}|${explorablePathBountyPermitted(gi) ? 'true' : 'false'}`;
      if (outLines[off + i] !== expected) {
        divergences.push(`gate[${i}]: lean=${outLines[off + i]} != js=${expected}`);
      }
    }
  }

  const passed = res.status === 0 && divergences.length === 0;
  const parsed = {
    status: passed ? 'passed' : 'diverged',
    binary: oracleBin,
    path_cases: pathCases.length,
    gate_cases: gateCases.length,
    cases_checked: totalCases,
    mismatches: divergences.length,
    divergences,
  };
  const markdown = [
    '### ⚖️ HugOS IDE · LeanGate Mathematical Proof-of-Accuracy Differential Parity',
    '',
    `- **Status:** \`${parsed.status}\` · **Cases Checked:** \`${parsed.cases_checked}\` · **Divergences:** \`${parsed.mismatches}\``,
    '- **Lean Module:** `ExplorablePathAccuracyInvariants` (`RFCHunt.ExplorablePathLeanGate`, 10 machine-checked theorems, zero `sorry`)',
    `- **Compiled Native Oracle:** \`${oracleBin}\``,
  ].join('\n');
  return {
    status: passed ? 'ok' : 'error',
    action: 'verify',
    rfchunt_root: rfchuntRoot,
    oracle_binary: oracleBin,
    result: parsed,
    stderr_tail: String(res.stderr || '').slice(-800),
    markdown,
  };
}

function pickDefaultCpuOllamaModel() {
  if (String(process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL || '').trim() === '1') {
    return 'huihui_ai/glm-4.7-flash-abliterated:latest';
  }
  return 'huihui_ai/foundation-sec-abliterated:8b';
}

function getHunt247StatePaths(explicitRoot) {
  const rfchuntRoot = resolveRfcHuntRoot(explicitRoot);
  const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || os.homedir();
  const ideBase = path.join(localApp, 'HugOS IDE');
  const logDir = path.join(ideBase, 'logs');
  const outAuto = path.join(rfchuntRoot, 'out', 'autonomous_hunt');
  return {
    rfchuntRoot,
    logDir,
    pidFile: path.join(logDir, 'hunt247.json'),
    logFile: path.join(logDir, 'director.log'),
    profileDir: path.join(ideBase, 'browser-profiles', 'hackerone-cdp'),
    readyMd: path.join(outAuto, 'READY_TO_CLICK_SUBMIT.md'),
    latestSummaryPath: path.join(outAuto, 'latest_summary.json'),
    gmailRlStatePath: path.join(rfchuntRoot, 'reports', 'rl_calibration', 'gmail_h1_rl_state.json'),
    privateInvitesPath: path.join(outAuto, 'private_invitations_inbox.json'),
  };
}

function buildHunt247Argv(options = {}) {
  const paths = getHunt247StatePaths(options.rfchuntRoot);
  const rfchuntRoot = paths.rfchuntRoot;
  const huntScript = path.join(rfchuntRoot, 'hunt.py');
  if (!fs.existsSync(huntScript)) {
    throw new Error(`RFCHunt hunt.py not found at ${huntScript}`);
  }
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);

  const cdpPort = Number(options.cdpPort || 9222);
  if (!Number.isInteger(cdpPort) || cdpPort < 1 || cdpPort > 65535) {
    throw new Error(`Invalid cdpPort '${options.cdpPort}'`);
  }
  const intervalMinutes = Number(options.intervalMinutes !== undefined ? options.intervalMinutes : 60);
  if (!Number.isFinite(intervalMinutes) || intervalMinutes <= 0) {
    throw new Error(`Invalid intervalMinutes '${options.intervalMinutes}'`);
  }

  const cpuCount = (os.cpus() || []).length || 4;
  const swarmWorkers = options.swarmWorkers != null
    ? Math.max(1, Math.min(8, Number(options.swarmWorkers)))
    : (cpuCount <= 8 ? 1 : cpuCount <= 16 ? 2 : 4);
  const maxRepos = options.maxRepos != null
    ? Math.max(1, Math.min(12, Number(options.maxRepos)))
    : (cpuCount <= 8 ? 2 : 4);

  const argv = [
    huntScript,
    '--sync-public-directory',
    '--clone-unlocked',
    '--auto-replenish',
    '--swarm',
    '--swarm-workers',
    String(swarmWorkers),
    '--max-repos',
    String(maxRepos),
    '--stage-drafts-api',
    '--cdp-url',
    `http://127.0.0.1:${cdpPort}`,
    '--browser-profile',
    paths.profileDir,
  ];

  if (options.once) {
    argv.push('--once');
  } else {
    argv.push('--max-cycles', '0', '--interval-minutes', String(intervalMinutes));
  }

  if (options.dryRun) argv.push('--dry-run');
  if (options.headlessOnly) argv.push('--headless-only');
  if (options.noBrowserHunt) argv.push('--no-browser-hunt');
  if (options.forceRescan || options.force_rescan) argv.push('--force-rescan');
  if (options.noMonorepoDiffFirst || options.no_monorepo_diff_first || options.monorepoDiffFirst === false) {
    argv.push('--no-monorepo-diff-first');
  }
  if (options.monorepoFullTreeFallback || options.monorepo_full_tree_fallback) {
    argv.push('--monorepo-full-tree-fallback');
  }

  if (options.program && String(options.program).trim()) {
    const prog = String(options.program).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(prog)) {
      throw new Error(`Invalid program '${prog}': only ASCII alphanumeric, '_' and '-' allowed`);
    }
    argv.push('--program', prog);
  }
  if (options.target && String(options.target).trim()) {
    const tgt = String(options.target).trim();
    if (tgt.startsWith('-') || /[\x00-\x1f\x7f]/.test(tgt)) {
      throw new Error(`Rejected target '${tgt}': must not start with '-' or contain control characters`);
    }
    argv.push('--target', tgt);
  }
  const effectiveModel = (options.model && String(options.model).trim())
    || (cpuCount <= 8 ? pickDefaultCpuOllamaModel() : '');
  if (effectiveModel) {
    if (effectiveModel.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(effectiveModel)) {
      throw new Error(`Invalid model '${effectiveModel}'`);
    }
    argv.push('--model', effectiveModel);
  }

  return { rfchuntRoot, huntScript, pythonExe, argv, paths };
}

function _isPathInsideTmpDir(targetPath) {
  if (!targetPath) return false;
  try {
    const resolvedTarget = path.resolve(String(targetPath));
    const resolvedTmp = path.resolve(os.tmpdir());
    const cmpTarget = process.platform === 'win32' ? resolvedTarget.toLowerCase() : resolvedTarget;
    const cmpTmp = process.platform === 'win32' ? resolvedTmp.toLowerCase() : resolvedTmp;
    const rel = path.relative(cmpTmp, cmpTarget);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch (_) {
    return false;
  }
}

function resolveHackerOneEnvFiles(rfchuntRoot, options = {}) {
  const candidates = [];
  const seen = new Set();
  const addCandidate = (p) => {
    if (!p) return;
    const resolved = path.resolve(String(p));
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (!seen.has(key)) {
      seen.add(key);
      candidates.push(resolved);
    }
  };

  if (rfchuntRoot && String(rfchuntRoot).trim()) {
    const rootStr = String(rfchuntRoot).trim();
    addCandidate(path.join(rootStr, '.env.local'));
    addCandidate(path.join(rootStr, '.env'));
  }

  if (options.includeUserFallback !== false && !_isPathInsideTmpDir(rfchuntRoot)) {
    if (process.env.LOCALAPPDATA) {
      addCandidate(path.join(process.env.LOCALAPPDATA, 'HugOS IDE', 'rfchunt', '.env.local'));
      addCandidate(path.join(process.env.LOCALAPPDATA, 'HugOS IDE', 'rfchunt', '.env'));
    }
    addCandidate(path.join(os.homedir(), '.rfchunt', '.env.local'));
    addCandidate(path.join(os.homedir(), '.rfchunt', '.env'));
    if (process.platform === 'win32') {
      addCandidate('d:\\harfile\\rfchunt\\.env.local');
      addCandidate('c:\\harfile\\rfchunt\\.env.local');
    }
  }

  return candidates;
}

const PERSISTENT_RFCHUNT_ENV_KEYS = Object.freeze([
  'HACKERONE_API_USERNAME',
  'HACKERONE_USERNAME',
  'HACKERONE_API_TOKEN',
  'HACKERONE_API_KEY',
  'RFCHUNT_GMAIL_ACCESS_TOKEN',
  'GMAIL_TOKEN_PATH',
]);

function loadPersistentRfcHuntEnvVars(rfchuntRoot, options = {}) {
  const out = {};
  const files = resolveHackerOneEnvFiles(rfchuntRoot, options);
  const trackedSet = new Set(PERSISTENT_RFCHUNT_ENV_KEYS);
  for (const envFile of files) {
    try {
      if (!fs.existsSync(envFile)) continue;
      const raw = fs.readFileSync(envFile, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        let trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (/^export\s+/i.test(trimmed)) {
          trimmed = trimmed.replace(/^export\s+/i, '').trim();
        }
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) continue;
        const k = trimmed.slice(0, eqIdx).trim();
        if (!trackedSet.has(k) || out[k] !== undefined) continue;
        let v = trimmed.slice(eqIdx + 1).trim();
        if (
          (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
          (v.startsWith("'") && v.endsWith("'") && v.length >= 2)
        ) {
          v = v.slice(1, -1).trim();
        }
        if (v.length > 0) {
          out[k] = v;
        }
      }
    } catch (_) {}
  }
  return out;
}

function checkHackerOneEnvLocalConfigured(rfchuntRoot, options = {}) {
  const candidateFiles = resolveHackerOneEnvFiles(rfchuntRoot, options);
  let firstExistingPath = null;
  for (const f of candidateFiles) {
    try {
      if (fs.existsSync(f)) {
        firstExistingPath = f;
        break;
      }
    } catch (_) {}
  }
  const persisted = loadPersistentRfcHuntEnvVars(rfchuntRoot, options);
  const envUser = String(process.env.HACKERONE_API_USERNAME || process.env.HACKERONE_USERNAME || '').trim();
  const envToken = String(process.env.HACKERONE_API_TOKEN || process.env.HACKERONE_API_KEY || '').trim();
  const fileUser = String(persisted.HACKERONE_API_USERNAME || persisted.HACKERONE_USERNAME || '').trim();
  const fileToken = String(persisted.HACKERONE_API_TOKEN || persisted.HACKERONE_API_KEY || '').trim();

  const usernameConfigured = Boolean(envUser || fileUser);
  const tokenConfigured = Boolean(envToken || fileToken);
  const source = (fileUser || fileToken)
    ? 'env_file'
    : ((envUser || envToken) ? 'process_env' : 'none');

  return {
    env_local_exists: Boolean(firstExistingPath),
    username_configured: usernameConfigured,
    token_configured: tokenConfigured,
    env_local_path: firstExistingPath,
    source,
  };
}

function getHunt247Status(options = {}) {
  const paths = getHunt247StatePaths(options.rfchuntRoot);
  let state = null;
  if (fs.existsSync(paths.pidFile)) {
    try {
      state = JSON.parse(fs.readFileSync(paths.pidFile, 'utf8'));
    } catch (_) {}
  }
  const pid = state && state.pid ? Number(state.pid) : null;
  const alive = pid ? isProcessAlive(pid) : false;

  const provision = getRfcHuntProvisionReport(paths.rfchuntRoot);
  const pSum = (provision && provision.summary) || {};
  const toolsReady = pSum.installed_count != null ? `${pSum.installed_count}/${pSum.total}` : 'not yet provisioned';
  const h1Env = checkHackerOneEnvLocalConfigured(paths.rfchuntRoot);

  const readyExists = fs.existsSync(paths.readyMd);
  let readyPreview = '';
  let readyDraftsCount = 0;
  let staleReadyDraftsFiltered = 0;
  if (readyExists) {
    try {
      const rawReady = fs.readFileSync(paths.readyMd, 'utf8');
      const filteredReady = filterReadyDraftsMarkdown(rawReady, {
        allowedRoot: paths.rfchuntRoot,
        requireExistingFiles: true,
      });
      readyDraftsCount = filteredReady.kept_count;
      staleReadyDraftsFiltered = filteredReady.filtered_count;
      readyPreview = filteredReady.cleaned_markdown.slice(0, 1500).trim();
    } catch (_) {}
  }

  let latestSummary = null;
  if (paths.latestSummaryPath && fs.existsSync(paths.latestSummaryPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.latestSummaryPath, 'utf8'));
      if (parsed && typeof parsed === 'object') latestSummary = parsed;
    } catch (_) {}
  }
  let gmailRlState = null;
  if (paths.gmailRlStatePath && fs.existsSync(paths.gmailRlStatePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(paths.gmailRlStatePath, 'utf8'));
      if (parsed && typeof parsed === 'object') gmailRlState = parsed;
    } catch (_) {}
  }
  const summaryAcct = (latestSummary && latestSummary.account_state && typeof latestSummary.account_state === 'object')
    ? latestSummary.account_state
    : {};
  const rlAcct = (gmailRlState && gmailRlState.account_state && typeof gmailRlState.account_state === 'object')
    ? gmailRlState.account_state
    : (gmailRlState || {});
  const accountState = resolveNonClobberSignalState({
    previousSignal: rlAcct.signal_score ?? rlAcct.signal ?? null,
    previousEstablished: Boolean(rlAcct.signal_established || (rlAcct.signal_score != null && Number(rlAcct.signal_score) !== 0)),
    previousReputation: rlAcct.reputation_score ?? rlAcct.reputation ?? null,
    incomingSignal: summaryAcct.signal_score ?? (latestSummary ? latestSummary.signal_score : null),
    incomingReputation: summaryAcct.reputation_score ?? (latestSummary ? latestSummary.reputation_score : null),
    allowZeroOverwrite: Boolean(
      summaryAcct.allow_zero_overwrite
      || summaryAcct.live_verified
      || (latestSummary && (latestSummary.allow_zero_overwrite || latestSummary.live_verified))
    ),
    liveVerified: Boolean(
      summaryAcct.live_verified
      || summaryAcct.allow_zero_overwrite
      || (latestSummary && (latestSummary.live_verified || latestSummary.allow_zero_overwrite))
    ),
  });
  let monorepoDiffScope = (latestSummary && latestSummary.monorepo_diff_scope && typeof latestSummary.monorepo_diff_scope === 'object')
    ? latestSummary.monorepo_diff_scope
    : null;
  if (!monorepoDiffScope && latestSummary) {
    const auditedTargets = Array.isArray(latestSummary.targets_audited)
      ? latestSummary.targets_audited
      : (Array.isArray(latestSummary.targets) ? latestSummary.targets : []);
    const scopes = auditedTargets
      .map((t) => (t && t.monorepo_diff_scope && typeof t.monorepo_diff_scope === 'object') ? t.monorepo_diff_scope : null)
      .filter(Boolean);
    if (scopes.length > 0) {
      const giantScopes = scopes.filter((s) => s.is_giant_monorepo === true);
      monorepoDiffScope = giantScopes.length > 0 ? giantScopes[giantScopes.length - 1] : scopes[scopes.length - 1];
    }
  }
  const formalDiffDiscrepancies = Number((latestSummary && latestSummary.formal_diff_fuzzer_discrepancies) || 0) || 0;
  const formalDiffPatchDelta = Number((latestSummary && latestSummary.formal_diff_fuzzer_patch_delta_certified) || 0) || 0;
  const signalShieldSuppressed = Number((latestSummary && latestSummary.signal_shield_suppressed_fp) || 0) || 0;
  const formalHandoffPromoted = Number((latestSummary && latestSummary.formal_handoff_promoted) || 0) || 0;

  const readyBadge = readyExists
    ? `✅ ${readyDraftsCount} live draft(s)${staleReadyDraftsFiltered > 0 ? `, ${staleReadyDraftsFiltered} stale/temp filtered` : ''}`
    : 'pending first finding';

  const lines = [
    '### 🛰️ HugOS IDE · 24/7 Autonomous Bug Bounty Hunter (`@hunt247`) Status',
    '',
    `- **Daemon State:** ${alive ? `🟢 RUNNING (PID \`${pid}\`)` : '⚪ STOPPED'}`,
    `- **RFCHunt Tools Ready:** \`${toolsReady}\``,
    `- **HackerOne API Credentials (.env.local):** username=${h1Env.username_configured ? '✅ configured' : '⚠️ missing'}, token=${h1Env.token_configured ? '✅ configured' : '⚠️ missing'}`,
    `- **Ready-to-Submit Index:** \`${paths.readyMd}\` (${readyBadge})`,
  ];
  if (accountState.signal_score != null || accountState.reputation_score != null) {
    lines.push(
      `- **HackerOne Signal / Reputation:** Signal=\`${accountState.signal_score != null ? accountState.signal_score : 'unestablished'}\` (established=\`${accountState.signal_established}\`) · Reputation=\`${accountState.reputation_score != null ? accountState.reputation_score : 'n/a'}\``
    );
  }
  if (monorepoDiffScope && monorepoDiffScope.is_giant_monorepo) {
    lines.push(
      `- **Monorepo Diff-Scope:** mode=\`${monorepoDiffScope.mode || 'diff_first'}\` · changed=\`${Number(monorepoDiffScope.changed_files_count || 0)}\` · deps=\`${Number(monorepoDiffScope.dependency_files_count || 0)}\` · priority=\`${Number(monorepoDiffScope.priority_files_count || 0)}\``
    );
  }
  if (formalDiffDiscrepancies > 0 || formalDiffPatchDelta > 0 || signalShieldSuppressed > 0 || formalHandoffPromoted > 0) {
    lines.push(
      `- **Formal Verification Telemetry:** Diff-Fuzz Discrepancies=\`${formalDiffDiscrepancies}\` (Patch-Delta Certified=\`${formalDiffPatchDelta}\`) · Signal Shield FP Suppressed=\`${signalShieldSuppressed}\` · Formal Handoff Promoted=\`${formalHandoffPromoted}\``
    );
  }
  lines.push(
    '- **Live Output Channel:** `rfchunt` / `ModelFusion Director` (`View -> Output`)',
    '',
    '**Draft-Only HITL Law:** Never auto-submits reports (`submission_allowed: false`, `auto_submit_forbidden: true`, `auto_accept_forbidden: true`) · Never bypasses CAPTCHA/Turnstile/2FA/Login · Commands: `/start`, `/status`, `/stop`, `/once`, `/inbox`, `/direct`.'
  );

  return {
    status: alive ? 'running' : 'stopped',
    alive,
    pid,
    state,
    paths,
    provision_summary: provision.summary,
    h1_api_configured: h1Env,
    ready_md_exists: readyExists,
    ready_drafts_count: readyDraftsCount,
    stale_ready_drafts_filtered: staleReadyDraftsFiltered,
    ready_md_preview: readyPreview,
    account_state: {
      signal_score: accountState.signal_score,
      signal_established: accountState.signal_established,
      reputation_score: accountState.reputation_score,
    },
    monorepo_diff_scope: monorepoDiffScope,
    formal_diff_fuzzer_discrepancies: formalDiffDiscrepancies,
    formal_diff_fuzzer_patch_delta_certified: formalDiffPatchDelta,
    signal_shield_suppressed_fp: signalShieldSuppressed,
    formal_handoff_promoted: formalHandoffPromoted,
    submission_allowed: false,
    auto_submit_forbidden: true,
    auto_accept_forbidden: true,
    markdown: lines.join('\n'),
  };
}

async function startHunt247Daemon(options = {}) {
  const { rfchuntRoot, pythonExe, argv, paths } = buildHunt247Argv(options);

  // Deduplicated startup autoprovisioning via atomic tools/.autoprovision.lock piped to OutputChannel
  const prov = getRfcHuntProvisionReport(rfchuntRoot);
  const apScript = path.join(rfchuntRoot, 'autoprovision.py');
  if (!prov.exists && fs.existsSync(apScript)) {
    const lockHandle = acquireAutoProvisionLock(rfchuntRoot, 'hunt247_start');
    if (lockHandle.acquired) {
      try {
        const apChild = spawn(pythonExe, [apScript, '--no-models', '--json-stream', '--parent-pid', String(process.pid)], {
          cwd: rfchuntRoot,
          detached: false,
          windowsHide: true,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            PYTHONPATH: rfchuntRoot,
            PYTHONIOENCODING: 'utf-8',
            PYTHONUNBUFFERED: '1',
          }),
        });
        const router = getBridgeLogRouter();
        if (router) {
          router.attachChildProcess('provision', apChild, 'autoprovision');
        }
        apChild.once('close', () => releaseAutoProvisionLock(lockHandle));
        apChild.once('error', () => releaseAutoProvisionLock(lockHandle));
        if (apChild && typeof apChild.unref === 'function') apChild.unref();
      } catch (_) {
        releaseAutoProvisionLock(lockHandle);
      }
    }
  }

  if (!options.dryRun && fs.existsSync(paths.pidFile)) {
    try {
      const prev = JSON.parse(fs.readFileSync(paths.pidFile, 'utf8'));
      if (prev && prev.pid && isProcessAlive(prev.pid)) {
        if (!options.restart) {
          const curStatus = getHunt247Status(options);
          return Object.assign({}, curStatus, {
            status: 'already_running',
            markdown: `> ℹ️ \`@hunt247\` daemon is already running (PID \`${prev.pid}\`).\n\n` + curStatus.markdown,
          });
        }
        stopHunt247Daemon(options);
      }
    } catch (_) {}
  }

  if (options.dryRun) {
    const dryCfg = buildHunt247Argv(Object.assign({}, options, { once: true, dryRun: true }));
    const res = await spawnAsyncProcess(
      dryCfg.pythonExe,
      dryCfg.argv,
      dryCfg.rfchuntRoot,
      Object.assign({}, process.env, {
        PYTHONPATH: dryCfg.rfchuntRoot,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
      }),
      (options.timeoutMs !== undefined && options.timeoutMs !== null && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0)
        ? Number(options.timeoutMs)
        : 0,
      'rfchunt',
      'hunt247-dry'
    );
    const outTail = String(res.stdout || '').slice(-1500);
    const md = [
      '### 🛰️ HugOS IDE · `@hunt247` Dry-Run Preview (`hunt.py --once --dry-run`)',
      '',
      `- **Exit Code:** \`${res.status}\``,
      `- **Ready Drafts Index:** \`${paths.readyMd}\``,
      '- **Live Output:** `rfchunt` OutputChannel (`View -> Output`)',
    ].join('\n');
    return {
      status: res.status === 0 ? 'ok' : 'error',
      dry_run: true,
      exit_code: res.status,
      argv: dryCfg.argv,
      stdout_tail: outTail,
      stderr_tail: String(res.stderr || '').slice(-800),
      submission_allowed: false,
      auto_submit_forbidden: true,
      markdown: md,
    };
  }

  fs.mkdirSync(paths.logDir, { recursive: true });
  fs.mkdirSync(paths.profileDir, { recursive: true });

  const huntEnv = Object.assign({}, process.env, {
    PYTHONPATH: rfchuntRoot,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUNBUFFERED: '1',
  });
  const modelFlagIdx = argv.indexOf('--model');
  const chosenModel = (modelFlagIdx >= 0 && modelFlagIdx + 1 < argv.length) ? String(argv[modelFlagIdx + 1] || '').trim() : '';
  const explicitModel = Boolean(options.model && String(options.model).trim());
  if (((os.cpus() || []).length || 4) <= 8) {
    if (!String(huntEnv.RFCHUNT_DISABLE_FUSION || '').trim()) huntEnv.RFCHUNT_DISABLE_FUSION = '1';
    if (!String(huntEnv.USE_MODEL_FUSION || '').trim()) huntEnv.USE_MODEL_FUSION = '0';
    if (chosenModel) {
      if (explicitModel || !String(huntEnv.RFCHUNT_OLLAMA_MODEL || '').trim()) huntEnv.RFCHUNT_OLLAMA_MODEL = chosenModel;
      if (explicitModel || !String(huntEnv.OLLAMA_MODEL || '').trim()) huntEnv.OLLAMA_MODEL = chosenModel;
    }
  }
  const child = spawn(pythonExe, argv, {
    cwd: rfchuntRoot,
    detached: false,
    windowsHide: true,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: huntEnv,
  });
  const router = getBridgeLogRouter();
  if (router) {
    router.attachChildProcess('rfchunt', child, 'hunt247');
  }
  if (child && typeof child.unref === 'function') child.unref();

  const stateObj = {
    pid: child.pid,
    started_at: new Date().toISOString(),
    argv,
    log_file: paths.logFile,
    rfchunt_root: rfchuntRoot,
    ready_md: paths.readyMd,
  };
  fs.writeFileSync(paths.pidFile, JSON.stringify(stateObj, null, 2) + '\n', 'utf8');

  await new Promise((r) => setTimeout(r, 1500));
  const aliveAfterStart = Boolean(child && child.pid && isProcessAlive(child.pid));
  if (!aliveAfterStart) {
    return Object.assign({
      status: 'exited_early',
      alive: false,
      submission_allowed: false,
      auto_submit_forbidden: true,
      markdown: `### ❌ HugOS IDE · \`@hunt247\` Exited Immediately After Launch\n\n- **PID:** \`${child.pid}\`\n- **Inspect Output:** \`rfchunt\` OutputChannel`,
    }, stateObj);
  }

  const md = [
    '### 🛰️ HugOS IDE · 24/7 Autonomous Hunter Started (`@hunt247`)',
    '',
    `- **PID:** \`${child.pid}\` (\`shell: false\`, piped to \`rfchunt\` OutputChannel)`,
    `- **Ready Drafts Index:** \`${paths.readyMd}\``,
    '- **Strict Draft-Only HITL:** Never auto-submits reports · Never bypasses CAPTCHA/Turnstile/2FA/Login.',
    '',
    '**Tip:** Use `@director /start` for the unified 7-stage 24/7 Director orchestrator.',
  ].join('\n');

  return Object.assign({ status: 'started', alive: true, submission_allowed: false, auto_submit_forbidden: true, markdown: md }, stateObj);
}

function stopHunt247Daemon(options = {}) {
  const paths = getHunt247StatePaths(options.rfchuntRoot);
  if (!fs.existsSync(paths.pidFile)) {
    return {
      status: 'not_running',
      pid: null,
      stopped: false,
      markdown: 'ℹ️ `@hunt247` is not currently running (no `hunt247.json` found).',
    };
  }
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(paths.pidFile, 'utf8'));
  } catch (_) {}
  const pid = state && state.pid ? Number(state.pid) : null;
  let stopped = false;

  if (pid && isProcessAlive(pid)) {
    if (process.platform === 'win32') {
      const tk = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        encoding: 'utf8',
      });
      stopped = tk.status === 0 || !isProcessAlive(pid);
    } else {
      try {
        process.kill(pid, 'SIGTERM');
        stopped = true;
      } catch (_) {}
    }
  }

  state.stopped_at = new Date().toISOString();
  state.stopped = true;
  try {
    fs.mkdirSync(paths.logDir, { recursive: true });
    fs.writeFileSync(paths.pidFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
  } catch (_) {}

  return {
    status: 'stopped',
    pid,
    stopped,
    markdown: `🛑 Stopped \`@hunt247\` daemon (PID \`${pid || 'unknown'}\`, clean_exit=${stopped}).`,
  };
}

async function runHunt247OnceAsync(options = {}) {
  const { rfchuntRoot, pythonExe, argv, paths } = buildHunt247Argv(Object.assign({}, options, { once: true }));
  const res = await spawnAsyncProcess(
    pythonExe,
    argv,
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
    (options.timeoutMs !== undefined && options.timeoutMs !== null && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0)
      ? Number(options.timeoutMs)
      : 0,
    'rfchunt',
    'hunt247-once'
  );
  const md = [
    '### 🛰️ HugOS IDE · `@hunt247` Single-Cycle Run (`hunt.py --once`)',
    '',
    `- **Exit Code:** \`${res.status}\``,
    `- **Ready Drafts Index:** \`${paths.readyMd}\``,
    '- **Live Logs:** `rfchunt` OutputChannel (`View -> Output`)',
  ].join('\n');
  return {
    status: res.status === 0 ? 'ok' : 'error',
    exit_code: res.status,
    argv,
    ready_md: paths.readyMd,
    stdout_tail: String(res.stdout || '').slice(-3500),
    stderr_tail: String(res.stderr || '').slice(-1500),
    submission_allowed: false,
    auto_submit_forbidden: true,
    markdown: md,
  };
}

async function runGmailHackerOneSyncAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const maxMessages = Math.max(1, Math.min(100, Number(options.maxMessages || 30)));
  const dryRun = Boolean(options.dryRun);
  const cdpPort = Number(options.cdpPort || 9222);
  const port = Number(options.port || 5000);

  // Check read-only whether a Gmail tab is open in the local CDP browser
  let openGmailTabs = [];
  try {
    openGmailTabs = await new Promise((resolve) => {
      const req = http.get(
        { host: '127.0.0.1', port: cdpPort, path: '/json/list', timeout: 2500 },
        (res) => {
          let raw = '';
          res.on('data', (c) => { raw += c; });
          res.on('end', () => {
            try {
              const arr = JSON.parse(raw);
              const tabs = (Array.isArray(arr) ? arr : [])
                .filter((t) => t && t.type === 'page' && /mail\.google\.com/i.test(String(t.url || '')))
                .map((t) => ({ title: String(t.title || ''), url: String(t.url || '') }));
              resolve(tabs);
            } catch (_) {
              resolve([]);
            }
          });
        }
      );
      req.on('error', () => resolve([]));
      req.on('timeout', () => { req.destroy(); resolve([]); });
    });
  } catch (_) {}

  let parsed = null;
  let syncError = null;
  try {
    parsed = await invokeRfcHuntMcpToolAsync(
      'rfchunt',
      'art_sync_gmail_hackerone_rl',
      { max_messages: maxMessages, dry_run: dryRun },
      Object.assign({}, options, { rfchuntRoot, lane: 'query', timeoutMs: Number(options.timeoutMs || 60000) })
    );
  } catch (mcpErr) {
    try {
      const lbResp = await postLoopbackJson(
        '/api/rfchunt/gmail-sync',
        { max_messages: maxMessages, dry_run: dryRun },
        port,
        Number(options.timeoutMs || 30000)
      );
      if (lbResp.statusCode === 200 && lbResp.data) {
        parsed = lbResp.data;
      } else {
        syncError = (lbResp.data && lbResp.data.error) || mcpErr.message || String(mcpErr);
      }
    } catch (lbErr) {
      syncError = `${mcpErr.message || mcpErr}; loopback: ${lbErr.message || lbErr}`;
    }
  }

  const invitesCount = parsed ? Number(parsed.private_invitations_count || 0) : 0;
  const newInvites = parsed && Array.isArray(parsed.new_private_invitations) ? parsed.new_private_invitations : [];
  const eventsParsed = parsed ? Number(parsed.events_parsed || 0) : 0;
  const newEvents = parsed ? Number(parsed.new_events_ingested || 0) : 0;
  const srcMode = (parsed && parsed.source_mode) || 'auto';
  const syncStatus = syncError ? 'error' : ((parsed && parsed.status) || 'ok');

  const lines = [
    '### 📧 HugOS IDE · Read-Only Gmail & HackerOne Triage RL Sync',
    '',
    `- **Status:** \`${syncStatus}\` (source: \`${srcMode}\`, strictly read-only, dry_run=\`${dryRun}\`)`,
    `- **Open Gmail CDP Tab (\`:${cdpPort}\`):** ${openGmailTabs.length > 0 ? `✅ ${openGmailTabs[0].title || 'Gmail'}` : '⚪ Not open on CDP port'}`,
    `- **Private HackerOne Invitations:** \`${invitesCount}\` (new: \`${newInvites.length}\`)`,
    `- **Triage Outcomes Parsed / Ingested:** \`${eventsParsed}\` / \`${newEvents}\``,
  ];
  if (newInvites.length > 0) {
    lines.push('', '#### 🆕 Private Invitations Detected');
    newInvites.slice(0, 10).forEach((inv) => {
      const label = typeof inv === 'string' ? inv : (inv.program_handle || inv.subject || JSON.stringify(inv));
      lines.push(`- ${label}`);
    });
  }
  if (syncError) {
    lines.push('', `> ⚠️ **Sync Error:** ${syncError}`);
  }
  lines.push('', '**Read-Only Invariant:** Strictly `gmail.readonly` (`GET`-only / IMAP `EXAMINE` + `BODY.PEEK[]`); never sends, archives, modifies, or deletes any email.');

  return {
    status: syncError ? 'error' : 'ok',
    exit_code: syncError ? 1 : 0,
    sync_result: parsed,
    open_gmail_tabs: openGmailTabs,
    error: syncError,
    markdown: lines.join('\n'),
  };
}

const HACKERONE_API_ACTIONS = Object.freeze([
  'programs',
  'program_info',
  'program_scope',
  'program_weaknesses',
  'hacktivity',
  'my_reports',
  'report_details',
  'balance',
  'earnings',
  'payouts',
  'profile',
  'invitations',
  'notifications',
  'needs_action_reports',
  'scope_exclusions',
  'policy_versions',
  'program_updates',
  'custom_fields',
  'report_intents',
]);

const FORBIDDEN_HACKERONE_WRITE_ACTIONS = new Set([
  'submit',
  'submit_approved_draft',
  'create_report',
  'create_comment',
  'publish_report',
  'submit_report',
]);

function parseHackerOneApiPrompt(options = {}) {
  const rawPrompt = String(options.prompt || options.goal || '').trim();
  const cleanPrompt = rawPrompt.replace(/^\/?api\b/i, '').trim();

  let action = options.action ? String(options.action).trim().toLowerCase() : '';
  if (!action && cleanPrompt) {
    const firstTok = cleanPrompt.split(/\s+/)[0];
    if (firstTok && !firstTok.startsWith('-')) {
      action = firstTok.toLowerCase();
    }
  }
  if (!action) {
    action = 'balance';
  }

  if (FORBIDDEN_HACKERONE_WRITE_ACTIONS.has(action)) {
    throw new Error(`Draft-Only HITL enforced: HackerOne API action '${action}' is permanently disabled`);
  }
  if (!HACKERONE_API_ACTIONS.includes(action)) {
    throw new Error(
      `Invalid HackerOne API action '${action}'. Allowed actions: ${HACKERONE_API_ACTIONS.join(', ')}`
    );
  }

  const progM = cleanPrompt.match(/--program(?:=|\s+)([A-Za-z0-9_-]{1,64})/i);
  const queryM = cleanPrompt.match(/--query(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);
  const reportIdM = cleanPrompt.match(/--(?:report-id|report_id|id)(?:=|\s+)([A-Za-z0-9_-]+)/i);
  const limitM = cleanPrompt.match(/--limit(?:=|\s+)(\d+)/i);
  const stateM = cleanPrompt.match(/--state(?:=|\s+)([A-Za-z0-9_-]+)/i);
  const unreadFlag = /--unread(?:-only)?\b/i.test(cleanPrompt);

  const toolArgs = { action };
  const programHandle = options.programHandle || options.program_handle || options.program || (progM ? progM[1] : '');
  if (programHandle) toolArgs.program_handle = String(programHandle).trim();

  const queryVal = options.query || (queryM ? (queryM[1] || queryM[2] || queryM[3]) : '');
  if (queryVal) toolArgs.query = String(queryVal).trim();

  const reportId = options.reportId || options.report_id || (reportIdM ? reportIdM[1] : '');
  if (reportId) toolArgs.report_id = String(reportId).trim();

  const limitVal = options.limit != null ? Number(options.limit) : (limitM ? Number(limitM[1]) : undefined);
  if (Number.isFinite(limitVal) && limitVal > 0) toolArgs.limit = limitVal;

  const stateVal = options.state || (stateM ? stateM[1] : '');
  if (stateVal) toolArgs.state = String(stateVal).trim();

  if (options.unread_only === true || options.unreadOnly === true || unreadFlag) {
    toolArgs.unread_only = true;
  }

  return { action, toolArgs };
}

function formatHackerOneApiMarkdown(action, toolArgs, data) {
  const res = data && typeof data === 'object' ? data : {};
  const lines = [
    `### 🛡️ HackerOne Hacker API v1 (\`@hackerone /api ${action}\`)`,
    '',
  ];
  const argSummary = Object.entries(toolArgs || {})
    .filter(([k]) => k !== 'action')
    .map(([k, v]) => `\`${k}=${v}\``)
    .join(' · ');
  if (argSummary) {
    lines.push(`- **Parameters:** ${argSummary}`);
  }
  if (res.error) {
    lines.push(`- **Status:** \`error\``, `> ⚠️ **API Error:** ${String(res.error).replace(/\r?\n+/g, ' ').trim()}`);
  } else {
    lines.push(`- **Status:** \`${res.status || 'ok'}\``);
    if (res.balance != null || res.currency || res.pending_balance != null) {
      lines.push(`- **Balance:** \`${res.balance != null ? res.balance : '-'}\`${res.currency ? ` ${res.currency}` : ''}${res.pending_balance != null ? ` (pending: \`${res.pending_balance}\`)` : ''}`);
    }
    if (res.gateway != null || res.gateway_vpn_required != null || res.has_required_custom_fields != null) {
      lines.push(`- **Gateway VPN Required:** \`${Boolean(res.gateway || res.gateway_vpn_required)}\` · **Required Custom Fields:** \`${Boolean(res.has_required_custom_fields)}\``);
    }
    const items =
      (Array.isArray(res.items) && res.items) ||
      (Array.isArray(res.results) && res.results) ||
      (Array.isArray(res.data) && res.data) ||
      (Array.isArray(res.reports) && res.reports) ||
      (Array.isArray(res.needs_action_reports) && res.needs_action_reports) ||
      (Array.isArray(res.notifications) && res.notifications) ||
      (Array.isArray(res.invitations) && res.invitations) ||
      (Array.isArray(res.exclusions) && res.exclusions) ||
      (Array.isArray(res.scope_exclusions) && res.scope_exclusions) ||
      (Array.isArray(res.report_intents) && res.report_intents) ||
      (Array.isArray(res.hacktivity) && res.hacktivity) ||
      (Array.isArray(res.programs) && res.programs) ||
      [];
    const countVal = res.count != null ? res.count : (res.total != null ? res.total : items.length);
    if (items.length > 0 || res.count != null || res.total != null) {
      lines.push(`- **Records Returned:** \`${countVal}\``);
    }
    if (items.length > 0) {
      lines.push('');
      for (const item of items.slice(0, 8)) {
        if (typeof item === 'string') {
          lines.push(`- ${item}`);
        } else if (item && typeof item === 'object') {
          const idTag = item.id ? `\`#${item.id}\` ` : '';
          const label = item.title || item.name || item.handle || item.program_handle || item.asset_identifier || item.message || item.summary || item.category || item.weakness || JSON.stringify(item).slice(0, 120);
          const extra = item.state || item.severity_rating || item.substate || '';
          lines.push(`- ${idTag}${String(label).replace(/\r?\n+/g, ' ').trim()}${extra ? ` (\`${extra}\`)` : ''}`);
        }
      }
      if (items.length > 8) {
        lines.push(`- _...and ${items.length - 8} more item(s)_`);
      }
    } else if (!res.balance && !res.gateway && !res.error) {
      const compactKeys = Object.entries(res)
        .filter(([k, v]) => k !== 'status' && v != null && typeof v !== 'object')
        .slice(0, 6)
        .map(([k, v]) => `\`${k}=${v}\``)
        .join(' · ');
      if (compactKeys) lines.push(`- **Details:** ${compactKeys}`);
    }
  }
  lines.push(
    '',
    '**Draft-Only HITL Invariant:** Read/draft-intent operations only (`submission_allowed: false`, `auto_submit_forbidden: true`). Never submits live reports or comments.'
  );
  return lines.join('\n');
}

async function runHackerOneApiActionAsync(options = {}) {
  const { action, toolArgs } = parseHackerOneApiPrompt(options);
  const invokeMcp = typeof options.invokeMcpOverride === 'function'
    ? options.invokeMcpOverride
    : invokeRfcHuntMcpToolAsync;
  const data = await invokeMcp(
    'rfchunt-bugbounty',
    'bb_hackerone_api',
    toolArgs,
    Object.assign({}, options, {
      lane: 'query',
      timeoutMs: Number(options.timeoutMs || 30000),
    })
  );
  const markdown = formatHackerOneApiMarkdown(action, toolArgs, data);
  return {
    status: data && data.error ? 'error' : 'ok',
    action,
    args: toolArgs,
    data,
    markdown,
    submission_allowed: false,
    auto_submit_forbidden: true,
  };
}

async function runPackagePocArchiveAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const rawPrompt = String(options.prompt || options.goal || '').trim();
  const cleanPrompt = rawPrompt.replace(/^\/?(?:package-poc|poc)\b/i, '').trim();

  const repoM = cleanPrompt.match(/--repo(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);
  const fileM = cleanPrompt.match(/--file(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);
  const lineM = cleanPrompt.match(/--line(?:=|\s+)(\d+)/i);
  const intentM = cleanPrompt.match(/--attach-intent(?:=|\s+)(\d+)/i);
  const draftFlagM = cleanPrompt.match(/--(?:staged-draft|draft)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);

  const runSandbox = Boolean(
    options.runSandboxVerification ||
    options.run_sandbox_verification ||
    /--sandbox\b/i.test(cleanPrompt)
  );
  const dryRun = Boolean(
    options.dryRun ||
    options.dry_run ||
    /--dry-run\b/i.test(cleanPrompt)
  );

  const repoPath = String(
    options.repoPath || options.repo_path || (repoM ? (repoM[1] || repoM[2] || repoM[3]) : '') || ''
  ).trim();
  const filePath = String(
    options.filePath || options.file_path || (fileM ? (fileM[1] || fileM[2] || fileM[3]) : '') || ''
  ).trim();
  const rawLine = options.lineNumber != null
    ? options.lineNumber
    : (options.line_number != null ? options.line_number : (lineM ? Number(lineM[1]) : undefined));
  const lineNumber = Number.isFinite(Number(rawLine)) && Number(rawLine) > 0 ? Number(rawLine) : undefined;
  const attachToIntentId = String(
    options.attachToIntentId || options.attach_to_intent_id || (intentM ? intentM[1] : '') || ''
  ).trim();

  let stagedDraftPath = String(
    options.stagedDraftPath ||
    options.staged_draft_path ||
    (draftFlagM ? (draftFlagM[1] || draftFlagM[2] || draftFlagM[3]) : '') ||
    ''
  ).trim();

  if (!stagedDraftPath && cleanPrompt) {
    const stripped = cleanPrompt
      .replace(/--repo(?:=|\s+)(?:"[^"]+"|'[^']+'|[^\s]+)/gi, '')
      .replace(/--file(?:=|\s+)(?:"[^"]+"|'[^']+'|[^\s]+)/gi, '')
      .replace(/--line(?:=|\s+)\d+/gi, '')
      .replace(/--attach-intent(?:=|\s+)\d+/gi, '')
      .replace(/--(?:staged-draft|draft)(?:=|\s+)(?:"[^"]+"|'[^']+'|[^\s]+)/gi, '')
      .replace(/--(?:sandbox|dry-run)\b/gi, '')
      .trim();
    const posMatch = stripped.match(/(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
    const candidateTok = posMatch ? (posMatch[1] || posMatch[2] || posMatch[3] || '').trim() : '';
    if (candidateTok && !candidateTok.startsWith('-')) {
      stagedDraftPath = candidateTok;
    }
  }

  if (stagedDraftPath && !path.isAbsolute(stagedDraftPath)) {
    const relCandidate = path.resolve(rfchuntRoot, stagedDraftPath);
    if (fs.existsSync(relCandidate)) {
      stagedDraftPath = relCandidate;
    }
  }

  if (!stagedDraftPath) {
    const h1Dir = path.join(rfchuntRoot, 'reports', 'hackerone');
    if (fs.existsSync(h1Dir)) {
      try {
        const jsonDrafts = fs.readdirSync(h1Dir, { withFileTypes: true })
          .filter((ent) => ent.isFile() && ent.name.toLowerCase().endsWith('.json'))
          .map((ent) => {
            const fullPath = path.join(h1Dir, ent.name);
            let mtimeMs = 0;
            try {
              mtimeMs = fs.statSync(fullPath).mtimeMs || 0;
            } catch (_) {}
            return { fullPath, mtimeMs };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        if (jsonDrafts.length > 0) {
          stagedDraftPath = jsonDrafts[0].fullPath;
        }
      } catch (_) {}
    }
  }

  const toolArgs = {};
  if (stagedDraftPath) toolArgs.staged_draft_path = stagedDraftPath;
  if (repoPath) toolArgs.repo_path = repoPath;
  if (filePath) toolArgs.file_path = filePath;
  if (lineNumber != null) toolArgs.line_number = lineNumber;
  if (runSandbox) toolArgs.run_sandbox_verification = true;
  if (attachToIntentId) toolArgs.attach_to_intent_id = attachToIntentId;
  if (dryRun) toolArgs.dry_run = true;

  const invokeMcp = typeof options.invokeMcpOverride === 'function'
    ? options.invokeMcpOverride
    : invokeRfcHuntMcpToolAsync;

  const data = await invokeMcp(
    'rfchunt-bugbounty',
    'bb_package_poc_archive',
    toolArgs,
    {
      rfchuntRoot,
      pythonExecutable: pythonExe,
      lane: runSandbox ? 'exec' : 'query',
      timeoutMs: runSandbox ? 120000 : 45000,
    }
  );

  const resObj = data && typeof data === 'object' ? data : {};
  const zipPath = String(
    resObj.zip_path || resObj.attachment_zip_path || resObj.archive_path || resObj.path || ''
  ).trim();
  const rawBytes = resObj.size_bytes ?? resObj.zip_size_bytes ?? resObj.bytes;
  const sizeKb = resObj.size_kb != null
    ? Number(resObj.size_kb).toFixed(1)
    : (rawBytes != null ? (Number(rawBytes) / 1024).toFixed(1) : null);
  const sha256 = String(resObj.sha256 || resObj.zip_sha256 || '').trim();
  const includedFiles = (Array.isArray(resObj.included_files) && resObj.included_files.length > 0)
    ? resObj.included_files
    : ((Array.isArray(resObj.entries) && resObj.entries.length > 0)
      ? resObj.entries
      : ['README.md', 'report.md', 'source_evidence.txt', 'verification_transcript.txt', 'remediation.md', 'metadata.json']);
  const verificationObj = resObj.verification && typeof resObj.verification === 'object' ? resObj.verification : {};
  const verBackend = String(resObj.verification_backend || resObj.sandbox_backend || verificationObj.backend || (runSandbox ? 'sandbox' : 'offline'));
  const verStatus = String(resObj.verification_status || verificationObj.status || (dryRun ? 'dry_run' : 'packaged'));
  const attachStatus = String(
    resObj.intent_attachment_status ||
    resObj.attachment_status ||
    (resObj.attached_to_intent_id ? `attached (#${resObj.attached_to_intent_id})` : '') ||
    (attachToIntentId ? `requested (#${attachToIntentId})` : '')
  ).trim();
  const statusVal = resObj.error ? 'error' : String(resObj.status || 'ok');

  const lines = [
    '### 📦 Redacted Offline PoC Verification Archive (`@hackerone /package-poc`)',
    '',
    `- **Status:** \`${statusVal}\`${dryRun ? ' (`dry_run`)' : ''}`,
  ];
  if (stagedDraftPath) {
    lines.push(`- **Source Staged Draft:** \`${stagedDraftPath}\``);
  }
  if (resObj.error) {
    lines.push(`> ⚠️ **Packaging Error:** ${String(resObj.error).replace(/\r?\n+/g, ' ').trim()}`);
  } else {
    lines.push(
      `- **Archive (.zip):** \`${zipPath || '(dry-run preview)'}\`${sizeKb != null ? ` · **Size:** \`${sizeKb} KB\`` : ''}${sha256 ? ` · **SHA-256:** \`${sha256}\`` : ''}`,
      `- **Included Files:** ${includedFiles.map((f) => `\`${f}\``).join(', ')}`,
      `- **Verification:** \`${verStatus}\` (backend: \`${verBackend}\`)`
    );
    if (attachStatus) {
      lines.push(`- **Report Intent Attachment:** \`${attachStatus}\``);
    }
  }
  lines.push(
    '',
    '> Upload this redacted `.zip` directly to HackerOne (e.g., for open-source `Needs More Info` reports) under **Draft-Only HITL** (`submission_allowed: false`, `auto_submit_forbidden: true`).'
  );

  return {
    status: statusVal,
    data: resObj,
    zip_path: zipPath,
    submission_allowed: false,
    auto_submit_forbidden: true,
    markdown: lines.join('\n'),
  };
}

function getDirectorReportPath(explicitRoot) {
  return path.join(getHunt247StatePaths(explicitRoot).logDir, 'director_latest.json');
}

function appendDirectorLog(line, explicitRoot) {
  const router = getBridgeLogRouter();
  if (router) {
    router.info('director', 'orchestrator', line);
    return;
  }
  try {
    const paths = getHunt247StatePaths(explicitRoot);
    fs.mkdirSync(paths.logDir, { recursive: true });
    const clean = String(line || '').replace(/\r?\n+/g, ' ').trim();
    const entry = `[${new Date().toISOString()}] [INFO] [director/orchestrator] ${clean}\n`;
    fs.appendFileSync(paths.logFile, entry, 'utf8');
  } catch (_) {}
}

function parseDirectorStages(rawStages) {
  if (rawStages === undefined || rawStages === null) {
    return Array.from(DIRECTOR_STAGES);
  }
  let items;
  if (Array.isArray(rawStages)) {
    if (rawStages.length === 0) {
      throw new Error('stages array cannot be empty');
    }
    items = rawStages.map((s) => String(s || '').trim());
  } else if (typeof rawStages === 'string') {
    const trimmed = rawStages.trim();
    if (!trimmed) {
      return Array.from(DIRECTOR_STAGES);
    }
    items = trimmed.split(',').map((s) => s.trim());
  } else {
    throw new Error('stages must be an array of stage names or comma-separated string');
  }
  const seen = new Set();
  const out = [];
  for (const s of items) {
    if (!s || !DIRECTOR_STAGES.includes(s)) {
      throw new Error(`Invalid director stage '${s}'. Allowed stages: ${DIRECTOR_STAGES.join(', ')}`);
    }
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  if (out.length === 0) {
    throw new Error('stages must contain at least one valid director stage');
  }
  return out;
}

function buildDirectorMarkdown(report) {
  return formatCompactDirectorChatMarkdown(report);
}

let _ideDirectorDaemon = null;
function getOrCreateDirectorDaemon(options = {}) {
  const { DirectorDaemon } = require('./director_orchestrator');
  if (!_ideDirectorDaemon || _ideDirectorDaemon._disposed) {
    _ideDirectorDaemon = new DirectorDaemon(Object.assign({
      owner: 'ide',
      logRouter: getBridgeLogRouter(),
    }, options));
  }
  return _ideDirectorDaemon;
}

async function runThreatHuntDirectorAsync(options = {}) {
  const { DirectorDaemon } = require('./director_orchestrator');
  const daemon = new DirectorDaemon(Object.assign({
    owner: options.owner || 'ide',
    logRouter: options.logRouter || getBridgeLogRouter(),
  }, options));
  try {
    const res = await daemon.runOnce(options);
    return res;
  } finally {
    await daemon.dispose();
  }
}

async function controlDirectorDaemonAsync(action, options = {}) {
  const daemon = getOrCreateDirectorDaemon(options);
  return daemon.handleControlAction(action, options);
}

function _pickNewerDirectorReport(stateReport, latestReport) {
  const a = (stateReport && typeof stateReport === 'object') ? stateReport : null;
  const b = (latestReport && typeof latestReport === 'object') ? latestReport : null;
  if (!a) return b;
  if (!b) return a;
  const aCyc = Number(a.cycle_number || 0) || 0;
  const bCyc = Number(b.cycle_number || 0) || 0;
  if (bCyc !== aCyc) return bCyc > aCyc ? b : a;
  const aTs = Date.parse(String(a.finished_at || a.started_at || '')) || 0;
  const bTs = Date.parse(String(b.finished_at || b.started_at || '')) || 0;
  return bTs >= aTs ? b : a;
}

function getDirectorStatus(options = {}) {
  const paths = getHunt247StatePaths(options.rfchuntRoot);
  const statePath = path.join(paths.logDir, 'director_state.json');
  const reportPath = getDirectorReportPath(options.rfchuntRoot);
  let stateObj = null;
  if (fs.existsSync(statePath)) {
    try {
      stateObj = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    } catch (_) {}
  }
  let report = null;
  if (fs.existsSync(reportPath)) {
    try {
      report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch (_) {}
  }

  const newerReport = _pickNewerDirectorReport(stateObj && stateObj.last_report, report);
  const combined = Object.assign(
    {
      loop_state: newerReport ? (newerReport.loop_state || newerReport.status || 'idle') : 'idle',
      submission_allowed: false,
      auto_submit_forbidden: true,
    },
    stateObj || {},
    newerReport ? { last_report: newerReport } : {}
  );
  if (newerReport && Number(newerReport.cycle_number || 0) > Number(combined.cycle_number || 0)) {
    combined.cycle_number = newerReport.cycle_number;
  }
  combined.submission_allowed = false;
  combined.auto_submit_forbidden = true;

  const markdown = formatCompactDirectorChatMarkdown(combined);
  return {
    status: combined.loop_state || (newerReport ? newerReport.status : 'idle'),
    has_report: Boolean(newerReport),
    report_path: reportPath,
    state_path: statePath,
    state: combined,
    report: newerReport || null,
    submission_allowed: false,
    auto_submit_forbidden: true,
    markdown,
  };
}

function parseStrictBridgeBool(val, fieldName) {
  if (val === undefined || val === null) return false;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') {
    if (val === 0) return false;
    if (val === 1) return true;
    throw new Error(`Invalid boolean number for ${fieldName}: ${val}`);
  }
  if (typeof val === 'string') {
    const norm = val.trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(norm)) return true;
    if (['false', '0', 'no', 'off', ''].includes(norm)) return false;
  }
  return Boolean(val);
}

function formatSavePortalDraftsMarkdown(resObj, optsSummary = {}) {
  const data = resObj && typeof resObj === 'object' ? resObj : {};
  const statusVal = data.error ? 'error' : String(data.status || 'completed');
  const portalDraftsUrl = String(
    data.portal_drafts_url || 'https://hackerone.com/bugs?view=draft&substates[]=editing'
  );
  const savedCount = Number(data.saved_count ?? 0) || 0;
  const plannedCount = data.planned_count != null ? Number(data.planned_count) : null;
  const skippedNoiseCount = Number(data.skipped_noise_count ?? 0) || 0;
  const skippedDupCount = Number(data.skipped_duplicate_count ?? 0) || 0;
  const skippedUnsubstantiated = Number(data.skipped_unsubstantiated_count ?? 0) || 0;
  const skippedIneligible = Number(data.skipped_ineligible_scope_count ?? 0) || 0;
  const hitlPaused = Boolean(data.hitl_paused === true || data.status === 'paused_hitl');
  const dryRun = Boolean(data.dry_run ?? optsSummary.dry_run ?? false);
  const advisory508128 = String(
    data.blocked_508128_advisory || data.advisory_508128 || ''
  ).trim();
  const results = Array.isArray(data.results) ? data.results : [];

  const lines = [
    '### 🌐 HackerOne Web Portal Draft Sync (`More -> Draft` / Draft-Only HITL)',
    '',
    `- **Status:** \`${statusVal}\`${dryRun ? ' (`dry_run`)' : ''}${hitlPaused ? ' · ⏸️ **HITL PAUSED**' : ''}`,
    `- **Portal Saved Drafts:** \`${savedCount}\`${plannedCount != null ? ` (planned: \`${plannedCount}\`)` : ''} · **More -> Draft:** ${portalDraftsUrl}`,
    `- **Filtered:** noise=\`${skippedNoiseCount}\`, duplicates=\`${skippedDupCount}\`, unsubstantiated=\`${skippedUnsubstantiated}\`, ineligible_scope=\`${skippedIneligible}\``,
    '- **Draft-Only HITL:** `auto_submitted: false` · `submission_allowed: false` · `auto_submit_forbidden: true` (never clicks Submit Report)',
  ];

  if (data.error) {
    lines.push(`> ⚠️ **Portal Sync Error:** ${String(data.error).replace(/\r?\n+/g, ' ').trim()}`);
  }
  if (hitlPaused) {
    const detail = data.hitl_gate_detail && typeof data.hitl_gate_detail === 'object'
      ? (data.hitl_gate_detail.reason || data.hitl_gate_detail.challenge_type || '')
      : '';
    lines.push(
      `> ⏸️ **HITL Gate Triggered:** ${detail || 'CAPTCHA, Turnstile, 2FA, or Login prompt detected — resolve manually in the browser, then re-run.'}`
    );
  }
  if (advisory508128) {
    lines.push(`> ⚠️ **#508128 Advisory:** ${advisory508128}`);
  }

  const savedOrPlanned = results.filter((r) => r && (r.saved || r.status === 'dry_run_would_save_portal_draft'));
  if (savedOrPlanned.length > 0) {
    lines.push('', '**Portal Draft Results:**');
    for (const r of savedOrPlanned.slice(0, 10)) {
      const idStr = r.portal_report_id || r.remote_report_id ? `#${r.portal_report_id || r.remote_report_id}` : r.candidate_id || 'draft';
      const titleStr = String(r.title || 'Untitled').replace(/\r?\n+/g, ' ').trim();
      const urlStr = r.portal_draft_url || r.target_url || portalDraftsUrl;
      lines.push(`- \`${idStr}\` (\`${r.program_handle || '?'}\`): ${titleStr} — ${urlStr}`);
    }
    if (savedOrPlanned.length > 10) {
      lines.push(`- _...and ${savedOrPlanned.length - 10} more draft(s)_`);
    }
  }

  return lines.join('\n');
}

async function runSavePortalDraftsAsync(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawPrompt = String(opts.prompt || opts.goal || '').trim();
  const cleanPrompt = rawPrompt.replace(/^\/?(?:save-portal-drafts|sync-drafts)\b/i, '').trim();

  // Enforce Draft-Only HITL before any dispatch
  if (
    parseStrictBridgeBool(opts.auto_submit, 'auto_submit') ||
    parseStrictBridgeBool(opts.autoSubmit, 'autoSubmit') ||
    parseStrictBridgeBool(opts.confirm_submit, 'confirm_submit') ||
    parseStrictBridgeBool(opts.confirmSubmit, 'confirmSubmit') ||
    parseStrictBridgeBool(opts.submit_approved_draft, 'submit_approved_draft') ||
    parseStrictBridgeBool(opts.submitApprovedDraft, 'submitApprovedDraft') ||
    String(opts.action || '').trim().toLowerCase() === 'submit_approved_draft' ||
    /--(?:auto-submit|confirm-submit|submit-approved-draft)\b/i.test(cleanPrompt)
  ) {
    throw new Error(
      'Draft-Only HITL enforced: auto_submit, confirm_submit, and submit_approved_draft are permanently forbidden'
    );
  }

  const rfchuntRoot = resolveRfcHuntRoot(opts.rfchuntRoot);
  const pythonExe = opts.pythonExecutable || resolvePythonExecutable(rfchuntRoot);

  const progM = cleanPrompt.match(/--program(?:=|\s+)([A-Za-z0-9_-]{1,64})/i);
  const maxM = cleanPrompt.match(/--max-drafts(?:=|\s+)(\d+)/i);
  const cdpM = cleanPrompt.match(/--cdp-port(?:=|\s+)(\d+)/i);
  const draftM = cleanPrompt.match(/--(?:staged-draft|draft)(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s]+))/i);

  const dryRun = Boolean(
    opts.dry_run !== undefined
      ? parseStrictBridgeBool(opts.dry_run, 'dry_run')
      : (opts.dryRun !== undefined
        ? parseStrictBridgeBool(opts.dryRun, 'dryRun')
        : /--dry-run\b/i.test(cleanPrompt))
  );
  const includeApiIntents = (
    opts.include_api_intents !== undefined
      ? opts.include_api_intents !== false
      : (opts.includeApiIntents !== undefined ? opts.includeApiIntents !== false : !/--no-api-intents\b/i.test(cleanPrompt))
  );
  const verifyInPortal = (
    opts.verify_in_portal !== undefined
      ? opts.verify_in_portal !== false
      : (opts.verifyInPortal !== undefined ? opts.verifyInPortal !== false : !/--no-verify\b/i.test(cleanPrompt))
  );

  const cdpPort = Number(opts.cdpPort || opts.cdp_port || (cdpM ? Number(cdpM[1]) : 9222));
  const cdpUrl = String(opts.cdp_url || opts.cdpUrl || `http://127.0.0.1:${cdpPort}`).trim();
  const reportsDir = String(opts.reports_dir || opts.reportsDir || path.join(rfchuntRoot, 'reports')).trim();

  const rawMax = opts.max_drafts !== undefined
    ? opts.max_drafts
    : (opts.maxDrafts !== undefined ? opts.maxDrafts : (maxM ? Number(maxM[1]) : 0));
  const parsedMax = (typeof rawMax === 'boolean' || rawMax === null || rawMax === '') ? NaN : Number(rawMax);
  const maxDrafts = (Number.isFinite(parsedMax) && parsedMax >= 0) ? Math.floor(parsedMax) : 0;

  const programHandle = String(
    opts.program_handle || opts.programHandle || opts.program || (progM ? progM[1] : '') || ''
  ).trim();
  const parsedDraft = draftM ? (draftM[1] || draftM[2] || draftM[3] || '').trim() : '';
  const stagedDraftPaths = Array.isArray(opts.staged_draft_paths)
    ? opts.staged_draft_paths
    : (Array.isArray(opts.stagedDraftPaths)
      ? opts.stagedDraftPaths
      : (parsedDraft ? [parsedDraft] : undefined));

  const toolArgs = {
    reports_dir: reportsDir,
    cdp_url: cdpUrl,
    include_api_intents: Boolean(includeApiIntents),
    max_drafts: maxDrafts,
    verify_in_portal: Boolean(verifyInPortal),
    dry_run: Boolean(dryRun),
  };
  if (programHandle) {
    toolArgs.program_handle = programHandle;
  }
  if (stagedDraftPaths && stagedDraftPaths.length > 0) {
    toolArgs.staged_draft_paths = stagedDraftPaths.map((p) => String(p));
  }

  const invokeMcp = typeof opts.invokeMcpOverride === 'function'
    ? opts.invokeMcpOverride
    : invokeRfcHuntMcpToolAsync;
  const invokeOpts = Object.assign({}, opts, {
    rfchuntRoot,
    pythonExecutable: pythonExe,
    lane: 'exec',
    timeoutMs: Number(opts.timeoutMs || 240000),
  });

  let data;
  try {
    data = await invokeMcp(
      'rfchunt-bugbounty',
      'bb_save_portal_drafts',
      toolArgs,
      invokeOpts
    );
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (/(?:unknown|not\s+found|unsupported)\s+tool/i.test(msg)) {
      data = await invokeMcp(
        'rfchunt',
        'save_portal_drafts',
        toolArgs,
        invokeOpts
      );
    } else {
      throw err;
    }
  }

  const resObj = data && typeof data === 'object' ? data : {};
  const portalDraftsUrl = String(
    resObj.portal_drafts_url || 'https://hackerone.com/bugs?view=draft&substates[]=editing'
  );
  const savedCount = Number(resObj.saved_count ?? 0) || 0;
  const skippedNoiseCount = Number(resObj.skipped_noise_count ?? 0) || 0;
  const skippedDuplicateCount = Number(resObj.skipped_duplicate_count ?? 0) || 0;
  const hitlPaused = Boolean(resObj.hitl_paused === true || resObj.status === 'paused_hitl');
  const blocked508128Advisory = String(
    resObj.blocked_508128_advisory || resObj.advisory_508128 || ''
  );
  const results = Array.isArray(resObj.results) ? resObj.results : [];
  const markdown = formatSavePortalDraftsMarkdown(resObj, toolArgs);

  return {
    status: resObj.error ? 'error' : String(resObj.status || 'completed'),
    portal_drafts_url: portalDraftsUrl,
    saved_count: savedCount,
    skipped_noise_count: skippedNoiseCount,
    skipped_duplicate_count: skippedDuplicateCount,
    hitl_paused: hitlPaused,
    blocked_508128_advisory: blocked508128Advisory,
    auto_submitted: false,
    submission_allowed: false,
    auto_submit_forbidden: true,
    draft_only_hitl_enforced: true,
    results,
    data: resObj,
    markdown,
  };
}

const RAPTOR_VALID_MODES = Object.freeze([
  'scan',
  'all',
  'agentic',
  'codeql',
  'sca',
  'crypto',
  'openant',
]);

const RAPTOR_QUERY_TOOLS = new Set([
  'raptor_status',
  'raptor_doctor',
  'raptor_list_findings',
  'raptor_describe_target',
]);

function stripSurroundingQuotes(value) {
  const s = String(value || '').trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    return s.slice(1, -1).trim();
  }
  return s;
}

function tokenizeRaptorPrompt(rawPrompt) {
  const text = String(rawPrompt || '').trim();
  if (!text) return [];
  const tokens = [];
  let current = '';
  let quoteChar = '';
  let hasToken = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoteChar) {
      if (ch === quoteChar) {
        quoteChar = '';
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quoteChar = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function parseRaptorIntFlag(rawVal, flagName, minVal, maxVal) {
  const str = String(rawVal === undefined || rawVal === null ? '' : rawVal).trim();
  if (!/^-?\d+$/.test(str)) {
    return { error: `Invalid integer value for ${flagName}: '${str}'` };
  }
  const num = Number(str);
  if (!Number.isInteger(num) || num < minVal || num > maxVal) {
    return { error: `${flagName} must be between ${minVal} and ${maxVal} (got ${str})` };
  }
  return { value: num };
}

function parseRaptorChatCommand(command = '', prompt = '', opts = {}) {
  const cmd = String(command || '').trim().replace(/^\/+/, '').toLowerCase();
  const tokens = tokenizeRaptorPrompt(prompt);

  let authorized = false;
  let explicitPort = null;
  let explicitTls = null;
  let includeCodeql = false;
  let extended = false;
  let model = '';
  let policyGroups = '';
  let languages = '';
  let mode = 'scan';
  let maxItems = 50;
  let timeoutSec = null;
  let targetFlag = '';
  let sarifFlag = '';
  let binaryFlag = '';
  const positional = [];

  const valueFlags = new Set([
    '--port',
    '--model',
    '--policy-groups',
    '--languages',
    '--mode',
    '--max-items',
    '--limit',
    '--timeout',
    '--timeout-sec',
    '--target',
    '--folder',
    '--repo',
    '--sarif',
    '--binary',
  ]);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();

    if (lower === '--authorized') {
      authorized = true;
      continue;
    }
    if (lower === '--http') {
      explicitTls = false;
      continue;
    }
    if (lower === '--https') {
      explicitTls = true;
      continue;
    }
    if (lower === '--codeql') {
      includeCodeql = true;
      continue;
    }
    if (lower === '--extended') {
      extended = true;
      continue;
    }

    let flagName = '';
    let flagVal = null;
    const eqIdx = tok.indexOf('=');
    if (tok.startsWith('--') && eqIdx > 2) {
      const candidateFlag = tok.slice(0, eqIdx).toLowerCase();
      if (valueFlags.has(candidateFlag)) {
        flagName = candidateFlag;
        flagVal = stripSurroundingQuotes(tok.slice(eqIdx + 1));
      }
    } else if (valueFlags.has(lower)) {
      flagName = lower;
      if (i + 1 >= tokens.length) {
        return { tool: null, args: {}, summary: '', error: `Missing value for flag ${flagName}` };
      }
      i += 1;
      flagVal = stripSurroundingQuotes(tokens[i]);
    }

    if (flagName) {
      if (flagName === '--port') {
        const parsedPort = parseRaptorIntFlag(flagVal, '--port', 1, 65535);
        if (parsedPort.error) return { tool: null, args: {}, summary: '', error: parsedPort.error };
        explicitPort = parsedPort.value;
      } else if (flagName === '--model') {
        model = flagVal;
      } else if (flagName === '--policy-groups') {
        policyGroups = flagVal;
      } else if (flagName === '--languages') {
        languages = flagVal;
      } else if (flagName === '--mode') {
        const normMode = flagVal.toLowerCase();
        if (!RAPTOR_VALID_MODES.includes(normMode)) {
          return {
            tool: null,
            args: {},
            summary: '',
            error: `Invalid --mode '${flagVal}'. Expected one of: ${RAPTOR_VALID_MODES.join(', ')}`,
          };
        }
        mode = normMode;
      } else if (flagName === '--max-items' || flagName === '--limit') {
        const parsedMax = parseRaptorIntFlag(flagVal, flagName, 1, 10000);
        if (parsedMax.error) return { tool: null, args: {}, summary: '', error: parsedMax.error };
        maxItems = parsedMax.value;
      } else if (flagName === '--timeout' || flagName === '--timeout-sec') {
        const parsedTo = parseRaptorIntFlag(flagVal, flagName, 1, 86400);
        if (parsedTo.error) return { tool: null, args: {}, summary: '', error: parsedTo.error };
        timeoutSec = parsedTo.value;
      } else if (flagName === '--target' || flagName === '--folder' || flagName === '--repo') {
        targetFlag = flagVal;
      } else if (flagName === '--sarif') {
        sarifFlag = flagVal;
      } else if (flagName === '--binary') {
        binaryFlag = flagVal;
      }
      continue;
    }

    positional.push(stripSurroundingQuotes(tok));
  }

  const positionalTarget = stripSurroundingQuotes(positional.join(' '));
  const workspaceFallback = opts && opts.workspaceFolder ? stripSurroundingQuotes(opts.workspaceFolder) : '';
  const existsFn = opts && typeof opts.existsSync === 'function' ? opts.existsSync : fs.existsSync;

  const buildHostSpec = (rawHost) => {
    const cleanHost = stripSurroundingQuotes(rawHost);
    if (!cleanHost) {
      return { error: 'Missing host for @raptor /host (e.g., @raptor /host example.com or example.com:8443).' };
    }
    let host = '';
    let port = explicitPort !== null ? explicitPort : 443;
    let schemeTls = null;

    if (/^https?:\/\//i.test(cleanHost)) {
      let parsedUrl;
      try {
        parsedUrl = new URL(cleanHost);
      } catch (_) {
        return { error: `Invalid host URL: '${cleanHost}'` };
      }
      host = parsedUrl.hostname;
      schemeTls = parsedUrl.protocol.toLowerCase() === 'https:';
      if (explicitPort === null) {
        port = parsedUrl.port ? Number(parsedUrl.port) : (schemeTls ? 443 : 80);
      }
    } else {
      const colonMatches = cleanHost.match(/:/g);
      if (colonMatches && colonMatches.length === 1) {
        const parts = cleanHost.split(':');
        host = parts[0].trim();
        if (explicitPort === null) {
          const parsedInlinePort = parseRaptorIntFlag(parts[1], 'host port', 1, 65535);
          if (parsedInlinePort.error) return { error: parsedInlinePort.error };
          port = parsedInlinePort.value;
        }
      } else {
        host = cleanHost.replace(/^\/+|\/+$/g, '');
      }
    }

    if (!host) {
      return { error: `Could not extract hostname from '${cleanHost}'` };
    }
    let useTls;
    if (explicitTls !== null) {
      useTls = explicitTls;
    } else if (schemeTls !== null && explicitPort === null) {
      useTls = schemeTls;
    } else {
      useTls = port !== 80;
    }
    return {
      tool: 'raptor_scan_host',
      args: {
        host,
        port,
        use_tls: useTls,
        authorized,
        timeout_sec: timeoutSec !== null ? timeoutSec : 600,
      },
      summary: `RAPTOR host scan on ${host}:${port} (tls=${useTls}, authorized=${authorized})`,
    };
  };

  const buildUrlSpec = (rawUrl) => {
    const cleanUrl = stripSurroundingQuotes(rawUrl);
    if (!cleanUrl) {
      return { error: 'Missing URL for @raptor /url (e.g., @raptor /url https://example.com).' };
    }
    if (!/^https?:\/\//i.test(cleanUrl)) {
      return { error: `Invalid URL '${cleanUrl}': must start with http:// or https://.` };
    }
    return {
      tool: 'raptor_scan_url',
      args: {
        url: cleanUrl,
        authorized,
        timeout_sec: timeoutSec !== null ? timeoutSec : 600,
      },
      summary: `RAPTOR URL scan on ${cleanUrl} (authorized=${authorized})`,
    };
  };

  const buildSarifSpec = (rawSarif, rawTarget) => {
    const cleanSarif = stripSurroundingQuotes(rawSarif);
    if (!cleanSarif) {
      return { error: 'Missing SARIF path for @raptor /analyze (e.g., @raptor /analyze results.sarif).' };
    }
    const cleanTarget = stripSurroundingQuotes(rawTarget);
    return {
      tool: 'raptor_analyze_sarif',
      args: {
        sarif_path: cleanSarif,
        target_path: cleanTarget,
        model,
        timeout_sec: timeoutSec !== null ? timeoutSec : 900,
      },
      summary: `RAPTOR SARIF analysis on ${cleanSarif}`,
    };
  };

  const buildBinarySpec = (rawBin) => {
    const cleanBin = stripSurroundingQuotes(rawBin);
    if (!cleanBin) {
      return { error: 'Missing binary path for @raptor /binary (e.g., @raptor /binary C:\\path\\to\\app.exe).' };
    }
    return {
      tool: 'raptor_binary',
      args: {
        binary_path: cleanBin,
        timeout_sec: timeoutSec !== null ? timeoutSec : 600,
      },
      summary: `RAPTOR binary analysis on ${cleanBin}`,
    };
  };

  const resolveFolderTarget = () => stripSurroundingQuotes(targetFlag || positionalTarget || workspaceFallback);

  if (cmd === 'status') {
    return { tool: 'raptor_status', args: {}, summary: 'RAPTOR MCP status' };
  }
  if (cmd === 'doctor') {
    return { tool: 'raptor_doctor', args: {}, summary: 'RAPTOR environment diagnostics' };
  }
  if (cmd === 'findings') {
    return {
      tool: 'raptor_list_findings',
      args: { max_items: maxItems },
      summary: `RAPTOR recorded findings (max ${maxItems})`,
    };
  }
  if (cmd === 'describe') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target path for @raptor /describe (pass a folder or open a workspace).' };
    }
    return {
      tool: 'raptor_describe_target',
      args: { target_path: targetPath },
      summary: `RAPTOR target inventory for ${targetPath}`,
    };
  }
  if (cmd === 'folder' || cmd === 'scan') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: `Missing target folder for @raptor /${cmd} (pass a folder path or open a workspace).` };
    }
    return {
      tool: 'raptor_scan_folder',
      args: {
        target_path: targetPath,
        mode,
        policy_groups: policyGroups,
        include_codeql: includeCodeql,
        model,
        timeout_sec: timeoutSec !== null ? timeoutSec : 1800,
      },
      summary: `RAPTOR folder scan (${mode}) on ${targetPath}`,
    };
  }
  if (cmd === 'all') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target folder for @raptor /all (pass a folder path or open a workspace).' };
    }
    return {
      tool: 'raptor_scan_all',
      args: {
        target_path: targetPath,
        include_codeql: includeCodeql,
        model,
        timeout_sec: timeoutSec !== null ? timeoutSec : 1800,
      },
      summary: `RAPTOR full-suite scan on ${targetPath}`,
    };
  }
  if (cmd === 'agentic') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target folder for @raptor /agentic (pass a folder path or open a workspace).' };
    }
    return {
      tool: 'raptor_agentic',
      args: {
        target_path: targetPath,
        model,
        policy_groups: policyGroups,
        include_codeql: includeCodeql,
        timeout_sec: timeoutSec !== null ? timeoutSec : 1800,
      },
      summary: `RAPTOR agentic SAST (--no-exploits enforced) on ${targetPath}`,
    };
  }
  if (cmd === 'codeql') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target folder for @raptor /codeql (pass a folder path or open a workspace).' };
    }
    return {
      tool: 'raptor_codeql',
      args: {
        target_path: targetPath,
        languages,
        extended,
        timeout_sec: timeoutSec !== null ? timeoutSec : 1800,
      },
      summary: `RAPTOR CodeQL analysis on ${targetPath}`,
    };
  }
  if (cmd === 'sca') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target folder for @raptor /sca (pass a folder path or open a workspace).' };
    }
    return {
      tool: 'raptor_sca',
      args: {
        target_path: targetPath,
        timeout_sec: timeoutSec !== null ? timeoutSec : 600,
      },
      summary: `RAPTOR SCA dependency audit on ${targetPath}`,
    };
  }
  if (cmd === 'crypto') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target folder for @raptor /crypto (pass a folder path or open a workspace).' };
    }
    return {
      tool: 'raptor_crypto',
      args: {
        target_path: targetPath,
        timeout_sec: timeoutSec !== null ? timeoutSec : 600,
      },
      summary: `RAPTOR cryptography / CBOM audit on ${targetPath}`,
    };
  }
  if (cmd === 'openant') {
    const targetPath = resolveFolderTarget();
    if (!targetPath) {
      return { tool: null, args: {}, summary: '', error: 'Missing target folder for @raptor /openant (pass a folder path or open a workspace).' };
    }
    return {
      tool: 'raptor_openant',
      args: {
        target_path: targetPath,
        timeout_sec: timeoutSec !== null ? timeoutSec : 900,
      },
      summary: `RAPTOR OpenAnt semantic audit on ${targetPath}`,
    };
  }
  if (cmd === 'analyze') {
    const sarifPath = sarifFlag || positionalTarget;
    const targetPath = targetFlag || (sarifFlag ? positionalTarget : '');
    const resSpec = buildSarifSpec(sarifPath, targetPath);
    if (resSpec.error) return Object.assign({ tool: null, args: {}, summary: '' }, resSpec);
    return resSpec;
  }
  if (cmd === 'binary') {
    const binPath = binaryFlag || positionalTarget;
    const resSpec = buildBinarySpec(binPath);
    if (resSpec.error) return Object.assign({ tool: null, args: {}, summary: '' }, resSpec);
    return resSpec;
  }
  if (cmd === 'url') {
    const resSpec = buildUrlSpec(targetFlag || positionalTarget);
    if (resSpec.error) return Object.assign({ tool: null, args: {}, summary: '' }, resSpec);
    return resSpec;
  }
  if (cmd === 'host') {
    const resSpec = buildHostSpec(targetFlag || positionalTarget);
    if (resSpec.error) return Object.assign({ tool: null, args: {}, summary: '' }, resSpec);
    return resSpec;
  }

  if (cmd === '') {
    const autoTarget = stripSurroundingQuotes(sarifFlag || binaryFlag || targetFlag || positionalTarget);
    if (!autoTarget) {
      return { tool: null, args: {}, summary: 'RAPTOR Help', helpOnly: true };
    }
    if (sarifFlag || /\.sarif(?:\.json)?$/i.test(autoTarget)) {
      const resSpec = buildSarifSpec(sarifFlag || autoTarget, targetFlag || '');
      return resSpec.error ? Object.assign({ tool: null, args: {}, summary: '' }, resSpec) : resSpec;
    }
    if (binaryFlag || /\.(?:exe|dll|so|dylib|elf|bin|apk)$/i.test(autoTarget)) {
      const resSpec = buildBinarySpec(binaryFlag || autoTarget);
      return resSpec.error ? Object.assign({ tool: null, args: {}, summary: '' }, resSpec) : resSpec;
    }
    if (/^https?:\/\//i.test(autoTarget)) {
      const resSpec = buildUrlSpec(autoTarget);
      return resSpec.error ? Object.assign({ tool: null, args: {}, summary: '' }, resSpec) : resSpec;
    }
    const looksLikePath = (
      autoTarget === '.'
      || autoTarget.startsWith('./')
      || autoTarget.startsWith('../')
      || autoTarget.startsWith('.\\')
      || autoTarget.startsWith('..\\')
      || /^[A-Za-z]:[\\/]/.test(autoTarget)
      || autoTarget.includes('\\')
      || autoTarget.startsWith('/')
      || Boolean(existsFn && existsFn(autoTarget))
    );
    if (looksLikePath) {
      return {
        tool: 'raptor_scan_folder',
        args: {
          target_path: autoTarget,
          mode,
          policy_groups: policyGroups,
          include_codeql: includeCodeql,
          model,
          timeout_sec: timeoutSec !== null ? timeoutSec : 1800,
        },
        summary: `RAPTOR folder scan (${mode}) on ${autoTarget}`,
      };
    }
    if (/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(autoTarget)) {
      const resSpec = buildHostSpec(autoTarget);
      return resSpec.error ? Object.assign({ tool: null, args: {}, summary: '' }, resSpec) : resSpec;
    }
    return {
      tool: 'raptor_scan_folder',
      args: {
        target_path: autoTarget,
        mode,
        policy_groups: policyGroups,
        include_codeql: includeCodeql,
        model,
        timeout_sec: timeoutSec !== null ? timeoutSec : 1800,
      },
      summary: `RAPTOR folder scan (${mode}) on ${autoTarget}`,
    };
  }

  return {
    tool: null,
    args: {},
    summary: '',
    error: `Unknown @raptor command '/${cmd}'. Run \`@raptor\` or \`@help /raptor\` for supported commands.`,
  };
}

function sanitizeMarkdownCell(value, maxLen = 140) {
  const clean = String(value === undefined || value === null ? '' : value)
    .replace(/\r?\n+/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

function formatRaptorToolResultMarkdown(parsed, res) {
  const p = parsed && typeof parsed === 'object' ? parsed : {};
  const toolName = String(p.tool || 'raptor');
  const args = p.args && typeof p.args === 'object' ? p.args : {};
  const data = res && typeof res === 'object' ? res : { raw_text: String(res || '') };

  if (data.error) {
    const errText = String(data.error).trim();
    const needsAuth = /(?:authorized|PermissionError|authorization)/i.test(errText);
    const lines = [
      needsAuth
        ? `### 🔒 RAPTOR Authorization Required (\`${toolName}\`)`
        : `### ❌ RAPTOR Error (\`${toolName}\`)`,
      '',
      `- **Error:** ${errText}`,
    ];
    if (needsAuth) {
      lines.push(
        '',
        '> **Authorization Required:** Remote URL and host audits default to `authorized: false` for safety. Confirm you have explicit written authorization for the target, then re-run with `--authorized` (e.g., `@raptor /url https://example.com --authorized`).'
      );
    }
    return lines.join('\n');
  }

  const statusVal = String(data.status || (data.ok === false ? 'error' : 'ok'));
  const modeVal = data.mode || args.mode || '';
  const targetVal = data.target_path || data.target || data.url || data.sarif_path || data.binary_path
    || (data.host ? `${data.host}:${data.port || args.port || 443}` : '')
    || args.target_path || args.url || args.sarif_path || args.binary_path
    || (args.host ? `${args.host}:${args.port || 443}` : '');
  const durationVal = data.duration_sec !== undefined
    ? `${data.duration_sec}s`
    : (data.duration_ms !== undefined ? `${data.duration_ms}ms` : '');

  const findings = Array.isArray(data.findings)
    ? data.findings
    : (Array.isArray(data.items) ? data.items : (Array.isArray(data.results) ? data.results : []));
  const findingsCount = data.findings_count !== undefined
    ? Number(data.findings_count)
    : (data.total_findings !== undefined ? Number(data.total_findings) : (findings.length > 0 ? findings.length : null));

  const lines = [
    `### 🦅 RAPTOR Security (\`${toolName}\`)`,
    '',
    `- **Status:** \`${statusVal}\`${modeVal ? ` · **Mode:** \`${modeVal}\`` : ''}${data.returncode !== undefined ? ` · **Exit:** \`${data.returncode}\`` : ''}${durationVal ? ` · **Duration:** \`${durationVal}\`` : ''}`,
  ];
  if (targetVal) {
    lines.push(`- **Target:** \`${targetVal}\``);
  }
  if (findingsCount !== null && Number.isFinite(findingsCount)) {
    lines.push(`- **Findings:** \`${findingsCount}\``);
  }
  if (data.sarif_path && data.sarif_path !== targetVal) {
    lines.push(`- **SARIF:** \`${data.sarif_path}\``);
  }

  if (findings.length > 0) {
    const top = findings.slice(0, 15);
    lines.push(
      '',
      '| # | Severity | Finding / Rule | Location |',
      '|---|---|---|---|'
    );
    top.forEach((f, idx) => {
      const item = f && typeof f === 'object' ? f : { title: String(f) };
      const sev = sanitizeMarkdownCell(item.severity || item.level || item.risk || 'info', 24);
      const title = sanitizeMarkdownCell(item.title || item.rule_id || item.rule || item.name || item.message || 'Finding', 90);
      const loc = item.file || item.path || item.location || item.uri || item.url || '';
      const lineNo = item.line || item.start_line || '';
      const locText = sanitizeMarkdownCell(lineNo && loc ? `${loc}:${lineNo}` : (loc || '-'), 90);
      lines.push(`| ${idx + 1} | \`${sev}\` | ${title} | \`${locText}\` |`);
    });
    if (findings.length > 15) {
      lines.push('', `_...and ${findings.length - 15} more finding(s)._`);
    }
  } else {
    const previewObj = Object.assign({}, data);
    delete previewObj.status;
    const keys = Object.keys(previewObj);
    if (keys.length > 0) {
      let jsonStr = JSON.stringify(previewObj, null, 2);
      if (jsonStr.length > 2400) {
        jsonStr = `${jsonStr.slice(0, 2400)}\n... (truncated)`;
      }
      lines.push('', '```json', jsonStr, '```');
    }
  }

  return lines.join('\n');
}

async function runRaptorChatCommandAsync(command = '', prompt = '', opts = {}) {
  const parsed = parseRaptorChatCommand(command, prompt, opts);
  if (parsed.helpOnly) {
    return {
      status: 'ok',
      helpOnly: true,
      tool: null,
      args: {},
      markdown: buildHugosHelpMarkdown('raptor', { packageJsonPath: opts.packageJsonPath }),
    };
  }
  if (parsed.error) {
    return {
      status: 'error',
      error: parsed.error,
      tool: null,
      args: {},
      markdown: [
        '### ❌ RAPTOR Command Error',
        '',
        `- **Error:** ${parsed.error}`,
        '',
        'Run `@raptor` or `@help /raptor` for supported commands, flags, and auto-routing examples.',
      ].join('\n'),
    };
  }

  const lane = RAPTOR_QUERY_TOOLS.has(parsed.tool) ? 'query' : 'exec';
  const argTimeoutMs = parsed.args && parsed.args.timeout_sec ? Number(parsed.args.timeout_sec) * 1000 : 0;
  const timeoutMs = Number(
    opts.timeoutMs || (argTimeoutMs > 0 ? Math.max(argTimeoutMs + 15000, 30000) : (lane === 'query' ? 30000 : 1800000))
  );
  const invokeMcp = typeof opts.invokeMcpOverride === 'function'
    ? opts.invokeMcpOverride
    : invokeRfcHuntMcpToolAsync;

  const invokeOpts = Object.assign({}, opts, {
    lane,
    timeoutMs,
  });

  try {
    const res = await invokeMcp('raptor', parsed.tool, parsed.args, invokeOpts);
    const markdown = formatRaptorToolResultMarkdown(parsed, res);
    return {
      status: res && res.error ? 'error' : 'ok',
      tool: parsed.tool,
      args: parsed.args,
      data: res,
      markdown,
    };
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    const markdown = formatRaptorToolResultMarkdown(parsed, { error: errMsg });
    return {
      status: 'error',
      error: errMsg,
      tool: parsed.tool,
      args: parsed.args,
      markdown,
    };
  }
}

const FORMAL_PROVER_COMMANDS = Object.freeze([
  'validate',
  'provision',
  'status',
  'lean4',
  'rocq',
  'isabelle',
  'fstar',
  'dafny',
  'verus',
  'kani',
  'aeneas',
  'all',
  'diff-fuzz',
  'signal-shield',
]);

const FORMAL_COMMAND_ALIASES = Object.freeze({
  diff_fuzz: 'diff-fuzz',
  'diff-fuzzer': 'diff-fuzz',
  diff_fuzzer: 'diff-fuzz',
  fuzz: 'diff-fuzz',
  signal_shield: 'signal-shield',
  shield: 'signal-shield',
});

const FORMAL_DIFF_FUZZ_SUITE_ALIASES = Object.freeze({
  all: 'all',
  rfc9112: 'rfc9112_http_framing',
  rfc9112_http_framing: 'rfc9112_http_framing',
  jwt: 'jwt_oidc_protocol',
  jwt_oidc_protocol: 'jwt_oidc_protocol',
  crypto: 'crypto_hacl_bounds',
  crypto_hacl_bounds: 'crypto_hacl_bounds',
  path: 'path_uri_normalization',
  path_uri_normalization: 'path_uri_normalization',
});

const FORMAL_COMMAND_TO_PROVER_ID = Object.freeze({
  lean4: 'lean4_ecosystem',
  rocq: 'rocq_mathcomp',
  isabelle: 'isabelle_hol',
  fstar: 'fstar_hacl',
  dafny: 'dafny',
  verus: 'verus',
  kani: 'kani',
  aeneas: 'aeneas_charon',
});

const FALLBACK_FORMAL_COMMANDS = Object.freeze([
  { name: 'validate', description: 'Run multi-prover formal validation on a file or repo target' },
  { name: 'provision', description: 'Provision formal verification stack (Z3, Lean 4, SciLean, Dafny, Verus, Kani, Aeneas, Rocq, Isabelle, F*)' },
  { name: 'status', description: 'Show availability status across all formal theorem provers & libraries' },
  { name: 'lean4', description: 'Validate with Lean 4 (Mathlib, CSLib, SciLean, PaperLib)' },
  { name: 'rocq', description: 'Validate with Rocq / Coq + MathComp' },
  { name: 'isabelle', description: 'Validate with Isabelle/HOL + Archive of Formal Proofs (AFP)' },
  { name: 'fstar', description: 'Validate with F* + Z3 + HACL* / Low*' },
  { name: 'dafny', description: 'Validate with Dafny SMT/Boogie verifier' },
  { name: 'verus', description: 'Validate Rust specifications with Verus SMT verifier' },
  { name: 'kani', description: 'Validate Rust code with Kani bounded model checker' },
  { name: 'aeneas', description: 'Translate & verify Rust via Charon MIR->LLBC + Aeneas->Lean 4' },
  { name: 'all', description: 'Run all applicable formal provers on a file or repository' },
  { name: 'diff-fuzz', description: 'Run formal-spec differential fuzzer across Python/JS/TS/HTTP + PatchDelta (RFC 9112, JWT/OIDC, HACL* crypto, path confinement)' },
  { name: 'signal-shield', description: 'Run Formal Signal Shield prover-backed false-positive refutation & anti-cheat verification (Theorems 13-14)' },
]);

function _validateFormalTargetArg(rawVal, label = 'target') {
  const s = stripSurroundingQuotes(rawVal || '').trim();
  if (!s) return { value: '' };
  if (s.startsWith('-') || /[\x00-\x1f\x7f]/.test(s)) {
    return { error: `Invalid ${label} '${s}': must not start with '-' or contain control characters` };
  }
  return { value: s };
}

function _scanBalancedJsonEnd(str, startIdx) {
  const openCh = str[startIdx];
  const closeCh = openCh === '[' ? ']' : (openCh === '{' ? '}' : '');
  if (!closeCh) return -1;
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = startIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ']' || ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return i + 1;
      }
    }
  }
  return -1;
}

function tokenizeFormalPrompt(rawPrompt = '') {
  const s = String(rawPrompt || '');
  const out = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    while (i < n && /\s/.test(s[i])) i += 1;
    if (i >= n) break;

    if (s[i] === '[' || s[i] === '{') {
      const endIdx = _scanBalancedJsonEnd(s, i);
      if (endIdx > i) {
        out.push(s.slice(i, endIdx));
        i = endIdx;
        continue;
      }
    }

    if (s[i] === "'" || s[i] === '"') {
      const q = s[i];
      i += 1;
      let buf = '';
      while (i < n && s[i] !== q) {
        if (q === '"' && s[i] === '\\' && i + 1 < n && s[i + 1] === '"') {
          buf += '"';
          i += 2;
          continue;
        }
        buf += s[i];
        i += 1;
      }
      if (i < n && s[i] === q) i += 1;
      out.push(buf);
      continue;
    }

    let tok = '';
    while (i < n && !/\s/.test(s[i])) {
      tok += s[i];
      i += 1;
      if (tok.startsWith('--') && tok.endsWith('=') && i < n) {
        if (s[i] === '[' || s[i] === '{') {
          const endIdx = _scanBalancedJsonEnd(s, i);
          if (endIdx > i) {
            tok += s.slice(i, endIdx);
            i = endIdx;
            break;
          }
        } else if (s[i] === "'" || s[i] === '"') {
          const q = s[i];
          i += 1;
          while (i < n && s[i] !== q) {
            if (q === '"' && s[i] === '\\' && i + 1 < n && s[i + 1] === '"') {
              tok += '"';
              i += 2;
              continue;
            }
            tok += s[i];
            i += 1;
          }
          if (i < n && s[i] === q) i += 1;
          break;
        }
      }
    }
    if (tok) out.push(tok);
  }
  return out;
}

function parseFormalChatCommand(command = '', prompt = '', options = {}) {
  let effCmd = String(command || '').trim().replace(/^\/+/, '').toLowerCase();
  if (Object.prototype.hasOwnProperty.call(FORMAL_COMMAND_ALIASES, effCmd)) {
    effCmd = FORMAL_COMMAND_ALIASES[effCmd];
  }
  const rawPromptStr = String(prompt || '');
  if (/[\x00-\x1f\x7f]/.test(rawPromptStr)) {
    return { action: 'error', tool: null, proverId: null, args: {}, error: 'Invalid formal prompt: control characters are not allowed' };
  }
  const tokens = tokenizeFormalPrompt(rawPromptStr);

  if (effCmd === 'help' || tokens.some((t) => t === '--help' || t === '-h')) {
    return {
      helpOnly: true,
      action: 'help',
      tool: null,
      proverId: null,
      args: {},
      markdown: buildHugosHelpMarkdown('formal', { packageJsonPath: options.packageJsonPath }),
    };
  }

  let positional = [];
  let targetFlag = '';
  let fileFlag = '';
  let titleFlag = '';
  let proversFlag = '';
  let suiteFlag = 'all';
  let findingsFlag = '';
  let auditOutFlag = '';
  let verifyPatchDelta = false;
  let authorizedFlag = false;
  let runLiveProver = true;
  let includeDocker = true;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const lower = tok.toLowerCase();
    if (lower === '--no-docker') {
      includeDocker = false;
      continue;
    }
    if (lower === '--verify-patch-delta' || lower === '--verify_patch_delta') {
      verifyPatchDelta = true;
      continue;
    }
    if (lower === '--no-verify-patch-delta' || lower === '--no_verify_patch_delta') {
      verifyPatchDelta = false;
      continue;
    }
    if (lower === '--authorized') {
      authorizedFlag = true;
      continue;
    }
    if (lower === '--no-live-prover' || lower === '--no_live_prover') {
      runLiveProver = false;
      continue;
    }
    const eqIdx = tok.indexOf('=');
    let flagName = '';
    let flagVal = '';
    if (tok.startsWith('--') && eqIdx > 2) {
      flagName = tok.slice(0, eqIdx).toLowerCase();
      flagVal = stripSurroundingQuotes(tok.slice(eqIdx + 1));
    } else if ([
      '--target', '--repo', '--repo-root', '--file', '--title', '--provers',
      '--suite', '--findings', '--findings-json', '--audit-out', '--audit-output-path',
    ].includes(lower)) {
      flagName = lower;
      if (i + 1 >= tokens.length) {
        return { action: 'error', tool: null, proverId: null, args: {}, error: `Missing value for flag ${flagName}` };
      }
      i += 1;
      flagVal = stripSurroundingQuotes(tokens[i]);
    }
    if (flagName === '--target' || flagName === '--repo' || flagName === '--repo-root') {
      targetFlag = flagVal;
    } else if (flagName === '--file') {
      fileFlag = flagVal;
    } else if (flagName === '--title') {
      titleFlag = flagVal;
    } else if (flagName === '--provers') {
      proversFlag = flagVal;
    } else if (flagName === '--suite') {
      suiteFlag = flagVal;
    } else if (flagName === '--findings' || flagName === '--findings-json') {
      findingsFlag = flagVal;
    } else if (flagName === '--audit-out' || flagName === '--audit-output-path') {
      auditOutFlag = flagVal;
    } else if (tok.startsWith('-')) {
      return { action: 'error', tool: null, proverId: null, args: {}, error: `Unknown or unsafe flag '${tok}'` };
    } else {
      positional.push(tok);
    }
  }

  if (!effCmd && positional.length > 0) {
    const firstLow = positional[0].toLowerCase();
    const mappedFirst = Object.prototype.hasOwnProperty.call(FORMAL_COMMAND_ALIASES, firstLow)
      ? FORMAL_COMMAND_ALIASES[firstLow]
      : firstLow;
    if (FORMAL_PROVER_COMMANDS.includes(mappedFirst)) {
      effCmd = mappedFirst;
      positional.shift();
    }
  }
  if (!effCmd && positional.length === 0 && !targetFlag && !fileFlag && !findingsFlag) {
    return {
      helpOnly: true,
      action: 'help',
      tool: null,
      proverId: null,
      args: {},
      markdown: buildHugosHelpMarkdown('formal', { packageJsonPath: options.packageJsonPath }),
    };
  }
  if (!effCmd) {
    effCmd = 'validate';
  }
  if (!FORMAL_PROVER_COMMANDS.includes(effCmd)) {
    return {
      action: 'error',
      tool: null,
      proverId: null,
      args: {},
      error: `Unknown @formal command '${effCmd}'. Supported: ${FORMAL_PROVER_COMMANDS.join(', ')}`,
    };
  }

  if (effCmd === 'status') {
    return {
      action: 'status',
      proverId: null,
      tool: 'run_multi_prover_validation',
      args: { status_only: true },
    };
  }

  if (effCmd === 'provision') {
    return {
      action: 'provision',
      proverId: null,
      tool: 'rfchunt_provision_tools',
      args: { install_missing: true, include_formal_stack: true, include_docker: includeDocker },
    };
  }

  if (effCmd === 'diff-fuzz') {
    const rawTarget = targetFlag || fileFlag || positional[0] || String(options.workspaceFolder || '').trim() || '.';
    const checkedTarget = _validateFormalTargetArg(rawTarget, 'target_path');
    if (checkedTarget.error) {
      return { action: 'error', tool: null, proverId: null, args: {}, error: checkedTarget.error };
    }
    const rawSuiteLow = String(suiteFlag || 'all').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(FORMAL_DIFF_FUZZ_SUITE_ALIASES, rawSuiteLow)) {
      return {
        action: 'error',
        tool: null,
        proverId: null,
        args: {},
        error: `Unknown diff-fuzz suite '${suiteFlag}'. Supported: all, rfc9112_http_framing, jwt_oidc_protocol, crypto_hacl_bounds, path_uri_normalization`,
      };
    }
    return {
      action: 'diff-fuzz',
      proverId: null,
      tool: 'run_formal_diff_fuzzer',
      args: {
        target_path: checkedTarget.value,
        suite: FORMAL_DIFF_FUZZ_SUITE_ALIASES[rawSuiteLow],
        verify_patch_delta: verifyPatchDelta,
        authorized: authorizedFlag,
      },
    };
  }

  if (effCmd === 'signal-shield') {
    const rawFindings = findingsFlag || positional.join(' ').trim();
    if (!rawFindings) {
      return {
        action: 'error',
        tool: null,
        proverId: null,
        args: {},
        error: 'Missing findings JSON string or file path for @formal /signal-shield (pass --findings <path-or-json> or positional argument)',
      };
    }
    const cleanedFindings = stripSurroundingQuotes(rawFindings).trim();
    if (!cleanedFindings || /[\x00-\x1f\x7f]/.test(cleanedFindings) || (cleanedFindings.startsWith('-') && !cleanedFindings.startsWith('[') && !cleanedFindings.startsWith('{'))) {
      return { action: 'error', tool: null, proverId: null, args: {}, error: `Invalid findings_json '${cleanedFindings}'` };
    }
    const repoCandidate = targetFlag || String(options.workspaceFolder || '').trim() || '';
    const checkedRepo = _validateFormalTargetArg(repoCandidate, 'repo_root');
    if (checkedRepo.error) {
      return { action: 'error', tool: null, proverId: null, args: {}, error: checkedRepo.error };
    }
    const checkedAuditOut = _validateFormalTargetArg(auditOutFlag, 'audit_output_path');
    if (checkedAuditOut.error) {
      return { action: 'error', tool: null, proverId: null, args: {}, error: checkedAuditOut.error };
    }
    const shieldArgs = {
      findings_json: cleanedFindings,
      repo_root: checkedRepo.value,
      run_live_prover: runLiveProver,
    };
    if (checkedAuditOut.value) {
      shieldArgs.audit_output_path = checkedAuditOut.value;
    }
    return {
      action: 'signal-shield',
      proverId: null,
      tool: 'run_formal_signal_shield',
      args: shieldArgs,
    };
  }

  const rawCandidate = targetFlag || positional[0] || String(options.workspaceFolder || '').trim() || '.';
  const checkedTarget = _validateFormalTargetArg(rawCandidate, 'target');
  if (checkedTarget.error) {
    return { action: 'error', tool: null, proverId: null, args: {}, error: checkedTarget.error };
  }
  const checkedFile = _validateFormalTargetArg(fileFlag || positional[0] || '', 'file_path');
  if (checkedFile.error) {
    return { action: 'error', tool: null, proverId: null, args: {}, error: checkedFile.error };
  }

  const resolvedTarget = checkedTarget.value;
  const resolvedFile = checkedFile.value || resolvedTarget;
  const proverId = Object.prototype.hasOwnProperty.call(FORMAL_COMMAND_TO_PROVER_ID, effCmd)
    ? FORMAL_COMMAND_TO_PROVER_ID[effCmd]
    : null;
  let provers = null;
  if (proverId) {
    provers = [proverId];
  } else if (proversFlag) {
    provers = proversFlag.split(',').map((s) => s.trim()).filter(Boolean);
  }

  const args = {
    repo_path: resolvedTarget,
    finding: {
      title: titleFlag || (proverId
        ? `Formal verification (${proverId}) on ${path.basename(resolvedFile) || resolvedFile}`
        : `Multi-prover formal verification on ${path.basename(resolvedFile) || resolvedFile}`),
      file_path: resolvedFile,
    },
  };
  if (provers && provers.length > 0) {
    args.provers = provers;
  }

  return {
    action: 'validate',
    proverId,
    tool: 'run_multi_prover_validation',
    args,
  };
}

function formatFormalToolResultMarkdown(parsed, rawResult) {
  const res = rawResult && typeof rawResult === 'object' ? rawResult : {};
  const toolLabel = (parsed && parsed.tool) || 'run_multi_prover_validation';
  if (res.error) {
    return [
      `### ❌ \`@formal\` Error (\`${toolLabel}\`)`,
      '',
      `- **Error:** ${res.error}`,
      '',
      'Run `@formal /status` or `@help /formal` for usage and prover availability.',
    ].join('\n');
  }

  const action = (parsed && parsed.action) || 'validate';
  if (action === 'diff-fuzz' || toolLabel === 'run_formal_diff_fuzzer' || toolLabel === 'bb_formal_diff_fuzzer') {
    const discs = Array.isArray(res.discrepancies) ? res.discrepancies : [];
    const jsTsFiles = Number(res.js_ts_files_scanned || res.js_ts_targets_scanned || 0) || 0;
    const httpEndpoints = Number(res.http_endpoints_tested || res.http_targets_tested || 0) || 0;
    const patchDeltaCount = Number(
      res.patch_delta_certified_count != null
        ? res.patch_delta_certified_count
        : discs.filter((d) => d && d.patch_delta_certified === true).length
    ) || 0;
    const surfaceBits = [];
    if (jsTsFiles > 0) surfaceBits.push(`JS/TS Files: \`${jsTsFiles}\``);
    if (httpEndpoints > 0) surfaceBits.push(`HTTP Endpoints: \`${httpEndpoints}\``);
    const lines = [
      `### ⚖️ HugOS Formal-Spec Differential Fuzzer (\`${toolLabel}\`)`,
      '',
      `- **Status:** \`${res.status || 'completed'}\` · **Suite:** \`${res.suite || (parsed && parsed.args && parsed.args.suite) || 'all'}\``,
      `- **Target:** \`${res.target || (parsed && parsed.args && parsed.args.target_path) || '.'}\``,
      `- **Cases Executed:** \`${Number(res.cases_executed || 0)}\` · **Discrepancies:** \`${discs.length}\` · **Patch-Delta Certified:** \`${patchDeltaCount}\`${surfaceBits.length > 0 ? ` · ${surfaceBits.join(' · ')}` : ''}`,
    ];
    if (discs.length > 0) {
      lines.push('', '| # | Suite | Case | CWE | Severity | Target | Epistemic | Patch-Delta |', '|---|---|---|---|---|---|---|---|');
      discs.forEach((d, idx) => {
        const obj = d && typeof d === 'object' ? d : {};
        const tgt = sanitizeMarkdownCell(obj.target_symbol ? `${obj.target_file || ''}:${obj.target_symbol}` : (obj.target_file || '—'), 90);
        const pdBadge = obj.patch_delta_certified === true
          ? 'CERTIFIED'
          : (obj.patch_delta_status ? sanitizeMarkdownCell(obj.patch_delta_status, 24) : '—');
        lines.push(`| ${idx + 1} | \`${sanitizeMarkdownCell(obj.suite || '', 32)}\` | \`${sanitizeMarkdownCell(obj.case_id || '', 48)}\` | \`${sanitizeMarkdownCell(obj.cwe || '', 16)}\` | \`${sanitizeMarkdownCell(obj.severity || '', 16)}\` | \`${tgt}\` | \`${sanitizeMarkdownCell(obj.epistemic_status || 'PROVEN_RUNTIME', 24)}\` | \`${pdBadge}\` |`);
      });
    }
    return lines.join('\n');
  }

  if (action === 'signal-shield' || toolLabel === 'run_formal_signal_shield' || toolLabel === 'bb_formal_signal_shield') {
    const lines = [
      `### 🛡️ HugOS Formal Signal Shield (\`${toolLabel}\`)`,
      '',
      `- **Checked:** \`${Number(res.signal_shield_checked || 0)}\` · **Suppressed FP (REFUTED):** \`${Number(res.signal_shield_suppressed_fp || 0)}\``,
      `- **Fail-Closed Blocks:** stubs=\`${Number(res.signal_shield_blocked_stub_attempt || 0)}\`, bounded-only=\`${Number(res.signal_shield_blocked_bounded_attempt || 0)}\`, anti-cheat=\`${Number(res.signal_shield_blocked_anticheat || 0)}\``,
      '- **Lean 4 Theorems 13-14:** Only real-code grounded, anti-cheat clean, unbounded proofs refute findings; ungrounded/bounded/cheated proofs fail closed to `UNRESOLVED`.',
    ];
    const byProver = res.signal_shield_by_prover;
    if (byProver && typeof byProver === 'object' && Object.keys(byProver).length > 0) {
      lines.push('', '| Prover | Checked | Suppressed FP | Fail-Closed (UNRESOLVED) |', '|---|---|---|---|');
      for (const [pname, stats] of Object.entries(byProver)) {
        const st = stats && typeof stats === 'object' ? stats : {};
        lines.push(`| \`${pname}\` | \`${Number(st.checked || 0)}\` | \`${Number(st.suppressed || 0)}\` | \`${Number(st.blocked || 0)}\` |`);
      }
    }
    return lines.join('\n');
  }

  const inner = (res.multi_prover_status && typeof res.multi_prover_status === 'object')
    ? res.multi_prover_status
    : ((res.result && typeof res.result === 'object') ? res.result : res);

  const lines = [
    `### ⚖️ HugOS Multi-Prover Formal Verification (\`${action}\` · \`${toolLabel}\`)`,
    '',
  ];

  const verdictObj = (inner.verdict && typeof inner.verdict === 'object')
    ? inner.verdict
    : ((res.verdict && typeof res.verdict === 'object') ? res.verdict : {});
  const epistemic = inner.epistemic_status || res.epistemic_status || verdictObj.epistemic_status || (action === 'status' ? 'STATUS' : 'UNRESOLVED');
  const antiCheat = (inner.anti_cheat && typeof inner.anti_cheat === 'object')
    ? inner.anti_cheat
    : ((res.anti_cheat && typeof res.anti_cheat === 'object') ? res.anti_cheat : null);
  const antiCheatOk = inner.anti_cheat_passed !== undefined
    ? Boolean(inner.anti_cheat_passed)
    : (inner.clean !== undefined
      ? Boolean(inner.clean)
      : (res.anti_cheat_passed !== undefined
        ? Boolean(res.anti_cheat_passed)
        : (antiCheat && antiCheat.passed !== undefined ? Boolean(antiCheat.passed) : true)));
  const sorryCount = Number(
    inner.sorry_count !== undefined
      ? inner.sorry_count
      : (res.sorry_count !== undefined
        ? res.sorry_count
        : (antiCheat && antiCheat.sorry_count !== undefined ? antiCheat.sorry_count : 0))
  );

  lines.push(`- **Epistemic Verdict:** \`${epistemic}\``);
  if (action !== 'provision') {
    lines.push(`- **Anti-Cheat Gate:** \`${antiCheatOk ? 'PASSED' : 'FAILED'}\` (\`sorry/admit=${sorryCount}\`)`);
  }

  const leanLibs = Array.isArray(inner.lean4_libraries || res.lean4_libraries)
    ? (inner.lean4_libraries || res.lean4_libraries)
    : ['Mathlib', 'CSLib', 'SciLean', 'PaperLib'];
  lines.push(`- **Lean 4 Ecosystem:** ${leanLibs.map((l) => `\`${l}\``).join(', ')}`);

  const instCnt = inner.installed_count !== undefined ? inner.installed_count : res.installed_count;
  const totCnt = inner.total !== undefined ? inner.total : res.total;
  const availCnt = inner.available_count !== undefined ? inner.available_count : res.available_count;
  const totalCnt = inner.total_count !== undefined ? inner.total_count : res.total_count;
  if (instCnt !== undefined && totCnt !== undefined) {
    lines.push(`- **Provisioned / Available:** \`${instCnt}/${totCnt}\``);
  } else if (availCnt !== undefined && totalCnt !== undefined) {
    lines.push(`- **Prover Readiness:** \`${availCnt}/${totalCnt}\``);
  }

  let witnessRaw = inner.counterexample_witness
    || inner.counterexample
    || (inner.finding && (inner.finding.counterexample || inner.finding.formal_seed_inputs))
    || res.counterexample_witness
    || res.counterexample
    || verdictObj.counterexample;
  if (!witnessRaw && Array.isArray(inner.results)) {
    const withCe = inner.results.find((item) => item && typeof item === 'object' && item.counterexample && Object.keys(item.counterexample).length > 0);
    if (withCe) witnessRaw = withCe.counterexample;
  }
  if (witnessRaw && (typeof witnessRaw === 'string' ? witnessRaw.trim() : Object.keys(witnessRaw).length > 0)) {
    const witnessStr = typeof witnessRaw === 'string' ? witnessRaw : JSON.stringify(witnessRaw);
    lines.push(`- **Counterexample Witness:** \`${witnessStr.slice(0, 320)}\``);
  }

  const proverMap = inner.provers || inner.runtimes || inner.tools || inner.results || res.provers || res.runtimes || res.tools || res.results;
  if (proverMap && typeof proverMap === 'object') {
    lines.push('', '| Prover / Tool | Status | Detail |', '|---|---|---|');
    const entries = Array.isArray(proverMap)
      ? proverMap.map((item, idx) => [String((item && (item.prover || item.tool || item.tool_id)) || `prover_${idx}`), item])
      : Object.entries(proverMap);
    for (const [pname, pinfo] of entries) {
      const obj = pinfo && typeof pinfo === 'object' ? pinfo : { status: String(pinfo) };
      const st = obj.status || (obj.installed || obj.available ? 'ready' : 'unavailable');
      const det = String(obj.detail || obj.evidence || obj.path_or_source || obj.location || obj.method || '').slice(0, 140);
      lines.push(`| \`${pname}\` | \`${st}\` | ${det || '—'} |`);
    }
  }

  return lines.join('\n');
}

async function runFormalChatCommandAsync(command = '', prompt = '', options = {}) {
  const parsed = parseFormalChatCommand(command, prompt, options);
  if (parsed.helpOnly) {
    return {
      status: 'ok',
      helpOnly: true,
      action: 'help',
      tool: null,
      proverId: null,
      args: {},
      result: null,
      markdown: parsed.markdown,
    };
  }
  if (parsed.error) {
    return {
      status: 'error',
      error: parsed.error,
      action: parsed.action || 'error',
      tool: null,
      proverId: parsed.proverId || null,
      args: {},
      result: null,
      markdown: formatFormalToolResultMarkdown(parsed, { error: parsed.error }),
    };
  }

  const bbToolMap = {
    run_multi_prover_validation: 'bb_multi_prover_verify',
    run_formal_diff_fuzzer: 'bb_formal_diff_fuzzer',
    run_formal_signal_shield: 'bb_formal_signal_shield',
  };
  const useBugBounty = Boolean(options.useBugBountyServer) && Object.prototype.hasOwnProperty.call(bbToolMap, parsed.tool);
  const serverName = useBugBounty ? 'rfchunt-bugbounty' : 'rfchunt';
  const toolName = useBugBounty ? bbToolMap[parsed.tool] : parsed.tool;
  const lane = parsed.action === 'status' ? 'query' : 'exec';
  const invokeMcp = typeof options.invokeMcpOverride === 'function'
    ? options.invokeMcpOverride
    : invokeRfcHuntMcpToolAsync;
  const effectiveTimeoutMs = (
    options.timeoutMs !== undefined && options.timeoutMs !== null && Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
  )
    ? Number(options.timeoutMs)
    : 0; // Zero step timeout by default for formal verification/fuzzing
  const invokeOpts = Object.assign({}, options, {
    lane,
    timeoutMs: effectiveTimeoutMs,
  });

  try {
    const res = await invokeMcp(serverName, toolName, parsed.args, invokeOpts);
    const markdown = formatFormalToolResultMarkdown({ ...parsed, tool: toolName }, res);
    return {
      status: res && res.error ? 'error' : 'ok',
      action: parsed.action,
      tool: toolName,
      proverId: parsed.proverId || null,
      args: parsed.args,
      result: res,
      markdown,
    };
  } catch (err) {
    const errMsg = err && err.message ? err.message : String(err);
    const markdown = formatFormalToolResultMarkdown({ ...parsed, tool: toolName }, { error: errMsg });
    return {
      status: 'error',
      error: errMsg,
      action: parsed.action,
      tool: toolName,
      proverId: parsed.proverId || null,
      args: parsed.args,
      result: null,
      markdown,
    };
  }
}

const HUGOS_HELP_TOPICS = Object.freeze([
  'all',
  'hunt247',
  'director',
  'rfchunt',
  'raptor',
  'formal',
  'hackerone',
  'agent',
  'cli',
  'shortcuts',
]);

const HELP_TOPIC_ALIASES = Object.freeze({
  '': 'all',
  all: 'all',
  help: 'all',
  overview: 'all',
  commands: 'all',
  list: 'all',
  hunt247: 'hunt247',
  hunt: 'hunt247',
  '247': 'hunt247',
  h247: 'hunt247',
  autonomous: 'hunt247',
  director: 'director',
  dir: 'director',
  rfchunt: 'rfchunt',
  rfc: 'rfchunt',
  scan: 'rfchunt',
  scanner: 'rfchunt',
  cyberstrike: 'rfchunt',
  raptor: 'raptor',
  codeql: 'raptor',
  sca: 'raptor',
  crypto: 'raptor',
  openant: 'raptor',
  formal: 'formal',
  prover: 'formal',
  provers: 'formal',
  lean4: 'formal',
  rocq: 'formal',
  coq: 'formal',
  isabelle: 'formal',
  fstar: 'formal',
  hacl: 'formal',
  dafny: 'formal',
  verus: 'formal',
  kani: 'formal',
  aeneas: 'formal',
  scilean: 'formal',
  mathcomp: 'formal',
  'diff-fuzz': 'formal',
  diff_fuzz: 'formal',
  fuzzer: 'formal',
  'signal-shield': 'formal',
  signal_shield: 'formal',
  shield: 'formal',
  leangate: 'formal',
  hackerone: 'hackerone',
  h1: 'hackerone',
  bounty: 'hackerone',
  agent: 'agent',
  copilot: 'agent',
  'computer-use': 'agent',
  decision: 'agent',
  cli: 'cli',
  wdsi: 'cli',
  ollama: 'cli',
  db: 'cli',
  shortcuts: 'shortcuts',
  workflow: 'shortcuts',
  workflows: 'shortcuts',
  tips: 'shortcuts',
  examples: 'shortcuts',
});

const FALLBACK_HUNT247_COMMANDS = Object.freeze([
  { name: 'start', description: 'Start 24/7 continuous autonomous hunt (API sync + clone unlocked + --all --ensemble + QA + draft staging)' },
  { name: 'status', description: 'Show live 24/7 daemon status, tool count, and READY_TO_CLICK_SUBMIT drafts' },
  { name: 'stop', description: 'Stop the running 24/7 autonomous hunt daemon cleanly' },
  { name: 'once', description: 'Run one full end-to-end autonomous hunt cycle (supports --dry-run)' },
  { name: 'inbox', description: 'Open/attach live CDP (:9222) HackerOne Inbox and list ready drafts' },
  { name: 'vision', description: 'Run local computer vision (moondream) + live CDP on any https://hackerone.com/... URL (HITL-safe)' },
  { name: 'gmail', description: 'Read-only sync of Gmail HackerOne private invites & triage RL outcomes' },
  { name: 'direct', description: 'Run the 7-stage Threat Hunt Director sequence (@director)' },
]);

const FALLBACK_DIRECTOR_COMMANDS = Object.freeze([
  { name: 'run', description: 'Run one 7-stage Threat Hunt Director cycle (streams to ModelFusion Director OutputChannel)' },
  { name: 'start', description: 'Start the continuous 24/7 Threat Hunt Director daemon inside HugOS IDE (Draft-Only HITL; pass --local-only for local-only staging)' },
  { name: 'pause', description: 'Cooperatively pause the 24/7 Threat Hunt Director loop (persists checkpoint)' },
  { name: 'resume', description: 'Resume the Threat Hunt Director loop from saved checkpoint or HITL pause' },
  { name: 'stop', description: 'Stop the 24/7 Threat Hunt Director daemon and clean up child processes' },
  { name: 'plan', description: 'Preview and validate all 7 Threat Hunt Director stages in dry-run mode (--dry-run)' },
  { name: 'status', description: 'Show live 24/7 Director state, cycle count, queued targets, and stage summary' },
  { name: 'sync-drafts', description: 'Sync verified staged drafts & API intents into HackerOne More -> Draft (Draft-Only HITL)' },
]);

const FALLBACK_H1_RFCHUNT_COMMANDS = Object.freeze([
  { name: 'inspect_scope', description: 'Inspect HackerOne program scope, max severities, and rules of engagement' },
  { name: 'inspect-scope', description: 'Parse & inspect ProgramScopeSchema (policy_scopes, external criteria, conditional chains, deprecated assets, freeze status, SHA-256)' },
  { name: 'scope-schema', description: 'Alias for /inspect-scope — build or inspect persisted ProgramScopeSchema rules' },
  { name: 'check_inbox', description: 'Triage HackerOne inbox report statuses with HITL controls' },
  { name: 'stage_draft', description: 'Validate RFCHunt staged draft JSON and populate HackerOne draft fields (HITL safe)' },
  { name: 'computer-use', description: 'Run ModelFusion UI-TARS Computer Use for interactive HackerOne workflows' },
  { name: 'autoprovision', description: 'Run RFCHunt autoprovision.py to auto-provision all security scanners and MCP tools' },
  { name: 'rfchunt-all', description: 'Run RFCHunt rfc_hunt_swarm.py --all --ensemble --proxy security audit' },
  { name: 'rfchunt-ensemble', description: 'Run RFCHunt --all --ensemble --proxy multi-engine security audit' },
  { name: 'ensemble-audit', description: 'Alias for /rfchunt-ensemble (--all --ensemble --proxy)' },
  { name: '247', description: 'Launch or check 24/7 autonomous RFCHunt + HackerOne hunter (@hunt247)' },
  { name: 'vision', description: 'Run local computer vision (moondream) + live CDP on any https://hackerone.com/... URL (HITL-safe)' },
  { name: 'gmail', description: 'Read-only sync of Gmail HackerOne private invites & triage RL outcomes' },
  { name: 'direct', description: 'Run the 7-stage Threat Hunt Director sequence (@director)' },
  { name: 'api', description: 'Query HackerOne Hacker API v1 (balance, notifications, needs_action_reports, hacktivity, scope_exclusions, report_intents)' },
  { name: 'package-poc', description: 'Create a redacted offline .zip verification archive for a staged draft' },
  { name: 'save-portal-drafts', description: 'Sync verified, non-noise, non-duplicate drafts & API intents into HackerOne More -> Draft (Draft-Only HITL)' },
  { name: 'cyberstrike', description: 'Run defensive read-only CyberStrikeAI config/recipe auditor or inspect full-clone status (zero C2/webshell)' },
  { name: 'leangate', description: 'Verify LeanGate explorable-path mathematical accuracy via compiled Lean 4 oracle (ExplorablePathAccuracyInvariants.lean)' },
]);

const HUNT247_FLAGS = Object.freeze([
  { flag: '--dry-run', description: 'Plan/validate without mutating state or spawning full exploit sweeps' },
  { flag: '--headless-only', description: 'Run autonomous hunt without visible browser window launches' },
  { flag: '--no-browser-hunt', description: 'Disable browser-based hunt steps and stay API/CLI-only' },
  { flag: '--program <handle>', description: 'Scope autonomous hunt to a specific HackerOne program handle' },
  { flag: '--target <path>', description: 'Explicit local repository or target path to audit' },
  { flag: '--model <name>', description: 'Override LLM model tag for autonomous triage' },
  { flag: '--restart', description: 'Cleanly restart the running @hunt247 daemon with updated configuration' },
  { flag: '--force-rescan', description: 'Bypass recent scan cache and re-run full target analysis' },
  { flag: '--no-monorepo-diff-first', description: 'Disable fresh-commit diff-scoped prioritization on giant monorepos and scan the full tree directly' },
  { flag: '--monorepo-full-tree-fallback', description: 'After fresh-commit diff-scoped scan on a giant monorepo, also execute full-tree sweep (no step timeouts or finding caps)' },
]);

const FALLBACK_RAPTOR_COMMANDS = Object.freeze([
  { name: 'url', description: 'Audit a web URL (authorized: false by default; pass --authorized to permit active checks)' },
  { name: 'folder', description: 'Scan a local repository or folder (supports --mode, --policy-groups, --codeql, --model)' },
  { name: 'host', description: 'Audit a remote host/port (supports host:port, --port, --http/--https, --authorized)' },
  { name: 'scan', description: 'Alias for /folder — run a RAPTOR scan on a repository or workspace folder' },
  { name: 'all', description: 'Run the full RAPTOR audit suite across a target folder' },
  { name: 'agentic', description: 'Run autonomous RAPTOR agentic SAST (--no-exploits strictly enforced)' },
  { name: 'codeql', description: 'Run CodeQL static analysis on a target folder (--languages, --extended)' },
  { name: 'sca', description: 'Run Software Composition Analysis (dependencies & CVEs) on a target folder' },
  { name: 'crypto', description: 'Run cryptography & post-quantum CBOM audit on a target folder' },
  { name: 'openant', description: 'Run OpenAnt semantic security analysis on a target folder' },
  { name: 'analyze', description: 'Analyze and triage an existing SARIF report (--sarif / .sarif path)' },
  { name: 'binary', description: 'Audit a compiled binary (.exe, .dll, .so, .dylib, .elf, .bin, .apk)' },
  { name: 'describe', description: 'Describe target languages, frameworks, and attack surface' },
  { name: 'doctor', description: 'Verify RAPTOR scanners, CodeQL, and runtime tool readiness' },
  { name: 'status', description: 'Show RAPTOR MCP server status and database stats' },
  { name: 'findings', description: 'List stored RAPTOR security findings (--max-items / --limit)' },
]);

const RAPTOR_FLAGS = Object.freeze([
  { flag: '--authorized', description: 'Explicitly confirm authorization for /url or /host scans (default: authorized=false)' },
  { flag: '--port <N>', description: 'Target port (1-65535) for /host scans' },
  { flag: '--http / --https', description: 'Select plaintext HTTP (use_tls=false) or TLS (use_tls=true) for /host' },
  { flag: '--codeql', description: 'Include CodeQL analysis in /folder, /all, or /agentic scans' },
  { flag: '--extended', description: 'Enable extended CodeQL query suites in /codeql' },
  { flag: '--model <name>', description: 'Override LLM model for /folder, /all, /agentic, or /analyze' },
  { flag: '--policy-groups <csv>', description: 'Filter policy groups for /folder or /agentic' },
  { flag: '--languages <csv>', description: 'Comma-separated languages for /codeql' },
  { flag: '--mode <scan|all|agentic|codeql|sca|crypto|openant>', description: 'Select scan mode for /folder' },
  { flag: '--max-items <N> / --limit <N>', description: 'Limit number of findings returned by /findings (default 50)' },
  { flag: '--timeout <sec> / --timeout-sec <sec>', description: 'Override MCP execution timeout in seconds' },
  { flag: '--target / --folder / --repo / --sarif / --binary', description: 'Explicit target path flag' },
]);

const RFCHUNT_FLAGS = Object.freeze([
  { flag: '--all', description: 'Enable all RFCHunt security audit engines across the target' },
  { flag: '--ensemble', description: 'Run multi-engine ensemble verification and cross-checking' },
  { flag: '--cyberstrike-ai / --no-cyberstrike-ai', description: 'Enable/disable defensive read-only CyberStrikeAI bridge & config/recipe auditor (zero C2/webshell)' },
  { flag: '--cyberstrike-mode <auto|audit|api>', description: 'CyberStrikeAI mode: auto, audit (offline only), or api (read-only /api/health + /api/vulnerabilities)' },
  { flag: '--cyberstrike-url <http://127.0.0.1:8080>', description: 'Loopback or --authorized CyberStrikeAI base URL (SSRF & offensive C2/webshell paths blocked)' },
  { flag: '--cyberstrike-token <token>', description: 'Optional Bearer token injected strictly via process-scoped CYBERSTRIKE_API_TOKEN env (never logged)' },
  { flag: '--leangate-path-accuracy / --no-leangate-path-accuracy', description: 'Enable/disable LeanGate explorable-path mathematical accuracy verifier (ExplorablePathAccuracyInvariants.lean)' },
  { flag: '--disabled-tools <csv>', description: 'Comma-separated scanner IDs to exclude (e.g., already completed tools)' },
  { flag: '--changed-files-file <json>', description: 'JSON list of repo-relative fresh-commit changed & dependency-slice priority files to scan first' },
  { flag: '--max-duration <sec>', description: 'Optional upper wall-clock duration budget in seconds (unbounded when omitted)' },
  { flag: '--proxy <auto|none|http://127.0.0.1:...>', description: 'Loopback proxy setting (non-loopback proxies are rejected)' },
  { flag: '--dry-run', description: 'Preview argv and scan plan without executing external tools' },
]);

const AGENT_CURATED_COMMANDS = Object.freeze([
  { name: 'computer-use', label: '@agent computer-use <goal>', description: 'Autonomous Computer Use & Web Navigation (UI-TARS)' },
  { name: 'ui-tars', label: '@agent ui-tars <goal>', description: 'Autonomous UI-TARS perception-action desktop/web loop' },
  { name: 'exam-solver', label: '@agent exam-solver <url/exam>', description: 'Autonomous Exam & Quiz Solver with HITL workspace' },
  { name: 'map-directions', label: '@agent map-directions <route>', description: 'Map directions & route planning via Computer Use' },
  { name: 'shopping', label: '@agent shopping <item>', description: 'Price comparison & shopping assistant' },
  { name: 'ticket-booking', label: '@agent ticket-booking <details>', description: 'Flight & event ticket booking assistant' },
  { name: 'desktop-click', label: '@agent desktop-click <coords>', description: 'OS mouse click at grounded coordinates' },
  { name: 'desktop-type', label: '@agent desktop-type <text>', description: 'OS keyboard typing & hotkeys' },
  { name: 'desktop-scroll', label: '@agent desktop-scroll <delta>', description: 'OS window scrolling' },
  { name: 'screen-grounding', label: '@agent screen-grounding', description: 'Perceive & ground interactive elements on screen' },
  { name: 'decision', label: '@agent decision "<query>" --choices "A, B, C"', description: 'Hybrid Decision Engine (Strands Decider 2B + Cloudflare Clef-Flash)' },
  { name: 'code', label: '@code /fusion <task>', description: 'OpenFrogNano-4B Multi-Turn Loop-RL + Coding Fusion + Auto-Save + LeanGate' },
  { name: 'update', label: '@agent /update', description: 'Update curated ~6,500 HF models across 45 tasks & provision Ollama tier' },
  { name: 'rfchunt', label: '@agent /rfchunt', description: 'Invoke RFCHunt security & bug bounty workflows inside HugOS IDE' },
  { name: 'hackerone', label: '@agent /hackerone', description: 'Interactive HackerOne scope inspection, inbox triage, and draft staging' },
  { name: 'hackerone-interactive', label: '@agent /hackerone-interactive', description: 'HackerOne interactive Computer Use workflow with HITL safety gates' },
]);

const CLI_CURATED_ENTRIES = Object.freeze([
  { label: 'cli.exe', description: 'Authoritative ModelFusion Master CLI binary (target/release/cli.exe)' },
  { label: 'cliide.exe', description: 'Dedicated HugOS IDE execution binary (prioritized by extension.js)' },
  { label: 'clibrowser.exe', description: 'Dedicated HugOS Browser execution binary for Computer Use & UI-TARS' },
  { label: 'climcp.exe', description: 'Dedicated HugOS MCP Server execution binary' },
  { label: 'cli.exe --sys-info', description: 'Inspect available runtime RAM, free VRAM, GPU, and Ollama model tier' },
  { label: 'cli.exe --update --db-path "IDE/db/hf_models.db"', description: 'Fast curated engine: ingest ~6,500 top workhorse models & provision Ollama' },
  { label: 'cli.exe --updatedb --db-path "IDE/db/hf_models.db"', description: 'Full registry crawler: ingest all 2M+ Hugging Face models (optional --max-models <N>)' },
  { label: 'cli.exe --decision "<query>" --choices "A, B, C"', description: 'Hybrid Decision Engine (--decision-mode hybrid|strands|clef|fast)' },
  { label: 'cliide.exe --rfchunt-ensemble --rfchunt-target . --cyberstrike-mode audit --leangate-path-accuracy', description: 'Run RFCHunt --all --ensemble with defensive CyberStrikeAI + LeanGate path accuracy' },
  { label: 'cliide.exe --cyberstrike-status / --cyberstrike-ai --rfchunt-target . --cyberstrike-mode audit', description: 'Inspect CyberStrikeAI full-clone install or run strictly defensive offline config/recipe audit' },
  { label: 'cliide.exe --leangate-verify / --leangate-steps "untrustedEntry,passthrough,sinkCall"', description: 'Verify 822-case LeanGate differential parity or structural path explorability via compiled Lean 4 oracle' },
  { label: 'cliide.exe --rfchunt-autoprovision', description: 'Auto-provision RFCHunt tools including full-clone CyberStrikeAI (zero --depth 1) & tools/bin/cyberstrike.exe' },
  { label: 'python scripts/submit_to_wdsi.py --all --no-launch', description: 'Submit all Authenticode-signed binaries & MSIs to Microsoft WDSI headlessly' },
  { label: 'python scripts/submit_to_wdsi.py --all --interactive', description: 'Submit Authenticode-signed binaries & MSIs to Microsoft WDSI interactively' },
]);

const SHORTCUT_ENTRIES = Object.freeze([
  { task: 'Start hunting', command: '@hunt247 /start  or  @director /start', notes: 'Starts 24/7 autonomous hunt or 7-stage Director daemon' },
  { task: 'Restart after update', command: '@hunt247 /start --restart', notes: 'Cleanly restarts @hunt247 daemon to pick up patched scripts' },
  { task: 'Run formal validation', command: '@formal /validate ./src  or  @formal /status', notes: 'Multi-prover verification (Lean 4, Rocq, Isabelle, F*, Dafny, Verus, Kani, Aeneas)' },
  { task: 'Stage verified drafts', command: '@hackerone /save-portal-drafts  or  @director /sync-drafts', notes: 'Saves verified drafts to HackerOne More -> Draft (Draft-Only HITL)' },
  { task: 'Check live logs', command: 'View -> Output -> ModelFusion Director', notes: 'Also inspect rfchunt and rfchunt Provisioning OutputChannels' },
  { task: 'Package a PoC zip', command: '@hackerone /package-poc  or  @rfchunt /package-poc', notes: 'Creates a redacted offline .zip verification archive' },
  { task: 'Submit to WDSI interactively', command: 'python scripts/submit_to_wdsi.py --all --interactive', notes: 'Use --all --no-launch for headless WDSI submission' },
  { task: 'Update HF model catalog', command: '@agent /update  or  cli.exe --update --db-path "IDE/db/hf_models.db"', notes: 'Refreshes ~6,500 curated models and provisions Ollama' },
]);

function loadHelpPackageParticipants(packageJsonPath) {
  if (!packageJsonPath) return null;
  try {
    if (!fs.existsSync(packageJsonPath)) return null;
    const raw = fs.readFileSync(packageJsonPath, 'utf8');
    const parsed = JSON.parse(raw);
    const list = parsed && parsed.contributes && Array.isArray(parsed.contributes.chatParticipants)
      ? parsed.contributes.chatParticipants
      : null;
    if (!list) return null;

    const byId = new Map();
    const byName = new Map();
    const seenDedupe = new Set();
    const dedupedCommands = [];

    for (const p of list) {
      if (!p || typeof p !== 'object') continue;
      const pid = String(p.id || '').trim();
      const pname = String(p.name || '').trim();
      const cmds = Array.isArray(p.commands) ? p.commands : [];
      const normCmds = cmds
        .filter((c) => c && typeof c === 'object' && c.name)
        .map((c) => ({
          name: String(c.name).trim(),
          description: String(c.description || '').trim(),
        }));
      if (pid) byId.set(pid, normCmds);
      if (pname && !byName.has(pname)) byName.set(pname, normCmds);

      for (const c of normCmds) {
        const dedupeKey = `@${(pname || pid).toLowerCase()} /${c.name.toLowerCase()}`;
        if (seenDedupe.has(dedupeKey)) continue;
        seenDedupe.add(dedupeKey);
        dedupedCommands.push({
          participantId: pid,
          participantName: pname || pid,
          command: c.name,
          description: c.description,
        });
      }
    }

    return { byId, byName, dedupedCommands };
  } catch (_) {
    return null;
  }
}

function resolveCommandsForParticipant(pkgInfo, participantId, participantName, fallbackList) {
  if (pkgInfo) {
    const fromId = participantId ? pkgInfo.byId.get(participantId) : null;
    if (Array.isArray(fromId) && fromId.length > 0) return fromId;
    const fromName = participantName ? pkgInfo.byName.get(participantName) : null;
    if (Array.isArray(fromName) && fromName.length > 0) return fromName;
  }
  return fallbackList;
}

function buildSearchCatalog(pkgInfo) {
  const entries = [];
  const seen = new Set();
  const pushEntry = (topic, label, description) => {
    const key = `${topic}::${label.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({
      topic,
      label,
      description: String(description || '').trim(),
      haystack: `${topic} ${label} ${description || ''}`.toLowerCase(),
    });
  };

  for (const c of resolveCommandsForParticipant(pkgInfo, 'hugos.hunt247', 'hunt247', FALLBACK_HUNT247_COMMANDS)) {
    pushEntry('hunt247', `@hunt247 /${c.name}`, c.description);
  }
  for (const f of HUNT247_FLAGS) {
    pushEntry('hunt247', `@hunt247 ${f.flag}`, f.description);
  }
  pushEntry('hunt247', 'CDP :9222', 'Reuses authenticated Chrome/Chromium CDP session on port 9222 (HITL-safe)');
  pushEntry('hunt247', 'View -> Output -> ModelFusion Director', 'Live OutputChannel logs for @hunt247 and @director');

  for (const c of resolveCommandsForParticipant(pkgInfo, 'hugos.director', 'director', FALLBACK_DIRECTOR_COMMANDS)) {
    pushEntry('director', `@director /${c.name}`, c.description);
  }
  pushEntry('director', 'local_only=true', '24/7 Threat Hunt Director cycles enforce local_only=true & Draft-Only HITL');
  pushEntry('director', 'View -> Output -> ModelFusion Director', 'Live 7-stage logs (also rfchunt and rfchunt Provisioning)');

  for (const c of resolveCommandsForParticipant(pkgInfo, 'hugos.rfchunt', 'rfchunt', FALLBACK_H1_RFCHUNT_COMMANDS)) {
    pushEntry('rfchunt', `@rfchunt /${c.name}`, c.description);
  }
  for (const f of RFCHUNT_FLAGS) {
    pushEntry('rfchunt', `@rfchunt ${f.flag}`, f.description);
  }

  for (const c of resolveCommandsForParticipant(pkgInfo, 'hugos.raptor', 'raptor', FALLBACK_RAPTOR_COMMANDS)) {
    pushEntry('raptor', `@raptor /${c.name}`, c.description);
  }
  for (const f of RAPTOR_FLAGS) {
    pushEntry('raptor', `@raptor ${f.flag}`, f.description);
  }
  pushEntry('raptor', 'authorized=false default', 'Remote /url and /host calls default authorized: false unless --authorized is passed');
  pushEntry('raptor', '--no-exploits', '@raptor /agentic strictly enforces --no-exploits');

  for (const c of resolveCommandsForParticipant(pkgInfo, 'hugos.formal', 'formal', FALLBACK_FORMAL_COMMANDS)) {
    pushEntry('formal', `@formal /${c.name}`, c.description);
  }
  pushEntry('formal', 'Lean 4 Ecosystem', 'Mathlib, CSLib, SciLean, and PaperLib machine-checked verification');

  for (const c of resolveCommandsForParticipant(pkgInfo, 'hugos.hackerone', 'hackerone', FALLBACK_H1_RFCHUNT_COMMANDS)) {
    pushEntry('hackerone', `@hackerone /${c.name}`, c.description);
  }
  pushEntry('hackerone', 'Draft-Only HITL', 'submission_allowed: false, auto_submit_forbidden: true — never auto-submits');

  for (const c of AGENT_CURATED_COMMANDS) {
    pushEntry('agent', c.label, c.description);
  }
  for (const c of CLI_CURATED_ENTRIES) {
    pushEntry('cli', c.label, c.description);
  }
  for (const s of SHORTCUT_ENTRIES) {
    pushEntry('shortcuts', `${s.task}: ${s.command}`, s.notes);
  }

  if (pkgInfo && Array.isArray(pkgInfo.dedupedCommands)) {
    for (const item of pkgInfo.dedupedCommands) {
      const pname = String(item.participantName || '');
      const lowerName = pname.toLowerCase();
      let topic = 'agent';
      if (lowerName === 'hunt247') topic = 'hunt247';
      else if (lowerName === 'director') topic = 'director';
      else if (lowerName === 'rfchunt') topic = 'rfchunt';
      else if (lowerName === 'raptor') topic = 'raptor';
      else if (lowerName === 'formal') topic = 'formal';
      else if (lowerName === 'hackerone') topic = 'hackerone';
      else if (lowerName === 'help') topic = 'all';
      else if (lowerName === 'terminal') topic = 'cli';
      pushEntry(topic, `@${pname} /${item.command}`, item.description);
    }
  }

  return entries;
}

function formatTopicMarkdown(topic, pkgInfo) {
  if (topic === 'all') {
    const h247Count = resolveCommandsForParticipant(pkgInfo, 'hugos.hunt247', 'hunt247', FALLBACK_HUNT247_COMMANDS).length;
    const dirCount = resolveCommandsForParticipant(pkgInfo, 'hugos.director', 'director', FALLBACK_DIRECTOR_COMMANDS).length;
    const rfcCount = resolveCommandsForParticipant(pkgInfo, 'hugos.rfchunt', 'rfchunt', FALLBACK_H1_RFCHUNT_COMMANDS).length;
    const raptorCount = resolveCommandsForParticipant(pkgInfo, 'hugos.raptor', 'raptor', FALLBACK_RAPTOR_COMMANDS).length;
    const formalCount = resolveCommandsForParticipant(pkgInfo, 'hugos.formal', 'formal', FALLBACK_FORMAL_COMMANDS).length;
    const h1Count = resolveCommandsForParticipant(pkgInfo, 'hugos.hackerone', 'hackerone', FALLBACK_H1_RFCHUNT_COMMANDS).length;
    return [
      '### HugOS IDE Chat & CLI Reference (`@help`)',
      '',
      '| Participant | Role | Key Commands / Scope |',
      '|---|---|---|',
      '| `@help` | Offline instant command & flag guide | `/all`, `/hunt247`, `/director`, `/rfchunt`, `/raptor`, `/formal`, `/hackerone`, `/agent`, `/cli`, `/shortcuts` |',
      `| \`@hunt247\` | 24/7 autonomous RFCHunt + HackerOne hunter | ${h247Count} commands (\`/start\`, \`/status\`, \`/stop\`, \`/once\`, \`/inbox\`, \`/vision\`, \`/gmail\`, \`/direct\`) |`,
      `| \`@director\` | 7-stage Threat Hunt Director orchestrator | ${dirCount} commands (\`/run\`, \`/start\`, \`/pause\`, \`/resume\`, \`/stop\`, \`/plan\`, \`/status\`, \`/sync-drafts\`) |`,
      `| \`@rfchunt\` | RFCHunt MCP security & ensemble scanner | ${rfcCount} commands (\`/rfchunt-all\`, \`/rfchunt-ensemble\`, \`/autoprovision\`, \`/package-poc\`, ...) |`,
      `| \`@raptor\` | RAPTOR SAST, CodeQL, SCA, crypto, OpenAnt, SARIF, binary & URL/host audits | ${raptorCount} commands (\`/folder\`, \`/url\`, \`/host\`, \`/agentic\`, \`/codeql\`, \`/sca\`, \`/crypto\`, \`/openant\`, ...) |`,
      `| \`@formal\` | Multi-prover formal verification, spec diff fuzzer & Signal Shield | ${formalCount} commands (\`/validate\`, \`/provision\`, \`/status\`, \`/lean4\`, \`/rocq\`, \`/isabelle\`, \`/fstar\`, \`/dafny\`, \`/verus\`, \`/kani\`, \`/aeneas\`, \`/all\`, \`/diff-fuzz\`, \`/signal-shield\`) |`,
      `| \`@hackerone\` | HackerOne interactive HITL Computer Use | ${h1Count} commands (\`/api\`, \`/check_inbox\`, \`/inspect_scope\`, \`/stage_draft\`, \`/save-portal-drafts\`, \`/package-poc\`) |`,
      '| `@agent` | ModelFusion AI coding, Computer Use & Decision Engine | `/computer-use`, `ui-tars`, `/exam-solver`, `/decision`, `/update`, `/rfchunt`, `/hackerone` |',
      '| `@code` | OpenFrogNano-4B Coding Fusion, Auto-Save & LeanGate | `/fusion`, `/evolve`, `/fix`, `/test`, `/review` (`--dry-run`, `--no-fusion`) |',
      '| `@vscode` | Built-in VS Code / HugOS workbench assistant | Editor, settings, workspace search, commands |',
      '| `@terminal` | Integrated terminal command assistant | Shell commands, build/test diagnostics, CLI flags |',
      '',
      '> **Note:** `@rl` / `@restrl` are declared in `package.json` without an active chat handler yet.',
      '',
      '**Quick-Start Examples:**',
      '- `@hunt247 /start --program github` — Start 24/7 autonomous hunt with live CDP (`:9222`) reuse',
      '- `@director /plan` — Preview all 7 Threat Hunt Director stages (`--dry-run`)',
      '- `@hackerone /save-portal-drafts` — Sync verified drafts to HackerOne More -> Draft',
      '- `@agent /update` — Refresh curated HF model catalog & provision local Ollama tier',
      '',
      '**Draft-Only HITL Invariant:** `submission_allowed: false`, `auto_submit_forbidden: true` — never auto-submits reports and never bypasses Turnstile, CAPTCHA, 2FA, or login prompts.',
      '',
      `Run \`@help <topic>\` (\`${HUGOS_HELP_TOPICS.join('`, `')}\`) or \`@help <keyword>\` to search any command or flag.`,
    ].join('\n');
  }

  if (topic === 'hunt247') {
    const cmds = resolveCommandsForParticipant(pkgInfo, 'hugos.hunt247', 'hunt247', FALLBACK_HUNT247_COMMANDS);
    return [
      '### `@hunt247` — 24/7 Autonomous Bug Bounty Hunter',
      '',
      '**Slash Commands (8):**',
      ...cmds.map((c) => `- \`@hunt247 /${c.name}\` — ${c.description}`),
      '',
      '**Supported Flags:**',
      ...HUNT247_FLAGS.map((f) => `- \`${f.flag}\` — ${f.description}`),
      '',
      '- **CDP `:9222` Session Reuse:** Attaches to existing authenticated Chrome/Chromium on port `9222` (pauses for HITL on Turnstile/CAPTCHA/2FA/login).',
      '- **Live Logs Tip:** Open `View -> Output -> ModelFusion Director` (plus sibling `rfchunt` and `rfchunt Provisioning` channels).',
    ].join('\n');
  }

  if (topic === 'director') {
    const cmds = resolveCommandsForParticipant(pkgInfo, 'hugos.director', 'director', FALLBACK_DIRECTOR_COMMANDS);
    return [
      '### `@director` — 7-Stage Threat Hunt Director',
      '',
      '**Slash Commands (8):**',
      ...cmds.map((c) => `- \`@director /${c.name}\` — ${c.description}`),
      '',
      '**Ranking & Monorepo Flags (Zero Step Timeouts / Zero Finding Caps):**',
      '- `--no-monorepo-diff-first` — Scan giant monorepos across the full tree instead of prioritizing fresh-commit diff + dependency slices first',
      '- `--monorepo-full-tree-fallback` — Follow fresh-commit diff-scoped prioritization with a full-tree sweep',
      '- **Cash-BBP-First Ranking:** Prioritizes open fast-paying cash BBPs (`common_codes`, `anthropic`, `crypto`, `vercel`, `coinbase`, `shopify`) ahead of VDPs and saturated giant monorepos',
      '',
      '- **24/7 Autonomous Draft Staging (Draft-Only HITL):** Continuous 24/7 Director cycles autonomously stage verified API/portal drafts (`submission_allowed: false`, `auto_submit_forbidden: true`, `auto_accept_forbidden: true`; pass `--local-only` for local-only staging) with stale-Signal `0.0` non-clobber protection.',
      '- **Live Logs Tip:** Open `View -> Output -> ModelFusion Director` (or run `hugos.director.showLogs`).',
    ].join('\n');
  }

  if (topic === 'rfchunt') {
    const cmds = resolveCommandsForParticipant(pkgInfo, 'hugos.rfchunt', 'rfchunt', FALLBACK_H1_RFCHUNT_COMMANDS);
    return [
      `### \`@rfchunt\` — RFCHunt Security & Bug Bounty (${cmds.length} Commands)`,
      '',
      '**Slash Commands:**',
      ...cmds.map((c) => `- \`@rfchunt /${c.name}\` — ${c.description}`),
      '',
      '**Key CLI & Ensemble Scan Flags:**',
      ...RFCHUNT_FLAGS.map((f) => `- \`${f.flag}\` — ${f.description}`),
    ].join('\n');
  }

  if (topic === 'raptor') {
    const cmds = resolveCommandsForParticipant(pkgInfo, 'hugos.raptor', 'raptor', FALLBACK_RAPTOR_COMMANDS);
    return [
      `### \`@raptor\` — RAPTOR Security Audits (${cmds.length} Commands)`,
      '',
      '**Slash Commands:**',
      ...cmds.map((c) => `- \`@raptor /${c.name}\` — ${c.description}`),
      '',
      '**Supported Flags:**',
      ...RAPTOR_FLAGS.map((f) => `- \`${f.flag}\` — ${f.description}`),
      '',
      '**Smart Auto-Routing (no slash command needed):**',
      '- `@raptor https://example.com --authorized` — Routes `http(s)://` URLs to `raptor_scan_url`',
      '- `@raptor C:\\path\\to\\repo` or `@raptor ./src` — Routes paths to `raptor_scan_folder`',
      '- `@raptor example.com:8443 --authorized` — Routes hostnames/`host:port` to `raptor_scan_host`',
      '- `@raptor report.sarif` — Routes `.sarif` / `.sarif.json` to `raptor_analyze_sarif`',
      '- `@raptor app.exe` — Routes binaries (`.exe`, `.dll`, `.so`, `.dylib`, `.elf`, `.bin`, `.apk`) to `raptor_binary`',
      '',
      '**Safety Invariants:**',
      '- Remote `/url` and `/host` calls default to `authorized: false` — only pass `--authorized` when you have explicit authorization.',
      '- `@raptor /agentic` strictly enforces `--no-exploits` (no exploit generation).',
    ].join('\n');
  }

  if (topic === 'formal') {
    const cmds = resolveCommandsForParticipant(pkgInfo, 'hugos.formal', 'formal', FALLBACK_FORMAL_COMMANDS);
    return [
      `### \`@formal\` — Multi-Prover Formal Verification (${cmds.length} Commands)`,
      '',
      '**Slash Commands:**',
      ...cmds.map((c) => `- \`@formal /${c.name}\` — ${c.description}`),
      '',
      '**Supported Provers & Libraries:**',
      '- **Lean 4 Ecosystem (`lean4_ecosystem`):** `Mathlib`, `CSLib`, `SciLean`, `PaperLib` (machine-checked kernel proofs)',
      '- **Rocq / Coq + MathComp (`rocq_mathcomp`)** · **Isabelle/HOL + AFP (`isabelle_hol`)** · **F* + HACL* / Low* (`fstar_hacl`)**',
      '- **Dafny (`dafny`)** · **Verus (`verus`)** · **Kani (`kani`)** · **Charon + Aeneas (`aeneas_charon`)**',
      '',
      '**Epistemic Safety:** Anti-cheat gate checks `sorry`/`admit` count; never promotes straight to `PROVEN_RUNTIME`. `/diff-fuzz` runs unbounded across Python/JS/TS/HTTP + PatchDelta (`--verify-patch-delta`, offline/loopback by default, `authorized=false`); `/signal-shield` enforces Lean 4 Theorems 13-14 (fail-closed `UNRESOLVED` on stubs, bounded-only BMC, or cheats).',
    ].join('\n');
  }

  if (topic === 'hackerone') {
    const cmds = resolveCommandsForParticipant(pkgInfo, 'hugos.hackerone', 'hackerone', FALLBACK_H1_RFCHUNT_COMMANDS);
    return [
      `### \`@hackerone\` — HackerOne Interactive HITL (${cmds.length} Commands)`,
      '',
      '**Slash Commands:**',
      ...cmds.map((c) => `- \`@hackerone /${c.name}\` — ${c.description}`),
      '',
      '**Key Portal & API Workflows:**',
      '- `@hackerone /api` — Query HackerOne Hacker API v1 (`balance`, `notifications`, `needs_action_reports`, `hacktivity`, `scope_exclusions`, `report_intents`)',
      '- `@hackerone /package-poc` — Build a redacted offline `.zip` verification archive ready for manual portal upload',
      '- `@hackerone /save-portal-drafts` — Sync verified drafts & API intents into HackerOne More -> Draft',
      '',
      '**Draft-Only HITL Enforced:** `submission_allowed: false`, `auto_submit_forbidden: true` — human review & manual click required for submission.',
    ].join('\n');
  }

  if (topic === 'agent') {
    return [
      '### `@agent` — Computer Use, UI-TARS, Decision Engine & Catalog',
      '',
      '**Key Slash Commands & Tools:**',
      ...AGENT_CURATED_COMMANDS.map((c) => `- \`${c.label}\` — ${c.description}`),
    ].join('\n');
  }

  if (topic === 'cli') {
    return [
      '### ModelFusion Master CLI & WDSI Commands',
      '',
      '**18-Way Parity Binaries & Key Invocations:**',
      ...CLI_CURATED_ENTRIES.map((c) => `- \`${c.label}\` — ${c.description}`),
    ].join('\n');
  }

  // shortcuts
  return [
    '### HugOS IDE & Bug Bounty Cheat Sheet (`@help /shortcuts`)',
    '',
    '| Task | Command | Notes |',
    '|---|---|---|',
    ...SHORTCUT_ENTRIES.map((s) => `| ${s.task} | \`${s.command}\` | ${s.notes} |`),
  ].join('\n');
}

function buildHugosHelpMarkdown(topicOrQuery = '', opts = {}) {
  const pkgInfo = loadHelpPackageParticipants(opts && opts.packageJsonPath);
  const cleaned = String(topicOrQuery || '')
    .trim()
    .replace(/^[@/]+/, '')
    .trim()
    .toLowerCase();

  const tokens = cleaned ? cleaned.split(/\s+/) : [];
  const rawTopic = tokens[0] || '';
  const subQuery = tokens.slice(1).join(' ');
  const resolvedTopic = Object.prototype.hasOwnProperty.call(HELP_TOPIC_ALIASES, rawTopic)
    ? HELP_TOPIC_ALIASES[rawTopic]
    : null;

  if (resolvedTopic && !subQuery) {
    return formatTopicMarkdown(resolvedTopic, pkgInfo);
  }

  const catalog = buildSearchCatalog(pkgInfo);
  const maxResults = 25;
  let matches = [];

  if (cleaned) {
    matches = catalog.filter((entry) => entry.haystack.includes(cleaned));
  }
  if (matches.length === 0 && resolvedTopic && subQuery) {
    const cleanSub = subQuery.replace(/^[@/]+/, '').trim();
    if (cleanSub) {
      matches = catalog.filter(
        (entry) => entry.topic === resolvedTopic && entry.haystack.includes(cleanSub)
      );
    }
  }

  if (matches.length > 0) {
    const shown = matches.slice(0, maxResults);
    const scopeLabel = resolvedTopic && subQuery ? `${resolvedTopic}: ${subQuery}` : cleaned;
    const lines = [
      `### \`@help\` Search Results for \`${scopeLabel}\` (${matches.length} match${matches.length === 1 ? '' : 'es'}${matches.length > maxResults ? `, showing first ${maxResults}` : ''})`,
      '',
      ...shown.map((m) => `- **[${m.topic}]** \`${m.label}\`${m.description ? ` — ${m.description}` : ''}`),
      '',
      `Run \`@help /all\` for the full participant overview or \`@help <topic>\` (\`${HUGOS_HELP_TOPICS.join('`, `')}\`).`,
    ];
    return lines.join('\n');
  }

  return [
    `### \`@help\` — No matching commands or flags for \`${cleaned || String(topicOrQuery || '').trim()}\``,
    '',
    `Try \`@help /all\` for the complete overview, or pick one of the ${HUGOS_HELP_TOPICS.length} help topics:`,
    ...HUGOS_HELP_TOPICS.map((t) => `- \`@help /${t}\``),
  ].join('\n');
}

let _openFrogNanoLoop = null;
function getOpenFrogNanoLoop() {
  if (!_openFrogNanoLoop) {
    _openFrogNanoLoop = require('./openfrognano_coding_loop');
  }
  return _openFrogNanoLoop;
}

async function runOpenFrogNanoCodingAsync(options = {}) {
  const loopMod = getOpenFrogNanoLoop();
  return loopMod.runMultiTurnCodingLoop(options);
}

module.exports = {
  HUGOS_HELP_TOPICS,
  buildHugosHelpMarkdown,
  RAPTOR_VALID_MODES,
  getMcpServerScriptArgs,
  parseRaptorChatCommand,
  formatRaptorToolResultMarkdown,
  runRaptorChatCommandAsync,
  FORMAL_PROVER_COMMANDS,
  FORMAL_COMMAND_TO_PROVER_ID,
  parseFormalChatCommand,
  formatFormalToolResultMarkdown,
  runFormalChatCommandAsync,
  pickDefaultCpuOllamaModel,
  VALID_ACTIONS,
  HACKERONE_API_ACTIONS,
  HITL_INVARIANTS,
  DIRECTOR_STAGES,
  computeAdaptiveConcurrency,
  computeDynamicConcurrency,
  McpLaneWorker,
  McpLanePool,
  RfcHuntMcpClient,
  getSharedMcpPool,
  disposeMcpPool,
  recycleMcpLane,
  setBridgeLogRouter,
  getBridgeLogRouter,
  acquireAutoProvisionLock,
  releaseAutoProvisionLock,
  escapeHtml,
  resolveRfcHuntRoot,
  resolveWritableDbPath,
  resolvePythonExecutable,
  resolveBridgeCliScript,
  isOfflineEnvironment,
  validateProgramHandle,
  validateExternalPolicyUrl,
  writeProgramSchemaAtomic,
  buildOrLoadProgramScopeSchemaAsync,
  evaluateTargetAgainstProgramSchemaAsync,
  verifyDraftQualityWithLean4Async,
  getBountyMlCalibrationReportAsync,
  runInspectScopeSchemaCommandAsync,
  ensureCyberStrikeProvisionedIfNeededAsync,
  detectCaptchaOrTwoFactor,
  parseHackerOneInteractiveGoal,
  invokeRfcHuntMcpTool,
  invokeRfcHuntMcpToolAsync,
  buildHitlHackerOneMarkdown,
  validateHackerOneUrl,
  runHackerOneInteractiveInIde,
  runHackerOneVisionUrlHunt,
  runHackerOneApiActionAsync,
  runPackagePocArchiveAsync,
  runSavePortalDraftsAsync,
  getRfcHuntProvisionReport,
  runRfcHuntAutoProvision,
  runRfcHuntAutoProvisionAsync,
  validateProxyArg,
  FORBIDDEN_CYBERSTRIKE_PATH_TOKENS,
  ALLOWED_CYBERSTRIKE_MODES,
  validateCyberStrikeMode,
  validateCyberStrikeToken,
  validateCyberStrikeUrl,
  redactSecretFromText,
  inspectCyberStrikeInstallation,
  findLeanOracleBinary,
  canonicalizeLeanGateStep,
  isPathStructurallyExplorable,
  evaluateExplorablePathGate,
  isVerifiedAccurateVerdict,
  explorablePathBountyPermitted,
  runCyberStrikeAuditAsync,
  runLeanGateVerifyAsync,
  buildRfcHuntEnsembleMarkdown,
  buildRfcHuntEnsembleArgs,
  runRfcHuntAllEnsembleProxy,
  runRfcHuntAllEnsembleProxyAsync,
  isTempOrPytestArtifactPath,
  filterReadyDraftsMarkdown,
  countReadyDraftsMarkdown,
  resolveNonClobberSignalState,
  getHunt247StatePaths,
  isProcessAlive,
  buildHunt247Argv,
  resolveHackerOneEnvFiles,
  loadPersistentRfcHuntEnvVars,
  checkHackerOneEnvLocalConfigured,
  startHunt247Daemon,
  getHunt247Status,
  stopHunt247Daemon,
  runHunt247OnceAsync,
  runGmailHackerOneSyncAsync,
  getDirectorReportPath,
  appendDirectorLog,
  parseDirectorStages,
  buildDirectorMarkdown,
  runThreatHuntDirectorAsync,
  controlDirectorDaemonAsync,
  getDirectorStatus,
  OPENFROGNANO_MODEL_TAG: 'hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M',
  ensureOpenFrogNanoInstalled: (...args) => getOpenFrogNanoLoop().ensureOpenFrogNanoInstalled(...args),
  resolveWorkspaceSafePath: (...args) => getOpenFrogNanoLoop().resolveWorkspaceSafePath(...args),
  applyWorkspaceEdits: (...args) => getOpenFrogNanoLoop().applyWorkspaceEdits(...args),
  extractChatHistoryMessages: (...args) => getOpenFrogNanoLoop().extractChatHistoryMessages(...args),
  selectCodingFusionPanel: (...args) => getOpenFrogNanoLoop().selectCodingFusionPanel(...args),
  runCodingFusionTurn: (...args) => getOpenFrogNanoLoop().runCodingFusionTurn(...args),
  runMultiTurnCodingLoop: (...args) => getOpenFrogNanoLoop().runMultiTurnCodingLoop(...args),
  runOpenFrogNanoCodingAsync,
};

if (require.main === module) {
  (async () => {
    const argv = process.argv.slice(2);
    if (argv.includes('--director-json')) {
      let stdinText = '';
      if (!process.stdin.isTTY) {
        process.stdin.setEncoding('utf8');
        for await (const chunk of process.stdin) {
          stdinText += chunk;
        }
      }
      const trimmed = stdinText.trim();
      const opts = trimmed ? JSON.parse(trimmed) : {};
      const res = await runThreatHuntDirectorAsync(opts);
      process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(res) + '\n');
      disposeMcpPool();
      process.exit(res && res.status === 'error' ? 1 : 0);
    } else if (argv.includes('--director-status')) {
      const st = getDirectorStatus();
      process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(st) + '\n');
      process.exit(0);
    }
  })().catch((err) => {
    const errPayload = { status: 'error', error: err && err.message ? err.message : String(err) };
    process.stdout.write('\n__DIRECTOR_JSON__' + JSON.stringify(errPayload) + '\n');
    disposeMcpPool();
    process.exit(1);
  });
}
