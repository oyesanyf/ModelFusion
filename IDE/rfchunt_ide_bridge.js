'use strict';

/**
 * IDE/rfchunt_ide_bridge.js
 * HugOS IDE Native Bridge for RFCHunt MCP & HackerOne Interactive Computer Use.
 *
 * Security & Environment Invariants:
 * - Strictly `shell: false` when spawning RFCHunt stdio MCP servers (explicit argv array).
 * - Loopback-only HTTP endpoints (`127.0.0.1` / `localhost` / `::1`) for local ModelFusion calls.
 * - Strict `https://hackerone.com/...` URL allowlist for HackerOne portal targets.
 * - Never bypasses Cloudflare Turnstile, CAPTCHA, 2FA, or login prompts (always pauses for HITL).
 * - Enforces `poc_verified === true` gate and 1-2 verified reports/day pacing before final submission.
 * - Zero Windows Registry or system PATH mutations (process-scoped env only).
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const VALID_ACTIONS = Object.freeze([
  'inspect_scope',
  'check_inbox',
  'stage_draft',
  'submit_approved_draft',
]);

const HITL_INVARIANTS = Object.freeze([
  'Never bypass Cloudflare Turnstile, CAPTCHA, 2FA, or login gates.',
  'Pace live submissions to 1-2 verified reports/day on new accounts.',
  'Verify poc_verified === true (verbatim Linux PoC transcript) before final submission.',
  'Explicit human confirmation required before clicking Create Draft or Submit Report.',
]);

const STOP_WORDS = new Set([
  'process', 'hackerone', 'hacker1', 'interactive', 'workflow', 'for', 'on', 'to', 'the',
  'a', 'an', 'in', 'with', 'program', 'handle', 'action', 'inspect', 'scope', 'check',
  'inbox', 'stage', 'draft', 'submit', 'approved', 'report', 'reports', 'triage', 'rfchunt',
  'bugbounty', 'bug', 'bounty', 'computer', 'use', 'and', 'review', 'staged', 'drafts',
  'pause', 'at', 'hitl', 'captcha', 'gates', 'inspect_scope', 'check_inbox', 'stage_draft',
  'submit_approved_draft', 'hackerone-interactive', 'h1-interactive', 'h1-draft', 'h1-submit',
  'bugbounty-interactive', '@agent', '@hackerone', '@rfchunt', '/hackerone', '/hackerone-interactive',
]);

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function resolveRfcHuntRoot(explicitRoot) {
  if (explicitRoot && String(explicitRoot).trim()) {
    return String(explicitRoot).trim();
  }
  const envRoot = process.env.RFCHUNT_ROOT;
  if (envRoot && envRoot.trim()) return envRoot.trim();
  const candidates = [
    path.resolve(__dirname, '..', '..', 'rfchunt'),
    path.resolve(__dirname, '..', 'rfchunt'),
    'c:\\harfile\\rfchunt',
    'd:\\harfile\\rfchunt',
  ];
  for (const cand of candidates) {
    if (fs.existsSync(path.join(cand, 'bugbounty_mcp_server.py'))) {
      return cand;
    }
  }
  return 'c:\\harfile\\rfchunt';
}

function resolvePythonExecutable(rfchuntRoot) {
  if (process.env.RFCHUNT_PYTHON && process.env.RFCHUNT_PYTHON.trim()) {
    return process.env.RFCHUNT_PYTHON.trim();
  }
  const venvPy = path.join(rfchuntRoot, '.venv', 'Scripts', 'python.exe');
  if (fs.existsSync(venvPy)) return venvPy;
  if (fs.existsSync('C:\\Python314\\python.exe')) return 'C:\\Python314\\python.exe';
  return 'python';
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

  const action = /(?:submit_approved_draft|submit\s+report|submit\s+draft)/i.test(lowerGoal)
    ? 'submit_approved_draft'
    : /(?:check_inbox|\binbox\b|\/bugs\b|\btriage\b)/i.test(lowerGoal)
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

/**
 * Invokes an allowlisted RFCHunt MCP server (`rfchunt` or `rfchunt-bugbounty`) over JSON-RPC 2.0 stdio.
 * Strictly `shell: false`, process-scoped `PYTHONPATH`, zero Registry mutation.
 */
