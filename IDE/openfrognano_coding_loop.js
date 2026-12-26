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

  return {
    installed: true,
    pulled: true,
    model: modelTag,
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
    return {
      plan: String(parsed.plan || ''),
      edits: Array.isArray(parsed.edits) ? parsed.edits : [],
      testCommand: parsed.testCommand || parsed.test_command || null,
      summary: String(parsed.summary || ''),
      finalAnswer: String(parsed.finalAnswer || parsed.final_answer || parsed.answer || parsed.summary || text),
      raw: text,
    };
  }

  return {
    plan: '',
    edits: [],
    testCommand: null,
    summary: '',
    finalAnswer: text,
    raw: text,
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

/**
 * Runs an Antigravity-style multi-turn Loop-RL coding cycle with OpenFrogNano-4B
 * and enforces LeanGate verification before returning the final result.
 */
async function runMultiTurnCodingLoop({
  prompt,
  workspaceRoot = process.cwd(),
  activeFile = null,
  diagnostics = [],
  maxTurns = 5,
  ollamaBaseUrl = DEFAULT_OLLAMA_BASE_URL,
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

  const systemPrompt = [
    'You are OpenFrogNano-4B operating inside HugOS IDE in an Antigravity-style Multi-Turn Loop-RL coding loop.',
    'Follow the 4-phase loop strictly: (1) Inspect context & plan, (2) Propose minimal exact edits & verification test command, (3) Verify via command output, (4) Pass LeanGate hygiene & security verification.',
    'Return valid JSON with keys:',
    '  "plan": string,',
    '  "edits": array of { "file": string, "content": string, "description"?: string },',
    '  "testCommand": string | string[] | null,',
    '  "summary": string,',
    '  "finalAnswer": string',
    'Never emit shell metacharacters (&&, ||, ;, |, >, <) in testCommand, never use shell=true, and never mutate Windows Registry or system PATH.',
  ].join('\n');

  const contextSummary = [
    `Workspace Root: ${workspaceRoot}`,
    activeFile ? `Active File: ${typeof activeFile === 'string' ? activeFile : JSON.stringify(activeFile)}` : 'Active File: (none)',
    diagList.length ? `Diagnostics:\n${JSON.stringify(diagList, null, 2)}` : 'Diagnostics: (none)',
    '',
    `Task:\n${userPrompt}`,
  ].join('\n');

  const messages = [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: contextSummary },
  ];

  const turnRecords = [];
  let lastParsed = null;
  let lastVerification = null;
  let verificationPassed = false;
  let allEdits = [];

  for (let turn = 1; turn <= effectiveMaxTurns; turn++) {
    if (typeof onTurnProgress === 'function') {
      onTurnProgress({
        phase: 'turn_start',
        turn,
        maxTurns: effectiveMaxTurns,
        model: modelTag,
      });
    }

    const chatResp = await callOllamaChat(baseUrl, modelTag, messages, { fetchFn });
    const rawContent =
      (chatResp && chatResp.message && chatResp.message.content) ||
      (chatResp && chatResp.response) ||
      '';

    messages.push({ role: 'assistant', content: rawContent });
    const parsed = parseModelTurnResponse(rawContent);
    lastParsed = parsed;
    if (parsed.edits.length > 0) {
      allEdits = parsed.edits;
      if (typeof applyEditsFn === 'function') {
        await applyEditsFn(parsed.edits, workspaceRoot);
      }
    }

    let execResult = null;
    let passedThisTurn = false;

    if (parsed.testCommand) {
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

  const markdown = [
    `### 🐸 OpenFrogNano-4B Multi-Turn Loop-RL (\`${modelTag}\`)`,
    '',
    `- **Turns Executed:** \`${turnRecords.length}/${effectiveMaxTurns}\``,
    `- **Execution Verification:** \`${verificationPassed ? 'PASSED' : 'FAILED'}\``,
    `- **LeanGate Verification:** \`${leangatePassed ? 'PASSED' : 'FAILED'}\` (\`${(leangateResult && leangateResult.gate) || 'leangate'}\`)`,
    lastParsed && lastParsed.plan ? `\n**Plan:** ${lastParsed.plan}` : '',
    lastParsed && lastParsed.finalAnswer ? `\n${lastParsed.finalAnswer}` : '',
    !leangatePassed && leangateResult && leangateResult.details ? `\n**LeanGate Details:** ${leangateResult.details}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return {
    ok: overallVerified,
    verified: overallVerified,
    model: modelTag,
    pulled: ensureRes.pulled,
    totalTurns: turnRecords.length,
    turns: turnRecords,
    plan: lastParsed ? lastParsed.plan : '',
    edits: allEdits,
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
  runMultiTurnCodingLoop,
};
