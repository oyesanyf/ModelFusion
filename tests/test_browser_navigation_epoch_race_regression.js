/**
 * Regression Test: HugOS Browser navigateTo() Epoch Cancellation & Client-Proxy Race
 *
 * Reproduces two navigation race conditions in browser/ui/app.js:
 * 1. Blocking URL (awaiting probeIpc()) followed immediately by a non-blocking local URL:
 *    the non-blocking branch must still advance activeNavigationEpoch so the stale
 *    probeIpc().then(...) callback cannot clobber the active local iframe.
 * 2. Slow renderClientSideProxiedPage() fetch resolving after a subsequent navigateTo():
 *    renderClientSideProxiedPage() must check the navigation epoch before mutating
 *    #browser-frame srcdoc/src or #frame-fallback.
 */

const assert = require('assert');
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const INDEX_URL = 'file:///' + path.join(REPO_ROOT, 'browser', 'ui', 'index.html').replace(/\\/g, '/');

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function findBrowserBinary() {
  const localAppData = process.env.LOCALAPPDATA || '';
  const candidates = [
    path.join(REPO_ROOT, 'browser', 'Chromium-win32-x64', 'chrome.exe'),
  ];
  const pwDir = path.join(localAppData, 'ms-playwright');
  if (fs.existsSync(pwDir)) {
    try {
      for (const entry of fs.readdirSync(pwDir).sort().reverse()) {
        if (entry.startsWith('chromium_headless_shell-')) {
          candidates.push(path.join(pwDir, entry, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'));
        } else if (entry.startsWith('chromium-')) {
          candidates.push(path.join(pwDir, entry, 'chrome-win64', 'chrome.exe'));
          candidates.push(path.join(pwDir, entry, 'chrome-win', 'chrome.exe'));
        }
      }
    } catch (_) {}
  }
  candidates.push(
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(localAppData, 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(localAppData, 'Microsoft\\Edge\\Application\\msedge.exe')
  );
  return candidates.find(c => c && fs.existsSync(c)) || null;
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 });
    } else {
      proc.kill('SIGKILL');
    }
  } catch (_) {}
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.id = 0;
    this.pending = new Map();
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      this.ws.onopen = () => resolve();
      this.ws.onerror = reject;
      this.ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data);
          if (msg.id && this.pending.has(msg.id)) {
            const { resolve: res, reject: rej } = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            if (msg.error) rej(new Error(msg.error.message || JSON.stringify(msg.error)));
            else res(msg.result);
          }
        } catch (_) {}
      };
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
    }
    return res.result ? res.result.value : undefined;
  }
  close() {
    try { if (this.ws) this.ws.close(); } catch (_) {}
  }
}

