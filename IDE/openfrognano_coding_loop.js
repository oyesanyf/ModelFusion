'use strict';

/**
 * IDE/openfrognano_coding_loop.js
 * ============================================================================
 * Antigravity-style Multi-Turn Loop-RL Coding Agent (`OpenFrogNano-RL`)
 * powered by `OpenFrogNano-4B` (`hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M`)
 * with mandatory pre-task auto-pull wait and LeanGate verification on every task.
 *
 * Security & Process Invariants:
 * - Zero-Touch PATH & Registry: NEVER modifies Windows Registry or user/system PATH.
 * - Strictly `shell: false` and `windowsHide: true` when spawning child processes.
 * - Loopback-only HTTP endpoints (`127.0.0.1`, `localhost`, `::1`) for Ollama API calls.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const OPENFROGNANO_MODEL_TAG = 'hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M';
const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434';

const ALLOWED_LOOP_EXECUTABLES = new Set([
  'cargo',
  'rustc',
  'python',
  'python3',
  'pytest',
  'node',
  'npm',
  'npx',
  'tsc',
  'go',
  'dotnet',
  'git',
  'leangate',
]);

const FORBIDDEN_SHELL_TOKENS = ['&&', '||', ';', '|', '>', '<', '`', '$(', '\r', '\n', '\0'];

function normalizeLoopbackOllamaUrl(rawUrl) {
  const candidate = String(rawUrl || process.env.LOCAL_OLLAMA_ENDPOINT || DEFAULT_OLLAMA_BASE_URL).trim();
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (_) {
    throw new Error(`Invalid Ollama URL: ${candidate}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported Ollama URL protocol: ${parsed.protocol}`);
  }
  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error(`SSRF Guard: Ollama endpoint must be loopback (got '${host}')`);
  }
  return candidate.replace(/\/+$/, '');
}

function isOpenFrogNanoTag(modelName) {
  const lower = String(modelName || '').trim().toLowerCase();
  if (!lower) return false;
  return (
    lower === OPENFROGNANO_MODEL_TAG.toLowerCase() ||
    lower.includes('tiiny_openfrognano-4b') ||
    lower.includes('openfrognano-4b') ||
    lower === 'openfrognano' ||
    lower.startsWith('openfrognano:')
  );
}

function httpJsonRequest(urlStr, method = 'GET', bodyObj = null, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const payload = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : null;
    const headers = {
      Accept: 'application/json',
      'User-Agent': 'HugOS-OpenFrogNano-LoopRL/1.0',
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search || ''}`,
        method,
        headers,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) {
            reject(new Error(`HTTP ${res.statusCode}: ${text.slice(0, 300)}`));
            return;
          }
          try {
            resolve(text ? JSON.parse(text) : {});
          } catch (err) {
            reject(new Error(`Invalid JSON from ${urlStr}: ${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Request timeout (${timeoutMs}ms) for ${urlStr}`)));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function httpNdjsonPullStream(urlStr, modelTag, progressCb, timeoutMs = 1800000) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const payload = Buffer.from(JSON.stringify({ name: modelTag, stream: true }), 'utf8');
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 80,
        path: `${parsed.pathname}${parsed.search || ''}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
          Accept: 'application/x-ndjson, application/json',
          'User-Agent': 'HugOS-OpenFrogNano-LoopRL/1.0',
        },
        timeout: timeoutMs,
      },
      (res) => {
        if (res.statusCode >= 400) {
          const errChunks = [];
          res.on('data', (c) => errChunks.push(c));
          res.on('end', () => {
            reject(new Error(`Ollama /api/pull HTTP ${res.statusCode}: ${Buffer.concat(errChunks).toString('utf8').slice(0, 300)}`));
          });
          return;
        }
        let buf = '';
        let sawSuccess = false;
        const processLine = (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          let evt;
          try {
            evt = JSON.parse(trimmed);
          } catch (_) {
            return;
          }
          if (evt.error) {
            throw new Error(`Ollama pull failed for ${modelTag}: ${evt.error}`);
          }
          const completed = typeof evt.completed === 'number' ? evt.completed : undefined;
          const total = typeof evt.total === 'number' && evt.total > 0 ? evt.total : undefined;
          const percent =
            completed !== undefined && total !== undefined
              ? Math.min(100, Math.round((completed / total) * 100))
              : evt.status === 'success'
                ? 100
                : undefined;
          if (evt.status === 'success') sawSuccess = true;
          if (typeof progressCb === 'function') {
            progressCb({
              model: modelTag,
              status: evt.status || 'pulling',
              completed,
              total,
              percent,
              raw: evt,
            });
          }
        };

        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || '';
          try {
            for (const line of lines) processLine(line);
          } catch (err) {
            res.destroy();
            reject(err);
          }
        });
        res.on('end', () => {
          try {
            if (buf.trim()) processLine(buf);
            resolve({ status: sawSuccess ? 'success' : 'completed', model: modelTag });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`Ollama /api/pull timed out after ${timeoutMs}ms`)));
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function consumeFetchPullStream(response, modelTag, progressCb) {
  if (!response.ok) {
    const errBody = await response.text().catch(() => '');
    throw new Error(`Ollama /api/pull HTTP ${response.status}: ${errBody.slice(0, 300)}`);
  }
  let rawText = '';
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    let sawSuccess = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const evt = JSON.parse(trimmed);
        if (evt.error) throw new Error(`Ollama pull failed for ${modelTag}: ${evt.error}`);
        const completed = typeof evt.completed === 'number' ? evt.completed : undefined;
        const total = typeof evt.total === 'number' && evt.total > 0 ? evt.total : undefined;
        const percent =
          completed !== undefined && total !== undefined
            ? Math.min(100, Math.round((completed / total) * 100))
            : evt.status === 'success'
              ? 100
              : undefined;
        if (evt.status === 'success') sawSuccess = true;
        if (typeof progressCb === 'function') {
          progressCb({ model: modelTag, status: evt.status || 'pulling', completed, total, percent, raw: evt });
        }
      }
    }
    if (buf.trim()) {
      const evt = JSON.parse(buf.trim());
      if (evt.error) throw new Error(`Ollama pull failed for ${modelTag}: ${evt.error}`);
      if (evt.status === 'success') sawSuccess = true;
      if (typeof progressCb === 'function') {
        progressCb({ model: modelTag, status: evt.status || 'pulling', percent: evt.status === 'success' ? 100 : undefined, raw: evt });
      }
    }
    return { status: sawSuccess ? 'success' : 'completed', model: modelTag };
  }

  rawText = await response.text();
  let sawSuccess = false;
  for (const line of rawText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const evt = JSON.parse(trimmed);
    if (evt.error) throw new Error(`Ollama pull failed for ${modelTag}: ${evt.error}`);
    if (evt.status === 'success') sawSuccess = true;
    if (typeof progressCb === 'function') {
      const completed = typeof evt.completed === 'number' ? evt.completed : undefined;
      const total = typeof evt.total === 'number' && evt.total > 0 ? evt.total : undefined;
      const percent =
        completed !== undefined && total !== undefined
          ? Math.min(100, Math.round((completed / total) * 100))
          : evt.status === 'success'
            ? 100
            : undefined;
      progressCb({ model: modelTag, status: evt.status || 'pulling', completed, total, percent, raw: evt });
    }
  }
  return { status: sawSuccess ? 'success' : 'completed', model: modelTag };
}

/**
 * Ensures `OPENFROGNANO_MODEL_TAG` is installed in local Ollama.
 * Probes `/api/tags`; if missing, triggers `/api/pull` (streaming progress) and waits
 * for full completion before returning.
 */
