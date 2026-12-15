/**
 * tests/test_hackerone_interactive_computer_use.js
 * End-to-End Verification Suite for HackerOne Interactive Computer Use
 * spanning ModelFusion Browser UI (app.js), Master CLI (main.rs / mcp_catalog.rs),
 * ComputerUseAgent (computer_use.rs), and live RFCHunt MCP (bugbounty_mcp_server.py).
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { spawnSync } = require('child_process');

let passed = 0;
let total = 0;

function assert(cond, msg) {
  total++;
  if (cond) {
    passed++;
    console.log(`  ✅ [PASS] ${msg}`);
  } else {
    console.error(`  ❌ [FAIL] ${msg}`);
    throw new Error(`Assertion failed: ${msg}`);
  }
}

console.log('======================================================================');
console.log('🛡️ Running HackerOne Interactive Computer Use End-to-End Test Suite');
console.log('======================================================================\n');

const repoRoot = path.resolve(__dirname, '..');
const appJsPath = path.join(repoRoot, 'browser/ui/app.js');
const appJs = fs.readFileSync(appJsPath, 'utf8');

// 1. Validate browser/ui/app.js JavaScript syntax cleanly
console.log('--- Group 1: browser/ui/app.js Syntax & Function Extraction ---');
let syntaxOk = false;
try {
  new vm.Script(appJs, { filename: 'browser/ui/app.js' });
  syntaxOk = true;
} catch (err) {
  console.error('Syntax error in app.js:', err);
}
assert(syntaxOk, 'browser/ui/app.js parses with zero JS syntax errors');

function extractFn(src, name) {
  const re = new RegExp(`(^|\\r?\\n)  (?:async )?function ${name}\\([\\s\\S]*?\\r?\\n  \\}`);
  const m = src.match(re);
  if (!m) throw new Error(`Function ${name} not found in app.js`);
  return m[0].trim();
}

const sandbox = {
  window: {},
  document: undefined,
  currentSettings: { visionModel: 'moondream' },
  fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
  escapeHtml: (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
  activeHackerOneContext: null,
  termLog: () => {},
  console,
};
const helperCode = [
  extractFn(appJs, 'resolveNaturalLanguageNavUrl'),
  extractFn(appJs, 'detectCaptchaOrTwoFactor'),
  extractFn(appJs, 'buildHitlCaptchaOr2FaGateHtml'),
  extractFn(appJs, 'parseHackerOneInteractiveGoal'),
  extractFn(appJs, 'renderHackerOneDirectorStatusHtml'),
  extractFn(appJs, 'renderHackerOneVisionPanelHtml'),
  extractFn(appJs, 'fetchHackerOneVisionCdp'),
  extractFn(appJs, 'fetchHackerOneDirectorStatus'),
  extractFn(appJs, 'buildHitlHackerOneWorkspaceHtml'),
  extractFn(appJs, 'updateHackerOneDraftField'),
  extractFn(appJs, 'confirmHackerOneCreateDraft'),
].join('\n\n');

vm.runInNewContext(helperCode, sandbox);
assert(typeof sandbox.resolveNaturalLanguageNavUrl === 'function', 'resolveNaturalLanguageNavUrl extracted');
assert(typeof sandbox.parseHackerOneInteractiveGoal === 'function', 'parseHackerOneInteractiveGoal extracted');
assert(typeof sandbox.buildHitlHackerOneWorkspaceHtml === 'function', 'buildHitlHackerOneWorkspaceHtml extracted');
assert(typeof sandbox.fetchHackerOneVisionCdp === 'function', 'fetchHackerOneVisionCdp extracted');
assert(typeof sandbox.fetchHackerOneDirectorStatus === 'function', 'fetchHackerOneDirectorStatus extracted');
assert(typeof sandbox.confirmHackerOneCreateDraft === 'function', 'confirmHackerOneCreateDraft extracted');
assert(!appJs.includes('confirmHackerOneSubmit'), 'confirmHackerOneSubmit is removed from browser/ui/app.js');
assert(!appJs.includes('Approve & Submit Report') && !appJs.includes('Approve &amp; Submit Report'), 'Approve & Submit Report is removed from browser/ui/app.js');
assert(!appJs.includes("'submit_approved_draft'") && !appJs.includes('"submit_approved_draft"'), 'submit_approved_draft is removed from browser/ui/app.js');

// 2. Natural-Language URL Routing & Goal Parsing
console.log('\n--- Group 2: HackerOne URL Routing & Goal Parsing ---');
assert(
  sandbox.resolveNaturalLanguageNavUrl('@agent hackerone-interactive github stage_draft') === 'https://hackerone.com/github/reports/new?type=team&report_type=vulnerability',
  'Routes stage_draft for github -> HackerOne new vulnerability report URL'
);
assert(
  sandbox.resolveNaturalLanguageNavUrl('@agent hackerone stripe inspect_scope') === 'https://hackerone.com/stripe',
  'Routes inspect_scope for stripe -> https://hackerone.com/stripe'
);
assert(
  sandbox.resolveNaturalLanguageNavUrl('@agent hackerone-interactive check_inbox') === 'https://hackerone.com/bugs',
  'Routes check_inbox -> https://hackerone.com/bugs'
);
assert(
  sandbox.resolveNaturalLanguageNavUrl('Process HackerOne https://hackerone.com/reports/999999') === 'https://hackerone.com/reports/999999',
  'Preserves explicit https://hackerone.com/reports/999999 URL verbatim'
);

const parsedDraft = sandbox.parseHackerOneInteractiveGoal(
  'Process HackerOne interactive workflow for github stage_draft reports/hackerone/draft_gh.json',
  ''
);
assert(parsedDraft.programHandle === 'github', 'Extracts programHandle = github');
assert(parsedDraft.action === 'stage_draft', 'Extracts action = stage_draft');
assert(parsedDraft.stagedDraftPath === 'reports/hackerone/draft_gh.json', 'Extracts stagedDraftPath = reports/hackerone/draft_gh.json');
assert(
  parsedDraft.targetUrl === 'https://hackerone.com/github/reports/new?type=team&report_type=vulnerability',
  'Resolves submit URL for parsed draft goal'
);

// 3. CAPTCHA / Cloudflare Turnstile / Login HITL Pause Detection
console.log('\n--- Group 3: Strict CAPTCHA / Turnstile / Login HITL Pause Gates ---');
const turnstileHtml = '<div class="cf-turnstile"><iframe src="https://challenges.cloudflare.com/cdn-cgi/challenge-platform"></iframe></div>';
const ctxWithCaptcha = sandbox.parseHackerOneInteractiveGoal('hackerone github stage_draft', '', turnstileHtml);
assert(ctxWithCaptcha.captchaDetected === true, 'Detects Cloudflare Turnstile challenge in HackerOne page HTML');
assert(/Cloudflare Turnstile/i.test(ctxWithCaptcha.captchaType), 'Classifies challenge as Cloudflare Turnstile');

const htmlWithCaptcha = sandbox.buildHitlHackerOneWorkspaceHtml(ctxWithCaptcha, 'hackerone github stage_draft');
assert(htmlWithCaptcha.includes('id="hitl-hackerone-workspace"'), 'Renders #hitl-hackerone-workspace container');
assert(htmlWithCaptcha.includes('id="hitl-captcha-gate"'), 'Embeds #hitl-captcha-gate pause banner when Turnstile detected');
assert(htmlWithCaptcha.includes('INTERACTION PAUSED'), 'Displays INTERACTION PAUSED badge (never bypasses CAPTCHA)');

const loginHtml = '<form action="/users/sign_in"><h1>Sign in to HackerOne</h1></form>';
const ctxWithLogin = sandbox.parseHackerOneInteractiveGoal('hackerone check_inbox', '', loginHtml);
assert(ctxWithLogin.loginDetected === true, 'Detects HackerOne login page gate');

// 4. Draft-Only HITL Invariants, poc_verified Gate & Vision/Director Wiring
console.log('\n--- Group 4: Draft-Only HITL Invariants, poc_verified Gate & Vision/Director Wiring ---');
const unverifiedCtx = sandbox.parseHackerOneInteractiveGoal('hackerone github stage_draft', '', '', {
  asset: 'https://api.github.com',
  weakness_cwe: 'CWE-863',
  severity_rating: 'High',
  title: 'Authorization bypass on draft endpoint',
  poc_verified: false,
  quality_gate_issues: ['poc_verified is False — run bb_run_linux_poc first'],
});
assert(unverifiedCtx.submissionAllowed === false, 'parseHackerOneInteractiveGoal enforces submissionAllowed === false');
assert(unverifiedCtx.autoSubmitForbidden === true, 'parseHackerOneInteractiveGoal enforces autoSubmitForbidden === true');
const unverifiedHtml = sandbox.buildHitlHackerOneWorkspaceHtml(unverifiedCtx);
assert(unverifiedHtml.includes('poc_verified: FALSE (Run bb_run_linux_poc to attach PoC)'), 'Marks unverified draft with poc_verified: FALSE badge');
assert(unverifiedHtml.includes('RFCHunt Quality Gate Warnings (1)'), 'Displays RFCHunt quality_gate_issues warnings');
assert(unverifiedHtml.includes('Populate &amp; Create Draft (HITL Safe)'), 'Renders Populate & Create Draft (HITL Safe) button');
assert(unverifiedHtml.includes('Manual Submit Only'), 'Renders Manual Submit Only banner');

const submitDowngradedCtx = sandbox.parseHackerOneInteractiveGoal('hackerone github submit report', '', '', {
  asset: 'https://api.github.com',
  weakness_cwe: 'CWE-863',
  severity_rating: 'High',
  title: 'Authorization bypass on draft endpoint',
  poc_verified: true,
  quality_gate_issues: [],
});
assert(submitDowngradedCtx.action === 'stage_draft', 'Submit phrase safely downgrades to action: stage_draft');
assert(submitDowngradedCtx.submissionAllowed === false, 'Submit phrase keeps submissionAllowed === false');
assert(submitDowngradedCtx.autoSubmitForbidden === true, 'Submit phrase keeps autoSubmitForbidden === true');
assert(submitDowngradedCtx.submitDowngraded === true, 'Submit phrase sets submitDowngraded === true');
const verifiedHtml = sandbox.buildHitlHackerOneWorkspaceHtml(submitDowngradedCtx);
assert(verifiedHtml.includes('poc_verified: TRUE (Linux PoC Attached)'), 'Marks verified draft with poc_verified: TRUE badge');
assert(verifiedHtml.includes('Populate &amp; Create Draft (HITL Safe)'), 'Verified draft renders Populate & Create Draft (HITL Safe)');
assert(verifiedHtml.includes('Manual Submit Only'), 'Verified draft enforces Manual Submit Only');
assert(!verifiedHtml.includes('Approve &amp; Submit Report') && !verifiedHtml.includes('Approve & Submit Report'), 'Workspace HTML never renders Approve & Submit Report');
sandbox.confirmHackerOneCreateDraft();

// Verify fetchHackerOneVisionCdp (/api/rfchunt/hackerone-vision + moondream) & fetchHackerOneDirectorStatus (/api/rfchunt/director/status)
assert(appJs.includes('/api/rfchunt/hackerone-vision') && appJs.includes('moondream'), 'app.js wires /api/rfchunt/hackerone-vision with moondream');
assert(appJs.includes('/api/rfchunt/director/status'), 'app.js wires /api/rfchunt/director/status');

async function runRemainingGroups() {
  const seenRequests = [];
  sandbox.fetch = async (url, init = {}) => {
    seenRequests.push({ url, init });
    if (String(url).includes('/api/rfchunt/hackerone-vision')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          status: 'hitl_paused',
          hitl_paused: true,
          pause_reason: 'Cloudflare Turnstile detected',
          live_cdp_result: {
            hitl_paused: true,
            challenge_type: 'Cloudflare Turnstile',
            current_url: 'https://hackerone.com/github',
            vision_analysis: {
              model_used: 'moondream:latest',
              page_summary: 'Turnstile challenge visible',
              visual_challenge_detected: true,
            },
          },
        }),
      };
    }
    if (String(url).includes('/api/rfchunt/director/status')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          state: {
            loop_state: 'cooldown_wait',
            cycle_number: 3,
            current_stage: 'qa_and_handoff',
            drafts_ready_count: 2,
          },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };

  const visionRes = await sandbox.fetchHackerOneVisionCdp('https://hackerone.com/github');
  assert(visionRes.offline === false && visionRes.modelUsed === 'moondream:latest', 'fetchHackerOneVisionCdp returns moondream vision analysis');
  assert(visionRes.hitlPaused === true, 'fetchHackerOneVisionCdp propagates visual HITL pause');
  assert(sandbox.activeHackerOneContext.captchaDetected === true, 'fetchHackerOneVisionCdp arms HITL pause on activeHackerOneContext');
  const visionReq = seenRequests.find(r => r.url.includes('/api/rfchunt/hackerone-vision'));
  assert(Boolean(visionReq) && JSON.parse(visionReq.init.body).vision_model === 'moondream', 'fetchHackerOneVisionCdp posts moondream to /api/rfchunt/hackerone-vision');

  const dirRes = await sandbox.fetchHackerOneDirectorStatus();
  assert(dirRes.offline === false && dirRes.loop_state === 'cooldown_wait' && dirRes.cycle_number === 3 && dirRes.drafts_ready_count === 2, 'fetchHackerOneDirectorStatus parses Director state from /api/rfchunt/director/status');

  // 5. Rust Core, CLI, MCP Catalog & IDE Allowlist Integration
  console.log('\n--- Group 5: Rust Core, CLI, MCP Catalog & IDE Registry Verification ---');
  const cuRs = fs.readFileSync(path.join(repoRoot, 'crates/core/src/browser/computer_use.rs'), 'utf8');
  assert(cuRs.includes('pub fn is_hackerone_goal('), 'computer_use.rs defines is_hackerone_goal');
  assert(cuRs.includes('pub fn parse_hackerone_goal('), 'computer_use.rs defines parse_hackerone_goal');
  assert(cuRs.includes('HACKERONE_PORTAL_GROUNDING'), 'computer_use.rs emits HACKERONE_PORTAL_GROUNDING step');
  assert(cuRs.includes('CAPTCHA_AUTH_HITL_CHECK'), 'computer_use.rs emits CAPTCHA_AUTH_HITL_CHECK step');
  assert(cuRs.includes('RFCHUNT_DRAFT_VALIDATION'), 'computer_use.rs emits RFCHUNT_DRAFT_VALIDATION step');
  assert(cuRs.includes('HITL_SUBMISSION_GATE'), 'computer_use.rs emits HITL_SUBMISSION_GATE step');

  const mainRs = fs.readFileSync(path.join(repoRoot, 'crates/cli/src/main.rs'), 'utf8');
  assert(mainRs.includes('pub async fn run_rfchunt_hackerone_interactive_action('), 'main.rs defines run_rfchunt_hackerone_interactive_action');
  assert(mainRs.includes('"/api/rfchunt/hackerone-interactive"'), 'main.rs exposes /api/rfchunt/hackerone-interactive endpoint');
  assert(mainRs.includes('"/api/rfchunt/hackerone-vision"'), 'main.rs exposes /api/rfchunt/hackerone-vision endpoint');
  assert(mainRs.includes('"/api/rfchunt/director/status"'), 'main.rs exposes /api/rfchunt/director/status endpoint');
  assert(mainRs.includes('"/api/computer-use/hackerone"'), 'main.rs exposes /api/computer-use/hackerone alias');
  assert(mainRs.includes('"hackerone_interactive" =>'), 'main.rs handles hackerone_interactive MCP tool call');
  assert(mainRs.includes('"computer_use" =>'), 'main.rs handles computer_use MCP tool call');
  assert(mainRs.includes("d.label === 'rfchunt'") && mainRs.includes("d.label === 'rfchunt-bugbounty'"), 'main.rs mcpRegistry.ts patch allowlists rfchunt & rfchunt-bugbounty');

  const mcpCatRs = fs.readFileSync(path.join(repoRoot, 'crates/cli/src/mcp_catalog.rs'), 'utf8');
  assert(mcpCatRs.includes('"name": "hackerone_interactive"'), 'mcp_catalog.rs registers hackerone_interactive MCP tool');

  // 6. Live End-to-End RFCHunt MCP -> ModelFusion Computer Use Round-Trip
  console.log('\n--- Group 6: Live RFCHunt MCP (bugbounty_mcp_server.py) -> ModelFusion Computer Use ---');
  const rfchuntServer = 'c:\\harfile\\rfchunt\\bugbounty_mcp_server.py';
  const pythonExe = fs.existsSync('C:\\Python314\\python.exe') ? 'C:\\Python314\\python.exe' : 'python';
  assert(fs.existsSync(rfchuntServer), 'c:\\harfile\\rfchunt\\bugbounty_mcp_server.py exists');

  const rpcInput = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'hugos-ide-test', version: '1.0.0' } } }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'bb_browser_handoff_spec',
        arguments: {
          platform: 'hackerone',
          program_handle: 'github',
          action: 'stage_draft',
          staged_draft_path: 'reports/hackerone/github_draft.json',
        },
      },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'bb_browser_handoff_spec',
        arguments: {
          platform: 'hackerone',
          program_handle: 'stripe',
          action: 'check_inbox',
        },
      },
    }),
  ].join('\n') + '\n';

  const proc = spawnSync(pythonExe, [rfchuntServer], {
    input: rpcInput,
    encoding: 'utf8',
    env: { ...process.env, PYTHONPATH: 'c:\\harfile\\rfchunt', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' },
    timeout: 15000,
  });
  assert(proc.status === 0, `RFCHunt bugbounty MCP server exited cleanly (code=${proc.status})`);

  const rpcLines = proc.stdout.split(/\r?\n/).filter(l => l.trim().startsWith('{')).map(l => JSON.parse(l));
  assert(rpcLines.length >= 3, `Received ${rpcLines.length} JSON-RPC responses from RFCHunt MCP`);

  const stageSpec = JSON.parse(rpcLines[1].result.content[0].text);
  assert(stageSpec.platform === 'hackerone', 'RFCHunt handoff spec platform is hackerone');
  assert(stageSpec.program_handle === 'github', 'RFCHunt handoff spec handle is github');
  assert(stageSpec.modelfusion_computer_use && typeof stageSpec.modelfusion_computer_use === 'object', 'RFCHunt handoff spec includes modelfusion_computer_use block');
  assert(stageSpec.modelfusion_computer_use.hitl_required === true, 'modelfusion_computer_use enforces hitl_required = true');
  assert(stageSpec.modelfusion_computer_use.captcha_bypass_allowed === false, 'modelfusion_computer_use enforces captcha_bypass_allowed = false');
  assert(stageSpec.modelfusion_computer_use.http_endpoint === 'http://127.0.0.1:5000/api/rfchunt/hackerone-interactive', 'http_endpoint targets loopback ModelFusion HackerOne endpoint');
  assert(stageSpec.modelfusion_computer_use.ide_directive.includes('@agent hackerone-interactive github stage_draft'), 'ide_directive formatted for HugOS IDE/Browser');

  // Feed RFCHunt MCP output directly into ModelFusion browser Computer Use parser & workspace builder!
  const roundTripCtx = sandbox.parseHackerOneInteractiveGoal(
    stageSpec.modelfusion_computer_use.ide_directive,
    stageSpec.target_url
  );
  assert(roundTripCtx.programHandle === 'github', 'Round-trip RFCHunt -> ModelFusion preserves programHandle=github');
  assert(roundTripCtx.action === 'stage_draft', 'Round-trip RFCHunt -> ModelFusion preserves action=stage_draft');
  assert(roundTripCtx.stagedDraftPath === 'reports/hackerone/github_draft.json', 'Round-trip RFCHunt -> ModelFusion preserves stagedDraftPath');
  const roundTripHtml = sandbox.buildHitlHackerOneWorkspaceHtml(roundTripCtx);
  assert(roundTripHtml.includes('reports/hackerone/github_draft.json'), 'Round-trip HITL workspace displays RFCHunt staged draft path');

  const inboxSpec = JSON.parse(rpcLines[2].result.content[0].text);
  assert(inboxSpec.action === 'check_inbox', 'Second MCP call returns check_inbox action');
  assert(inboxSpec.modelfusion_computer_use.ide_directive.includes('@agent hackerone-interactive stripe check_inbox'), 'Inbox ide_directive formatted properly');

  console.log('\n======================================================================');
  console.log(`🎉 HACKERONE INTERACTIVE COMPUTER USE VERIFIED: ${passed}/${total} Passed (100% Green)`);
  console.log('======================================================================');
}

runRemainingGroups().catch((err) => {
  console.error('Test suite failed:', err);
  process.exit(1);
});
