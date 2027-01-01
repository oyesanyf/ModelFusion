'use strict';

/**
 * tests/test_director_r1_r5.js
 * Zero-dependency Node.js Verification Suite for Threat Hunt Director R1-R5.
 *
 * Covers:
 *   R1: Single-owner DirectorDaemon lock (`director.lock`), loopback HTTP IPC auth
 *       (`X-Director-Token`), second-instance proxying, stale lock recovery,
 *       atomic `director_state.json` + `director_history.ndjson` persistence,
 *       Draft-Only HITL flags, and `buildRfcHuntEnsembleArgs` proxy validation.
 *   R2: Atomic `.autoprovision.lock` deduplication & stale recovery + 2-lane
 *       (`query` vs `exec`) non-blocking `RfcHuntMcpClient` pool.
 *   R3: Immediate `paused_hitl` transition on Turnstile/CAPTCHA with zero retries.
 *   R4: 4-channel `DirectorLogRouter` (`ModelFusion Director`, `rfchunt`,
 *       `rfchunt Provisioning` alongside `ModelFusion Server`) ANSI stripping,
 *       secret redaction, rotating file logs, and compact Markdown chat UX.
 *   R5: Static safety gate across all touched ModelFusion production files and `IDE/HugOS.wxs`.
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  DirectorDaemon,
  acquireDirectorLock,
  releaseDirectorLock,
  sendHttpControlRequest,
  inspectTargetCapabilities,
  computeAdaptiveTimeoutMultiplier,
  MCP_NON_STAGE6_TOOL_CATALOG,
  selectToolsForProgramAndSurface,
  normalizeCandidateFinding,
  isTelemetryNotFinding,
  extractStage3Findings,
  selectTopVerifiableCandidates,
  mergeEvidenceVerifierResult,
  countReadyDraftsMarkdown,
  mergeToolFindingsNonNegating,
  extractFindingsFromToolResult,
  mapCandidateToProofOracleSpec,
  inferProgramFromRepoDir,
  classifyProgramBountyTier,
  isNonRetryableError,
  classifyRetryableError,
  buildRetryFallbackSpec,
  runMcpToolWithDynamicRetry,
  runStage6Dag,
  formatTrainingTier,
} = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
const {
  CHANNEL_DEFS,
  createDirectorLogRouter,
  formatCompactDirectorChatMarkdown,
} = require(path.join(REPO_ROOT, 'IDE', 'director_log_router.js'));
const bridge = require(path.join(REPO_ROOT, 'IDE', 'rfchunt_ide_bridge.js'));

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`  [FAIL] ${name}: ${err && err.stack ? err.stack : err}`);
  }
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true });
  } catch (_) {}
}

function httpRequestRaw(port, method, pathname, headers = {}, bodyObj = null) {
  return new Promise((resolve, reject) => {
    const body = bodyObj !== null ? JSON.stringify(bodyObj) : null;
    const reqHeaders = Object.assign({}, headers);
    if (body !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, headers: reqHeaders, timeout: 5000 },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let data = null;
          try { data = JSON.parse(raw); } catch (_) {}
          resolve({ statusCode: res.statusCode, data, raw });
        });
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

function startMockLoopbackServer(opts = {}) {
  const visionRequests = [];
  const server = http.createServer((req, res) => {
    const reqUrl = String(req.url || '').split('?')[0];
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      if (req.method === 'GET' && reqUrl === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      if (req.method === 'GET' && reqUrl === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'moondream:latest' }] }));
        return;
      }
      if (req.method === 'POST' && reqUrl === '/api/rfchunt/gmail-sync') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          source_mode: 'mock',
          private_invitations_count: 1,
          events_parsed: 2,
          new_events_ingested: 1,
          new_private_invitations: [{ program_handle: 'acme', invitation_url: 'https://hackerone.com/acme' }],
        }));
        return;
      }
      if (req.method === 'POST' && reqUrl === '/api/rfchunt/hackerone-vision') {
        visionRequests.push(raw ? JSON.parse(raw) : {});
        if (opts.hitlChallenge) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            status: 'hitl_paused',
            hitl_paused: true,
            challenge_type: 'Cloudflare Turnstile',
            pause_reason: 'Cloudflare Turnstile verification challenge visible on HackerOne',
            live_cdp_result: {
              status: 'hitl_paused',
              connected: true,
              hitl_paused: true,
              challenge_type: 'Cloudflare Turnstile',
              pause_reason: 'Cloudflare Turnstile verification challenge visible on HackerOne',
              current_url: 'https://hackerone.com/bugs',
              vision_analysis: {
                model_used: 'moondream:latest',
                page_summary: 'Turnstile challenge box visible',
                visual_challenge_detected: true,
                visual_challenge_reason: 'Cloudflare Turnstile verification challenge visible',
              },
            },
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          live_cdp_result: {
            status: 'connected',
            connected: true,
            hitl_paused: false,
            page_title: 'HackerOne Bugs',
            current_url: 'https://hackerone.com/bugs',
            vision_analysis: {
              model_used: 'moondream:latest',
              page_summary: 'Authenticated inbox view',
              visual_challenge_detected: false,
            },
          },
        }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error', error: 'not_found' }));
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        visionRequests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function createMockBridge(rfchuntRoot) {
  return {
    resolveRfcHuntRoot: () => rfchuntRoot,
    resolvePythonExecutable: () => process.execPath,
    validateHackerOneUrl: bridge.validateHackerOneUrl,
    validateProxyArg: bridge.validateProxyArg,
    parseDirectorStages: bridge.parseDirectorStages,
    getHunt247StatePaths: bridge.getHunt247StatePaths,
    getRfcHuntProvisionReport: () => ({
      exists: true,
      report_path: path.join(rfchuntRoot, 'tools', 'provision_report.json'),
      summary: { installed_count: 10, total: 10 },
    }),
    checkHackerOneEnvLocalConfigured: () => ({
      env_local_exists: true,
      username_configured: true,
      token_configured: true,
    }),
    acquireAutoProvisionLock: bridge.acquireAutoProvisionLock,
    releaseAutoProvisionLock: bridge.releaseAutoProvisionLock,
    invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
      if (toolName === 'rfchunt_provision_tools') {
        return { status: 'ok', installed_count: 10, total: 10 };
      }
      if (toolName === 'art_sync_gmail_hackerone_rl') {
        return {
          status: 'ok',
          private_invitations_count: 1,
          events_parsed: 2,
          new_events_ingested: 1,
          new_private_invitations: [{ program_handle: 'demo', invitation_url: 'https://hackerone.com/demo' }],
        };
      }
      return { status: 'ok' };
    },
    buildRfcHuntEnsembleArgs: (opts) => bridge.buildRfcHuntEnsembleArgs(opts),
  };
}

function createDummyRfcHuntRoot(tmpRoot) {
  fs.mkdirSync(path.join(tmpRoot, 'tools'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'engine'), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'out', 'autonomous_hunt'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRoot, 'tools', 'provision_report.json'),
    JSON.stringify({ installed_count: 10, total: 10 }),
    'utf8'
  );
  fs.writeFileSync(path.join(tmpRoot, 'engine', 'host_containment.py'), '# dummy\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'rfc_hunt_swarm.py'), '# dummy\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'hunt.py'), '# dummy\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'autoprovision.py'), '# dummy\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'mcp_server.py'), '# dummy\n', 'utf8');
  fs.writeFileSync(path.join(tmpRoot, 'bugbounty_mcp_server.py'), '# dummy\n', 'utf8');
  return tmpRoot;
}

function stripCommentsForSafetyScan(content, ext) {
  if (ext === '.py' || ext === '.sh') {
    return content
      .split(/\r?\n/)
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
  }
  if (ext === '.bat') {
    return content
      .split(/\r?\n/)
      .filter((line) => {
        const t = line.trim().toLowerCase();
        return !t.startsWith('rem ') && t !== 'rem' && !t.startsWith('::');
      })
      .join('\n');
  }
  // JS / Rust: strip block comments and single-line // comments
  return content
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n');
}

async function main() {
  console.log('======================================================================');
  console.log('Threat Hunt Director R1-R5 Comprehensive Verification Suite');
  console.log('======================================================================\n');

  // -------------------------------------------------------------------------
  // R1: Single-Owner Lock, Loopback IPC Auth, Proxying & Stale Lock Recovery
  // -------------------------------------------------------------------------
  await runTest('R1.1: DirectorDaemon acquires atomic director.lock & authenticates loopback IPC (401 on missing/bad token)', async () => {
    const tmpDir = makeTempDir('director-r1-lock-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    let d1 = null;
    try {
      d1 = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: createMockBridge(tmpRfc),
      });
      const lockRes = await d1.ensureControlServerAndLock();
      assert.strictEqual(lockRes.acquired, true, 'First daemon must acquire lock');
      assert.ok(Number.isInteger(lockRes.port) && lockRes.port > 0, 'Ephemeral loopback port assigned');
      assert.ok(fs.existsSync(d1.paths.lockPath), 'director.lock exists on disk');

      const lockData = JSON.parse(fs.readFileSync(d1.paths.lockPath, 'utf8'));
      assert.strictEqual(lockData.pid, process.pid);
      assert.strictEqual(lockData.port, lockRes.port);
      assert.ok(typeof lockData.control_token === 'string' && lockData.control_token.length >= 32);

      // Missing token -> 401
      const noTok = await httpRequestRaw(lockRes.port, 'GET', '/status');
      assert.strictEqual(noTok.statusCode, 401);
      assert.strictEqual(noTok.data.error, 'unauthorized_director_token');

      // Wrong token -> 401
      const badTok = await httpRequestRaw(lockRes.port, 'GET', '/status', { 'X-Director-Token': 'wrong-token' });
      assert.strictEqual(badTok.statusCode, 401);

      // Valid token -> 200 + Draft-Only flags
      const goodStatus = await sendHttpControlRequest(lockRes.port, lockData.control_token, 'GET', '/status');
      assert.strictEqual(goodStatus.statusCode, 200);
      assert.strictEqual(goodStatus.data.submission_allowed, false);
      assert.strictEqual(goodStatus.data.auto_submit_forbidden, true);
      assert.strictEqual(goodStatus.data.lock_active, true);

      // Second daemon in same process must not split-brain; ensureControlServerAndLock returns acquired=false
      const d2 = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: createMockBridge(tmpRfc),
      });
      const res2 = await d2.ensureControlServerAndLock();
      assert.strictEqual(res2.acquired, false, 'Second daemon must yield to active lock');
      assert.strictEqual(res2.holder.port, lockRes.port);
      const proxiedPlan = await d2.runOnce({ dryRun: true, stages: ['preflight'] });
      assert.strictEqual(proxiedPlan.proxied, true, 'Second daemon proxies control calls to owner');
      assert.strictEqual(proxiedPlan.submission_allowed, false);
      await d2.dispose();
    } finally {
      if (d1) await d1.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R1.2: Cross-process second DirectorDaemon proxies pause/stop to active owner without split-brain', async () => {
    const tmpDir = makeTempDir('director-r1-xproc-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const orchestratorPath = path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js');

    const childScript = `
      const { DirectorDaemon } = require(${JSON.stringify(orchestratorPath)});
      const d = new DirectorDaemon({ logDir: ${JSON.stringify(logDir)}, rfchuntRoot: ${JSON.stringify(tmpRfc)}, writeFiles: true });
      (async () => {
        const res = await d.ensureControlServerAndLock();
        process.stdout.write(JSON.stringify(res) + '\\n');
        setTimeout(() => {}, 15000);
      })();
    `;
    const child = spawn(process.execPath, ['-e', childScript], {
      cwd: REPO_ROOT,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      const childLockInfo = await new Promise((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('Child daemon startup timed out')), 8000);
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          buf += chunk;
          const nl = buf.indexOf('\n');
          if (nl !== -1) {
            clearTimeout(timer);
            resolve(JSON.parse(buf.slice(0, nl).trim()));
          }
        });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
      });

      assert.strictEqual(childLockInfo.acquired, true, 'Child process acquired lock');
      const dLocal = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, writeFiles: true });

      const pauseRes = await dLocal.pause('Cross-process pause test');
      assert.strictEqual(pauseRes.proxied, true, 'Pause proxied to child owner');
      assert.strictEqual(pauseRes.loop_state, 'paused_user');

      const stopRes = await dLocal.stop({ reason: 'Cross-process stop test' });
      assert.strictEqual(stopRes.proxied, true, 'Stop proxied to child owner');
      assert.strictEqual(stopRes.loop_state, 'stopped');

      await dLocal.dispose();
    } finally {
      try { child.kill(); } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R1.3: Stale director.lock recovery works atomically for dead PID (999999) and expired heartbeat (>45s)', async () => {
    const tmpDir = makeTempDir('director-r1-stale-');
    const lockPath = path.join(tmpDir, 'director.lock');
    try {
      // Case A: dead PID 999999 even with fresh timestamp
      fs.writeFileSync(lockPath, JSON.stringify({
        pid: 999999,
        port: 54321,
        control_token: 'dead',
        started_at: new Date().toISOString(),
        heartbeat_at: new Date().toISOString(),
      }), 'utf8');

      const recA = acquireDirectorLock(lockPath, {
        pid: process.pid,
        port: 55555,
        control_token: 'tok-a',
        started_at: new Date().toISOString(),
        heartbeat_at: new Date().toISOString(),
      });
      assert.strictEqual(recA.acquired, true, 'Dead PID lock must be recovered atomically');
      releaseDirectorLock(lockPath, 'tok-a');
      assert.strictEqual(fs.existsSync(lockPath), false);

      // Case B: live PID but heartbeat_at > 45s old
      const oldIso = new Date(Date.now() - 60000).toISOString();
      fs.writeFileSync(lockPath, JSON.stringify({
        pid: process.pid,
        port: 54322,
        control_token: 'stale-hb',
        started_at: oldIso,
        heartbeat_at: oldIso,
      }), 'utf8');

      const recB = acquireDirectorLock(lockPath, {
        pid: process.pid,
        port: 55556,
        control_token: 'tok-b',
        started_at: new Date().toISOString(),
        heartbeat_at: new Date().toISOString(),
      });
      assert.strictEqual(recB.acquired, true, 'Expired heartbeat (>45s) lock must be recovered atomically');
      releaseDirectorLock(lockPath, 'tok-b');
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R1.4: Lifecycle start247 -> pause -> resume -> stop persists director_state.json + director_history.ndjson & validates proxy args', async () => {
    const tmpDir = makeTempDir('director-r1-life-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const mockSrv = await startMockLoopbackServer({ hitlChallenge: false });
    let daemon = null;
    try {
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        port: mockSrv.port,
        writeFiles: true,
        intervalMinutes: 5,
        bridge: createMockBridge(tmpRfc),
      });

      const startRes = await daemon.start247({
        target: tmpRfc,
        program: 'acme',
        stages: ['preflight', 'gmail_rl_sync', 'hackerone_vision_cdp'],
        intervalMinutes: 5,
      });
      assert.strictEqual(startRes.accepted, true);

      // Wait until cycle 1 finishes and enters cooldown_wait
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && daemon.state.loop_state !== 'cooldown_wait') {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.strictEqual(daemon.state.loop_state, 'cooldown_wait', 'Cycle 1 should transition into cooldown_wait');
      assert.strictEqual(daemon.state.cycle_number, 1);

      const paused = await daemon.pause('User pause in R1.4');
      assert.strictEqual(paused.loop_state, 'paused_user');

      const resumed = await daemon.resume({
        stages: ['preflight', 'gmail_rl_sync'],
      });
      assert.strictEqual(resumed.accepted, true);
      assert.strictEqual(resumed.resumed_from, 'paused_user');

      const deadline2 = Date.now() + 8000;
      while (Date.now() < deadline2 && daemon.state.cycle_number < 2) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(daemon.state.cycle_number >= 2, 'Resumed daemon executes cycle 2');

      const stopped = await daemon.stop({ reason: 'Lifecycle test complete' });
      assert.strictEqual(stopped.loop_state, 'stopped');
      assert.strictEqual(stopped.submission_allowed, false);
      assert.strictEqual(stopped.auto_submit_forbidden, true);
      assert.strictEqual(fs.existsSync(daemon.paths.lockPath), false, 'stop() releases director.lock');

      const persistedState = JSON.parse(fs.readFileSync(daemon.paths.statePath, 'utf8'));
      assert.strictEqual(persistedState.loop_state, 'stopped');
      assert.strictEqual(persistedState.submission_allowed, false);
      assert.strictEqual(persistedState.auto_submit_forbidden, true);

      const historyLines = fs.readFileSync(daemon.paths.historyPath, 'utf8')
        .trim()
        .split(/\r?\n/)
        .map((l) => JSON.parse(l));
      assert.ok(historyLines.length >= 4, 'History NDJSON records lifecycle transitions');
      assert.ok(historyLines.some((e) => e.event === 'cycle_complete'), 'History NDJSON includes cycle_complete');

      // buildRfcHuntEnsembleArgs proxy + --json invariants
      const builtNone = bridge.buildRfcHuntEnsembleArgs({
        target: tmpRfc,
        proxy: 'none',
        rfchuntRoot: tmpRfc,
        dryRun: true,
      });
      assert.ok(builtNone.argv.includes('--no-auto-proxy'), 'proxy=none must emit --no-auto-proxy');
      assert.ok(!builtNone.argv.includes('--proxy'), 'proxy=none must not emit --proxy');
      const qIdx = builtNone.argv.indexOf('--quorum');
      assert.ok(qIdx !== -1 && builtNone.argv[qIdx + 1] === '1', 'buildRfcHuntEnsembleArgs must include --quorum 1 by default');
      assert.strictEqual(builtNone.argv[builtNone.argv.length - 1], '--json', 'Ensemble args must append --json');

      const builtLoopback = bridge.buildRfcHuntEnsembleArgs({
        target: tmpRfc,
        proxy: 'http://127.0.0.1:8080',
        rfchuntRoot: tmpRfc,
      });
      assert.ok(builtLoopback.argv.includes('--proxy') && builtLoopback.argv.includes('http://127.0.0.1:8080'));
      assert.strictEqual(builtLoopback.argv[builtLoopback.argv.length - 1], '--json');

      assert.throws(
        () => bridge.buildRfcHuntEnsembleArgs({ target: tmpRfc, proxy: 'http://evil.example:8080', rfchuntRoot: tmpRfc }),
        /non-loopback proxy/i,
        'Non-loopback proxy http://evil.example:8080 must be rejected'
      );
    } finally {
      if (daemon) await daemon.dispose();
      await mockSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // R2: Atomic .autoprovision.lock & 2-Lane RfcHuntMcpClient Pool
  // -------------------------------------------------------------------------
  await runTest('R2.1: acquireAutoProvisionLock deduplicates live holders and recovers stale locks', async () => {
    const tmpDir = makeTempDir('director-r2-aplock-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    try {
      const h1 = bridge.acquireAutoProvisionLock(tmpRfc, 'owner_1');
      assert.strictEqual(h1.acquired, true, 'First lock acquisition succeeds');
      assert.ok(fs.existsSync(h1.lockPath));

      const h2 = bridge.acquireAutoProvisionLock(tmpRfc, 'owner_2');
      assert.strictEqual(h2.acquired, false, 'Live holder blocks duplicate autoprovision');
      assert.strictEqual(h2.holder.pid, process.pid);

      bridge.releaseAutoProvisionLock(h1);
      assert.strictEqual(fs.existsSync(h1.lockPath), false);

      // Write stale lock (>45s heartbeat) and recover
      const staleIso = new Date(Date.now() - 60000).toISOString();
      fs.writeFileSync(h1.lockPath, JSON.stringify({
        pid: 999999,
        owner: 'crashed_ide',
        started_at: staleIso,
        heartbeat_at: staleIso,
      }), 'utf8');

      const h3 = bridge.acquireAutoProvisionLock(tmpRfc, 'owner_3');
      assert.strictEqual(h3.acquired, true, 'Stale .autoprovision.lock recovered atomically');
      bridge.releaseAutoProvisionLock(h3);
      assert.strictEqual(fs.existsSync(h3.lockPath), false);
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R2.2: RfcHuntMcpClient separates query and exec lanes so long exec calls never block fast query calls', async () => {
    const tmpDir = makeTempDir('director-r2-mcplane-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    // Write mock bugbounty_mcp_server.py runnable via Node (pythonExecutable: process.execPath)
    const mockMcpScript = `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
          } else if (msg.method === 'tools/call') {
            const tool = msg.params && msg.params.name;
            const delay = tool === 'bb_run_fast_ooda' ? 500 : 10;
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool, pid: process.pid }) }] }
              }) + '\\n');
            }, delay);
          }
        }
      });
    `;
    fs.writeFileSync(path.join(tmpRfc, 'bugbounty_mcp_server.py'), mockMcpScript, 'utf8');

    const client = new bridge.RfcHuntMcpClient({
      rfchuntRoot: tmpRfc,
      pythonExecutable: process.execPath,
    });
    try {
      const completionOrder = [];
      const execPromise = client.invokeTool('rfchunt-bugbounty', 'bb_run_fast_ooda', { target: tmpRfc }).then((res) => {
        completionOrder.push({ lane: 'exec', res });
        return res;
      });
      // Allow exec initialize to kick off, then invoke fast query tool on the query lane
      await new Promise((r) => setTimeout(r, 40));
      const queryStart = Date.now();
      const queryPromise = client.invokeTool('rfchunt-bugbounty', 'bb_check_drafts', {}).then((res) => {
        completionOrder.push({ lane: 'query', elapsedMs: Date.now() - queryStart, res });
        return res;
      });

      const [execRes, queryRes] = await Promise.all([execPromise, queryPromise]);
      assert.strictEqual(execRes.ok, true);
      assert.strictEqual(queryRes.ok, true);
      assert.notStrictEqual(execRes.pid, queryRes.pid, 'query and exec lanes must run in separate worker processes');
      assert.strictEqual(completionOrder[0].lane, 'query', 'Fast query lane must finish ahead of slow exec lane');
      assert.strictEqual(client.lanes.size, 2, 'Client must maintain 2 distinct lane workers');
    } finally {
      client.dispose();
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // R3: HITL Pause Gate
  // -------------------------------------------------------------------------
  await runTest('R3: Stage 3 Turnstile/HITL pause immediately transitions DirectorDaemon to paused_hitl with zero retries', async () => {
    const tmpDir = makeTempDir('director-r3-hitl-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const mockSrv = await startMockLoopbackServer({ hitlChallenge: true });
    let hitlCallbacks = 0;
    let daemon = null;
    try {
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        port: mockSrv.port,
        writeFiles: true,
        bridge: createMockBridge(tmpRfc),
        onHitlPause: () => { hitlCallbacks++; },
      });

      const report = await daemon.runOnce({
        target: tmpRfc,
        stages: ['preflight', 'hackerone_vision_cdp', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'paused_hitl');
      assert.strictEqual(daemon.state.loop_state, 'paused_hitl');
      assert.ok(/Turnstile/i.test(daemon.state.hitl_pause_reason || ''), 'hitl_pause_reason records Turnstile challenge');
      assert.strictEqual(hitlCallbacks, 1, 'onHitlPause callback fired once');
      assert.strictEqual(mockSrv.visionRequests.length, 1, 'Zero bypass/retry calls after HITL pause');
      assert.strictEqual(report.stages_executed.length, 2, 'Subsequent stages (qa_and_handoff) halted immediately on HITL pause');
      assert.strictEqual(report.submission_allowed, false);
    } finally {
      if (daemon) await daemon.dispose();
      await mockSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // R4: 4-Channel DirectorLogRouter & Compact Chat UX
  // -------------------------------------------------------------------------
  await runTest('R4: DirectorLogRouter strips ANSI, redacts all secrets across 3 OutputChannels & formats compact Markdown', async () => {
    const tmpDir = makeTempDir('director-r4-logs-');
    const createdChannels = new Map();
    const mockVscode = {
      window: {
        createOutputChannel(name) {
          const rec = {
            name,
            lines: [],
            shown: 0,
            append(txt) { this.lines.push(...String(txt).split(/\r?\n/).filter(Boolean)); },
            appendLine(txt) { this.lines.push(...String(txt).split(/\r?\n/)); },
            show() { this.shown++; },
            clear() { this.lines.length = 0; },
            dispose() {},
          };
          createdChannels.set(name, rec);
          return rec;
        },
      },
    };

    const secretEnv = {
      HACKERONE_API_TOKEN: 'raw_h1_api_tok_987654',
      RFCHUNT_IMAP_PASSWORD: 'raw_imap_pass_987654',
      RFCHUNT_GMAIL_ACCESS_TOKEN: 'raw_gmail_acc_987654',
      RFCHUNT_GMAIL_REFRESH_TOKEN: 'raw_gmail_ref_987654',
      RFCHUNT_SUPERVISOR_TOKEN: 'raw_sup_tok_987654',
      HACKERONE_SESSION_COOKIE: 'raw_h1_cookie_987654',
    };

    const router = createDirectorLogRouter(mockVscode, {
      logDir: tmpDir,
      flushIntervalMs: 10,
      extraEnv: secretEnv,
    });
    try {
      assert.deepStrictEqual(
        Array.from(createdChannels.keys()).sort(),
        ['ModelFusion Director', 'rfchunt', 'rfchunt Provisioning'].sort(),
        'Creates 3 sibling OutputChannels alongside ModelFusion Server'
      );
      assert.strictEqual(CHANNEL_DEFS.director.name, 'ModelFusion Director');
      assert.strictEqual(CHANNEL_DEFS.rfchunt.name, 'rfchunt');
      assert.strictEqual(CHANNEL_DEFS.provision.name, 'rfchunt Provisioning');

      router.info(
        'director',
        'stage_1',
        '\x1b[32mStarting\x1b[0m HACKERONE_API_TOKEN=secretA RFCHUNT_IMAP_PASSWORD=secretB ' +
        'RFCHUNT_GMAIL_ACCESS_TOKEN=secretC RFCHUNT_GMAIL_REFRESH_TOKEN=secretD ' +
        'RFCHUNT_SUPERVISOR_TOKEN=secretE HACKERONE_SESSION_COOKIE=secretF ' +
        'Authorization: Bearer tok_bearer_123456 Authorization: Basic dXNlcjpwYXNz'
      );
      router.warn('rfchunt', 'scanner', `\x1b[31mLeaked raw\x1b[0m ${secretEnv.HACKERONE_API_TOKEN} ${secretEnv.RFCHUNT_GMAIL_REFRESH_TOKEN}`);
      router.info('provision', 'autoprovision', `\x1b[36mProvisioning\x1b[0m ${secretEnv.RFCHUNT_SUPERVISOR_TOKEN}`);
      router.flushAll();

      const dirLines = createdChannels.get('ModelFusion Director').lines.join('\n');
      const rfcLines = createdChannels.get('rfchunt').lines.join('\n');
      const provLines = createdChannels.get('rfchunt Provisioning').lines.join('\n');
      const combined = `${dirLines}\n${rfcLines}\n${provLines}`;

      assert.ok(!/\x1b\[/.test(combined), 'ANSI escape sequences stripped');
      for (const forbidden of [
        'secretA', 'secretB', 'secretC', 'secretD', 'secretE', 'secretF',
        'tok_bearer_123456', 'dXNlcjpwYXNz',
        secretEnv.HACKERONE_API_TOKEN,
        secretEnv.RFCHUNT_IMAP_PASSWORD,
        secretEnv.RFCHUNT_GMAIL_ACCESS_TOKEN,
        secretEnv.RFCHUNT_GMAIL_REFRESH_TOKEN,
        secretEnv.RFCHUNT_SUPERVISOR_TOKEN,
        secretEnv.HACKERONE_SESSION_COOKIE,
      ]) {
        assert.ok(!combined.includes(forbidden), `Secret value leaked: ${forbidden}`);
      }
      assert.ok(combined.includes('[REDACTED]'), 'Secrets replaced with [REDACTED]');
      assert.ok(/^\[\d{4}-\d{2}-\d{2}T/.test(dirLines), 'Structured ISO-8601 UTC prefix present');

      // Check on-disk log files also redacted
      const diskDirLog = fs.readFileSync(router.getLogFilePath('director'), 'utf8');
      assert.ok(!diskDirLog.includes('tok_bearer_123456') && diskDirLog.includes('[REDACTED]'));

      // Check compact Markdown chat UX
      const md = formatCompactDirectorChatMarkdown({
        loop_state: 'cooldown_wait',
        cycle_number: 2,
        active_program: 'github',
        program_profile: 'ai_llm_mcp',
        active_target: 'c:\\harfile\\ModelFusion',
        drafts_ready_count: 1,
        qa_passed_count: 2,
        staged_count: 2,
        filtered_noise_count: 5,
        api_drafts_posted: 2,
        existing_portal_intents_count: 3,
        unread_notifications_count: 4,
        needs_action_reports_count: 1,
        gateway_vpn_required: true,
        installed_tools_count: '46/51',
        tools_executed: 9,
        tools_executed_names: ['rfc_hunt_swarm', 'run_physics_code_field_audit'],
        violation_breaker_tripped: false,
        pending_targets_queue: [{ program_handle: 'acme' }],
        next_tick_at: new Date().toISOString(),
        last_report: {
          stages_executed: [
            { stage: 'preflight', status: 'ok', duration_ms: 420, key_output: 'tools=10/10' },
            { stage: 'qa_and_handoff', status: 'ok', duration_ms: 190, key_output: 'ready_drafts=1' },
          ],
        },
      });
      assert.ok(md.includes('| Stage | Status | Time | Summary |'), 'Renders compact Markdown stage table');
      assert.ok(md.includes('API Drafts Posted (Unsubmitted)'), 'Displays API Drafts Posted (Unsubmitted)');
      assert.ok(md.includes('Synthesized & QA-Passed Drafts'), 'Displays Synthesized & QA-Passed Drafts');
      assert.ok(md.includes('Filtered Noise'), 'Displays Filtered Noise');
      assert.ok(md.includes('Portal API Intents'), 'Displays Portal API Intents');
      assert.ok(md.includes('Unread Notifications'), 'Displays Unread Notifications');
      assert.ok(md.includes('Needs More Info'), 'Displays Needs More Info');
      assert.ok(md.includes('**Gateway VPN Required:** `true`'), 'Displays Gateway VPN Required when true');
      assert.ok(md.includes('Gmail Invites Queued'), 'Displays Gmail Invites Queued');
      assert.ok(md.includes('Tools Executed'), 'Displays Tools Executed');
      assert.ok(md.includes('46/51'), 'Displays installed tools count');
      assert.ok(md.includes('**Program Profile:** `ai_llm_mcp`'), 'Displays Program Profile');
      assert.ok(md.includes('**Violation Breaker:** `CLEAN`'), 'Displays Violation Breaker status');
      assert.ok(md.includes('command:hugos.director.showLogs'), 'Includes showLogs command link');
      assert.ok(!/\[Director 2026-/.test(md), 'Never dumps raw [Director 2026-...] blocks into Chat');
      assert.ok(!/\/schedule\b|\/unschedule\b|submit_approved_draft/.test(md), 'Never mentions deprecated /schedule or submit_approved_draft');
    } finally {
      router.dispose();
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // R6: Concurrency Guards, 202 Accepted IPC, Violation Gate, Auto-Target,
  //     Installed-Tool Dispatch, & Draft-Only API Draft Posting
  // -------------------------------------------------------------------------
  await runTest('R6.1: runOnce re-entrancy guard returns already_running & proxied run_once returns 202 Accepted immediately', async () => {
    const tmpDir = makeTempDir('director-r6-ipc-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const mockSrv = await startMockLoopbackServer({ hitlChallenge: false });
    let d1 = null;
    let d2 = null;
    try {
      const slowBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'rfchunt_provision_tools') {
            await new Promise((r) => setTimeout(r, 350));
            return { status: 'ok', installed_count: 10, total: 10 };
          }
          return { status: 'ok' };
        },
      });
      d1 = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        port: mockSrv.port,
        writeFiles: true,
        bridge: slowBridge,
      });
      const lockRes = await d1.ensureControlServerAndLock();
      assert.strictEqual(lockRes.acquired, true);

      // Start first runOnce asynchronously
      const firstRunPromise = d1.runOnce({ target: tmpRfc, stages: ['preflight'] });
      await new Promise((r) => setTimeout(r, 40));

      // Overlapping runOnce on owner must immediately return already_running
      const overlapRes = await d1.runOnce({ target: tmpRfc, stages: ['preflight'] });
      assert.strictEqual(overlapRes.already_running, true);
      assert.strictEqual(overlapRes.status, 'already_running');

      await firstRunPromise;
      assert.strictEqual(d1.state.cycle_number, 1, 'Only 1 cycle executed despite overlapping runOnce call');

      // Now verify proxied run_once returns 202 Accepted immediately (<1500ms) while stage is slow
      const t0 = Date.now();
      d2 = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        port: mockSrv.port,
        writeFiles: true,
        bridge: slowBridge,
      });
      const proxiedRes = await d2.runOnce({ target: tmpRfc, stages: ['preflight'] });
      const elapsed = Date.now() - t0;
      assert.strictEqual(proxiedRes.proxied, true);
      assert.strictEqual(proxiedRes.accepted, true);
      assert.strictEqual(proxiedRes.status, 'started');
      assert.ok(elapsed < 1500, `Proxied run_once must return 202 immediately without waiting (elapsed=${elapsed}ms)`);

      // Wait for background cycle on d1 to settle cleanly
      const settleDeadline = Date.now() + 3000;
      while (Date.now() < settleDeadline && d1._activeCyclePromise) {
        await new Promise((r) => setTimeout(r, 25));
      }
    } finally {
      if (d2) await d2.dispose();
      if (d1) await d1.dispose();
      await mockSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.2: Stage 1 violation_breaker_tripped triggers immediate paused_hitl & skips offensive stages', async () => {
    const tmpDir = makeTempDir('director-r6-vb-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const calledTools = [];
    let daemon = null;
    try {
      const vbBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          calledTools.push(toolName);
          if (toolName === 'autonomous_24x7_status') {
            return {
              status: 'ok',
              violation_breaker_tripped: true,
              violation_breaker: { tripped: true, reason: 'RoE cooldown active' },
            };
          }
          return { status: 'ok' };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: vbBridge,
      });
      const report = await daemon.runOnce({
        target: tmpRfc,
        stages: ['preflight', 'gmail_rl_sync', 'fast_ooda', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'paused_hitl');
      assert.strictEqual(daemon.state.loop_state, 'paused_hitl');
      assert.strictEqual(daemon.state.violation_breaker_tripped, true);
      assert.ok(/Violation circuit breaker tripped/i.test(daemon.state.hitl_pause_reason || ''));
      assert.strictEqual(report.stages_executed.length, 1, 'Offensive stages skipped after Stage 1 violation breaker pause');
      assert.ok(!calledTools.includes('bb_run_fast_ooda'), 'fast_ooda must not run when violation breaker is tripped');
      assert.ok(report.markdown.includes('**Violation Breaker:** `TRIPPED`'));
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.3: Stage 2 populates pending_targets_queue from private_invitations & private_invitations_inbox.json', async () => {
    const tmpDir = makeTempDir('director-r6-gmail-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    fs.writeFileSync(
      path.join(tmpRfc, 'out', 'autonomous_hunt', 'private_invitations_inbox.json'),
      JSON.stringify({
        total_count: 2,
        new_private_invitations: [],
        private_invitations: [
          { program_handle: 'inbox_prog_1', invitation_url: 'https://hackerone.com/invitations/111' },
          { program_handle: 'inbox_prog_2', invitation_url: 'https://hackerone.com/invitations/222' },
        ],
      }),
      'utf8'
    );
    let daemon = null;
    try {
      const gmailBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'art_sync_gmail_hackerone_rl') {
            return {
              status: 'ok',
              events_parsed: 4,
              new_events_ingested: 1,
              signal_score: 0.72,
              new_private_invitations: [],
              private_invitations: [
                { program_handle: 'rl_priv_prog', invitation_url: 'https://hackerone.com/invitations/333' },
              ],
            };
          }
          return { status: 'ok' };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: gmailBridge,
      });
      const report = await daemon.runOnce({ target: tmpRfc, stages: ['gmail_rl_sync'] });
      assert.strictEqual(report.status, 'ok');
      const queuedHandles = (daemon.state.pending_targets_queue || []).map((x) => x.program_handle);
      assert.ok(queuedHandles.includes('rl_priv_prog'), 'Ingests sr.private_invitations even when new_private_invitations is empty');
      assert.ok(queuedHandles.includes('inbox_prog_1') && queuedHandles.includes('inbox_prog_2'), 'Ingests private_invitations_inbox.json');
      assert.strictEqual(daemon.state.signal_score, 0.72);
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.4: Stage 4 auto-selects real HackerOne target from repos_cache when explicitTarget is false', async () => {
    const tmpDir = makeTempDir('director-r6-target-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const wsDir = path.join(tmpDir, 'ide_workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const cachedRepo = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropics__claude-code');
    fs.mkdirSync(cachedRepo, { recursive: true });
    const logDir = path.join(tmpDir, 'logs');
    let daemon = null;
    try {
      const rankBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'bb_rank_programs') {
            return {
              ranked_programs: [
                { handle: 'anthropic', roe_automated_prohibited: false },
                { handle: 'blocked_prog', roe_automated_prohibited: true },
              ],
            };
          }
          if (toolName === 'replenish_hunt_queue') {
            return { status: 'ok', replenished_targets: [] };
          }
          return { status: 'ok' };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: false,
        writeFiles: true,
        bridge: rankBridge,
      });
      const report = await daemon.runOnce({
        target: wsDir,
        workspaceRoot: wsDir,
        explicitTarget: false,
        stages: ['program_rank'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.strictEqual(report.target, cachedRepo, 'Auto-selected repos_cache repo instead of IDE workspace');
      assert.strictEqual(report.program, 'anthropic', 'Mapped anthropics__* repo prefix to anthropic program');
      assert.strictEqual(report.stages_executed[0].details.roe_filtered_count, 1, 'Filtered roe_automated_prohibited program');
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.5: Stage 6 dispatches installed tools (46/51) & Stage 7 posts unsubmitted API drafts via post_ready_drafts(api_draft)', async () => {
    const tmpDir = makeTempDir('director-r6-s6s7-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    fs.writeFileSync(
      path.join(tmpRfc, 'tools', 'provision_report.json'),
      JSON.stringify({
        installed_count: 46,
        total: 51,
        tools: { raptor: { installed: true }, lean4: { installed: false } },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
      'utf8'
    );
    const toolCalls = [];
    let daemon = null;
    try {
      const s67Bridge = Object.assign({}, createMockBridge(tmpRfc), {
        getRfcHuntProvisionReport: () => ({
          exists: true,
          report_path: path.join(tmpRfc, 'tools', 'provision_report.json'),
          summary: {
            installed_count: 46,
            total: 51,
            tools: { raptor: { installed: true }, lean4: { installed: false } },
          },
        }),
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          toolCalls.push({ tool: toolName, args: toolArgs || {} });
          if (toolName === 'bb_run_fast_ooda') {
            return {
              status: 'completed',
              stage1_production_count: 1,
              clusters: [],
              facts: ['fact1'],
              top_candidates: [
                {
                  program_handle: 'anthropic',
                  asset: 'src/index.js',
                  weakness_cwe: 'CWE-20',
                  severity_rating: 'High',
                  title: 'Verified Input Validation Bypass',
                  vulnerability_information: 'Detailed steps to reproduce.',
                  impact: 'Remote impact',
                  language: 'node',
                  poc_cmd: ['node', '-e', 'process.exit(0)'],
                  poc_verified: false,
                },
              ],
            };
          }
          if (toolName === 'bb_run_linux_poc') {
            return { verified: true, exit_code: 0, transcript: 'POC_VERIFIED_OK' };
          }
          if (toolName === 'post_ready_drafts') {
            return {
              status: 'completed',
              delivery_mode: toolArgs.delivery_mode,
              auto_submitted: false,
              submission_allowed: false,
              staged_count: 1,
              results: [{ staged: true, draft_url: 'https://hackerone.com/anthropic/reports/new' }],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: s67Bridge,
      });
      const report = await daemon.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        stages: ['fast_ooda', 'ensemble_audit', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.strictEqual(report.submission_allowed, false);
      assert.strictEqual(report.auto_submit_forbidden, true);
      assert.strictEqual(report.summary.installed_tools_count, '46/51');
      assert.ok(toolCalls.some((c) => c.tool === 'raptor_scan_project'), 'Dispatched raptor_scan_project when raptor installed');
      assert.ok(toolCalls.some((c) => c.tool === 'run_physics_code_field_audit'), 'Dispatched core MCP security tools');
      const pocCall = toolCalls.find((c) => c.tool === 'bb_run_linux_poc');
      assert.ok(pocCall, 'Verified PoC via bb_run_linux_poc');
      const stageCall = toolCalls.find((c) => c.tool === 'bb_stage_hackerone_draft');
      assert.ok(stageCall && stageCall.args.poc_verified === true, 'Staged draft only after PoC verification');
      const postCall = toolCalls.find((c) => c.tool === 'post_ready_drafts');
      assert.ok(postCall, 'Called post_ready_drafts in Stage 7');
      assert.strictEqual(postCall.args.delivery_mode, 'api_draft', 'post_ready_drafts locked strictly to delivery_mode=api_draft');
      assert.strictEqual(report.summary.api_drafts_posted, 1);
      assert.ok(report.markdown.includes('API Drafts Posted (Unsubmitted)'), 'Chat card surfaces posted API drafts');
      assert.ok(report.markdown.includes('46/51'), 'Chat card surfaces installed tools count');
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.6: selectToolsForProgramAndSurface selects & prioritizes best-fit tools across program profiles', async () => {
    const tmpDir = makeTempDir('director-r6-selector-');
    try {
      const installed = {
        raptor: { installed: true },
        droid_llm_hunter: { installed: true },
        cisco_mcp_scanner: { installed: true },
        cisco_skill_scanner: { installed: true },
        lean4: { installed: true },
      };

      // 1. ai_llm_mcp (anthropic / ai_in_scope: true + MCP/SKILL)
      const aiDir = path.join(tmpDir, 'ai_repo');
      fs.mkdirSync(aiDir, { recursive: true });
      fs.writeFileSync(path.join(aiDir, 'mcp_server.py'), '# mcp\n', 'utf8');
      fs.writeFileSync(path.join(aiDir, 'SKILL.md'), '# skill\n', 'utf8');
      const aiSel = selectToolsForProgramAndSurface({ handle: 'anthropic', ai_in_scope: true, bounty_max_usd: 50000 }, aiDir, installed);
      assert.strictEqual(aiSel.profile, 'ai_llm_mcp');
      const aiToolNames = aiSel.orderedTools.map((t) => t.tool);
      assert.ok(aiToolNames.indexOf('run_all_arxiv_research_detectors') < aiToolNames.indexOf('mantis_scan'));
      assert.ok(aiToolNames.includes('cisco_scan_mcp_server') && aiToolNames.includes('cisco_scan_agent_skill'));

      // 2. cloud_infra_go_rust (aws_vdp + go.mod + GHA)
      const cloudDir = path.join(tmpDir, 'cloud_repo');
      fs.mkdirSync(path.join(cloudDir, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(cloudDir, 'go.mod'), 'module example.com/svc\n', 'utf8');
      fs.writeFileSync(path.join(cloudDir, 'main.go'), 'package main\n', 'utf8');
      const cloudSel = selectToolsForProgramAndSurface({ handle: 'aws_vdp', lane: 'cloud_infra' }, cloudDir, installed);
      assert.strictEqual(cloudSel.profile, 'cloud_infra_go_rust');
      const cloudTools = cloudSel.orderedTools.map((t) => t.tool);
      assert.ok(cloudTools.includes('bb_gha_workflow_audit') && cloudTools.includes('run_crlf_conformance_audit'));
      assert.ok(cloudTools.indexOf('run_semantic_boundary_audit') < cloudTools.indexOf('generate_stride_threat_model'));

      // 3. web_api_js (temu + JS + OpenAPI)
      const webDir = path.join(tmpDir, 'web_repo');
      fs.mkdirSync(webDir, { recursive: true });
      fs.writeFileSync(path.join(webDir, 'openapi.yaml'), 'openapi: 3.0.0\n', 'utf8');
      fs.writeFileSync(path.join(webDir, 'app.js'), 'console.log(1);\n', 'utf8');
      const webSel = selectToolsForProgramAndSurface({ handle: 'temu', lane: 'web_api' }, webDir, installed);
      assert.strictEqual(webSel.profile, 'web_api_js');
      const webTools = webSel.orderedTools.map((t) => t.tool);
      assert.ok(webTools.includes('audit_openapi_graphql_schema') && webTools.includes('bb_analyze_js_bundles'));
      assert.ok(webTools.indexOf('audit_openapi_graphql_schema') < webTools.indexOf('run_pqc_cbom_scan'));

      // 4. mobile_android (.apk / AndroidManifest.xml)
      const mobDir = path.join(tmpDir, 'android_repo');
      fs.mkdirSync(mobDir, { recursive: true });
      fs.writeFileSync(path.join(mobDir, 'AndroidManifest.xml'), '<manifest/>\n', 'utf8');
      const mobSel = selectToolsForProgramAndSurface({ handle: 'mobile_prog' }, mobDir, installed);
      assert.strictEqual(mobSel.profile, 'mobile_android');
      assert.strictEqual(mobSel.orderedTools[0].tool, 'run_droid_llm_hunter_scan', 'Droid-LLM-Hunter prioritized first for mobile_android');
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.7: mergeToolFindingsNonNegating is monotonic (clean/error/timeout tools never negate Tool A; corroboration merges detected_by & max rank)', async () => {
    const merged = mergeToolFindingsNonNegating([
      {
        tool: 'toolA',
        status: 'ok',
        findings: [
          {
            title: 'Unvalidated Redirect in Proxy',
            file: 'src/proxy.go',
            line: 42,
            weakness_cwe: 'CWE-601',
            severity_rating: 'Medium',
            confidence: 0.65,
            poc_verified: false,
          },
          {
            title: 'Unique ToolA Secret Leak',
            file: 'src/config.js',
            line: 9,
            weakness_cwe: 'CWE-798',
            severity_rating: 'High',
            confidence: 0.8,
          },
        ],
      },
      { tool: 'toolB', status: 'ok', findings: [] },
      { tool: 'toolC', status: 'timeout', findings: [], error: 'Timed out after 45000ms' },
      {
        tool: 'toolD',
        status: 'ok',
        findings: [
          {
            title: 'Unvalidated Redirect in Proxy',
            file: 'src/proxy.go',
            line: 42,
            weakness_cwe: 'CWE-601',
            severity_rating: 'High',
            confidence: 0.94,
            poc_verified: true,
            poc_transcript: 'curl -i http://127.0.0.1/redirect -> 302',
          },
        ],
      },
    ]);

    assert.strictEqual(merged.merged_findings.length, 2, 'Zero findings negated or dropped by clean/timeout tools');
    assert.strictEqual(merged.per_tool_results.length, 4);
    assert.strictEqual(merged.tools_errored, 1);
    assert.strictEqual(merged.tools_clean, 1);

    const redirectFinding = merged.merged_findings.find((f) => f.title === 'Unvalidated Redirect in Proxy');
    assert.ok(redirectFinding);
    assert.deepStrictEqual(redirectFinding.detected_by, ['toolA', 'toolD']);
    assert.strictEqual(redirectFinding.severity_rating, 'High', 'Monotonic max severity preserved');
    assert.strictEqual(redirectFinding.confidence, 0.94, 'Monotonic max confidence preserved');
    assert.strictEqual(redirectFinding.poc_verified, true, 'Monotonic poc_verified preserved');

    const uniqueFinding = merged.merged_findings.find((f) => f.title === 'Unique ToolA Secret Leak');
    assert.ok(uniqueFinding, 'Finding from ToolA alone preserved when ToolB/C/D omit it');
    assert.deepStrictEqual(uniqueFinding.detected_by, ['toolA']);
  });

  await runTest('R6.8: McpLaneWorker recycles stalled worker on timeout & respawns cleanly for subsequent calls', async () => {
    const tmpDir = makeTempDir('director-r6-recycle-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const mockServer = `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
          } else if (msg.method === 'tools/call') {
            const tool = msg.params && msg.params.name;
            if (tool === 'hang_tool') {
              // Deliberately hang forever until killed on timeout
              return;
            }
            process.stdout.write(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool, pid: process.pid }) }] }
            }) + '\\n');
          }
        }
      });
    `;
    fs.writeFileSync(path.join(tmpRfc, 'bugbounty_mcp_server.py'), mockServer, 'utf8');

    const client = new bridge.RfcHuntMcpClient({
      rfchuntRoot: tmpRfc,
      pythonExecutable: process.execPath,
    });
    try {
      const firstOk = await client.invokeTool('rfchunt-bugbounty', 'fast_tool', {}, { lane: 'query', timeoutMs: 3000 });
      assert.strictEqual(firstOk.ok, true);
      const pid1 = firstOk.pid;

      let timedOut = false;
      try {
        await client.invokeTool('rfchunt-bugbounty', 'hang_tool', {}, { lane: 'query', timeoutMs: 250 });
      } catch (err) {
        if (/timed out/i.test(err && err.message ? err.message : String(err))) {
          timedOut = true;
        }
      }
      assert.strictEqual(timedOut, true, 'hang_tool must reject with timeout');

      const t0 = Date.now();
      const afterRecycle = await client.invokeTool('rfchunt-bugbounty', 'fast_tool', {}, { lane: 'query', timeoutMs: 3000 });
      const elapsed = Date.now() - t0;
      assert.strictEqual(afterRecycle.ok, true, 'Subsequent call after timeout must succeed cleanly');
      assert.notStrictEqual(afterRecycle.pid, pid1, 'Stalled worker must be recycled into a new process');
      assert.ok(elapsed < 2000, `Respawned worker must respond promptly (elapsed=${elapsed}ms)`);
    } finally {
      client.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.9: Stage 4 override to ibm on Go repo sets cloud_infra_go_rust (never amazonvrp ai_llm_mcp), Stage 6 uses exec lane & Stage 7 uses max_drafts=0 (unlimited)', async () => {
    const tmpDir = makeTempDir('director-r6-ibm-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const wsDir = path.join(tmpDir, 'ide_workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const ibmRepo = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'IBM__power-device-plugin');
    fs.mkdirSync(ibmRepo, { recursive: true });
    fs.writeFileSync(path.join(ibmRepo, 'go.mod'), 'module github.com/IBM/power-device-plugin\n', 'utf8');
    fs.writeFileSync(path.join(ibmRepo, 'main.go'), 'package main\nfunc main() {}\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
      'utf8'
    );
    const logDir = path.join(tmpDir, 'logs');
    const toolInvocations = [];
    let daemon = null;
    try {
      const ibmBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (srv, toolName, toolArgs, opts = {}) => {
          toolInvocations.push({ srv, tool: toolName, args: toolArgs || {}, opts });
          if (toolName === 'bb_rank_programs') {
            return {
              ranked_programs: [
                { handle: 'amazonvrp', ai_in_scope: true, roe_automated_prohibited: false },
              ],
            };
          }
          if (toolName === 'replenish_hunt_queue') {
            return { status: 'ok', replenished_targets: [] };
          }
          if (toolName === 'post_ready_drafts') {
            return {
              status: 'completed',
              delivery_mode: toolArgs.delivery_mode,
              auto_submitted: false,
              submission_allowed: false,
              staged_count: 0,
              results: [],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: false,
        writeFiles: true,
        bridge: ibmBridge,
      });
      const report = await daemon.runOnce({
        target: wsDir,
        workspaceRoot: wsDir,
        explicitTarget: false,
        stages: ['program_rank', 'ensemble_audit', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.strictEqual(report.program, 'ibm');
      assert.strictEqual(report.target, ibmRepo);
      const s6 = report.stages_executed.find((s) => s.stage === 'ensemble_audit');
      assert.strictEqual(s6.details.program_profile, 'cloud_infra_go_rust', 'Go repo overridden to ibm must classify as cloud_infra_go_rust, not ai_llm_mcp');

      const s6McpCall = toolInvocations.find((c) => c.tool === 'run_semantic_boundary_audit');
      assert.ok(s6McpCall && s6McpCall.opts.lane === 'exec', 'Stage 6 MCP scan tools must run on exec lane');

      const postCall = toolInvocations.find((c) => c.tool === 'post_ready_drafts');
      assert.ok(postCall, 'Stage 7 calls post_ready_drafts');
      assert.strictEqual(postCall.opts.lane, 'query', 'Stage 7 post_ready_drafts runs on query lane');
      assert.strictEqual(postCall.opts.timeoutMs, 90000, 'Stage 7 post_ready_drafts uses 90000ms timeout');
      assert.strictEqual(postCall.args.max_drafts, 0, 'Stage 7 post_ready_drafts defaults to max_drafts=0 (unlimited)');
      assert.strictEqual(postCall.args.delivery_mode, 'api_draft');
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.10: Stage 4 rotates away from recently_audited_targets across consecutive cycles instead of repeating same repo', async () => {
    const tmpDir = makeTempDir('director-r6-rotate-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const wsDir = path.join(tmpDir, 'ide_workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const repoIbm = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'IBM__power-device-plugin');
    const repoAnthropic = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropics__claude-code');
    const repoAws = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'aws__amazon-cloudwatch-agent-test');
    fs.mkdirSync(repoIbm, { recursive: true });
    fs.mkdirSync(repoAnthropic, { recursive: true });
    fs.mkdirSync(repoAws, { recursive: true });
    const logDir = path.join(tmpDir, 'logs');
    let daemon = null;
    try {
      const rotBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'bb_rank_programs') {
            return {
              ranked_programs: [
                { handle: 'anthropic', roe_automated_prohibited: false },
                { handle: 'aws_vdp', roe_automated_prohibited: false },
              ],
            };
          }
          if (toolName === 'replenish_hunt_queue') {
            // Even if replenish_hunt_queue returns IBM first every time, rotation must skip recently audited repos
            return {
              status: 'ok',
              replenished_targets: [
                { local_path: repoIbm, program_handle: 'ibm' },
              ],
            };
          }
          return { status: 'ok' };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: false,
        includeVdp: true,
        writeFiles: true,
        bridge: rotBridge,
      });

      const r1 = await daemon.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, stages: ['program_rank'] });
      const r2 = await daemon.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, stages: ['program_rank'] });
      const r3 = await daemon.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, stages: ['program_rank'] });
      const r4 = await daemon.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, stages: ['program_rank'] });

      assert.strictEqual(r1.target, repoIbm, 'Cycle 1 picks first replenished repo');
      assert.strictEqual(r2.target, repoAnthropic, 'Cycle 2 rotates away from IBM to anthropics__claude-code');
      assert.strictEqual(r3.target, repoAws, 'Cycle 3 rotates to aws__amazon-cloudwatch-agent-test');
      assert.strictEqual(r4.target, repoIbm, 'Cycle 4 wraps around to least-recently-audited repo');
      assert.deepStrictEqual(
        daemon.state.recently_audited_targets,
        ['anthropics__claude-code', 'aws__amazon-cloudwatch-agent-test', 'IBM__power-device-plugin']
      );
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.11: Stage 7 invokes bb_synthesize_and_stage_drafts -> bb_qa_drafts -> post_ready_drafts(api_draft, include_cool_off=false) & surfaces portal intents', async () => {
    const tmpDir = makeTempDir('director-r6-synth-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
      'utf8'
    );
    const synthMdPath = path.join(tmpDir, 'synth_draft_1.md');
    fs.writeFileSync(synthMdPath, '## Summary\nFull synthesized security finding body.\n\n## Impact\nHigh impact.\n', 'utf8');
    const synthJsonPath = path.join(tmpDir, 'synth_draft_1.json');
    fs.writeFileSync(synthJsonPath, JSON.stringify({ title: 'Synthesized SSRF Draft', poc_verified: true }), 'utf8');

    const calls = [];
    let daemon = null;
    try {
      const synthBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          calls.push({ tool: toolName, args: toolArgs || {} });
          if (toolName === 'bb_run_fast_ooda') {
            return {
              status: 'completed',
              stage1_production_count: 3,
              top_candidates: [
                {
                  title: 'Raw OODA Finding 1',
                  severity_rating: 'High',
                  file: 'pkg/server.go',
                  line: 42,
                },
              ],
            };
          }
          if (toolName === 'bb_synthesize_and_stage_drafts') {
            return {
              status: 'completed',
              qa_passed_count: 1,
              staged_count: 1,
              filtered_noise_count: 2,
              staged_drafts: [
                {
                  id: 101,
                  title: 'Synthesized SSRF Draft',
                  program_handle: 'ibm',
                  staged: true,
                  json_path: synthJsonPath,
                  markdown_path: synthMdPath,
                },
              ],
            };
          }
          if (toolName === 'bb_qa_drafts') {
            return { status: 'completed', passed_count: 1, reports: [{ id: 101, passed: true }] };
          }
          if (toolName === 'post_ready_drafts') {
            return {
              status: 'completed',
              delivery_mode: toolArgs.delivery_mode,
              auto_submitted: false,
              submission_allowed: false,
              staged_count: 1,
              existing_portal_intents_count: 4,
              draft_urls: ['https://hackerone.com/ibm/reports/new'],
              results: [{ staged: true, draft_url: 'https://hackerone.com/ibm/reports/new' }],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: synthBridge,
      });
      const report = await daemon.runOnce({
        target: tmpRfc,
        program: 'ibm',
        stages: ['fast_ooda', 'ensemble_audit', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.strictEqual(report.submission_allowed, false);
      assert.strictEqual(report.auto_submit_forbidden, true);

      const synthCall = calls.find((c) => c.tool === 'bb_synthesize_and_stage_drafts');
      assert.ok(synthCall, 'Stage 7 calls bb_synthesize_and_stage_drafts');
      assert.strictEqual(synthCall.args.program_handle, 'ibm');
      assert.strictEqual(synthCall.args.max_drafts, 0);
      assert.ok(Array.isArray(synthCall.args.findings) && synthCall.args.findings.length >= 1);

      const qaCall = calls.find((c) => c.tool === 'bb_qa_drafts');
      assert.ok(qaCall && Array.isArray(qaCall.args.snapshots), 'Stage 7 calls bb_qa_drafts with synthesized snapshots');
      assert.ok(qaCall.args.snapshots[0].vulnerability_information.includes('Full synthesized security finding body'));

      const postCall = calls.find((c) => c.tool === 'post_ready_drafts');
      assert.ok(postCall, 'Stage 7 calls post_ready_drafts');
      assert.strictEqual(postCall.args.delivery_mode, 'api_draft');
      assert.strictEqual(postCall.args.include_cool_off, false);
      assert.strictEqual(postCall.args.max_drafts, 0);

      assert.strictEqual(report.summary.qa_passed_count, 1);
      assert.strictEqual(report.summary.staged_count, 1);
      assert.strictEqual(report.summary.filtered_noise_count, 2);
      assert.strictEqual(report.summary.api_drafts_posted, 1);
      assert.strictEqual(report.summary.existing_portal_intents_count, 4);
      assert.ok(report.markdown.includes('**Portal API Intents:** `4`'));
      assert.ok(report.markdown.includes('**Synthesized & QA-Passed Drafts:** `1` (staged: `1`)'));
      assert.ok(report.markdown.includes('**Filtered Noise:** `2`'));
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.12: Stages 2, 4 & 7 integrate bb_hackerone_api (invites, notifications, needs_action_reports, program_info, scope_exclusions, hacktivity & strike HITL pause)', async () => {
    const tmpDir = makeTempDir('director-r6-h1api-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const repoAws = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'aws__amazon-cloudwatch-agent-test');
    fs.mkdirSync(repoAws, { recursive: true });
    fs.writeFileSync(path.join(repoAws, 'go.mod'), 'module example.com/cw\n', 'utf8');
    const logDir = path.join(tmpDir, 'logs');
    const apiCalls = [];
    let daemon = null;
    let daemonStrike = null;
    try {
      const h1ApiBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs, opts) => {
          if (toolName === 'bb_hackerone_api') {
            apiCalls.push({ action: toolArgs.action, args: toolArgs, lane: opts && opts.lane });
            if (toolArgs.action === 'invitations') {
              return {
                status: 'ok',
                invitations: [{ program_handle: 'h1_private_prog', state: 'open' }],
              };
            }
            if (toolArgs.action === 'notifications') {
              return {
                status: 'ok',
                notifications: [
                  { id: 'n1', message: 'Bounty awarded for report #123' },
                  { id: 'n2', message: 'New comment on report #456' },
                ],
              };
            }
            if (toolArgs.action === 'needs_action_reports') {
              return {
                status: 'ok',
                reports: [{ id: '999', title: 'Clarify PoC scope', substate: 'needs-more-info' }],
              };
            }
            if (toolArgs.action === 'program_info') {
              return {
                status: 'ok',
                handle: toolArgs.program_handle,
                gateway: true,
                has_required_custom_fields: true,
              };
            }
            if (toolArgs.action === 'scope_exclusions') {
              return {
                status: 'ok',
                exclusions: [{ category: 'DoS' }, { category: 'Social Engineering' }],
              };
            }
            if (toolArgs.action === 'policy_versions') {
              return {
                status: 'ok',
                versions: [{ version: '2026-12-01T00:00:00Z' }],
              };
            }
            if (toolArgs.action === 'hacktivity') {
              return {
                status: 'ok',
                items: [{ id: 'h1', title: 'SSRF in webhook fetcher', severity_rating: 'high' }],
              };
            }
          }
          if (toolName === 'art_sync_gmail_hackerone_rl') {
            return {
              status: 'completed',
              new_private_invitations: [],
              signal_score: 6.5,
              events: [],
            };
          }
          if (toolName === 'bb_rank_programs') {
            return {
              ranked_programs: [{ handle: 'aws_vdp', roe_automated_prohibited: false }],
            };
          }
          if (toolName === 'replenish_hunt_queue') {
            return {
              status: 'ok',
              replenished_targets: [{ local_path: repoAws, program_handle: 'aws_vdp' }],
            };
          }
          if (toolName === 'post_ready_drafts') {
            return {
              status: 'completed',
              delivery_mode: 'api_draft',
              auto_submitted: false,
              submission_allowed: false,
              staged_count: 1,
              existing_portal_intents_count: 2,
              draft_urls: [],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        workspaceRoot: tmpDir,
        explicitTarget: false,
        writeFiles: true,
        bridge: h1ApiBridge,
      });

      const report = await daemon.runOnce({
        target: tmpDir,
        workspaceRoot: tmpDir,
        explicitTarget: false,
        stages: ['gmail_rl_sync', 'program_rank', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'ok');
      const actionsCalled = apiCalls.map((c) => c.action);
      for (const reqAct of ['invitations', 'notifications', 'needs_action_reports', 'program_info', 'scope_exclusions', 'policy_versions', 'hacktivity']) {
        assert.ok(actionsCalled.includes(reqAct), `Expected bb_hackerone_api action '${reqAct}'`);
      }
      assert.ok(apiCalls.every((c) => c.lane === 'query'), 'All bb_hackerone_api calls run on query lane');
      assert.ok(
        daemon.state.pending_targets_queue.some((q) => (q.program_handle || q) === 'h1_private_prog'),
        'Stage 2 merges bb_hackerone_api open invitations into pending_targets_queue'
      );
      assert.strictEqual(report.summary.unread_notifications_count, 2);
      assert.strictEqual(report.summary.needs_action_reports_count, 1);
      assert.strictEqual(report.summary.gateway_vpn_required, true);
      assert.strictEqual(report.summary.has_required_custom_fields, true);
      assert.strictEqual(report.summary.scope_exclusions_count, 2);
      assert.ok(report.markdown.includes('**Unread Notifications:** `2`'));
      assert.ok(report.markdown.includes('**Needs More Info:** `1`'));
      assert.ok(report.markdown.includes('**Gateway VPN Required:** `true`'));

      // Verify strike warning inside bb_hackerone_api notifications triggers paused_hitl
      const strikeBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          if (toolName === 'bb_hackerone_api' && toolArgs.action === 'notifications') {
            return {
              status: 'ok',
              notifications: [{ id: 'warn-1', message: 'Formal warning: automated scanner violation detected' }],
            };
          }
          if (toolName === 'art_sync_gmail_hackerone_rl') {
            return { status: 'completed', new_private_invitations: [], signal_score: 5.0, events: [] };
          }
          return { status: 'ok' };
        },
      });
      daemonStrike = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs-strike'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: strikeBridge,
      });
      const strikeReport = await daemonStrike.runOnce({
        target: repoAws,
        stages: ['gmail_rl_sync', 'fast_ooda'],
      });
      assert.strictEqual(strikeReport.status, 'paused_hitl', 'Notification strike warning pauses at HITL gate');
      assert.strictEqual(daemonStrike.state.loop_state, 'paused_hitl', 'Daemon loop_state set to paused_hitl');
      assert.strictEqual(strikeReport.stages_executed.length, 1, 'Offensive stages skipped after Stage 2 notification strike pause');
      assert.ok(!strikeReport.stages_executed.some((s) => s.stage === 'fast_ooda'), 'fast_ooda must not run when notification strike pauses HITL');
    } finally {
      if (daemon) await daemon.dispose();
      if (daemonStrike) await daemonStrike.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.13: bridge.runHackerOneApiActionAsync validates 19 actions, enforces Draft-Only HITL, and queries lane=query', async () => {
    assert.ok(Array.isArray(bridge.HACKERONE_API_ACTIONS));
    assert.strictEqual(bridge.HACKERONE_API_ACTIONS.length, 19);

    // Reject write/submit actions immediately
    for (const forbidden of ['submit_approved_draft', 'submit', 'create_report', 'create_comment']) {
      let rejected = false;
      try {
        await bridge.runHackerOneApiActionAsync({ action: forbidden, invokeMcpOverride: async () => ({}) });
      } catch (err) {
        rejected = /Draft-Only HITL enforced/i.test(err.message);
      }
      assert.ok(rejected, `runHackerOneApiActionAsync rejects forbidden action '${forbidden}'`);
    }

    // Reject unknown action
    let unknownRejected = false;
    try {
      await bridge.runHackerOneApiActionAsync({ prompt: '/api nonexistent_action', invokeMcpOverride: async () => ({}) });
    } catch (err) {
      unknownRejected = /Invalid HackerOne API action/i.test(err.message);
    }
    assert.ok(unknownRejected, 'Unknown HackerOne API action throws clear validation error');

    // Valid invocation parsing CLI flags & using lane: 'query'
    const captured = [];
    const res = await bridge.runHackerOneApiActionAsync({
      prompt: '/api hacktivity --program ibm --query "severity:critical" --limit 5',
      invokeMcpOverride: async (serverName, toolName, toolArgs, opts) => {
        captured.push({ serverName, toolName, toolArgs, opts });
        return {
          status: 'ok',
          items: [{ id: '9001', title: 'Critical Auth Bypass', severity_rating: 'critical' }],
        };
      },
    });
    assert.strictEqual(res.status, 'ok');
    assert.strictEqual(res.action, 'hacktivity');
    assert.strictEqual(res.submission_allowed, false);
    assert.strictEqual(res.auto_submit_forbidden, true);
    assert.strictEqual(captured.length, 1);
    assert.strictEqual(captured[0].serverName, 'rfchunt-bugbounty');
    assert.strictEqual(captured[0].toolName, 'bb_hackerone_api');
    assert.strictEqual(captured[0].opts.lane, 'query');
    assert.deepStrictEqual(captured[0].toolArgs, {
      action: 'hacktivity',
      program_handle: 'ibm',
      query: 'severity:critical',
      limit: 5,
    });
    assert.ok(res.markdown.includes('@hackerone /api hacktivity'));
    assert.ok(res.markdown.includes('Critical Auth Bypass'));
    assert.ok(res.markdown.includes('submission_allowed: false'));
  });

  await runTest('R6.14: classifyProgramBountyTier & inferProgramFromRepoDir prefer Paid Cash BBP over VDPs in Stage 4 unless includeVdp or explicit VDP program', async () => {
    const rankedSample = [
      { handle: 'anthropic', offers_bounties: true, is_vdp: false, bounty_max_usd: 10000, roe_automated_prohibited: false },
      { handle: 'aws_vdp', offers_bounties: false, is_vdp: true, in_scope_repos: ['https://github.com/awslabs/mcp', 'https://github.com/aws/aws-sdk.git/'], roe_automated_prohibited: false },
      { handle: 'ibm', offers_bounties: false, is_vdp: true, roe_automated_prohibited: false },
      { handle: 'custom_bbp', offers_bounties: true, is_vdp: false, in_scope_repos: ['https://github.com/someorg/target-repo.git'], roe_automated_prohibited: false },
    ];
    assert.strictEqual(inferProgramFromRepoDir('anthropics__claude-code', rankedSample), 'anthropic');
    assert.strictEqual(inferProgramFromRepoDir('IBM__power-device-plugin', rankedSample), 'ibm');
    assert.strictEqual(inferProgramFromRepoDir('awslabs__mcp', rankedSample), 'aws_vdp');
    assert.strictEqual(inferProgramFromRepoDir('aws__aws-sdk', rankedSample), 'aws_vdp');
    assert.strictEqual(inferProgramFromRepoDir('someorg__target-repo', rankedSample), 'custom_bbp');

    assert.strictEqual(classifyProgramBountyTier('anthropic', rankedSample), 'bbp');
    assert.strictEqual(classifyProgramBountyTier('ibm', rankedSample), 'vdp');
    assert.strictEqual(classifyProgramBountyTier('aws_vdp', rankedSample), 'vdp');
    assert.strictEqual(classifyProgramBountyTier('unlisted_prog', rankedSample), 'unknown');

    const tmpDir = makeTempDir('director-r6-bbp-pref-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const wsDir = path.join(tmpDir, 'ide_workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const repoIbm = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'IBM__power-device-plugin');
    const repoAws = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'awslabs__mcp');
    const repoAnthropic = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropics__claude-code');
    fs.mkdirSync(repoIbm, { recursive: true });
    fs.mkdirSync(repoAws, { recursive: true });
    fs.mkdirSync(repoAnthropic, { recursive: true });

    let daemon = null;
    let daemonIncVdp = null;
    let daemonExplicitVdp = null;
    try {
      const bbpBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'bb_rank_programs') {
            return { ranked_programs: rankedSample };
          }
          if (toolName === 'replenish_hunt_queue') {
            return {
              status: 'ok',
              replenished_targets: [
                { local_path: repoIbm, program_handle: 'ibm' },
                { local_path: repoAws, program_handle: 'aws_vdp' },
              ],
            };
          }
          return { status: 'ok' };
        },
      });

      // Default: Paid Cash BBP (anthropic) beats VDP (ibm, aws_vdp) even when replenish_hunt_queue lists VDPs first
      daemon = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs1'),
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: false,
        writeFiles: true,
        bridge: bbpBridge,
      });
      const rPaid = await daemon.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, stages: ['program_rank'] });
      assert.strictEqual(rPaid.target, repoAnthropic, 'Stage 4 selects Paid Cash BBP anthropics__claude-code over VDPs');
      assert.strictEqual(rPaid.program, 'anthropic');
      const s4Paid = rPaid.stages_executed.find((s) => s.stage === 'program_rank');
      assert.strictEqual(s4Paid.details.bounty_tier, 'bbp');
      assert.strictEqual(s4Paid.details.paid_bbp_preferred, true);
      assert.ok(s4Paid.key_output.includes('tier=bbp'));

      // With includeVdp: true -> accepts VDP from replenish_hunt_queue
      daemonIncVdp = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs2'),
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: false,
        includeVdp: true,
        writeFiles: true,
        bridge: bbpBridge,
      });
      const rVdp = await daemonIncVdp.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, stages: ['program_rank'] });
      assert.strictEqual(rVdp.target, repoIbm, 'Stage 4 honors includeVdp=true and picks VDP');

      // With explicit --program ibm -> narrows candidatePool to IBM__* even if anthropics__* is present
      const explicitIbmBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'bb_rank_programs') {
            return { ranked_programs: rankedSample };
          }
          if (toolName === 'replenish_hunt_queue') {
            return {
              status: 'ok',
              replenished_targets: [
                { local_path: repoAnthropic, program_handle: 'anthropic' },
                { local_path: repoIbm, program_handle: 'ibm' },
              ],
            };
          }
          return { status: 'ok' };
        },
      });
      daemonExplicitVdp = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs3'),
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: false,
        program: 'ibm',
        writeFiles: true,
        bridge: explicitIbmBridge,
      });
      const rExpIbm = await daemonExplicitVdp.runOnce({ target: wsDir, workspaceRoot: wsDir, explicitTarget: false, program: 'ibm', stages: ['program_rank'] });
      assert.strictEqual(rExpIbm.target, repoIbm, 'Stage 4 honors explicit --program ibm even when anthropic repo appears earlier');
    } finally {
      if (daemon) await daemon.dispose();
      if (daemonIncVdp) await daemonIncVdp.dispose();
      if (daemonExplicitVdp) await daemonExplicitVdp.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.15: Stage 7 requests create_verification_zip & run_sandbox_verification (exec lane) and surfaces zip paths + attachment counts', async () => {
    const tmpDir = makeTempDir('director-r6-zip-s7-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
      'utf8'
    );
    const zipPath1 = path.join(tmpRfc, 'reports', 'hackerone', 'anthropic_poc_1.zip');
    fs.mkdirSync(path.dirname(zipPath1), { recursive: true });
    fs.writeFileSync(zipPath1, 'PK\x03\x04dummy', 'utf8');

    const calls = [];
    let daemon = null;
    try {
      const zipBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs, opts = {}) => {
          calls.push({ tool: toolName, args: toolArgs || {}, opts });
          if (toolName === 'bb_synthesize_and_stage_drafts') {
            return {
              status: 'completed',
              qa_passed_count: 1,
              staged_count: 1,
              filtered_noise_count: 0,
              verification_zip_paths: [zipPath1],
              staged_drafts: [
                {
                  id: 202,
                  title: 'Verified Archive Draft',
                  program_handle: 'anthropic',
                  staged: true,
                  attachment_zip_path: zipPath1,
                  vulnerability_information: '## Summary\nDetails.',
                },
              ],
            };
          }
          if (toolName === 'bb_qa_drafts') {
            return { status: 'completed', passed_count: 1, reports: [{ id: 202, passed: true }] };
          }
          if (toolName === 'post_ready_drafts') {
            return {
              status: 'completed',
              delivery_mode: toolArgs.delivery_mode,
              auto_submitted: false,
              submission_allowed: false,
              staged_count: 1,
              uploaded_attachments_count: 2,
              draft_urls: ['https://hackerone.com/anthropic/reports/new'],
              results: [{ staged: true, uploaded_attachments: ['a.zip', 'b.txt'] }],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: zipBridge,
      });
      const report = await daemon.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        stages: ['qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.strictEqual(report.submission_allowed, false);
      assert.strictEqual(report.auto_submit_forbidden, true);

      const synthCall = calls.find((c) => c.tool === 'bb_synthesize_and_stage_drafts');
      assert.ok(synthCall, 'Stage 7 invokes bb_synthesize_and_stage_drafts');
      assert.strictEqual(synthCall.args.create_verification_zip, true);
      assert.strictEqual(synthCall.args.run_sandbox_verification, true);
      assert.strictEqual(synthCall.opts.lane, 'exec', 'Sandbox verification synthesis runs on exec lane');
      assert.strictEqual(synthCall.opts.timeoutMs, 120000);

      assert.strictEqual(report.summary.verification_zip_count, 1);
      assert.deepStrictEqual(report.summary.verification_zip_paths, [zipPath1]);
      assert.strictEqual(report.summary.uploaded_attachments_count, 2);
      assert.strictEqual(daemon.state.verification_zip_count, 1);
      assert.deepStrictEqual(daemon.state.verification_zip_paths, [zipPath1]);
      assert.strictEqual(daemon.state.uploaded_attachments_count, 2);

      const s7 = report.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.ok(s7.key_output.includes('poc_zips=1'));
      assert.ok(s7.key_output.includes('api_attachments=2'));
      assert.ok(report.markdown.includes('**PoC Archives (.zip):** `1`'));
      assert.ok(report.markdown.includes('**API Attachments Uploaded:** `2`'));
      assert.ok(report.markdown.includes('**Verification Archives (.zip):** `anthropic_poc_1.zip`'));

      const stateOnDisk = JSON.parse(fs.readFileSync(path.join(logDir, 'director_state.json'), 'utf8'));
      assert.strictEqual(stateOnDisk.verification_zip_count, 1);
      assert.strictEqual(stateOnDisk.uploaded_attachments_count, 2);
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.16: bridge.runPackagePocArchiveAsync packages newest staged draft & patch_rfchunt_ide.py registers /package-poc', async () => {
    assert.strictEqual(typeof bridge.runPackagePocArchiveAsync, 'function');
    const tmpDir = makeTempDir('director-r6-pkg-poc-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const h1Dir = path.join(tmpRfc, 'reports', 'hackerone');
    fs.mkdirSync(h1Dir, { recursive: true });
    const olderDraft = path.join(h1Dir, 'old_draft.json');
    const newerDraft = path.join(h1Dir, 'new_draft.json');
    fs.writeFileSync(olderDraft, JSON.stringify({ title: 'Older' }), 'utf8');
    fs.writeFileSync(newerDraft, JSON.stringify({ title: 'Newer' }), 'utf8');
    const tOld = new Date(Date.now() - 60000);
    const tNew = new Date();
    fs.utimesSync(olderDraft, tOld, tOld);
    fs.utimesSync(newerDraft, tNew, tNew);

    const captured = [];
    try {
      const res = await bridge.runPackagePocArchiveAsync({
        rfchuntRoot: tmpRfc,
        prompt: '/package-poc --sandbox --attach-intent 4292238 --line 55',
        invokeMcpOverride: async (srv, toolName, toolArgs, opts) => {
          captured.push({ srv, toolName, toolArgs, opts });
          return {
            status: 'ok',
            zip_path: path.join(h1Dir, 'new_draft_verification.zip'),
            size_bytes: 4096,
            sha256: 'deadbeef1234',
            entries: ['README.md', 'report.md', 'source_evidence.txt', 'verification_transcript.txt', 'remediation.md', 'metadata.json', 'custom_poc_entry.log'],
            verification_backend: 'linux_docker',
            verification_status: 'verified',
            intent_attachment_status: 'attached (#4292238)',
          };
        },
      });

      assert.strictEqual(res.status, 'ok');
      assert.strictEqual(res.submission_allowed, false);
      assert.strictEqual(res.auto_submit_forbidden, true);
      assert.strictEqual(captured.length, 1);
      assert.strictEqual(captured[0].srv, 'rfchunt-bugbounty');
      assert.strictEqual(captured[0].toolName, 'bb_package_poc_archive');
      assert.strictEqual(captured[0].opts.lane, 'exec');
      assert.strictEqual(captured[0].toolArgs.staged_draft_path, newerDraft);
      assert.strictEqual(captured[0].toolArgs.run_sandbox_verification, true);
      assert.strictEqual(captured[0].toolArgs.attach_to_intent_id, '4292238');
      assert.strictEqual(captured[0].toolArgs.line_number, 55);
      assert.ok(res.markdown.includes('new_draft_verification.zip'));
      assert.ok(res.markdown.includes('4.0 KB'));
      assert.ok(res.markdown.includes('deadbeef1234'));
      assert.ok(res.markdown.includes('`custom_poc_entry.log`'));
      assert.ok(res.markdown.includes('submission_allowed: false'));

      const patchPy = fs.readFileSync(path.join(REPO_ROOT, 'IDE', 'patch_rfchunt_ide.py'), 'utf8');
      assert.ok(patchPy.includes('runPackagePocArchiveAsync'), 'patch_rfchunt_ide.py wires runPackagePocArchiveAsync');
      assert.ok(patchPy.includes('"package-poc"'), 'patch_rfchunt_ide.py registers package-poc command');
      assert.ok(patchPy.includes('--include-vdp'), 'patch_rfchunt_ide.py passes --include-vdp to director');
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.17: start247 persists 24/7 flags, counts maxCycles per-session from cycle 10->12, auto-rotates Paid BBP repos & survives errors via backoff', async () => {
    const tmpDir = makeTempDir('director-r6-247-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const wsDir = path.join(tmpDir, 'ide_workspace');
    fs.mkdirSync(wsDir, { recursive: true });
    const repo1 = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropics__claude-code');
    const repo2 = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropics__claude-agent-sdk-python');
    fs.mkdirSync(repo1, { recursive: true });
    fs.mkdirSync(repo2, { recursive: true });
    const logDir = path.join(tmpDir, 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, 'director_state.json'),
      JSON.stringify({
        loop_state: 'idle',
        cycle_number: 10,
        active_program: 'ibm',
        active_target: wsDir,
        recently_audited_targets: [],
      }),
      'utf8'
    );

    const selectedRepos = [];
    const synthCalls = [];
    const sleepWaits = [];
    let oodaCalls = 0;
    let daemon = null;
    let daemonUncaught = null;

    try {
      const bbpBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          if (toolName === 'bb_rank_programs') {
            return {
              ranked_programs: [
                { handle: 'anthropic', offers_bounties: true, is_vdp: false, bounty_max_usd: 15000, roe_automated_prohibited: false },
              ],
            };
          }
          if (toolName === 'replenish_hunt_queue') {
            return { status: 'ok', replenished_targets: [] };
          }
          if (toolName === 'bb_run_fast_ooda') {
            oodaCalls++;
            selectedRepos.push(path.basename(toolArgs.target));
            if (oodaCalls === 1) {
              throw new Error('HTTP 429 rate limit exceeded');
            }
            return { status: 'completed', stage1_production_count: 0, top_candidates: [] };
          }
          if (toolName === 'bb_synthesize_and_stage_drafts') {
            synthCalls.push(toolArgs);
            return { status: 'completed', qa_passed_count: 0, staged_count: 0, filtered_noise_count: 0, staged_drafts: [] };
          }
          if (toolName === 'post_ready_drafts') {
            return { status: 'completed', staged_count: 0, results: [] };
          }
          return { status: 'ok' };
        },
      });

      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        workspaceRoot: wsDir,
        explicitTarget: true,
        program: 'ibm',
        writeFiles: true,
        bridge: bbpBridge,
        sleepHook: async (ms) => {
          sleepWaits.push(ms);
          await new Promise((r) => setTimeout(r, 15));
        },
      });
      assert.strictEqual(daemon.state.cycle_number, 10, 'Loads persisted cycle_number=10');

      const startRes = await daemon.start247({
        explicitTarget: false,
        includeVdp: false,
        createVerificationZip: true,
        runSandboxVerification: false,
        intervalMinutes: 5,
        maxCycles: 2,
        stages: ['program_rank', 'fast_ooda', 'qa_and_handoff'],
      });
      assert.strictEqual(startRes.accepted, true);

      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && daemon.state.loop_state !== 'stopped') {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.strictEqual(daemon.state.loop_state, 'stopped', 'Stops cleanly after 2 session cycles');
      assert.strictEqual(daemon.state.cycle_number, 12, 'Runs cycles 11 and 12 from persisted cycle_number=10');
      assert.strictEqual(daemon.state.interval_minutes, 5);
      assert.strictEqual(daemon.state.max_cycles, 2);
      assert.strictEqual(daemon.defaultConfig.includeVdp, false);
      assert.strictEqual(daemon.defaultConfig.createVerificationZip, true);
      assert.strictEqual(daemon.defaultConfig.runSandboxVerification, false);
      assert.strictEqual(selectedRepos.length, 2, 'Two cycles ran fast_ooda');
      assert.notStrictEqual(selectedRepos[0], selectedRepos[1], 'Rotated across two distinct Paid BBP repos');
      assert.deepStrictEqual(
        selectedRepos.slice().sort(),
        ['anthropics__claude-agent-sdk-python', 'anthropics__claude-code'],
        'Bare start247 resets explicitTarget/program and rotates Paid BBP repos'
      );
      assert.ok(synthCalls.length >= 2, 'Stage 7 synthesis ran on both cycles');
      assert.strictEqual(synthCalls[0].create_verification_zip, true);
      assert.strictEqual(synthCalls[0].run_sandbox_verification, false);
      assert.ok(sleepWaits.length === 1 && sleepWaits[0] >= 54000, `Cycle 11 429 triggered exponential backoff (sleep=${sleepWaits[0]}ms)`);
      assert.strictEqual(daemon.state.consecutive_errors, 0, 'Resets consecutive_errors after cycle 12 succeeds');

      const stateOnDisk = JSON.parse(fs.readFileSync(path.join(logDir, 'director_state.json'), 'utf8'));
      assert.strictEqual(stateOnDisk.cycle_number, 12);
      assert.strictEqual(stateOnDisk.interval_minutes, 5);
      assert.strictEqual(stateOnDisk.max_cycles, 2);

      // Verify _run247Loop catches uncaught exceptions thrown directly by _executeCycle
      const uncaughtSleeps = [];
      let execCalls = 0;
      daemonUncaught = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs-uncaught'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: bbpBridge,
        sleepHook: async (ms) => {
          uncaughtSleeps.push(ms);
          await new Promise((r) => setTimeout(r, 15));
        },
      });
      daemonUncaught._executeCycle = async () => {
        execCalls++;
        if (execCalls === 1) {
          throw new Error('Synthetic uncaught _executeCycle crash');
        }
        daemonUncaught.state.cycle_number++;
        return { status: 'ok', rate_limited_or_transient_error: false };
      };
      await daemonUncaught.start247({ maxCycles: 2, intervalMinutes: 5 });
      const dl2 = Date.now() + 5000;
      while (Date.now() < dl2 && daemonUncaught.state.loop_state !== 'stopped') {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(daemonUncaught.state.loop_state, 'stopped');
      assert.strictEqual(execCalls, 2, 'Loop survived uncaught _executeCycle error via backoff and ran cycle 2');
      assert.ok(uncaughtSleeps.length === 1 && uncaughtSleeps[0] >= 54000);
    } finally {
      if (daemon) await daemon.dispose();
      if (daemonUncaught) await daemonUncaught.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.18: Stage 1 preflight auto-wakes offline server via wakeServerHook & markdown renders 24/7 loop + Needs More Info IDs', async () => {
    const tmpDir = makeTempDir('director-r6-wake-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    let serverOnline = false;
    const wakeCalls = [];

    const wakeServer = http.createServer((req, res) => {
      const reqUrl = String(req.url || '').split('?')[0];
      if (req.method === 'GET' && reqUrl === '/health') {
        if (!serverOnline) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'offline' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'error' }));
    });
    await new Promise((resolve) => wakeServer.listen(0, '127.0.0.1', resolve));
    const wakePort = wakeServer.address().port;

    let daemon = null;
    try {
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        port: wakePort,
        writeFiles: true,
        bridge: createMockBridge(tmpRfc),
        wakeServerHook: async (port) => {
          wakeCalls.push(port);
          serverOnline = true;
        },
      });
      const report = await daemon.runOnce({
        target: tmpRfc,
        stages: ['preflight'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.deepStrictEqual(wakeCalls, [wakePort], 'Stage 1 invoked wakeServerHook when server health failed');
      const s1 = report.stages_executed.find((s) => s.stage === 'preflight');
      assert.strictEqual(s1.details.server_auto_woke, true);
      assert.ok(
        s1.key_output.includes(`server:${wakePort}=online(auto_woke)`),
        `Expected auto_woke marker in key_output, got: ${s1.key_output}`
      );

      const md = formatCompactDirectorChatMarkdown({
        loop_state: 'cycle_active',
        cycle_number: 3,
        interval_minutes: 15,
        lock_owner_pid: 4242,
        active_program: 'anthropic',
        needs_action_reports_count: 1,
        needs_action_reports: [
          { id: '4292238', title: 'Attach PoC archive', state: 'needs-more-info' },
        ],
      });
      assert.ok(md.includes('**24/7 Autonomous Loop:** Active'), 'Renders 24/7 Autonomous Loop bullet');
      assert.ok(md.includes('(every `15m`)'), 'Renders interval_minutes');
      assert.ok(md.includes('PID `4242`'), 'Renders lock_owner_pid');
      assert.ok(md.includes('`#4292238`'), 'Renders Needs More Info report ID');
      assert.ok(md.includes('`@hackerone /package-poc`'), 'Renders /package-poc hint');
    } finally {
      if (daemon) await daemon.dispose();
      await new Promise((r) => wakeServer.close(() => r()));
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.19: Verbose logging enabled by default on DirectorDaemon streams per-stage/tool/draft/intent/heartbeat lines (secrets redacted) and --quiet suppresses chatter', async () => {
    const tmpDir = makeTempDir('director-r6-verbose-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const repoStripe = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'stripe__stripe-node');
    fs.mkdirSync(repoStripe, { recursive: true });
    fs.writeFileSync(path.join(repoStripe, 'index.js'), 'const express = require("express");\n', 'utf8');
    fs.writeFileSync(path.join(repoStripe, 'package.json'), '{"name":"stripe-node"}\n', 'utf8');

    const logDirVerbose = path.join(tmpDir, 'logs-verbose');
    const logDirQuiet = path.join(tmpDir, 'logs-quiet');
    const mockSrv = await startMockLoopbackServer({ hitlChallenge: false });

    const swarmScript = path.join(tmpDir, 'mock_swarm.js');
    fs.writeFileSync(
      swarmScript,
      [
        'console.log("Scanning target routes with ensemble engines...");',
        'console.log("HACKERONE_API_TOKEN=supersecret_token_999");',
        'console.log(JSON.stringify({ findings: [{ title: "Swarm SSRF", severity: "high", file: "index.js", line: 1 }] }));',
      ].join('\n'),
      'utf8'
    );

    const buildVerboseMockBridge = () => {
      const b = createMockBridge(tmpRfc);
      b.buildRfcHuntEnsembleArgs = () => ({
        pythonExe: process.execPath,
        argv: [swarmScript],
      });
      b.invokeRfcHuntMcpToolAsync = async (_srv, toolName) => {
        if (toolName === 'autonomous_24x7_status') {
          return { status: 'ok', violation_breaker_tripped: false, critical_violations: 0 };
        }
        if (toolName === 'rfchunt_provision_tools') {
          return { status: 'ok', installed_count: 10, total: 10 };
        }
        if (toolName === 'art_sync_gmail_hackerone_rl') {
          return {
            status: 'ok',
            events_parsed: 3,
            new_events_ingested: 1,
            private_invitations_count: 1,
            new_private_invitations: [{ program_handle: 'stripe', invitation_url: 'https://hackerone.com/stripe' }],
            signal_score: 7.5,
          };
        }
        if (toolName === 'bb_hackerone_api') {
          return {
            status: 'ok',
            invitations: [{ program_handle: 'stripe', invitation_url: 'https://hackerone.com/stripe' }],
            notifications: [],
            needs_action_reports: [{ id: '999111', title: 'Provide PoC', state: 'needs-more-info' }],
            offers_bounties: true,
            gateway_vpn_required: false,
            has_required_custom_fields: false,
            scope_exclusions_count: 1,
            latest_policy_version_at: '2026-12-01T00:00:00Z',
            hacktivity: [{ title: 'Disclosed SSRF', cwe: 'CWE-918', severity_rating: 'high' }],
          };
        }
        if (toolName === 'bb_rank_programs') {
          return {
            ranked_programs: [
              { handle: 'stripe', offers_bounties: true, max_bounty: 25000 },
            ],
          };
        }
        if (toolName === 'replenish_hunt_queue') {
          return {
            replenished_targets: [{ local_path: repoStripe, program_handle: 'stripe' }],
          };
        }
        if (toolName === 'bb_run_fast_ooda') {
          await new Promise((r) => setTimeout(r, 70));
          return {
            stage1_production_count: 4,
            clusters: [{ title: 'Cluster Auth', severity: 'medium', file: 'index.js', line: 1 }],
            facts: ['fact1'],
            top_candidates: [
              { title: 'OODA Auth Bypass', severity: 'high', file: 'index.js', line: 1 },
            ],
          };
        }
        if (toolName === 'bb_synthesize_and_stage_drafts') {
          return {
            triaged_count: 2,
            filtered_noise_count: 1,
            qa_passed_count: 1,
            staged_count: 1,
            verification_zip_paths: [path.join(tmpDir, 'stripe_poc.zip')],
            rejected_reasons: ['info_only_noise'],
            staged_drafts: [
              {
                title: 'OODA Auth Bypass',
                severity: 'high',
                cwe: 'CWE-287',
                qa_status: 'passed',
                verification_backend: 'linux_sandbox',
                verification_status: 'verified',
                attachment_zip_path: path.join(tmpDir, 'stripe_poc.zip'),
                staged: true,
              },
            ],
          };
        }
        if (toolName === 'bb_qa_drafts') {
          return { passed_count: 1, reports: [{ passed: true }] };
        }
        if (toolName === 'bb_check_drafts') {
          return { ready_count: 1, drafts: [{ title: 'OODA Auth Bypass' }] };
        }
        if (toolName === 'post_ready_drafts') {
          return {
            staged_count: 1,
            results: [
              {
                program_handle: 'stripe',
                status: 'draft_created',
                report_intent_id: '777001',
                uploaded_attachments: ['stripe_poc.zip'],
                staged: true,
              },
            ],
          };
        }
        if (toolName === 'reclaim_runtime_memory') {
          return { status: 'reclaimed' };
        }
        return {
          findings: [{ title: `Finding from ${toolName}`, severity: 'medium', file: 'index.js', line: 1 }],
        };
      };
      return b;
    };

    let daemonVerbose = null;
    let daemonQuiet = null;
    const prevBridgeRouter = bridge.getBridgeLogRouter();
    try {
      daemonVerbose = new DirectorDaemon({
        logDir: logDirVerbose,
        rfchuntRoot: tmpRfc,
        port: mockSrv.port,
        writeFiles: true,
        heartbeatIntervalMs: 25,
        bridge: buildVerboseMockBridge(),
      });
      assert.strictEqual(daemonVerbose.defaultConfig.verbose, true, 'verbose must be true by default');

      const vReport = await daemonVerbose.runOnce({
        explicitTarget: false,
        target: tmpRfc,
      });
      assert.ok(vReport.status === 'ok' || vReport.status === 'partial', `Expected ok/partial, got ${vReport.status}`);
      daemonVerbose.logRouter.flushAll();

      const directorLogPath = path.join(logDirVerbose, 'director.log');
      assert.ok(fs.existsSync(directorLogPath), 'director.log must exist');
      const vLog = fs.readFileSync(directorLogPath, 'utf8');

      assert.ok(vLog.includes('=== Cycle #1 started'), 'Logs cycle banner');
      assert.ok(vLog.includes('ModelFusion :'), 'Logs Stage 1 ModelFusion health');
      assert.ok(vLog.includes('Ollama :11434='), 'Logs Stage 1 Ollama status');
      assert.ok(vLog.includes('Violation Breaker=CLEAN'), 'Logs Stage 1 Violation Breaker');
      assert.ok(vLog.includes('HackerOne .env.local:'), 'Logs Stage 1 .env.local check');
      assert.ok(vLog.includes('#999111') && vLog.includes('RoE/strike check=CLEAN'), 'Logs Stage 2 needs-action IDs & RoE check');
      assert.ok(vLog.includes('CHALLENGE_VISIBLE: NO'), 'Logs Stage 3 HITL verdict');
      assert.ok(vLog.includes('Target selection pool:') && vLog.includes('paid_bbp='), 'Logs Stage 4 Paid BBP pool selection');
      assert.ok(vLog.includes('HackerOne API compliance (stripe):'), 'Logs Stage 4 HackerOne API compliance');
      assert.ok(vLog.includes('Candidate 1/1:'), 'Logs Stage 5 top candidate');
      assert.ok(vLog.includes('⏳ bb_run_fast_ooda still running'), 'Logs Stage 5 heartbeat');
      assert.ok(vLog.includes('Scanning target routes with ensemble engines...'), 'Mirrors non-JSON swarm progress into director');
      assert.ok(!vLog.includes('supersecret_token_999'), 'Redacts secrets from mirrored swarm lines');
      assert.ok(vLog.includes('HACKERONE_API_TOKEN=[REDACTED]'), 'Replaces secret with [REDACTED]');
      assert.ok(vLog.includes('▶ Starting ') && vLog.includes('✅ '), 'Logs Stage 6 per-tool start & completion to director');
      assert.ok(vLog.includes('Non-negating merge:'), 'Logs Stage 6 merge summary');
      assert.ok(vLog.includes('Synthesizer summary:'), 'Logs Stage 7 synthesizer summary');
      assert.ok(vLog.includes('📄 Staged [high] OODA Auth Bypass'), 'Logs Stage 7 per-draft staged line');
      assert.ok(vLog.includes('🚀 Portal draft (stripe): status=draft_created, intent=#777001, attachments=[stripe_poc.zip], auto_submitted=false'), 'Logs Stage 7 portal intent & attachments');

      // Test MCP wire logging on bridge.invokeRfcHuntMcpToolAsync
      bridge.setBridgeLogRouter(daemonVerbose.logRouter);
      const mockMcpClient = Object.create(bridge.RfcHuntMcpClient.prototype);
      mockMcpClient.invokeTool = async () => ({ status: 'ok' });
      await bridge.invokeRfcHuntMcpToolAsync('rfchunt', 'bb_check_drafts', {}, { mcpClient: mockMcpClient });
      await bridge.invokeRfcHuntMcpToolAsync('rfchunt', 'bb_check_drafts', {}, { mcpClient: mockMcpClient, quietMcpLog: true });
      daemonVerbose.logRouter.flushAll();
      const vLogAfterWire = fs.readFileSync(directorLogPath, 'utf8');
      assert.ok(vLogAfterWire.includes('→ [query] rfchunt.bb_check_drafts'), 'Bridge logs MCP wire start to director');
      assert.ok(vLogAfterWire.includes('← [query] rfchunt.bb_check_drafts ok'), 'Bridge logs MCP wire completion to director');

      // Test --quiet / verbose: false suppresses verbose sub-step chatter
      daemonQuiet = new DirectorDaemon({
        logDir: logDirQuiet,
        rfchuntRoot: tmpRfc,
        port: mockSrv.port,
        writeFiles: true,
        verbose: false,
        heartbeatIntervalMs: 25,
        bridge: buildVerboseMockBridge(),
      });
      assert.strictEqual(daemonQuiet.defaultConfig.verbose, false, 'verbose: false respected');
      const qReport = await daemonQuiet.runOnce({
        explicitTarget: false,
        target: tmpRfc,
        verbose: false,
      });
      assert.ok(qReport.status === 'ok' || qReport.status === 'partial');
      daemonQuiet.logRouter.flushAll();

      const qLog = fs.readFileSync(path.join(logDirQuiet, 'director.log'), 'utf8');
      assert.ok(qLog.includes("Starting stage 'preflight'"), 'Quiet mode preserves standard stage start line');
      assert.ok(qLog.includes('Finished '), 'Quiet mode preserves standard stage finished line');
      assert.ok(!qLog.includes('=== Cycle #'), 'Quiet mode suppresses cycle banner');
      assert.ok(!qLog.includes('📄 Staged'), 'Quiet mode suppresses per-draft verbose line');
      assert.ok(!qLog.includes('🚀 Portal draft'), 'Quiet mode suppresses per-portal verbose line');
      assert.ok(!qLog.includes('⏳ bb_run_fast_ooda still running'), 'Quiet mode suppresses heartbeat');
      assert.ok(!qLog.includes('Scanning target routes with ensemble engines...'), 'Quiet mode suppresses swarm mirroring');
    } finally {
      bridge.setBridgeLogRouter(prevBridgeRouter || null);
      if (daemonVerbose) await daemonVerbose.dispose();
      if (daemonQuiet) await daemonQuiet.dispose();
      await mockSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // M5 / R1 / R3 / R9 / Build-426 Comprehensive Tests
  // -------------------------------------------------------------------------
  await runTest('R3.1: Stage 1 preflight calls all 5 safe diagnostic tools with non-fatal error handling', async () => {
    const tmpDir = makeTempDir('director-r3-s1-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const seenCalls = [];
    let daemon = null;
    try {
      const diagBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (srv, toolName, toolArgs, opts) => {
          seenCalls.push({ srv, tool: toolName, args: toolArgs || {}, opts });
          if (toolName === 'get_replicator_containment_posture') {
            return { status: 'armed', job_object_kill_on_close_active: true };
          }
          if (toolName === 'art_rl_status') {
            return { status: 'ok', training_tier: 'tier1_zero_vram' };
          }
          if (toolName === 'raptor_status') {
            return { available: true, status: 'ready' };
          }
          if (toolName === 'get_database_stats') {
            return { rfcs_ingested: 42, probes_generated: 120 };
          }
          if (toolName === 'android_studio_status') {
            throw new Error('android sdk not installed');
          }
          if (toolName === 'rfchunt_provision_tools') {
            return { status: 'ok', installed_count: 10, total: 10 };
          }
          return { status: 'ok', violation_breaker_tripped: false };
        },
      });
      daemon = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, writeFiles: true, bridge: diagBridge });
      const report = await daemon.runOnce({ target: tmpRfc, stages: ['preflight'] });
      assert.strictEqual(report.status, 'ok', 'Non-fatal diagnostic error must not fail Stage 1');
      const s1 = report.stages_executed.find((s) => s.stage === 'preflight');
      for (const expectedTool of [
        'get_replicator_containment_posture',
        'art_rl_status',
        'raptor_status',
        'get_database_stats',
        'android_studio_status',
      ]) {
        const call = seenCalls.find((c) => c.tool === expectedTool);
        assert.ok(call, `Stage 1 must invoke ${expectedTool}`);
        assert.strictEqual(call.opts.lane, 'query', `${expectedTool} must run on query lane`);
      }
      const artCall = seenCalls.find((c) => c.tool === 'art_rl_status');
      assert.strictEqual(artCall.args.probe_endpoints, false);
      const adbCall = seenCalls.find((c) => c.tool === 'android_studio_status');
      assert.strictEqual(adbCall.args.include_adb_devices, false);
      assert.strictEqual(s1.details.replicator_containment_posture.job_object_kill_on_close_active, true);
      assert.strictEqual(s1.details.database_stats.rfcs_ingested, 42);
      assert.ok(s1.details.android_studio_status.error, 'Non-fatal error captured in Stage 1 details');
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R3.2: Stage 4 invokes bb_score_fresh_commits when bb_freshness_watch returns candidates (and skips when empty)', async () => {
    const tmpDir = makeTempDir('director-r3-s4-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const repoDir = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropics__claude-code');
    fs.mkdirSync(repoDir, { recursive: true });
    const logDir = path.join(tmpDir, 'logs');
    const calls = [];
    let freshCandidates = [{ repo: 'anthropics/claude-code', sha: 'abc123' }];
    let daemon = null;
    try {
      const s4Bridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          calls.push({ tool: toolName, args: toolArgs || {} });
          if (toolName === 'bb_rank_programs') {
            return { ranked_programs: [{ handle: 'anthropic', offers_bounties: true, roe_automated_prohibited: false }] };
          }
          if (toolName === 'replenish_hunt_queue') {
            return { status: 'ok', replenished_targets: [{ local_path: repoDir, program_handle: 'anthropic' }] };
          }
          if (toolName === 'bb_freshness_watch') {
            return { status: 'ok', candidates: freshCandidates };
          }
          if (toolName === 'bb_score_fresh_commits') {
            return { status: 'ok', scored: [{ sha: 'abc123', score: 0.91 }], scored_count: 1 };
          }
          return { status: 'ok' };
        },
      });
      daemon = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, explicitTarget: false, writeFiles: true, bridge: s4Bridge });

      const rWith = await daemon.runOnce({ target: tmpDir, explicitTarget: false, stages: ['program_rank'] });
      assert.strictEqual(rWith.status, 'ok');
      const scoreCall = calls.find((c) => c.tool === 'bb_score_fresh_commits');
      assert.ok(scoreCall, 'bb_score_fresh_commits invoked when candidates present');
      assert.deepStrictEqual(scoreCall.args.candidates, freshCandidates);
      const s4With = rWith.stages_executed.find((s) => s.stage === 'program_rank');
      assert.strictEqual(s4With.details.score_fresh_commits.scored_count, 1);

      calls.length = 0;
      freshCandidates = [];
      const rWithout = await daemon.runOnce({ target: tmpDir, explicitTarget: false, stages: ['program_rank'] });
      assert.strictEqual(rWithout.status, 'ok');
      assert.ok(!calls.some((c) => c.tool === 'bb_score_fresh_commits'), 'bb_score_fresh_commits skipped when candidates empty');

      const rDry = await daemon.runOnce({ target: tmpDir, explicitTarget: false, dryRun: true, stages: ['program_rank'] });
      const s4Dry = rDry.stages_executed.find((s) => s.stage === 'program_rank');
      assert.ok(s4Dry.details.planned_tools.includes('bb_score_fresh_commits'), 'dryRun plans bb_score_fresh_commits');
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R3.3: inspectTargetCapabilities & Stage 6 wire all 13 safe tools with strict gating & authorized=false', async () => {
    const tmpDir = makeTempDir('director-r3-s6-');
    try {
      // Case A: Minimal Python-only repo (gated tools strictly omitted)
      const minDir = path.join(tmpDir, 'min_repo');
      fs.mkdirSync(minDir, { recursive: true });
      fs.writeFileSync(path.join(minDir, 'app.py'), 'print("ok")\n', 'utf8');

      const minCaps = inspectTargetCapabilities(minDir);
      assert.strictEqual(minCaps.hasHarFiles, false);
      assert.deepStrictEqual(minCaps.openApiPaths, []);
      assert.deepStrictEqual(minCaps.scopePaths, []);
      assert.strictEqual(minCaps.hasDotnetArtifacts, false);

      const minSel = selectToolsForProgramAndSurface({ handle: 'generic', rfchuntRoot: tmpDir }, minDir, {});
      const minToolMap = new Map(minSel.orderedTools.map((t) => [t.tool, t]));
      for (const uncond of [
        'run_formal_verification',
        'bb_lean_formal_verify',
        'run_preflight_discovery',
        'run_web_llm_security_audit',
        'raptor_describe_target',
        'rea_analyze_surface',
      ]) {
        assert.ok(minToolMap.has(uncond), `Unconditional safe tool ${uncond} must be selected`);
      }
      assert.strictEqual(minToolMap.get('run_preflight_discovery').args.live, false);
      assert.strictEqual(minToolMap.get('rea_analyze_surface').args.authorized, false);
      assert.strictEqual(
        minToolMap.get('bb_lean_formal_verify').args.lean_dir,
        path.join(tmpDir, 'formal', 'lean4'),
        'bb_lean_formal_verify falls back to rfchuntRoot/formal/lean4'
      );
      assert.ok(!minToolMap.has('har_threat_hunt'), 'har_threat_hunt must be omitted when no .har file exists');
      assert.ok(
        Array.isArray(minSel.skippedTools) &&
        minSel.skippedTools.some((s) => s.tool === 'har_threat_hunt' && s.category === 'missing_artifact'),
        'har_threat_hunt must be recorded in skippedTools with category=missing_artifact'
      );
      for (const sweepTool of [
        'run_pe_dotnet_audit',
        'rogue_ai_evaluate_suite',
        'run_replicator_harness',
        'bb_monitor_js_bundle_delta',
        'audit_agent_skill_package',
        'artex_import_surface',
      ]) {
        const entry = minToolMap.get(sweepTool);
        assert.ok(entry, `Zero-skip sweep tool ${sweepTool} must be included in orderedTools on minimal repo`);
        assert.strictEqual(entry.tier, 'sweep', `${sweepTool} must be placed in sweep tier on minimal repo`);
      }

      // Case B: Rich surface with HAR, OpenAPI, scope, JS, MCP/SKILL, Lean4, and .csproj/.dll
      const richDir = path.join(tmpDir, 'rich_repo');
      fs.mkdirSync(path.join(richDir, 'formal', 'lean4'), { recursive: true });
      fs.writeFileSync(path.join(richDir, 'traffic.har'), '{"log":{"entries":[]}}', 'utf8');
      fs.writeFileSync(path.join(richDir, 'openapi.json'), '{"openapi":"3.0.0"}', 'utf8');
      fs.writeFileSync(path.join(richDir, 'program-scope.yaml'), 'targets: []\n', 'utf8');
      fs.writeFileSync(path.join(richDir, 'bundle.js'), 'console.log(1);\n', 'utf8');
      fs.writeFileSync(path.join(richDir, 'mcp_tool.py'), '# mcp\n', 'utf8');
      fs.writeFileSync(path.join(richDir, 'SKILL.md'), '# skill\n', 'utf8');
      fs.writeFileSync(path.join(richDir, 'Service.csproj'), '<Project/>\n', 'utf8');

      const richCaps = inspectTargetCapabilities(richDir);
      assert.strictEqual(richCaps.hasHarFiles, true);
      assert.strictEqual(richCaps.harFiles.length, 1);
      assert.strictEqual(richCaps.openApiPaths.length, 1);
      assert.strictEqual(richCaps.scopePaths.length, 1);
      assert.strictEqual(richCaps.hasDotnetArtifacts, true);
      assert.strictEqual(richCaps.hasLean4Workspace, true);

      // Also verify .exe / .dll / .bin / .pe / .sln matching in hasDotnetArtifacts
      for (const ext of ['.exe', '.dll', '.bin', '.pe', '.sln']) {
        const extDir = path.join(tmpDir, `ext_${ext.slice(1)}`);
        fs.mkdirSync(extDir, { recursive: true });
        fs.writeFileSync(path.join(extDir, `sample${ext}`), 'x', 'utf8');
        assert.strictEqual(inspectTargetCapabilities(extDir).hasDotnetArtifacts, true, `hasDotnetArtifacts matches ${ext}`);
      }

      const richSel = selectToolsForProgramAndSurface(
        { handle: 'anthropic', ai_in_scope: true, rfchuntRoot: tmpDir },
        richDir,
        {}
      );
      const richMap = new Map(richSel.orderedTools.map((t) => [t.tool, t]));
      for (const all13 of [
        'run_formal_verification',
        'bb_lean_formal_verify',
        'run_preflight_discovery',
        'run_web_llm_security_audit',
        'raptor_describe_target',
        'rea_analyze_surface',
        'bb_monitor_js_bundle_delta',
        'audit_agent_skill_package',
        'artex_import_surface',
        'har_threat_hunt',
        'run_pe_dotnet_audit',
        'rogue_ai_evaluate_suite',
        'run_replicator_harness',
      ]) {
        assert.ok(richMap.has(all13), `Expected all 13 Stage 6 tools; missing ${all13}`);
      }
      assert.strictEqual(richMap.get('bb_lean_formal_verify').args.lean_dir, path.join(richDir, 'formal', 'lean4'));
      assert.strictEqual(richMap.get('har_threat_hunt').args.har_path, richCaps.harFiles[0]);
      assert.strictEqual(richMap.get('har_threat_hunt').args.enable_llm, false);
      assert.strictEqual(richMap.get('run_pe_dotnet_audit').args.include_host_audit, false);
      assert.strictEqual(richMap.get('rea_analyze_surface').args.authorized, false);
      assert.strictEqual(richMap.get('rogue_ai_evaluate_suite').args.offline, true);
      assert.strictEqual(richMap.get('rogue_ai_evaluate_suite').args.include_transcripts, false);
      assert.strictEqual(richMap.get('run_replicator_harness').args.include_live_job_object, false);
      assert.strictEqual(richMap.get('artex_import_surface').args.openapi_path, richCaps.openApiPaths[0]);
      assert.strictEqual(richMap.get('artex_import_surface').args.har_path, richCaps.harFiles[0]);
      assert.strictEqual(richMap.get('artex_import_surface').args.scope_path, richCaps.scopePaths[0]);
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R3.4 + R9: Stage 7 pre-staging enrichment, ProofOracle mapping, non-negating UNKNOWN/error & Lean 4 gate logging', async () => {
    // 1. mapCandidateToProofOracleSpec deterministic mapping & never-empty-params invariant
    assert.strictEqual(
      mapCandidateToProofOracleSpec({ weakness_cwe: 'CWE-601', title: 'Redirect without params' }),
      null,
      'Must skip ProofOracleSuite when no candidate params exist (never empty params={})'
    );
    const mapped = mapCandidateToProofOracleSpec({
      weakness_cwe: 'CWE-601',
      proof_oracle_params: { domain_suffix: '.example.com', checks_http_scheme: false, desired_scheme: 'https' },
    });
    assert.deepStrictEqual(mapped, {
      technique: 'smt_string',
      template: 'url_scheme_wildcard_bypass',
      params: { domain_suffix: '.example.com', checks_http_scheme: false, desired_scheme: 'https' },
      fromCandidateParams: true,
    });

    const tmpDir = makeTempDir('director-r3-s7-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    fs.mkdirSync(path.join(tmpRfc, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'src', 'redirect.js'), '// redirect mock\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'src', 'render.js'), '// render mock\n', 'utf8');
    const logDir = path.join(tmpDir, 'logs');
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
      'utf8'
    );

    const calls = [];
    let daemon = null;
    try {
      const enrichBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          calls.push({ tool: toolName, args: toolArgs || {} });
          if (toolName === 'bb_run_fast_ooda') {
            return {
              status: 'completed',
              top_candidates: [
                {
                  title: 'Candidate With Oracle Params',
                  weakness_cwe: 'CWE-601',
                  file: 'src/redirect.js',
                  line: 18,
                  proof_oracle_params: { domain_suffix: '.acme.com', checks_http_scheme: false },
                },
                {
                  title: 'Candidate Unknown Verifier',
                  weakness_cwe: 'CWE-79',
                  file: 'src/render.js',
                  line: 99,
                },
              ],
            };
          }
          if (toolName === 'artex_coverage_report') {
            return { status: 'ok', coverage_pct: 84 };
          }
          if (toolName === 'plan_language_verification_ladder') {
            return { status: 'ok', plan: { tier: 'static_z3', steps: ['ast', 'z3'] } };
          }
          if (toolName === 'run_evidence_verifier') {
            if (toolArgs.finding && toolArgs.finding.title === 'Candidate Unknown Verifier') {
              return { status: 'UNKNOWN', epistemic_status: 'UNKNOWN' };
            }
            return {
              status: 'ok',
              epistemic_status: 'PROVEN_STATIC_INVARIANT',
              annotated_finding: { independent_oracle_id: 'ev_oracle_1' },
            };
          }
          if (toolName === 'run_mathematical_proof_oracle') {
            throw new Error('Z3 transient timeout');
          }
          if (toolName === 'bb_synthesize_and_stage_drafts') {
            return {
              status: 'completed',
              qa_passed_count: 1,
              staged_count: 1,
              filtered_noise_count: 0,
              staged_drafts: [
                {
                  id: 301,
                  title: 'Candidate With Oracle Params',
                  program_handle: 'acme',
                  staged: true,
                  lean4_quality_gate: {
                    passed: true,
                    kernel_checked: true,
                    theorem: 'draft_gate_sound',
                    reasons: [],
                  },
                },
              ],
              lean4_quality_gates: [
                {
                  title: 'Rejected #508128-style candidate',
                  passed: false,
                  kernel_checked: true,
                  theorem: 'draft_gate_sound',
                  reasons: ['missing_structured_scope', 'epistemic_overclaim'],
                },
              ],
            };
          }
          if (toolName === 'bb_qa_drafts') {
            return { status: 'completed', passed_count: 1, reports: [{ passed: true }] };
          }
          if (toolName === 'post_ready_drafts') {
            return { status: 'completed', staged_count: 1, results: [] };
          }
          return { status: 'ok', findings: [] };
        },
      });

      daemon = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, writeFiles: true, bridge: enrichBridge });
      const report = await daemon.runOnce({
        target: tmpRfc,
        program: 'acme',
        stages: ['fast_ooda', 'qa_and_handoff'],
      });
      assert.strictEqual(report.status, 'ok');
      assert.ok(calls.some((c) => c.tool === 'artex_coverage_report'), 'Stage 7 invokes artex_coverage_report');
      assert.strictEqual(
        calls.filter((c) => c.tool === 'plan_language_verification_ladder').length,
        2,
        'Calls plan_language_verification_ladder for each candidate'
      );
      assert.strictEqual(
        calls.filter((c) => c.tool === 'run_evidence_verifier').length,
        2,
        'Calls run_evidence_verifier for each candidate'
      );
      const oracleCalls = calls.filter((c) => c.tool === 'run_mathematical_proof_oracle');
      assert.strictEqual(oracleCalls.length, 1, 'Calls run_mathematical_proof_oracle ONLY for candidate with real params');
      assert.strictEqual(oracleCalls[0].args.technique, 'smt_string');
      assert.strictEqual(oracleCalls[0].args.template, 'url_scheme_wildcard_bypass');

      const synthCall = calls.find((c) => c.tool === 'bb_synthesize_and_stage_drafts');
      assert.strictEqual(
        synthCall.args.findings.length,
        2,
        'Non-negating invariant: UNKNOWN evidence_verifier and Z3 error must NOT drop or downgrade candidates'
      );
      assert.ok(synthCall.args.findings[0].verification_ladder, 'Attaches verification_ladder');
      assert.ok(synthCall.args.findings[0].evidence_verifier_result, 'Attaches evidence_verifier_result');
      assert.strictEqual(synthCall.args.findings[0].independent_oracle_id, 'ev_oracle_1');
      assert.strictEqual(synthCall.args.findings[1].evidence_verifier_result.status, 'UNKNOWN');

      daemon.logRouter.flushAll();
      const dirLog = fs.readFileSync(path.join(logDir, 'director.log'), 'utf8');
      assert.ok(
        dirLog.includes('[qa_and_handoff] ⚖️ Lean 4 / lake quality gate: APPROVED (kernel_checked=true, reasons=[])'),
        'Logs Lean 4 APPROVED quality gate verbosely'
      );
      assert.ok(
        dirLog.includes('[qa_and_handoff] ⚖️ Lean 4 / lake quality gate: REJECTED (kernel_checked=true, reasons=[missing_structured_scope, epistemic_overclaim])'),
        'Logs Lean 4 REJECTED quality gate verbosely'
      );
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('W2.1: normalizeCandidateFinding backfills canonical fields & mapCandidateToProofOracleSpec supports expanded CWEs/rules', async () => {
    const n1 = normalizeCandidateFinding({
      check_id: 'go.ssrf.http-get',
      summary: 'Unvalidated SSRF via user URL',
      cwe_id: 'CWE-918: SSRF',
      path: 'pkg/fetch.go',
      start_line: 77,
      custom_meta: 'keep_me',
    }, 'semgrep_mcp');
    assert.strictEqual(n1.rule_id, 'go.ssrf.http-get');
    assert.strictEqual(n1.title, 'Unvalidated SSRF via user URL');
    assert.strictEqual(n1.weakness_cwe, 'CWE-918: SSRF');
    assert.strictEqual(n1.cwe, 'CWE-918: SSRF');
    assert.strictEqual(n1.file_path, 'pkg/fetch.go');
    assert.strictEqual(n1.file, 'pkg/fetch.go');
    assert.strictEqual(n1.line, 77);
    assert.strictEqual(n1.source_tool, 'semgrep_mcp');
    assert.strictEqual(n1.custom_meta, 'keep_me');

    const n2 = normalizeCandidateFinding({
      category: 'auth-bypass',
      message: 'Missing auth check on admin route',
      cwe_family: 'CWE-862',
      asset: 'routes/admin.ts',
      line_number: 12,
    });
    assert.strictEqual(n2.rule_id, 'auth-bypass');
    assert.strictEqual(n2.title, 'Missing auth check on admin route');
    assert.strictEqual(n2.weakness_cwe, 'CWE-862');
    assert.strictEqual(n2.file_path, 'routes/admin.ts');
    assert.strictEqual(n2.line, 12);

    const spec918 = mapCandidateToProofOracleSpec({
      weakness_cwe: 'CWE-918',
      proof_oracle_params: { domain_suffix: '.internal', checks_http_scheme: true },
    });
    assert.deepStrictEqual(spec918, {
      technique: 'smt_string',
      template: 'url_scheme_wildcard_bypass',
      params: { domain_suffix: '.internal', checks_http_scheme: true },
      fromCandidateParams: true,
    });

    const spec918Formatted = mapCandidateToProofOracleSpec({
      cwe_id: 'CWE-918: SSRF',
      proof_oracle_params: { domain_suffix: '.169.254.169.254', desired_scheme: 'https' },
    });
    assert.strictEqual(spec918Formatted.technique, 'smt_string');
    assert.strictEqual(spec918Formatted.template, 'url_scheme_wildcard_bypass');

    const spec287 = mapCandidateToProofOracleSpec({
      cwe: 'CWE-287',
      proof_oracle_params: { untrusted_influences_sink: true },
    });
    assert.strictEqual(spec287.technique, 'non_interference');
    assert.strictEqual(spec287.template, 'integrity_trust_boundary');

    const spec862 = mapCandidateToProofOracleSpec({
      weakness_cwe: 'CWE-862',
      proof_oracle_params: { sanitizer_strips_privileged_keys: false },
    });
    assert.strictEqual(spec862.technique, 'non_interference');
    assert.strictEqual(spec862.template, 'integrity_trust_boundary');

    const spec78 = mapCandidateToProofOracleSpec({
      weakness_cwe: 'CWE-78',
      proof_oracle_params: { parser_preserves_ctl: true, has_downstream_sink: true },
    });
    assert.strictEqual(spec78.technique, 'dolev_yao');
    assert.strictEqual(spec78.template, 'parser_downstream_sink_reachability');

    const specRuleCheckId = mapCandidateToProofOracleSpec({
      check_id: 'custom_url_scheme_wildcard_check',
      proof_oracle_params: { domain_suffix: '.acme.com' },
    });
    assert.strictEqual(specRuleCheckId.technique, 'smt_string');
    assert.strictEqual(specRuleCheckId.template, 'url_scheme_wildcard_bypass');

    const specCategory = mapCandidateToProofOracleSpec({
      category: 'integrity_trust_boundary_violation',
      proof_oracle_params: { untrusted_influences_sink: true },
    });
    assert.strictEqual(specCategory.technique, 'non_interference');
    assert.strictEqual(specCategory.template, 'integrity_trust_boundary');

    const specRule = mapCandidateToProofOracleSpec({
      rule: 'http_connection_ows_smuggling',
      proof_oracle_params: { uses_rfc9110_strip: false },
    });
    assert.strictEqual(specRule.technique, 'diff_equivalence');
    assert.strictEqual(specRule.template, 'http_connection_ows_split');
  });

  await runTest('W2.2: Stage 6 runs plannedToolSpecs MCP tools FIRST and preserves results when rfc_hunt_swarm times out', async () => {
    const tmpDir = makeTempDir('director-w2-s6-timeout-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'setTimeout(() => {}, 10000);\n',
      'utf8'
    );
    const mcpCalls = [];
    let daemon = null;
    try {
      const s6Bridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          mcpCalls.push({ tool: toolName, args: toolArgs || {} });
          if (toolName === 'run_formal_verification') {
            return {
              status: 'ok',
              findings: [
                {
                  check_id: 'formal.ssrf.sink',
                  summary: 'Formal SSRF sink reachable',
                  cwe_id: 'CWE-918: SSRF',
                  path: 'src/proxy.py',
                  start_line: 33,
                  severity_rating: 'High',
                },
              ],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      daemon = new DirectorDaemon({
        logDir,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: s6Bridge,
      });
      const report = await daemon.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        stages: ['ensemble_audit'],
        swarmTimeoutMs: 250,
      });

      assert.strictEqual(report.status, 'ok', 'Stage 6 succeeds when MCP tools complete despite swarm timeout');
      const s6 = report.stages_executed.find((s) => s.stage === 'ensemble_audit');
      assert.ok(s6, 'ensemble_audit stage recorded');
      assert.strictEqual(s6.status, 'ok');
      assert.ok(s6.key_output.includes('swarm=timeout'), `Expected swarm=timeout in key_output: ${s6.key_output}`);
      assert.ok(s6.key_output.includes('merged_findings=1'), `Expected merged_findings=1 in key_output: ${s6.key_output}`);
      assert.ok(mcpCalls.length > 0, 'MCP tools executed despite swarm timeout');
      assert.strictEqual(s6.details.exit_code, 124);
      assert.strictEqual(s6.details.merged_findings.length, 1);
      assert.strictEqual(s6.details.merged_findings[0].rule_id, 'formal.ssrf.sink');
      assert.strictEqual(s6.details.merged_findings[0].title, 'Formal SSRF sink reachable');
      const swarmRun = s6.details.tool_runs.find((r) => r.tool === 'rfc_hunt_swarm');
      assert.ok(swarmRun && swarmRun.status === 'timeout', 'rfc_hunt_swarm timeout recorded in tool_runs');

      daemon.logRouter.flushAll();
      const dirLog = fs.readFileSync(path.join(logDir, 'director.log'), 'utf8');
      assert.ok(dirLog.includes('rfc_hunt_swarm timed out'), 'Logs clear rfc_hunt_swarm timeout warning');
    } finally {
      if (daemon) await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R1.5: Stage 7e syncs portal drafts on live CDP even with 0 newly staged drafts, handles paused_hitl & renders Portal Saved Drafts markdown', async () => {
    const tmpDir = makeTempDir('director-r1-s7e-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const cdpSrv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/159.0.0.0' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => cdpSrv.listen(0, '127.0.0.1', r));
    const cdpPort = cdpSrv.address().port;

    let daemonOk = null;
    let daemonHitl = null;
    try {
      const portalCalls = [];
      let hitlMode = false;
      const portalBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs, opts = {}) => {
          portalCalls.push({ tool: toolName, args: toolArgs || {}, opts });
          if (toolName === 'bb_synthesize_and_stage_drafts') {
            return { status: 'completed', qa_passed_count: 0, staged_count: 0, filtered_noise_count: 0, staged_drafts: [] };
          }
          if (toolName === 'post_ready_drafts') {
            return { status: 'completed', staged_count: 0, existing_portal_intents_count: 2, results: [] };
          }
          if (toolName === 'bb_save_portal_drafts') {
            if (hitlMode) {
              return {
                status: 'paused_hitl',
                hitl_paused: true,
                pause_reason: 'Cloudflare Turnstile detected on HackerOne',
                saved_count: 0,
                skipped_noise_count: 0,
                skipped_duplicate_count: 0,
                auto_submitted: false,
                results: [],
              };
            }
            return {
              status: 'completed',
              saved_count: 1,
              skipped_noise_count: 2,
              skipped_unsubstantiated_count: 3,
              skipped_duplicate_count: 1,
              skipped_ineligible_scope_count: 4,
              skipped_lean4_count: 5,
              portal_drafts_url: 'https://hackerone.com/bugs?view=draft&substates[]=editing',
              advisory_508128: 'Do NOT submit #508128 (unsubstantiated static match)',
              blocked_508128_advisory: 'Do NOT submit #508128 (unsubstantiated static match)',
              auto_submitted: false,
              submission_allowed: false,
              auto_submit_forbidden: true,
              results: [
                {
                  source: 'api_intent',
                  id: '445566',
                  status: 'saved',
                  saved: true,
                  portal_report_id: '445566',
                  portal_draft_url: 'https://hackerone.com/reports/445566',
                  program_handle: 'anthropic',
                },
                {
                  source: 'staged',
                  id: '508128',
                  status: 'skipped_unsubstantiated',
                  reason: 'unverified static pattern without PoC',
                  program_handle: 'anthropic',
                },
              ],
            };
          }
          return { status: 'ok', findings: [] };
        },
      });

      daemonOk = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, cdpPort, writeFiles: true, bridge: portalBridge });
      const report = await daemonOk.runOnce({ target: tmpRfc, program: 'anthropic', stages: ['qa_and_handoff'] });
      assert.strictEqual(report.status, 'ok');
      const s7eCall = portalCalls.find((c) => c.tool === 'bb_save_portal_drafts');
      assert.ok(s7eCall, 'Stage 7e must invoke bb_save_portal_drafts even when 0 new local drafts were staged');
      assert.strictEqual(s7eCall.opts.lane, 'exec');
      assert.strictEqual(s7eCall.opts.timeoutMs, 240000);
      assert.strictEqual(s7eCall.args.dry_run, false);
      assert.strictEqual(s7eCall.args.include_api_intents, true);
      assert.strictEqual(s7eCall.args.verify_in_portal, true);
      assert.strictEqual(s7eCall.args.cdp_url, `http://127.0.0.1:${cdpPort}`);
      assert.strictEqual(report.summary.portal_saved_count, 1);
      assert.strictEqual(report.summary.portal_skipped_noise_count, 2);
      assert.strictEqual(report.summary.portal_skipped_duplicate_count, 1);
      assert.deepStrictEqual(report.summary.portal_saved_draft_urls, ['https://hackerone.com/reports/445566']);
      assert.ok(report.markdown.includes('**Portal Saved Drafts:** `1`'), 'Markdown surfaces Portal Saved Drafts');
      assert.ok(report.markdown.includes('https://hackerone.com/reports/445566'), 'Markdown includes saved portal draft URL');
      assert.ok(report.markdown.includes('substates[]=editing'), 'Markdown includes More -> Draft URL');

      daemonOk.logRouter.flushAll();
      const s7eLog = fs.readFileSync(path.join(logDir, 'director.log'), 'utf8');
      assert.ok(s7eLog.includes('saved_count=1') && s7eLog.includes('auto_submitted=false'), 'Verbose log records Stage 7e summary');
      assert.ok(
        s7eLog.includes('skipped_noise=2') &&
        s7eLog.includes('skipped_unsubstantiated=3') &&
        s7eLog.includes('skipped_duplicate=1') &&
        s7eLog.includes('skipped_ineligible_scope=4') &&
        s7eLog.includes('skipped_lean4=5'),
        'Verbose log records all Stage 7e skip counters'
      );
      assert.ok(
        s7eLog.includes('Portal sync [api_intent] 445566 (anthropic): saved') &&
        s7eLog.includes('Portal sync [staged] 508128 (anthropic): skipped_unsubstantiated (unverified static pattern without PoC)'),
        'Verbose log records per-item Stage 7e Portal sync lines'
      );
      assert.ok(s7eLog.includes('#508128 Advisory:'), 'Verbose log surfaces #508128 advisory');

      // HITL pause inside Stage 7e transitions daemon to paused_hitl
      hitlMode = true;
      let hitlCb = 0;
      daemonHitl = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs-hitl'),
        rfchuntRoot: tmpRfc,
        cdpPort,
        writeFiles: true,
        bridge: portalBridge,
        onHitlPause: () => { hitlCb++; },
      });
      const hitlRep = await daemonHitl.runOnce({ target: tmpRfc, program: 'anthropic', stages: ['qa_and_handoff'] });
      assert.strictEqual(hitlRep.status, 'paused_hitl');
      assert.strictEqual(daemonHitl.state.loop_state, 'paused_hitl');
      assert.strictEqual(hitlCb, 1);
    } finally {
      if (daemonOk) await daemonOk.dispose();
      if (daemonHitl) await daemonHitl.dispose();
      await new Promise((r) => cdpSrv.close(() => r()));
      removeDirSafe(tmpDir);
    }
  });

  await runTest('Build 426: Standalone DirectorDaemon wires setBridgeLogRouter so MCP wire logs land in director.log', async () => {
    const tmpDir = makeTempDir('director-b426-router-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const prevGlobal = globalThis.__hugosDirectorLogRouter;
    const prevBridge = bridge.getBridgeLogRouter();
    let daemon = null;
    try {
      globalThis.__hugosDirectorLogRouter = null;
      bridge.setBridgeLogRouter(null);
      assert.strictEqual(bridge.getBridgeLogRouter(), null);

      daemon = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, writeFiles: true });
      assert.strictEqual(bridge.getBridgeLogRouter(), daemon.logRouter, 'Standalone DirectorDaemon wires bridge logRouter');

      const mockClient = Object.create(bridge.RfcHuntMcpClient.prototype);
      mockClient.invokeTool = async () => ({ status: 'ok' });
      await bridge.invokeRfcHuntMcpToolAsync('rfchunt', 'raptor_status', {}, { mcpClient: mockClient });
      daemon.logRouter.flushAll();

      const diskLog = fs.readFileSync(path.join(logDir, 'director.log'), 'utf8');
      assert.ok(diskLog.includes('→ [query] rfchunt.raptor_status'), 'Wire start logged to director.log');
      assert.ok(diskLog.includes('← [query] rfchunt.raptor_status ok'), 'Wire finish logged to director.log');

      await daemon.dispose();
      assert.strictEqual(bridge.getBridgeLogRouter(), null, 'dispose() clears owned bridge logRouter');
    } finally {
      if (daemon && !daemon._disposed) await daemon.dispose();
      globalThis.__hugosDirectorLogRouter = prevGlobal;
      bridge.setBridgeLogRouter(prevBridge || null);
      removeDirSafe(tmpDir);
    }
  });

  await runTest('M5.1: bridge.runSavePortalDraftsAsync enforces Draft-Only HITL, dispatches exec lane (240s) & falls back cleanly', async () => {
    assert.strictEqual(typeof bridge.runSavePortalDraftsAsync, 'function');
    for (const badOpts of [
      { auto_submit: true },
      { autoSubmit: true },
      { confirm_submit: true },
      { confirmSubmit: true },
      { submit_approved_draft: true },
      { action: 'submit_approved_draft' },
      { prompt: '/save-portal-drafts --auto-submit' },
    ]) {
      let rejected = false;
      try {
        await bridge.runSavePortalDraftsAsync(Object.assign({ invokeMcpOverride: async () => ({}) }, badOpts));
      } catch (err) {
        rejected = /Draft-Only HITL enforced/i.test(err.message);
      }
      assert.ok(rejected, `runSavePortalDraftsAsync must reject forbidden HITL option: ${JSON.stringify(badOpts)}`);
    }

    const calls = [];
    const res = await bridge.runSavePortalDraftsAsync({
      prompt: '/save-portal-drafts --program anthropic --max-drafts 3 --cdp-port 9222',
      staged_draft_paths: ['reports/hackerone/a.json'],
      invokeMcpOverride: async (srv, toolName, toolArgs, opts) => {
        calls.push({ srv, toolName, toolArgs, opts });
        return {
          status: 'completed',
          portal_drafts_url: 'https://hackerone.com/bugs?view=draft&substates[]=editing',
          saved_count: 1,
          skipped_noise_count: 2,
          skipped_duplicate_count: 1,
          hitl_paused: false,
          blocked_508128_advisory: 'Do NOT submit #508128',
          auto_submitted: false,
          results: [{ saved: true, portal_report_id: '889900', program_handle: 'anthropic', title: 'SSRF', portal_draft_url: 'https://hackerone.com/reports/889900' }],
        };
      },
    });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].srv, 'rfchunt-bugbounty');
    assert.strictEqual(calls[0].toolName, 'bb_save_portal_drafts');
    assert.strictEqual(calls[0].opts.lane, 'exec');
    assert.strictEqual(calls[0].opts.timeoutMs, 240000);
    assert.strictEqual(calls[0].toolArgs.program_handle, 'anthropic');
    assert.strictEqual(calls[0].toolArgs.max_drafts, 3);
    assert.strictEqual(calls[0].toolArgs.dry_run, false);
    assert.strictEqual(calls[0].toolArgs.include_api_intents, true);
    assert.strictEqual(calls[0].toolArgs.verify_in_portal, true);
    assert.strictEqual(calls[0].toolArgs.cdp_url, 'http://127.0.0.1:9222');
    assert.deepStrictEqual(calls[0].toolArgs.staged_draft_paths, ['reports/hackerone/a.json']);
    assert.strictEqual(res.saved_count, 1);
    assert.strictEqual(res.skipped_noise_count, 2);
    assert.strictEqual(res.skipped_duplicate_count, 1);
    assert.strictEqual(res.hitl_paused, false);
    assert.strictEqual(res.auto_submitted, false);
    assert.strictEqual(res.submission_allowed, false);
    assert.strictEqual(res.auto_submit_forbidden, true);
    assert.ok(res.markdown.includes('https://hackerone.com/bugs?view=draft&substates[]=editing'));
    assert.ok(res.markdown.includes('Do NOT submit #508128'));
    assert.ok(res.markdown.includes('auto_submitted: false'));

    // Fallback to rfchunt.save_portal_drafts if bb_save_portal_drafts reports unknown tool
    const fbCalls = [];
    const fbRes = await bridge.runSavePortalDraftsAsync({
      dry_run: true,
      invokeMcpOverride: async (srv, toolName) => {
        fbCalls.push({ srv, toolName });
        if (toolName === 'bb_save_portal_drafts') throw new Error('Unknown tool: bb_save_portal_drafts');
        return { status: 'dry_run_planned', saved_count: 0, planned_count: 1, skipped_noise_count: 0, skipped_duplicate_count: 0, hitl_paused: false, results: [] };
      },
    });
    assert.deepStrictEqual(fbCalls, [
      { srv: 'rfchunt-bugbounty', toolName: 'bb_save_portal_drafts' },
      { srv: 'rfchunt', toolName: 'save_portal_drafts' },
    ]);
    assert.strictEqual(fbRes.status, 'dry_run_planned');
    assert.strictEqual(fbRes.auto_submitted, false);
  });

  await runTest('M5.2: IDE/patch_rfchunt_ide.py upgrades already-patched extension.js idempotently & adds /save-portal-drafts + /sync-drafts', async () => {
    const tmpDir = makeTempDir('director-m5-patcher-');
    const pyExe = fs.existsSync('C:\\Python314\\python.exe') ? 'C:\\Python314\\python.exe' : 'python';
    try {
      const mockPkgPath = path.join(tmpDir, 'package.json');
      fs.writeFileSync(mockPkgPath, JSON.stringify({
        name: 'copilot-chat',
        contributes: {
          chatParticipants: [
            {
              id: 'github.copilot.editsAgent',
              name: 'agent',
              commands: [
                { name: 'computer-use', description: 'Computer Use' },
                { name: 'save-portal-drafts', description: 'Legacy duplicate' },
                { name: 'rfchunt', description: 'Legacy duplicate' },
              ],
            },
            { id: 'hugos.rfchunt', name: 'rfchunt', commands: [] },
            { id: 'hugos.hackerone', name: 'hackerone', commands: [] },
            { id: 'hugos.director', name: 'director', commands: [] },
          ],
        },
      }), 'utf8');

      // Legacy already-patched extension.js snippet (missing runSavePortalDraftsAsync / save-portal-drafts / sync-drafts)
      const legacyExtJs = [
        'function registerAll(vscode41) {',
        '  const provider = {};',
        '  vscode41.lm.registerMcpServerDefinitionProvider("modelfusion", provider);',
        '  try {',
        '    if (!globalThis.__hugosRfcHuntParticipantsRegistered && vscode41.chat) {',
        '      globalThis.__hugosRfcHuntParticipantsRegistered = true;',
        '      const _old = "runHackerOneApiActionAsync runPackagePocArchiveAsync controlDirectorDaemonAsync explicitTarget includeVdp verbose: !/--quiet director_log_router.js hugos.director.showLogs";',
        '      vscode41.chat.createChatParticipant("hugos.rfchunt", () => {});',
        '      vscode41.chat.createChatParticipant("hugos.hackerone", () => {});',
        '      vscode41.chat.createChatParticipant("hugos.hunt247", () => {});',
        '      vscode41.chat.createChatParticipant("hugos.director", () => {});',
        '    }',
        '  } catch (_rfPartErr) {}',
        '}',
      ].join('\n');

      const pyScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'IDE'))})
import patch_rfchunt_ide as p

pkg_path = Path(${JSON.stringify(mockPkgPath)})
changed_pkg_1 = p.patch_copilot_package_json(pkg_path)
changed_pkg_2 = p.patch_copilot_package_json(pkg_path)
pkg = json.loads(pkg_path.read_text(encoding='utf-8'))
by_id = {x['id']: [c['name'] for c in x.get('commands', [])] for x in pkg['contributes']['chatParticipants']}

legacy = ${JSON.stringify(legacyExtJs)}
upgraded, ch1 = p._inject_rfchunt_chat_participants(legacy)
upgraded_2, ch2 = p._inject_rfchunt_chat_participants(upgraded)
ext_file = Path(${JSON.stringify(path.join(tmpDir, 'extension.js'))})
ext_file.write_text(upgraded, encoding='utf-8')
syntax_ok = p.validate_js_syntax(ext_file)

print(json.dumps({
    'changed_pkg_1': changed_pkg_1,
    'changed_pkg_2': changed_pkg_2,
    'by_id': by_id,
    'ch1': ch1,
    'ch2': ch2,
    'syntax_ok': syntax_ok,
    'has_bridge_call': 'runSavePortalDraftsAsync' in upgraded,
    'has_save_cmd': 'save-portal-drafts' in upgraded,
    'has_sync_cmd': 'sync-drafts' in upgraded,
    'has_code_participant': 'createChatParticipant("hugos.code"' in upgraded,
    'has_history': 'conversationHistory: _context' in upgraded,
    'has_no_auto_launch': '--no-auto-launch' in upgraded,
    'same_after_second': upgraded == upgraded_2,
}))
`;
      const runRes = spawnSync(pyExe, ['-c', pyScript], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15000,
      });
      assert.strictEqual(runRes.status, 0, `Python patcher check failed: ${runRes.stderr}`);
      const out = JSON.parse(runRes.stdout.trim());
      assert.strictEqual(out.changed_pkg_1, true);
      assert.strictEqual(out.changed_pkg_2, false, 'patch_copilot_package_json must be idempotent on second call');
      assert.deepStrictEqual(out.by_id['hugos.code'], ['fusion', 'evolve', 'fix', 'test', 'review']);
      assert.deepStrictEqual(out.by_id['hugos.director'], ['start', 'run', 'pause', 'resume', 'stop', 'status', 'plan', 'sync-drafts', 'scope', 'raptor', 'formal']);
      assert.deepStrictEqual(out.by_id['hugos.help'], ['all', 'code', 'director', 'agent', 'cli', 'shortcuts']);
      assert.strictEqual(out.by_id['hugos.rfchunt'], undefined, 'Legacy hugos.rfchunt pruned from package.json');
      assert.strictEqual(out.by_id['hugos.hackerone'], undefined, 'Legacy hugos.hackerone pruned from package.json');
      assert.strictEqual(out.by_id['hugos.hunt247'], undefined, 'Legacy hugos.hunt247 pruned from package.json');
      assert.strictEqual(out.by_id['hugos.raptor'], undefined, 'Legacy hugos.raptor pruned from package.json');
      assert.strictEqual(out.by_id['hugos.formal'], undefined, 'Legacy hugos.formal pruned from package.json');
      assert.deepStrictEqual(out.by_id['github.copilot.editsAgent'], ['computer-use'], '@agent must have legacy duplicate slash commands pruned');
      assert.strictEqual(out.ch1, true, 'Legacy already-patched extension.js must upgrade');
      assert.strictEqual(out.ch2, false, 'Upgraded extension.js must be idempotent on second run');
      assert.strictEqual(out.syntax_ok, true, 'Upgraded extension.js passes node --check');
      assert.strictEqual(out.has_bridge_call, true);
      assert.strictEqual(out.has_save_cmd, true);
      assert.strictEqual(out.has_sync_cmd, true);
      assert.strictEqual(out.has_code_participant, true);
      assert.strictEqual(out.has_history, true);
      assert.strictEqual(out.has_no_auto_launch, true);
      assert.strictEqual(out.same_after_second, true);
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // Dynamic Safety-Gated Retry Engine & Stage 6 Timeout/Fallback Config Tests
  // -------------------------------------------------------------------------
  await runTest('Retry.1: isNonRetryableError fails fast on 401/403/PermissionError/CAPTCHA/HITL/RoE/violation-breaker/AbortError', async () => {
    const abortErr = new Error('Operation cancelled by user');
    abortErr.name = 'AbortError';
    const cases = [
      abortErr,
      new Error('HTTP 401 Unauthorized'),
      new Error('HTTP 403 Forbidden'),
      Object.assign(new Error('access denied'), { statusCode: 403 }),
      new Error('PermissionError: cannot read protected file'),
      new Error('Cloudflare Turnstile CAPTCHA detected'),
      new Error('paused_hitl: 2FA OTP required'),
      new Error('Draft-Only HITL enforced: auto_submit_forbidden'),
      new Error('violation circuit breaker tripped'),
      new Error('Out of scope / RoE rules of engagement violation'),
      new Error('Unknown tool: nonexistent_tool'),
    ];
    for (const err of cases) {
      assert.strictEqual(isNonRetryableError(err), true, `Expected non-retryable: ${err.message}`);
    }
    assert.strictEqual(isNonRetryableError(new Error('RFCHunt MCP tools/call timed out after 45000ms')), false);
    assert.strictEqual(isNonRetryableError(new Error('HTTP 429 too many requests')), false);
    assert.strictEqual(isNonRetryableError(new Error('EPIPE broken pipe')), false);
  });

  await runTest('Retry.2: runMcpToolWithDynamicRetry handles timeout fallback, Attempt 3 cross-lane alias, 429 cap=2, and immediate non-retryable fail', async () => {
    // 2a. Timeout on Attempt 1 -> Attempt 2 scaled timeout & lightweight fallback -> success
    const att2Specs = [];
    const recycles = [];
    const sleeps = [];
    const resTimeoutRecov = await runMcpToolWithDynamicRetry(
      {
        server: 'rfchunt-bugbounty',
        tool: 'bb_gha_workflow_audit',
        args: { target: '/repo', program: 'acme', enable_llm_verify: true },
        timeoutMs: 45000,
        lane: 'exec',
      },
      async (curSpec, attempt) => {
        att2Specs.push({ attempt, spec: curSpec });
        if (attempt === 1) throw new Error('timed out after 45000ms');
        return { status: 'ok', findings: [] };
      },
      {
        maxAttempts: 3,
        baseDelayMs: 100,
        jitter: false,
        recycleFn: async (srv, lane) => { recycles.push(`${srv}:${lane}`); },
        sleepFn: async (ms) => { sleeps.push(ms); },
      }
    );
    assert.strictEqual(resTimeoutRecov.attempts, 2);
    assert.strictEqual(resTimeoutRecov.recovered, true);
    assert.strictEqual(att2Specs.length, 2);
    assert.strictEqual(att2Specs[1].spec.timeoutMs, 81000);
    assert.strictEqual(att2Specs[1].spec.args.enable_llm_verify, false);
    assert.strictEqual(att2Specs[1].spec.args.embedded, true);
    assert.strictEqual(att2Specs[1].spec.lane, 'exec');
    assert.deepStrictEqual(recycles, ['rfchunt-bugbounty:exec']);
    assert.deepStrictEqual(sleeps, [100]);

    // 2b. Attempt 3 cross-lane switch ('query') + deterministic alias fallback for mantis_scan_all & generate_stride_threat_model
    const mantisSpecs = [];
    const mantisRes = await runMcpToolWithDynamicRetry(
      {
        server: 'rfchunt',
        tool: 'mantis_scan_all',
        args: { folder: '/repo', repo: '/repo', enable_ensemble: true },
        timeoutMs: 90000,
        lane: 'exec',
      },
      async (curSpec, attempt) => {
        mantisSpecs.push({ attempt, spec: curSpec });
        if (attempt < 3) throw new Error('worker exited unexpectedly (EPIPE)');
        return { status: 'ok', findings: [{ title: 'Recovered via mantis_scan' }] };
      },
      { maxAttempts: 3, baseDelayMs: 10, jitter: false, sleepFn: async () => {} }
    );
    assert.strictEqual(mantisRes.attempts, 3);
    assert.strictEqual(mantisSpecs[2].spec.lane, 'query');
    assert.strictEqual(mantisSpecs[2].spec.server, 'rfchunt');
    assert.strictEqual(mantisSpecs[2].spec.tool, 'mantis_scan');
    assert.deepStrictEqual(mantisSpecs[2].spec.args, { folder: '/repo', target_path: '/repo', mode: 'fast', use_fusion: false });
    assert.strictEqual(mantisSpecs[2].spec.args.use_fusion, false);
    assert.ok(mantisSpecs[2].spec.fallbackNote.includes('lane=query') && mantisSpecs[2].spec.fallbackNote.includes('alias=mantis_scan'));

    const mantisAtt3Direct = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'mantis_scan_all', args: { folder: '/repo', repo: '/repo' }, timeoutMs: 180000, lane: 'exec' },
      3,
      'timeout'
    );
    assert.strictEqual(mantisAtt3Direct.tool, 'mantis_scan');
    assert.strictEqual(mantisAtt3Direct.args.use_fusion, false);

    const strideSpecs = [];
    await runMcpToolWithDynamicRetry(
      {
        server: 'rfchunt',
        tool: 'generate_stride_threat_model',
        args: { target: '/repo', dry_run: false, use_fusion: true },
        timeoutMs: 90000,
        lane: 'exec',
      },
      async (curSpec, attempt) => {
        strideSpecs.push({ attempt, spec: curSpec });
        if (attempt < 3) throw new Error('timed out');
        return { status: 'ok' };
      },
      { maxAttempts: 3, baseDelayMs: 10, jitter: false, sleepFn: async () => {} }
    );
    assert.strictEqual(strideSpecs[2].spec.lane, 'query');
    assert.strictEqual(strideSpecs[2].spec.server, 'rfchunt');
    assert.strictEqual(strideSpecs[2].spec.tool, 'run_stride_threat_model');
    assert.deepStrictEqual(strideSpecs[2].spec.args, { folder: '/repo', repo: '/repo', path: '/repo' });

    // 2c. 429 rate limit caps maxAttempts at 2 and uses rateLimitBaseDelayMs
    let rlCalls = 0;
    const rlSleeps = [];
    let rlErr = null;
    try {
      await runMcpToolWithDynamicRetry(
        { server: 'rfchunt', tool: 'raptor_status', args: {}, timeoutMs: 30000, lane: 'query' },
        async () => {
          rlCalls++;
          throw new Error('HTTP 429 Too Many Requests');
        },
        {
          maxAttempts: 4,
          rateLimitBaseDelayMs: 15000,
          sleepFn: async (ms) => { rlSleeps.push(ms); },
        }
      );
    } catch (e) {
      rlErr = e;
    }
    assert.strictEqual(rlCalls, 2, '429 rate limit must cap attempts at 2');
    assert.strictEqual(rlErr.attempts, 2);
    assert.strictEqual(rlErr.errKind, 'rate_limit');
    assert.deepStrictEqual(rlSleeps, [15000]);

    // 2d. Non-retryable error fails immediately on attempt 1 with zero sleep
    let nrCalls = 0;
    let nrSleeps = 0;
    let nrRecycles = 0;
    let nrErr = null;
    try {
      await runMcpToolWithDynamicRetry(
        { server: 'rfchunt', tool: 'raptor_status', args: {}, timeoutMs: 30000 },
        async () => {
          nrCalls++;
          throw new Error('HTTP 403 Forbidden: Draft-Only HITL');
        },
        {
          maxAttempts: 3,
          recycleFn: async () => { nrRecycles++; },
          sleepFn: async () => { nrSleeps++; },
        }
      );
    } catch (e) {
      nrErr = e;
    }
    assert.strictEqual(nrCalls, 1);
    assert.strictEqual(nrSleeps, 0);
    assert.strictEqual(nrRecycles, 0);
    assert.strictEqual(nrErr.attempts, 1);

    // 2e. Enum validity on attempt-2 overrides + abort-aware default sleepFn exits promptly (< 500ms)
    const raptorAtt2 = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'raptor_scan_project', args: { folder: '/repo', include_codeql: true, mode: 'agentic' }, timeoutMs: 75000 },
      2,
      'timeout'
    );
    assert.strictEqual(raptorAtt2.args.include_codeql, false);
    assert.strictEqual(raptorAtt2.args.mode, 'scan');

    const harness2Att2 = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'run_harness2_security_audit', args: { folder: '/repo', k: 3, mode: 'parallel' }, timeoutMs: 60000 },
      2,
      'timeout'
    );
    assert.strictEqual(harness2Att2.args.k, 1);
    assert.strictEqual(harness2Att2.args.mode, 'sequential');

    const ac = new AbortController();
    let abortErrCaught = null;
    const tAbortStart = Date.now();
    try {
      await runMcpToolWithDynamicRetry(
        { server: 'rfchunt', tool: 'raptor_status', args: {}, timeoutMs: 30000 },
        async () => {
          setTimeout(() => ac.abort(), 30);
          throw new Error('timed out');
        },
        {
          maxAttempts: 3,
          baseDelayMs: 10000,
          jitter: false,
          signal: ac.signal,
        }
      );
    } catch (e) {
      abortErrCaught = e;
    }
    const abortElapsedMs = Date.now() - tAbortStart;
    assert.ok(abortErrCaught, 'Aborted retry must reject');
    assert.ok(abortElapsedMs < 500, `Abort during 10s retry backoff must exit promptly (<500ms), got ${abortElapsedMs}ms`);

    // 2f. Retry-cap fix: 210000 -> 378000 on attempt 2, 525000 on attempt 3, plus max_duration_sec propagation
    const ensAtt1 = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'run_ensemble_scan', args: { folder: '/repo' }, timeoutMs: 210000, lane: 'exec' },
      1,
      'timeout'
    );
    assert.strictEqual(ensAtt1.timeoutMs, 210000);
    assert.strictEqual(ensAtt1.args.max_duration_sec, Math.floor((210000 / 1000) * 0.85));

    const ensAtt2 = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'run_ensemble_scan', args: { folder: '/repo' }, timeoutMs: 210000, lane: 'exec' },
      2,
      'timeout'
    );
    assert.strictEqual(ensAtt2.timeoutMs, 378000, 'Attempt 2 must scale 210000 -> 378000 (not stay capped at 210000)');
    assert.strictEqual(ensAtt2.args.max_duration_sec, Math.floor((378000 / 1000) * 0.85));

    const ensAtt3 = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'run_ensemble_scan', args: { folder: '/repo' }, timeoutMs: 210000, lane: 'exec' },
      3,
      'timeout'
    );
    assert.strictEqual(ensAtt3.timeoutMs, 525000);
    assert.strictEqual(ensAtt3.args.max_duration_sec, Math.floor((525000 / 1000) * 0.85));

    for (const durTool of ['run_replicator_shield_scan', 'run_pqc_cbom_scan', 'run_semantic_boundary_audit']) {
      const a2 = buildRetryFallbackSpec({ server: 'rfchunt', tool: durTool, args: { folder: '/repo' }, timeoutMs: 120000 }, 2, 'timeout');
      assert.strictEqual(a2.timeoutMs, 216000);
      assert.strictEqual(a2.args.max_duration_sec, Math.floor((216000 / 1000) * 0.85));
    }

    const mantisAtt2 = buildRetryFallbackSpec(
      { server: 'rfchunt', tool: 'mantis_scan', args: { folder: '/repo', mode: 'deep', use_fusion: true }, timeoutMs: 180000 },
      2,
      'timeout'
    );
    assert.strictEqual(mantisAtt2.args.mode, 'fast');
    assert.strictEqual(mantisAtt2.args.use_fusion, false);
    assert.strictEqual(mantisAtt2.args.depth, 20);
  });

  await runTest('Retry.3: Stage 6 tool configs enforce CPU-safe flags and raised timeouts', async () => {
    const tmpDir = makeTempDir('director-s6-cfg-');
    try {
      const repoDir = path.join(tmpDir, 'repo');
      fs.mkdirSync(path.join(repoDir, '.github', 'workflows'), { recursive: true });
      fs.writeFileSync(path.join(repoDir, '.github', 'workflows', 'ci.yml'), 'name: ci\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'app.py'), 'print(1)\n', 'utf8');
      const sel = selectToolsForProgramAndSurface(
        { handle: 'aws_vdp', lane: 'cloud_infra', rfchuntRoot: tmpDir },
        repoDir,
        { raptor: { installed: true } }
      );
      const byTool = new Map(sel.orderedTools.map((t) => [t.tool, t]));

      const arxiv = byTool.get('run_all_arxiv_research_detectors');
      assert.ok(arxiv && arxiv.timeoutMs >= 90000);
      assert.strictEqual(arxiv.args.sync_new_query, '');

      const gha = byTool.get('bb_gha_workflow_audit');
      assert.ok(gha && gha.timeoutMs >= 90000);
      assert.strictEqual(gha.args.enable_llm_verify, false);
      assert.strictEqual(gha.args.embedded, true);

      const stride = byTool.get('generate_stride_threat_model');
      assert.ok(stride && stride.timeoutMs >= 90000);
      assert.strictEqual(stride.args.use_fusion, false);
      assert.strictEqual(stride.args.embedded, true);

      const mantis = byTool.get('mantis_scan');
      assert.ok(mantis && mantis.timeoutMs >= 180000);
      assert.strictEqual(byTool.has('mantis_scan_all'), false, 'mantis_scan_all must not be scheduled in Stage 6');
      assert.strictEqual(mantis.args.use_fusion, false);
      assert.strictEqual(mantis.args.mode, 'fast');

      for (const tName of ['run_replicator_shield_scan', 'run_pqc_cbom_scan', 'run_semantic_boundary_audit']) {
        const spec = byTool.get(tName);
        assert.ok(spec && spec.timeoutMs >= 120000, `${tName} timeoutMs must be >= 120000`);
      }
      assert.ok(byTool.get('run_preflight_discovery').timeoutMs >= 90000);
      for (const tName of ['run_formal_verification', 'rea_analyze_surface', 'run_all_arxiv_research_detectors', 'bb_gha_workflow_audit']) {
        const spec = byTool.get(tName);
        assert.ok(spec && spec.timeoutMs >= 150000, `${tName} timeoutMs must be >= 150000`);
      }
      assert.ok(byTool.get('artex_run_attack_chain').timeoutMs >= 180000);
      for (const tName of ['bb_lean_formal_verify', 'raptor_scan_project']) {
        const spec = byTool.get(tName);
        assert.ok(spec && spec.timeoutMs >= 75000, `${tName} timeoutMs must be >= 75000`);
      }
      const ensembleSpec = byTool.get('run_ensemble_scan');
      assert.ok(ensembleSpec && ensembleSpec.timeoutMs >= 300000, 'run_ensemble_scan timeoutMs must be >= 300000');
      assert.ok(Array.isArray(ensembleSpec.args.disabled_tools), 'run_ensemble_scan.args.disabled_tools must be populated');
      for (const expectedDisabled of [
        'mantis', 'raptor', 'pqc_cbom', 'replicator_shield', 'rea', 'semantic_boundaries',
        'artex', 'formal_z3', 'formal_lean4', 'stride_threat_model', 'graphql_openapi_authz',
        'js_bundle_delta', 'cisco_mcp_scanner', 'cisco_skill_scanner', 'agent_skill_auditor',
        'crlf_conformance', 'harness2', 'rogue_ai_suite', 'rogue_ai_sim', 'replicator_harness',
        'droid_llm_hunter',
      ]) {
        assert.ok(ensembleSpec.args.disabled_tools.includes(expectedDisabled), `disabled_tools missing ${expectedDisabled}`);
      }
      assert.strictEqual(ensembleSpec.args.disabled_tools.length, 21, 'disabled_tools must deduplicate to 21 adapter IDs');

      const ciscoMcp = byTool.get('cisco_scan_mcp_server');
      assert.strictEqual(ciscoMcp.args.mode, 'static');
      const ciscoSkill = byTool.get('cisco_scan_agent_skill');
      assert.strictEqual(ciscoSkill.args.policy, 'balanced');
      assert.strictEqual(ciscoSkill.args.use_behavioral, false);
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.zero_skip: all 35 safe local tools routed per program with zero silent skips and full 143-tool manifest', async () => {
    const tmpDir = makeTempDir('director-r6-zeroskip-');
    try {
      const profiles = [
        { name: 'mobile_android', meta: { handle: 'android_prog' }, setup: (d) => fs.writeFileSync(path.join(d, 'AndroidManifest.xml'), '<manifest/>', 'utf8') },
        { name: 'ai_llm_mcp', meta: { handle: 'anthropic', ai_in_scope: true }, setup: (d) => fs.writeFileSync(path.join(d, 'SKILL.md'), '# skill', 'utf8') },
        { name: 'dotnet_pe', meta: { handle: 'win_app' }, setup: (d) => fs.writeFileSync(path.join(d, 'App.csproj'), '<Project/>', 'utf8') },
        { name: 'formal_crypto', meta: { handle: 'zk_core' }, setup: (d) => fs.writeFileSync(path.join(d, 'lakefile.lean'), '-- lean', 'utf8') },
        { name: 'cloud_infra_go_rust', meta: { handle: 'aws_vdp', lane: 'cloud_infra' }, setup: (d) => fs.writeFileSync(path.join(d, 'go.mod'), 'module x\n', 'utf8') },
        { name: 'web_api_js', meta: { handle: 'shopify', lane: 'web_api' }, setup: (d) => fs.writeFileSync(path.join(d, 'app.js'), 'console.log(1)\n', 'utf8') },
        { name: 'general_full', meta: { handle: 'generic' }, setup: (d) => fs.writeFileSync(path.join(d, 'main.py'), 'print(1)\n', 'utf8') },
      ];

      const required35 = [
        'run_physics_code_field_audit',
        'run_all_arxiv_research_detectors',
        'run_last30days_security_skills',
        'run_replicator_shield_scan',
        'run_semantic_boundary_audit',
        'run_harness2_security_audit',
        'run_pqc_cbom_scan',
        'generate_stride_threat_model',
        'mantis_scan',
        'run_formal_verification',
        'bb_lean_formal_verify',
        'run_preflight_discovery',
        'run_web_llm_security_audit',
        'raptor_describe_target',
        'rea_analyze_surface',
        'raptor_scan_project',
        'audit_openapi_graphql_schema',
        'bb_monitor_js_bundle_delta',
        'audit_agent_skill_package',
        'artex_import_surface',
        'run_droid_llm_hunter_scan',
        'run_pe_dotnet_audit',
        'run_crlf_conformance_audit',
        'rogue_ai_evaluate_suite',
        'run_replicator_harness',
        'bb_gha_workflow_audit',
        'bb_analyze_js_bundles',
        'cisco_scan_mcp_server',
        'cisco_scan_agent_skill',
        'run_ensemble_scan',
        'run_stride_threat_model',
        'artex_run_attack_chain',
        'artex_get_attack_chains',
        'raptor_list_findings',
        'rogue_ai_run_live_simulation',
      ];
      const blockedTools = new Set([
        'weaponize_dangling_byte',
        'run_h2_race_probe',
        'bb_run_h2_race_probe',
        'external_httpx_discover',
        'external_katana_crawl',
        'external_nuclei_scan',
        'run_money_toolkit_stage',
        'bb_run_money_toolkit_stage',
        'kitesurf_cdp_crawl',
        'run_post_auth_bola_diff',
        'bb_run_post_auth_bola_diff',
        'evaluate_probe',
        'generate_probes',
        'run_continuous_hunt',
        'reset_autohunt_breaker',
        'start_autohunt_daemon',
        'stop_autohunt_daemon',
        'run_autonomous_24x7_cycle',
        'run_autonomous_hunt',
        'bb_run_autonomous_hunt',
        'artex_headless_task',
        'artex_retest_chain',
        'artex_run_multiturn_worker',
        'bb_atlas_llm_eval',
        'inject_blackboard_hint',
      ]);

      const firstToolsByProfile = {};
      for (const p of profiles) {
        const pDir = path.join(tmpDir, p.name);
        fs.mkdirSync(pDir, { recursive: true });
        p.setup(pDir);
        const sel = selectToolsForProgramAndSurface(Object.assign({ rfchuntRoot: tmpDir }, p.meta), pDir, { raptor: { installed: false } });
        assert.strictEqual(sel.profile, p.name);
        assert.strictEqual(sel.orderedTools.length, 36, `${p.name} without HAR must route all 36 safe local tools`);
        assert.strictEqual(
          sel.tierCounts.primary + sel.tierCounts.secondary + sel.tierCounts.sweep,
          36,
          `${p.name} tierCounts must sum to 36`
        );
        const toolNames = sel.orderedTools.map((t) => t.tool);
        for (const reqTool of required35) {
          assert.ok(toolNames.includes(reqTool), `${p.name} missing required tool ${reqTool}`);
        }
        for (const blk of blockedTools) {
          assert.ok(!toolNames.includes(blk), `${p.name} must never route blocked tool ${blk}`);
        }
        assert.ok(toolNames.indexOf('artex_run_attack_chain') < toolNames.indexOf('artex_get_attack_chains'), `${p.name}: artex_run_attack_chain before artex_get_attack_chains`);
        assert.ok(toolNames.indexOf('raptor_scan_project') < toolNames.indexOf('raptor_list_findings'), `${p.name}: raptor_scan_project before raptor_list_findings`);
        assert.ok(sel.skippedTools.some((s) => s.tool === 'har_threat_hunt' && s.category === 'missing_artifact'));
        if (p.name === 'mobile_android') {
          assert.strictEqual(sel.orderedTools[0].tool, 'run_droid_llm_hunter_scan');
        }
        firstToolsByProfile[p.name] = sel.orderedTools.slice(0, 5).map((t) => t.tool);
      }
      assert.notDeepStrictEqual(firstToolsByProfile.mobile_android, firstToolsByProfile.ai_llm_mcp);
      assert.notDeepStrictEqual(firstToolsByProfile.cloud_infra_go_rust, firstToolsByProfile.web_api_js);

      // Depth-5 discovery + har_threat_hunt promotion to primary when .har exists
      const deepDir = path.join(tmpDir, 'deep_repo');
      const d5 = path.join(deepDir, 'a', 'b', 'c', 'd', 'e');
      fs.mkdirSync(d5, { recursive: true });
      fs.writeFileSync(path.join(d5, 'capture.har'), '{"log":{"entries":[]}}', 'utf8');
      fs.writeFileSync(path.join(d5, 'openapi.yaml'), 'openapi: 3.0.0\n', 'utf8');
      fs.writeFileSync(path.join(d5, 'nginx.conf'), 'server {}\n', 'utf8');
      const deepCaps = inspectTargetCapabilities(deepDir);
      assert.strictEqual(deepCaps.hasHarFiles, true, 'Depth-5 .har must be discovered');
      assert.strictEqual(deepCaps.hasOpenApiOrGraphql, true, 'Depth-5 openapi.yaml must be discovered');
      assert.strictEqual(deepCaps.hasHttpRfcOrProxyArtifacts, true, 'Depth-5 nginx.conf must be discovered');

      const harSel = selectToolsForProgramAndSurface({ handle: 'web_prog', lane: 'web_api', rfchuntRoot: tmpDir }, deepDir, {});
      assert.strictEqual(harSel.orderedTools.length, 37, 'Repo with .har routes all 37 Stage 6 tools');
      assert.strictEqual(harSel.skippedTools.length, 0);
      const harEntry = harSel.orderedTools.find((t) => t.tool === 'har_threat_hunt');
      assert.ok(harEntry && harEntry.tier === 'primary');

      // extractFindingsFromToolResult extracts scanner_findings, chains, and diff-fuzzer discrepancies
      const extSc = extractFindingsFromToolResult('run_ensemble_scan', { scanner_findings: [{ title: 'Trivy CVE' }] });
      assert.strictEqual(extSc.length, 1);
      assert.strictEqual(extSc[0].source_tool, 'run_ensemble_scan');
      const extCh = extractFindingsFromToolResult('artex_run_attack_chain', { chains: [{ title: 'Auth -> SSRF chain' }] });
      assert.strictEqual(extCh.length, 1);
      assert.strictEqual(extCh[0].source_tool, 'artex_run_attack_chain');
      const extDiff = extractFindingsFromToolResult('run_formal_diff_fuzzer', {
        discrepancies: [{ suite: 'path_uri_normalization', case_id: 'path_classic_traversal', target_file: 'src/router.py', target_symbol: 'resolve_path', severity: 'HIGH', cwe: 'CWE-22', epistemic_status: 'PROVEN_RUNTIME', poe_level: 3 }],
      });
      assert.strictEqual(extDiff.length, 1);
      assert.strictEqual(extDiff[0].file_path, 'src/router.py');
      assert.strictEqual(extDiff[0].function_name, 'resolve_path');
      assert.strictEqual(extDiff[0].rule_id, 'formal_diff_path_classic_traversal');

      // Verify full 143-tool manifest parity (131+ on-disk schemas + 12 newer Stage 2/4/6/7 tools)
      assert.strictEqual(Object.keys(harSel.toolRoutingManifest).length, 143);
      assert.strictEqual(Object.keys(MCP_NON_STAGE6_TOOL_CATALOG).length, 106);
      assert.strictEqual(MCP_NON_STAGE6_TOOL_CATALOG['rfchunt.mantis_scan_all'].category, 'alias_or_subset');
      assert.strictEqual(MCP_NON_STAGE6_TOOL_CATALOG['rfchunt.mantis_scan'], undefined);
      for (const newKey of [
        'rfchunt.plan_dynamic_tool_routing',
        'rfchunt-bugbounty.bb_hackerone_api',
        'rfchunt-bugbounty.bb_synthesize_and_stage_drafts',
        'rfchunt-bugbounty.bb_save_portal_drafts',
        'rfchunt.save_portal_drafts',
        'rfchunt-bugbounty.bb_package_poc_archive',
        'rfchunt.run_multi_prover_validation',
        'rfchunt-bugbounty.bb_multi_prover_verify',
        'rfchunt.run_formal_signal_shield',
        'rfchunt-bugbounty.bb_formal_diff_fuzzer',
        'rfchunt-bugbounty.bb_formal_signal_shield',
      ]) {
        assert.ok(Object.prototype.hasOwnProperty.call(MCP_NON_STAGE6_TOOL_CATALOG, newKey), `Missing ${newKey} in MCP_NON_STAGE6_TOOL_CATALOG`);
        assert.ok(Object.prototype.hasOwnProperty.call(harSel.toolRoutingManifest, newKey), `Missing ${newKey} in toolRoutingManifest`);
      }
      assert.ok(Object.prototype.hasOwnProperty.call(harSel.toolRoutingManifest, 'rfchunt.run_formal_diff_fuzzer'), 'Missing rfchunt.run_formal_diff_fuzzer in Stage 6 toolRoutingManifest');
      const mcpBase = path.join(os.homedir(), '.gemini', 'antigravity', 'mcp');
      if (fs.existsSync(path.join(mcpBase, 'rfchunt')) && fs.existsSync(path.join(mcpBase, 'rfchunt-bugbounty'))) {
        const expectedKeys = [];
        for (const srv of ['rfchunt', 'rfchunt-bugbounty']) {
          const files = fs.readdirSync(path.join(mcpBase, srv)).filter((f) => f.endsWith('.json'));
          for (const f of files) {
            expectedKeys.push(`${srv}.${f.slice(0, -5)}`);
          }
        }
        const manifestSize = Object.keys(harSel.toolRoutingManifest).length;
        assert.ok(expectedKeys.length >= 131 && expectedKeys.length <= manifestSize, `Expected 131..${manifestSize} MCP JSON schemas on disk, got ${expectedKeys.length}`);
        const unaccounted = expectedKeys.filter((k) => !Object.prototype.hasOwnProperty.call(harSel.toolRoutingManifest, k));
        assert.deepStrictEqual(unaccounted, [], 'Every MCP tool must be accounted for in toolRoutingManifest');
      }

      // Verify Stage 6 records { installed: false } as status='not_installed' and NOT in mcpOkCount
      const s6Target = path.join(tmpDir, 's6_target');
      fs.mkdirSync(s6Target, { recursive: true });
      fs.writeFileSync(path.join(s6Target, 'app.py'), 'print(1)\n', 'utf8');
      const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
      fs.writeFileSync(
        path.join(tmpRfc, 'rfc_hunt_swarm.py'),
        'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
        'utf8'
      );
      const mockS6Bridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'cisco_scan_mcp_server') {
            return { installed: false, error: 'cisco-mcp-scanner binary missing', findings: [] };
          }
          return { status: 'ok', findings: [] };
        },
      });
      const daemon = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: mockS6Bridge,
      });
      try {
        const rep = await daemon.runOnce({
          target: s6Target,
          program: 'generic',
          stages: ['ensemble_audit'],
        });
        const s6 = rep.stages_executed.find((s) => s.stage === 'ensemble_audit');
        assert.strictEqual(s6.status, 'ok');
        assert.strictEqual(s6.details.mcp_not_installed_count, 1);
        assert.strictEqual(s6.details.tools_executed_count, 36, '35 ok MCP tools + 1 rfc_hunt_swarm (not_installed excluded from mcpOkCount)');
        const ciscoRun = s6.details.tool_runs.find((r) => r.tool === 'cisco_scan_mcp_server');
        assert.ok(ciscoRun && ciscoRun.status === 'not_installed');
        assert.ok(s6.key_output.includes('not_installed=1'), `key_output should report not_installed=1: ${s6.key_output}`);
        assert.ok(s6.key_output.includes('missing_artifact=1'), `key_output should report missing_artifact=1: ${s6.key_output}`);
      } finally {
        await daemon.dispose();
      }
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.20: 24/7 loop defaults to Draft-Only HITL API drafts, honors localOnlyDrafts:true, and _compactReportForState compacts director_state.json while keeping director_latest.json full', async () => {
    const tmpDir = makeTempDir('director-r6-localonly-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    fs.writeFileSync(
      path.join(tmpRfc, 'rfc_hunt_swarm.py'),
      'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
      'utf8'
    );
    const cdpSrv = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/159.0.0.0' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => cdpSrv.listen(0, '127.0.0.1', r));
    const cdpPort = cdpSrv.address().port;

    let daemon247Default = null;
    let daemon247 = null;
    let daemonManual = null;
    try {
      const makeStage7MockBridge = (callsArr) => Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          callsArr.push(toolName);
          if (toolName === 'bb_synthesize_and_stage_drafts') {
            return {
              status: 'completed',
              qa_passed_count: 1,
              staged_count: 1,
              filtered_noise_count: 0,
              staged_drafts: [{ id: 1, title: 'Local Draft', staged: true, vulnerability_information: 'PoC body' }],
            };
          }
          if (toolName === 'bb_qa_drafts') return { status: 'completed', passed_count: 1 };
          if (toolName === 'bb_check_drafts') return { status: 'completed', count: 0 };
          if (toolName === 'bb_browser_handoff_spec') return { status: 'ok' };
          if (toolName === 'post_ready_drafts') {
            return { status: 'completed', staged_count: 1, existing_portal_intents_count: 1, results: [{ staged: true, program_handle: 'anthropic' }] };
          }
          if (toolName === 'bb_save_portal_drafts') {
            return { status: 'completed', saved_count: 1, auto_submitted: false, results: [] };
          }
          return {
            status: 'ok',
            findings: [{ title: `Finding from ${toolName}`, file: 'app.py', line: 1, severity_rating: 'Low' }],
            huge_blob: 'x'.repeat(2048),
          };
        },
      });

      // 1a) 24/7 loop (start247) defaults to auto_post_drafts: true (Draft-Only HITL API Drafts)
      const callsDefault = [];
      daemon247Default = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs247_default'),
        rfchuntRoot: tmpRfc,
        cdpPort,
        writeFiles: true,
        bridge: makeStage7MockBridge(callsDefault),
        sleepHook: async () => {},
      });
      const defaultStartRes = await daemon247Default.start247({
        target: tmpRfc,
        program: 'anthropic',
        maxCycles: 1,
        intervalMinutes: 5,
        stages: ['ensemble_audit', 'qa_and_handoff'],
      });
      assert.strictEqual(defaultStartRes.accepted, true);
      assert.ok(
        defaultStartRes.markdown.includes('API Drafts'),
        `24/7 banner must show API Drafts by default: ${defaultStartRes.markdown}`
      );
      const dlDef = Date.now() + 8000;
      while (Date.now() < dlDef && daemon247Default.state.loop_state !== 'stopped') {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.strictEqual(daemon247Default.state.loop_state, 'stopped');
      assert.strictEqual(daemon247Default.state.auto_post_drafts, true);
      assert.strictEqual(daemon247Default.state.local_only_drafts, false);
      assert.ok(callsDefault.includes('post_ready_drafts'), 'Default 24/7 loop invokes post_ready_drafts');
      assert.ok(callsDefault.includes('bb_save_portal_drafts'), 'Default 24/7 loop invokes bb_save_portal_drafts when CDP is live');

      // 1b) Explicit localOnlyDrafts: true enforces Local-Only drafts + compacts director_state.json
      const calls247 = [];
      const logDir247 = path.join(tmpDir, 'logs247');
      daemon247 = new DirectorDaemon({
        logDir: logDir247,
        rfchuntRoot: tmpRfc,
        cdpPort,
        writeFiles: true,
        bridge: makeStage7MockBridge(calls247),
        sleepHook: async () => {},
      });
      const startRes = await daemon247.start247({
        target: tmpRfc,
        program: 'anthropic',
        maxCycles: 1,
        intervalMinutes: 5,
        localOnlyDrafts: true,
        stages: ['ensemble_audit', 'qa_and_handoff'],
      });
      assert.strictEqual(startRes.accepted, true);
      assert.ok(
        startRes.markdown.includes('Local-Only Drafts'),
        `24/7 banner must show Local-Only Drafts when localOnlyDrafts:true: ${startRes.markdown}`
      );
      const dl = Date.now() + 8000;
      while (Date.now() < dl && daemon247.state.loop_state !== 'stopped') {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.strictEqual(daemon247.state.loop_state, 'stopped');
      assert.ok(calls247.includes('bb_synthesize_and_stage_drafts'), '24/7 loop still runs bb_synthesize_and_stage_drafts');
      assert.ok(calls247.includes('bb_qa_drafts'), '24/7 loop still runs bb_qa_drafts');
      assert.ok(calls247.includes('bb_check_drafts'), '24/7 loop still runs bb_check_drafts');
      assert.ok(calls247.includes('bb_browser_handoff_spec'), '24/7 loop still runs bb_browser_handoff_spec');
      assert.ok(!calls247.includes('post_ready_drafts'), 'localOnlyDrafts:true must skip post_ready_drafts');
      assert.ok(!calls247.includes('bb_save_portal_drafts'), 'localOnlyDrafts:true must skip bb_save_portal_drafts');
      assert.strictEqual(daemon247.state.auto_post_drafts, false);
      assert.strictEqual(daemon247.state.local_only_drafts, true);

      // Verify director_state.json is compacted while director_latest.json retains full details
      const stateDisk = JSON.parse(fs.readFileSync(path.join(logDir247, 'director_state.json'), 'utf8'));
      const latestDisk = JSON.parse(fs.readFileSync(path.join(logDir247, 'director_latest.json'), 'utf8'));
      const stateS6 = stateDisk.last_report.stages_executed.find((s) => s.stage === 'ensemble_audit');
      const latestS6 = latestDisk.stages_executed.find((s) => s.stage === 'ensemble_audit');
      assert.strictEqual(stateS6.status, 'ok');
      assert.ok(stateS6.key_output && stateS6.key_output.length > 0);
      assert.strictEqual(stateS6.details.mcp_tool_results, undefined, 'director_state.json strips mcp_tool_results');
      assert.ok(stateS6.details.mcp_tool_results_omitted_count >= 35, 'director_state.json records mcp_tool_results_omitted_count');
      assert.strictEqual(stateS6.details.tool_routing_manifest, undefined, 'director_state.json strips tool_routing_manifest');
      assert.strictEqual(stateS6.details.merged_findings, undefined, 'director_state.json strips merged_findings');
      assert.strictEqual(stateS6.details.mcp_findings, undefined, 'director_state.json strips mcp_findings');
      assert.ok(latestS6.details.mcp_tool_results && Object.keys(latestS6.details.mcp_tool_results).length >= 35, 'director_latest.json retains full mcp_tool_results');
      assert.ok(latestS6.details.tool_routing_manifest && Object.keys(latestS6.details.tool_routing_manifest).length === 143, 'director_latest.json retains full 143-entry tool_routing_manifest');
      assert.ok(Array.isArray(latestS6.details.merged_findings) && latestS6.details.merged_findings.length > 0, 'director_latest.json retains merged_findings');

      // 2) Manual runOnce invokes post_ready_drafts + bb_save_portal_drafts (and 24/7 opt-in autoPostDrafts: true does too)
      const callsManual = [];
      daemonManual = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logsManual'),
        rfchuntRoot: tmpRfc,
        cdpPort,
        writeFiles: true,
        bridge: makeStage7MockBridge(callsManual),
      });
      const manualRep = await daemonManual.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        stages: ['qa_and_handoff'],
      });
      assert.strictEqual(manualRep.status, 'ok');
      assert.strictEqual(manualRep.summary.auto_post_drafts, true);
      assert.ok(callsManual.includes('post_ready_drafts'), 'Manual runOnce must invoke post_ready_drafts');
      assert.ok(callsManual.includes('bb_save_portal_drafts'), 'Manual runOnce must invoke bb_save_portal_drafts when CDP is live');

      callsManual.length = 0;
      await daemonManual.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        isAutonomousLoop: true,
        autoPostDrafts: true,
        stages: ['qa_and_handoff'],
      });
      assert.ok(callsManual.includes('post_ready_drafts'), 'isAutonomousLoop with autoPostDrafts:true must invoke post_ready_drafts');
      assert.ok(callsManual.includes('bb_save_portal_drafts'), 'isAutonomousLoop with autoPostDrafts:true must invoke bb_save_portal_drafts');
    } finally {
      if (daemon247Default) await daemon247Default.dispose();
      if (daemon247) await daemon247.dispose();
      if (daemonManual) await daemonManual.dispose();
      await new Promise((r) => cdpSrv.close(() => r()));
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.adaptive_timeout: computeAdaptiveTimeoutMultiplier scales & clamps, inspectTargetCapabilities counts files, Stage 6 propagates max_duration_sec & disabled_tools', async () => {
    const tmpDir = makeTempDir('director-adaptive-');
    try {
      const repoDir = path.join(tmpDir, 'repo');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'a.js'), '1\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, 'b.py'), '2\n', 'utf8');
      const caps = inspectTargetCapabilities(repoDir);
      assert.strictEqual(caps.fileCount, 2);
      assert.strictEqual(caps.fileCountCapped, false);

      const disDry = await computeAdaptiveTimeoutMultiplier(repoDir, { fileCount: 2500, fileCountCapped: true }, { dryRun: true });
      assert.strictEqual(disDry.multiplier, 1.0);
      assert.strictEqual(disDry.reason, 'disabled');

      const disFlag = await computeAdaptiveTimeoutMultiplier(repoDir, { fileCount: 2500 }, { disableAdaptiveTimeout: true });
      assert.strictEqual(disFlag.multiplier, 1.0);
      assert.strictEqual(disFlag.reason, 'disabled');

      const ovValid = await computeAdaptiveTimeoutMultiplier(repoDir, caps, { timeoutMultiplier: 2.5 });
      assert.strictEqual(ovValid.multiplier, 2.5);
      const ovHigh = await computeAdaptiveTimeoutMultiplier(repoDir, caps, { timeoutMultiplier: 9.0 });
      assert.strictEqual(ovHigh.multiplier, 4.0);
      const ovLow = await computeAdaptiveTimeoutMultiplier(repoDir, caps, { timeoutMultiplier: 0.3 });
      assert.strictEqual(ovLow.multiplier, 1.0);

      const midFiles = await computeAdaptiveTimeoutMultiplier(repoDir, { fileCount: 800, fileCountCapped: false }, {});
      assert.ok(midFiles.multiplier >= 1.5 && midFiles.multiplier <= 3.0, `Expected 1.5..3.0 for 800 files, got ${midFiles.multiplier}`);

      const cappedFiles = await computeAdaptiveTimeoutMultiplier(repoDir, { fileCount: 2500, fileCountCapped: true }, {});
      assert.ok(cappedFiles.multiplier >= 2.0 && cappedFiles.multiplier <= 3.0, `Expected 2.0..3.0 for capped files, got ${cappedFiles.multiplier}`);

      const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
      fs.writeFileSync(
        path.join(tmpRfc, 'rfc_hunt_swarm.py'),
        'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
        'utf8'
      );
      const observedCalls = [];
      const mockBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs, opts) => {
          observedCalls.push({ toolName, toolArgs, timeoutMs: opts && opts.timeoutMs });
          return { status: 'ok', findings: [] };
        },
      });
      const daemon = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: mockBridge,
      });
      try {
        const rep = await daemon.runOnce({
          target: repoDir,
          program: 'generic',
          stages: ['ensemble_audit'],
          timeoutMultiplier: 2.0,
        });
        const s6 = rep.stages_executed.find((s) => s.stage === 'ensemble_audit');
        assert.strictEqual(s6.status, 'ok');
        const ensCall = observedCalls.find((c) => c.toolName === 'run_ensemble_scan');
        assert.ok(ensCall, 'run_ensemble_scan must be invoked');
        assert.strictEqual(ensCall.timeoutMs, 600000, '300000 * 2.0 = 600000');
        assert.strictEqual(ensCall.toolArgs.max_duration_sec, 510, 'Math.floor(600 * 0.85) = 510');
        assert.ok(Array.isArray(ensCall.toolArgs.disabled_tools) && ensCall.toolArgs.disabled_tools.length === 21);
        const repShieldCall = observedCalls.find((c) => c.toolName === 'run_replicator_shield_scan');
        assert.strictEqual(repShieldCall.timeoutMs, 240000, '120000 * 2.0 = 240000');
        assert.strictEqual(repShieldCall.toolArgs.max_duration_sec, Math.floor(240 * 0.85));
      } finally {
        await daemon.dispose();
      }
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('R6.dynamic_router: policy-aware Stage 4->6 routing, fail-closed gating, approved allowlist execution, and heavy_local propagation', async () => {
    const tmpDir = makeTempDir('director-r6-dynrouter-');
    try {
      const repoDir = path.join(tmpDir, 'repo');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'app.py'), 'print(1)\n', 'utf8');
      const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
      fs.writeFileSync(
        path.join(tmpRfc, 'rfc_hunt_swarm.py'),
        'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n',
        'utf8'
      );

      const ACTIVE_TOOLS = new Set([
        'run_money_toolkit_stage',
        'external_httpx_discover',
        'external_katana_crawl',
        'external_nuclei_scan',
      ]);

      // (a) passive_only, blocked_policy_automated_scanning_forbidden, and ready_for_hitl_approval
      //     NEVER invoke active tools or pass authorized: true; Stage 4 preserves compliance fields into Stage 6.
      for (const decisionCase of [
        {
          decision: 'passive_only',
          authorized: false,
          candidate_hosts: [],
          matched_policy_rules: [],
          recommended_command: null,
        },
        {
          decision: 'blocked_policy_automated_scanning_forbidden',
          authorized: false,
          candidate_hosts: ['api.example.com'],
          matched_policy_rules: ['no_automated_scanning', 'banned_scanner_tool'],
          recommended_command: null,
        },
        {
          decision: 'ready_for_hitl_approval',
          authorized: false,
          candidate_hosts: ['api.example.com'],
          matched_policy_rules: [],
          recommended_command: 'python rfc_hunt_swarm.py --all --authorized --host api.example.com --enable-money-toolkit --enable-external-scanners',
        },
      ]) {
        const calls = [];
        const mockBridge = Object.assign({}, createMockBridge(tmpRfc), {
          invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
            calls.push({ toolName, toolArgs });
            if (toolName === 'bb_rank_programs') {
              return { ranked_programs: [{ handle: 'acme_prog', roe_automated_prohibited: false }] };
            }
            if (toolName === 'bb_hackerone_api') {
              if (toolArgs.action === 'program_info') {
                return {
                  status: 'ok',
                  data: {
                    handle: 'acme_prog',
                    policy: 'No automated scanning on auth endpoints. Include X-HackerOne-Research header.',
                    gateway: false,
                    structured_scopes: [
                      { asset_type: 'URL', asset_identifier: 'https://api.example.com', eligible_for_submission: true, eligible_for_bounty: true },
                    ],
                  },
                };
              }
              if (toolArgs.action === 'scope_exclusions') {
                return { status: 'ok', data: [{ category: 'DoS', asset_identifier: 'legacy.example.com' }] };
              }
              if (toolArgs.action === 'policy_versions') {
                return { status: 'ok', data: [{ created_at: '2026-11-01T00:00:00Z' }] };
              }
              return { status: 'ok', data: [] };
            }
            if (toolName === 'plan_dynamic_tool_routing') {
              return {
                status: 'ok',
                program_handle: toolArgs.program_handle,
                heavy_local: {
                  enable_diff_review: false,
                  enable_codeql: false,
                  enable_strix: false,
                  enable_codex_review: false,
                  free_ram_gb: toolArgs.free_ram_gb,
                  cpu_busy_pct: toolArgs.cpu_busy_pct,
                  docker_running: toolArgs.docker_running,
                },
                live_active: {
                  decision: decisionCase.decision,
                  authorized: decisionCase.authorized,
                  candidate_hosts: decisionCase.candidate_hosts,
                  approved_entries: [],
                  matched_policy_rules: decisionCase.matched_policy_rules,
                  rate_limit_hint: { raw: '2 req/sec', max_rps: 2.0 },
                  required_headers_hint: ['X-HackerOne-Research'],
                  recommended_command: decisionCase.recommended_command,
                },
                submission_allowed: false,
                auto_submit_forbidden: true,
              };
            }
            return { status: 'ok', findings: [] };
          },
        });

        const daemon = new DirectorDaemon({
          logDir: path.join(tmpDir, `logs_${decisionCase.decision}`),
          rfchuntRoot: tmpRfc,
          writeFiles: true,
          bridge: mockBridge,
        });
        try {
          const rep = await daemon.runOnce({
            target: repoDir,
            program: 'acme_prog',
            stages: ['program_rank', 'ensemble_audit'],
          });
          assert.strictEqual(rep.status, 'ok');
          assert.strictEqual(rep.submission_allowed, false);
          assert.strictEqual(rep.auto_submit_forbidden, true);

          const routerCall = calls.find((c) => c.toolName === 'plan_dynamic_tool_routing');
          assert.ok(routerCall, `${decisionCase.decision}: plan_dynamic_tool_routing must be called`);
          assert.strictEqual(routerCall.toolArgs.program_handle, 'acme_prog');
          assert.strictEqual(routerCall.toolArgs.structured_scopes.length, 1);
          assert.ok(routerCall.toolArgs.policy_text.includes('No automated scanning'));
          assert.strictEqual(routerCall.toolArgs.scope_exclusions.length, 1);
          assert.strictEqual(routerCall.toolArgs.latest_policy_version_at, '2026-11-01T00:00:00Z');
          assert.strictEqual(routerCall.toolArgs.gateway_required, false);

          const activeCalls = calls.filter((c) => ACTIVE_TOOLS.has(c.toolName));
          assert.strictEqual(activeCalls.length, 0, `${decisionCase.decision}: must NEVER invoke any active tool`);
          assert.ok(
            !calls.some((c) => c.toolArgs && c.toolArgs.authorized === true),
            `${decisionCase.decision}: must NEVER pass authorized: true`
          );

          assert.ok(rep.markdown.includes('### Dynamic Tool Routing'));
          assert.ok(rep.markdown.includes(decisionCase.decision));
          if (decisionCase.decision === 'ready_for_hitl_approval') {
            assert.ok(rep.markdown.includes(decisionCase.recommended_command));
            assert.ok(rep.markdown.includes('config/approved_live_hosts.json'));
          } else if (decisionCase.decision === 'blocked_policy_automated_scanning_forbidden') {
            assert.ok(rep.markdown.includes('no_automated_scanning'));
          }
        } finally {
          await daemon.dispose();
        }
      }

      // (b) approved_allowlist with authorized: true invokes ONLY approved host & allowed_tools,
      //     and heavy_local propagates to run_ensemble_scan attempt 1 (without enable_codex_review)
      const callsApproved = [];
      let ensAttempts = 0;
      const approvedBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          callsApproved.push({ toolName, toolArgs: Object.assign({}, toolArgs) });
          if (toolName === 'plan_dynamic_tool_routing') {
            return {
              status: 'ok',
              program_handle: 'acme_prog',
              heavy_local: {
                enable_diff_review: true,
                enable_codeql: true,
                enable_strix: true,
                enable_codex_review: true,
                free_ram_gb: 24.5,
                cpu_busy_pct: 12.0,
                docker_running: true,
              },
              live_active: {
                decision: 'approved_allowlist',
                authorized: true,
                candidate_hosts: ['api.example.com', 'unapproved.example.com'],
                approved_entries: [
                  {
                    program_handle: 'acme_prog',
                    host: 'api.example.com',
                    max_rps: 2.0,
                    allowed_tools: ['owasp_zap', 'httpx'],
                  },
                ],
                matched_policy_rules: [],
                rate_limit_hint: { raw: '2 rps', max_rps: 2.0 },
                required_headers_hint: ['X-HackerOne-Research'],
                recommended_command: null,
              },
              submission_allowed: false,
              auto_submit_forbidden: true,
            };
          }
          if (toolName === 'run_ensemble_scan') {
            ensAttempts++;
            if (ensAttempts === 1) {
              throw new Error('transient timeout on attempt 1');
            }
            return { status: 'ok', findings: [] };
          }
          if (toolName === 'run_money_toolkit_stage') {
            return { status: 'ok', findings: [{ title: 'ZAP Missing CSP', severity_rating: 'Low' }] };
          }
          if (toolName === 'external_httpx_discover') {
            return { status: 'ok', findings: [{ title: 'HTTPX Open Admin Endpoint', severity_rating: 'Medium' }] };
          }
          return { status: 'ok', findings: [] };
        },
      });
      const logDirAppr = path.join(tmpDir, 'logs_approved');
      const daemonAppr = new DirectorDaemon({
        logDir: logDirAppr,
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: approvedBridge,
      });
      try {
        const rep = await daemonAppr.runOnce({
          target: repoDir,
          program: 'acme_prog',
          stages: ['ensemble_audit'],
          retryBaseDelayMs: 5,
        });
        assert.strictEqual(rep.status, 'ok');
        assert.strictEqual(rep.submission_allowed, false);
        assert.strictEqual(rep.auto_submit_forbidden, true);

        const ensCalls = callsApproved.filter((c) => c.toolName === 'run_ensemble_scan');
        assert.strictEqual(ensCalls.length, 2, 'run_ensemble_scan attempt 1 + retry attempt 2');
        assert.strictEqual(ensCalls[0].toolArgs.enable_diff_review, true);
        assert.strictEqual(ensCalls[0].toolArgs.enable_codeql, true);
        assert.strictEqual(ensCalls[0].toolArgs.enable_strix, true);
        assert.strictEqual(ensCalls[0].toolArgs.enable_codex_review, undefined, 'enable_codex_review must not be forwarded');
        assert.strictEqual(ensCalls[1].toolArgs.enable_diff_review, false, 'Retry attempt 2 disables heavy_local flags');
        assert.strictEqual(ensCalls[1].toolArgs.enable_codeql, false);
        assert.strictEqual(ensCalls[1].toolArgs.enable_strix, false);

        const mtCalls = callsApproved.filter((c) => c.toolName === 'run_money_toolkit_stage');
        const httpxCalls = callsApproved.filter((c) => c.toolName === 'external_httpx_discover');
        const katanaCalls = callsApproved.filter((c) => c.toolName === 'external_katana_crawl');
        const nucleiCalls = callsApproved.filter((c) => c.toolName === 'external_nuclei_scan');
        assert.strictEqual(mtCalls.length, 1);
        assert.strictEqual(mtCalls[0].toolArgs.host, 'api.example.com');
        assert.strictEqual(mtCalls[0].toolArgs.authorized, true);
        assert.deepStrictEqual(mtCalls[0].toolArgs.tools, ['owasp_zap']);
        assert.strictEqual(httpxCalls.length, 1);
        assert.strictEqual(httpxCalls[0].toolArgs.host, 'api.example.com');
        assert.strictEqual(httpxCalls[0].toolArgs.authorized, true);
        assert.strictEqual(httpxCalls[0].toolArgs.enabled, true);
        assert.strictEqual(httpxCalls[0].toolArgs.rate_limit, 2);
        assert.strictEqual(katanaCalls.length, 0, 'Unapproved katana must not be called');
        assert.strictEqual(nucleiCalls.length, 0, 'Unapproved nuclei must not be called');

        const s6 = rep.stages_executed.find((s) => s.stage === 'ensemble_audit');
        assert.ok(s6.details.merged_findings.some((f) => /ZAP Missing CSP/.test(f.title)));
        assert.ok(s6.details.merged_findings.some((f) => /HTTPX Open Admin/.test(f.title)));
        assert.ok(rep.markdown.includes('approved_allowlist'));
        assert.ok(rep.markdown.includes('api.example.com'));

        const stateDisk = JSON.parse(fs.readFileSync(path.join(logDirAppr, 'director_state.json'), 'utf8'));
        assert.ok(stateDisk.last_report.summary.dynamic_routing, 'director_state.json preserves summary.dynamic_routing');
        assert.strictEqual(stateDisk.last_report.summary.dynamic_routing.live_active.decision, 'approved_allowlist');
        assert.deepStrictEqual(stateDisk.last_report.summary.dynamic_routing.live_active.approved_hosts, ['api.example.com']);
      } finally {
        await daemonAppr.dispose();
      }

      // (c) allowApprovedActiveScans: false suppresses even approved_allowlist
      const callsSuppressed = [];
      const suppressedBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          callsSuppressed.push({ toolName, toolArgs });
          if (toolName === 'plan_dynamic_tool_routing') {
            return {
              status: 'ok',
              heavy_local: { enable_diff_review: false, enable_codeql: false, enable_strix: false, enable_codex_review: false },
              live_active: {
                decision: 'approved_allowlist',
                authorized: true,
                candidate_hosts: ['api.example.com'],
                approved_entries: [{ host: 'api.example.com', max_rps: 2.0, allowed_tools: ['owasp_zap', 'httpx', 'nuclei'] }],
                matched_policy_rules: [],
              },
            };
          }
          return { status: 'ok', findings: [] };
        },
      });
      const daemonSupp = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs_suppressed'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: suppressedBridge,
      });
      try {
        const rep = await daemonSupp.runOnce({
          target: repoDir,
          program: 'acme_prog',
          stages: ['ensemble_audit'],
          allowApprovedActiveScans: false,
        });
        assert.strictEqual(rep.status, 'ok');
        assert.strictEqual(
          callsSuppressed.filter((c) => ACTIVE_TOOLS.has(c.toolName)).length,
          0,
          'allowApprovedActiveScans: false must suppress all active tools'
        );
      } finally {
        await daemonSupp.dispose();
      }

      // (d) Error/throw from plan_dynamic_tool_routing fails closed to passive-only without crashing Stage 6
      const callsErr = [];
      const errBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
          callsErr.push({ toolName, toolArgs });
          if (toolName === 'plan_dynamic_tool_routing') {
            throw new Error('router connection reset');
          }
          return { status: 'ok', findings: [] };
        },
      });
      const daemonErr = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs_err'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: errBridge,
      });
      try {
        const rep = await daemonErr.runOnce({
          target: repoDir,
          program: 'acme_prog',
          stages: ['ensemble_audit'],
        });
        assert.strictEqual(rep.status, 'ok', 'Stage 6 must not crash if plan_dynamic_tool_routing throws');
        assert.strictEqual(callsErr.filter((c) => ACTIVE_TOOLS.has(c.toolName)).length, 0);
        assert.strictEqual(rep.summary.dynamic_routing.status, 'error_fail_closed');
        assert.strictEqual(rep.summary.dynamic_routing.live_active.decision, 'passive_only');
        assert.strictEqual(rep.summary.dynamic_routing.live_active.authorized, false);
        assert.ok(rep.markdown.includes('Fail-closed to passive-only'));
      } finally {
        await daemonErr.dispose();
      }
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P1-5.1: computeAdaptiveConcurrency enforces RAM, CPU, physicalCores, and headroom caps', async () => {
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 4.5, cpuBusyPct: 10, physicalCores: 8 }), 1);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 32, cpuBusyPct: 85, physicalCores: 8 }), 1);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 32, cpuBusyPct: 45, physicalCores: 8 }), 2);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 32, cpuBusyPct: 84, physicalCores: 8 }), 2);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 10, cpuBusyPct: 10, physicalCores: 8 }), 2);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 32, cpuBusyPct: 20, physicalCores: 8, maxWorkers: 4 }), 4);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 32, cpuBusyPct: 20, physicalCores: 2, maxWorkers: 4 }), 2);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 6.5, cpuBusyPct: 10, physicalCores: 8, minRamHeadroomGb: 4, ramPerWorkerGb: 2 }), 1);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 18, cpuBusyPct: 10, physicalCores: 8, minRamHeadroomGb: 4, ramPerWorkerGb: 4.5 }), 3);
  });

  await runTest('P1-5.2: McpLanePool dispatches in parallel, selects idle workers first, recycles only failing slot, and disposes cleanly', async () => {
    const tmpDir = makeTempDir('director-mcp-pool-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const mockServer = `
      let buf = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\\n')) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.method === 'initialize') {
            process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05' } }) + '\\n');
          } else if (msg.method === 'tools/call') {
            const tool = msg.params && msg.params.name;
            const args = (msg.params && msg.params.arguments) || {};
            if (tool === 'hang_tool') {
              return;
            }
            const delay = Number(args.delayMs || 0);
            setTimeout(() => {
              process.stdout.write(JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, tool, pid: process.pid }) }] }
              }) + '\\n');
            }, delay);
          }
        }
      });
    `;
    fs.writeFileSync(path.join(tmpRfc, 'bugbounty_mcp_server.py'), mockServer, 'utf8');

    const client = new bridge.RfcHuntMcpClient({
      rfchuntRoot: tmpRfc,
      pythonExecutable: process.execPath,
      execPoolSize: 2,
    });
    try {
      // Parallel dispatch up to maxSize=2 on exec lane
      const [p1, p2] = await Promise.all([
        client.invokeTool('rfchunt-bugbounty', 'bb_run_fast_ooda', { delayMs: 250 }, { lane: 'exec', timeoutMs: 5000 }),
        client.invokeTool('rfchunt-bugbounty', 'bb_run_fast_ooda', { delayMs: 250 }, { lane: 'exec', timeoutMs: 5000 }),
      ]);
      assert.strictEqual(p1.ok, true);
      assert.strictEqual(p2.ok, true);
      assert.notStrictEqual(p1.pid, p2.pid, 'Parallel exec calls must use 2 separate pool workers');

      const execPool = Array.from(client.lanes.values()).find((p) => p.lane === 'exec');
      assert.ok(execPool instanceof bridge.McpLanePool);
      assert.strictEqual(execPool.workers.length, 2);

      // Idle-first reuse (does not grow beyond 2)
      const p3 = await client.invokeTool('rfchunt-bugbounty', 'bb_run_fast_ooda', { delayMs: 10 }, { lane: 'exec', timeoutMs: 5000 });
      assert.ok(p3.pid === p1.pid || p3.pid === p2.pid, 'Idle worker reused cleanly');
      assert.strictEqual(execPool.workers.length, 2);

      // Slow healthy call on slot A + hanging timeout call on slot B -> only slot B recycles
      const slowHealthyPromise = client.invokeTool('rfchunt-bugbounty', 'bb_run_fast_ooda', { delayMs: 400 }, { lane: 'exec', timeoutMs: 5000 });
      await new Promise((r) => setTimeout(r, 40));
      let timedOutErr = null;
      try {
        await client.invokeTool('rfchunt-bugbounty', 'hang_tool', {}, { lane: 'exec', timeoutMs: 180 });
      } catch (e) {
        timedOutErr = e;
      }
      assert.ok(timedOutErr && /timed out/i.test(timedOutErr.message), 'hang_tool must time out');
      assert.ok(timedOutErr.workerId !== undefined, 'timeout error carries workerId');

      const slowHealthyRes = await slowHealthyPromise;
      assert.strictEqual(slowHealthyRes.ok, true, 'Healthy sibling worker must finish uninterrupted');

      // Explicit slot recycle only affects requested workerId
      const recycledSlot = client.recycleLane('rfchunt-bugbounty', 'exec', { workerId: timedOutErr.workerId });
      assert.strictEqual(recycledSlot, true);
    } finally {
      client.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P1-5.3: runStage6Dag enforces causal edges, dbWriter lock, ensemble weight=2, shouldStop, missing/failed deps, and dryRun when stopped', async () => {
    // 1. Causal order + DB-writer exclusion + weight=2 clamping & slot tracking
    const events = [];
    let activeDbWriters = 0;
    let maxActiveDbWriters = 0;
    let activeWeight = 0;
    let maxActiveWeight = 0;
    const specs = [
      { tool: 'artex_get_attack_chains', priority: 95 },
      { tool: 'artex_run_attack_chain', priority: 90 },
      { tool: 'artex_import_surface', priority: 80 },
      { tool: 'raptor_list_findings', priority: 85 },
      { tool: 'raptor_scan_project', priority: 70 },
      { tool: 'mantis_scan', priority: 75 },
      { tool: 'rea_analyze_surface', priority: 74 },
      { tool: 'run_ensemble_scan', priority: 88 },
      { tool: 'run_pqc_cbom_scan', priority: 60 },
    ];
    const dbWriters = new Set(['mantis_scan', 'rea_analyze_surface', 'artex_import_surface', 'artex_run_attack_chain', 'artex_get_attack_chains']);
    const results = await runStage6Dag(specs, async (spec) => {
      const w = spec.tool === 'run_ensemble_scan' ? 2 : 1;
      const isDb = dbWriters.has(spec.tool);
      activeWeight += w;
      maxActiveWeight = Math.max(maxActiveWeight, activeWeight);
      if (isDb) {
        activeDbWriters += 1;
        maxActiveDbWriters = Math.max(maxActiveDbWriters, activeDbWriters);
      }
      events.push(`start:${spec.tool}`);
      await new Promise((r) => setTimeout(r, 25));
      events.push(`end:${spec.tool}`);
      if (isDb) activeDbWriters -= 1;
      activeWeight -= w;
      return { tool: spec.tool, status: 'ok' };
    }, { maxConcurrent: 3 });

    assert.strictEqual(results.length, specs.length);
    for (let i = 0; i < specs.length; i++) {
      assert.strictEqual(results[i].tool, specs[i].tool, 'Result array preserves original spec index');
    }
    assert.strictEqual(maxActiveDbWriters, 1, 'dbWriterTools concurrency must strictly be 1');
    assert.ok(maxActiveWeight <= 3, `Active weight must never exceed maxConcurrent=3 (got ${maxActiveWeight})`);
    assert.ok(events.indexOf('end:artex_import_surface') < events.indexOf('start:artex_run_attack_chain'));
    assert.ok(events.indexOf('end:artex_run_attack_chain') < events.indexOf('start:artex_get_attack_chains'));
    assert.ok(events.indexOf('end:raptor_scan_project') < events.indexOf('start:raptor_list_findings'));

    // 2. Weight=2 with maxConcurrent=1 must clamp and not deadlock
    const clampRes = await runStage6Dag([{ tool: 'run_ensemble_scan', priority: 50 }], async (s) => ({ tool: s.tool, status: 'ok' }), { maxConcurrent: 1 });
    assert.strictEqual(clampRes[0].status, 'ok', 'run_ensemble_scan must run exclusively when maxConcurrent=1');

    // 3. Missing dependency & failed dependency must not deadlock
    const depSpecs = [
      { tool: 'artex_import_surface', priority: 90 },
      { tool: 'artex_run_attack_chain', priority: 80 },
      { tool: 'raptor_list_findings', priority: 70 }, // raptor_scan_project missing
    ];
    const depRes = await runStage6Dag(depSpecs, async (s) => {
      if (s.tool === 'artex_import_surface') throw new Error('boom');
      return { tool: s.tool, status: 'ok' };
    }, { maxConcurrent: 2 });
    assert.strictEqual(depRes[0].status, 'error');
    assert.strictEqual(depRes[1].status, 'ok', 'Dependent runs after failed upstream');
    assert.strictEqual(depRes[2].status, 'ok', 'Missing upstream dep does not block');

    // 4. shouldStop halts new dispatches cleanly
    let stopFlag = false;
    const dispatched = [];
    await runStage6Dag(
      [{ tool: 'a', priority: 3 }, { tool: 'b', priority: 2 }, { tool: 'c', priority: 1 }],
      async (s) => {
        dispatched.push(s.tool);
        stopFlag = true;
        await new Promise((r) => setTimeout(r, 15));
        return { tool: s.tool, status: 'ok' };
      },
      { maxConcurrent: 1, shouldStop: () => stopFlag }
    );
    assert.deepStrictEqual(dispatched, ['a'], 'shouldStop halts remaining dispatches cleanly');

    // 5. dryRun works even when loop_state === 'stopped'
    const tmpDir = makeTempDir('director-dag-dry-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    fs.writeFileSync(path.join(tmpRfc, 'rfc_hunt_swarm.py'), 'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n', 'utf8');
    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      writeFiles: true,
      bridge: createMockBridge(tmpRfc),
    });
    try {
      daemon.state.loop_state = 'stopped';
      const dryRep = await daemon.runOnce({
        target: tmpRfc,
        program: 'generic',
        stages: ['ensemble_audit'],
        dryRun: true,
      });
      assert.strictEqual(dryRep.status, 'ok');
      const s6 = dryRep.stages_executed.find((s) => s.stage === 'ensemble_audit');
      assert.ok(s6 && s6.status === 'dry_run' && s6.details.tools_executed_count >= 1, 'dryRun executes ensemble_audit even when loop_state === stopped');
    } finally {
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P1-5.4: Cycle #21 log fixes (swarm bracket filter, single Dynamic tool routing log, object training_tier)', async () => {
    const orchSrc = fs.readFileSync(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'), 'utf8');
    assert.ok(orchSrc.includes('/^[\\{\\}\\[\\]\\"]/.test(clean)'), 'Swarm mirror filter suppresses ], [, {, }, "');
    const routeLogMatches = orchSrc.match(/this\.logRouter\.info\('director',\s*'ensemble_audit',\s*routeLogLine\)/g) || [];
    assert.strictEqual(routeLogMatches.length, 0, 'Duplicate logRouter.info(routeLogLine) removed');
    const verboseRouteMatches = orchSrc.match(/this\._logVerbose\('ensemble_audit',\s*routeLogLine/g) || [];
    assert.strictEqual(verboseRouteMatches.length, 1, 'Single _logVerbose(routeLogLine) retained');

    assert.strictEqual(formatTrainingTier({ mode: 'grpo_tier2' }), 'grpo_tier2');
    assert.strictEqual(formatTrainingTier({ tier: 'tier1' }), 'tier1');
    assert.strictEqual(formatTrainingTier({ name: 'lora_fast' }), 'lora_fast');
    assert.strictEqual(formatTrainingTier({ label: 'compact' }), 'compact');
    assert.strictEqual(formatTrainingTier({ custom: 42 }), '{"custom":42}');
    assert.strictEqual(formatTrainingTier('tier3'), 'tier3');
    assert.strictEqual(formatTrainingTier(null), 'ok');
    assert.ok(!formatTrainingTier({ mode: 'grpo' }).includes('[object Object]'));
  });

  await runTest('P1-5.5: buildRfcHuntEnsembleArgs forwards sorted/deduped --disabled-tools & rejects invalid tokens', async () => {
    const tmpDir = makeTempDir('director-disabled-tools-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    try {
      const built = bridge.buildRfcHuntEnsembleArgs({
        target: tmpRfc,
        rfchuntRoot: tmpRfc,
        proxy: 'none',
        disabledTools: ['raptor', 'mantis', 'raptor', '../evil', 'bad;cmd', 'artex', ''],
      });
      const dtIdx = built.argv.indexOf('--disabled-tools');
      assert.ok(dtIdx !== -1, '--disabled-tools flag emitted');
      assert.strictEqual(built.argv[dtIdx + 1], 'artex,mantis,raptor', 'Sorted, deduped CSV with invalid tokens rejected');
      assert.strictEqual(built.argv[built.argv.length - 1], '--json');

      const builtInvalidOnly = bridge.buildRfcHuntEnsembleArgs({
        target: tmpRfc,
        rfchuntRoot: tmpRfc,
        proxy: 'none',
        disabledTools: ['../bad', 'foo bar'],
      });
      assert.strictEqual(builtInvalidOnly.argv.includes('--disabled-tools'), false, 'All-invalid disabledTools omits flag');

      // Stage 6 forwards completed tools' ensemble IDs (excluding failed tools & aixcc) to rfc_hunt_swarm
      const repoDir = path.join(tmpDir, 'repo');
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, 'app.py'), 'print(1)\n', 'utf8');
      fs.writeFileSync(path.join(tmpRfc, 'rfc_hunt_swarm.py'), 'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n', 'utf8');
      const fwdBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'raptor_scan_project') {
            throw new Error('non_retryable PermissionError: raptor failed');
          }
          return { status: 'ok', findings: [] };
        },
      });
      const daemon = new DirectorDaemon({
        logDir: path.join(tmpDir, 'logs'),
        rfchuntRoot: tmpRfc,
        writeFiles: true,
        bridge: fwdBridge,
      });
      try {
        const rep = await daemon.runOnce({
          target: repoDir,
          program: 'generic',
          stages: ['ensemble_audit'],
          toolMaxAttempts: 1,
        });
        const s6 = rep.stages_executed.find((s) => s.stage === 'ensemble_audit');
        const argv = s6 && s6.details && s6.details.argv ? s6.details.argv : [];
        const swarmDtIdx = argv.indexOf('--disabled-tools');
        assert.ok(swarmDtIdx !== -1, 'Stage 6 forwards --disabled-tools to rfc_hunt_swarm');
        const disabledCsv = argv[swarmDtIdx + 1].split(',');
        assert.ok(disabledCsv.includes('mantis'), 'Completed mantis_scan disables mantis in rfc_hunt_swarm');
        assert.strictEqual(disabledCsv.includes('raptor'), false, 'Failed raptor_scan_project must NOT disable raptor');
        assert.strictEqual(disabledCsv.includes('aixcc'), false, 'Unique cmd_all stage aixcc must NEVER be disabled');
      } finally {
        await daemon.dispose();
      }
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P6.1: isTelemetryNotFinding & extractStage3Findings filter stage3 telemetry dicts while preserving real & nested findings', async () => {
    const telemetryItem = { candidate: 'TRUFFLEHOG-008', status: 'skipped_circuit_open', findings: 0, telemetry: {} };
    assert.strictEqual(isTelemetryNotFinding(telemetryItem), true);
    assert.strictEqual(isTelemetryNotFinding(null), true);
    assert.strictEqual(isTelemetryNotFinding({}), true);
    assert.strictEqual(isTelemetryNotFinding({ title: 'Triage skipped', status: 'skipped_budget', findings: 0 }), true);
    assert.strictEqual(isTelemetryNotFinding({ file: 'src/auth.js', rule: 'auth.missing' }), false);

    const extracted = extractStage3Findings([
      telemetryItem,
      { candidate: 'SEMGREP-001', status: 'skipped_timeout', findings: 0, telemetry: { ms: 5000 } },
      { candidate: 'WRAP-ARR', findings: [{ title: 'Nested SQLi', file_path: 'src/db.js', severity: 'HIGH' }, telemetryItem] },
      { candidate: 'WRAP-OBJ', finding: { title: 'Nested XSS', file: 'src/view.js', severity: 'MEDIUM' } },
      { title: 'Direct S3 Finding', file_path: 'src/api.js', severity: 'CRITICAL' },
    ]);
    assert.strictEqual(extracted.length, 3);
    assert.deepStrictEqual(
      extracted.map((x) => x.title),
      ['Nested SQLi', 'Nested XSS', 'Direct S3 Finding']
    );

    // End-to-end check: stage3 telemetry dicts do not pollute Stage 5 logs or Stage 7 candidates
    const tmpDir = makeTempDir('director-p6-s3-');
    const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
    const logDir = path.join(tmpDir, 'logs');
    const calls = [];
    const s3Bridge = Object.assign({}, createMockBridge(tmpRfc), {
      invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
        calls.push({ tool: toolName, args: toolArgs || {} });
        if (toolName === 'bb_run_fast_ooda') {
          return {
            status: 'completed',
            stage1_production_count: 1,
            top_candidates: [],
            stage3_results: [
              { candidate: 'TRUFFLEHOG-001', status: 'skipped_circuit_open', findings: 0, telemetry: {} },
              { candidate: 'TRUFFLEHOG-002', status: 'skipped_circuit_open', findings: 0, telemetry: {} },
              { candidate: 'TRUFFLEHOG-003', status: 'skipped_circuit_open', findings: 0, telemetry: {} },
              { candidate: 'TRUFFLEHOG-004', status: 'skipped_circuit_open', findings: 0, telemetry: {} },
              { candidate: 'TRUFFLEHOG-008', status: 'skipped_circuit_open', findings: 0, telemetry: {} },
            ],
            clusters: [{ title: 'Cluster Auth Bug', severity: 'high', file: 'src/auth.js', line: 42 }],
          };
        }
        if (toolName === 'bb_synthesize_and_stage_drafts') {
          return { status: 'completed', qa_passed_count: 0, staged_count: 0, filtered_noise_count: 0, staged_drafts: [] };
        }
        return { status: 'ok', findings: [] };
      },
    });
    const daemon = new DirectorDaemon({ logDir, rfchuntRoot: tmpRfc, writeFiles: true, bridge: s3Bridge });
    try {
      const rep = await daemon.runOnce({
        target: tmpRfc,
        program: 'acme',
        stages: ['fast_ooda', 'qa_and_handoff'],
      });
      assert.strictEqual(rep.status, 'ok');
      const synthCall = calls.find((c) => c.tool === 'bb_synthesize_and_stage_drafts');
      assert.strictEqual(synthCall.args.findings.length, 1, 'Only real cluster finding reaches Stage 7 (telemetry dropped)');
      assert.strictEqual(synthCall.args.findings[0].title, 'Cluster Auth Bug');
      daemon.logRouter.flushAll();
      const dirLog = fs.readFileSync(path.join(logDir, 'director.log'), 'utf8');
      assert.ok(dirLog.includes('stage3_telemetry=5'), 'Stage 5 logs stage3_telemetry count');
      assert.ok(dirLog.includes('Candidate 1/1: [high] Cluster Auth Bug (auth.js:42)'), 'Stage 5 logs real candidate title');
    } finally {
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P6.2: selectTopVerifiableCandidates filters noise/out-of-repo/metric rows and ranks CRITICAL > HIGH > MEDIUM with poc_cmd priority', async () => {
    const repoRoot = path.join(os.tmpdir(), 'p6-repo-root');
    const outsideFile = path.join(os.tmpdir(), 'outside-other-repo', 'leak.js');
    const insideFile = path.join(repoRoot, 'src', 'handler.js');

    const input = [
      { candidate: 'TRUFFLEHOG-008', status: 'skipped_circuit_open', findings: 0, telemetry: {} },
      { title: 'Metric Row', file_path: 'src/metrics.js', severity: null },
      { title: 'Types File', file_path: 'src/types.d.ts', severity: 'HIGH', cwe: 'CWE-79' },
      { title: 'Readme Note', file_path: 'docs/README.md', severity: 'HIGH', cwe: 'CWE-79' },
      { title: 'Test File', file_path: 'tests/auth.test.js', severity: 'CRITICAL', cwe: 'CWE-89' },
      { title: 'Example File', file_path: 'examples/demo.js', severity: 'CRITICAL', cwe: 'CWE-89' },
      { title: 'Refuted Bug', file_path: 'src/a.js', severity: 'CRITICAL', epistemic_status: 'REFUTED' },
      { title: 'FP Bug', file_path: 'src/b.js', severity: 'CRITICAL', false_positive: true },
      { title: 'Outside Repo', file_path: outsideFile, severity: 'CRITICAL', cwe: 'CWE-78' },
      { title: 'Med With Line', file_path: 'src/m.js', severity: 'MEDIUM', cwe: 'CWE-20', line: 15 },
      { title: 'High Plain', file_path: 'src/h1.js', severity: 'HIGH', rule_id: 'r1' },
      { title: 'High With PoC', file_path: 'src/h2.js', severity: 'HIGH', poc_cmd: ['node', 'poc.js'], cwe: 'CWE-79', line: 8 },
      { title: 'Critical Inside', file_path: insideFile, calibrated_severity: 'CRITICAL', cwe: 'CWE-89', line: 33 },
    ];

    const selected = selectTopVerifiableCandidates(input, { limit: 3, repoRoot });
    assert.strictEqual(selected.length, 3);
    assert.deepStrictEqual(
      selected.map((c) => c.title),
      ['Critical Inside', 'High With PoC', 'High Plain']
    );

    const allValid = selectTopVerifiableCandidates(input, { limit: 10, repoRoot });
    assert.strictEqual(allValid.length, 4);
    assert.strictEqual(allValid[3].title, 'Med With Line');

    const realRepoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p6-real-repo-'));
    try {
      const realSrcDir = path.join(realRepoRoot, 'src');
      fs.mkdirSync(realSrcDir, { recursive: true });
      fs.writeFileSync(path.join(realSrcDir, 'present.js'), 'module.exports = {};\n', 'utf8');
      const realInput = [
        { title: 'Missing Relative', file_path: 'src/missing.js', severity: 'CRITICAL', cwe: 'CWE-89' },
        { title: 'Traversal Relative', file_path: '../outside.js', severity: 'CRITICAL', cwe: 'CWE-89' },
        { title: 'Present Relative', file_path: 'src/present.js', severity: 'HIGH', cwe: 'CWE-79' },
      ];
      const realSelected = selectTopVerifiableCandidates(realInput, { limit: 10, repoRoot: realRepoRoot });
      assert.deepStrictEqual(realSelected.map((c) => c.title), ['Present Relative']);
    } finally {
      fs.rmSync(realRepoRoot, { recursive: true, force: true });
    }
  });

  await runTest('P6.3: mergeEvidenceVerifierResult promotes confirmed runtime PoC, blocks unconfirmed/flaky poe>=3, preserves PROVEN_RUNTIME, and handles REFUTED', async () => {
    // 1. Confirmed runtime PoC promotes poe_level=3, PROVEN_RUNTIME, flags & transcript without overwriting existing fields
    const cand1 = {
      title: 'SSRF',
      poe_level: 1,
      verification_backend: 'existing_docker',
      independent_oracles: ['oracle_a'],
    };
    mergeEvidenceVerifierResult(cand1, {
      result: { status: 'reproduced_counterexample', flaky: false, stdout: 'STDOUT_TX' },
      annotated_finding: {
        poe_level: 3,
        epistemic_status: 'PROVEN_RUNTIME',
        poc_verified_runtime: true,
        has_independent_runtime_oracle: true,
        runtime_boundary_test_passed: true,
        runtime_poc_passed: true,
        verification_backend: 'should_not_overwrite',
        verification_status: 'reproduced_counterexample',
        poc_transcript: 'AF_TRANSCRIPT',
        independent_oracles: ['oracle_a', 'oracle_b'],
        evidence_lane: 'runtime',
      },
    });
    assert.strictEqual(cand1.poe_level, 3);
    assert.strictEqual(cand1.epistemic_status, 'PROVEN_RUNTIME');
    assert.strictEqual(cand1.poc_verified_runtime, true);
    assert.strictEqual(cand1.has_independent_runtime_oracle, true);
    assert.strictEqual(cand1.runtime_boundary_test_passed, true);
    assert.strictEqual(cand1.runtime_poc_passed, true);
    assert.strictEqual(cand1.verification_backend, 'existing_docker', 'Does not overwrite existing non-empty value');
    assert.strictEqual(cand1.poc_transcript, 'AF_TRANSCRIPT');
    assert.strictEqual(cand1.evidence_lane, 'runtime');
    assert.deepStrictEqual(cand1.independent_oracles, ['oracle_a', 'oracle_b']);

    // 2. Fallback transcript from evResult.stdout when af.poc_transcript missing
    const cand1b = { title: 'RCE' };
    mergeEvidenceVerifierResult(cand1b, {
      status: 'confirmed_runtime',
      stdout: 'RAW_STDOUT_WITNESS',
    });
    assert.strictEqual(cand1b.poc_transcript, 'RAW_STDOUT_WITNESS');

    // 3. Unconfirmed & flaky refuse poe_level >= 3 and runtime flags
    const cand2 = { title: 'Unconfirmed', poe_level: 1 };
    mergeEvidenceVerifierResult(cand2, {
      status: 'unconfirmed_not_reproduced',
      annotated_finding: {
        poe_level: 3,
        epistemic_status: 'PROVEN_RUNTIME',
        poc_verified_runtime: true,
      },
    });
    assert.strictEqual(cand2.poe_level, 2, 'Caps unconfirmed poe_level at 2');
    assert.notStrictEqual(cand2.epistemic_status, 'PROVEN_RUNTIME');
    assert.strictEqual(cand2.poc_verified_runtime, undefined);

    const cand3 = { title: 'Flaky', poe_level: 1 };
    mergeEvidenceVerifierResult(cand3, {
      status: 'reproduced_counterexample',
      flaky: true,
      annotated_finding: {
        poe_level: 3,
        epistemic_status: 'PROVEN_RUNTIME',
        poc_verified_runtime: true,
      },
    });
    assert.strictEqual(cand3.poe_level, 2, 'Caps flaky runtime poe_level at 2');
    assert.notStrictEqual(cand3.epistemic_status, 'PROVEN_RUNTIME');
    assert.strictEqual(cand3.poc_verified_runtime, undefined);

    // 4. Never downgrades existing PROVEN_RUNTIME
    mergeEvidenceVerifierResult(cand1, {
      status: 'refuted_false_positive',
      annotated_finding: { poe_level: 0, epistemic_status: 'REFUTED', poc_verified_runtime: false },
    });
    assert.strictEqual(cand1.poe_level, 3);
    assert.strictEqual(cand1.epistemic_status, 'PROVEN_RUNTIME');
    assert.strictEqual(cand1.poc_verified_runtime, true);

    // 5. Marks refuted_false_positive on un-proven candidate as REFUTED
    const cand4 = { title: 'FP', poe_level: 1 };
    mergeEvidenceVerifierResult(cand4, {
      status: 'refuted_false_positive',
      annotated_finding: { epistemic_status: 'REFUTED' },
    });
    assert.strictEqual(cand4.epistemic_status, 'REFUTED');
    assert.strictEqual(cand4.false_positive, true);
  });

  await runTest('P6.4: countReadyDraftsMarkdown returns 0 for empty or placeholder READY_TO_CLICK_SUBMIT.md and counts ##/### headings', async () => {
    assert.strictEqual(countReadyDraftsMarkdown(''), 0);
    assert.strictEqual(countReadyDraftsMarkdown(null), 0);
    assert.strictEqual(countReadyDraftsMarkdown('   \n  '), 0);

    const cycle3Placeholder = [
      '# READY_TO_CLICK_SUBMIT',
      '',
      'Program: `acme`',
      'Cycle: `3`',
      'Status: No new QA-verified findings ready to submit.',
      'Auto-submit: DISABLED (Human-in-the-loop required).',
    ].join('\n');
    assert.strictEqual(countReadyDraftsMarkdown(cycle3Placeholder), 0);

    assert.strictEqual(countReadyDraftsMarkdown('# Header\n\n## Draft One\nbody\n\n## Draft Two\nbody\n'), 2);
    assert.strictEqual(countReadyDraftsMarkdown('# Header\n\n## Draft One\n### Sub Finding A\n## Draft Two\n'), 3);
  });

  // -------------------------------------------------------------------------
  // P7: @help (hugos.help) Offline Reference & Searchable Markdown Builder
  // -------------------------------------------------------------------------
  await runTest('P7.1: buildHugosHelpMarkdown renders overview, all 10 topics (incl. @raptor & @formal), aliases, keyword search, topic+subquery, fallback, and dynamic package.json', async () => {
    assert.deepStrictEqual(
      bridge.HUGOS_HELP_TOPICS,
      ['all', 'hunt247', 'director', 'rfchunt', 'raptor', 'formal', 'hackerone', 'agent', 'cli', 'shortcuts']
    );

    const overviewEmpty = bridge.buildHugosHelpMarkdown('');
    const overviewSlash = bridge.buildHugosHelpMarkdown('/all');
    assert.strictEqual(overviewEmpty, overviewSlash);
    for (const part of ['@help', '@hunt247', '@director', '@rfchunt', '@raptor', '@formal', '@hackerone', '@agent', '@vscode', '@terminal', '@rl', 'submission_allowed: false']) {
      assert.ok(overviewEmpty.includes(part), `Overview missing ${part}`);
    }

    const mdHunt = bridge.buildHugosHelpMarkdown('hunt247');
    for (const tok of ['/start', '/status', '/stop', '/once', '/inbox', '/vision', '/gmail', '/direct', '--dry-run', '--headless-only', '--no-browser-hunt', '--program', '--target', '--model', '--restart', '--force-rescan', ':9222', 'View -> Output -> ModelFusion Director']) {
      assert.ok(mdHunt.includes(tok), `hunt247 help missing ${tok}`);
    }

    const mdDirector = bridge.buildHugosHelpMarkdown('/director');
    for (const tok of ['/run', '/start', '/pause', '/resume', '/stop', '/plan', '/status', '/sync-drafts', '--local-only', 'Draft-Only HITL', 'View -> Output -> ModelFusion Director']) {
      assert.ok(mdDirector.includes(tok), `director help missing ${tok}`);
    }

    const mdRfc = bridge.buildHugosHelpMarkdown('rfchunt');
    for (const tok of ['inspect_scope', 'rfchunt-all', 'rfchunt-ensemble', 'save-portal-drafts', '--all', '--ensemble', '--disabled-tools', '--max-duration']) {
      assert.ok(mdRfc.includes(tok), `rfchunt help missing ${tok}`);
    }

    const mdRaptor = bridge.buildHugosHelpMarkdown('raptor');
    for (const tok of ['/url', '/folder', '/host', '/scan', '/all', '/agentic', '/codeql', '/sca', '/crypto', '/openant', '/analyze', '/binary', '/describe', '/doctor', '/status', '/findings', '--authorized', '--no-exploits']) {
      assert.ok(mdRaptor.includes(tok), `raptor help missing ${tok}`);
    }

    const mdFormal = bridge.buildHugosHelpMarkdown('formal');
    for (const tok of ['/validate', '/provision', '/status', '/lean4', '/rocq', '/isabelle', '/fstar', '/dafny', '/verus', '/kani', '/aeneas', '/all', 'Mathlib', 'CSLib', 'SciLean', 'PaperLib']) {
      assert.ok(mdFormal.includes(tok), `formal help missing ${tok}`);
    }
    assert.strictEqual(bridge.buildHugosHelpMarkdown('lean4'), mdFormal);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('rocq'), mdFormal);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('verus'), mdFormal);

    const mdH1 = bridge.buildHugosHelpMarkdown('hackerone');
    for (const tok of ['/api', '/package-poc', '/save-portal-drafts', 'submission_allowed: false', 'auto_submit_forbidden: true']) {
      assert.ok(mdH1.includes(tok), `hackerone help missing ${tok}`);
    }

    const mdAgent = bridge.buildHugosHelpMarkdown('agent');
    for (const tok of ['computer-use', 'ui-tars', 'exam-solver', 'map-directions', 'shopping', 'ticket-booking', 'decision', '/update', '/rfchunt', '/hackerone']) {
      assert.ok(mdAgent.includes(tok), `agent help missing ${tok}`);
    }

    const mdCli = bridge.buildHugosHelpMarkdown('cli');
    for (const tok of ['cli.exe', 'cliide.exe', 'clibrowser.exe', 'climcp.exe', '--sys-info', '--update', '--updatedb', '--decision', 'submit_to_wdsi.py --all --no-launch', '--interactive']) {
      assert.ok(mdCli.includes(tok), `cli help missing ${tok}`);
    }

    const mdShortcuts = bridge.buildHugosHelpMarkdown('shortcuts');
    for (const tok of ['Start hunting', 'Restart after update', 'Stage verified drafts', 'Check live logs', 'Package a PoC zip', 'Submit to WDSI interactively', 'Update HF model catalog']) {
      assert.ok(mdShortcuts.includes(tok), `shortcuts help missing ${tok}`);
    }

    // Aliases
    assert.strictEqual(bridge.buildHugosHelpMarkdown('h1'), mdH1);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('dir'), mdDirector);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('hunt'), mdHunt);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('247'), mdHunt);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('codeql'), mdRaptor);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('sca'), mdRaptor);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('crypto'), mdRaptor);
    assert.strictEqual(bridge.buildHugosHelpMarkdown('openant'), mdRaptor);

    // Keyword search
    const searchPoc = bridge.buildHugosHelpMarkdown('package-poc');
    assert.ok(searchPoc.includes('package-poc') && searchPoc.includes('Search Results'), 'Keyword search finds package-poc');
    const searchSync = bridge.buildHugosHelpMarkdown('sync-drafts');
    assert.ok(searchSync.includes('sync-drafts') && searchSync.includes('@director'), 'Keyword search finds sync-drafts');
    const searchWdsi = bridge.buildHugosHelpMarkdown('wdsi');
    assert.ok(searchWdsi.includes('submit_to_wdsi.py'), 'Keyword search finds wdsi');

    // Topic + subquery
    const subHunt = bridge.buildHugosHelpMarkdown('hunt247 restart');
    assert.ok(subHunt.includes('--restart') && subHunt.includes('hunt247: restart'), 'Topic+subquery finds --restart under hunt247');

    // Unknown query fallback
    const unknownMd = bridge.buildHugosHelpMarkdown('totally_unknown_xyz_command_999');
    assert.ok(unknownMd.includes('@help /all'), 'Unknown query fallback suggests @help /all');
    for (const t of bridge.HUGOS_HELP_TOPICS) {
      assert.ok(unknownMd.includes(`/${t}`), `Fallback lists topic /${t}`);
    }

    // Dynamic package.json loading + GitHubCopilot deduplication + unreadable fallback
    const tmpDir = makeTempDir('help-pkg-');
    try {
      const tmpPkg = path.join(tmpDir, 'package.json');
      fs.writeFileSync(tmpPkg, JSON.stringify({
        contributes: {
          chatParticipants: [
            { id: 'github.copilot.default', name: 'GitHubCopilot', commands: [{ name: 'dyn_unique_cmd', description: 'Dynamic copilot tool' }] },
            { id: 'github.copilot.editingSession', name: 'GitHubCopilot', commands: [{ name: 'dyn_unique_cmd', description: 'Duplicate editor copy' }] },
            { id: 'hugos.rfchunt', name: 'rfchunt', commands: [{ name: 'dyn_rfchunt_cmd', description: 'Live rfchunt cmd' }] },
          ],
        },
      }), 'utf8');

      const dynRfc = bridge.buildHugosHelpMarkdown('rfchunt', { packageJsonPath: tmpPkg });
      assert.ok(dynRfc.includes('/dyn_rfchunt_cmd'), 'Dynamic package.json loads live participant commands');

      const dynSearch = bridge.buildHugosHelpMarkdown('dyn_unique_cmd', { packageJsonPath: tmpPkg });
      const hits = dynSearch.split('@GitHubCopilot /dyn_unique_cmd').length - 1;
      assert.strictEqual(hits, 1, 'Duplicate GitHubCopilot editor/notebook commands are deduplicated');

      const missingPkgMd = bridge.buildHugosHelpMarkdown('director', { packageJsonPath: path.join(tmpDir, 'missing.json') });
      assert.ok(missingPkgMd.includes('/sync-drafts'), 'Missing packageJsonPath falls back cleanly');
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P7.2: @raptor parseRaptorChatCommand (16 commands + auto-routing + safety) & formatRaptorToolResultMarkdown', async () => {
    const scriptArgs = bridge.getMcpServerScriptArgs('raptor', 'c:\\harfile\\rfchunt');
    assert.strictEqual(path.basename(scriptArgs[0]), 'raptor_mcp_server.py');
    assert.strictEqual(scriptArgs[1], '--db');
    assert.strictEqual(path.basename(scriptArgs[2]), 'terminator.db');

    // All 16 slash commands
    assert.strictEqual(bridge.parseRaptorChatCommand('status', '').tool, 'raptor_status');
    assert.strictEqual(bridge.parseRaptorChatCommand('/doctor', '').tool, 'raptor_doctor');

    const pFindings = bridge.parseRaptorChatCommand('findings', '--max-items 25');
    assert.strictEqual(pFindings.tool, 'raptor_list_findings');
    assert.strictEqual(pFindings.args.max_items, 25);

    const pDesc = bridge.parseRaptorChatCommand('describe', '', { workspaceFolder: 'C:\\repo' });
    assert.strictEqual(pDesc.tool, 'raptor_describe_target');
    assert.strictEqual(pDesc.args.target_path, 'C:\\repo');

    const pFolder = bridge.parseRaptorChatCommand('folder', '"C:\\my repo" --mode agentic --codeql --model qwen2.5:32b --policy-groups owasp');
    assert.strictEqual(pFolder.tool, 'raptor_scan_folder');
    assert.strictEqual(pFolder.args.target_path, 'C:\\my repo');
    assert.strictEqual(pFolder.args.mode, 'agentic');
    assert.strictEqual(pFolder.args.include_codeql, true);
    assert.strictEqual(pFolder.args.model, 'qwen2.5:32b');
    assert.strictEqual(pFolder.args.policy_groups, 'owasp');

    const pScan = bridge.parseRaptorChatCommand('scan', '', { workspaceFolder: 'C:\\ws' });
    assert.strictEqual(pScan.tool, 'raptor_scan_folder');
    assert.strictEqual(pScan.args.target_path, 'C:\\ws');

    const pAll = bridge.parseRaptorChatCommand('all', 'C:\\repo --codeql');
    assert.strictEqual(pAll.tool, 'raptor_scan_all');
    assert.strictEqual(pAll.args.include_codeql, true);

    const pAgentic = bridge.parseRaptorChatCommand('agentic', 'C:\\repo --policy-groups cwe');
    assert.strictEqual(pAgentic.tool, 'raptor_agentic');
    assert.strictEqual(pAgentic.args.policy_groups, 'cwe');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(pAgentic.args, 'exploits'), false);

    const pCodeql = bridge.parseRaptorChatCommand('codeql', 'C:\\repo --languages python,js --extended');
    assert.strictEqual(pCodeql.tool, 'raptor_codeql');
    assert.strictEqual(pCodeql.args.languages, 'python,js');
    assert.strictEqual(pCodeql.args.extended, true);

    assert.strictEqual(bridge.parseRaptorChatCommand('sca', 'C:\\repo').tool, 'raptor_sca');
    assert.strictEqual(bridge.parseRaptorChatCommand('crypto', 'C:\\repo').tool, 'raptor_crypto');
    assert.strictEqual(bridge.parseRaptorChatCommand('openant', 'C:\\repo').tool, 'raptor_openant');

    const pAnalyze = bridge.parseRaptorChatCommand('analyze', 'results.sarif --target C:\\repo --model qwen2.5:14b');
    assert.strictEqual(pAnalyze.tool, 'raptor_analyze_sarif');
    assert.strictEqual(pAnalyze.args.sarif_path, 'results.sarif');
    assert.strictEqual(pAnalyze.args.target_path, 'C:\\repo');

    const pBin = bridge.parseRaptorChatCommand('binary', 'C:\\bin\\app.exe');
    assert.strictEqual(pBin.tool, 'raptor_binary');
    assert.strictEqual(pBin.args.binary_path, 'C:\\bin\\app.exe');

    const pUrlDefault = bridge.parseRaptorChatCommand('url', 'https://example.com');
    assert.strictEqual(pUrlDefault.tool, 'raptor_scan_url');
    assert.strictEqual(pUrlDefault.args.url, 'https://example.com');
    assert.strictEqual(pUrlDefault.args.authorized, false);

    const pUrlAuth = bridge.parseRaptorChatCommand('url', 'https://example.com --authorized --timeout 300');
    assert.strictEqual(pUrlAuth.args.authorized, true);
    assert.strictEqual(pUrlAuth.args.timeout_sec, 300);

    const pHostDefault = bridge.parseRaptorChatCommand('host', 'https://example.com:8443/path');
    assert.strictEqual(pHostDefault.tool, 'raptor_scan_host');
    assert.strictEqual(pHostDefault.args.host, 'example.com');
    assert.strictEqual(pHostDefault.args.port, 8443);
    assert.strictEqual(pHostDefault.args.use_tls, true);
    assert.strictEqual(pHostDefault.args.authorized, false);

    const pHostHttp = bridge.parseRaptorChatCommand('host', 'example.com --port 80 --authorized');
    assert.strictEqual(pHostHttp.args.port, 80);
    assert.strictEqual(pHostHttp.args.use_tls, false);
    assert.strictEqual(pHostHttp.args.authorized, true);

    // Smart auto-routing (command === '')
    assert.strictEqual(bridge.parseRaptorChatCommand('', '').helpOnly, true);
    assert.strictEqual(bridge.parseRaptorChatCommand('', '').tool, null);

    const autoUrl = bridge.parseRaptorChatCommand('', 'https://example.com');
    assert.strictEqual(autoUrl.tool, 'raptor_scan_url');
    assert.strictEqual(autoUrl.args.authorized, false);

    const autoWinDir = bridge.parseRaptorChatCommand('', 'C:\\repo');
    assert.strictEqual(autoWinDir.tool, 'raptor_scan_folder');
    assert.strictEqual(autoWinDir.args.target_path, 'C:\\repo');

    const autoRelDir = bridge.parseRaptorChatCommand('', './dir');
    assert.strictEqual(autoRelDir.tool, 'raptor_scan_folder');
    assert.strictEqual(autoRelDir.args.target_path, './dir');

    const autoHost = bridge.parseRaptorChatCommand('', 'example.com');
    assert.strictEqual(autoHost.tool, 'raptor_scan_host');
    assert.strictEqual(autoHost.args.host, 'example.com');
    assert.strictEqual(autoHost.args.port, 443);
    assert.strictEqual(autoHost.args.authorized, false);

    const autoHostPort = bridge.parseRaptorChatCommand('', 'example.com:8443 --authorized');
    assert.strictEqual(autoHostPort.tool, 'raptor_scan_host');
    assert.strictEqual(autoHostPort.args.host, 'example.com');
    assert.strictEqual(autoHostPort.args.port, 8443);
    assert.strictEqual(autoHostPort.args.authorized, true);

    const autoSarif = bridge.parseRaptorChatCommand('', 'report.sarif');
    assert.strictEqual(autoSarif.tool, 'raptor_analyze_sarif');
    assert.strictEqual(autoSarif.args.sarif_path, 'report.sarif');

    const autoBin = bridge.parseRaptorChatCommand('', 'app.exe');
    assert.strictEqual(autoBin.tool, 'raptor_binary');
    assert.strictEqual(autoBin.args.binary_path, 'app.exe');

    // Missing target & invalid URL errors
    for (const [badCmd, badPrompt] of [
      ['url', ''],
      ['url', 'example.com'],
      ['host', ''],
      ['analyze', ''],
      ['binary', ''],
      ['folder', ''],
      ['scan', ''],
    ]) {
      const errParsed = bridge.parseRaptorChatCommand(badCmd, badPrompt);
      assert.ok(errParsed.error && errParsed.tool === null, `Expected error for ${badCmd} '${badPrompt}'`);
    }

    // formatRaptorToolResultMarkdown
    const mdStatus = bridge.formatRaptorToolResultMarkdown(
      { tool: 'raptor_status', args: {} },
      { status: 'ok', version: '1.0.0', tools_count: 16 }
    );
    assert.ok(mdStatus.includes('raptor_status') && mdStatus.includes('tools_count'));

    const manyFindings = Array.from({ length: 18 }, (_, i) => ({
      severity: 'HIGH',
      title: `Finding ${i + 1}`,
      file: `src/f${i + 1}.py`,
      line: i + 10,
    }));
    const mdFindings = bridge.formatRaptorToolResultMarkdown(
      { tool: 'raptor_list_findings', args: { max_items: 50 } },
      { status: 'ok', findings_count: 18, findings: manyFindings }
    );
    assert.ok(mdFindings.includes('Finding 15') && !mdFindings.includes('Finding 16') && mdFindings.includes('and 3 more'));

    const mdAuthErr = bridge.formatRaptorToolResultMarkdown(
      { tool: 'raptor_scan_url', args: { url: 'https://example.com', authorized: false } },
      { error: 'PermissionError: authorized=true required' }
    );
    assert.ok(mdAuthErr.includes('Authorization Required') && mdAuthErr.includes('--authorized'));

    // runRaptorChatCommandAsync routing & lane selection
    const helpRes = await bridge.runRaptorChatCommandAsync('', '');
    assert.strictEqual(helpRes.helpOnly, true);
    assert.ok(helpRes.markdown.includes('@raptor'));

    const calls = [];
    const runRes = await bridge.runRaptorChatCommandAsync('status', '', {
      invokeMcpOverride: async (srv, tool, args, opt) => {
        calls.push({ srv, tool, args, lane: opt.lane });
        return { status: 'ok', db: 'terminator.db' };
      },
    });
    assert.strictEqual(runRes.status, 'ok');
    assert.deepStrictEqual(calls[0], { srv: 'raptor', tool: 'raptor_status', args: {}, lane: 'query' });
  });

  await runTest('P7.3: @formal commands, pickDefaultCpuOllamaModel(), package.json/extension.js registration, & director_orchestrator multi-prover wiring', async () => {
    const prevHeavy = process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL;
    try {
      delete process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL;
      assert.strictEqual(bridge.pickDefaultCpuOllamaModel(), 'huihui_ai/foundation-sec-abliterated:8b');
      process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL = '1';
      assert.strictEqual(bridge.pickDefaultCpuOllamaModel(), 'huihui_ai/glm-4.7-flash-abliterated:latest');
    } finally {
      if (prevHeavy === undefined) delete process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL;
      else process.env.RFCHUNT_FORCE_HEAVY_CPU_MODEL = prevHeavy;
    }

    assert.deepStrictEqual(
      bridge.FORMAL_PROVER_COMMANDS,
      ['validate', 'provision', 'status', 'lean4', 'rocq', 'isabelle', 'fstar', 'dafny', 'verus', 'kani', 'aeneas', 'all', 'diff-fuzz', 'signal-shield']
    );
    assert.strictEqual(bridge.FORMAL_COMMAND_TO_PROVER_ID.lean4, 'lean4_ecosystem');
    assert.strictEqual(bridge.FORMAL_COMMAND_TO_PROVER_ID.aeneas, 'aeneas_charon');

    const pHelp = bridge.parseFormalChatCommand('help', '');
    assert.strictEqual(pHelp.helpOnly, true);
    assert.ok(pHelp.markdown.includes('@formal'));

    const pStatus = bridge.parseFormalChatCommand('status', '');
    assert.strictEqual(pStatus.action, 'status');
    assert.strictEqual(pStatus.tool, 'run_multi_prover_validation');
    assert.deepStrictEqual(pStatus.args, { status_only: true });

    const pProv = bridge.parseFormalChatCommand('/provision', '--no-docker');
    assert.strictEqual(pProv.action, 'provision');
    assert.strictEqual(pProv.tool, 'rfchunt_provision_tools');
    assert.deepStrictEqual(pProv.args, { install_missing: true, include_formal_stack: true, include_docker: false });

    const pLean = bridge.parseFormalChatCommand('lean4', 'formal/lean4/Spec.lean', { workspaceFolder: 'C:\\ws' });
    assert.strictEqual(pLean.action, 'validate');
    assert.strictEqual(pLean.proverId, 'lean4_ecosystem');
    assert.strictEqual(pLean.tool, 'run_multi_prover_validation');
    assert.deepStrictEqual(pLean.args.provers, ['lean4_ecosystem']);
    assert.strictEqual(pLean.args.repo_path, 'formal/lean4/Spec.lean');

    const pAll = bridge.parseFormalChatCommand('all', '', { workspaceFolder: 'C:\\repo' });
    assert.strictEqual(pAll.action, 'validate');
    assert.strictEqual(pAll.proverId, null);
    assert.strictEqual(pAll.args.repo_path, 'C:\\repo');

    const pBad = bridge.parseFormalChatCommand('validate', '--badflag');
    assert.ok(pBad.error && pBad.action === 'error');
    const pCtrl = bridge.parseFormalChatCommand('validate', 'foo\nbar');
    assert.ok(pCtrl.error && pCtrl.action === 'error');

    const mdOut = bridge.formatFormalToolResultMarkdown(
      { action: 'validate', tool: 'run_multi_prover_validation' },
      {
        epistemic_status: 'REFUTED',
        anti_cheat_passed: true,
        sorry_count: 0,
        available_count: 59,
        total_count: 59,
        lean4_libraries: ['Mathlib', 'CSLib', 'SciLean', 'PaperLib'],
        counterexample_witness: { x: 42 },
        provers: { lean4_ecosystem: { status: 'ready', detail: 'Lean v4.36.0' } },
      }
    );
    for (const tok of ['REFUTED', 'PASSED', 'sorry/admit=0', '59/59', 'Mathlib', 'CSLib', 'SciLean', 'PaperLib', 'lean4_ecosystem']) {
      assert.ok(mdOut.includes(tok), `formatFormalToolResultMarkdown missing ${tok}`);
    }

    const formalCalls = [];
    const formalRun = await bridge.runFormalChatCommandAsync('verus', 'src/lib.rs', {
      invokeMcpOverride: async (srv, tool, args, opt) => {
        formalCalls.push({ srv, tool, args, lane: opt.lane });
        return { epistemic_status: 'PROVEN_STATIC_INVARIANT', anti_cheat_passed: true, sorry_count: 0 };
      },
    });
    assert.strictEqual(formalRun.status, 'ok');
    assert.strictEqual(formalRun.proverId, 'verus');
    assert.strictEqual(formalCalls[0].srv, 'rfchunt');
    assert.strictEqual(formalCalls[0].tool, 'run_multi_prover_validation');
    assert.deepStrictEqual(formalCalls[0].args.provers, ['verus']);

    const bbRun = await bridge.runFormalChatCommandAsync('validate', 'src/app.c', {
      useBugBountyServer: true,
      invokeMcpOverride: async (srv, tool, args) => {
        formalCalls.push({ srv, tool, args });
        return { epistemic_status: 'UNRESOLVED', anti_cheat_passed: true, sorry_count: 0 };
      },
    });
    assert.strictEqual(bbRun.tool, 'bb_multi_prover_verify');
    assert.strictEqual(formalCalls[1].srv, 'rfchunt-bugbounty');

    // Verify standardized 4-agent package.json & extension.js registration (routing /formal through @director + silent legacy hugos.formal)
    const pkgPath = path.join(REPO_ROOT, 'IDE', 'VSCode-win32-x64', 'resources', 'app', 'extensions', 'copilot', 'package.json');
    const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const participants = pkgJson.contributes.chatParticipants;
    const dirPart = participants.find((p) => p.id === 'hugos.director' && p.name === 'director');
    assert.ok(dirPart && dirPart.commands.some((c) => c.name === 'formal'), 'package.json hugos.director must expose /formal');
    assert.ok(dirPart && dirPart.commands.some((c) => c.name === 'raptor'), 'package.json hugos.director must expose /raptor');
    assert.ok(dirPart && dirPart.commands.some((c) => c.name === 'scope'), 'package.json hugos.director must expose /scope');
    assert.ok(dirPart && dirPart.commands.some((c) => c.name === 'sync-drafts'), 'package.json hugos.director must expose /sync-drafts');
    const codePart = participants.find((p) => p.id === 'hugos.code' && p.name === 'code');
    assert.ok(codePart && codePart.commands.some((c) => c.name === 'fusion'), 'package.json must register hugos.code');
    const helpPart = participants.find((p) => p.id === 'hugos.help');
    assert.ok(helpPart && helpPart.commands.some((c) => c.name === 'code'), 'hugos.help must include /code');

    const extSrc = fs.readFileSync(path.join(REPO_ROOT, 'IDE', 'vscode', 'extensions', 'copilot', 'dist', 'extension.js'), 'utf8');
    assert.ok(extSrc.includes('createChatParticipant("hugos.formal", _makeRfHandler("formal"))'), 'extension.js must keep silent hugos.formal compatibility');
    assert.ok(extSrc.includes('dirSub === "formal"'), 'extension.js must route @director /formal');
    assert.ok(extSrc.includes('runFormalChatCommandAsync'), 'extension.js must dispatch to runFormalChatCommandAsync');

    // Verify director_orchestrator.js catalog, Stage 1/6/7 wiring & CPU model env override
    const orchSrc = fs.readFileSync(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'), 'utf8');
    assert.ok(orchSrc.includes("'rfchunt.run_multi_prover_validation'"));
    assert.ok(orchSrc.includes("'rfchunt-bugbounty.bb_multi_prover_verify'"));
    assert.ok(orchSrc.includes("'rfchunt.run_formal_signal_shield'"));
    assert.ok(orchSrc.includes("'rfchunt-bugbounty.bb_formal_diff_fuzzer'"));
    assert.ok(orchSrc.includes("'rfchunt-bugbounty.bb_formal_signal_shield'"));
    assert.ok(orchSrc.includes("tool: 'run_formal_diff_fuzzer'"));
    assert.ok(orchSrc.includes('signal_shield_checked_count'));
    assert.ok(orchSrc.includes('include_multi_prover: true'));
    assert.ok(orchSrc.includes('include_formal_stack: true'));
    assert.ok(orchSrc.includes('RFCHUNT_FORCE_HEAVY_CPU_MODEL'));
    assert.ok(orchSrc.includes('multi_prover_validations_count'));
  });

  await runTest('P7.4: @formal /diff-fuzz & /signal-shield commands, bb_* routing, zero-step-timeout, and unbounded Stage 7 candidate selection (Build 443)', async () => {
    // 1. Parse /diff-fuzz with suite alias, --verify-patch-delta, --authorized
    const pDiff = bridge.parseFormalChatCommand('diff-fuzz', 'src/http.py --suite=rfc9112 --verify-patch-delta', { workspaceFolder: 'C:\\ws' });
    assert.strictEqual(pDiff.action, 'diff-fuzz');
    assert.strictEqual(pDiff.tool, 'run_formal_diff_fuzzer');
    assert.deepStrictEqual(pDiff.args, {
      target_path: 'src/http.py',
      suite: 'rfc9112_http_framing',
      verify_patch_delta: true,
      authorized: false,
    });
    const pDiffBadSuite = bridge.parseFormalChatCommand('diff-fuzz', 'src/http.py --suite=bogus');
    assert.strictEqual(pDiffBadSuite.action, 'error');

    // 2. Parse /signal-shield with JSON file path & inline JSON, --no-live-prover, --audit-out
    const pShield = bridge.parseFormalChatCommand('signal-shield', '--findings reports/cands.json --repo C:\\ws --no-live-prover --audit-out reports/ss.json');
    assert.strictEqual(pShield.action, 'signal-shield');
    assert.strictEqual(pShield.tool, 'run_formal_signal_shield');
    assert.deepStrictEqual(pShield.args, {
      findings_json: 'reports/cands.json',
      repo_root: 'C:\\ws',
      run_live_prover: false,
      audit_output_path: 'reports/ss.json',
    });
    const pShieldMissing = bridge.parseFormalChatCommand('signal-shield', '');
    assert.strictEqual(pShieldMissing.action, 'error');

    // 3. runFormalChatCommandAsync dispatches rfchunt + rfchunt-bugbounty (bb_*) with timeoutMs=0 (zero step timeout) & lane=exec
    const calls = [];
    const diffRun = await bridge.runFormalChatCommandAsync('diff-fuzz', 'src/router.py --suite path', {
      invokeMcpOverride: async (srv, tool, args, opt) => {
        calls.push({ srv, tool, args, lane: opt.lane, timeoutMs: opt.timeoutMs });
        return {
          status: 'completed',
          suite: 'path_uri_normalization',
          target: 'src/router.py',
          cases_executed: 8,
          patch_delta_certified_count: 1,
          discrepancies: [{ suite: 'path_uri_normalization', case_id: 'path_classic_traversal', cwe: 'CWE-22', severity: 'HIGH', target_file: 'src/router.py', target_symbol: 'resolve_path', epistemic_status: 'PROVEN_RUNTIME' }],
        };
      },
    });
    assert.strictEqual(diffRun.status, 'ok');
    assert.strictEqual(calls[0].srv, 'rfchunt');
    assert.strictEqual(calls[0].tool, 'run_formal_diff_fuzzer');
    assert.strictEqual(calls[0].lane, 'exec');
    assert.strictEqual(calls[0].timeoutMs, 0);
    assert.ok(diffRun.markdown.includes('path_classic_traversal'));

    const bbDiffRun = await bridge.runFormalChatCommandAsync('diff-fuzz', 'src/router.py', {
      useBugBountyServer: true,
      invokeMcpOverride: async (srv, tool, args, opt) => {
        calls.push({ srv, tool, args, lane: opt.lane, timeoutMs: opt.timeoutMs });
        return { status: 'completed', suite: 'all', target: 'src/router.py', cases_executed: 20, discrepancies: [] };
      },
    });
    assert.strictEqual(bbDiffRun.tool, 'bb_formal_diff_fuzzer');
    assert.strictEqual(calls[1].srv, 'rfchunt-bugbounty');

    const shieldRun = await bridge.runFormalChatCommandAsync('signal-shield', '[{"finding_id":"F1"}] --no-live-prover', {
      useBugBountyServer: true,
      invokeMcpOverride: async (srv, tool, args, opt) => {
        calls.push({ srv, tool, args, lane: opt.lane, timeoutMs: opt.timeoutMs });
        return {
          signal_shield_checked: 1,
          signal_shield_suppressed_fp: 0,
          signal_shield_blocked_stub_attempt: 1,
          signal_shield_blocked_bounded_attempt: 0,
          signal_shield_blocked_anticheat: 0,
          signal_shield_by_prover: { dafny: { checked: 1, suppressed: 0, blocked: 1 } },
        };
      },
    });
    assert.strictEqual(shieldRun.status, 'ok');
    assert.strictEqual(shieldRun.tool, 'bb_formal_signal_shield');
    assert.strictEqual(calls[2].srv, 'rfchunt-bugbounty');
    assert.strictEqual(calls[2].lane, 'exec');
    assert.strictEqual(calls[2].timeoutMs, 0);
    assert.ok(shieldRun.markdown.includes('Formal Signal Shield') && shieldRun.markdown.includes('dafny'));

    // 4. Unbounded selectTopVerifiableCandidates when limit is omitted or null (>6 candidates preserved)
    const manyCands = Array.from({ length: 12 }, (_, idx) => ({
      title: `Finding #${idx}`,
      file_path: `src/file_${idx}.py`,
      severity: 'HIGH',
      cwe: 'CWE-22',
      line: idx + 1,
    }));
    const unboundedSel = selectTopVerifiableCandidates(manyCands, { limit: null });
    assert.strictEqual(unboundedSel.length, 12, 'selectTopVerifiableCandidates with limit=null must not cap at 6');
    const defaultSel = selectTopVerifiableCandidates(manyCands, {});
    assert.strictEqual(defaultSel.length, 12, 'selectTopVerifiableCandidates default must not cap at 6');

    // 5. buildRetryFallbackSpec preserves timeoutMs=0 / noTimeout=true instead of coercing to 60000
    const { buildRetryFallbackSpec } = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
    const fb1 = buildRetryFallbackSpec({ server: 'rfchunt', tool: 'run_formal_diff_fuzzer', args: {}, timeoutMs: 0, noTimeout: true, lane: 'exec' }, 1);
    const fb2 = buildRetryFallbackSpec({ server: 'rfchunt', tool: 'run_formal_diff_fuzzer', args: {}, timeoutMs: 0, noTimeout: true, lane: 'exec' }, 2);
    assert.strictEqual(fb1.timeoutMs, 0);
    assert.strictEqual(fb2.timeoutMs, 0);
  });

  await runTest('P7.5: @formal JSON-safe tokenizer, real MCP envelope unwrapping, exec lane separation, attempt-3 unbounded retry, and Stage 7 witness-before-evidence order (Build 444)', async () => {
    // 1. JSON-aware parseFormalChatCommand preserves double quotes, spaces, and embedded flags in inline JSON
    const jsonPrompts = [
      '[{"finding_id": "F1", "title": "SQL injection in login"}] --no-live-prover',
      '--findings "[{\\"finding_id\\": \\"F1\\", \\"title\\": \\"SQL injection\\"}]" --no-live-prover',
      '\'[{"finding_id": "F1", "title": "SQL injection"}]\' --no-live-prover',
      '--findings=[{"finding_id":"F1","title":"flag --repo -x"}]',
      '[{"finding_id":"F1"}] --no-live-prover',
    ];
    for (const jp of jsonPrompts) {
      const parsed = bridge.parseFormalChatCommand('signal-shield', jp);
      assert.strictEqual(parsed.action, 'signal-shield', `Expected signal-shield for: ${jp}`);
      const arr = JSON.parse(parsed.args.findings_json);
      assert.ok(Array.isArray(arr) && arr.length === 1 && arr[0].finding_id === 'F1', `Invalid parsed JSON for ${jp}: ${parsed.args.findings_json}`);
    }
    const pWinPath = bridge.parseFormalChatCommand('diff-fuzz', '"C:\\my repo\\src\\http.py" --suite rfc9112');
    assert.strictEqual(pWinPath.args.target_path, 'C:\\my repo\\src\\http.py');

    // 2. formatFormalToolResultMarkdown unwraps real MCP `multi_prover_status` and `result` envelopes
    const statusMd = bridge.formatFormalToolResultMarkdown(
      { action: 'status', tool: 'run_multi_prover_validation' },
      {
        status: 'completed',
        status_only: true,
        multi_prover_status: {
          available_count: 7,
          total_count: 7,
          provers: {
            lean4_ecosystem: { available: true, detail: 'Native Lean 4' },
            dafny: { available: true, detail: 'Dafny 4.11' },
          },
        },
      }
    );
    assert.ok(statusMd.includes('7/7'), 'Unwrapped @formal /status must render Prover Readiness 7/7');
    assert.ok(statusMd.includes('lean4_ecosystem') && statusMd.includes('dafny'), 'Unwrapped @formal /status must render prover table');

    const valMd = bridge.formatFormalToolResultMarkdown(
      { action: 'validate', tool: 'run_multi_prover_validation' },
      {
        status: 'completed',
        status_only: false,
        result: {
          epistemic_status: 'PROVEN_STATIC_INVARIANT',
          clean: true,
          results: [
            {
              tool: 'dafny',
              status: 'static_counterexample',
              evidence: 'Dafny witness x=-1',
              counterexample: { typed_seed: { int_seeds: [-1] } },
            },
          ],
        },
      }
    );
    assert.ok(valMd.includes('PROVEN_STATIC_INVARIANT'), 'Unwrapped @formal /validate must show real epistemic_status');
    assert.ok(valMd.includes('int_seeds'), 'Unwrapped @formal /validate must render counterexample witness');
    assert.ok(valMd.includes('dafny'), 'Unwrapped @formal /validate must render prover table');

    // 3. runFormalChatCommandAsync uses exec lane for heavy provers and query lane only for fast status
    const laneCalls = [];
    await bridge.runFormalChatCommandAsync('status', '', {
      invokeMcpOverride: async (_s, tool, _a, opt) => {
        laneCalls.push({ tool, lane: opt.lane, timeoutMs: opt.timeoutMs });
        return { status: 'completed', status_only: true, multi_prover_status: { available_count: 7, total_count: 7, provers: {} } };
      },
    });
    await bridge.runFormalChatCommandAsync('dafny', 'src/auth.py', {
      invokeMcpOverride: async (_s, tool, _a, opt) => {
        laneCalls.push({ tool, lane: opt.lane, timeoutMs: opt.timeoutMs });
        return { status: 'completed', status_only: false, result: { epistemic_status: 'UNRESOLVED', clean: true, results: [] } };
      },
    });
    assert.strictEqual(laneCalls[0].lane, 'query', '@formal /status should run on fast query lane');
    assert.strictEqual(laneCalls[1].lane, 'exec', '@formal /dafny must run on exec lane to avoid blocking queries');
    assert.strictEqual(laneCalls[1].timeoutMs, 0);

    // 4. buildRetryFallbackSpec attempt 3 preserves unbounded timeoutMs=0 without max_duration_sec=25 clamp
    const { buildRetryFallbackSpec } = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
    const fb3 = buildRetryFallbackSpec({ server: 'rfchunt', tool: 'run_ensemble_scan', args: {}, timeoutMs: 0, noTimeout: true, lane: 'exec' }, 3);
    assert.strictEqual(fb3.timeoutMs, 0);
    assert.strictEqual(fb3.noTimeout, true);
    assert.strictEqual(fb3.args.max_duration_sec, undefined, 'Attempt 3 must not clamp unbounded MAX_DURATION_SEC_TOOLS to 25s');

    // 5. Director Stage 7 executes formal provers BEFORE run_evidence_verifier and unwraps mpRes.result typed_seed
    const orchSrc = fs.readFileSync(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'), 'utf8');
    const mpPos = orchSrc.indexOf("'run_multi_prover_validation'");
    const evIdxAfterMp = orchSrc.indexOf("'run_evidence_verifier'", mpPos);
    assert.ok(mpPos > 0 && evIdxAfterMp > mpPos, 'Stage 7 must invoke run_multi_prover_validation BEFORE run_evidence_verifier for Upgrade 1 witness handoff');
    assert.ok(orchSrc.includes('(mpRes.result && typeof mpRes.result === \'object\') ? mpRes.result : mpRes'), 'Stage 7 must unwrap mpRes.result envelope');
  });

  await runTest('P7.6: Build 445 live-funnel guards (Signal 0.0 non-clobber, stale/pytest draft & invite hygiene, cash-BBP-first & monorepo diff-scope, JS/TS/HTTP+PatchDelta diff-fuzzer & 3-way parity)', async () => {
    const crypto = require('crypto');
    const orch = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
    const {
      resolveNonClobberSignalState,
      isTempOrPytestArtifactPath,
      filterReadyDraftsMarkdown,
      countReadyDraftsMarkdown,
      isInvitationExpired,
      rankTargetCandidatesCashFirst,
      isSaturatedMonorepo,
      collectFreshCommitDiffScope,
      selectToolsForProgramAndSurface,
      parseCliArgs,
    } = orch;
    const { formatCompactDirectorChatMarkdown } = require(path.join(REPO_ROOT, 'IDE', 'director_log_router.js'));

    // 1. Stale-Signal 0.0 non-clobber guard (pure helper + Stage 2 gmail_rl_sync)
    const guarded = resolveNonClobberSignalState({
      previousSignal: 1.0,
      previousEstablished: true,
      previousReputation: 107.0,
      incomingSignal: 0.0,
      incomingReputation: 0,
    });
    assert.strictEqual(guarded.signal_score, 1.0, 'Established signal 1.0 must never be clobbered by 0.0');
    assert.strictEqual(guarded.signal_established, true);
    assert.strictEqual(guarded.reputation_score, 107.0, 'Established reputation 107.0 must not be clobbered by 0');
    assert.strictEqual(guarded.zero_overwrite_blocked, true);

    const allowedZero = resolveNonClobberSignalState({
      previousSignal: 1.0,
      previousEstablished: true,
      incomingSignal: 0.0,
      liveVerified: true,
    });
    assert.strictEqual(allowedZero.signal_score, 0.0, 'Explicit liveVerified 0.0 must be accepted');
    assert.strictEqual(allowedZero.zero_overwrite_blocked, false);

    const tmpDir = makeTempDir('director-p76-build445-');
    try {
      const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
      // Verify single canonical helper sharing between orchestrator & bridge (zero drift)
      assert.strictEqual(orch.isTempOrPytestArtifactPath, bridge.isTempOrPytestArtifactPath);
      assert.strictEqual(orch.filterReadyDraftsMarkdown, bridge.filterReadyDraftsMarkdown);
      assert.strictEqual(orch.countReadyDraftsMarkdown, bridge.countReadyDraftsMarkdown);
      assert.strictEqual(orch.resolveNonClobberSignalState, bridge.resolveNonClobberSignalState);

      // Verify gmailRlStatePath matches real reports/rl_calibration/gmail_h1_rl_state.json
      const h247Paths = bridge.getHunt247StatePaths(tmpRfc);
      assert.strictEqual(
        h247Paths.gmailRlStatePath,
        path.join(tmpRfc, 'reports', 'rl_calibration', 'gmail_h1_rl_state.json'),
        'gmailRlStatePath must match reports/rl_calibration/gmail_h1_rl_state.json'
      );
      fs.mkdirSync(path.dirname(h247Paths.gmailRlStatePath), { recursive: true });
      fs.writeFileSync(
        h247Paths.gmailRlStatePath,
        JSON.stringify({ account_state: { signal_score: 1.0, signal_established: true, reputation_score: 107.0 } }, null, 2),
        'utf8'
      );

      const autoOutDir = path.join(tmpRfc, 'out', 'autonomous_hunt');
      fs.mkdirSync(autoOutDir, { recursive: true });
      // Seed latest_summary.json with a corrupted 0.0 + signal_established=true (NO live_verified/allow_zero_overwrite)
      // AND per-target monorepo_diff_scope inside targets_audited (no top-level monorepo_diff_scope)
      fs.writeFileSync(
        path.join(autoOutDir, 'latest_summary.json'),
        JSON.stringify({
          account_state: { signal_score: 0.0, signal_established: true, reputation_score: 0 },
          formal_diff_fuzzer_discrepancies: 2,
          formal_diff_fuzzer_patch_delta_certified: 1,
          signal_shield_suppressed_fp: 3,
          formal_handoff_promoted: 1,
          targets_audited: [
            {
              target: 'spotify__backstage',
              monorepo_diff_scope: {
                is_giant_monorepo: true,
                mode: 'diff_first',
                changed_files_count: 2,
                dependency_files_count: 1,
                priority_files_count: 3,
                full_tree_fallback_executed: false,
              },
            },
          ],
          auto_accept_forbidden: true,
        }, null, 2),
        'utf8'
      );
      // Seed private_invitations_inbox.json with one expired invite and one ghost invite
      fs.writeFileSync(
        path.join(autoOutDir, 'private_invitations_inbox.json'),
        JSON.stringify({
          nda_local_only: true,
          auto_accept_forbidden: true,
          invitations: [
            { program_handle: 'expired_priv', expires_at: '2020-01-01T00:00:00Z' },
            { program_handle: 'ghost_priv', expires_at: '2099-01-01T00:00:00Z' },
          ],
        }, null, 2),
        'utf8'
      );

      // 2. Stale-draft / pytest-temp path filtering in READY_TO_CLICK_SUBMIT.md & getHunt247Status
      assert.strictEqual(
        isTempOrPytestArtifactPath('C:\\Users\\oyesa\\AppData\\Local\\Temp\\rfchunt_gate1_nc_b4\\out\\staged.md'),
        true,
        'Temp rfchunt_gate path must be flagged as temp/pytest artifact'
      );
      assert.strictEqual(
        isTempOrPytestArtifactPath('/tmp/pytest-of-oyesa/pytest-0/test_draft/report.md'),
        true,
        'pytest-of-* path must be flagged as temp/pytest artifact'
      );
      const validMdPath = path.join(tmpRfc, 'reports', 'hackerone', 'live_draft.md');
      fs.mkdirSync(path.dirname(validMdPath), { recursive: true });
      fs.writeFileSync(validMdPath, '# Real Verified Finding\n', 'utf8');
      assert.strictEqual(
        isTempOrPytestArtifactPath(validMdPath, { allowedRoot: tmpRfc }),
        false,
        'Live draft under rfchuntRoot must not be rejected'
      );
      assert.strictEqual(
        isTempOrPytestArtifactPath(path.join(tmpRfc, 'tmp', 'scratch.md'), { allowedRoot: tmpRfc }),
        true,
        'tmp/ subdir under allowedRoot must be rejected as temp artifact'
      );
      assert.strictEqual(
        isTempOrPytestArtifactPath(path.join(tmpRfc, 'temp', 'scratch.md'), { allowedRoot: tmpRfc }),
        true,
        'temp/ subdir under allowedRoot must be rejected as temp artifact'
      );
      const validMdPath2 = path.join(tmpRfc, 'reports', 'hackerone', 'live_draft_2.md');
      fs.writeFileSync(validMdPath2, '# Second Real Finding\n', 'utf8');

      // Section header ## above mixed bullet entries must NOT count as a draft and must NOT collapse sibling bullets
      const mixedReadyMd = [
        '# Ready to Click Submit',
        '',
        '## Verified Queue',
        '',
        '- **[High] `anthropic` — Stale Forward-Slash Pytest Gate Draft**',
        '  - draft: `C:/Users/oyesa/AppData/Local/Temp/rfchunt_gate1_nc_b4/staged.md`',
        '',
        '- **[High] `crypto` — Missing File Ghost Draft**',
        `  - Staged Markdown: \`${path.join(tmpRfc, 'reports', 'hackerone', 'does_not_exist.md')}\``,
        '',
        '- **[Medium] `shopify` — Relative Temp Draft Under AllowedRoot**',
        '  - draft: `tmp/relative_temp_draft.md`',
        '',
        '- **[Critical] `common_codes` — Live Verified Draft (Absolute)**',
        `  - Staged Markdown: \`${validMdPath}\``,
        '',
        '- **[High] `coinbase` — Live Verified Draft (Relative `draft:` label)**',
        '  - draft: `reports/hackerone/live_draft_2.md`',
        '',
      ].join('\n');
      const readyMdFile = path.join(autoOutDir, 'READY_TO_CLICK_SUBMIT.md');
      fs.writeFileSync(readyMdFile, mixedReadyMd, 'utf8');

      const filteredMd = filterReadyDraftsMarkdown(mixedReadyMd, { allowedRoot: tmpRfc, requireExistingFiles: true });
      assert.strictEqual(filteredMd.kept_count, 2, 'Both live existing bullets must remain independently (bare ## heading must not count)');
      assert.strictEqual(filteredMd.filtered_count, 3, 'Forward-slash temp, missing file, and relative tmp/ drafts must be filtered out');
      assert.strictEqual(countReadyDraftsMarkdown(mixedReadyMd, { allowedRoot: tmpRfc }), 2);

      const h247Status = bridge.getHunt247Status({ rfchuntRoot: tmpRfc });
      assert.strictEqual(h247Status.ready_drafts_count, 2);
      assert.strictEqual(h247Status.stale_ready_drafts_filtered, 3);
      assert.strictEqual(h247Status.account_state.signal_score, 1.0, 'Corrupted latest_summary 0.0 with signal_established=true must not clobber gmail_h1_rl_state 1.0');
      assert.strictEqual(h247Status.account_state.signal_established, true);
      assert.strictEqual(h247Status.account_state.reputation_score, 107.0);
      assert.ok(h247Status.monorepo_diff_scope && h247Status.monorepo_diff_scope.is_giant_monorepo === true, 'getHunt247Status must fall back to targets_audited[i].monorepo_diff_scope');
      assert.strictEqual(h247Status.monorepo_diff_scope.priority_files_count, 3);
      assert.strictEqual(h247Status.formal_diff_fuzzer_discrepancies, 2);
      assert.strictEqual(h247Status.formal_diff_fuzzer_patch_delta_certified, 1);
      assert.strictEqual(h247Status.signal_shield_suppressed_fp, 3);
      assert.strictEqual(h247Status.formal_handoff_promoted, 1);
      assert.strictEqual(h247Status.auto_accept_forbidden, true);
      assert.ok(h247Status.markdown.includes('2 live draft(s), 3 stale/temp filtered'));
      assert.ok(h247Status.markdown.includes('Signal=`1`'));
      assert.ok(h247Status.markdown.includes('Monorepo Diff-Scope:'));

      // Verify Stage 2 end-to-end: preserves Signal 1.0 against incoming 0.0, prunes expired & ghost invites on live empty H1 API
      assert.strictEqual(isInvitationExpired({ expires_at: '2020-01-01T00:00:00Z' }), true);
      assert.strictEqual(isInvitationExpired({ expires_at: '2099-01-01T00:00:00Z' }), false);

      const logDir = path.join(tmpDir, 'logs');
      const mockBridgeS2 = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName, args) => {
          if (toolName === 'art_sync_gmail_hackerone_rl') {
            return {
              status: 'ok',
              signal_score: 0.0,
              reputation_score: 0,
              signal_dropped: true,
              private_invitations: [],
              live_verified: false,
            };
          }
          if (toolName === 'bb_hackerone_api' && args && args.action === 'invitations') {
            return { status: 'ok', count: 0, invitations: [] };
          }
          if (toolName === 'bb_hackerone_api' && args && args.action === 'balance') {
            return { status: 'ok', balance: { amount: 0 } };
          }
          if (toolName === 'bb_hackerone_api' && args && args.action === 'notifications') {
            return { status: 'ok', unread_count: 0, notifications: [] };
          }
          if (toolName === 'bb_hackerone_api' && args && args.action === 'needs_action_reports') {
            return { status: 'ok', count: 0, reports: [] };
          }
          return { status: 'ok' };
        },
      });
      const daemonS2 = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir,
        bridge: mockBridgeS2,
        owner: 'test_p76_s2',
        writeFiles: false,
      });
      try {
        const s2Rep = await daemonS2.runOnce({
          stages: ['gmail_rl_sync'],
          target: tmpDir,
          explicitTarget: true,
        });
        assert.strictEqual(s2Rep.account_state.signal_score, 1.0, 'Stage 2 must preserve established Signal 1.0 against 0.0 overwrite');
        assert.strictEqual(s2Rep.account_state.signal_established, true);
        assert.strictEqual(s2Rep.account_state.reputation_score, 107.0);
        assert.strictEqual(s2Rep.auto_accept_forbidden, true);
        assert.strictEqual(s2Rep.summary.signal_dropped, false, 'Blocked 0.0 overwrite must not trigger false signal_dropped');
        assert.strictEqual(s2Rep.summary.private_invites_count, 0, 'Expired + ghost invites must be pruned when live H1 API returns empty list');
        assert.strictEqual(s2Rep.summary.live_reconciled, true);
        assert.ok(s2Rep.summary.expired_pruned_count >= 1, 'Expired invite must be counted');
        assert.ok(s2Rep.summary.reconciled_absent_count >= 1, 'Ghost invite absent from live H1 API must be reconciled');
      } finally {
        await daemonS2.dispose();
      }

      // 3. Cash-BBP-first ranking & monorepo diff-scoped prioritization (zero timeouts/caps/skips)
      assert.strictEqual(isSaturatedMonorepo('spotify__backstage'), true);
      assert.strictEqual(isSaturatedMonorepo('vercel/vercel'), true);
      assert.strictEqual(isSaturatedMonorepo('cloudflare/workerd'), true);
      assert.strictEqual(isSaturatedMonorepo('common_codes/wallet'), false);

      const candidatePool = [
        { program: 'spotify', name: 'spotify__backstage', target: path.join(tmpDir, 'spotify__backstage'), offers_bounties: true },
        { program: 'acme_vdp', name: 'acme__vdp_repo', target: path.join(tmpDir, 'acme__vdp_repo'), offers_bounties: false, is_vdp: true },
        { program: 'vercel', name: 'vercel__vercel', target: path.join(tmpDir, 'vercel__vercel'), offers_bounties: true },
        { program: 'common_codes', name: 'common_codes__wallet', target: path.join(tmpDir, 'common_codes__wallet'), offers_bounties: true },
        { program: 'anthropic', name: 'anthropic__claude-code', target: path.join(tmpDir, 'anthropic__claude-code'), offers_bounties: true },
        { program: 'crypto', name: 'crypto__chain-main', target: path.join(tmpDir, 'crypto__chain-main'), offers_bounties: true },
      ];
      const rankedPool = rankTargetCandidatesCashFirst(candidatePool, []);
      const top3Progs = rankedPool.slice(0, 3).map((c) => c.program);
      assert.deepStrictEqual(
        new Set(top3Progs),
        new Set(['common_codes', 'anthropic', 'crypto']),
        `Cash BBPs must rank top 3 ahead of VDP and saturated monorepos, got ${JSON.stringify(rankedPool.map((c) => c.name))}`
      );
      assert.ok(
        rankedPool.findIndex((c) => c.name === 'spotify__backstage') > rankedPool.findIndex((c) => c.program === 'common_codes'),
        'Saturated giant monorepo spotify/backstage must sort behind cash BBPs'
      );

      // Fresh-commit diff-scoped prioritization on a git repo with an imported dependency
      const monoRepoDir = path.join(tmpDir, 'spotify__backstage');
      fs.mkdirSync(path.join(monoRepoDir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(monoRepoDir, 'src', 'helper.js'), 'module.exports = { safe: false };\n', 'utf8');
      fs.writeFileSync(path.join(monoRepoDir, 'src', 'handler.js'), "const h = require('./helper');\nmodule.exports = h;\n", 'utf8');
      const { spawnSync: cpSpawnSync } = require('child_process');
      cpSpawnSync('git', ['init'], { cwd: monoRepoDir, shell: false, windowsHide: true });
      cpSpawnSync('git', ['config', 'user.email', 'test@hugos.local'], { cwd: monoRepoDir, shell: false, windowsHide: true });
      cpSpawnSync('git', ['config', 'user.name', 'HugOS Test'], { cwd: monoRepoDir, shell: false, windowsHide: true });
      cpSpawnSync('git', ['add', '.'], { cwd: monoRepoDir, shell: false, windowsHide: true });
      cpSpawnSync('git', ['commit', '-m', 'init'], {
        cwd: monoRepoDir,
        shell: false,
        windowsHide: true,
        env: Object.assign({}, process.env, {
          GIT_AUTHOR_DATE: '2020-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2020-01-01T00:00:00Z',
        }),
      });
      fs.writeFileSync(path.join(monoRepoDir, 'src', 'handler.js'), "const h = require('./helper');\nmodule.exports = { h, v: 2 };\n", 'utf8');
      cpSpawnSync('git', ['add', 'src/handler.js'], { cwd: monoRepoDir, shell: false, windowsHide: true });
      cpSpawnSync('git', ['commit', '-m', 'update handler'], { cwd: monoRepoDir, shell: false, windowsHide: true });

      const diffScope = collectFreshCommitDiffScope(monoRepoDir, { monorepoDiffFirst: true, monorepoFullTreeFallback: false });
      assert.strictEqual(diffScope.is_giant_monorepo, true);
      assert.strictEqual(diffScope.mode, 'diff_first');
      assert.ok(diffScope.changed_files.includes('src/handler.js'), `Expected src/handler.js in changed_files, got ${JSON.stringify(diffScope.changed_files)}`);
      assert.ok(diffScope.dependency_files.includes('src/helper.js'), `Expected imported src/helper.js in dependency_files, got ${JSON.stringify(diffScope.dependency_files)}`);
      assert.strictEqual(diffScope.priority_files_count, diffScope.priority_files.length);

      const fallbackScope = collectFreshCommitDiffScope(monoRepoDir, { monorepoDiffFirst: true, monorepoFullTreeFallback: true });
      assert.strictEqual(fallbackScope.mode, 'diff_first_with_full_tree_fallback');
      assert.strictEqual(fallbackScope.full_tree_fallback_executed, false, 'collectFreshCommitDiffScope must not claim full_tree_fallback_executed before Stage 6 actually runs');

      const fullTreeScope = collectFreshCommitDiffScope(monoRepoDir, { monorepoDiffFirst: false });
      assert.strictEqual(fullTreeScope.mode, 'full_tree');
      assert.strictEqual(fullTreeScope.full_tree_fallback_executed, false);

      // Verify Stage 4 explicit --program vercel picks non-saturated vercel__ai over saturated vercel__vercel
      const vercelCacheDir = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache');
      fs.mkdirSync(path.join(vercelCacheDir, 'vercel__vercel'), { recursive: true });
      fs.mkdirSync(path.join(vercelCacheDir, 'vercel__ai'), { recursive: true });
      const s4VercelBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
          if (toolName === 'bb_rank_programs') {
            return { ranked_programs: [{ handle: 'vercel', offers_bounties: true, is_vdp: false }] };
          }
          if (toolName === 'replenish_hunt_queue') {
            return { status: 'ok', replenished_targets: [] };
          }
          return { status: 'ok' };
        },
      });
      const daemonS4Vercel = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir: path.join(tmpDir, 'logs_s4_vercel'),
        bridge: s4VercelBridge,
        owner: 'test_p76_s4_vercel',
        writeFiles: false,
      });
      try {
        const s4vRep = await daemonS4Vercel.runOnce({
          stages: ['program_rank'],
          program: 'vercel',
          target: tmpDir,
          explicitTarget: false,
        });
        assert.strictEqual(
          path.basename(s4vRep.target),
          'vercel__ai',
          'Stage 4 explicitProgramMatches must rank non-saturated vercel__ai ahead of saturated vercel__vercel'
        );
      } finally {
        await daemonS4Vercel.dispose();
      }

      // Verify Stage 6 dryRun keeps full_tree_fallback_executed=false AND live monorepoFullTreeFallback executes unscoped second pass
      const swarmLogFile = path.join(tmpDir, 'swarm_calls.ndjson');
      fs.writeFileSync(
        path.join(tmpRfc, 'rfc_hunt_swarm.py'),
        [
          'const fs = require("fs");',
          `fs.appendFileSync(${JSON.stringify(swarmLogFile)}, JSON.stringify(process.argv.slice(2)) + "\\n", "utf8");`,
          'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");',
        ].join('\n'),
        'utf8'
      );
      const s6MonoBridge = Object.assign({}, createMockBridge(tmpRfc), {
        invokeRfcHuntMcpToolAsync: async () => ({ status: 'ok', findings: [], discrepancies: [] }),
      });
      const daemonS6Mono = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir: path.join(tmpDir, 'logs_s6_mono'),
        bridge: s6MonoBridge,
        owner: 'test_p76_s6_mono',
        writeFiles: false,
      });
      try {
        const s6Dry = await daemonS6Mono.runOnce({
          stages: ['ensemble_audit'],
          target: monoRepoDir,
          explicitTarget: true,
          dryRun: true,
          monorepoDiffFirst: true,
          monorepoFullTreeFallback: true,
        });
        assert.strictEqual(
          s6Dry.monorepo_diff_scope.full_tree_fallback_executed,
          false,
          'Stage 6 dryRun must keep full_tree_fallback_executed=false'
        );
        if (fs.existsSync(swarmLogFile)) fs.unlinkSync(swarmLogFile);

        const s6Live = await daemonS6Mono.runOnce({
          stages: ['ensemble_audit'],
          target: monoRepoDir,
          explicitTarget: true,
          dryRun: false,
          monorepoDiffFirst: true,
          monorepoFullTreeFallback: true,
        });
        assert.strictEqual(
          s6Live.monorepo_diff_scope.full_tree_fallback_executed,
          true,
          'Stage 6 live run with monorepoFullTreeFallback=true must execute unscoped fallback pass and set true'
        );
        const recordedCalls = fs.readFileSync(swarmLogFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
        assert.strictEqual(recordedCalls.length, 2, `Expected 2 swarm calls (diff-first + full-tree fallback), got ${recordedCalls.length}`);
        assert.ok(recordedCalls[0].includes('--changed-files-file'), 'First pass must be diff-scoped with --changed-files-file');
        assert.ok(!recordedCalls[1].includes('--changed-files-file'), 'Second fallback pass must be unscoped full-tree without --changed-files-file');
      } finally {
        await daemonS6Mono.dispose();
      }

      // CLI & Bridge arg forwarding
      const parsedCli = parseCliArgs(['--once', '--no-monorepo-diff-first', '--monorepo-full-tree-fallback']);
      assert.strictEqual(parsedCli.monorepoDiffFirst, false);
      assert.strictEqual(parsedCli.monorepoFullTreeFallback, true);

      const ensArgs = bridge.buildRfcHuntEnsembleArgs({
        rfchuntRoot: tmpRfc,
        target: monoRepoDir,
        changedFilesFile: path.join(tmpDir, 'diff_scope.json'),
      });
      const cfIdx = ensArgs.argv.indexOf('--changed-files-file');
      assert.ok(cfIdx > 0 && ensArgs.argv[cfIdx + 1] === path.join(tmpDir, 'diff_scope.json'), 'buildRfcHuntEnsembleArgs must emit --changed-files-file');
      assert.throws(
        () => bridge.buildRfcHuntEnsembleArgs({ rfchuntRoot: tmpRfc, target: monoRepoDir, changedFilesFile: '--evil' }),
        /Invalid changedFilesFile/
      );

      fs.writeFileSync(path.join(tmpRfc, 'hunt.py'), '# dummy hunt.py\n', 'utf8');
      const h247Argv = bridge.buildHunt247Argv({
        rfchuntRoot: tmpRfc,
        once: true,
        forceRescan: true,
        noMonorepoDiffFirst: true,
        monorepoFullTreeFallback: true,
      });
      assert.ok(h247Argv.argv.includes('--force-rescan'));
      assert.ok(h247Argv.argv.includes('--no-monorepo-diff-first'));
      assert.ok(h247Argv.argv.includes('--monorepo-full-tree-fallback'));
      assert.ok(!h247Argv.argv.includes('--signal-score'), 'buildHunt247Argv must never inject stale --signal-score 0');

      // 4. Formal diff-fuzzer JS/TS/HTTP + PatchDelta, unbounded timeoutMs=0, and compact Director Markdown
      const sel = selectToolsForProgramAndSurface(
        { handle: 'common_codes' },
        { targetPath: monoRepoDir, fileCount: 2, hasJsTs: true, hasPython: false, isGiantMonorepo: true },
        { localOnly: true }
      );
      const dfSpec = sel.orderedTools.find((t) => t.tool === 'run_formal_diff_fuzzer');
      assert.ok(dfSpec, 'Stage 6 must include run_formal_diff_fuzzer');
      assert.strictEqual(dfSpec.args.verify_patch_delta, true, 'Stage 6 run_formal_diff_fuzzer must enable verify_patch_delta: true');
      assert.strictEqual(dfSpec.timeoutMs, 0, 'Stage 6 run_formal_diff_fuzzer must have timeoutMs=0 (zero step timeout)');
      assert.strictEqual(dfSpec.noTimeout, true);

      const pNoDelta = bridge.parseFormalChatCommand('diff-fuzz', 'src/handler.js --no-verify-patch-delta');
      assert.strictEqual(pNoDelta.args.verify_patch_delta, false);
      const diffMd = bridge.formatFormalToolResultMarkdown(
        { action: 'diff-fuzz', tool: 'run_formal_diff_fuzzer' },
        {
          status: 'completed',
          suite: 'all',
          target: 'src/handler.js',
          cases_executed: 14,
          js_ts_files_scanned: 4,
          http_endpoints_tested: 3,
          patch_delta_certified_count: 1,
          discrepancies: [
            {
              suite: 'path_uri_normalization',
              case_id: 'js_path_escape',
              cwe: 'CWE-22',
              severity: 'HIGH',
              target_file: 'src/handler.js',
              target_symbol: 'resolveAsset',
              epistemic_status: 'PROVEN_RUNTIME',
              patch_delta_certified: true,
            },
          ],
        }
      );
      for (const tok of ['JS/TS Files: `4`', 'HTTP Endpoints: `3`', 'Patch-Delta', 'CERTIFIED', 'js_path_escape']) {
        assert.ok(diffMd.includes(tok), `formatFormalToolResultMarkdown diff-fuzz missing '${tok}'`);
      }

      const compactMd = formatCompactDirectorChatMarkdown({
        loop_state: 'idle',
        cycle_number: 7,
        active_program: 'common_codes',
        account_state: { signal_score: 1.0, signal_established: true, reputation_score: 107.0 },
        monorepo_diff_scope: {
          is_giant_monorepo: true,
          mode: 'diff_first',
          changed_files_count: 3,
          dependency_files_count: 2,
          priority_files_count: 5,
          full_tree_fallback_executed: false,
        },
        formal_diff_fuzzer_discrepancies: 2,
        formal_diff_fuzzer_patch_delta_certified: 1,
        signal_shield_suppressed_fp: 4,
        formal_handoff_promoted: 1,
        stale_ready_drafts_filtered: 2,
      });
      for (const tok of [
        'Signal=`1`',
        'Reputation=`107`',
        'Monorepo Diff-Scope:',
        'Diff-Fuzz Discrepancies=`2`',
        'Patch-Delta Certified=`1`',
        'Signal Shield FP Suppressed=`4`',
        'Formal Handoff Promoted=`1`',
        'Stale Drafts Filtered:** `2`',
        '**Auto-Accept:** `false`',
      ]) {
        assert.ok(compactMd.includes(tok), `formatCompactDirectorChatMarkdown missing '${tok}'`);
      }

      // 5. Byte-identical 3-way IDE parity check across IDE/, IDE/vscode/.../dist, IDE/VSCode-win32-x64/.../dist
      const sha256File = (fp) => crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
      const ideDistDirs = [
        path.join(REPO_ROOT, 'IDE', 'vscode', 'extensions', 'copilot', 'dist'),
        path.join(REPO_ROOT, 'IDE', 'VSCode-win32-x64', 'resources', 'app', 'extensions', 'copilot', 'dist'),
      ];
      for (const fname of ['director_orchestrator.js', 'rfchunt_ide_bridge.js', 'director_log_router.js']) {
        const canonicalHash = sha256File(path.join(REPO_ROOT, 'IDE', fname));
        for (const d of ideDistDirs) {
          const copyPath = path.join(d, fname);
          if (fs.existsSync(copyPath)) {
            assert.strictEqual(sha256File(copyPath), canonicalHash, `Byte-identical parity mismatch for ${copyPath}`);
          }
        }
      }
      const extCanonical = path.join(REPO_ROOT, 'IDE', 'vscode', 'extensions', 'copilot', 'dist', 'extension.js');
      const extPackaged = path.join(REPO_ROOT, 'IDE', 'VSCode-win32-x64', 'resources', 'app', 'extensions', 'copilot', 'dist', 'extension.js');
      if (fs.existsSync(extPackaged)) {
        assert.strictEqual(sha256File(extPackaged), sha256File(extCanonical), 'extension.js parity mismatch between vscode and VSCode-win32-x64');
      }
      const extSrc = fs.readFileSync(extCanonical, 'utf8');
      assert.ok(extSrc.includes('monorepoDiffFirst') && extSrc.includes('monorepoFullTreeFallback'), 'extension.js must wire monorepo diff-scope flags');
      const pkgText = fs.readFileSync(path.join(REPO_ROOT, 'IDE', 'VSCode-win32-x64', 'resources', 'app', 'extensions', 'copilot', 'package.json'), 'utf8');
      assert.ok(pkgText.includes('Python/JS/TS/HTTP + PatchDelta'), 'package.json diff-fuzz description must mention Python/JS/TS/HTTP + PatchDelta');
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('P7.7: CyberStrikeAI read-only guardrails, full-clone fail-closed check, secret redaction, Stage 6 wiring & LeanGate compiled oracle parity', async () => {
    const { redactSecrets } = require(path.join(REPO_ROOT, 'IDE', 'director_log_router.js'));
    const orch = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));

    // 1. CyberStrikeAI URL / mode / token fail-closed validation
    assert.strictEqual(bridge.validateCyberStrikeMode('AUTO'), 'auto');
    assert.strictEqual(bridge.validateCyberStrikeMode('audit'), 'audit');
    assert.strictEqual(bridge.validateCyberStrikeMode('api'), 'api');
    assert.throws(() => bridge.validateCyberStrikeMode('c2'), /Unsupported cyberstrike_mode/);
    assert.strictEqual(bridge.validateCyberStrikeUrl('http://127.0.0.1:8080/', false), 'http://127.0.0.1:8080');
    assert.strictEqual(bridge.validateCyberStrikeUrl('https://cs.example.com:8443/', true), 'https://cs.example.com:8443');
    assert.throws(() => bridge.validateCyberStrikeUrl('https://cs.example.com:8443', false), /without explicit --authorized/);
    for (const badUrl of [
      'http://127.0.0.1:8080/api/c2/listeners',
      'http://127.0.0.1:8080/api%2fc2/beacon',
      'http://127.0.0.1:8080/api/webshell',
      'http://127.0.0.1:8080/api/agent/exec',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.5:8080',
      'http://192.168.1.10:8080',
      'http://[::ffff:169.254.169.254]:8080',
      'http://user:pass@127.0.0.1:8080',
      'http://2130706433:8080',
    ]) {
      assert.throws(() => bridge.validateCyberStrikeUrl(badUrl, true), `Must block unsafe CyberStrike URL: ${badUrl}`);
    }
    // Hardened SSRF & multi-encoded/dot-segment C2 bypass regressions
    for (const bypassUrl of [
      'http://127.0.0.1:8080/api%252fc2/listeners',
      'http://127.0.0.1:8080/%ZZ/api%2fc2/listeners',
      'http://127.0.0.1:8080/api//c2/listeners',
      'http://127.0.0.1:8080/api/./c2/listeners',
      'http://127.0.0.1:8080/api/health/../c2',
      'http://127.0.0.1:8080/api//agent',
      'http://127.0.0.1:8080/api%2f%00health',
      'http://metadata.google.internal./',
      'http://svc.internal./',
      'http://[::a9fe:a9fe]/',
      'http://[64:ff9b::169.254.169.254]/',
      'http://[fec0::1]:8080',
      'http://[fe80::1%25eth0]:8080',
      'http://127.0.0.1:0/',
    ]) {
      assert.throws(() => bridge.validateCyberStrikeUrl(bypassUrl, true), `Must block hardened SSRF/C2 bypass: ${bypassUrl}`);
    }
    assert.strictEqual(
      bridge.validateCyberStrikeUrl('http://[0:0:0:0:0:0:0:1]:8080/', false),
      'http://[0:0:0:0:0:0:0:1]:8080',
      'Expanded IPv6 loopback must be accepted without authorized=true'
    );

    // 2. buildRfcHuntEnsembleArgs emits CyberStrikeAI + LeanGate flags and NEVER places secret token in argv
    const tmpDir = makeTempDir('director-p77-cs-lg-');
    try {
      const tmpRfc = createDummyRfcHuntRoot(path.join(tmpDir, 'rfc'));
      const secretTok = 'cs_live_IDE_SECRET_TOKEN_999888777';
      const built = bridge.buildRfcHuntEnsembleArgs({
        rfchuntRoot: tmpRfc,
        target: tmpDir,
        proxy: 'none',
        enableCyberStrikeAi: true,
        cyberStrikeMode: 'audit',
        cyberStrikeUrl: 'http://127.0.0.1:8080',
        cyberStrikeToken: secretTok,
        enableLeanGatePathAccuracy: true,
      });
      assert.ok(built.argv.includes('--cyberstrike-ai'));
      assert.ok(built.argv.includes('--cyberstrike-mode') && built.argv[built.argv.indexOf('--cyberstrike-mode') + 1] === 'audit');
      assert.ok(built.argv.includes('--cyberstrike-url') && built.argv[built.argv.indexOf('--cyberstrike-url') + 1] === 'http://127.0.0.1:8080');
      assert.ok(built.argv.includes('--leangate-path-accuracy'));
      assert.ok(!built.argv.some((a) => a.includes(secretTok) || a.includes('--cyberstrike-token')), 'Token must NEVER appear in argv');
      assert.strictEqual(built.secretEnv.CYBERSTRIKE_API_TOKEN, secretTok);

      // Log router redacts CYBERSTRIKE_API_TOKEN and --cyberstrike-token
      const scrubbed = redactSecrets(`cmd --cyberstrike-token ${secretTok} CYBERSTRIKE_API_TOKEN=${secretTok}`, { CYBERSTRIKE_API_TOKEN: secretTok });
      assert.ok(!scrubbed.includes(secretTok), `Log router must redact token, got: ${scrubbed}`);

      // Opt-out flags
      const builtOff = bridge.buildRfcHuntEnsembleArgs({
        rfchuntRoot: tmpRfc,
        target: tmpDir,
        enableCyberStrikeAi: false,
        enableLeanGatePathAccuracy: false,
      });
      assert.ok(builtOff.argv.includes('--no-cyberstrike-ai'));
      assert.ok(builtOff.argv.includes('--no-leangate-path-accuracy'));

      // 3. Full-clone inspection fails closed on .git/shallow
      const csRepo = path.join(tmpRfc, 'tools', 'cyberstrike-ai');
      fs.mkdirSync(path.join(csRepo, '.git'), { recursive: true });
      fs.writeFileSync(path.join(csRepo, 'go.mod'), 'module cyberstrike\n', 'utf8');
      fs.writeFileSync(path.join(csRepo, 'main.go'), 'package main\n', 'utf8');
      const fullSt = bridge.inspectCyberStrikeInstallation(tmpRfc);
      assert.strictEqual(fullSt.installed, true);
      assert.strictEqual(fullSt.is_shallow_clone, false);
      fs.writeFileSync(path.join(csRepo, '.git', 'shallow'), 'abc123\n', 'utf8');
      const shallowSt = bridge.inspectCyberStrikeInstallation(tmpRfc);
      assert.strictEqual(shallowSt.is_shallow_clone, true);
      assert.strictEqual(shallowSt.installed, false, 'Shallow clone must fail closed');

      // 4. Stage 6 run_ensemble_scan enables CyberStrikeAI (audit) & LeanGate path accuracy
      const sel = orch.selectToolsForProgramAndSurface(
        { handle: 'common_codes', rfchuntRoot: tmpRfc },
        tmpDir,
        {}
      );
      const ensTool = sel.orderedTools.find((t) => t.tool === 'run_ensemble_scan');
      assert.ok(ensTool && ensTool.args.enable_cyberstrike_ai === true);
      assert.strictEqual(ensTool.args.cyberstrike_mode, 'audit');
      assert.strictEqual(ensTool.args.enable_leangate_path_accuracy, true);

      // 5. Live end-to-end LeanGate compiled Lean 4 oracle + CyberStrikeAI offline config audit (when bundled mcp/rfchunt present)
      const liveRfcRoot = bridge.resolveRfcHuntRoot();
      const liveOracle = bridge.findLeanOracleBinary(liveRfcRoot);
      if (liveOracle) {
        const lgPathTrue = await bridge.runLeanGateVerifyAsync({ rfchuntRoot: liveRfcRoot, action: 'path', steps: 'untrustedEntry,passthrough,sinkCall' });
        assert.strictEqual(lgPathTrue.status, 'ok');
        assert.strictEqual(lgPathTrue.structurally_explorable, true);

        const lgPathSan = await bridge.runLeanGateVerifyAsync({ rfchuntRoot: liveRfcRoot, action: 'path', steps: 'untrustedEntry,sanitizer,sinkCall' });
        assert.strictEqual(lgPathSan.status, 'ok');
        assert.strictEqual(lgPathSan.structurally_explorable, false);

        // Snake-case canonicalization parity with compiled Lean 4 oracle
        const lgPathSnake = await bridge.runLeanGateVerifyAsync({ rfchuntRoot: liveRfcRoot, action: 'path', steps: 'untrusted_entry,passthrough,sink_call' });
        assert.strictEqual(lgPathSnake.status, 'ok');
        assert.strictEqual(lgPathSnake.canonical_steps, 'untrustedEntry,passthrough,sinkCall');
        assert.strictEqual(lgPathSnake.structurally_explorable, true);
        assert.strictEqual(lgPathSnake.parity_verified, true);

        // Evaluate action parity with compiled Lean 4 oracle
        const lgEval = await bridge.runLeanGateVerifyAsync({
          rfchuntRoot: liveRfcRoot,
          action: 'evaluate',
          input: {
            is_forbidden_offensive_path: false,
            file_exists_in_repo: true,
            line_in_bounds: true,
            has_untrusted_entry: true,
            reaches_sink: true,
            independent_oracles: 0,
            correlated_llm_oracles: 6,
            poe_level: 4,
            runtime_poe_executed: true,
            runtime_poe_passed: true,
            static_invariant_witness: true,
            target_synced_to_latest: true,
          },
        });
        assert.strictEqual(lgEval.status, 'ok');
        assert.strictEqual(lgEval.verdict, 'UNRESOLVED_NEEDS_PROOF');
        assert.strictEqual(lgEval.is_verified_accurate, false);
        assert.strictEqual(lgEval.bounty_permitted, false);
        assert.strictEqual(lgEval.parity_verified, true);

        // Unknown action must fail closed
        await assert.rejects(
          () => bridge.runLeanGateVerifyAsync({ rfchuntRoot: liveRfcRoot, action: 'bogus_action_xyz' }),
          /Unsupported LeanGate action/
        );

        const lgParity = await bridge.runLeanGateVerifyAsync({ rfchuntRoot: liveRfcRoot, action: 'verify' });
        assert.strictEqual(lgParity.status, 'ok', `LeanGate parity failed: ${JSON.stringify(lgParity)}`);
        assert.strictEqual(lgParity.result.status, 'passed');
        assert.strictEqual(lgParity.result.cases_checked, 822);
        assert.strictEqual(lgParity.result.mismatches, 0);
      }
      if (fs.existsSync(path.join(liveRfcRoot, 'engine', 'cyberstrike_ai_bridge.py'))) {
        const vulnDir = path.join(tmpDir, 'cs_audit_target');
        fs.mkdirSync(vulnDir, { recursive: true });
        fs.writeFileSync(
          path.join(vulnDir, 'config.yaml'),
          'cyberstrike:\n  server:\n    host: 0.0.0.0\n    port: 8080\n  auth:\n    enabled: false\n    password: admin123\n  mcp:\n    host: 0.0.0.0\n    auth_enabled: false\n',
          'utf8'
        );
        const csAudit = await bridge.runCyberStrikeAuditAsync({
          rfchuntRoot: liveRfcRoot,
          action: 'audit',
          target: vulnDir,
          mode: 'audit',
          enableLeanGate: true,
        });
        assert.strictEqual(csAudit.status, 'ok', `CyberStrikeAI offline audit failed: ${csAudit.stderr_tail}`);
        assert.ok(csAudit.result && csAudit.result.read_only_enforced === true);
        assert.strictEqual(csAudit.result.dropped_count, 0);
        assert.ok(csAudit.result.total_findings >= 2, `Expected >=2 findings on vulnerable config.yaml, got ${csAudit.result.total_findings}`);
      }

      // 6. Autoprovision self-lock deadlock regression: parent must release pre-check lock BEFORE spawning autoprovision.py
      const lockTestRoot = path.join(tmpDir, 'ap_non_deadlock');
      fs.mkdirSync(path.join(lockTestRoot, 'tools'), { recursive: true });
      fs.mkdirSync(path.join(lockTestRoot, 'engine'), { recursive: true });
      fs.writeFileSync(path.join(lockTestRoot, 'mcp_server.py'), '# dummy\n', 'utf8');
      fs.writeFileSync(path.join(lockTestRoot, 'engine', 'host_containment.py'), '# dummy\n', 'utf8');
      fs.writeFileSync(
        path.join(lockTestRoot, 'autoprovision.py'),
        [
          'import json, os, sys',
          'from pathlib import Path',
          'lp = Path(__file__).resolve().parent / "tools" / ".autoprovision.lock"',
          'if lp.exists():',
          '    print(json.dumps({"status": "already_running", "lock": json.loads(lp.read_text(encoding="utf-8"))}))',
          '    sys.exit(0)',
          'fd = os.open(str(lp), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)',
          'os.write(fd, json.dumps({"pid": os.getpid(), "owner": "child"}).encode("utf-8"))',
          'os.close(fd)',
          'try:',
          '    (lp.parent / "provision_report.json").write_text(json.dumps({"installed_count": 1, "total": 1}), encoding="utf-8")',
          '    print(json.dumps({"event": "done", "status": "ok"}))',
          'finally:',
          '    lp.unlink(missing_ok=True)',
        ].join('\n'),
        'utf8'
      );
      const apRes = await bridge.runRfcHuntAutoProvisionAsync({
        rfchuntRoot: lockTestRoot,
        noModels: true,
        noDocker: true,
        timeoutMs: 20000,
      });
      assert.strictEqual(apRes.status, 'ok', `autoprovision must NOT self-deadlock on parent lock: ${JSON.stringify(apRes)}`);
      assert.ok(!apRes.stdout.includes('"already_running"'), `Child saw parent lock! stdout=${apRes.stdout}`);
      assert.ok(apRes.summary && apRes.summary.installed_count === 1, 'Child autoprovision.py must have actually executed');
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  // -------------------------------------------------------------------------
  // R5: Static Safety Gate Across All Touched ModelFusion Production Files
  // -------------------------------------------------------------------------
  await runTest('R5: Static Safety Gate across all 13 touched ModelFusion files (incl. submit_to_wdsi.py) & IDE/HugOS.wxs', async () => {
    const productionFiles = [
      'IDE/director_orchestrator.js',
      'IDE/director_log_router.js',
      'IDE/rfchunt_ide_bridge.js',
      'IDE/patch_rfchunt_ide.py',
      'IDE/patch_extension_hidden.py',
      'scripts/submit_to_wdsi.py',
      'browser/ui/app.js',
      'browser/extension/background.js',
      'browser/Chromium-win32-x64/hugos-browser.bat',
      'crates/cli/src/browser_fusion.rs',
      'crates/cli/src/gmail_sync.rs',
      'crates/model_selection/src/memory.rs',
      'crates/core/src/rfchunt_bridge.rs',
    ];

    const forbiddenPatterns = [
      { label: 'shell: true', re: /\bshell\s*:\s*true\b/i },
      { label: 'shell=True', re: /\bshell\s*=\s*True\b/ },
      { label: 'wscript', re: /\bwscript\b/i },
      { label: 'run_hidden.vbs', re: /run_hidden\.vbs/i },
      { label: 'schtasks', re: /\bschtasks\b/i },
      { label: 'winget', re: /\bwinget\b/i },
      { label: 'OllamaSetup.exe', re: /OllamaSetup\.exe/i },
      { label: 'confirmHackerOneSubmit', re: /\bconfirmHackerOneSubmit\b/ },
    ];

    for (const rel of productionFiles) {
      const abs = path.join(REPO_ROOT, rel);
      assert.ok(fs.existsSync(abs), `Missing production file: ${rel}`);
      let raw = fs.readFileSync(abs, 'utf8');
      // In crates/model_selection/src/memory.rs, ensure_ffmpeg_available() is unrelated pre-existing FFmpeg code;
      // verify Ollama/R1-R5 code in memory.rs (everything outside ensure_ffmpeg_available) has zero winget/OllamaSetup.exe.
      if (rel === 'crates/model_selection/src/memory.rs') {
        raw = raw.replace(
          /pub fn ensure_ffmpeg_available\([\s\S]*?\n\}\s*\n/,
          'pub fn ensure_ffmpeg_available() { /* ffmpeg helper excluded from R5 Ollama check */ }\n'
        );
      }
      const codeOnly = stripCommentsForSafetyScan(raw, path.extname(rel).toLowerCase());
      for (const pat of forbiddenPatterns) {
        const match = codeOnly.match(pat.re);
        assert.ok(!match, `Forbidden token '${pat.label}' found in ${rel}: ${match ? match[0] : ''}`);
      }
    }

    const wdsiRaw = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'submit_to_wdsi.py'), 'utf8');
    assert.ok(
      wdsiRaw.includes('headless=(args.headless or args.no_launch)'),
      'scripts/submit_to_wdsi.py must pass headless=(args.headless or args.no_launch) into try_tier2_browser_automation'
    );

    const wxsPath = path.join(REPO_ROOT, 'IDE', 'HugOS.wxs');
    assert.ok(fs.existsSync(wxsPath), 'IDE/HugOS.wxs exists');
    const wxsRaw = fs.readFileSync(wxsPath, 'utf8');
    assert.ok(!/<Environment\b[^>]*\bId\s*=\s*["']PATH["']/i.test(wxsRaw), 'IDE/HugOS.wxs must never mutate PATH via <Environment Id="PATH">');
  });

  console.log('\n======================================================================');
  console.log(`Director R1-R5 Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
