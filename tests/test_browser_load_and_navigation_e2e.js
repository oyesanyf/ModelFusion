/**
 * Live Headless Chromium CDP E2E Verification Suite for HugOS Browser
 *
 * Verifies against file:///.../browser/ui/index.html:
 * 1. Offline Mode (IPC server down):
 *    - 0 pageerror exceptions
 *    - probeIpc() settles in <1.5s (parallel fast probe) and marks #dot-ipc offline
 *    - #cli-prompt-input is enabled
 *    - 19 categories & 152 unique tools rendered in DOM
 *    - navigateTo('https://example.com') never stalls on about:blank with hidden #frame-fallback
 *    - #floating-return-chat-container becomes visible (flex) on navigateTo() and hides on showDashboard()
 * 2. Online Mode (spawning browser/bin/clibrowser.exe --server --port <port>):
 *    - /health returns {"status":"ok","service":"modelfusion",...}
 *    - 0 pageerror exceptions
 *    - #dot-ipc becomes online and #text-ipc reports IPC Connected (:<port>)
 *    - #dot-ollama / #text-ollama resolves without spinning indefinitely
 *    - navigateTo('https://example.com') loads via /api/proxy
 */

const assert = require('assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { pathToFileURL } = require('url');

const repoRoot = path.resolve(__dirname, '..');
const indexHtmlPath = path.join(repoRoot, 'browser', 'ui', 'index.html');
const cliBrowserPath = path.join(repoRoot, 'browser', 'bin', 'clibrowser.exe');
const indexFileUrl = pathToFileURL(indexHtmlPath).href;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findBrowserBinary() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(repoRoot, 'browser', 'Chromium-win32-x64', 'chrome.exe'),
  ];

  // Check Playwright's installed Chromium / headless shell if present
  const pwDir = path.join(localAppData, 'ms-playwright');
  if (fs.existsSync(pwDir)) {
    try {
      const entries = fs.readdirSync(pwDir).sort().reverse();
      for (const entry of entries) {
        if (entry.startsWith('chromium-')) {
          candidates.push(path.join(pwDir, entry, 'chrome-win64', 'chrome.exe'));
          candidates.push(path.join(pwDir, entry, 'chrome-win', 'chrome.exe'));
        } else if (entry.startsWith('chromium_headless_shell-')) {
          candidates.push(path.join(pwDir, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'));
        }
      }
    } catch (_) {}
  }

  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    path.resolve(localAppData, 'Google\\Chrome\\Application\\chrome.exe'),
    path.resolve(localAppData, 'Microsoft\\Edge\\Application\\msedge.exe')
  );
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

function getEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function fetchJson(url, timeoutMs = 1500) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { ok: res.ok, status: res.status, text, json };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.msgId = 0;
    this.pending = new Map();
    this.pageErrors = [];
  }

  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (err) => reject(err);
      this.ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else res(msg.result);
            return;
          }
          if (msg.method === 'Runtime.exceptionThrown' && msg.params && msg.params.exceptionDetails) {
            const details = msg.params.exceptionDetails;
            const text =
              (details.exception && details.exception.description) ||
              details.text ||
              'Uncaught exception';
            this.pageErrors.push(text);
          }
        } catch (_) {}
      };
    });
  }

  send(method, params = {}) {
    const id = ++this.msgId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      const desc =
        (res.exceptionDetails.exception && res.exceptionDetails.exception.description) ||
        res.exceptionDetails.text ||
        JSON.stringify(res.exceptionDetails);
      throw new Error(`Eval exception: ${desc}`);
    }
    return res.result ? res.result.value : undefined;
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch (_) {}
    }
  }
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (proc.stderr) proc.stderr.destroy();
    if (proc.stdout) proc.stdout.destroy();
    if (proc.stdin) proc.stdin.destroy();
  } catch (_) {}
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
    } else {
      proc.kill('SIGKILL');
    }
  } catch (_) {
    try {
      proc.kill();
    } catch (_) {}
  }
}