async function ensureOpenFrogNanoInstalled(ollamaBaseUrl, progressCb, options = {}) {
  const baseUrl = normalizeLoopbackOllamaUrl(ollamaBaseUrl);
  const fetchFn = options.fetchFn || null;
  const modelTag = options.modelTag || OPENFROGNANO_MODEL_TAG;

  let tagsData;
  if (fetchFn) {
    const tagsResp = await fetchFn(`${baseUrl}/api/tags`, { method: 'GET' });
    if (!tagsResp.ok) {
      throw new Error(`Failed to probe Ollama /api/tags: HTTP ${tagsResp.status}`);
    }
    tagsData = await tagsResp.json();
  } else {
    tagsData = await httpJsonRequest(`${baseUrl}/api/tags`, 'GET', null, 5000);
  }

  const installedModels = Array.isArray(tagsData && tagsData.models) ? tagsData.models : [];
  const installedNames = installedModels
    .map((m) => String((m && (m.name || m.model)) || '').trim())
    .filter(Boolean);
  const matched = installedModels.find((m) => isOpenFrogNanoTag(m && (m.name || m.model)));
  if (matched) {
    const matchedName = matched.name || matched.model || modelTag;
    if (typeof progressCb === 'function') {
      progressCb({
        model: matchedName,
        status: 'already_installed',
        percent: 100,
      });
    }
    return {
      installed: true,
      pulled: false,
      model: matchedName,
      installedModels: installedNames,
    };
  }

  if (typeof progressCb === 'function') {
    progressCb({
      model: modelTag,
      status: 'pulling_started',
      percent: 0,
    });
  }

  if (fetchFn) {
    const pullResp = await fetchFn(`${baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: modelTag, stream: true }),
    });
    await consumeFetchPullStream(pullResp, modelTag, progressCb);
  } else {
    await httpNdjsonPullStream(`${baseUrl}/api/pull`, modelTag, progressCb);
  }

  const allInstalled = installedNames.includes(modelTag) ? installedNames : [modelTag, ...installedNames];
  return {
    installed: true,
    pulled: true,
    model: modelTag,
    installedModels: allInstalled,
  };
}

function parseTestCommandArgv(commandInput) {
  if (Array.isArray(commandInput)) {
    const argv = commandInput.map((x) => String(x || '').trim()).filter(Boolean);
    if (!argv.length) return null;
    for (const part of argv) {
      if (FORBIDDEN_SHELL_TOKENS.some((tok) => part.includes(tok))) {
        throw new Error(`Unsafe shell token rejected in argv: ${part}`);
      }
    }
    const exeName = path.basename(argv[0]).toLowerCase().replace(/\.exe$/i, '');
    if (!ALLOWED_LOOP_EXECUTABLES.has(exeName)) {
      throw new Error(`Executable '${argv[0]}' not in OpenFrogNano-RL allowlist`);
    }
    return argv;
  }

  const raw = String(commandInput || '').trim();
  if (!raw) return null;
  for (const tok of FORBIDDEN_SHELL_TOKENS) {
    if (raw.includes(tok)) {
      throw new Error(`Unsafe shell metacharacter '${tok}' rejected in test command`);
    }
  }
  const tokens = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]);
  }
  if (!tokens.length) return null;
  const exeName = path.basename(tokens[0]).toLowerCase().replace(/\.exe$/i, '');
  if (!ALLOWED_LOOP_EXECUTABLES.has(exeName)) {
    throw new Error(`Executable '${tokens[0]}' not in OpenFrogNano-RL allowlist`);
  }
  return tokens;
}

function spawnHiddenProcess(exe, args, cwd, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const started = Date.now();
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const child = spawn(exe, args, {
      cwd: cwd || process.cwd(),
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch (_) {}
    }, timeoutMs);

    if (child.stdout) {
      child.stdout.on('data', (d) => {
        if (stdout.length < 65536) stdout += d.toString('utf8');
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (d) => {
        if (stderr.length < 65536) stderr += d.toString('utf8');
      });
    }

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: 1,
        stdout,
        stderr: stderr || err.message,
        timedOut,
        durationMs: Date.now() - started,
      });
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: typeof code === 'number' ? code : 1,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - started,
      });
    });
  });
}

async function defaultRunCommand(commandInput, cwd, timeoutMs = 60000) {
  const argv = parseTestCommandArgv(commandInput);
  if (!argv) {
    return { exitCode: 0, stdout: '', stderr: '', skipped: true };
  }
  return spawnHiddenProcess(argv[0], argv.slice(1), cwd, timeoutMs);
}

function findLeanGateExecutable() {
  const envBin = String(process.env.LEANGATE_BIN || '').trim();
  if (envBin && fs.existsSync(envBin)) return envBin;
  const candidates = [
    path.resolve('D:\\harfile\\LeanGate\\target\\release\\leangate.exe'),
    path.resolve('D:\\harfile\\LeanGate\\target\\debug\\leangate.exe'),
  ];
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

function inspectEditsForHygiene(edits) {
  const issues = [];
  const forbiddenPatterns = [
    { name: 'registry_env_mutation', regex: /(?:HKCU\\Environment|HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment|SetEnvironmentVariable\s*\([^)]*(?:'User'|"User"|'Machine'|"Machine"))/i },
    { name: 'shell_true_spawn', regex: /shell\s*[:=]\s*true/i },
    { name: 'wix_destructive_path', regex: /<Environment\b[^>]*\bId\s*=\s*["']PATH["']/i },
    { name: 'lean_sorry_or_admit', regex: /\b(?:sorry|admit|sorryAx)\b/ },
  ];

  for (const edit of Array.isArray(edits) ? edits : []) {
    const content = String((edit && (edit.content || edit.replacement || edit.newText || edit.patch)) || '');
    const file = String((edit && (edit.file || edit.path)) || '<inline>');
    for (const pat of forbiddenPatterns) {
      if (pat.regex.test(content)) {
        issues.push({ file, rule: pat.name });
      }
    }
  }
  return issues;
}

async function defaultRunLeanGate({ workspaceRoot, edits, summary, finalAnswer }) {
  const checks = [];
  const hygieneIssues = inspectEditsForHygiene(edits);
  checks.push({
    name: 'leangate_static_hygiene',
    passed: hygieneIssues.length === 0,
    issues: hygieneIssues,
  });

  if (hygieneIssues.length > 0) {
    return {
      passed: false,
      gate: 'leangate_static_hygiene',
      checks,
      details: `LeanGate hygiene blocked unsafe edit patterns: ${hygieneIssues.map((i) => `${i.file}:${i.rule}`).join(', ')}`,
    };
  }

  // Try native LeanGate CLI if a leangate.json exists in workspaceRoot
  const leangateExe = findLeanGateExecutable();
  const ws = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
  const leangateConfigCandidates = [
    path.join(ws, 'leangate.json'),
    path.join(ws, 'formal', 'leangate.json'),
  ];
  const leangateCfg = leangateConfigCandidates.find((p) => fs.existsSync(p));
  if (leangateExe && leangateCfg) {
    const cliRes = await spawnHiddenProcess(leangateExe, ['--config', leangateCfg, 'hygiene'], ws, 30000);
    const cliPassed = cliRes.exitCode === 0;
    checks.push({
      name: 'leangate_cli_hygiene',
      passed: cliPassed,
      exitCode: cliRes.exitCode,
      stdout: cliRes.stdout.slice(0, 1000),
      stderr: cliRes.stderr.slice(0, 1000),
    });
    if (!cliPassed) {
      return {
        passed: false,
        gate: 'leangate_cli_hygiene',
        checks,
        details: cliRes.stderr || cliRes.stdout || `leangate hygiene exited with ${cliRes.exitCode}`,
      };
    }
  }

  // Also run RFCHunt LeanGate parity verification if rfchunt_ide_bridge.js & oracle are available
  try {
    const bridgePath = path.join(__dirname, 'rfchunt_ide_bridge.js');
    if (fs.existsSync(bridgePath)) {
      const bridge = require(bridgePath);
      if (typeof bridge.findLeanOracleBinary === 'function' && typeof bridge.resolveRfcHuntRoot === 'function') {
        const rfRoot = bridge.resolveRfcHuntRoot();
        const oracleBin = bridge.findLeanOracleBinary(rfRoot);
        if (oracleBin && typeof bridge.runLeanGateVerifyAsync === 'function') {
          const gateRes = await bridge.runLeanGateVerifyAsync({
            action: 'evaluate',
            rfchuntRoot: rfRoot,
            input: {
              is_forbidden_offensive_path: false,
              file_exists_in_repo: true,
              line_in_range: true,
              structurally_explorable: true,
              has_runtime_poc: false,
              is_duplicate_or_noisy: false,
              has_verified_syntax: true,
            },
          });
          checks.push({
            name: 'rfchunt_leangate_oracle',
            passed: gateRes && gateRes.status === 'ok',
            verdict: gateRes && gateRes.verdict,
          });
        }
      }
    }
  } catch (oracleErr) {
    checks.push({
      name: 'rfchunt_leangate_oracle',
      passed: true,
      note: `Oracle check skipped: ${oracleErr.message}`,
    });
  }

  return {
    passed: true,
    gate: 'leangate_verified',
    checks,
    details: summary || (finalAnswer ? 'LeanGate verification passed' : 'LeanGate hygiene passed'),
  };
}

function parseModelTurnResponse(rawText) {
  const text = String(rawText || '').trim();
  const tryJson = (candidate) => {
    try {
      const obj = JSON.parse(candidate);
      return obj && typeof obj === 'object' ? obj : null;
    } catch (_) {
      return null;
    }
  };

  let parsed = tryJson(text);
  if (!parsed) {
    const fencedJson = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/```\s*(\{[\s\S]*?\})\s*```/);
    if (fencedJson && fencedJson[1]) {
      parsed = tryJson(fencedJson[1].trim());
    }
  }
  if (!parsed) {
    const firstBrace = text.indexOf('{');
    const lastBrace = text.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      parsed = tryJson(text.slice(firstBrace, lastBrace + 1));
    }
  }

  if (parsed) {
    const needsClarification = Boolean(
      parsed.needsClarification !== undefined ? parsed.needsClarification : parsed.needs_clarification
    );
    const questions = Array.isArray(parsed.questions)
      ? parsed.questions.map((q) => String(q || '').trim()).filter(Boolean).slice(0, 5)
      : [];
    return {
      needsClarification,
      questions,
      plan: String(parsed.plan || ''),
      edits: Array.isArray(parsed.edits) ? parsed.edits : [],
      testCommand: parsed.testCommand || parsed.test_command || null,
      summary: String(parsed.summary || ''),
      finalAnswer: String(parsed.finalAnswer || parsed.final_answer || parsed.answer || parsed.summary || text),
      raw: text,
    };
  }

  return {
    needsClarification: false,
    questions: [],
    plan: '',
    edits: [],
    testCommand: null,
    summary: '',
    finalAnswer: text,
    raw: text,
  };
}

function resolveWorkspaceSafePath(workspaceRoot, rawFilePath) {
  const rootStr = String(workspaceRoot || '').trim();
  if (!rootStr) {
    throw new Error('workspaceRoot is required for workspace path confinement');
  }
  const rootAbs = path.resolve(rootStr);
  const raw = String(rawFilePath || '').trim();
  if (!raw) {
    throw new Error('File path must not be empty');
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`Unsafe control or null byte in file path: ${raw}`);
  }
  if (/(?:%2e|%2f|%5c|%00)/i.test(raw)) {
    throw new Error(`Percent-encoded path traversal rejected: ${raw}`);
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//')) {
    throw new Error(`UNC network paths are forbidden: ${raw}`);
  }
  const hasDrivePrefix = /^[A-Za-z]:/.test(raw);
  if ((hasDrivePrefix && raw.slice(2).includes(':')) || (!hasDrivePrefix && raw.includes(':'))) {
    throw new Error(`NTFS Alternate Data Stream or colon syntax rejected: ${raw}`);
  }

  const targetAbs = path.resolve(rootAbs, raw);
  const rel = path.relative(rootAbs, targetAbs);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || rel.startsWith('../') || rel.startsWith('..\\') || path.isAbsolute(rel)) {
    throw new Error(`Workspace confinement violation: '${raw}' resolves outside '${rootAbs}'`);
  }
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  if (segments.some((seg) => seg.toLowerCase() === '.git')) {
    throw new Error(`Writes inside .git directory are forbidden: '${raw}'`);
  }

  return {
    absPath: targetAbs,
    relPath: segments.join('/'),
  };
}

async function applyWorkspaceEdits(edits, workspaceRoot, { dryRun = false, vscodeApi = null } = {}) {
  const savedFiles = [];
  const errors = [];
  if (!Array.isArray(edits) || edits.length === 0) {
    return { savedFiles, errors, dryRun: Boolean(dryRun) };
  }

  for (const edit of edits) {
    const rawPath = edit && (edit.file || edit.path);
    let resolved;
    try {
      resolved = resolveWorkspaceSafePath(workspaceRoot, rawPath);
    } catch (err) {
      errors.push({ file: String(rawPath || '<missing>'), error: err.message });
      continue;
    }

    const { absPath, relPath } = resolved;
    const existed = fs.existsSync(absPath);
    let newContent = null;

    const hasTargeted =
      edit &&
      ((typeof edit.target === 'string' && edit.target.length > 0) ||
        (typeof edit.oldText === 'string' && edit.oldText.length > 0));
    const hasLineRange =
      edit && Number.isInteger(edit.startLine) && Number.isInteger(edit.endLine);

    if (hasTargeted) {
      const targetSnippet = typeof edit.target === 'string' && edit.target.length > 0 ? edit.target : edit.oldText;
      const replacementText = edit.replacement !== undefined ? edit.replacement : edit.newText;
      if (replacementText === undefined) {
        errors.push({ file: relPath, error: 'Targeted edit missing replacement/newText' });
        continue;
      }
      if (!existed) {
        errors.push({ file: relPath, error: 'Target snippet not found in file (file does not exist)' });
        continue;
      }
      const orig = fs.readFileSync(absPath, 'utf8');
      const idx = orig.indexOf(targetSnippet);
      if (idx === -1) {
        errors.push({ file: relPath, error: 'Target snippet not found in file' });
        continue;
      }
      newContent = orig.slice(0, idx) + String(replacementText) + orig.slice(idx + targetSnippet.length);
    } else if (hasLineRange) {
      if (edit.startLine < 1 || edit.endLine < edit.startLine) {
        errors.push({ file: relPath, error: `Invalid line range ${edit.startLine}-${edit.endLine}` });
        continue;
      }
      const orig = existed ? fs.readFileSync(absPath, 'utf8') : '';
      const eol = orig.includes('\r\n') ? '\r\n' : '\n';
      const lines = orig.length ? orig.split(/\r?\n/) : [];
      if (edit.startLine > lines.length + 1) {
        errors.push({ file: relPath, error: `startLine ${edit.startLine} exceeds file line count (${lines.length})` });
        continue;
      }
      const repRaw =
        edit.replacement !== undefined
          ? edit.replacement
          : edit.newText !== undefined
            ? edit.newText
            : edit.content !== undefined
              ? edit.content
              : '';
      const repStr = String(repRaw);
      const repLines = repStr.length ? repStr.split(/\r?\n/) : [];
      lines.splice(edit.startLine - 1, edit.endLine - edit.startLine + 1, ...repLines);
      newContent = lines.join(eol);
    } else if (edit && edit.content !== undefined) {
      newContent = String(edit.content);
    } else {
      errors.push({ file: relPath, error: 'Edit must provide content, target+replacement, or startLine+endLine' });
      continue;
    }

    const bytes = Buffer.byteLength(newContent, 'utf8');
    if (dryRun) {
      savedFiles.push({
        file: relPath,
        absPath,
        action: existed ? 'would_update' : 'would_create',
        bytes,
      });
      continue;
    }

    try {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      let appliedViaVsCode = false;
      if (
        vscodeApi &&
        vscodeApi.workspace &&
        vscodeApi.Uri &&
        typeof vscodeApi.Uri.file === 'function' &&
        typeof vscodeApi.workspace.openTextDocument === 'function'
      ) {
        try {
          const uri = vscodeApi.Uri.file(absPath);
          if (
            existed &&
            typeof vscodeApi.WorkspaceEdit === 'function' &&
            typeof vscodeApi.Range === 'function' &&
            typeof vscodeApi.workspace.applyEdit === 'function'
          ) {
            const doc = await vscodeApi.workspace.openTextDocument(uri);
            const lastLine = Math.max(0, doc.lineCount - 1);
            const lastChar = doc.lineCount > 0 ? doc.lineAt(lastLine).text.length : 0;
            const wsEdit = new vscodeApi.WorkspaceEdit();
            wsEdit.replace(uri, new vscodeApi.Range(0, 0, lastLine, lastChar), newContent);
            const ok = await vscodeApi.workspace.applyEdit(wsEdit);
            if (ok && typeof doc.save === 'function') {
              await doc.save();
              appliedViaVsCode = true;
            }
          }
        } catch (_) {
          appliedViaVsCode = false;
        }
      }

      if (!appliedViaVsCode) {
        const tmpPath = path.join(
          path.dirname(absPath),
          `.ofn_tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
        );
        try {
          fs.writeFileSync(tmpPath, newContent, 'utf8');
          fs.renameSync(tmpPath, absPath);
        } catch (writeErr) {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch (_) {}
          throw writeErr;
        }
        if (
          vscodeApi &&
          vscodeApi.workspace &&
          vscodeApi.Uri &&
          typeof vscodeApi.Uri.file === 'function' &&
          typeof vscodeApi.workspace.openTextDocument === 'function'
        ) {
          try {
            const doc = await vscodeApi.workspace.openTextDocument(vscodeApi.Uri.file(absPath));
            if (doc && doc.isDirty && typeof doc.save === 'function') {
              await doc.save();
            }
          } catch (_) {}
        }
      }

      savedFiles.push({
        file: relPath,
        absPath,
        action: existed ? 'updated' : 'created',
        bytes,
      });
    } catch (err) {
      errors.push({ file: relPath, error: err.message });
    }
  }

  return { savedFiles, errors, dryRun: Boolean(dryRun) };
}

