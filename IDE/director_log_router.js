'use strict';

/**
 * IDE/director_log_router.js
 * Native VS Code OutputChannel Log Router for HugOS IDE Threat Hunt Director & RFCHunt.
 *
 * Manages 3 sibling OutputChannels alongside `ModelFusion Server`:
 *   - `ModelFusion Director`  (channelKey: 'director',  file: director.log)
 *   - `rfchunt`               (channelKey: 'rfchunt',   file: rfchunt.log)
 *   - `rfchunt Provisioning`  (channelKey: 'provision', file: rfchunt_provision.log)
 *
 * Features:
 *   - ANSI CSI/SGR escape stripping
 *   - Pre-emit secret & PII redaction (env values + KEY=VALUE + Bearer/Basic headers)
 *   - Structured line format: [ISO-8601 UTC] [LEVEL] [component/stage] message
 *   - Rotating file sink (10 MB x 5 rotated archives) under %LOCALAPPDATA%\HugOS IDE\logs\
 *   - Burst coalescing (50 ms timer or 200 lines max per OutputChannel flush)
 *   - Zero-poll child stdout/stderr StreamLineSplitter attachment
 *   - Loopback SSE/NDJSON stream consumer (/api/rfchunt/logs/stream?channel=...)
 *   - Compact narrow-sidebar Chat Markdown formatter (no raw log dump)
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const CHANNEL_DEFS = Object.freeze({
  director: Object.freeze({
    key: 'director',
    name: 'ModelFusion Director',
    fileName: 'director.log',
  }),
  rfchunt: Object.freeze({
    key: 'rfchunt',
    name: 'rfchunt',
    fileName: 'rfchunt.log',
  }),
  provision: Object.freeze({
    key: 'provision',
    name: 'rfchunt Provisioning',
    fileName: 'rfchunt_provision.log',
  }),
});

const SECRET_ENV_KEYS = Object.freeze([
  'HACKERONE_API_TOKEN',
  'RFCHUNT_IMAP_PASSWORD',
  'RFCHUNT_GMAIL_ACCESS_TOKEN',
  'RFCHUNT_GMAIL_REFRESH_TOKEN',
  'RFCHUNT_SUPERVISOR_TOKEN',
  'HACKERONE_SESSION_COOKIE',
  'CYBERSTRIKE_API_TOKEN',
  'CYBERSTRIKE_TOKEN',
]);

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const DEFAULT_MAX_ARCHIVES = 5;
const DEFAULT_FLUSH_INTERVAL_MS = 50;
const DEFAULT_MAX_BATCH_LINES = 200;

function resolveDefaultLogDir() {
  const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || os.homedir();
  return path.join(localApp, 'HugOS IDE', 'logs');
}

function stripAnsi(input) {
  if (input === undefined || input === null) return '';
  return String(input)
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectSecretValues(extraEnv) {
  const values = new Set();
  const sources = [process.env];
  if (extraEnv && typeof extraEnv === 'object') {
    sources.push(extraEnv);
  }
  for (const src of sources) {
    if (!src) continue;
    for (const k of SECRET_ENV_KEYS) {
      const val = src[k];
      if (typeof val === 'string') {
        const trimmed = val.trim();
        if (trimmed.length >= 6) {
          values.add(trimmed);
        }
      }
    }
  }
  return Array.from(values).sort((a, b) => b.length - a.length);
}

function redactSecrets(input, extraEnv = null) {
  if (input === undefined || input === null) return '';
  let out = String(input);

  // 1. Scrub Bearer and Basic authorization credentials and CLI --cyberstrike-token flags
  out = out.replace(/\b(Bearer)\s+[A-Za-z0-9\-._~+/]+=*/gi, '$1 [REDACTED]');
  out = out.replace(/\b(Basic)\s+[A-Za-z0-9+/=]{4,}/gi, '$1 [REDACTED]');
  out = out.replace(/(--cyberstrike-token(?:\s*=\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[REDACTED]');

  // 2. Scrub KEY=VALUE, KEY: VALUE, and JSON "KEY": "VALUE" forms
  const keyAlternation = SECRET_ENV_KEYS.map(escapeRegExp).join('|');
  const kvRegex = new RegExp(
    `(["']?(?:${keyAlternation})["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;\\r\\n"']+)`,
    'gi'
  );
  out = out.replace(kvRegex, '$1[REDACTED]');

  // 3. Scrub raw secret strings present in process.env or extraEnv
  const rawSecrets = collectSecretValues(extraEnv);
  for (const secret of rawSecrets) {
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]');
    }
  }

  return out;
}

