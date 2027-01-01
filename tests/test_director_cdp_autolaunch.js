'use strict';

/**
 * tests/test_director_cdp_autolaunch.js
 * Build 459 Zero-Mock Regression Suite for On-Demand Chrome CDP Auto-Launch.
 *
 * Uses real Node `http.createServer` loopback `/json/version` servers and real
 * `DirectorDaemon` instances (zero mocks).
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  DirectorDaemon,
  resolveDefaultChromeCdpUserDataDir,
  findChromeBrowserBinary,
  parseCliArgs,
} = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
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

function reserveFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && addr.port;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function startRealCdpLoopbackServer(port = 0) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const reqPath = String(req.url || '').split('?')[0];
    requests.push({ method: req.method, url: reqPath });
    if (req.method === 'GET' && reqPath === '/json/version') {
      const boundPort = server.address() && server.address().port;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Browser: 'Chrome/134.0.0.0',
        'Protocol-Version': '1.3',
        webSocketDebuggerUrl: `ws://127.0.0.1:${boundPort}/devtools/browser/real-loopback`,
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });
  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  console.log('Running Build 459 On-Demand Chrome CDP Auto-Launch Regression Suite...\n');

  await runTest('1. resolveDefaultChromeCdpUserDataDir returns %LOCALAPPDATA%\\HugOS_Chrome_CDP by default and respects overrides', async () => {
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevCdpDir = process.env.HUGOS_CHROME_CDP_DIR;
    const tmpBase = makeTempDir('b459-cdp-dir-');
    try {
      delete process.env.HUGOS_CHROME_CDP_DIR;
      process.env.LOCALAPPDATA = tmpBase;

      const defDir = resolveDefaultChromeCdpUserDataDir();
      assert.strictEqual(defDir, path.resolve(path.join(tmpBase, 'HugOS_Chrome_CDP')));
      assert.ok(path.isAbsolute(defDir));

      const envDir = path.join(tmpBase, 'CustomEnvProfile');
      process.env.HUGOS_CHROME_CDP_DIR = envDir;
      assert.strictEqual(resolveDefaultChromeCdpUserDataDir(), path.resolve(envDir));

      const optCamel = path.join(tmpBase, 'ExplicitCamelProfile');
      assert.strictEqual(
        resolveDefaultChromeCdpUserDataDir({ cdpUserDataDir: optCamel }),
        path.resolve(optCamel)
      );

      const optSnake = path.join(tmpBase, 'ExplicitSnakeProfile');
      assert.strictEqual(
        resolveDefaultChromeCdpUserDataDir({ cdp_user_data_dir: optSnake }),
        path.resolve(optSnake)
      );
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevCdpDir === undefined) delete process.env.HUGOS_CHROME_CDP_DIR;
      else process.env.HUGOS_CHROME_CDP_DIR = prevCdpDir;
      removeDirSafe(tmpBase);
    }
  });

  await runTest('2. findChromeBrowserBinary discovers real host Chrome/Edge or explicit override and returns null when non-existent with no fallback match', async () => {
    const tmpDir = makeTempDir('b459-chrome-bin-');
    try {
      const hostBin = findChromeBrowserBinary();
      if (hostBin !== null) {
        assert.ok(fs.existsSync(hostBin) && fs.statSync(hostBin).isFile(), `Discovered binary must exist: ${hostBin}`);
      }

      const explicitBin = path.join(tmpDir, 'custom_chrome.exe');
      fs.writeFileSync(explicitBin, 'binary-placeholder', 'utf8');
      assert.strictEqual(findChromeBrowserBinary(explicitBin), path.resolve(explicitBin));

      const missingBin = path.join(tmpDir, 'does_not_exist_chrome.exe');
      assert.strictEqual(findChromeBrowserBinary(missingBin, { fallback: false }), null);
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  await runTest('3. _ensureChromeCdpRunning returns already_online=true, attempted=false and skips hook when real loopback /json/version is already listening', async () => {
    const tmpDir = makeTempDir('b459-already-online-');
    const cdpSrv = await startRealCdpLoopbackServer(0);
    let hookCalls = 0;
    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpDir,
      cdpPort: cdpSrv.port,
      writeFiles: false,
      wakeCdpBrowserHook: async () => {
        hookCalls++;
      },
    });
    try {
      const res = await daemon._ensureChromeCdpRunning(
        cdpSrv.port,
        'https://hackerone.com/bugs?view=draft&substates[]=editing',
        {},
        { force: false, reason: 'test_already_online' }
      );
      assert.strictEqual(res.already_online, true);
      assert.strictEqual(res.attempted, false);
      assert.strictEqual(res.recovered, true);
      assert.strictEqual(res.cdp_port, cdpSrv.port);
      assert.strictEqual(hookCalls, 0, 'wakeCdpBrowserHook must NOT be invoked when CDP is already online');
      assert.ok(cdpSrv.requests.some((r) => r.url === '/json/version'));
    } finally {
      await daemon.dispose();
      await cdpSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('4. _ensureChromeCdpRunning launches via wakeCdpBrowserHook when offline, passes HugOS_Chrome_CDP & targetUrl, and recovers once real /json/version binds', async () => {
    const tmpDir = makeTempDir('b459-recover-');
    const prevLocalAppData = process.env.LOCALAPPDATA;
    const prevDisable = process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    const prevCdpDir = process.env.HUGOS_CHROME_CDP_DIR;
    delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
    delete process.env.RFCHUNT_OFFLINE;
    delete process.env.HUGOS_CHROME_CDP_DIR;
    process.env.LOCALAPPDATA = tmpDir;

    const freePort = await reserveFreeLoopbackPort();
    let spawnedSrv = null;
    const hookPayloads = [];
    const targetUrl = 'https://hackerone.com/bugs?view=draft&substates[]=editing';

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpDir,
      cdpPort: freePort,
      writeFiles: false,
      wakeCdpBrowserHook: async (ctx) => {
        hookPayloads.push(ctx);
        spawnedSrv = await startRealCdpLoopbackServer(ctx.cdpPort);
      },
    });
    try {
      assert.strictEqual(daemon.defaultConfig.autoLaunchBrowser, true, 'Production default autoLaunchBrowser must be true');
      const res = await daemon._ensureChromeCdpRunning(freePort, targetUrl, {}, {
        force: false,
        reason: 'test_on_demand',
        requireExistingProfile: false,
      });
      assert.strictEqual(res.attempted, true);
      assert.strictEqual(res.recovered, true);
      assert.strictEqual(res.via, 'wakeCdpBrowserHook');
      assert.strictEqual(res.cdp_port, freePort);
      assert.strictEqual(res.target_url, targetUrl);
      assert.strictEqual(res.user_data_dir, path.resolve(path.join(tmpDir, 'HugOS_Chrome_CDP')));
      assert.strictEqual(hookPayloads.length, 1);
      assert.strictEqual(hookPayloads[0].userDataDir, path.resolve(path.join(tmpDir, 'HugOS_Chrome_CDP')));
      assert.strictEqual(hookPayloads[0].targetUrl, targetUrl);
      assert.ok(res.probe && res.probe.ok && res.probe.data && res.probe.data.Browser);
    } finally {
      await daemon.dispose();
      if (spawnedSrv) await spawnedSrv.close();
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      if (prevDisable === undefined) delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
      else process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH = prevDisable;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      if (prevCdpDir === undefined) delete process.env.HUGOS_CHROME_CDP_DIR;
      else process.env.HUGOS_CHROME_CDP_DIR = prevCdpDir;
      removeDirSafe(tmpDir);
    }
  });

  await runTest('5. Cooldown enforcement blocks repeat non-forced launch while offline, and force=true bypasses cooldown', async () => {
    const tmpDir = makeTempDir('b459-cooldown-');
    const prevDisable = process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
    delete process.env.RFCHUNT_OFFLINE;

    const freePort = await reserveFreeLoopbackPort();
    let hookCalls = 0;
    let spawnedSrv = null;

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpDir,
      cdpPort: freePort,
      cdpAutoLaunchCooldownMs: 600000,
      writeFiles: false,
      wakeCdpBrowserHook: async (ctx) => {
        hookCalls++;
        if (ctx.force) {
          spawnedSrv = await startRealCdpLoopbackServer(ctx.cdpPort);
        }
      },
    });
    try {
      const first = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://hackerone.com/bugs?view=draft&substates[]=editing',
        {},
        { force: false, reason: 'attempt_1' }
      );
      assert.strictEqual(first.attempted, true);
      assert.strictEqual(first.recovered, false);
      assert.strictEqual(hookCalls, 1);

      const second = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://hackerone.com/bugs?view=draft&substates[]=editing',
        {},
        { force: false, reason: 'attempt_2' }
      );
      assert.strictEqual(second.attempted, false);
      assert.strictEqual(second.recovered, false);
      assert.strictEqual(second.reason, 'cooldown_active');
      assert.strictEqual(hookCalls, 1, 'Cooldown must prevent second non-forced launch');

      const forced = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://hackerone.com/bugs?view=draft&substates[]=editing',
        {},
        { force: true, reason: 'stage7e_save_portal_drafts' }
      );
      assert.strictEqual(forced.attempted, true);
      assert.strictEqual(forced.recovered, true);
      assert.strictEqual(hookCalls, 2, 'force=true must bypass cooldown and launch');
    } finally {
      await daemon.dispose();
      if (spawnedSrv) await spawnedSrv.close();
      if (prevDisable === undefined) delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
      else process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH = prevDisable;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpDir);
    }
  });

  await runTest('6. Dry-run, offline, and fail-closed non-HTTPS URL / invalid port guards strictly refuse to launch Chrome', async () => {
    const tmpDir = makeTempDir('b459-guards-');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    const prevDisable = process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
    delete process.env.RFCHUNT_OFFLINE;
    delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;

    const freePort = await reserveFreeLoopbackPort();
    let hookCalls = 0;
    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpDir,
      cdpPort: freePort,
      writeFiles: false,
      wakeCdpBrowserHook: async () => {
        hookCalls++;
      },
    });
    try {
      const dryRes = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://hackerone.com/bugs',
        { dryRun: true },
        { force: true }
      );
      assert.strictEqual(dryRes.attempted, false);
      assert.strictEqual(dryRes.reason, 'dry_run');

      process.env.RFCHUNT_OFFLINE = '1';
      const offRes = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://hackerone.com/bugs',
        {},
        { force: true }
      );
      assert.strictEqual(offRes.attempted, false);
      assert.strictEqual(offRes.reason, 'offline_mode');
      delete process.env.RFCHUNT_OFFLINE;

      process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH = '1';
      const disRes = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://hackerone.com/bugs',
        {},
        { force: true }
      );
      assert.strictEqual(disRes.attempted, false);
      assert.strictEqual(disRes.reason, 'auto_launch_disabled');
      delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;

      const fileRes = await daemon._ensureChromeCdpRunning(
        freePort,
        'file:///etc/passwd',
        {},
        { force: true }
      );
      assert.strictEqual(fileRes.attempted, false);
      assert.strictEqual(fileRes.reason, 'non_https_target_url');

      const jsRes = await daemon._ensureChromeCdpRunning(
        freePort,
        'javascript:alert(1)',
        {},
        { force: true }
      );
      assert.strictEqual(jsRes.attempted, false);
      assert.strictEqual(jsRes.reason, 'non_https_target_url');

      const evilHostRes = await daemon._ensureChromeCdpRunning(
        freePort,
        'https://evil.example.com/phish',
        {},
        { force: true }
      );
      assert.strictEqual(evilHostRes.attempted, false);
      assert.strictEqual(evilHostRes.reason, 'disallowed_target_host');

      const badPortRes = await daemon._ensureChromeCdpRunning(
        99999,
        'https://hackerone.com/bugs',
        {},
        { force: true }
      );
      assert.strictEqual(badPortRes.attempted, false);
      assert.strictEqual(badPortRes.reason, 'invalid_cdp_port');

      assert.strictEqual(hookCalls, 0, 'None of the blocked guards may trigger launch hook');

      // Also verify CLI parser flag handling
      assert.strictEqual(parseCliArgs(['--no-auto-launch']).autoLaunchBrowser, false);
      assert.strictEqual(parseCliArgs(['--no-auto-launch-browser']).autoLaunchBrowser, false);
      assert.strictEqual(parseCliArgs(['--auto-launch']).autoLaunchBrowser, true);
      assert.strictEqual(parseCliArgs(['--auto-launch-browser']).autoLaunchBrowser, true);
      assert.strictEqual(parseCliArgs(['--run-once']).autoLaunchBrowser, undefined);
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      if (prevDisable === undefined) delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
      else process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH = prevDisable;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('7. Stage 7e integration: offline CDP with pending drafts auto-launches via wakeCdpBrowserHook, waits for 200 /json/version, and invokes bb_save_portal_drafts with auto_submitted=false', async () => {
    const tmpDir = makeTempDir('b459-stage7e-');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'reports', 'hackerone'), { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'tools', 'provision_report.json'), JSON.stringify({ installed_count: 1, total: 1 }), 'utf8');
    const stagedFile = path.join(tmpRfc, 'reports', 'hackerone', 'draft_1.json');
    fs.writeFileSync(stagedFile, JSON.stringify({ title: 'Pending Draft', program_handle: 'anthropic' }), 'utf8');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    const prevDisable = process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
    delete process.env.RFCHUNT_OFFLINE;
    delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;

    const freePort = await reserveFreeLoopbackPort();
    let spawnedCdpSrv = null;
    const wakeEvents = [];
    const portalCalls = [];

    const realScopedBridge = {
      resolveRfcHuntRoot: () => tmpRfc,
      resolvePythonExecutable: () => process.execPath,
      validateHackerOneUrl: bridge.validateHackerOneUrl,
      validateProxyArg: bridge.validateProxyArg,
      parseDirectorStages: bridge.parseDirectorStages,
      getHunt247StatePaths: bridge.getHunt247StatePaths,
      getRfcHuntProvisionReport: () => ({ exists: true, summary: { installed_count: 1, total: 1 } }),
      checkHackerOneEnvLocalConfigured: () => ({ env_local_exists: true, username_configured: true, token_configured: true }),
      buildRfcHuntEnsembleArgs: (o) => bridge.buildRfcHuntEnsembleArgs(o),
      invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
        if (toolName === 'bb_synthesize_and_stage_drafts') {
          return {
            status: 'completed',
            qa_passed_count: 1,
            staged_count: 1,
            filtered_noise_count: 0,
            staged_drafts: [
              {
                id: 101,
                title: 'Verified Draft for Portal Sync',
                program_handle: 'anthropic',
                staged: true,
                json_path: stagedFile,
                vulnerability_information: 'Detailed reproducible security evidence.',
              },
            ],
          };
        }
        if (toolName === 'post_ready_drafts') {
          return {
            status: 'completed',
            auto_submitted: false,
            staged_count: 1,
            results: [{ staged: true, program_handle: 'anthropic' }],
          };
        }
        if (toolName === 'bb_save_portal_drafts') {
          portalCalls.push(toolArgs);
          return {
            status: 'completed',
            auto_submitted: false,
            submission_allowed: false,
            auto_submit_forbidden: true,
            saved_count: 1,
            portal_report_id: '999001',
            portal_draft_url: 'https://hackerone.com/reports/999001',
            results: [{ id: '999001', status: 'saved', program_handle: 'anthropic' }],
          };
        }
        return { status: 'ok', findings: [] };
      },
    };

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      cdpPort: freePort,
      cdpUserDataDir: path.join(tmpDir, 'HugOS_Chrome_CDP'),
      writeFiles: true,
      bridge: realScopedBridge,
      wakeCdpBrowserHook: async (ctx) => {
        wakeEvents.push(ctx);
        spawnedCdpSrv = await startRealCdpLoopbackServer(ctx.cdpPort);
      },
    });
    try {
      assert.strictEqual(daemon.defaultConfig.autoLaunchBrowser, true);
      const rep = await daemon.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        enforceLean4DraftGate: false,
        stages: ['qa_and_handoff'],
      });
      assert.strictEqual(rep.status, 'ok');
      assert.strictEqual(wakeEvents.length, 1, 'Stage 7e must invoke wakeCdpBrowserHook when CDP is offline with pending drafts');
      assert.strictEqual(wakeEvents[0].cdpPort, freePort);
      assert.strictEqual(wakeEvents[0].reason, 'stage7e_save_portal_drafts');
      assert.strictEqual(wakeEvents[0].force, true);
      assert.strictEqual(portalCalls.length, 1, 'Stage 7e must invoke bb_save_portal_drafts after CDP recovers');
      assert.strictEqual(portalCalls[0].cdp_url, `http://127.0.0.1:${freePort}`);
      assert.strictEqual(rep.summary.portal_saved_count, 1);
      assert.strictEqual(rep.auto_submit_forbidden, true);
      assert.strictEqual(rep.submission_allowed, false);
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      if (prevDisable === undefined) delete process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH;
      else process.env.HUGOS_DISABLE_CDP_AUTO_LAUNCH = prevDisable;
      await daemon.dispose();
      if (spawnedCdpSrv) await spawnedCdpSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  console.log('\n======================================================================');
  console.log(`Build 459 Chrome CDP Auto-Launch Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
