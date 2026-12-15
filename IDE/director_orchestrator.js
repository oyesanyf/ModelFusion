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
} = require('./director_log_router');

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
const PROVISION_STALE_MS = 7 * 24 * 60 * 60 * 1000;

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

function writeJsonAtomic(filePath, dataObj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(dataObj, null, 2) + '\n';
  fs.writeFileSync(tmpPath, payload, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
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

function sendHttpControlRequest(port, controlToken, method, pathname, payload = null, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const body = payload !== null ? JSON.stringify(payload) : null;
    const headers = {
      'X-Director-Token': String(controlToken || ''),
    };
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: Number(port),
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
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
    return JSON.parse(txt);
  } catch (_) {}
  const lines = txt.split(/\r?\n/).reverse();
  for (const line of lines) {
    const t = line.trim();
    if (t.startsWith('{') && t.endsWith('}')) {
      try {
        return JSON.parse(t);
      } catch (_) {}
    }
  }
  return null;
}

class DirectorDaemon {
  constructor(options = {}) {
    this.options = options;
    this.paths = resolveDirectorPaths(options);
    this.owner = options.owner === 'headless' ? 'headless' : 'ide';
    this.parentPid = options.parentPid ? Number(options.parentPid) : null;
    this.serverPort = Number(options.port || 5000);
    this.cdpPort = Number(options.cdpPort || 9222);
    this.intervalMinutes = normalizeIntervalMinutes(options.intervalMinutes);
    this.maxCycles = Number(options.maxCycles || 0); // 0 = continuous 24/7
    this.defaultConfig = {
      target: options.target || '',
      workspaceRoot: options.workspaceRoot || process.cwd(),
      program: options.program || 'generic',
      hackeroneUrl: options.hackeroneUrl || 'https://hackerone.com/bugs',
      proxy: options.proxy || 'auto',
      stages: options.stages || null,
      useVision: options.useVision !== false,
      autoLaunchBrowser: Boolean(options.autoLaunchBrowser),
      rfchuntRoot: options.rfchuntRoot || null,
    };

    this.logRouter = options.logRouter || createDirectorLogRouter(options.vscodeApi || null, {
      logDir: this.paths.logDir,
      writeFiles: options.writeFiles !== false,
    });
    this._ownsLogRouter = !options.logRouter;

    this._bridgeOverride = options.bridge || null;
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
      drafts_ready_count: 0,
      submission_allowed: false,
      auto_submit_forbidden: true,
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
    base.submission_allowed = false;
    base.auto_submit_forbidden = true;
    return base;
  }

  _persistState(eventType = null, eventDetails = null) {
    this.state.submission_allowed = false;
    this.state.auto_submit_forbidden = true;
    try {
      writeJsonAtomic(this.paths.statePath, this.state);
    } catch (_) {}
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
              const result = await this.handleControlAction(action, actionParams);
              const code = action === 'start_247' ? 202 : 200;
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
      this.intervalMinutes = normalizeIntervalMinutes(
        params.intervalMinutes !== undefined ? params.intervalMinutes : params.interval_minutes
      );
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
    this._transitionState('preflight_provision', { current_stage: 'preflight', next_tick_at: null });

    this._activeLoopPromise = this._run247Loop().catch((err) => {
      this.logRouter.error('director', 'loop', `24/7 loop terminated unexpectedly: ${err.message || err}`);
    });

    return Object.assign({}, this.getStatus(), { accepted: true });
  }

  async runOnce(params = {}) {
    const proxied = await this._runWithLockOrProxy(params.dryRun ? 'plan' : 'run_once', params);
    if (proxied) return proxied;

    this._applyRunParams(params);
    const dryRun = Boolean(params.dryRun !== undefined ? params.dryRun : params.dry_run);
    if (!dryRun) {
      this.state.started_at = this.state.started_at || new Date().toISOString();
      this.state.hitl_pause_reason = null;
      this._transitionState('preflight_provision', { current_stage: 'preflight' });
    }
    const report = await this._executeCycle(Object.assign({}, params, { dryRun }));
    if (!dryRun && this.state.loop_state !== 'paused_hitl' && this.state.loop_state !== 'paused_user' && this.state.loop_state !== 'stopped') {
      this._transitionState('idle', { current_stage: null, next_tick_at: null });
    }
    return report;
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
    stateSnap = Object.assign({}, stateSnap, {
      submission_allowed: false,
      auto_submit_forbidden: true,
      lock_active: isLockRecordFresh(lockRec),
      lock_owner_pid: lockRec && isLockRecordFresh(lockRec) ? lockRec.pid : null,
      log_dir: this.paths.logDir,
      state_path: this.paths.statePath,
      history_path: this.paths.historyPath,
    });
    stateSnap.markdown = formatCompactDirectorChatMarkdown(stateSnap);
    return stateSnap;
  }

  _applyRunParams(params = {}) {
    if (params.target) this.defaultConfig.target = String(params.target).trim();
    if (params.workspaceRoot) this.defaultConfig.workspaceRoot = String(params.workspaceRoot).trim();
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
    if (params.rfchuntRoot) this.defaultConfig.rfchuntRoot = params.rfchuntRoot;
    this.state.active_program = this.defaultConfig.program || this.state.active_program;
    if (this.defaultConfig.target) {
      this.state.active_target = this.defaultConfig.target;
    }
  }

  async _run247Loop() {
    try {
      while (!this._disposed) {
        if (['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
          break;
        }
        if (this.maxCycles > 0 && this.state.cycle_number >= this.maxCycles) {
          this.logRouter.info('director', 'loop', `Reached max_cycles=${this.maxCycles}; stopping cleanly.`);
          this._transitionState('stopped', { current_stage: null, next_tick_at: null });
          break;
        }

        const report = await this._executeCycle({ dryRun: false });

        if (['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
          break;
        }

        let waitMs;
        if (report && report.rate_limited_or_transient_error) {
          const backoffSec = computeBackoffSec(this.state.consecutive_errors);
          this.state.consecutive_errors = (this.state.consecutive_errors || 0) + 1;
          this.state.backoff_sec = backoffSec;
          waitMs = backoffSec * 1000;
          this.logRouter.warn('director', 'backoff', `Rate-limit / transient error backoff: sleeping ${backoffSec}s`);
        } else {
          this.state.consecutive_errors = 0;
          this.state.backoff_sec = 0;
          waitMs = this.intervalMinutes * 60 * 1000;
        }

        if (this.maxCycles > 0 && this.state.cycle_number >= this.maxCycles) {
          this._transitionState('stopped', { current_stage: null, next_tick_at: null });
          break;
        }

        const nextTickIso = new Date(Date.now() + waitMs).toISOString();
        this._transitionState('cooldown_wait', {
          current_stage: null,
          next_tick_at: nextTickIso,
        });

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

  _spawnLoggedProcess(channelKey, exe, argv, cwd, label, abortSignal, timeoutMs = 600000) {
    return new Promise((resolve, reject) => {
      if (abortSignal && abortSignal.aborted) {
        reject(new Error('Aborted before spawn'));
        return;
      }
      const rfchuntRoot = this._getBridge().resolveRfcHuntRoot(this.defaultConfig.rfchuntRoot);
      const child = spawn(exe, argv, {
        cwd,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: Object.assign({}, process.env, {
          PYTHONPATH: rfchuntRoot,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
        }),
      });
      this._activeChildren.add(child);
      const detachLogs = this.logRouter.attachChildProcess(channelKey, child, label);

      let stdout = '';
      let stderr = '';
      let settled = false;

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (c) => {
          stdout += c;
          if (stdout.length > 400000) stdout = stdout.slice(-400000);
        });
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (c) => {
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

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          killChildTree(child);
          this._activeChildren.delete(child);
          detachLogs();
          if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
          reject(new Error(`${label} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);

      child.on('error', (err) => {
        clearTimeout(timer);
        this._activeChildren.delete(child);
        detachLogs();
        if (abortSignal) abortSignal.removeEventListener('abort', onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      child.on('close', (code) => {
        clearTimeout(timer);
        this._activeChildren.delete(child);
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
      vision_summary: 'not_run',
      audit_status: 'not_run',
      ready_drafts_count: 0,
      ready_md_exists: false,
      ready_md_preview: '',
    };
    let oodaOutput = null;
    let ensembleOutput = null;
    let hitlTriggered = false;
    let rateLimitedOrTransient = false;

    const paths = bridge.getHunt247StatePaths(rfchuntRoot);

    for (const stage of selectedStages) {
      if (signal.aborted || ['paused_hitl', 'paused_user', 'stopped'].includes(this.state.loop_state)) {
        break;
      }

      if (!dryRun) {
        this.state.current_stage = stage;
        this._persistState();
      }
      const stStart = Date.now();
      this.logRouter.info('director', stage, `Starting stage '${stage}' (dryRun=${dryRun})`);
      if (typeof cycleOptions.onProgress === 'function') {
        try { cycleOptions.onProgress(`[${stage}] starting...`); } catch (_) {}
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
          const [mfHealth, ollamaTags] = await Promise.all([
            getLoopbackJson('/health', this.serverPort, 3000),
            getLoopbackJson('/api/tags', 11434, 3000),
          ]);
          let provToolRes = null;
          try {
            provToolRes = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'rfchunt_provision_tools',
              { install_missing: false },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000 }
            );
          } catch (mcpErr) {
            provToolRes = { error: mcpErr.message || String(mcpErr) };
          }

          let report = bridge.getRfcHuntProvisionReport(rfchuntRoot);
          let needsAutoProv = !report.exists;
          if (report.exists) {
            try {
              const st = fs.statSync(report.report_path);
              if ((Date.now() - st.mtimeMs) > PROVISION_STALE_MS) {
                needsAutoProv = true;
              }
            } catch (_) {}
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

          const pSum = (report && report.summary) || {};
          const toolsReady = pSum.installed_count != null ? `${pSum.installed_count}/${pSum.total}` : 'not_provisioned';
          const h1Env = bridge.checkHackerOneEnvLocalConfigured(rfchuntRoot);
          const ollamaModels = ollamaTags.ok && ollamaTags.data && Array.isArray(ollamaTags.data.models)
            ? ollamaTags.data.models.map((m) => String(m && m.name ? m.name : '')).filter(Boolean)
            : [];
          const visionModels = ollamaModels.filter((n) => /moondream|llava|vision|qwen.*vl|minicpm-v/i.test(n));
          stageRec.key_output = `tools=${toolsReady}, ap=${autoProvNote}, h1_api=${h1Env.username_configured && h1Env.token_configured ? 'ok' : 'missing'}, server:${this.serverPort}=${mfHealth.ok ? 'online' : 'offline'}, ollama=${ollamaTags.ok ? ollamaModels.length : 'offline'} (vision=${visionModels.length})`;
          stageRec.details = {
            provision: report,
            mcp_provision_tools: provToolRes,
            autoprovision_status: autoProvNote,
            modelfusion_health: mfHealth,
            ollama_online: ollamaTags.ok,
            vision_models: visionModels,
            h1_env: h1Env,
          };
        } else if (stage === 'gmail_rl_sync') {
          let sr = null;
          let gmailSyncSource = 'mcp';
          try {
            sr = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt',
              'art_sync_gmail_hackerone_rl',
              { max_messages: 30, dry_run: dryRun },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 60000 }
            );
          } catch (mcpErr) {
            this.logRouter.warn('director', 'gmail_rl_sync', `MCP art_sync_gmail_hackerone_rl failed (${mcpErr.message}); trying loopback /api/rfchunt/gmail-sync`);
            try {
              const lb = await postLoopbackJson(
                '/api/rfchunt/gmail-sync',
                { max_messages: 30, dry_run: dryRun },
                this.serverPort,
                30000
              );
              if (lb.statusCode === 200 && lb.data) {
                sr = lb.data;
                gmailSyncSource = 'loopback';
              } else {
                throw new Error(lb.data && lb.data.error ? lb.data.error : `HTTP ${lb.statusCode}`);
              }
            } catch (lbErr) {
              throw new Error(`Gmail RL sync failed (MCP: ${mcpErr.message}; loopback: ${lbErr.message})`);
            }
          }

          // Also mirror invites from native loopback endpoint if MCP succeeded and endpoint exists
          if (gmailSyncSource === 'mcp' && !dryRun) {
            try {
              const lbOpt = await postLoopbackJson(
                '/api/rfchunt/gmail-sync',
                { max_messages: 30, dry_run: false },
                this.serverPort,
                10000
              );
              if (lbOpt.statusCode === 200 && lbOpt.data && Array.isArray(lbOpt.data.new_private_invitations)) {
                this._enqueuePendingTargets(lbOpt.data.new_private_invitations);
              }
            } catch (_) {}
          }

          const invites = sr ? Number(sr.private_invitations_count || 0) : 0;
          const events = sr ? Number(sr.events_parsed || 0) : 0;
          const ingested = sr ? Number(sr.new_events_ingested || 0) : 0;
          const newInvites = sr && Array.isArray(sr.new_private_invitations) ? sr.new_private_invitations : [];
          if (!dryRun && newInvites.length > 0) {
            this._enqueuePendingTargets(newInvites);
          }
          summary.private_invites_count = invites;
          summary.triage_events_parsed = events;
          stageRec.status = dryRun ? 'dry_run' : 'ok';
          stageRec.key_output = `invites=${invites}, parsed=${events}, ingested=${ingested}, queue=${(this.state.pending_targets_queue || []).length}`;
          stageRec.details = { source: gmailSyncSource, sync_result: sr };
        } else if (stage === 'hackerone_vision_cdp') {
          if (dryRun) {
            stageRec.status = 'dry_run';
            stageRec.key_output = `Planned CDP :${this.cdpPort} + moondream check on ${hackeroneUrl}`;
            summary.vision_summary = stageRec.key_output;
            stageRec.details = { planned_url: hackeroneUrl, cdp_port: this.cdpPort, use_vision: true };
          } else {
            const resp = await postLoopbackJson(
              '/api/rfchunt/hackerone-vision',
              {
                url: hackeroneUrl,
                existing_draft_url: hackeroneUrl,
                program_handle: activeProgram !== 'generic' ? activeProgram : undefined,
                action: 'check_inbox',
                live_cdp: true,
                auto_launch_browser: Boolean(cycleOptions.autoLaunchBrowser || this.defaultConfig.autoLaunchBrowser),
                cdp_port: this.cdpPort,
                use_vision: true,
                goal: `Inspect ${hackeroneUrl} with HackerOne computer vision and live CDP`,
              },
              this.serverPort,
              60000
            );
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
        } else if (stage === 'program_rank') {
          if (dryRun) {
            stageRec.status = 'dry_run';
            stageRec.key_output = 'Planned bb_rank_programs + bb_sync_public_directory';
            stageRec.details = { planned_tools: ['bb_rank_programs', 'bb_sync_public_directory'] };
          } else {
            const syncRes = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt-bugbounty',
              'bb_sync_public_directory',
              {},
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000 }
            ).catch((e) => ({ error: e.message || String(e) }));

            const rankRes = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt-bugbounty',
              'bb_rank_programs',
              { capacity: 10 },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000 }
            );
            const ranked = Array.isArray(rankRes && rankRes.ranked_programs) ? rankRes.ranked_programs : [];
            if (activeProgram === 'generic' && ranked.length > 0) {
              const topHandle = ranked[0].handle || ranked[0].program_handle || ranked[0].name;
              if (topHandle && /^[A-Za-z0-9_-]{1,64}$/.test(String(topHandle))) {
                activeProgram = String(topHandle);
                this.state.active_program = activeProgram;
              }
            }
            const topHandles = ranked.slice(0, 3).map((p) => p.handle || p.program_handle || p.name || '?').join(', ');
            stageRec.key_output = `ranked=${ranked.length}${topHandles ? ` (top: ${topHandles})` : ''}`;
            stageRec.details = { sync_public_directory: syncRes, rank_programs: rankRes };
          }
        } else if (stage === 'fast_ooda') {
          if (dryRun) {
            stageRec.status = 'dry_run';
            stageRec.key_output = `Planned bb_run_fast_ooda on ${activeTarget} (program=${activeProgram})`;
            summary.audit_status = 'dry_run (fast_ooda + ensemble_audit)';
            stageRec.details = { planned_tool: 'bb_run_fast_ooda', target: activeTarget, program: activeProgram };
          } else {
            oodaOutput = await bridge.invokeRfcHuntMcpToolAsync(
              'rfchunt-bugbounty',
              'bb_run_fast_ooda',
              { target: activeTarget, program: activeProgram, no_llm: false, trigger_browser: false },
              { rfchuntRoot, pythonExecutable: pythonExe, lane: 'exec', timeoutMs: 300000 }
            );
            const candCount = Array.isArray(oodaOutput && oodaOutput.top_candidates)
              ? oodaOutput.top_candidates.length
              : (oodaOutput && oodaOutput.findings_count != null ? oodaOutput.findings_count : 'done');
            stageRec.key_output = `program=${activeProgram}, candidates=${candCount}`;
            summary.audit_status = `fast_ooda=${candCount}`;
            stageRec.details = oodaOutput;
          }
        } else if (stage === 'ensemble_audit') {
          const ensBuilt = bridge.buildRfcHuntEnsembleArgs({
            target: activeTarget,
            proxy,
            program: activeProgram,
            dryRun,
            rfchuntRoot,
            pythonExecutable: pythonExe,
            cpuAware: true,
          });
          const ensRes = await this._spawnLoggedProcess(
            'rfchunt',
            ensBuilt.pythonExe,
            ensBuilt.argv,
            rfchuntRoot,
            'ensemble_audit',
            signal,
            Number(cycleOptions.timeoutMs || 600000)
          );
          const parsedJson = parseSwarmJsonFromStdout(ensRes.stdout);
          ensembleOutput = {
            exit_code: ensRes.status,
            argv: ensBuilt.argv,
            json: parsedJson,
            stdout_tail: ensRes.stdout.slice(-3000),
            stderr_tail: ensRes.stderr.slice(-1500),
          };
          if (/429|too many requests|rate limit/i.test(ensRes.stderr)) {
            rateLimitedOrTransient = true;
          }
          stageRec.status = ensRes.status === 0 ? (dryRun ? 'dry_run' : 'ok') : 'error';
          stageRec.key_output = `exit=${ensRes.status}, proxy=${proxy}, dry_run=${dryRun}`;
          summary.audit_status = `ensemble=${stageRec.status} (exit=${ensRes.status})`;
          stageRec.details = ensembleOutput;
        } else if (stage === 'qa_and_handoff') {
          let qaResult = null;
          let checkDraftsResult = null;
          let stagedDraftResult = null;
          let stagedDraftPath = '';
          let handoffSpec = null;
          let handoffErr = null;

          if (!dryRun) {
            try {
              // Map Stage 5 / Stage 6 outputs into bb_qa_drafts snapshots / markdown_file / markdown_body
              const candidates = [];
              if (oodaOutput && Array.isArray(oodaOutput.top_candidates)) {
                candidates.push(...oodaOutput.top_candidates);
              }
              if (ensembleOutput && ensembleOutput.json && Array.isArray(ensembleOutput.json.findings)) {
                candidates.push(...ensembleOutput.json.findings);
              }

              const snapshots = candidates
                .filter((c) => c && (c.title || c.vulnerability_information || c.summary || c.description))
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

              if (snapshots.length > 0) {
                qaResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_qa_drafts',
                  { snapshots, program: activeProgram, verify_sources: true },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000 }
                );
              } else if (mdFile && fs.existsSync(mdFile)) {
                qaResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_qa_drafts',
                  { markdown_file: mdFile, program: activeProgram, verify_sources: true },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000 }
                );
              } else if (mdBody) {
                qaResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_qa_drafts',
                  { markdown_body: mdBody, program: activeProgram, verify_sources: true },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 45000 }
                );
              }

              checkDraftsResult = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_check_drafts',
                {},
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000 }
              ).catch((e) => ({ error: e.message || String(e) }));

              // Stage draft ONLY if a candidate satisfies poc_verified === true and all 9 required fields
              const verifiedCand = candidates.find((c) =>
                c && c.poc_verified === true && c.asset && c.weakness_cwe && c.severity_rating && c.title && c.vulnerability_information && c.impact
              );
              if (verifiedCand) {
                stagedDraftPath = path.join(rfchuntRoot, 'reports', 'hackerone', `${activeProgram}_${Date.now()}.json`);
                stagedDraftResult = await bridge.invokeRfcHuntMcpToolAsync(
                  'rfchunt-bugbounty',
                  'bb_stage_hackerone_draft',
                  {
                    program_handle: String(verifiedCand.program_handle || activeProgram),
                    asset: String(verifiedCand.asset),
                    weakness_cwe: String(verifiedCand.weakness_cwe),
                    severity_rating: String(verifiedCand.severity_rating),
                    title: String(verifiedCand.title),
                    vulnerability_information: String(verifiedCand.vulnerability_information),
                    impact: String(verifiedCand.impact),
                    poc_verified: true,
                    poc_transcript: String(verifiedCand.poc_transcript || ''),
                    require_verified_poc: true,
                    out_path: stagedDraftPath,
                  },
                  { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000 }
                );
              }

              handoffSpec = await bridge.invokeRfcHuntMcpToolAsync(
                'rfchunt-bugbounty',
                'bb_browser_handoff_spec',
                {
                  platform: 'hackerone',
                  program_handle: activeProgram || 'inbox',
                  action: stagedDraftPath ? 'stage_draft' : 'check_inbox',
                  staged_draft_path: stagedDraftPath || undefined,
                  existing_draft_url: hackeroneUrl,
                },
                { rfchuntRoot, pythonExecutable: pythonExe, lane: 'query', timeoutMs: 30000 }
              );
            } catch (hErr) {
              handoffErr = hErr.message || String(hErr);
            }
          }

          const readyExists = fs.existsSync(paths.readyMd);
          let readyPreview = '';
          let readyDraftsCount = 0;
          if (readyExists) {
            try {
              const rawReady = fs.readFileSync(paths.readyMd, 'utf8');
              readyPreview = rawReady.slice(0, 1500).trim();
              const headingMatches = rawReady.match(/^#{2,3}\s+/gm);
              readyDraftsCount = headingMatches ? headingMatches.length : (rawReady.trim() ? 1 : 0);
            } catch (_) {}
          }
          this.state.drafts_ready_count = readyDraftsCount;
          summary.ready_md_exists = readyExists;
          summary.ready_drafts_count = readyDraftsCount;
          summary.ready_md_preview = readyPreview;

          stageRec.status = handoffErr ? 'partial' : (dryRun ? 'dry_run' : 'ok');
          stageRec.key_output = `ready_drafts=${readyDraftsCount}, READY_TO_CLICK_SUBMIT=${readyExists ? 'present' : 'absent'}${handoffErr ? `, warn=${handoffErr}` : ''}`;
          stageRec.details = {
            qa_result: qaResult,
            check_drafts: checkDraftsResult,
            staged_draft_result: stagedDraftResult,
            handoff_spec: handoffSpec,
            handoff_error: handoffErr,
            ready_md_path: paths.readyMd,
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

      if (hitlTriggered) {
        break;
      }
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

    try {
      writeJsonAtomic(this.paths.latestReportPath, report);
    } catch (_) {}

    report.markdown = formatCompactDirectorChatMarkdown(
      dryRun ? report : Object.assign({}, this.state, { last_report: report })
    );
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
      maxCycles: args['max-cycles'] ? Number(args['max-cycles']) : 0,
      target: typeof args.target === 'string' ? args.target : undefined,
      program: typeof args.program === 'string' ? args.program : undefined,
      proxy: typeof args.proxy === 'string' ? args.proxy : 'auto',
      cdpPort: args['cdp-port'] ? Number(args['cdp-port']) : 9222,
      port: args.port ? Number(args.port) : 5000,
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
  isProcessAlive,
  killChildTree,
  resolveDirectorPaths,
  writeJsonAtomic,
  appendNdjson,
  readDirectorLock,
  isLockRecordFresh,
  acquireDirectorLock,
  releaseDirectorLock,
  normalizeIntervalMinutes,
  computeBackoffSec,
  sendHttpControlRequest,
  DirectorDaemon,
};