function formatStructuredLogLine(level, componentOrStage, message, timestamp, extraEnv = null) {
  const ts = timestamp instanceof Date
    ? timestamp.toISOString()
    : (typeof timestamp === 'string' && timestamp.trim() ? timestamp.trim() : new Date().toISOString());
  const normLevel = String(level || 'INFO').trim().toUpperCase();
  const normComp = stripAnsi(String(componentOrStage || 'general')).trim() || 'general';
  const cleanMsg = redactSecrets(stripAnsi(String(message || '')).replace(/\r?\n/g, ' ').trim(), extraEnv);
  return `[${ts}] [${normLevel}] [${normComp}] ${cleanMsg}`;
}

class StreamLineSplitter {
  constructor(onLine) {
    this._onLine = typeof onLine === 'function' ? onLine : () => {};
    this._buffer = '';
  }

  push(chunk) {
    if (chunk === undefined || chunk === null) return;
    this._buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    let idx = 0;
    while (true) {
      const nl = this._buffer.indexOf('\n', idx);
      if (nl === -1) {
        if (idx > 0) {
          this._buffer = this._buffer.slice(idx);
        }
        break;
      }
      const line = this._buffer.slice(idx, nl).replace(/\r$/, '');
      idx = nl + 1;
      if (line.length > 0) {
        this._onLine(line);
      }
    }
  }

  flush() {
    if (this._buffer.length > 0) {
      const rem = this._buffer.replace(/\r$/, '');
      this._buffer = '';
      if (rem.length > 0) {
        this._onLine(rem);
      }
    }
  }
}

function rotateLogFileIfNeeded(filePath, incomingBytes, maxFileBytes, maxArchives) {
  try {
    if (!fs.existsSync(filePath)) return;
    const stat = fs.statSync(filePath);
    if (stat.size + incomingBytes <= maxFileBytes) return;

    // Shift .(maxArchives-1) -> .maxArchives down to .1 -> .2, then current -> .1
    const oldest = `${filePath}.${maxArchives}`;
    try {
      if (fs.existsSync(oldest)) fs.unlinkSync(oldest);
    } catch (_) {}

    for (let i = maxArchives - 1; i >= 1; i--) {
      const src = `${filePath}.${i}`;
      const dst = `${filePath}.${i + 1}`;
      try {
        if (fs.existsSync(src)) {
          fs.renameSync(src, dst);
        }
      } catch (_) {}
    }

    try {
      fs.renameSync(filePath, `${filePath}.1`);
    } catch (_) {}
  } catch (_) {}
}

function createHeadlessChannelMock(name) {
  const lines = [];
  return {
    name,
    lines,
    append(text) {
      const parts = String(text || '').split(/\r?\n/);
      for (const p of parts) {
        if (p.length > 0) lines.push(p);
      }
    },
    appendLine(line) {
      const parts = String(line || '').split(/\r?\n/);
      for (const p of parts) {
        lines.push(p);
      }
    },
    show() {},
    clear() {
      lines.length = 0;
    },
    dispose() {},
  };
}

