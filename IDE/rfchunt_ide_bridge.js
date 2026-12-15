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
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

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

  const cdpPaused = Boolean(liveCdpResult && liveCdpResult.hitl_paused);
  const markdown = buildHitlHackerOneMarkdown(ctx, handoffSpec, computerUseResponse, liveCdpResult);
  return {
    status: 'ok',
    context: ctx,
    handoff_spec: handoffSpec,
    mcp_error: mcpError,
    live_cdp_result: liveCdpResult,
    computer_use_result: computerUseResponse,
    markdown,
    submission_allowed: Boolean(ctx.draft && ctx.draft.poc_verified) && !ctx.captchaDetected && !ctx.loginDetected && !cdpPaused,
  };
}

/**
 * Runs local computer vision (moondream:latest / Ollama VLM) + live Chromium CDP
 * on any allowlisted `https://hackerone.com/...` URL via loopback `:5000`.
 */
async function runHackerOneVisionUrlHunt(options = {}) {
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
  if (options.action && VALID_ACTIONS.includes(options.action)) {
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

  const cdpPaused = Boolean(liveCdpResult && liveCdpResult.hitl_paused);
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

function validateProxyArg(proxy) {
  if (proxy === undefined || proxy === null || String(proxy).trim() === '') {
    return 'auto';
  }
  const p = String(proxy).trim();
  if (p.length > 512 || /[\s\x00-\x1f\x7f]/.test(p)) {
    throw new Error(`Invalid proxy argument '${p}': must not contain whitespace or control characters`);
  }
  if (p === 'auto' || p === 'none' || /^(?:https?|socks5):\/\/\S+$/i.test(p)) {
    return p;
  }
  throw new Error(`Invalid proxy argument '${p}': expected 'auto', 'none', or http:// / https:// / socks5:// URL`);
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
 * Executes `rfc_hunt_swarm.py --all --ensemble --proxy <proxy> <target>` (`shell: false`,
 * process-scoped env, strict anti-injection validation).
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

  const argv = [scriptPath, '--all', '--ensemble', '--proxy', proxy, target];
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
  if (options.model && String(options.model).trim()) {
    const model = String(options.model).trim();
    if (model.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(model)) {
      throw new Error(`Invalid model '${model}'`);
    }
    argv.push('--model', model);
  }
  if (options.noLlm) argv.push('--no-llm');
  if (options.stride) argv.push('--stride');
  if (options.quorum !== undefined && options.quorum !== null) {
    const q = Number(options.quorum);
    if (!Number.isInteger(q) || q < 1 || q > 16) {
      throw new Error(`Invalid quorum '${options.quorum}': expected integer 1..16`);
    }
    argv.push('--quorum', String(q));
  }

  return { rfchuntRoot, scriptPath, pythonExe, argv, target, proxy, program, outputDir };
}

function spawnAsyncProcess(exe, argv, cwd, env, timeoutMs = 600000) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, argv, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch (_) {}
        reject(new Error(`Process timed out after ${timeoutMs}ms`));
      }
    }, timeoutMs);

    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.length > 200000) stdout = stdout.slice(-200000);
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
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    child.on('close', (code) => {
      clearTimeout(timer);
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
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const argv = [scriptPath];
  if (options.force) argv.push('--force');
  if (options.noModels !== false) argv.push('--no-models');
  if (options.noDocker) argv.push('--no-docker');

  const timeoutMs = Number(options.timeoutMs || 600000);
  const res = await spawnAsyncProcess(
    pythonExe,
    argv,
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
    timeoutMs
  );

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

function runRfcHuntAllEnsembleProxy(options = {}) {
  const { rfchuntRoot, scriptPath, pythonExe, argv, target, proxy, program, outputDir } = buildRfcHuntEnsembleArgs(options);

  const timeoutMs = Number(options.timeoutMs || 600000);
  const res = spawnSync(pythonExe, argv, {
    cwd: rfchuntRoot,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
  });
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

async function runRfcHuntAllEnsembleProxyAsync(options = {}) {
  const { rfchuntRoot, scriptPath, pythonExe, argv, target, proxy, program, outputDir } = buildRfcHuntEnsembleArgs(options);
  const timeoutMs = Number(options.timeoutMs || 600000);
  const res = await spawnAsyncProcess(
    pythonExe,
    argv,
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
    timeoutMs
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
    stdout_tail: stdoutStr.slice(-4000),
    stderr_tail: stderrStr.slice(-2000),
  };
  result.markdown = buildRfcHuntEnsembleMarkdown(result);
  return result;
}

function getHunt247StatePaths(explicitRoot) {
  const rfchuntRoot = resolveRfcHuntRoot(explicitRoot);
  const localApp = (process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()) || os.homedir();
  const ideBase = path.join(localApp, 'HugOS IDE');
  const logDir = path.join(ideBase, 'logs');
  return {
    rfchuntRoot,
    logDir,
    pidFile: path.join(logDir, 'hunt247.json'),
    logFile: path.join(logDir, 'hunt247.log'),
    profileDir: path.join(ideBase, 'browser-profiles', 'hackerone-cdp'),
    readyMd: path.join(rfchuntRoot, 'out', 'autonomous_hunt', 'READY_TO_CLICK_SUBMIT.md'),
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

  const cpuCount = (require('os').cpus() || []).length || 4;
  const swarmWorkers = options.swarmWorkers != null
    ? Math.max(1, Math.min(8, Number(options.swarmWorkers)))
    : (cpuCount <= 4 ? 1 : cpuCount <= 8 ? 2 : 4);
  const maxRepos = options.maxRepos != null
    ? Math.max(1, Math.min(12, Number(options.maxRepos)))
    : (cpuCount <= 4 ? 2 : 4);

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
    || (cpuCount <= 4 ? 'huihui_ai/foundation-sec-abliterated:8b' : '');
  if (effectiveModel) {
    if (effectiveModel.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(effectiveModel)) {
      throw new Error(`Invalid model '${effectiveModel}'`);
    }
    argv.push('--model', effectiveModel);
  }
  if (options.installSchedule) {
    argv.push('--install-schedule', '--run-now');
  }
  if (options.uninstallSchedule) {
    argv.push('--uninstall-schedule');
  }

  return { rfchuntRoot, huntScript, pythonExe, argv, paths };
}

function checkHackerOneEnvLocalConfigured(rfchuntRoot) {
  const envPath = path.join(rfchuntRoot, '.env.local');
  if (!fs.existsSync(envPath)) {
    return { env_local_exists: false, username_configured: false, token_configured: false };
  }
  try {
    const raw = fs.readFileSync(envPath, 'utf8');
    let hasUser = false;
    let hasToken = false;
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx <= 0) continue;
      const k = trimmed.slice(0, eqIdx).trim();
      const v = trimmed.slice(eqIdx + 1).trim();
      if (k === 'HACKERONE_API_USERNAME' && v.length > 0) hasUser = true;
      if (k === 'HACKERONE_API_TOKEN' && v.length > 0) hasToken = true;
    }
    return { env_local_exists: true, username_configured: hasUser, token_configured: hasToken };
  } catch (_) {
    return { env_local_exists: true, username_configured: false, token_configured: false };
  }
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

  let logTail = '';
  if (fs.existsSync(paths.logFile)) {
    try {
      const allLines = fs.readFileSync(paths.logFile, 'utf8').split(/\r?\n/);
      logTail = allLines.slice(-25).join('\n').trim();
    } catch (_) {}
  }

  const provision = getRfcHuntProvisionReport(paths.rfchuntRoot);
  const pSum = (provision && provision.summary) || {};
  const toolsReady = pSum.installed_count != null ? `${pSum.installed_count}/${pSum.total}` : 'not yet provisioned';
  const h1Env = checkHackerOneEnvLocalConfigured(paths.rfchuntRoot);

  const readyExists = fs.existsSync(paths.readyMd);
  let readyPreview = '';
  if (readyExists) {
    try {
      readyPreview = fs.readFileSync(paths.readyMd, 'utf8').slice(0, 1500).trim();
    } catch (_) {}
  }

  const lines = [
    '### 🛰️ HugOS IDE · 24/7 Autonomous Bug Bounty Hunter (`@hunt247`) Status',
    '',
    `- **Daemon State:** ${alive ? `🟢 RUNNING (PID \`${pid}\`)` : '⚪ STOPPED'}`,
    `- **PID State File:** \`${paths.pidFile}\``,
    `- **Log File:** \`${paths.logFile}\``,
    `- **RFCHunt Tools Ready:** \`${toolsReady}\``,
    `- **HackerOne API Credentials (.env.local):** username=${h1Env.username_configured ? '✅ configured' : '⚠️ missing'}, token=${h1Env.token_configured ? '✅ configured' : '⚠️ missing'}`,
    `- **Ready-to-Submit Index:** \`${paths.readyMd}\` (${readyExists ? '✅ present' : 'pending first finding'})`,
  ];
  if (readyPreview) {
    lines.push('', '#### 📋 READY_TO_CLICK_SUBMIT.md Preview', '```markdown', readyPreview, '```');
  }
  if (logTail) {
    lines.push('', '#### 📜 Recent Log Tail (Last 25 Lines)', '```text', logTail, '```');
  }
  lines.push('', '**Draft-Only HITL Law:** Never auto-submits reports · Never bypasses CAPTCHA/Turnstile/2FA/Login · Commands: `/start`, `/status`, `/stop`, `/once`, `/inbox`, `/schedule`, `/unschedule`.');

  return {
    status: alive ? 'running' : 'stopped',
    alive,
    pid,
    state,
    paths,
    log_tail: logTail,
    provision_summary: provision.summary,
    h1_api_configured: h1Env,
    ready_md_exists: readyExists,
    ready_md_preview: readyPreview,
    markdown: lines.join('\n'),
  };
}

async function startHunt247Daemon(options = {}) {
  const { rfchuntRoot, pythonExe, argv, paths } = buildHunt247Argv(options);

  // Ensure autoprovision.py --no-models starts non-blocking if provision_report.json is absent
  const prov = getRfcHuntProvisionReport(rfchuntRoot);
  const apScript = path.join(rfchuntRoot, 'autoprovision.py');
  if (!prov.exists && fs.existsSync(apScript)) {
    try {
      const apChild = spawn(pythonExe, [apScript, '--no-models'], {
        cwd: rfchuntRoot,
        detached: true,
        windowsHide: true,
        shell: false,
        stdio: 'ignore',
        env: Object.assign({}, process.env, {
          PYTHONPATH: rfchuntRoot,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUNBUFFERED: '1',
        }),
      });
      if (apChild && typeof apChild.unref === 'function') apChild.unref();
    } catch (_) {}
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
      Number(options.timeoutMs || 120000)
    );
    const outTail = String(res.stdout || '').slice(-2500);
    const errTail = String(res.stderr || '').slice(-1000);
    const md = [
      '### 🛰️ HugOS IDE · `@hunt247` Dry-Run Preview (`hunt.py --once --dry-run`)',
      '',
      `- **Exit Code:** \`${res.status}\``,
      `- **Argv:** \`${dryCfg.argv.join(' ')}\``,
      `- **Ready Drafts Index:** \`${paths.readyMd}\``,
      outTail ? `\n\`\`\`text\n${outTail.trim()}\n\`\`\`` : '',
      errTail ? `\n\`\`\`text\n${errTail.trim()}\n\`\`\`` : '',
    ].filter(Boolean).join('\n');
    return {
      status: res.status === 0 ? 'ok' : 'error',
      dry_run: true,
      exit_code: res.status,
      argv: dryCfg.argv,
      stdout_tail: outTail,
      stderr_tail: errTail,
      markdown: md,
    };
  }

  fs.mkdirSync(paths.logDir, { recursive: true });
  fs.mkdirSync(paths.profileDir, { recursive: true });
  const logFd = fs.openSync(paths.logFile, 'a');
  let child;
  try {
    child = spawn(pythonExe, argv, {
      cwd: rfchuntRoot,
      detached: true,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', logFd, logFd],
      env: Object.assign({}, process.env, {
        PYTHONPATH: rfchuntRoot,
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
      }),
    });
    if (child && typeof child.unref === 'function') child.unref();
  } finally {
    try { fs.closeSync(logFd); } catch (_) {}
  }

  const stateObj = {
    pid: child.pid,
    started_at: new Date().toISOString(),
    argv,
    log_file: paths.logFile,
    rfchunt_root: rfchuntRoot,
    ready_md: paths.readyMd,
  };
  fs.writeFileSync(paths.pidFile, JSON.stringify(stateObj, null, 2) + '\n', 'utf8');

  // Verify the spawned process stays alive for 2s so immediate crashes surface directly in Chat
  await new Promise((r) => setTimeout(r, 2000));
  const aliveAfterStart = Boolean(child && child.pid && isProcessAlive(child.pid));
  if (!aliveAfterStart) {
    let errLog = '';
    try {
      if (fs.existsSync(paths.logFile)) {
        errLog = fs.readFileSync(paths.logFile, 'utf8').slice(-1800).trim();
      }
    } catch (_) {}
    const failMd = [
      '### ❌ HugOS IDE · `@hunt247` Exited Immediately After Launch',
      '',
      `- **PID:** \`${child.pid}\` (no longer running after 2s)`,
      `- **Log File:** \`${paths.logFile}\``,
      errLog ? `\n\`\`\`text\n${errLog}\n\`\`\`` : '',
    ].filter(Boolean).join('\n');
    return Object.assign({ status: 'exited_early', alive: false, log_tail: errLog, markdown: failMd }, stateObj);
  }

  const md = [
    '### 🛰️ HugOS IDE · 24/7 Autonomous Bug Bounty Hunter Started (`@hunt247`)',
    '',
    `- **PID:** \`${child.pid}\` (verified alive, detached background daemon, \`shell: false\`)`,
    `- **Log File:** \`${paths.logFile}\``,
    `- **Ready Drafts Index:** \`${paths.readyMd}\``,
    `- **Profile Dir:** \`${paths.profileDir}\``,
    '',
    '**Strict Draft-Only HITL Invariants:**',
    '- Stages drafts only — **never** clicks Submit Report automatically.',
    '- **Never** bypasses Cloudflare Turnstile, CAPTCHA, 2FA, or Login prompts.',
    '',
    '**Control Commands:** `@hunt247 /status` · `@hunt247 /stop` · `@hunt247 /inbox` · `@hunt247 /vision <url>` · `@hunt247 /gmail` · `@hunt247 /schedule`',
  ].join('\n');

  return Object.assign({ status: 'started', alive: true, markdown: md }, stateObj);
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
    Number(options.timeoutMs || 600000)
  );
  const stdoutTail = String(res.stdout || '').slice(-3500);
  const stderrTail = String(res.stderr || '').slice(-1500);
  const md = [
    '### 🛰️ HugOS IDE · `@hunt247` Single-Cycle Run (`hunt.py --once`)',
    '',
    `- **Exit Code:** \`${res.status}\``,
    `- **Ready Drafts Index:** \`${paths.readyMd}\``,
    stdoutTail ? `\n\`\`\`text\n${stdoutTail.trim()}\n\`\`\`` : '',
    stderrTail ? `\n\`\`\`text\n${stderrTail.trim()}\n\`\`\`` : '',
  ].filter(Boolean).join('\n');
  return {
    status: res.status === 0 ? 'ok' : 'error',
    exit_code: res.status,
    argv,
    ready_md: paths.readyMd,
    stdout_tail: stdoutTail,
    stderr_tail: stderrTail,
    markdown: md,
  };
}

