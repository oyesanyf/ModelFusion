// HugOS Browser Extension Side Panel Script
// Strictly 2 Modes: AutoResearch (:5015) and Computer Use (:5000 + content.js SoM)

document.addEventListener('DOMContentLoaded', () => {
  const AUTORESEARCH_BASE = 'http://127.0.0.1:5015';
  const MODELFUSION_BASE = 'http://127.0.0.1:5000';
  const PROBE_TIMEOUT_MS = 400;
  const ACTION_TIMEOUT_MS = 5000;
  const POLL_INTERVAL_MS = 2500;

  // Header status
  const statusBadge = document.getElementById('status-badge');
  const statusText = document.getElementById('status-text');

  // Tabs & Panels
  const tablist = document.querySelector('[role="tablist"]');
  const tabAutoResearch = document.getElementById('ext-tab-autoresearch');
  const tabComputerUse = document.getElementById('ext-tab-computer-use');
  const panelAutoResearch = document.getElementById('ext-panel-autoresearch');
  const panelComputerUse = document.getElementById('ext-panel-computer-use');
  const tabs = [tabAutoResearch, tabComputerUse];
  const panels = [panelAutoResearch, panelComputerUse];

  // AutoResearch DOM refs
  const arOfflineBanner = document.getElementById('ar-offline-banner');
  const arRetryBtn = document.getElementById('ar-retry-btn');
  const arStateBadge = document.getElementById('ar-state-badge');
  const arStateText = document.getElementById('ar-state-text');
  const arBranch = document.getElementById('ar-branch');
  const arBestBpb = document.getElementById('ar-best-bpb');
  const arKeepCount = document.getElementById('ar-keep-count');
  const arDiscardCount = document.getElementById('ar-discard-count');
  const arCrashCount = document.getElementById('ar-crash-count');
  const arKeepRate = document.getElementById('ar-keep-rate');
  const arBtnStep = document.getElementById('ar-btn-step');
  const arBtnLoop = document.getElementById('ar-btn-loop');
  const arBtnPause = document.getElementById('ar-btn-pause');
  const arBtnStop = document.getElementById('ar-btn-stop');
  const arBtnStudio = document.getElementById('ar-btn-studio');
  const arStatusLog = document.getElementById('ar-status-log');

  // Computer Use DOM refs
  const pageTitle = document.getElementById('page-title');
  const chatFeed = document.getElementById('chat-feed');
  const promptInput = document.getElementById('prompt-input');
  const sendButton = document.getElementById('send-button');
  const chipSom = document.getElementById('chip-som');
  const chipGround = document.getElementById('chip-ground');
  const chipCu = document.getElementById('chip-cu');

  let activeMode = 'autoresearch';
  let pollTimerId = null;
  let lastActiveTab = null;

  // -----------------------------------------------------------------
  // Helpers: Safe Fetch & Safe DOM
  // -----------------------------------------------------------------
  async function fetchWithTimeout(url, options = {}, timeoutMs = PROBE_TIMEOUT_MS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  function setHeaderStatus(mode, label) {
    if (!statusBadge || !statusText) return;
    statusBadge.classList.remove('online', 'offline', 'checking');
    statusBadge.classList.add(mode);
    statusText.textContent = label;
  }

  function setArLog(text) {
    if (arStatusLog) {
      arStatusLog.textContent = text;
    }
  }

  // -----------------------------------------------------------------
  // Accessible 2-Tab Mode Switcher + beforematch
  // -----------------------------------------------------------------
  function selectMode(mode, focusTab = false) {
    activeMode = mode === 'computer-use' ? 'computer-use' : 'autoresearch';
    const isAr = activeMode === 'autoresearch';

    tabAutoResearch.setAttribute('aria-selected', String(isAr));
    tabAutoResearch.setAttribute('tabindex', isAr ? '0' : '-1');
    tabComputerUse.setAttribute('aria-selected', String(!isAr));
    tabComputerUse.setAttribute('tabindex', !isAr ? '0' : '-1');

    if (isAr) {
      panelAutoResearch.removeAttribute('hidden');
      panelAutoResearch.setAttribute('tabindex', '0');
      panelComputerUse.setAttribute('hidden', 'until-found');
      panelComputerUse.removeAttribute('tabindex');
    } else {
      panelComputerUse.removeAttribute('hidden');
      panelComputerUse.setAttribute('tabindex', '0');
      panelAutoResearch.setAttribute('hidden', 'until-found');
      panelAutoResearch.removeAttribute('tabindex');
    }

    if (focusTab) {
      (isAr ? tabAutoResearch : tabComputerUse).focus();
    }

    if (isAr) {
      pollAutoResearch();
      startPolling();
    } else {
      stopPolling();
      refreshBackendStatus();
    }
  }

  tabAutoResearch.addEventListener('click', () => selectMode('autoresearch', false));
  tabComputerUse.addEventListener('click', () => selectMode('computer-use', false));

  if (tablist) {
    tablist.addEventListener('keydown', (e) => {
      const idx = tabs.indexOf(document.activeElement);
      if (idx === -1) return;
      let nextIdx = idx;
      if (e.key === 'ArrowRight') {
        nextIdx = (idx + 1) % tabs.length;
      } else if (e.key === 'ArrowLeft') {
        nextIdx = (idx - 1 + tabs.length) % tabs.length;
      } else if (e.key === 'Home') {
        nextIdx = 0;
      } else if (e.key === 'End') {
        nextIdx = tabs.length - 1;
      } else {
        return;
      }
      e.preventDefault();
      selectMode(nextIdx === 0 ? 'autoresearch' : 'computer-use', true);
    });
  }

  panels.forEach((panel, idx) => {
    panel.addEventListener('beforematch', () => {
      selectMode(idx === 0 ? 'autoresearch' : 'computer-use', false);
    });
  });

  // -----------------------------------------------------------------
  // Mode 1: AutoResearch (:5015) Telemetry & Controls
  // -----------------------------------------------------------------
  function setLoopStateBadge(rawState, online) {
    if (!arStateBadge || !arStateText) return;
    arStateBadge.classList.remove('state-offline', 'state-idle', 'state-running', 'state-paused', 'state-stopped');
    const iconEl = arStateBadge.querySelector('.state-icon');

    if (!online) {
      arStateBadge.classList.add('state-offline');
      if (iconEl) iconEl.textContent = '○';
      arStateText.textContent = 'OFFLINE';
      return;
    }

    const state = String(rawState || 'idle').trim().toUpperCase();
    arStateText.textContent = state;
    if (
      state === 'RUNNING' ||
      state === 'RUNNING_LOOP' ||
      state === 'RUNNING_MANUAL' ||
      state === 'RUNNING_BASELINE' ||
      state === 'PREPARING' ||
      state === 'LOOPING' ||
      state === 'ACTIVE'
    ) {
      arStateBadge.classList.add('state-running');
      if (iconEl) iconEl.textContent = '●';
    } else if (state === 'PAUSED' || state === 'PAUSING') {
      arStateBadge.classList.add('state-paused');
      if (iconEl) iconEl.textContent = '⏸';
    } else if (state === 'STOPPED' || state === 'ERROR') {
      arStateBadge.classList.add('state-stopped');
      if (iconEl) iconEl.textContent = '■';
    } else {
      arStateBadge.classList.add('state-idle');
      if (iconEl) iconEl.textContent = '◆';
    }
  }

  function setActionButtonsDisabled(disabled) {
    [arBtnStep, arBtnLoop, arBtnPause, arBtnStop].forEach((btn) => {
      if (btn) btn.disabled = disabled;
    });
  }

  function resetOfflineTelemetry() {
    if (arOfflineBanner) arOfflineBanner.hidden = false;
    setLoopStateBadge('OFFLINE', false);
    if (arBranch) arBranch.textContent = '—';
    if (arBestBpb) arBestBpb.textContent = '—';
    if (arKeepCount) arKeepCount.textContent = '—';
    if (arDiscardCount) arDiscardCount.textContent = '—';
    if (arCrashCount) arCrashCount.textContent = '—';
    if (arKeepRate) arKeepRate.textContent = '—';
    setActionButtonsDisabled(true);
    setHeaderStatus('offline', ':5015 Offline');
  }

  function renderTelemetry(resultsData, analysisData, filesData, healthData) {
    if (arOfflineBanner) arOfflineBanner.hidden = true;
    setActionButtonsDisabled(false);

    const state =
      (resultsData && resultsData.loop_state) ||
      (healthData && healthData.loop_state) ||
      'idle';
    setLoopStateBadge(state, true);

    const branch =
      (filesData && filesData.git_branch) ||
      (resultsData && resultsData.last_kept_commit) ||
      '—';
    if (arBranch) arBranch.textContent = String(branch);

    const rows = Array.isArray(resultsData && resultsData.rows) ? resultsData.rows : [];
    const counts = analysisData && analysisData.counts ? analysisData.counts : null;

    let keep = counts && counts.keep != null ? counts.keep : null;
    let discard = counts && counts.discard != null ? counts.discard : null;
    let crash = counts && counts.crash != null ? counts.crash : null;

    if (keep == null) {
      keep = rows.filter((r) => String(r.status || '').toLowerCase() === 'keep').length;
    }
    if (discard == null) {
      discard = rows.filter((r) => String(r.status || '').toLowerCase() === 'discard').length;
    }
    if (crash == null) {
      crash = rows.filter((r) => String(r.status || '').toLowerCase() === 'crash').length;
    }

    const bestBpb =
      (resultsData && resultsData.best_val_bpb) ??
      (analysisData && analysisData.best_bpb) ??
      (resultsData && resultsData.baseline_val_bpb) ??
      (analysisData && analysisData.baseline_bpb) ??
      null;

    const kNum = Number.isFinite(Number(keep)) ? Number(keep) : 0;
    const dNum = Number.isFinite(Number(discard)) ? Number(discard) : 0;
    const cNum = Number.isFinite(Number(crash)) ? Number(crash) : 0;
    const total = counts && Number.isFinite(Number(counts.total)) ? Number(counts.total) : rows.length;

    if (arKeepCount) arKeepCount.textContent = String(kNum);
    if (arDiscardCount) arDiscardCount.textContent = String(dNum);
    if (arCrashCount) arCrashCount.textContent = String(cNum);

    if (arBestBpb) {
      const bpbNum = Number(bestBpb);
      arBestBpb.textContent =
        bestBpb != null && Number.isFinite(bpbNum) && bpbNum > 0
          ? bpbNum.toFixed(6)
          : '—';
    }

    if (arKeepRate) {
      if (analysisData && analysisData.keep_rate_pct != null && Number.isFinite(Number(analysisData.keep_rate_pct))) {
        arKeepRate.textContent = `${Number(analysisData.keep_rate_pct).toFixed(1)}%`;
      } else {
        const denom = kNum + dNum;
        arKeepRate.textContent = denom > 0 ? `${((kNum / denom) * 100).toFixed(1)}%` : '0.0%';
      }
    }

    setHeaderStatus('online', `:5015 ${String(state).toUpperCase()}`);
    if (healthData && !healthData.workspace_dir) {
      setArLog('Connected to :5015. Open or initialize a workspace in AutoResearch Studio.');
    } else {
      const commitNote = resultsData && resultsData.last_kept_commit ? ` | Kept: ${resultsData.last_kept_commit}` : '';
      setArLog(`Connected to ${AUTORESEARCH_BASE} (${total} experiments logged${commitNote}).`);
    }
  }

  async function pollAutoResearch() {
    if (activeMode !== 'autoresearch') return;
    try {
      const healthRes = await fetchWithTimeout(`${AUTORESEARCH_BASE}/health`, { method: 'GET' }, PROBE_TIMEOUT_MS);
      if (!healthRes || !healthRes.ok) {
        resetOfflineTelemetry();
        setArLog('AutoResearch daemon (:5015) did not return 200 OK.');
        return;
      }
      const healthData = await healthRes.json().catch(() => null);
      const serviceStr = healthData && typeof healthData.service === 'string' ? healthData.service.toLowerCase() : '';
      if (serviceStr && !serviceStr.includes('autoresearch') && !serviceStr.includes('hugos')) {
        resetOfflineTelemetry();
        setArLog('Unexpected service on port 5015.');
        return;
      }

      if (!healthData || !healthData.workspace_dir) {
        renderTelemetry({}, {}, {}, healthData);
        return;
      }

      const [resOut, analysisOut, filesOut] = await Promise.allSettled([
        fetchWithTimeout(`${AUTORESEARCH_BASE}/api/autoresearch/results`, { method: 'GET' }, PROBE_TIMEOUT_MS),
        fetchWithTimeout(`${AUTORESEARCH_BASE}/api/autoresearch/analysis`, { method: 'GET' }, PROBE_TIMEOUT_MS),
        fetchWithTimeout(`${AUTORESEARCH_BASE}/api/autoresearch/files`, { method: 'GET' }, PROBE_TIMEOUT_MS)
      ]);

      const resultsData =
        resOut.status === 'fulfilled' && resOut.value && resOut.value.ok
          ? await resOut.value.json().catch(() => ({}))
          : {};
      const analysisData =
        analysisOut.status === 'fulfilled' && analysisOut.value && analysisOut.value.ok
          ? await analysisOut.value.json().catch(() => ({}))
          : {};
      const filesData =
        filesOut.status === 'fulfilled' && filesOut.value && filesOut.value.ok
          ? await filesOut.value.json().catch(() => ({}))
          : {};

      renderTelemetry(resultsData, analysisData, filesData, healthData);
    } catch (_) {
      resetOfflineTelemetry();
      setArLog('AutoResearch daemon (:5015) offline.');
    }
  }

  function startPolling() {
    stopPolling();
    pollTimerId = setInterval(() => {
      if (!document.hidden && activeMode === 'autoresearch') {
        pollAutoResearch();
      }
    }, POLL_INTERVAL_MS);
  }

  function stopPolling() {
    if (pollTimerId !== null) {
      clearInterval(pollTimerId);
      pollTimerId = null;
    }
  }

  async function sendAutoResearchAction(endpoint, payload = {}) {
    setArLog(`Dispatching POST ${endpoint}...`);
    try {
      const res = await fetchWithTimeout(
        `${AUTORESEARCH_BASE}${endpoint}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload)
        },
        ACTION_TIMEOUT_MS
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setArLog(`Error ${res.status}: ${data.error || res.statusText}`);
      } else {
        setArLog(data.message || `Executed ${endpoint} (${data.status || 'ok'}).`);
      }
      await pollAutoResearch();
    } catch (err) {
      resetOfflineTelemetry();
      setArLog(`Failed to reach ${AUTORESEARCH_BASE}${endpoint}: ${err.message}`);
    }
  }

  if (arRetryBtn) arRetryBtn.addEventListener('click', pollAutoResearch);
  if (arBtnStep) arBtnStep.addEventListener('click', () => sendAutoResearchAction('/api/autoresearch/loop/step', {}));
  if (arBtnLoop) arBtnLoop.addEventListener('click', () => sendAutoResearchAction('/api/autoresearch/loop/start', { max_experiments: 0 }));
  if (arBtnPause) arBtnPause.addEventListener('click', () => sendAutoResearchAction('/api/autoresearch/loop/pause', {}));
  if (arBtnStop) arBtnStop.addEventListener('click', () => sendAutoResearchAction('/api/autoresearch/loop/stop', {}));

  if (arBtnStudio) {
    arBtnStudio.addEventListener('click', async () => {
      try {
        const allTabs = await chrome.tabs.query({});
        const studioTab = allTabs.find((t) => {
          if (!t || typeof t.url !== 'string') return false;
          const u = t.url.toLowerCase();
          return (
            (u.startsWith('file://') && (u.includes('/browser/ui/index.html') || u.includes('/hugos browser/ui/index.html'))) ||
            u.startsWith('http://127.0.0.1:5000/') ||
            u.startsWith('http://localhost:5000/')
          );
        });

        if (studioTab && typeof studioTab.id === 'number') {
          if (typeof studioTab.windowId === 'number') {
            await chrome.windows.update(studioTab.windowId, { focused: true }).catch(() => {});
          }
          await chrome.tabs.update(studioTab.id, { active: true });
          await chrome.scripting.executeScript({
            target: { tabId: studioTab.id },
            func: () => {
              const targetOrigin = window.location.origin && window.location.origin !== 'null' ? window.location.origin : '*';
              window.postMessage({ source: 'hugos-extension', type: 'OPEN_AUTORESEARCH_STUDIO' }, targetOrigin);
            }
          }).catch(() => {});
          setArLog('Focused HugOS AutoResearch Studio tab.');
          return;
        }

        // Open new tab if main UI tab is not currently open
        let targetUrl = 'file:///D:/harfile/ModelFusion/browser/ui/index.html#autoresearch';
        try {
          const hRes = await fetchWithTimeout(`${MODELFUSION_BASE}/health`, { method: 'GET' }, PROBE_TIMEOUT_MS);
          if (hRes && hRes.ok) {
            targetUrl = `${MODELFUSION_BASE}/index.html#autoresearch`;
          }
        } catch (_) {}

        await chrome.tabs.create({ url: targetUrl });
        setArLog('Opened HugOS AutoResearch Studio tab.');
      } catch (err) {
        setArLog(`Unable to open Studio tab: ${err.message}`);
      }
    });
  }

  // -----------------------------------------------------------------
  // Mode 2: Computer Use (:5000 + background.js + content.js)
  // -----------------------------------------------------------------
  async function refreshActiveTabContext() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs && tabs[0]) {
        lastActiveTab = tabs[0];
        if (pageTitle) {
          pageTitle.textContent = `${tabs[0].title || 'Untitled'} (${tabs[0].url || ''})`;
        }
      }
    } catch (_) {
      if (pageTitle) pageTitle.textContent = 'Unavailable';
    }
  }

  async function refreshBackendStatus() {
    if (activeMode !== 'computer-use') return;
    setHeaderStatus('checking', 'Checking...');
    try {
      const res = await chrome.runtime.sendMessage({ type: 'CHECK_MODELFUSION_STATUS' });
      if (res && res.online) {
        const count = Array.isArray(res.models) ? res.models.length : 0;
        setHeaderStatus('online', count > 0 ? `Ready (${count} models)` : 'IPC Ready');
      } else {
        setHeaderStatus('offline', 'IPC Offline');
      }
    } catch (_) {
      setHeaderStatus('offline', 'IPC Offline');
    }
  }

  function appendMessage(sender, text, detailsList = null) {
    if (!chatFeed) return;
    const msgDiv = document.createElement('div');
    msgDiv.className = `message ${sender === 'user' ? 'user' : 'assistant'}`;

    const headerDiv = document.createElement('div');
    headerDiv.className = 'message-header';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'sender-name';
    nameSpan.textContent = sender === 'user' ? 'You' : 'HugOS Computer Use';

    const timeSpan = document.createElement('span');
    timeSpan.className = 'timestamp';
    timeSpan.textContent = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    headerDiv.appendChild(nameSpan);
    headerDiv.appendChild(timeSpan);

    const contentDiv = document.createElement('div');
    contentDiv.className = 'message-content';

    const p = document.createElement('p');
    p.textContent = text;
    contentDiv.appendChild(p);

    if (Array.isArray(detailsList) && detailsList.length > 0) {
      const ul = document.createElement('ul');
      ul.className = 'detail-list';
      for (const item of detailsList) {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      }
      contentDiv.appendChild(ul);
    }

    msgDiv.appendChild(headerDiv);
    msgDiv.appendChild(contentDiv);
    chatFeed.appendChild(msgDiv);
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }

  async function sendToActiveTab(payload) {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') {
      return { error: 'No active tab found.' };
    }
    try {
      const response = await chrome.tabs.sendMessage(tab.id, payload);
      return response || { error: 'No response from page content script.' };
    } catch (err) {
      // Attempt on-demand content script injection for tabs opened before extension reload
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js']
        });
        const retryResponse = await chrome.tabs.sendMessage(tab.id, payload);
        return retryResponse || { error: 'Content script returned empty response.' };
      } catch (injectErr) {
        return { error: `Active tab cannot be scripted (${injectErr.message || err.message}).` };
      }
    }
  }

  async function dispatchComputerUseGoal(goalText) {
    const somRes = await sendToActiveTab({ action: 'get_som_elements' });
    const elements = Array.isArray(somRes && somRes.elements) ? somRes.elements : [];
    const tabUrl = lastActiveTab && lastActiveTab.url ? lastActiveTab.url : '';
    const tabTitle = lastActiveTab && lastActiveTab.title ? lastActiveTab.title : '';

    // 1. Try direct POST /api/computer-use on ModelFusion :5000
    try {
      const res = await fetchWithTimeout(
        `${MODELFUSION_BASE}/api/computer-use`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            goal: goalText,
            url: tabUrl,
            title: tabTitle,
            som_elements: elements.slice(0, 60)
          })
        },
        15000
      );
      if (res && res.ok) {
        const data = await res.json().catch(() => ({}));
        const resultObj = data && data.result ? data.result : data;
        const summary =
          (resultObj && (resultObj.summary || resultObj.output || resultObj.message || resultObj.action)) ||
          JSON.stringify(resultObj);
        appendMessage('assistant', `Completed Computer Use action: ${summary}`);
        return;
      }
    } catch (_) {
      // Fall through to background.js EXECUTE_CLI_COMMAND across candidate IPC ports
    }

    // 2. Fallback via background.js EXECUTE_CLI_COMMAND
    try {
      const cliCmd = `@agent computer-use ${goalText}${tabUrl ? ` --url "${tabUrl}"` : ''}`;
      const ipcRes = await chrome.runtime.sendMessage({
        type: 'EXECUTE_CLI_COMMAND',
        command: cliCmd
      });
      if (ipcRes && !ipcRes.error) {
        const output = ipcRes.output || ipcRes.stdout || ipcRes.message || JSON.stringify(ipcRes);
        appendMessage('assistant', String(output));
      } else {
        appendMessage(
          'assistant',
          `Computer Use IPC error: ${(ipcRes && ipcRes.error) || 'ModelFusion :5000 server offline.'}`
        );
      }
    } catch (err) {
      appendMessage('assistant', `Failed to dispatch Computer Use command: ${err.message}`);
    }
  }

  if (chipSom) {
    chipSom.addEventListener('click', async () => {
      const res = await sendToActiveTab({ action: 'toggle_som' });
      if (res && res.status === 'injected') {
        appendMessage(
          'assistant',
          `Set-of-Mark injected: tagged ${res.count} interactive elements. Type "click [1]" to activate a mark.`
        );
      } else if (res && res.status === 'cleared') {
        appendMessage('assistant', 'Set-of-Mark visual overlays cleared.');
      } else {
        appendMessage('assistant', res && res.error ? res.error : 'Could not toggle Set-of-Mark on this page.');
      }
    });
  }

  if (chipGround) {
    chipGround.addEventListener('click', async () => {
      appendMessage('user', 'Screen Grounding');
      const res = await sendToActiveTab({ action: 'get_som_elements' });
      if (res && Array.isArray(res.elements)) {
        const preview = res.elements.slice(0, 8).map(
          (el) => `[${el.id}] <${el.tag}> ${el.text || '(no label)'} (${el.rect.x}, ${el.rect.y})`
        );
        appendMessage(
          'assistant',
          `Grounded ${res.elements.length} interactive elements on the active tab:`,
          preview
        );
      } else {
        appendMessage('assistant', (res && res.error) || 'Screen grounding failed on active tab.');
      }
    });
  }

  if (chipCu) {
    chipCu.addEventListener('click', async () => {
      const customGoal = promptInput ? promptInput.value.trim() : '';
      const goal = customGoal || `Inspect and interact with ${lastActiveTab && lastActiveTab.title ? lastActiveTab.title : 'active page'}`;
      if (customGoal && promptInput) promptInput.value = '';
      appendMessage('user', goal);
      await dispatchComputerUseGoal(goal);
    });
  }

  async function handleUserSubmit() {
    if (!promptInput) return;
    const raw = promptInput.value.trim();
    if (!raw) return;

    appendMessage('user', raw);
    promptInput.value = '';

    // Direct Set-of-Mark click: "click [1]" or "click 1"
    const clickMatch = raw.match(/^click\s+\[?(\d+)\]?$/i);
    if (clickMatch) {
      const markId = Number(clickMatch[1]);
      const res = await sendToActiveTab({ action: 'click_mark', markId });
      if (res && res.success) {
        appendMessage('assistant', `Clicked Set-of-Mark element [${markId}].`);
      } else {
        appendMessage('assistant', (res && res.error) || `Mark [${markId}] not found.`);
      }
      return;
    }

    await dispatchComputerUseGoal(raw);
  }

  if (sendButton) {
    sendButton.addEventListener('click', handleUserSubmit);
  }
  if (promptInput) {
    promptInput.addEventListener('keydown', (e) => {
      if (e.isComposing) return;
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleUserSubmit();
      }
    });
  }

  // -----------------------------------------------------------------
  // Initialization & Tab Lifecycle Listeners
  // -----------------------------------------------------------------
  refreshActiveTabContext();
  if (chrome.tabs && chrome.tabs.onActivated) {
    chrome.tabs.onActivated.addListener(refreshActiveTabContext);
  }
  if (chrome.tabs && chrome.tabs.onUpdated) {
    chrome.tabs.onUpdated.addListener(refreshActiveTabContext);
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && activeMode === 'autoresearch') {
      pollAutoResearch();
    }
  });

  // Start in AutoResearch mode (matches initial HTML state)
  selectMode('autoresearch', false);
});