function createDirectorLogRouter(vscodeApi = null, options = {}) {
  const logDir = options.logDir ? path.resolve(String(options.logDir)) : resolveDefaultLogDir();
  const maxFileBytes = Math.max(1024, Number(options.maxFileBytes || DEFAULT_MAX_FILE_BYTES));
  const maxArchives = Math.max(1, Math.min(20, Number(options.maxArchives || DEFAULT_MAX_ARCHIVES)));
  const flushIntervalMs = Math.max(5, Number(options.flushIntervalMs || DEFAULT_FLUSH_INTERVAL_MS));
  const maxBatchLines = Math.max(1, Number(options.maxBatchLines || DEFAULT_MAX_BATCH_LINES));
  const extraEnv = options.extraEnv || options.env || null;
  const writeFiles = options.writeFiles !== false;

  const hasVscodeWindow = Boolean(
    vscodeApi &&
    vscodeApi.window &&
    typeof vscodeApi.window.createOutputChannel === 'function'
  );

  const channels = new Map();
  const queues = new Map();
  const flushTimers = new Map();
  const sseControllers = new Set();
  let disposed = false;

  if (writeFiles) {
    try {
      fs.mkdirSync(logDir, { recursive: true });
    } catch (_) {}
  }

  for (const def of Object.values(CHANNEL_DEFS)) {
    let ch = null;
    if (options.channels && options.channels[def.key]) {
      ch = options.channels[def.key];
    } else if (hasVscodeWindow) {
      ch = vscodeApi.window.createOutputChannel(def.name);
    } else {
      ch = createHeadlessChannelMock(def.name);
    }
    channels.set(def.key, {
      def,
      outputChannel: ch,
      logFile: path.join(logDir, def.fileName),
    });
    queues.set(def.key, []);
  }

  function resolveChannelKey(channelKey) {
    const k = String(channelKey || 'director').trim().toLowerCase();
    if (channels.has(k)) return k;
    if (k === 'modelfusion director') return 'director';
    if (k === 'rfchunt provisioning' || k === 'autoprovision') return 'provision';
    return 'director';
  }

  function writeLineToDisk(entry, formattedLine) {
    if (!writeFiles) return;
    try {
      fs.mkdirSync(logDir, { recursive: true });
      const payload = formattedLine + '\n';
      const payloadBytes = Buffer.byteLength(payload, 'utf8');
      rotateLogFileIfNeeded(entry.logFile, payloadBytes, maxFileBytes, maxArchives);
      fs.appendFileSync(entry.logFile, payload, 'utf8');
    } catch (_) {}
  }

  function flush(channelKey) {
    const key = resolveChannelKey(channelKey);
    const timer = flushTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      flushTimers.delete(key);
    }
    const q = queues.get(key);
    if (!q || q.length === 0) return 0;

    const entry = channels.get(key);
    let flushedCount = 0;
    while (q.length > 0) {
      const batch = q.splice(0, maxBatchLines);
      flushedCount += batch.length;
      const joined = batch.join('\n');
      try {
        if (entry && entry.outputChannel) {
          if (typeof entry.outputChannel.appendLine === 'function') {
            entry.outputChannel.appendLine(joined);
          } else if (typeof entry.outputChannel.append === 'function') {
            entry.outputChannel.append(joined + '\n');
          }
        }
      } catch (_) {}
    }
    return flushedCount;
  }

  function flushAll() {
    let total = 0;
    for (const key of channels.keys()) {
      total += flush(key);
    }
    return total;
  }

  function scheduleFlush(key) {
    if (disposed || flushTimers.has(key)) return;
    const t = setTimeout(() => {
      flushTimers.delete(key);
      flush(key);
    }, flushIntervalMs);
    if (t && typeof t.unref === 'function') {
      t.unref();
    }
    flushTimers.set(key, t);
  }

  function log(channelKey, level, componentOrStage, message, timestamp = null) {
    if (disposed) return '';
    const key = resolveChannelKey(channelKey);
    const entry = channels.get(key);
    const formatted = formatStructuredLogLine(level, componentOrStage, message, timestamp, extraEnv);

    writeLineToDisk(entry, formatted);

    const q = queues.get(key);
    q.push(formatted);
    if (q.length >= maxBatchLines) {
      flush(key);
    } else {
      scheduleFlush(key);
    }
    return formatted;
  }

  function emitRawLine(channelKey, rawLine, meta = {}) {
    const clean = stripAnsi(rawLine).trim();
    if (!clean) return '';
    const level = meta.level || (/^(?:error|traceback|fatal|critical)\b/i.test(clean) ? 'ERROR' : 'INFO');
    const component = meta.component || channelKey || 'rfchunt';
    return log(channelKey, level, component, clean, meta.timestamp || null);
  }

  function attachChildProcess(channelKey, child, label = 'process') {
    if (!child) return () => {};
    const key = resolveChannelKey(channelKey);
    const comp = String(label || key);

    const stdoutSplitter = new StreamLineSplitter((line) => {
      log(key, 'INFO', comp, line);
    });
    const stderrSplitter = new StreamLineSplitter((line) => {
      const lvl = /\b(?:traceback|exception|fatal|error)\b/i.test(line) ? 'ERROR' : 'WARN';
      log(key, lvl, comp, line);
    });

    const onStdout = (chunk) => stdoutSplitter.push(chunk);
    const onStderr = (chunk) => stderrSplitter.push(chunk);
    const onClose = () => {
      stdoutSplitter.flush();
      stderrSplitter.flush();
      flush(key);
    };

    if (child.stdout) {
      child.stdout.on('data', onStdout);
    }
    if (child.stderr) {
      child.stderr.on('data', onStderr);
    }
    child.once('close', onClose);

    return () => {
      try {
        if (child.stdout) child.stdout.removeListener('data', onStdout);
        if (child.stderr) child.stderr.removeListener('data', onStderr);
        child.removeListener('close', onClose);
        stdoutSplitter.flush();
        stderrSplitter.flush();
      } catch (_) {}
    };
  }

  function connectLoopbackSseStream(channelKey, port = 5000, streamOpts = {}) {
    const key = resolveChannelKey(channelKey);
    const resolvedPort = Number(port || 5000);
    if (!Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
      throw new Error(`Invalid loopback port: ${port}`);
    }

    const baseDelayMs = Math.max(200, Number(streamOpts.initialBackoffMs || 1000));
    const maxDelayMs = Math.max(baseDelayMs, Number(streamOpts.maxBackoffMs || 30000));
    let attempt = 0;
    let closed = false;
    let activeReq = null;
    let reconnectTimer = null;

    function handleStreamPayload(rawData) {
      const text = String(rawData || '').trim();
      if (!text) return;
      try {
        const obj = JSON.parse(text);
        if (obj && typeof obj === 'object') {
          const msg = obj.message || obj.msg || obj.line || JSON.stringify(obj);
          const lvl = obj.level || 'INFO';
          const comp = obj.component || obj.stage || key;
          const ts = obj.timestamp || obj.ts || null;
          log(key, lvl, comp, msg, ts);
          return;
        }
      } catch (_) {}
      log(key, 'INFO', `${key}/sse`, text);
    }

    function scheduleReconnect() {
      if (closed || disposed) return;
      const delay = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt));
      attempt = Math.min(attempt + 1, 8);
      reconnectTimer = setTimeout(connectOnce, delay);
      if (reconnectTimer && typeof reconnectTimer.unref === 'function') {
        reconnectTimer.unref();
      }
    }

    function connectOnce() {
      if (closed || disposed) return;
      const reqPath = `/api/rfchunt/logs/stream?channel=${encodeURIComponent(key)}`;
      const req = http.get(
        {
          host: '127.0.0.1',
          port: resolvedPort,
          path: reqPath,
          headers: { Accept: 'text/event-stream, application/x-ndjson' },
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            scheduleReconnect();
            return;
          }
          attempt = 0;
          let sseDataLines = [];
          const splitter = new StreamLineSplitter((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith(':')) return; // SSE comment / keepalive
            if (trimmed.startsWith('data:')) {
              sseDataLines.push(trimmed.slice(5).trimStart());
              return;
            }
            if (trimmed.startsWith('event:') || trimmed.startsWith('id:') || trimmed.startsWith('retry:')) {
              return;
            }
            if (trimmed.startsWith('{') && sseDataLines.length === 0) {
              handleStreamPayload(trimmed);
              return;
            }
            if (sseDataLines.length > 0) {
              handleStreamPayload(sseDataLines.join('\n'));
              sseDataLines = [];
            } else if (trimmed) {
              handleStreamPayload(trimmed);
            }
          });

          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            // Detect blank line event boundaries in SSE
            const parts = String(chunk).split(/\r?\n\r?\n/);
            if (parts.length > 1) {
              for (let i = 0; i < parts.length; i++) {
                splitter.push(parts[i] + '\n');
                splitter.flush();
                if (sseDataLines.length > 0) {
                  handleStreamPayload(sseDataLines.join('\n'));
                  sseDataLines = [];
                }
              }
            } else {
              splitter.push(chunk);
            }
          });
          res.on('end', () => {
            splitter.flush();
            if (sseDataLines.length > 0) {
              handleStreamPayload(sseDataLines.join('\n'));
              sseDataLines = [];
            }
            scheduleReconnect();
          });
          res.on('error', () => {
            scheduleReconnect();
          });
        }
      );

      req.on('error', () => {
        scheduleReconnect();
      });
      activeReq = req;
    }

    const controller = {
      channelKey: key,
      close() {
        closed = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (activeReq) {
          try { activeReq.destroy(); } catch (_) {}
          activeReq = null;
        }
        sseControllers.delete(controller);
      },
    };
    sseControllers.add(controller);
    connectOnce();
    return controller;
  }

  function showChannel(channelKey, preserveFocus = true) {
    const key = resolveChannelKey(channelKey);
    flush(key);
    const entry = channels.get(key);
    if (entry && entry.outputChannel && typeof entry.outputChannel.show === 'function') {
      try {
        entry.outputChannel.show(Boolean(preserveFocus));
      } catch (_) {}
    }
  }

  function getChannel(channelKey) {
    const key = resolveChannelKey(channelKey);
    const entry = channels.get(key);
    return entry ? entry.outputChannel : null;
  }

  function getLogFilePath(channelKey) {
    const key = resolveChannelKey(channelKey);
    const entry = channels.get(key);
    return entry ? entry.logFile : path.join(logDir, CHANNEL_DEFS.director.fileName);
  }

  function dispose() {
    if (disposed) return;
    flushAll();
    disposed = true;
    for (const ctrl of Array.from(sseControllers)) {
      ctrl.close();
    }
    for (const timer of flushTimers.values()) {
      clearTimeout(timer);
    }
    flushTimers.clear();
    for (const entry of channels.values()) {
      try {
        if (entry.outputChannel && typeof entry.outputChannel.dispose === 'function') {
          entry.outputChannel.dispose();
        }
      } catch (_) {}
    }
  }

  return {
    logDir,
    channels,
    log,
    info: (k, comp, msg, ts) => log(k, 'INFO', comp, msg, ts),
    warn: (k, comp, msg, ts) => log(k, 'WARN', comp, msg, ts),
    error: (k, comp, msg, ts) => log(k, 'ERROR', comp, msg, ts),
    debug: (k, comp, msg, ts) => log(k, 'DEBUG', comp, msg, ts),
    emitRawLine,
    attachChildProcess,
    connectLoopbackSseStream,
    showChannel,
    getChannel,
    getLogFilePath,
    flush,
    flushAll,
    dispose,
  };
}