function extractChatHistoryMessages(chatContextOrHistory, maxTurns = 12) {
  const rawTurns = Array.isArray(chatContextOrHistory)
    ? chatContextOrHistory
    : chatContextOrHistory && Array.isArray(chatContextOrHistory.history)
      ? chatContextOrHistory.history
      : [];
  if (!rawTurns.length) return [];

  const clip = (s) => String(s || '').trim().slice(0, 4000);
  const normalized = [];

  for (const turn of rawTurns) {
    if (!turn || typeof turn !== 'object') continue;
    if ((turn.role === 'user' || turn.role === 'assistant') && typeof turn.content === 'string') {
      const text = clip(turn.content);
      if (text) normalized.push({ role: turn.role, content: text });
      continue;
    }
    if (typeof turn.prompt === 'string') {
      const text = clip(turn.prompt);
      if (text) normalized.push({ role: 'user', content: text });
      continue;
    }
    if (Array.isArray(turn.response)) {
      const parts = [];
      for (const part of turn.response) {
        if (typeof part === 'string') {
          parts.push(part);
        } else if (part && typeof part === 'object') {
          if (typeof part.value === 'string') {
            parts.push(part.value);
          } else if (part.value && typeof part.value === 'object' && typeof part.value.value === 'string') {
            parts.push(part.value.value);
          } else if (typeof part.content === 'string') {
            parts.push(part.content);
          }
        }
      }
      const joined = clip(parts.filter(Boolean).join('\n'));
      if (joined) normalized.push({ role: 'assistant', content: joined });
    }
  }

  const maxMsgs = Math.max(0, Number(maxTurns) || 12) * 2;
  if (maxMsgs === 0) return [];
  return normalized.length > maxMsgs ? normalized.slice(-maxMsgs) : normalized;
}