async function manageHunt247ScheduleAsync(install, options = {}) {
  const { rfchuntRoot, pythonExe, argv } = buildHunt247Argv(
    Object.assign({}, options, {
      installSchedule: Boolean(install),
      uninstallSchedule: !install,
    })
  );
  const res = await spawnAsyncProcess(
    pythonExe,
    argv,
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
    Number(options.timeoutMs || 60000)
  );
  const stdoutTail = String(res.stdout || '').slice(-2000);
  const stderrTail = String(res.stderr || '').slice(-1000);
  const verb = install ? 'Installed' : 'Uninstalled';
  const md = [
    `### 🗓️ HugOS IDE · \`@hunt247\` Task Scheduler ${verb}`,
    '',
    `- **Exit Code:** \`${res.status}\``,
    stdoutTail ? `\n\`\`\`text\n${stdoutTail.trim()}\n\`\`\`` : '',
    stderrTail ? `\n\`\`\`text\n${stderrTail.trim()}\n\`\`\`` : '',
  ].filter(Boolean).join('\n');
  return {
    status: res.status === 0 ? 'ok' : 'error',
    action: install ? 'install' : 'uninstall',
    exit_code: res.status,
    argv,
    stdout_tail: stdoutTail,
    stderr_tail: stderrTail,
    markdown: md,
  };
}