function formatShortTime(tsInput) {
  if (!tsInput) return '-';
  const d = tsInput instanceof Date ? tsInput : new Date(tsInput);
  if (Number.isNaN(d.getTime())) return '-';
  return d.toISOString().slice(11, 19); // HH:MM:SS UTC
}

function sanitizeTableCell(val, maxLen = 72) {
  const clean = redactSecrets(stripAnsi(String(val || '')))
    .replace(/\|/g, '\\|')
    .replace(/\r?\n+/g, ' ')
    .trim();
  if (!clean) return '-';
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

/**
 * Formats a compact, narrow-sidebar-friendly Markdown summary for HugOS IDE Chat.
 * Never dumps raw `[Director 2026-...]` log blocks or deprecated `/schedule` commands.
 */
function formatCompactDirectorChatMarkdown(reportOrState = {}) {
  const obj = reportOrState || {};
  const report = obj.last_report && typeof obj.last_report === 'object' ? obj.last_report : obj;
  const loopState = obj.loop_state || report.loop_state || report.status || 'idle';
  const cycleNum = obj.cycle_number != null ? obj.cycle_number : (report.cycle_number != null ? report.cycle_number : null);
  const summary = report.summary || {};
  const program = obj.active_program || report.program || 'generic';
  const programProfile = obj.program_profile || summary.program_profile || '';
  const target = obj.active_target || report.target || '';
  const stages = Array.isArray(report.stages_executed)
    ? report.stages_executed
    : (Array.isArray(obj.stages_executed) ? obj.stages_executed : []);

  const draftsReady = obj.drafts_ready_count != null
    ? obj.drafts_ready_count
    : (summary.ready_drafts_count != null ? summary.ready_drafts_count : 0);
  const queueCount = Array.isArray(obj.pending_targets_queue)
    ? obj.pending_targets_queue.length
    : (summary.private_invites_count != null ? summary.private_invites_count : 0);
  const apiDraftsPosted = obj.api_drafts_posted != null
    ? obj.api_drafts_posted
    : (summary.api_drafts_posted != null ? summary.api_drafts_posted : 0);
  const existingPortalIntents = obj.existing_portal_intents_count != null
    ? obj.existing_portal_intents_count
    : (summary.existing_portal_intents_count != null ? summary.existing_portal_intents_count : 0);
  const qaPassedCount = obj.qa_passed_count != null
    ? obj.qa_passed_count
    : (summary.qa_passed_count != null ? summary.qa_passed_count : 0);
  const stagedCount = obj.staged_count != null
    ? obj.staged_count
    : (summary.staged_count != null ? summary.staged_count : 0);
  const filteredNoiseCount = obj.filtered_noise_count != null
    ? obj.filtered_noise_count
    : (summary.filtered_noise_count != null ? summary.filtered_noise_count : 0);
  const installedToolsCount = obj.installed_tools_count || summary.installed_tools_count || '';
  const toolsExecutedNames = Array.isArray(obj.tools_executed_names)
    ? obj.tools_executed_names
    : (Array.isArray(summary.tools_executed_names) ? summary.tools_executed_names : []);
  const toolsExecuted = obj.tools_executed != null
    ? obj.tools_executed
    : (summary.tools_executed != null
      ? summary.tools_executed
      : toolsExecutedNames.length);
  const vbTripped = Boolean(obj.violation_breaker_tripped === true || summary.violation_breaker_tripped === true);
  const vbLabel = vbTripped ? 'TRIPPED' : 'CLEAN';
  const draftUrls = Array.isArray(obj.draft_urls)
    ? obj.draft_urls
    : (Array.isArray(summary.draft_urls) ? summary.draft_urls : []);
  const unreadNotifCount = obj.unread_notifications_count != null
    ? obj.unread_notifications_count
    : (summary.unread_notifications_count != null ? summary.unread_notifications_count : 0);
  const needsActionCount = obj.needs_action_reports_count != null
    ? obj.needs_action_reports_count
    : (summary.needs_action_reports_count != null ? summary.needs_action_reports_count : 0);
  const needsActionReports = Array.isArray(obj.needs_action_reports)
    ? obj.needs_action_reports
    : (Array.isArray(summary.needs_action_reports) ? summary.needs_action_reports : []);
  const gatewayVpnRequired = Boolean(
    obj.gateway_vpn_required === true || summary.gateway_vpn_required === true
  );
  const verificationZipCount = obj.verification_zip_count != null
    ? obj.verification_zip_count
    : (summary.verification_zip_count != null ? summary.verification_zip_count : 0);
  const verificationZipPaths = Array.isArray(obj.verification_zip_paths)
    ? obj.verification_zip_paths
    : (Array.isArray(summary.verification_zip_paths) ? summary.verification_zip_paths : []);
  const uploadedAttachmentsCount = obj.uploaded_attachments_count != null
    ? obj.uploaded_attachments_count
    : (summary.uploaded_attachments_count != null ? summary.uploaded_attachments_count : 0);
  const portalSavedCount = obj.portal_saved_count != null
    ? obj.portal_saved_count
    : (summary.portal_saved_count != null ? summary.portal_saved_count : 0);
  const portalDraftsUrl = obj.portal_drafts_url
    || summary.portal_drafts_url
    || 'https://hackerone.com/bugs?view=draft&substates[]=editing';
  const portalSavedDraftUrls = Array.isArray(obj.portal_saved_draft_urls)
    ? obj.portal_saved_draft_urls
    : (Array.isArray(summary.portal_saved_draft_urls) ? summary.portal_saved_draft_urls : []);
  const accountState = (obj.account_state && typeof obj.account_state === 'object')
    ? obj.account_state
    : ((summary.account_state && typeof summary.account_state === 'object')
      ? summary.account_state
      : ((report.account_state && typeof report.account_state === 'object') ? report.account_state : null));
  const signalScore = accountState && accountState.signal_score != null
    ? accountState.signal_score
    : (obj.signal_score != null ? obj.signal_score : (summary.signal_score != null ? summary.signal_score : null));
  const signalEstablished = accountState && accountState.signal_established != null
    ? Boolean(accountState.signal_established)
    : Boolean(signalScore != null && Number(signalScore) !== 0);
  const reputationScore = accountState && accountState.reputation_score != null
    ? accountState.reputation_score
    : (obj.reputation_score != null ? obj.reputation_score : (summary.reputation_score != null ? summary.reputation_score : null));
  const monorepoDiffScope = (obj.monorepo_diff_scope && typeof obj.monorepo_diff_scope === 'object')
    ? obj.monorepo_diff_scope
    : ((summary.monorepo_diff_scope && typeof summary.monorepo_diff_scope === 'object') ? summary.monorepo_diff_scope : null);
  const formalDiffDiscrepancies = Number(
    obj.formal_diff_fuzzer_discrepancies ?? summary.formal_diff_fuzzer_discrepancies ?? 0
  ) || 0;
  const formalDiffPatchDelta = Number(
    obj.formal_diff_fuzzer_patch_delta_certified ?? summary.formal_diff_fuzzer_patch_delta_certified ?? 0
  ) || 0;
  const signalShieldSuppressed = Number(
    obj.signal_shield_suppressed_fp ?? summary.signal_shield_suppressed_fp ?? 0
  ) || 0;
  const formalHandoffPromoted = Number(
    obj.formal_handoff_promoted ?? summary.formal_handoff_promoted ?? 0
  ) || 0;
  const staleReadyDraftsFiltered = Number(
    obj.stale_ready_drafts_filtered ?? summary.stale_ready_drafts_filtered ?? 0
  ) || 0;

  const lines = [
    '### 🎯 Threat Hunt Director (`@director`)',
    '',
    `- **State:** \`${loopState}\`${cycleNum != null ? ` · **Cycle:** \`#${cycleNum}\`` : ''} · **Program:** \`${sanitizeTableCell(program, 40)}\`${programProfile ? ` · **Program Profile:** \`${sanitizeTableCell(programProfile, 32)}\`` : ''}${gatewayVpnRequired ? ' · **Gateway VPN Required:** `true`' : ''}`,
  ];

  if (target) {
    lines.push(`- **Target:** \`${sanitizeTableCell(target, 96)}\``);
  }
  if (['preflight_provision', 'cycle_active', 'cooldown_wait'].includes(loopState)) {
    const draftModeLabel = (obj.auto_post_drafts === false || summary.auto_post_drafts === false)
      ? 'Local-Only Drafts'
      : 'API Drafts';
    lines.push(
      `- **24/7 Autonomous Loop:** Active${obj.interval_minutes ? ` (every \`${obj.interval_minutes}m\`)` : ''}${obj.lock_owner_pid ? ` · PID \`${obj.lock_owner_pid}\`` : ''} · Paid BBP Auto-Rotation · All 7 Stages + PoC \`.zip\` + ${draftModeLabel}`
    );
  }
  if (obj.hitl_pause_reason) {
    lines.push(`- **⏸️ HITL Pause:** ${sanitizeTableCell(obj.hitl_pause_reason, 120)} (resolve in browser, then run \`@director /resume\`)`);
  }
  if (obj.next_tick_at) {
    lines.push(`- **Next Cycle:** \`${formatShortTime(obj.next_tick_at)} UTC\`${obj.backoff_sec ? ` (backoff \`${obj.backoff_sec}s\`)` : ''}`);
  }
  const toolNamePreview = toolsExecutedNames.length > 0
    ? ` (${toolsExecutedNames.slice(0, 6).map((t) => sanitizeTableCell(t, 32)).join(', ')}${toolsExecutedNames.length > 6 ? `, +${toolsExecutedNames.length - 6} more` : ''})`
    : '';
  lines.push(
    `- **Gmail Invites Queued:** \`${queueCount}\` · **Unread Notifications:** \`${unreadNotifCount}\` · **Needs More Info:** \`${needsActionCount}\``,
    `- **Synthesized & QA-Passed Drafts:** \`${qaPassedCount}\` (staged: \`${stagedCount}\`) · **Filtered Noise:** \`${filteredNoiseCount}\``,
    `- **Drafts Ready:** \`${draftsReady}\` · **Portal API Intents:** \`${existingPortalIntents}\` · **API Drafts Posted (Unsubmitted):** \`${apiDraftsPosted}\` · **PoC Archives (.zip):** \`${verificationZipCount}\` · **API Attachments Uploaded:** \`${uploadedAttachmentsCount}\`${staleReadyDraftsFiltered > 0 ? ` · **Stale Drafts Filtered:** \`${staleReadyDraftsFiltered}\`` : ''}`,
    `- **Tools Executed:** \`${toolsExecuted}\`${installedToolsCount ? ` (**Installed:** \`${sanitizeTableCell(installedToolsCount, 24)}\`)` : ''}${toolNamePreview} · **Violation Breaker:** \`${vbLabel}\` · **Auto-Submit:** \`false (HITL Locked)\` · **Auto-Accept:** \`false\``
  );
  if (signalScore != null || reputationScore != null) {
    lines.push(
      `- **HackerOne Signal / Reputation:** Signal=\`${signalScore != null ? signalScore : 'unestablished'}\` (established=\`${signalEstablished}\`)${reputationScore != null ? ` · Reputation=\`${reputationScore}\`` : ''}`
    );
  }
  if (monorepoDiffScope && monorepoDiffScope.is_giant_monorepo) {
    lines.push(
      `- **Monorepo Diff-Scope:** mode=\`${sanitizeTableCell(monorepoDiffScope.mode || 'diff_first', 28)}\` · changed=\`${Number(monorepoDiffScope.changed_files_count || 0)}\` · deps=\`${Number(monorepoDiffScope.dependency_files_count || 0)}\` · priority=\`${Number(monorepoDiffScope.priority_files_count || 0)}\` · full_tree_fallback=\`${Boolean(monorepoDiffScope.full_tree_fallback_executed)}\``
    );
  }
  if (formalDiffDiscrepancies > 0 || formalDiffPatchDelta > 0 || signalShieldSuppressed > 0 || formalHandoffPromoted > 0) {
    lines.push(
      `- **Formal Verification:** Diff-Fuzz Discrepancies=\`${formalDiffDiscrepancies}\` (Patch-Delta Certified=\`${formalDiffPatchDelta}\`) · Signal Shield FP Suppressed=\`${signalShieldSuppressed}\` · Formal Handoff Promoted=\`${formalHandoffPromoted}\``
    );
  }
  const portalListUrl = sanitizeTableCell(portalDraftsUrl || 'https://hackerone.com/bugs?view=draft&substates[]=editing', 80);
  if (portalSavedDraftUrls.length > 0) {
    const savedPreview = portalSavedDraftUrls.slice(0, 3).map((u) => sanitizeTableCell(u, 80)).join(', ');
    lines.push(
      `- **Portal Saved Drafts:** \`${portalSavedCount}\` (${savedPreview}${portalSavedDraftUrls.length > 3 ? `, +${portalSavedDraftUrls.length - 3} more` : ''}) · **More -> Draft:** ${portalListUrl}`
    );
  } else {
    lines.push(
      `- **Portal Saved Drafts:** \`${portalSavedCount}\` · **More -> Draft:** ${portalListUrl}`
    );
  }
  if (needsActionReports.length > 0) {
    const idPreview = needsActionReports
      .slice(0, 3)
      .map((r) => {
        const rawId = r && typeof r === 'object' ? (r.id || r.report_id || '') : r;
        const cleanId = sanitizeTableCell(String(rawId || '').replace(/^#/, ''), 24);
        return cleanId && cleanId !== '-' ? `\`#${cleanId}\`` : null;
      })
      .filter(Boolean)
      .join(', ');
    if (idPreview) {
      lines.push(
        `- **Needs More Info Reports:** ${idPreview}${needsActionReports.length > 3 ? ` (+${needsActionReports.length - 3} more)` : ''} — run \`@hackerone /package-poc\` to build a redacted \`.zip\``
      );
    }
  }
  if (verificationZipPaths.length > 0) {
    const zipPreview = verificationZipPaths
      .slice(0, 2)
      .map((p) => `\`${sanitizeTableCell(path.basename(String(p)) || String(p), 64)}\``)
      .join(', ');
    lines.push(`- **Verification Archives (.zip):** ${zipPreview}${verificationZipPaths.length > 2 ? `, +${verificationZipPaths.length - 2} more` : ''}`);
  }
  if (draftUrls.length > 0) {
    lines.push(`- **Unsubmitted Draft URLs:** ${draftUrls.slice(0, 3).map((u) => sanitizeTableCell(u, 80)).join(', ')}`);
  }

  if (stages.length > 0) {
    lines.push('', '| Stage | Status | Time | Summary |', '|---|---|---|---|');
    for (const st of stages) {
      const stageName = sanitizeTableCell(st.stage || 'unknown', 28);
      const stStatus = sanitizeTableCell(st.status || 'unknown', 18);
      const timeStr = st.finished_at
        ? formatShortTime(st.finished_at)
        : (st.duration_ms != null ? `${Math.round(Number(st.duration_ms) / 100) / 10}s` : '-');
      const keyOut = sanitizeTableCell(st.key_output || st.error || '-', 140);
      lines.push(`| \`${stageName}\` | \`${stStatus}\` | \`${timeStr}\` | ${keyOut} |`);
    }
  }

  lines.push(
    '',
    '📺 **Live Logs:** [Open `ModelFusion Director` Output](command:hugos.director.showLogs) (`View -> Output -> ModelFusion Director` / `rfchunt` / `rfchunt Provisioning`)',
    '',
    '**Commands:** `@director /run` · `@director /start` · `@director /pause` · `@director /resume` · `@director /stop` · `@director /plan` · `@director /status`'
  );

  return lines.join('\n');
}

module.exports = {
  CHANNEL_DEFS,
  SECRET_ENV_KEYS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_ARCHIVES,
  DEFAULT_FLUSH_INTERVAL_MS,
  DEFAULT_MAX_BATCH_LINES,
  resolveDefaultLogDir,
  stripAnsi,
  redactSecrets,
  formatStructuredLogLine,
  StreamLineSplitter,
  rotateLogFileIfNeeded,
  createDirectorLogRouter,
  formatCompactDirectorChatMarkdown,
};