async function launchHeadlessAndLoad(browserBin, urlToLoad) {
  const cdpPort = await getEphemeralPort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hugos-browser-load-e2e-'));
  const proc = spawn(
    browserBin,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      '--remote-allow-origins=*',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--allow-file-access-from-files',
      `--user-data-dir=${profileDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] }
  );

  let devToolsReady = false;
  let stderrLog = '';
  proc.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    stderrLog += text;
    if (text.includes('DevTools listening on ws://')) {
      devToolsReady = true;
    }
  });

  let wsUrl = null;
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Browser exited early (code=${proc.exitCode}): ${stderrLog.slice(0, 500)}`);
    }
    if (!devToolsReady) {
      await sleep(150);
    }
    try {
      const res = await fetchJson(`http://127.0.0.1:${cdpPort}/json/list`, 1000);
      if (res.ok && Array.isArray(res.json)) {
        const target = res.json.find((t) => t.type === 'page') || res.json[0];
        if (target && target.webSocketDebuggerUrl) {
          wsUrl = target.webSocketDebuggerUrl;
          break;
        }
      }
    } catch (_) {}
    await sleep(250);
  }
  assert(wsUrl, `Failed to obtain CDP webSocketDebuggerUrl within 45s (stderr: ${stderrLog.slice(0, 400)})`);

  const cdp = new CdpClient(wsUrl);
  await cdp.connect();
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // Capture any early window error or unhandledrejection even before CDP Runtime attach completes
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `
      window.__e2ePageErrors = [];
      window.addEventListener('error', (e) => {
        window.__e2ePageErrors.push(e.message || String(e.error || 'error'));
      });
      window.addEventListener('unhandledrejection', (e) => {
        window.__e2ePageErrors.push(e.reason ? (e.reason.message || String(e.reason)) : 'unhandledrejection');
      });
    `,
  });

  await cdp.send('Page.navigate', { url: urlToLoad });

  for (let i = 0; i < 40; i++) {
    const ready = await cdp.eval(`document.readyState === 'complete' && typeof window.probeIpc === 'function'`);
    if (ready) break;
    await sleep(150);
  }

  return {
    cdp,
    cleanup: () => {
      cdp.close();
      killProcessTree(proc);
      try {
        fs.rmSync(profileDir, { recursive: true, force: true });
      } catch (_) {}
    },
  };
}