async function run() {
  const browserBin = findBrowserBinary();
  assert(browserBin, 'Chromium/Chrome/Edge binary must be available');

  const localContentPort = await getFreePort();
  const cdpPort = await getFreePort();
  let localServer = null;
  let browserProc = null;
  let tempProfile = null;
  let cdp = null;

  try {
    localServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      res.end('<!DOCTYPE html><html><body><h1>LOCAL_EPHEMERAL_OK</h1></body></html>');
    });
    await new Promise(r => localServer.listen(localContentPort, '127.0.0.1', r));

    tempProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'hugos-nav-race-reg-'));
    browserProc = spawn(browserBin, [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      '--remote-allow-origins=*',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      `--user-data-dir=${tempProfile}`,
      'about:blank'
    ], { stdio: 'ignore' });

    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      await sleep(200);
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(500) });
        if (res.ok) {
          const list = await res.json();
          const page = list.find(t => t.type === 'page') || list[0];
          if (page && page.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch (_) {}
    }
    assert(wsUrl, 'Failed to obtain CDP WebSocket URL');

    cdp = new CdpClient(wsUrl);
    await cdp.connect();
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Fetch.enable', {
      patterns: [
        ...[5000, 5001, 5002, 5003, 5004, 5005, 5006, 5007, 5008, 5009, 5010, 5055].map(p => ({
          urlPattern: `http://127.0.0.1:${p}/*`,
          requestStage: 'Request'
        })),
        { urlPattern: 'https://api.allorigins.win/*', requestStage: 'Request' },
        { urlPattern: 'https://api.codetabs.com/*', requestStage: 'Request' },
        { urlPattern: 'https://r.jina.ai/*', requestStage: 'Request' }
      ]
    });

    let slowIpcDelayMs = 0;
    cdp.ws.addEventListener('message', async (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.method === 'Fetch.requestPaused') {
          const u = msg.params.request.url;
          if (slowIpcDelayMs > 0 && u.includes('127.0.0.1:5005')) {
            await sleep(slowIpcDelayMs);
          }
          if (u.includes('allorigins.win') && u.includes('github.com')) {
            await sleep(600);
            const body = Buffer.from(JSON.stringify({
              contents: '<html><body><h1>STALE_GITHUB_PROXY_CONTENT_1234567890_1234567890_1234567890_1234567890_1234567890</h1></body></html>'
            })).toString('base64');
            await cdp.send('Fetch.fulfillRequest', {
              requestId: msg.params.requestId,
              responseCode: 200,
              responseHeaders: [
                { name: 'Content-Type', value: 'application/json' },
                { name: 'Access-Control-Allow-Origin', value: '*' }
              ],
              body
            }).catch(() => {});
          } else {
            await cdp.send('Fetch.failRequest', {
              requestId: msg.params.requestId,
              errorReason: 'ConnectionRefused'
            }).catch(() => {});
          }
        }
      } catch (_) {}
    });

    await cdp.send('Page.navigate', { url: INDEX_URL });
    for (let i = 0; i < 40; i++) {
      await sleep(150);
      if ((await cdp.eval('document.readyState').catch(() => '')) === 'complete') break;
    }
    await sleep(600);

    const localUrl = `http://127.0.0.1:${localContentPort}/local_test.html`;

    // Case 0: Standalone DOMContentLoaded helpers & window.* exports must be live before any executeCliCommand() call
    const bootExports = await cdp.eval(`(() => ({
      isJobPortalUrl: typeof window.isJobPortalUrl,
      extractExamQuestions: typeof window.extractExamQuestions,
      buildCandidateProfileCardHtml: typeof window.buildCandidateProfileCardHtml,
      classifyPageArchetype: typeof window.classifyPageArchetype,
      buildInteractiveJobPortalHtml: typeof window.buildInteractiveJobPortalHtml,
      executeCliCommand: typeof window.executeCliCommand
    }))()`);
    for (const fnName of [
      'isJobPortalUrl',
      'extractExamQuestions',
      'buildCandidateProfileCardHtml',
      'classifyPageArchetype',
      'buildInteractiveJobPortalHtml',
      'executeCliCommand'
    ]) {
      assert.strictEqual(
        bootExports[fnName],
        'function',
        `Expected window.${fnName} === 'function' immediately after DOMContentLoaded (got ${bootExports[fnName]})`
      );
    }

    // Case 1: Blocking URL -> immediate non-blocking local URL must cancel pending probeIpc() continuation
    slowIpcDelayMs = 150;
    const race1 = await cdp.eval(`(async () => {
      window.navigateTo('https://github.com');
      window.navigateTo(${JSON.stringify(localUrl)});
      await new Promise(r => setTimeout(r, 1500));
      const bf = document.getElementById('browser-frame');
      return {
        frameSrc: bf ? bf.getAttribute('src') : null,
        hasSrcdoc: bf ? bf.hasAttribute('srcdoc') : false
      };
    })()`);
    assert.strictEqual(race1.frameSrc, localUrl, 'Stale blocking navigateTo() overwrote subsequent non-blocking local URL src');
    assert.strictEqual(race1.hasSrcdoc, false, 'Stale blocking navigateTo() injected srcdoc over non-blocking local URL');

    // Case 2: Slow renderClientSideProxiedPage() must not clobber subsequent navigateTo()
    slowIpcDelayMs = 0;
    const race2 = await cdp.eval(`(async () => {
      window.navigateTo('https://github.com');
      await new Promise(r => setTimeout(r, 200));
      window.navigateTo(${JSON.stringify(localUrl)});
      await new Promise(r => setTimeout(r, 1200));
      const bf = document.getElementById('browser-frame');
      return {
        frameSrc: bf ? bf.getAttribute('src') : null,
        hasSrcdoc: bf ? bf.hasAttribute('srcdoc') : false,
        srcdoc: bf ? (bf.getAttribute('srcdoc') || '') : ''
      };
    })()`);
    assert.strictEqual(race2.frameSrc, localUrl, 'Delayed renderClientSideProxiedPage() overwrote subsequent local URL src');
    assert.strictEqual(race2.hasSrcdoc, false, 'Delayed renderClientSideProxiedPage() injected stale srcdoc');
    assert(!race2.srcdoc.includes('STALE_GITHUB_PROXY_CONTENT'), 'Stale github.com proxy HTML leaked into active frame');

    // Case 3 (Probe 1A): Blocking URL -> immediate job portal URL cancels stale proxy AND renders Job Board Mirror
    const race3 = await cdp.eval(`(async () => {
      window.navigateTo('https://github.com');
      window.navigateTo('https://www.linkedin.com/jobs');
      await new Promise(r => setTimeout(r, 1500));
      const bf = document.getElementById('browser-frame');
      return {
        frameSrc: bf ? bf.getAttribute('src') : null,
        srcdoc: bf ? (bf.getAttribute('srcdoc') || '') : ''
      };
    })()`);
    assert(!race3.srcdoc.includes('STALE_GITHUB_PROXY_CONTENT'), 'Stale github.com proxy HTML leaked over Job Board Mirror');
    assert(!race3.srcdoc.includes('External Website View'), 'Job portal URL fell through to External Website View instead of Job Board Mirror');
    assert(
      race3.srcdoc.includes('HugOS Verified Live Job Board Mirror') && race3.srcdoc.includes('Verified Job Listings'),
      `Expected Job Board Mirror HTML for linkedin.com/jobs, got srcdoc prefix: ${race3.srcdoc.slice(0, 300)}`
    );

    console.log('✅ All navigateTo() epoch cancellation, boot export, & Job Board Mirror regression checks passed.');
  } finally {
    if (cdp) cdp.close();
    if (browserProc) killProcessTree(browserProc);
    if (localServer) {
      try { localServer.closeAllConnections(); } catch (_) {}
      await new Promise(r => localServer.close(r));
    }
    if (tempProfile) {
      try { fs.rmSync(tempProfile, { recursive: true, force: true }); } catch (_) {}
    }
  }
}

run().then(() => process.exit(0)).catch(err => {
  console.error('❌ Regression check failed:', err);
  process.exit(1);
});