async function runGmailHackerOneSyncAsync(options = {}) {
  const rfchuntRoot = resolveRfcHuntRoot(options.rfchuntRoot);
  const pythonExe = options.pythonExecutable || resolvePythonExecutable(rfchuntRoot);
  const maxMessages = Math.max(1, Math.min(100, Number(options.maxMessages || 30)));
  const dryRun = Boolean(options.dryRun);
  const cdpPort = Number(options.cdpPort || 9222);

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

  const pySnippet = [
    'import json, sys',
    'from pathlib import Path',
    'root = Path(sys.argv[1])',
    'dry = sys.argv[2] == "1"',
    'max_m = int(sys.argv[3])',
    'sys.path.insert(0, str(root))',
    'from engine.gmail_h1_rl_ingester import run_pre_hunt_h1_email_rl_sync',
    'res = run_pre_hunt_h1_email_rl_sync(reports_dir=root / "reports", dry_run=dry, max_messages=max_m)',
    'print("__HUGOS_GMAIL_JSON__" + json.dumps(res, default=str))',
  ].join('\n');

  const res = await spawnAsyncProcess(
    pythonExe,
    ['-c', pySnippet, rfchuntRoot, dryRun ? '1' : '0', String(maxMessages)],
    rfchuntRoot,
    Object.assign({}, process.env, {
      PYTHONPATH: rfchuntRoot,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
    }),
    Number(options.timeoutMs || 90000)
  );

  let parsed = null;
  const stdoutStr = String(res.stdout || '');
  const markerIdx = stdoutStr.lastIndexOf('__HUGOS_GMAIL_JSON__');
  if (markerIdx !== -1) {
    try {
      parsed = JSON.parse(stdoutStr.slice(markerIdx + '__HUGOS_GMAIL_JSON__'.length).trim());
    } catch (_) {}
  }

  const invitesCount = parsed ? Number(parsed.private_invitations_count || 0) : 0;
  const newInvites = parsed && Array.isArray(parsed.new_private_invitations) ? parsed.new_private_invitations : [];
  const eventsParsed = parsed ? Number(parsed.events_parsed || 0) : 0;
  const newEvents = parsed ? Number(parsed.new_events_ingested || 0) : 0;
  const srcMode = (parsed && parsed.source_mode) || 'auto';
  const syncStatus = (parsed && parsed.status) || (res.status === 0 ? 'ok' : 'error');

  const lines = [
    '### 📧 HugOS IDE · Read-Only Gmail & HackerOne Triage RL Sync',
    '',
    `- **Status:** \`${syncStatus}\` (source: \`${srcMode}\`, strictly read-only)`,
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
  if (res.status !== 0 && res.stderr) {
    lines.push('', '```text', String(res.stderr).slice(-800).trim(), '```');
  }
  lines.push('', '**Read-Only Invariant:** Never sends, archives, modifies, or deletes any email; scrubs secrets/PII before saving RL calibration state.');

  return {
    status: res.status === 0 ? 'ok' : 'error',
    exit_code: res.status,
    sync_result: parsed,
    open_gmail_tabs: openGmailTabs,
    markdown: lines.join('\n'),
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
  validateHackerOneUrl,
  runHackerOneInteractiveInIde,
  runHackerOneVisionUrlHunt,
  getRfcHuntProvisionReport,
  runRfcHuntAutoProvision,
  runRfcHuntAutoProvisionAsync,
  validateProxyArg,
  buildRfcHuntEnsembleMarkdown,
  runRfcHuntAllEnsembleProxy,
  runRfcHuntAllEnsembleProxyAsync,
  getHunt247StatePaths,
  isProcessAlive,
  buildHunt247Argv,
  startHunt247Daemon,
  getHunt247Status,
  stopHunt247Daemon,
  runHunt247OnceAsync,
  manageHunt247ScheduleAsync,
  runGmailHackerOneSyncAsync,
};