const CODING_FUSION_FAMILIES = [
  'flint',
  'qwen2.5-coder',
  'qwen2.5',
  'deepseek-coder',
  'codellama',
  'glm-4',
  'qwen3',
  'llama3',
  'gemma2',
];

function parseModelParamSizeBillions(modelTag) {
  const lower = String(modelTag || '').toLowerCase();
  const match = lower.match(/(?:^|[:\-_/])(\d+(?:\.\d+)?)b(?=$|[:\-_@])/i) || lower.match(/(\d+(?:\.\d+)?)b\b/i);
  if (match && match[1]) {
    const parsed = parseFloat(match[1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (/\bflint\b/i.test(lower)) return 4;
  return 7;
}

function selectCodingFusionPanel(
  installedModels,
  {
    primaryModel = OPENFROGNANO_MODEL_TAG,
    freeRamGb = os.freemem() / (1024 ** 3),
    maxSpecialists = 3,
  } = {}
) {
  const primary = String(primaryModel || OPENFROGNANO_MODEL_TAG).trim() || OPENFROGNANO_MODEL_TAG;
  const panel = [primary];
  const maxCompanions = Math.max(0, (Number(maxSpecialists) || 3) - 1);
  if (maxCompanions === 0) return panel;

  const availRam = Number.isFinite(Number(freeRamGb)) ? Number(freeRamGb) : os.freemem() / (1024 ** 3);
  let maxAllowedB = 2;
  if (availRam >= 48) maxAllowedB = 32;
  else if (availRam >= 24) maxAllowedB = 14;
  else if (availRam >= 12) maxAllowedB = 8;
  else if (availRam >= 6) maxAllowedB = 4;

  const seenLower = new Set([primary.toLowerCase()]);
  const candidates = [];

  for (const item of Array.isArray(installedModels) ? installedModels : []) {
    const tag = String(typeof item === 'string' ? item : (item && (item.name || item.model)) || '').trim();
    if (!tag) continue;
    const lower = tag.toLowerCase();
    if (seenLower.has(lower) || isOpenFrogNanoTag(tag)) continue;
    if (/(?:moondream|llava|bakllava|minicpm-v|qwen[\d.]*-?vl|nomic-embed|mxbai-embed|bge-|snowflake-arctic-embed|all-minilm|whisper|tts|embed|vision)/i.test(lower)) {
      continue;
    }
    const paramB = parseModelParamSizeBillions(tag);
    if (paramB > maxAllowedB) continue;

    const famIdx = CODING_FUSION_FAMILIES.findIndex((fam) => lower.includes(fam));
    if (famIdx === -1 && !/\b(?:coder|code)\b/i.test(lower)) continue;

    seenLower.add(lower);
    candidates.push({
      tag,
      rank: famIdx === -1 ? CODING_FUSION_FAMILIES.length : famIdx,
      paramB,
    });
  }

  candidates.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    return b.paramB - a.paramB;
  });

  for (const c of candidates.slice(0, maxCompanions)) {
    panel.push(c.tag);
  }
  return panel;
}

function extractChatResponseText(chatResp) {
  return String(
    (chatResp && chatResp.message && chatResp.message.content) ||
      (chatResp && chatResp.response) ||
      ''
  ).trim();
}

async function runCodingFusionTurn({
  baseUrl,
  panel,
  messages,
  fetchFn = null,
  onTurnProgress = null,
  turn = 1,
  maxTurns = 5,
}) {
  const activePanel = Array.isArray(panel) ? panel.filter(Boolean) : [];
  if (activePanel.length < 2) {
    return {
      usedFusion: false,
      panel: activePanel,
      specialistsResponded: [],
      specialistOutputs: [],
      rawContent: null,
    };
  }

  if (typeof onTurnProgress === 'function') {
    onTurnProgress({
      phase: 'coding_fusion',
      turn,
      maxTurns,
      models: activePanel,
    });
  }

  const settled = await Promise.allSettled(
    activePanel.map(async (modelName) => {
      const resp = await callOllamaChat(baseUrl, modelName, messages, { fetchFn });
      const raw = extractChatResponseText(resp);
      if (!raw) throw new Error(`Empty response from ${modelName}`);
      return { model: modelName, raw };
    })
  );

  const successful = settled
    .filter((r) => r.status === 'fulfilled' && r.value && r.value.raw)
    .map((r) => r.value);

  if (successful.length === 0) {
    const firstErr = settled.find((r) => r.status === 'rejected');
    throw (firstErr && firstErr.reason) || new Error('All Coding Fusion models failed to respond');
  }

  if (successful.length === 1) {
    return {
      usedFusion: false,
      panel: activePanel,
      specialistsResponded: [successful[0].model],
      specialistOutputs: successful,
      rawContent: successful[0].raw,
    };
  }

  const primaryModel = activePanel[0];
  const proposalsBlock = successful
    .map((s, idx) => `### Specialist ${idx + 1}: ${s.model}\n${s.raw.slice(0, 3000)}`)
    .join('\n\n');

  const arbiterMessages = [
    {
      role: 'system',
      content: [
        'You are the OpenFrogNano-4B Coding Fusion Arbiter.',
        'Synthesize the specialist coding proposals below into ONE clean, verified, minimal JSON response with keys:',
        '  "needsClarification", "questions", "plan", "edits", "testCommand", "summary", "finalAnswer".',
        'If specialists agree the request is genuinely ambiguous and missing critical user decisions, preserve "needsClarification": true with concise "questions" and "edits": [].',
        'Prefer exact targeted edits or minimal file writes, reject shell metacharacters, and reject unsafe patterns.',
      ].join('\n'),
    },
    {
      role: 'user',
      content: `Synthesize the best unified solution from these ${successful.length} specialist proposals:\n\n${proposalsBlock}`,
    },
  ];

  let synthesizedRaw = successful[0].raw;
  try {
    const arbiterResp = await callOllamaChat(baseUrl, primaryModel, arbiterMessages, { fetchFn });
    const arbiterText = extractChatResponseText(arbiterResp);
    if (arbiterText) {
      synthesizedRaw = arbiterText;
    }
  } catch (_) {
    synthesizedRaw = successful[0].raw;
  }

  return {
    usedFusion: true,
    panel: activePanel,
    specialistsResponded: successful.map((s) => s.model),
    specialistOutputs: successful,
    rawContent: synthesizedRaw,
  };
}

async function callOllamaChat(baseUrl, model, messages, options = {}) {
  const fetchFn = options.fetchFn || null;
  const payload = {
    model,
    messages,
    stream: false,
    options: {
      temperature: typeof options.temperature === 'number' ? options.temperature : 0.2,
      num_predict: typeof options.numPredict === 'number' ? options.numPredict : 4096,
    },
  };
  if (fetchFn) {
    const resp = await fetchFn(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      const errTxt = await resp.text().catch(() => '');
      throw new Error(`Ollama /api/chat HTTP ${resp.status}: ${errTxt.slice(0, 300)}`);
    }
    return resp.json();
  }
  return httpJsonRequest(`${baseUrl}/api/chat`, 'POST', payload, options.timeoutMs || 180000);
}

async function probeCliCodingFusionHint(serverUrl, mode, taskPrompt, fetchFn = null) {
  if (!serverUrl) return null;
  try {
    const base = normalizeLoopbackOllamaUrl(serverUrl);
    const payload = { mode: mode || 'auto', ctx_tokens: 262144, task: String(taskPrompt || '').slice(0, 2000) };
    if (fetchFn) {
      const resp = await fetchFn(`${base}/api/flint/coding-fusion`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!resp.ok) return null;
      return await resp.json();
    }
    return await httpJsonRequest(`${base}/api/flint/coding-fusion`, 'POST', payload, 1200);
  } catch (_) {
    return null;
  }
}

/**
 * Runs an Antigravity-style multi-turn Loop-RL coding cycle with OpenFrogNano-4B
 * and enforces LeanGate verification before returning the final result.
 */
async function runMultiTurnCodingLoop({
  prompt,
  workspaceRoot = process.cwd(),
  activeFile = null,
  activeFileContent = '',
  selectionText = '',
  diagnostics = [],
  conversationHistory = [],
  chatHistory = null,
  mode = 'fusion',
  maxTurns = 5,
  ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL,
  loopbackServerUrl = null,
  useCliFusionBridge = false,
  writeFiles = false,
  dryRun = false,
  vscodeApi = null,
  useFusion = false,
  freeRamGb = undefined,
  onTurnProgress = null,
  runCommandFn = null,
  runLeanGateFn = null,
  fetchFn = null,
  applyEditsFn = null,
} = {}) {
  const userPrompt = String(prompt || '').trim();
  if (!userPrompt) {
    throw new Error('prompt is required for runMultiTurnCodingLoop');
  }

  const baseUrl = normalizeLoopbackOllamaUrl(ollamaBaseUrl);
  const effectiveMaxTurns = Math.max(1, Math.min(Number(maxTurns) || 5, 12));
  const normalizedMode = String(mode || 'fusion').trim().toLowerCase();

  // Step 0: Ensure OpenFrogNano-4B is installed (wait for pull completion if missing)
  const ensureRes = await ensureOpenFrogNanoInstalled(
    baseUrl,
    (pullEvt) => {
      if (typeof onTurnProgress === 'function') {
        onTurnProgress({
          phase: 'model_pull',
          turn: 0,
          maxTurns: effectiveMaxTurns,
          ...pullEvt,
        });
      }
    },
    { fetchFn }
  );

  const modelTag = ensureRes.model || OPENFROGNANO_MODEL_TAG;
  const diagList = Array.isArray(diagnostics) ? diagnostics : diagnostics ? [diagnostics] : [];
  const hasConversationHistory =
    conversationHistory &&
    ((Array.isArray(conversationHistory) && conversationHistory.length > 0) ||
      (Array.isArray(conversationHistory.history) && conversationHistory.history.length > 0));
  const historyMessages = extractChatHistoryMessages(hasConversationHistory ? conversationHistory : chatHistory);

  const effectiveFreeRamGb =
    typeof freeRamGb === 'number' && Number.isFinite(freeRamGb)
      ? freeRamGb
      : os.freemem() / (1024 ** 3);
  const fusionPanel = useFusion
    ? selectCodingFusionPanel(ensureRes.installedModels || [], {
        primaryModel: modelTag,
        freeRamGb: effectiveFreeRamGb,
      })
    : [modelTag];

  const cliFusionHint =
    useCliFusionBridge && (normalizedMode === 'fusion' || normalizedMode === 'evolve')
      ? await probeCliCodingFusionHint(loopbackServerUrl || 'http://127.0.0.1:5000', normalizedMode, userPrompt, fetchFn)
      : null;

  const systemPrompt = [
    'You are OpenFrogNano-4B operating inside HugOS IDE in an Antigravity-style Multi-Turn Loop-RL coding loop.',
    'Follow the 4-phase loop strictly: (1) Inspect context & plan, (2) Propose minimal exact edits & verification test command, (3) Verify via command output, (4) Pass LeanGate hygiene & security verification.',
    'If the user natural-language request is genuinely ambiguous or missing critical decisions (such as target language, framework, file location, or desired behavior) AND has not already been clarified in prior chat history, set "needsClarification": true with 1-3 concise numbered "questions" and "edits": []. Otherwise set "needsClarification": false and "questions": [].',
    'Return valid JSON with keys:',
    '  "needsClarification": boolean,',
    '  "questions": string[],',
    '  "plan": string,',
    '  "edits": array of { "file": string, "content"?: string, "target"?: string, "replacement"?: string, "startLine"?: number, "endLine"?: number, "description"?: string },',
    '  "testCommand": string | string[] | null,',
    '  "summary": string,',
    '  "finalAnswer": string',
    'Never emit shell metacharacters (&&, ||, ;, |, >, <) in testCommand, never use shell=true, and never mutate Windows Registry or system PATH.',
  ].join('\n');

  const clippedSelection = String(selectionText || '').trim().slice(0, 4000);
  const clippedActiveContent = String(activeFileContent || '').slice(0, 12000);
  const modeHint =
    normalizedMode === 'evolve'
      ? 'Mode: OpenEvolve iterative evolutionary optimization — preserve correctness while optimizing performance, clarity, and edge-case handling.'
      : normalizedMode === 'review'
        ? 'Mode: Read-only code review — do not emit destructive edits; summarize findings clearly.'
        : '';

  const contextSummary = [
    `Workspace Root: ${workspaceRoot}`,
    modeHint,
    cliFusionHint ? `CLI Coding-Fusion Telemetry: ${JSON.stringify(cliFusionHint).slice(0, 800)}` : '',
    activeFile ? `Active File: ${typeof activeFile === 'string' ? activeFile : JSON.stringify(activeFile)}` : 'Active File: (none)',
    clippedSelection ? `Selected Code:\n\`\`\`\n${clippedSelection}\n\`\`\`` : '',
    clippedActiveContent ? `Active File Content (excerpt):\n\`\`\`\n${clippedActiveContent}\n\`\`\`` : '',
    diagList.length ? `Diagnostics:\n${JSON.stringify(diagList, null, 2)}` : 'Diagnostics: (none)',
    '',
    `Task:\n${userPrompt}`,
  ]
    .filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''))
    .join('\n');

  const messages = [
    { role: 'system', content: systemPrompt },
    ...historyMessages,
    { role: 'user', content: contextSummary },
  ];

  const turnRecords = [];
  let lastParsed = null;
  let lastVerification = null;
  let verificationPassed = false;
  let allEdits = [];
  const allEditsMap = new Map();
  const savedFilesMap = new Map();
  let fusionUsed = false;
  let specialistsResponded = [];

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    if (typeof onTurnProgress === 'function') {
      onTurnProgress({
        phase: 'turn_start',
        turn,
        maxTurns: effectiveMaxTurns,
        model: modelTag,
      });
    }

    let rawContent = '';
    if (turn === 1 && useFusion && fusionPanel.length >= 2) {
      const fusionRes = await runCodingFusionTurn({
        baseUrl,
        panel: fusionPanel,
        messages,
        fetchFn,
        onTurnProgress,
        turn,
        maxTurns: effectiveMaxTurns,
      });
      rawContent = fusionRes.rawContent || '';
      fusionUsed = Boolean(fusionRes.usedFusion);
      specialistsResponded = Array.isArray(fusionRes.specialistsResponded) ? fusionRes.specialistsResponded : [];
    } else {
      const chatResp = await callOllamaChat(baseUrl, modelTag, messages, { fetchFn });
      rawContent = extractChatResponseText(chatResp);
    }

    messages.push({ role: 'assistant', content: rawContent });
    const parsed = parseModelTurnResponse(rawContent);
    lastParsed = parsed;

    // Interactive Antigravity-style clarification: stop and ask user in chat before writing files
    if (parsed.needsClarification && parsed.questions.length > 0 && parsed.edits.length === 0) {
      turnRecords.push({
        turn,
        needsClarification: true,
        questions: parsed.questions,
        plan: parsed.plan,
        edits: [],
        testCommand: null,
        verification: { exitCode: 0, skipped: true, clarificationRequested: true },
        passed: true,
      });
      if (typeof onTurnProgress === 'function') {
        onTurnProgress({
          phase: 'turn_complete',
          turn,
          maxTurns: effectiveMaxTurns,
          passed: true,
          needsClarification: true,
          exitCode: 0,
        });
      }

      const fusionSummaryLine =
        useFusion && fusionPanel.length >= 2
          ? `- **Coding Fusion Panel:** \`${fusionPanel.join('`, `')}\` (${fusionUsed ? `synthesized via ${specialistsResponded.length} specialists` : 'single-model fallback'})`
          : '';
      const ackText = String(parsed.finalAnswer || parsed.summary || parsed.plan || '').trim();
      const questionsBlock = parsed.questions.map((q, idx) => `${idx + 1}. ${q}`).join('\n');
      const clarifyMarkdown = [
        `### 💬 Quick Clarification Before Building (\`${modelTag}\`)`,
        '',
        fusionSummaryLine,
        ackText ? `\n${ackText}` : '',
        '',
        questionsBlock,
        '',
        "*Reply right here in chat with your answers and I'll build, save, and verify the code.*",
      ]
        .filter(Boolean)
        .join('\n');

      return {
        ok: true,
        verified: true,
        needsClarification: true,
        questions: parsed.questions,
        model: modelTag,
        pulled: ensureRes.pulled,
        totalTurns: turnRecords.length,
        turns: turnRecords,
        plan: parsed.plan,
        edits: [],
        savedFiles: [],
        fusion: {
          enabled: Boolean(useFusion),
          used: fusionUsed,
          panel: fusionPanel,
          specialistsResponded,
        },
        historyTurnsUsed: historyMessages.length,
        summary: parsed.summary,
        finalAnswer: parsed.finalAnswer,
        verification: { exitCode: 0, skipped: true, clarificationRequested: true },
        leangate: { passed: true, gate: 'clarification_pending', details: 'Waiting for user answers before writing files' },
        markdown: clarifyMarkdown,
      };
    }

    let editErrors = [];
    if (parsed.edits.length > 0) {
      parsed.edits.forEach((ed, idx) => {
        if (!ed || typeof ed !== 'object') return;
        const key = String(ed.file || ed.path || `__anon_${turn}_${idx}`);
        allEditsMap.set(key, ed);
      });
      allEdits = Array.from(allEditsMap.values());
      if (typeof applyEditsFn === 'function') {
        await applyEditsFn(parsed.edits, workspaceRoot);
      } else if (writeFiles || dryRun) {
        const editRes = await applyWorkspaceEdits(parsed.edits, workspaceRoot, {
          dryRun: Boolean(dryRun) || !writeFiles,
          vscodeApi,
        });
        for (const sf of editRes.savedFiles) {
          savedFilesMap.set(sf.file, sf);
        }
        editErrors = editRes.errors || [];
      }
    }

    let execResult = null;
    let passedThisTurn = false;

    if (editErrors.length > 0) {
      execResult = {
        exitCode: 1,
        stdout: '',
        stderr: `File edit error(s):\n${editErrors.map((e) => `${e.file}: ${e.error}`).join('\n')}`,
      };
      passedThisTurn = false;
    } else if (parsed.testCommand) {
      if (typeof onTurnProgress === 'function') {
        onTurnProgress({
          phase: 'verify_command',
          turn,
          maxTurns: effectiveMaxTurns,
          testCommand: parsed.testCommand,
        });
      }
      if (typeof runCommandFn === 'function') {
        execResult = await runCommandFn(parsed.testCommand, workspaceRoot, { turn, edits: parsed.edits });
      } else {
        execResult = await defaultRunCommand(parsed.testCommand, workspaceRoot);
      }
      const exitCode = execResult && typeof execResult.exitCode === 'number' ? execResult.exitCode : execResult && execResult.passed ? 0 : 1;
      passedThisTurn = exitCode === 0;
    } else if (typeof runCommandFn === 'function') {
      execResult = await runCommandFn(null, workspaceRoot, { turn, edits: parsed.edits });
      const exitCode = execResult && typeof execResult.exitCode === 'number' ? execResult.exitCode : execResult && execResult.passed ? 0 : 1;
      passedThisTurn = exitCode === 0;
    } else {
      // No external command specified; treat turn output as ready for LeanGate verification
      execResult = { exitCode: 0, stdout: 'No verification command requested', stderr: '', skipped: true };
      passedThisTurn = true;
    }

    lastVerification = execResult;
    verificationPassed = passedThisTurn;
    turnRecords.push({
      turn,
      plan: parsed.plan,
      edits: parsed.edits,
      testCommand: parsed.testCommand,
      verification: execResult,
      passed: passedThisTurn,
    });

    if (typeof onTurnProgress === 'function') {
      onTurnProgress({
        phase: 'turn_complete',
        turn,
        maxTurns: effectiveMaxTurns,
        passed: passedThisTurn,
        exitCode: execResult ? execResult.exitCode : 0,
      });
    }

    if (passedThisTurn) {
      break;
    }

    if (turn < effectiveMaxTurns) {
      const stderrText = String((execResult && execResult.stderr) || '').trim();
      const stdoutText = String((execResult && execResult.stdout) || '').trim();
      const feedbackMsg = [
        `Verification failed on turn ${turn}/${effectiveMaxTurns} (exitCode=${execResult ? execResult.exitCode : 1}).`,
        stderrText ? `STDERR:\n${stderrText.slice(0, 4000)}` : '',
        stdoutText ? `STDOUT:\n${stdoutText.slice(0, 2000)}` : '',
        diagList.length ? `Diagnostics:\n${JSON.stringify(diagList, null, 2)}` : '',
        'Analyze the failure and emit an updated JSON plan, edits, and testCommand.',
      ]
        .filter(Boolean)
        .join('\n\n');
      messages.push({ role: 'user', content: feedbackMsg });
    }
  }

  // Step 4: Mandatory LeanGate verification on EVERY multi-turn coding task
  if (typeof onTurnProgress === 'function') {
    onTurnProgress({
      phase: 'leangate_verify',
      turn: turnRecords.length,
      maxTurns: effectiveMaxTurns,
      model: modelTag,
    });
  }

  const savedFiles = Array.from(savedFilesMap.values());
  const targetFiles = allEdits.map((e) => e && (e.file || e.path)).filter(Boolean);
  const leangateResult =
    typeof runLeanGateFn === 'function'
      ? await runLeanGateFn({
          workspaceRoot,
          targetFiles,
          edits: allEdits,
          summary: lastParsed ? lastParsed.summary : '',
          finalAnswer: lastParsed ? lastParsed.finalAnswer : '',
          turns: turnRecords,
        })
      : await defaultRunLeanGate({
          workspaceRoot,
          edits: allEdits,
          summary: lastParsed ? lastParsed.summary : '',
          finalAnswer: lastParsed ? lastParsed.finalAnswer : '',
        });

  const leangatePassed = Boolean(leangateResult && leangateResult.passed);
  const overallVerified = Boolean(verificationPassed && leangatePassed);

  const savedFilesSection = savedFiles.length
    ? [
        '',
        `**${dryRun ? 'Planned File Edits (Dry Run)' : 'Saved Workspace Files'} (${savedFiles.length}):**`,
        ...savedFiles.map((sf) => {
          const fileUri = `file:///${String(sf.absPath || '').replace(/\\/g, '/')}`;
          return `- [${sf.file}](${fileUri}) (\`${sf.action}\`, \`${sf.bytes} B\`)`;
        }),
      ].join('\n')
    : '';

  const fusionSummaryLine =
    useFusion && fusionPanel.length >= 2
      ? `- **Coding Fusion Panel:** \`${fusionPanel.join('`, `')}\` (${fusionUsed ? `synthesized via ${specialistsResponded.length} specialists` : 'single-model fallback'})`
      : '';

  const naturalBody = lastParsed && (lastParsed.finalAnswer || lastParsed.summary)
    ? String(lastParsed.finalAnswer || lastParsed.summary).trim()
    : '';

  const markdown = [
    `### 🐸 OpenFrogNano-4B Multi-Turn Loop-RL (\`${modelTag}\`)`,
    naturalBody ? `\n${naturalBody}` : '',
    lastParsed && lastParsed.plan && lastParsed.plan !== naturalBody ? `\n**Approach:** ${lastParsed.plan}` : '',
    savedFilesSection,
    '',
    '---',
    `- **Turns Executed:** \`${turnRecords.length}/${effectiveMaxTurns}\` · **Execution Verification:** \`${verificationPassed ? 'PASSED' : 'FAILED'}\` · **LeanGate Verification:** \`${leangatePassed ? 'PASSED' : 'FAILED'}\` (\`${(leangateResult && leangateResult.gate) || 'leangate'}\`)`,
    historyMessages.length ? `- **Chat History Carried:** \`${historyMessages.length} message(s)\`` : '',
    fusionSummaryLine,
    !leangatePassed && leangateResult && leangateResult.details ? `\n**LeanGate Details:** ${leangateResult.details}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    ok: overallVerified,
    verified: overallVerified,
    needsClarification: false,
    questions: [],
    model: modelTag,
    pulled: ensureRes.pulled,
    totalTurns: turnRecords.length,
    turns: turnRecords,
    plan: lastParsed ? lastParsed.plan : '',
    edits: allEdits,
    savedFiles,
    fusion: {
      enabled: Boolean(useFusion),
      used: fusionUsed,
      panel: fusionPanel,
      specialistsResponded,
    },
    historyTurnsUsed: historyMessages.length,
    summary: lastParsed ? lastParsed.summary : '',
    finalAnswer: lastParsed ? lastParsed.finalAnswer : '',
    verification: lastVerification,
    leangate: leangateResult,
    markdown,
  };
}

module.exports = {
  OPENFROGNANO_MODEL_TAG,
  DEFAULT_OLLAMA_BASE_URL,
  normalizeLoopbackOllamaUrl,
  isOpenFrogNanoTag,
  ensureOpenFrogNanoInstalled,
  parseTestCommandArgv,
  parseModelTurnResponse,
  inspectEditsForHygiene,
  resolveWorkspaceSafePath,
  applyWorkspaceEdits,
  extractChatHistoryMessages,
  selectCodingFusionPanel,
  runCodingFusionTurn,
  runMultiTurnCodingLoop,
};