async function runTests() {
  console.log('🧪 Starting Live Headless Browser Load & Navigation E2E Suite...\n');
  assert(fs.existsSync(indexHtmlPath), `Missing ${indexHtmlPath}`);
  assert(fs.existsSync(cliBrowserPath), `Missing ${cliBrowserPath}`);

  const browserBin = findBrowserBinary();
  assert(browserBin, 'Could not locate Chrome or Edge binary for headless CDP E2E');
  console.log(`  Using browser binary: ${browserBin}`);
  console.log(`  Target UI URL: ${indexFileUrl}\n`);

  // =========================================================================
  // PHASE 1: Offline Mode Verification (IPC port down)
  // =========================================================================
  console.log('--- Phase 1: Offline Mode Verification ---');
  const candidatePorts = [5000, 5001, 5002, 5003, 5004, 5005, 5006, 5007, 5008, 5009, 5010, 5055];
  let preExistingServerPort = null;
  for (const p of candidatePorts) {
    try {
      const h = await fetchJson(`http://127.0.0.1:${p}/health`, 300);
      if (h.ok && h.json && h.json.service === 'modelfusion') {
        preExistingServerPort = p;
        break;
      }
    } catch (_) {}
  }

  let phase1 = null;
  try {
    phase1 = await launchHeadlessAndLoad(browserBin, indexFileUrl);
    const { cdp } = phase1;

    if (preExistingServerPort !== null) {
      console.log(`  ℹ️ Pre-existing ModelFusion server detected on :${preExistingServerPort}; isolating offline probeIpc test on closed ports.`);
      await cdp.eval(`
        window.activeServerPort = 59999;
        window.fetch = async (url, opts) => { throw new Error('Simulated offline IPC'); };
      `);
    }

    // Measure probeIpc() directly
    const ipcProbe = await cdp.eval(`(async () => {
      const t0 = performance.now();
      const ok = await window.probeIpc();
      const elapsedMs = performance.now() - t0;
      const dot = document.getElementById('dot-ipc');
      const txt = document.getElementById('text-ipc');
      const promptEl = document.getElementById('cli-prompt-input');
      const cats = document.querySelectorAll('.tool-category-header').length;
      const tools = Array.from(document.querySelectorAll('.tool-item-btn'));
      const toolIds = tools.map(el => el.getAttribute('data-tool-id')).filter(Boolean);
      return {
        ok,
        elapsedMs,
        dotClass: dot ? dot.className : '',
        ipcText: txt ? txt.textContent : '',
        promptExists: Boolean(promptEl),
        promptDisabled: promptEl ? promptEl.disabled : true,
        categoriesCount: cats,
        toolsCount: tools.length,
        uniqueToolIds: new Set(toolIds).size,
        earlyErrors: window.__e2ePageErrors || []
      };
    })()`);

    console.log('  Offline probe result:', ipcProbe);
    assert.strictEqual(ipcProbe.ok, false, 'Offline probeIpc() must return false');
    assert(ipcProbe.elapsedMs < 1500, `Offline probeIpc() took ${ipcProbe.elapsedMs.toFixed(1)}ms (expected <1500ms)`);
    assert(ipcProbe.dotClass.includes('offline'), `#dot-ipc must have class offline, got "${ipcProbe.dotClass}"`);
    assert(!ipcProbe.dotClass.includes('online'), `#dot-ipc must NOT have class online when offline`);
    assert.strictEqual(ipcProbe.promptExists, true, '#cli-prompt-input must exist');
    assert.strictEqual(ipcProbe.promptDisabled, false, '#cli-prompt-input must be enabled');
    assert.strictEqual(ipcProbe.categoriesCount, 19, `Expected 19 categories, got ${ipcProbe.categoriesCount}`);
    assert.strictEqual(ipcProbe.toolsCount, 152, `Expected 152 tools, got ${ipcProbe.toolsCount}`);
    assert.strictEqual(ipcProbe.uniqueToolIds, 152, `Expected 152 unique tool IDs, got ${ipcProbe.uniqueToolIds}`);
    assert.strictEqual(cdp.pageErrors.length, 0, `Expected 0 CDP pageerrors, got: ${cdp.pageErrors.join('; ')}`);
    assert.strictEqual(ipcProbe.earlyErrors.length, 0, `Expected 0 early pageerrors, got: ${ipcProbe.earlyErrors.join('; ')}`);

    // Offline navigateTo('https://example.com') & floating HUD toggle
    const navOffline = await cdp.eval(`(async () => {
      window.navigateTo('https://example.com');
      const floatRet = document.querySelector('.floating-return-chat-container');
      const floatDisplayDuringNav = floatRet ? getComputedStyle(floatRet).display : '';
      const frame = document.getElementById('browser-frame');
      const fallback = document.getElementById('frame-fallback');
      const immediateState = {
        floatDisplayDuringNav,
        hasSrcdocImmediate: Boolean(frame && frame.getAttribute('srcdoc') && frame.getAttribute('srcdoc').length > 20),
        srcImmediate: frame ? frame.getAttribute('src') : null,
        fallbackHiddenImmediate: fallback ? fallback.classList.contains('hidden') : false
      };
      // Wait up to 1200ms for offline client-side proxy / fallback resolution
      await new Promise(r => setTimeout(r, 1100));
      const srcAfter = frame ? (frame.getAttribute('src') || '') : '';
      const srcdocAfter = frame ? (frame.getAttribute('srcdoc') || '') : '';
      const fallbackHiddenAfter = fallback ? fallback.classList.contains('hidden') : true;

      window.showDashboard();
      const floatDisplayAfterDash = floatRet ? floatRet.style.display : '';
      const webviewHiddenAfterDash = document.getElementById('webview-view').classList.contains('hidden');
      return {
        immediateState,
        srcAfter,
        srcdocLenAfter: srcdocAfter.length,
        fallbackHiddenAfter,
        floatDisplayAfterDash,
        webviewHiddenAfterDash
      };
    })()`);

    console.log('  Offline navigation result:', navOffline);
    assert.strictEqual(navOffline.immediateState.floatDisplayDuringNav, 'flex', '#floating-return-chat-container must become flex during navigateTo');
    assert.strictEqual(navOffline.immediateState.hasSrcdocImmediate, true, '#browser-frame must immediately populate srcdoc (never blank about:blank)');
    const isStuckBlank =
      (!navOffline.srcdocLenAfter || navOffline.srcdocLenAfter === 0) &&
      (navOffline.srcAfter === '' || navOffline.srcAfter === 'about:blank') &&
      navOffline.fallbackHiddenAfter === true;
    assert.strictEqual(isStuckBlank, false, '#browser-frame must never be stuck on about:blank with hidden #frame-fallback');
    assert.strictEqual(navOffline.floatDisplayAfterDash, 'none', '#floating-return-chat-container must hide on showDashboard()');
    assert.strictEqual(navOffline.webviewHiddenAfterDash, true, '#webview-view must hide on showDashboard()');
    assert.strictEqual(cdp.pageErrors.length, 0, `Expected 0 CDP pageerrors after offline nav, got: ${cdp.pageErrors.join('; ')}`);
    console.log('  ✅ Phase 1 (Offline Mode) Passed!\n');
  } finally {
    if (phase1) phase1.cleanup();
  }

  // =========================================================================
  // PHASE 2: Online Mode Verification (clibrowser.exe --server)
  // =========================================================================
  console.log('--- Phase 2: Online Mode Verification (clibrowser.exe --server) ---');
  let serverProc = null;
  let phase2 = null;
  try {
    let serverPort = null;
    for (const p of candidatePorts) {
      if (await isPortFree(p)) {
        serverPort = p;
        break;
      }
    }
    assert(serverPort !== null, 'No free port found in ModelFusion candidate ports [5000..5010, 5055]');
    console.log(`  Spawning ${cliBrowserPath} --server --port ${serverPort}...`);

    serverProc = spawn(cliBrowserPath, ['--server', '--port', String(serverPort)], {
      cwd: repoRoot,
      stdio: 'ignore',
    });

    let healthData = null;
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      try {
        const res = await fetchJson(`http://127.0.0.1:${serverPort}/health`, 1000);
        if (res.ok && res.json && res.json.service === 'modelfusion') {
          healthData = res.json;
          break;
        }
      } catch (_) {}
    }
    assert(healthData, `clibrowser.exe --server failed to respond healthy on port ${serverPort}`);
    assert.strictEqual(healthData.status, 'ok', '/health status must be ok');
    assert.strictEqual(healthData.service, 'modelfusion', '/health service must be modelfusion');
    console.log(`  ✅ /health verified on :${serverPort}:`, healthData);

    phase2 = await launchHeadlessAndLoad(browserBin, indexFileUrl);
    const { cdp } = phase2;

    // Wait for probeIpc to discover serverPort
    let onlineState = null;
    for (let i = 0; i < 25; i++) {
      onlineState = await cdp.eval(`(() => {
        const dot = document.getElementById('dot-ipc');
        const txt = document.getElementById('text-ipc');
        return {
          isIpcOnline: Boolean(window.isIpcOnline),
          activePort: window.activeServerPort,
          dotClass: dot ? dot.className : '',
          ipcText: txt ? txt.textContent : ''
        };
      })()`);
      if (onlineState.isIpcOnline && onlineState.dotClass.includes('online')) break;
      await sleep(250);
    }

    console.log('  Online IPC state:', onlineState);
    assert.strictEqual(onlineState.isIpcOnline, true, 'window.isIpcOnline must become true');
    assert(onlineState.dotClass.includes('online'), `#dot-ipc must be online, got "${onlineState.dotClass}"`);
    assert(onlineState.ipcText.includes(`:${serverPort}`), `#text-ipc must show :${serverPort}, got "${onlineState.ipcText}"`);

    // Wait for #dot-ollama / #text-ollama to resolve cleanly without spinning forever
    let ollamaState = null;
    for (let i = 0; i < 40; i++) {
      ollamaState = await cdp.eval(`(() => {
        const dot = document.getElementById('dot-ollama');
        const txt = document.getElementById('text-ollama');
        const t = txt ? txt.textContent.trim() : '';
        const c = dot ? dot.className : '';
        return { dotClass: c, text: t };
      })()`);
      const settled =
        (ollamaState.dotClass.includes('online') || ollamaState.dotClass.includes('offline')) &&
        !ollamaState.text.includes('Auto-waking') &&
        !ollamaState.text.includes('Initializing');
      if (settled) break;
      await sleep(500);
    }
    console.log('  Online Ollama status:', ollamaState);
    assert(
      ollamaState.dotClass.includes('online') || ollamaState.dotClass.includes('offline'),
      `#dot-ollama must settle to online or offline, got "${ollamaState.dotClass}" ("${ollamaState.text}")`
    );
    assert(
      !ollamaState.text.includes('Auto-waking') && !ollamaState.text.includes('Initializing'),
      `#text-ollama must resolve instead of spinning forever (got "${ollamaState.text}")`
    );

    // Navigate to https://example.com in online mode and verify /api/proxy usage
    const navOnline = await cdp.eval(`(async () => {
      window.navigateTo('https://example.com');
      let src = '';
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 150));
        const frame = document.getElementById('browser-frame');
        src = frame ? (frame.getAttribute('src') || frame.src || '') : '';
        if (src.includes('/api/proxy')) break;
      }
      const fallback = document.getElementById('frame-fallback');
      const floatRet = document.querySelector('.floating-return-chat-container');
      return {
        src,
        fallbackHidden: fallback ? fallback.classList.contains('hidden') : false,
        floatDisplay: floatRet ? getComputedStyle(floatRet).display : '',
        earlyErrors: window.__e2ePageErrors || []
      };
    })()`);

    console.log('  Online navigation result:', navOnline);
    assert(
      navOnline.src.includes(`/api/proxy?url=${encodeURIComponent('https://example.com')}`),
      `Expected #browser-frame.src to route through /api/proxy, got "${navOnline.src}"`
    );
    assert.strictEqual(navOnline.fallbackHidden, true, '#frame-fallback must stay hidden when proxy loads');
    assert.strictEqual(navOnline.floatDisplay, 'flex', '#floating-return-chat-container must be flex');
    assert.strictEqual(cdp.pageErrors.length, 0, `Expected 0 CDP pageerrors in online mode, got: ${cdp.pageErrors.join('; ')}`);
    assert.strictEqual(navOnline.earlyErrors.length, 0, `Expected 0 early pageerrors in online mode, got: ${navOnline.earlyErrors.join('; ')}`);

    console.log('  ✅ Phase 2 (Online Mode) Passed!\n');
  } finally {
    if (phase2) phase2.cleanup();
    if (serverProc) killProcessTree(serverProc);
  }

  console.log('🎉 ALL LIVE HEADLESS BROWSER E2E LOAD & NAVIGATION TESTS PASSED (100%)!');
  process.exit(0);
}

runTests().catch((err) => {
  console.error('\n❌ LIVE BROWSER E2E SUITE FAILED:', err);
  process.exit(1);
});