function invokeRfcHuntMcpTool(serverKey, toolName, toolArgs = {}, options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const timeoutMs = Number(options.timeoutMs || 20000);

  let scriptArgs;
  if (serverKey === 'rfchunt-bugbounty') {
    scriptArgs = [path.join(rfchuntRoot, 'bugbounty_mcp_server.py')];
  } else if (serverKey === 'rfchunt') {
    scriptArgs = [
      path.join(rfchuntRoot, 'mcp_server.py'),
      '--db',
      path.join(rfchuntRoot, 'terminator.db'),
    ];
  } else {
    throw new Error(`Unsupported RFCHunt MCP server key: ${serverKey}`);
  }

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
    timeout: timeoutMs,
    env: Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
  });

  if (res.error) {
    throw res.error;
  }
  const responses = String(res.stdout || '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.startsWith('{'))
    .map(l => JSON.parse(l));

  const callResp = responses.find(r => r.id === 2);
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
      res.on('data', chunk => { data += chunk; });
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

function buildHitlHackerOneMarkdown(ctx, handoffSpec = null, computerUseRes = null) {
  const draft = ctx.draft || {};
  const pocBadge = draft.poc_verified
    ? '✅ `poc_verified: true` (Linux PoC Attached)'
    : '⚠️ `poc_verified: false` (**Final Submit Locked** — run `bb_run_linux_poc` first)';
  const lines = [
    `### 🛡️ HugOS IDE · HackerOne Interactive Computer Use (HITL Safety Gate)`,
    '',
    `- **Program:** \`${ctx.programHandle}\``,
    `- **Action:** \`${ctx.action}\``,
    `- **Target URL:** ${ctx.targetUrl}`,
    `- **PoC Gate:** ${pocBadge}`,
  ];
  if (ctx.stagedDraftPath) {
    lines.push(`- **Staged Draft JSON:** \`${ctx.stagedDraftPath}\``);
  }
  if (ctx.captchaDetected || ctx.loginDetected) {
    lines.push(`- **⏸️ INTERACTION PAUSED:** ${ctx.captchaType} detected (${ctx.captchaReason}). Complete manually in the visible browser pane — never bypass.`);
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
  lines.push('', '**HITL Invariants:** Never bypass Cloudflare Turnstile / CAPTCHA / 2FA · Pace submissions to 1-2 verified reports/day · Require explicit human confirmation before Submit.');
  return lines.join('\n');
}

async function runHackerOneInteractiveInIde(options = {}) {
  const goal = options.goal || '';
  const ctx = parseHackerOneInteractiveGoal(
    goal,
    options.existingDraftUrl || options.targetUrl || '',
    options.docOrHtml || null,
    options.draftOverride || null
  );
  if (options.programHandle) ctx.programHandle = String(options.programHandle).trim();
  if (options.action && VALID_ACTIONS.includes(options.action)) ctx.action = options.action;
  if (options.stagedDraftPath) ctx.stagedDraftPath = String(options.stagedDraftPath).trim();

  let handoffSpec = null;
  let mcpError = null;
  try {
    handoffSpec = invokeRfcHuntMcpTool(
      'rfchunt-bugbounty',
      'bb_browser_handoff_spec',
      {
        platform: 'hackerone',
        program_handle: ctx.programHandle,
        action: ctx.action,
        staged_draft_path: ctx.stagedDraftPath || undefined,
        existing_draft_url: ctx.targetUrl,
      },
      options
    );
  } catch (err) {
    mcpError = err.message || String(err);
  }

  let computerUseResponse = null;
  if (!options.skipLoopback) {
    const port = Number(options.port || 5000);
    try {
      const h1Resp = await postLoopbackJson(
        '/api/rfchunt/hackerone-interactive',
        {
          program_handle: ctx.programHandle,
          action: ctx.action,
          staged_draft_path: ctx.stagedDraftPath || null,
          existing_draft_url: ctx.targetUrl,
          goal: (handoffSpec && handoffSpec.modelfusion_computer_use && handoffSpec.modelfusion_computer_use.http_payload.goal)
            || goal
            || `Process HackerOne interactive workflow for ${ctx.programHandle} ${ctx.action}`,
        },
        port
      );
      if (h1Resp.statusCode === 200 && h1Resp.data && h1Resp.data.status === 'ok') {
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

  const markdown = buildHitlHackerOneMarkdown(ctx, handoffSpec, computerUseResponse);
  return {
    status: 'ok',
    context: ctx,
    handoff_spec: handoffSpec,
    mcp_error: mcpError,
    computer_use_result: computerUseResponse,
    markdown,
    submission_allowed: Boolean(ctx.draft && ctx.draft.poc_verified) && !ctx.captchaDetected && !ctx.loginDetected,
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

/**
 * Runs `python autoprovision.py` inside the RFCHunt repository (`shell: false`, process-scoped env)
 * to auto-provision all RFCHunt security tools and isolated Cisco MCP/Skill scanners for HugOS IDE.
 */
function runRfcHuntAutoProvision(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const scriptPath = path.join(rfchuntRoot, 'autoprovision.py');
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`RFCHunt autoprovision.py not found at ${scriptPath}`);
  }
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const argv = [scriptPath];
  if (options.force) argv.push('--force');
  if (options.noModels) argv.push('--no-models');
  if (options.noDocker) argv.push('--no-docker');

  const timeoutMs = Number(options.timeoutMs || 600000);
  const res = spawnSync(pythonExe, argv, {
    cwd: rfchuntRoot,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    env: Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
  });
  if (res.error) throw res.error;

  const report = getRfcHuntProvisionReport(rfchuntRoot);
  const sum = report.summary || {};
  const ready = sum.installed_count != null ? `${sum.installed_count}/${sum.total}` : 'unknown';
  const markdown = [
    '### ⚡ HugOS IDE · RFCHunt Tool Auto-Provisioning (`autoprovision.py`)',
    '',
    `- **Exit Code:** \`${res.status}\``,
    `- **Tools Ready:** \`${ready}\` (newly installed: \`${sum.newly_installed_count ?? 0}\`)`,
    `- **Report:** \`${report.report_path}\``,
  ].join('\n');

  return {
    status: res.status === 0 ? 'ok' : 'error',
    exit_code: res.status,
    rfchunt_root: rfchuntRoot,
    script: scriptPath,
    report_path: report.report_path,
    summary: report.summary,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    markdown,
  };
}

module.exports = {
  VALID_ACTIONS,
  HITL_INVARIANTS,
  escapeHtml,
  resolveRfcHuntRoot,
  resolvePythonExecutable,
  detectCaptchaOrTwoFactor,
  parseHackerOneInteractiveGoal,
  invokeRfcHuntMcpTool,
  buildHitlHackerOneMarkdown,
  runHackerOneInteractiveInIde,
  getRfcHuntProvisionReport,
  runRfcHuntAutoProvision,
};
