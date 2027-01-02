// HugOS Browser - AutoResearch Studio Controller & Accessible 2-Mode Switcher
// Wires 100% of Karpathy AutoResearch daemon endpoints on http://127.0.0.1:5015.

(function () {
  'use strict';

  const MODE_STORAGE_KEY = 'hugos_browser_active_mode';
  const PORT_STORAGE_KEY = 'hugos_autoresearch_port';
  const WORKSPACE_STORAGE_KEY = 'hugos_autoresearch_workspace';
  const DEFAULT_AR_PORT = 5015;
  const BRANCH_TAG_RE = /^[a-zA-Z0-9._-]{1,48}$/;
  const textCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const interactedInvalidMap = new WeakMap();
  const supportsUserInvalid = (typeof CSS !== 'undefined' && typeof CSS.supports === 'function')
    ? CSS.supports('selector(:user-invalid)')
    : true;

  let eventSource = null;
  let sseReconnectTimer = null;
  let pollTimer = null;
  let elapsedTimer = null;
  let trialStartMs = null;
  let isDaemonOnline = false;
  let currentWorkspaceDir = '';
  let currentLoopState = 'idle';
  let currentResultsRows = [];
  let sortState = { col: 'index', dir: 'ascending' };
  const logLinesBuffer = [];
  const MAX_LOG_LINES = 400;

  // -------------------------------------------------------------------------
  // Base URL & Timeout-Safe Fetch
  // -------------------------------------------------------------------------

  function getAutoResearchPort() {
    try {
      const saved = parseInt(localStorage.getItem(PORT_STORAGE_KEY) || '', 10);
      if (saved && saved > 0 && saved <= 65535 && saved !== 5050) return saved;
    } catch (_) {}
    return DEFAULT_AR_PORT;
  }

  function setAutoResearchPort(port) {
    const p = parseInt(port, 10);
    if (!p || p <= 0 || p > 65535 || p === 5050) return DEFAULT_AR_PORT;
    try {
      localStorage.setItem(PORT_STORAGE_KEY, String(p));
    } catch (_) {}
    return p;
  }

  function getBaseUrl() {
    return `http://127.0.0.1:${getAutoResearchPort()}`;
  }

  async function arFetch(path, options = {}) {
    const { timeoutMs = 8000, ...fetchOpts } = options;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${getBaseUrl()}${path}`, {
        ...fetchOpts,
        signal: controller.signal
      });
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function arJson(path, options = {}) {
    const res = await arFetch(path, options);
    let data = {};
    try {
      data = await res.json();
    } catch (_) {}
    if (!res.ok) {
      const msg = (data && data.error) ? data.error : `HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.payload = data;
      throw err;
    }
    return data;
  }

  // -------------------------------------------------------------------------
  // Accessible 2-Mode Tab Controller (AutoResearch <-> Computer Use)
  // -------------------------------------------------------------------------

  function switchBrowserMode(mode, options = {}) {
    const normalized = (mode === 'computer-use') ? 'computer-use' : 'autoresearch';
    const focusTab = Boolean(options && options.focusTab);
    const tabAr = document.getElementById('menu-autoresearch');
    const tabCu = document.getElementById('menu-computer-use');
    const panelAr = document.getElementById('panel-autoresearch');
    const panelCu = document.getElementById('panel-computer-use');
    const modePill = document.getElementById('header-active-mode-pill');

    const isAr = normalized === 'autoresearch';

    if (tabAr) {
      tabAr.setAttribute('aria-selected', isAr ? 'true' : 'false');
      tabAr.setAttribute('tabindex', isAr ? '0' : '-1');
      tabAr.classList.toggle('active', isAr);
    }
    if (tabCu) {
      tabCu.setAttribute('aria-selected', isAr ? 'false' : 'true');
      tabCu.setAttribute('tabindex', isAr ? '-1' : '0');
      tabCu.classList.toggle('active', !isAr);
    }

    if (panelAr) {
      if (isAr) {
        panelAr.removeAttribute('hidden');
      } else {
        panelAr.setAttribute('hidden', 'until-found');
      }
    }
    if (panelCu) {
      if (isAr) {
        panelCu.setAttribute('hidden', 'until-found');
      } else {
        panelCu.removeAttribute('hidden');
      }
    }

    if (modePill) {
      modePill.textContent = isAr ? '🧪 AutoResearch' : '🖥️ Computer Use';
    }

    try {
      localStorage.setItem(MODE_STORAGE_KEY, normalized);
    } catch (_) {}

    if (focusTab) {
      const targetTab = isAr ? tabAr : tabCu;
      if (targetTab) targetTab.focus();
    }

    return normalized;
  }

  function initModeTabs() {
    const tablist = document.querySelector('.mode-tablist[role="tablist"]');
    const tabAr = document.getElementById('menu-autoresearch');
    const tabCu = document.getElementById('menu-computer-use');
    const panelAr = document.getElementById('panel-autoresearch');
    const panelCu = document.getElementById('panel-computer-use');
    const tabs = [tabAr, tabCu].filter(Boolean);

    tabs.forEach((tab) => {
      tab.addEventListener('click', () => {
        const mode = tab.getAttribute('data-mode') || 'autoresearch';
        switchBrowserMode(mode, { focusTab: false });
      });
    });

    if (tablist) {
      tablist.addEventListener('keydown', (e) => {
        if (!tabs.length) return;
        const currentIdx = tabs.indexOf(document.activeElement);
        let nextIdx = -1;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
          nextIdx = (currentIdx + 1) % tabs.length;
        } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
          nextIdx = (currentIdx - 1 + tabs.length) % tabs.length;
        } else if (e.key === 'Home') {
          nextIdx = 0;
        } else if (e.key === 'End') {
          nextIdx = tabs.length - 1;
        }
        if (nextIdx >= 0) {
          e.preventDefault();
          const mode = tabs[nextIdx].getAttribute('data-mode') || 'autoresearch';
          switchBrowserMode(mode, { focusTab: true });
        }
      });
    }

    if (panelAr) {
      panelAr.addEventListener('beforematch', () => {
        switchBrowserMode('autoresearch');
      });
    }
    if (panelCu) {
      panelCu.addEventListener('beforematch', () => {
        switchBrowserMode('computer-use');
      });
    }

    // Restore persisted mode (defaults to AutoResearch)
    let savedMode = 'autoresearch';
    try {
      const stored = localStorage.getItem(MODE_STORAGE_KEY);
      if (stored === 'computer-use' || stored === 'autoresearch') {
        savedMode = stored;
      }
    } catch (_) {}
    switchBrowserMode(savedMode);
  }

  // -------------------------------------------------------------------------
  // Nested Workspace File Sub-Tabs
  // -------------------------------------------------------------------------

  function initSubTabs() {
    const container = document.querySelector('.ar-subtabs[role="tablist"]');
    const btns = Array.from(document.querySelectorAll('.ar-subtab[data-ar-pane]'));
    const panes = Array.from(document.querySelectorAll('.ar-subpane'));

    function activatePane(paneId, shouldFocus = false) {
      btns.forEach((b) => {
        const active = b.getAttribute('data-ar-pane') === paneId;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', active ? 'true' : 'false');
        b.setAttribute('tabindex', active ? '0' : '-1');
        if (active && shouldFocus) b.focus();
      });
      panes.forEach((p) => {
        p.classList.toggle('hidden', p.id !== paneId);
      });
    }

    btns.forEach((btn) => {
      btn.addEventListener('click', () => {
        activatePane(btn.getAttribute('data-ar-pane'), false);
      });
    });

    if (container) {
      container.addEventListener('keydown', (e) => {
        const idx = btns.indexOf(document.activeElement);
        if (idx < 0) return;
        let next = -1;
        if (e.key === 'ArrowRight') next = (idx + 1) % btns.length;
        else if (e.key === 'ArrowLeft') next = (idx - 1 + btns.length) % btns.length;
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = btns.length - 1;
        if (next >= 0) {
          e.preventDefault();
          activatePane(btns[next].getAttribute('data-ar-pane'), true);
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // Computer Use Action Strip Quick-Fill
  // -------------------------------------------------------------------------

  function initComputerUseStrip() {
    const strip = document.getElementById('cu-action-strip');
    if (!strip) return;
    strip.addEventListener('click', (e) => {
      const btn = e.target.closest('.cu-action-btn[data-cmd]');
      if (!btn) return;
      const cmd = btn.getAttribute('data-cmd') || '';
      if (!cmd) return;
      switchBrowserMode('computer-use');
      const convView = document.getElementById('chat-conversation-view');
      const heroInput = document.getElementById('cli-prompt-input');
      const pinnedInput = document.getElementById('cli-prompt-input-pinned');
      const isConvVisible = convView && !convView.classList.contains('hidden');
      const target = (isConvVisible && pinnedInput) ? pinnedInput : (heroInput || pinnedInput);
      if (target) {
        target.value = cmd;
        target.focus();
        target.selectionStart = target.selectionEnd = target.value.length;
        target.style.height = 'auto';
        target.style.height = Math.min(target.scrollHeight, 160) + 'px';
      }
      document.querySelectorAll('.cu-action-btn').forEach((el) => el.classList.remove('active'));
      btn.classList.add('active');
    });
  }

  // -------------------------------------------------------------------------
  // Logging & Elapsed Timer
  // -------------------------------------------------------------------------

  function appendRunLog(line) {
    if (!line) return;
    logLinesBuffer.push(String(line));
    if (logLinesBuffer.length > MAX_LOG_LINES) {
      logLinesBuffer.splice(0, logLinesBuffer.length - MAX_LOG_LINES);
    }
    const logEl = document.getElementById('ar-run-log');
    if (logEl) {
      logEl.textContent = logLinesBuffer.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  function setRunLogText(text) {
    logLinesBuffer.length = 0;
    if (text) {
      const lines = String(text).split(/\r?\n/);
      const tail = lines.slice(-MAX_LOG_LINES);
      logLinesBuffer.push(...tail);
    }
    const logEl = document.getElementById('ar-run-log');
    if (logEl) {
      logEl.textContent = logLinesBuffer.join('\n');
      logEl.scrollTop = logEl.scrollHeight;
    }
  }

  function updateLoopState(state) {
    currentLoopState = state || 'idle';
    const badge = document.getElementById('ar-loop-state');
    if (badge) {
      badge.textContent = currentLoopState;
      badge.dataset.state = currentLoopState;
    }

    const activeStates = new Set([
      'running_baseline',
      'running_step',
      'running_loop',
      'running_manual',
      'preparing',
      'cloning',
      'pausing'
    ]);
    const isBusy = activeStates.has(currentLoopState);

    if (isBusy && !trialStartMs) {
      trialStartMs = Date.now();
      startElapsedClock();
    } else if (!isBusy) {
      trialStartMs = null;
      stopElapsedClock();
    }

    ['ar-btn-baseline', 'ar-btn-step', 'ar-btn-start', 'ar-btn-manual-trial'].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.disabled = isBusy;
    });
  }

  function startElapsedClock() {
    if (elapsedTimer) return;
    elapsedTimer = setInterval(() => {
      const el = document.getElementById('ar-elapsed-timer');
      if (!el || !trialStartMs) return;
      const secs = Math.max(0, Math.floor((Date.now() - trialStartMs) / 1000));
      const mm = String(Math.floor(secs / 60)).padStart(2, '0');
      const ss = String(secs % 60).padStart(2, '0');
      el.textContent = `${mm}:${ss}`;
    }, 500);
  }

  function stopElapsedClock() {
    if (elapsedTimer) {
      clearInterval(elapsedTimer);
      elapsedTimer = null;
    }
  }

  // -------------------------------------------------------------------------
  // Form Validation (Post-Interaction :user-invalid + WeakMap Fallback)
  // -------------------------------------------------------------------------

  function setFieldError(inputEl, errorId, message) {
    if (!inputEl) return;
    const errEl = document.getElementById(errorId);
    const announcer = document.getElementById('ar-form-status');
    if (message) {
      inputEl.setAttribute('aria-invalid', 'true');
      inputEl.setAttribute('aria-describedby', errorId);
      if (!supportsUserInvalid) {
        interactedInvalidMap.set(inputEl, true);
        inputEl.classList.add('user-invalid-fallback');
      }
      if (errEl) errEl.textContent = message;
      if (announcer) announcer.textContent = message;
    } else {
      inputEl.removeAttribute('aria-invalid');
      if (!supportsUserInvalid) {
        interactedInvalidMap.delete(inputEl);
        inputEl.classList.remove('user-invalid-fallback');
      }
      if (errEl) errEl.textContent = '';
    }
  }

  function validateWorkspaceInput(showMissing = true) {
    const input = document.getElementById('ar-workspace-input');
    if (!input) return '';
    const val = input.value.trim();
    if (!val) {
      if (showMissing) setFieldError(input, 'ar-workspace-error', 'Enter a local workspace directory path.');
      return '';
    }
    if (val.includes('..') || val.startsWith('\\\\') || val.startsWith('//') || val.includes('\0')) {
      setFieldError(input, 'ar-workspace-error', 'Workspace path cannot contain "..", UNC shares, or null bytes.');
      return '';
    }
    setFieldError(input, 'ar-workspace-error', '');
    return val;
  }

  function validateBranchTagInput(showMissing = true) {
    const input = document.getElementById('ar-branch-tag');
    if (!input) return '';
    const val = input.value.trim();
    if (!val) {
      if (showMissing) setFieldError(input, 'ar-branch-error', 'Enter a branch tag (letters, numbers, ".", "_", "-").');
      return '';
    }
    if (!BRANCH_TAG_RE.test(val)) {
      setFieldError(input, 'ar-branch-error', 'Tag must be 1-48 chars matching [a-zA-Z0-9._-].');
      return '';
    }
    setFieldError(input, 'ar-branch-error', '');
    return val;
  }

  function initValidationListeners() {
    const wsInput = document.getElementById('ar-workspace-input');
    const tagInput = document.getElementById('ar-branch-tag');

    if (wsInput) {
      wsInput.addEventListener('blur', () => validateWorkspaceInput(true));
      wsInput.addEventListener('input', () => {
        if (wsInput.getAttribute('aria-invalid') === 'true' || interactedInvalidMap.get(wsInput)) {
          validateWorkspaceInput(false);
        }
      });
      wsInput.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          handleOpenWorkspace();
        }
      });
    }

    if (tagInput) {
      tagInput.addEventListener('blur', () => {
        if (tagInput.value.trim()) validateBranchTagInput(true);
      });
      tagInput.addEventListener('input', () => {
        if (tagInput.getAttribute('aria-invalid') === 'true' || interactedInvalidMap.get(tagInput)) {
          validateBranchTagInput(false);
        }
      });
      tagInput.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          handleCreateBranch();
        }
      });
    }
  }

  // -------------------------------------------------------------------------
  // Service Health Probes (Strictly <= 400ms)
  // -------------------------------------------------------------------------

  function updateSidebarServiceFooter(arOnline, healthData) {
    const arDot = document.getElementById('ar-sidebar-dot');
    const arStatus = document.getElementById('ar-sidebar-status');
    const mfDot = document.getElementById('mf-sidebar-dot');
    const mfStatus = document.getElementById('mf-sidebar-status');
    const banner = document.getElementById('ar-offline-banner');

    if (arDot) arDot.className = `status-dot ${arOnline ? 'online' : 'offline'}`;
    if (arStatus) {
      const port = getAutoResearchPort();
      arStatus.textContent = arOnline
        ? `Online (${(healthData && healthData.loop_state) || 'idle'})`
        : `Offline (:${port})`;
    }
    if (banner) {
      banner.classList.toggle('hidden', arOnline);
    }

    const ipcOnline = Boolean(window.isIpcOnline);
    if (mfDot) mfDot.className = `status-dot ${ipcOnline ? 'online' : 'offline'}`;
    if (mfStatus) {
      const p = window.activeServerPort || 5000;
      mfStatus.textContent = ipcOnline ? `Online (:${p})` : 'Standby';
    }
  }

  async function probeAutoResearchHealth() {
    try {
      const res = await arFetch('/health', { method: 'GET', timeoutMs: 400 });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const wasOffline = !isDaemonOnline;
      isDaemonOnline = true;
      updateSidebarServiceFooter(true, data);
      if (data && data.loop_state) {
        updateLoopState(data.loop_state);
      }
      if (data && data.workspace_dir) {
        currentWorkspaceDir = data.workspace_dir;
        const wsInput = document.getElementById('ar-workspace-input');
        if (wsInput && !wsInput.value.trim()) {
          wsInput.value = data.workspace_dir;
        }
      }
      if (wasOffline) {
        connectSse();
        refreshHardware();
        if (currentWorkspaceDir) {
          refreshWorkspaceData();
        }
      }
      return data;
    } catch (_) {
      isDaemonOnline = false;
      updateSidebarServiceFooter(false, null);
      return null;
    }
  }

  // -------------------------------------------------------------------------
  // Hardware & Cache Rendering
  // -------------------------------------------------------------------------

  async function refreshHardware() {
    if (!isDaemonOnline) return;
    try {
      const hw = await arJson('/api/autoresearch/hardware', { timeoutMs: 12000 });
      renderHardware(hw);
    } catch (err) {
      appendRunLog(`[hardware] ${err.message}`);
    }
  }

  function renderHardware(hw) {
    if (!hw) return;
    const gpuEl = document.getElementById('ar-hw-gpu');
    const sidebarGpuEl = document.getElementById('ar-sidebar-gpu');
    const ramEl = document.getElementById('ar-hw-ram');
    const pySelect = document.getElementById('ar-python-select');
    const modelSelect = document.getElementById('ar-model-select');
    const ollamaPill = document.getElementById('ar-ollama-status');
    const ollamaSidebarDot = document.getElementById('ollama-sidebar-dot');
    const ollamaSidebarStatus = document.getElementById('ollama-sidebar-status');
    const gitPill = document.getElementById('ar-tool-git');
    const uvPill = document.getElementById('ar-tool-uv');

    const gpus = Array.isArray(hw.gpus) ? hw.gpus : [];
    const gpuLabel = gpus.length > 0
      ? `${gpus[0].name} (${(gpus[0].memory_free_mb / 1024).toFixed(1)}/${(gpus[0].memory_total_mb / 1024).toFixed(1)} GB free)`
      : 'No CUDA GPU (CPU Mode)';
    if (gpuEl) gpuEl.textContent = gpuLabel;
    if (sidebarGpuEl) {
      sidebarGpuEl.textContent = gpus.length > 0
        ? `GPU: ${gpus[0].name} (${(gpus[0].memory_free_mb / 1024).toFixed(1)} GB free)`
        : 'GPU: CPU Fallback';
    }

    const ram = hw.ram || {};
    if (ramEl) {
      ramEl.textContent = `${hw.cpu_count || '--'} Cores · ${(ram.free_gb || 0).toFixed(1)} / ${(ram.total_gb || 0).toFixed(1)} GB Free`;
    }

    if (pySelect && hw.python) {
      const prevPy = pySelect.value;
      pySelect.textContent = '';
      const interps = Array.isArray(hw.python.interpreters) ? hw.python.interpreters : [];
      interps.forEach((item) => {
        const opt = document.createElement('option');
        opt.value = item.path || '';
        const cudaTag = item.cuda_available ? 'CUDA' : (item.torch_installed ? 'CPU Torch' : 'Stdlib');
        opt.textContent = `Py ${item.version || '?'} (${cudaTag}) — ${item.path}`;
        pySelect.appendChild(opt);
      });
      const recPy = hw.python.recommended_train_python;
      if (prevPy && Array.from(pySelect.options).some((o) => o.value === prevPy)) {
        pySelect.value = prevPy;
      } else if (recPy) {
        pySelect.value = recPy;
      }
    }

    const ollama = hw.ollama || {};
    const olOnline = Boolean(ollama.online);
    if (ollamaPill) {
      ollamaPill.textContent = olOnline
        ? `Ollama: Online (${(ollama.installed_models || []).length})`
        : 'Ollama: Offline';
      ollamaPill.dataset.status = olOnline ? 'ok' : 'offline';
    }
    if (ollamaSidebarDot) {
      ollamaSidebarDot.className = `status-dot ${olOnline ? 'online' : 'offline'}`;
    }
    if (ollamaSidebarStatus) {
      ollamaSidebarStatus.textContent = olOnline
        ? (ollama.selected_proposer_model || 'Ready')
        : 'Offline';
    }

    if (modelSelect) {
      const prevModel = modelSelect.value;
      modelSelect.textContent = '';
      const installed = Array.isArray(ollama.installed_models) ? ollama.installed_models : [];
      const rec = ollama.selected_proposer_model || ollama.recommended_tier_model || 'qwen2.5:7b';
      const list = installed.length > 0 ? installed : [rec];
      list.forEach((tag) => {
        const opt = document.createElement('option');
        opt.value = tag;
        opt.textContent = tag === rec ? `${tag} (Recommended)` : tag;
        modelSelect.appendChild(opt);
      });
      if (prevModel && Array.from(modelSelect.options).some((o) => o.value === prevModel)) {
        modelSelect.value = prevModel;
      } else {
        modelSelect.value = rec;
      }
    }

    const tools = hw.tools || {};
    if (gitPill) {
      gitPill.textContent = tools.git && tools.git.installed ? 'git: ready' : 'git: missing';
      gitPill.dataset.status = (tools.git && tools.git.installed) ? 'ok' : 'warn';
    }
    if (uvPill) {
      uvPill.textContent = tools.uv && tools.uv.installed ? 'uv: ready' : 'uv: optional';
      uvPill.dataset.status = (tools.uv && tools.uv.installed) ? 'ok' : 'neutral';
    }

    if (hw.cache) renderCacheBadge(hw.cache);

    const profileSelect = document.getElementById('ar-profile-select');
    if (profileSelect && profileSelect.value === 'auto' && hw.recommended_profile) {
      profileSelect.title = `Auto-detected profile: ${hw.recommended_profile}`;
    }
  }

  function renderCacheBadge(cache) {
    const el = document.getElementById('ar-cache-badge');
    if (!el || !cache) return;
    if (cache.ready) {
      el.textContent = `Cache: Ready (${cache.shards_count} shards + val + tokenizer)`;
      el.dataset.status = 'ok';
    } else {
      el.textContent = `Cache: Incomplete (${cache.shards_count || 0} shards)`;
      el.dataset.status = 'warn';
    }
  }

  // -------------------------------------------------------------------------
  // Workspace Actions
  // -------------------------------------------------------------------------

  async function handleCloneWorkspace() {
    const destDir = validateWorkspaceInput(true);
    if (!destDir) return;
    try {
      appendRunLog(`[workspace] Cloning https://github.com/karpathy/autoresearch into ${destDir}...`);
      const res = await arJson('/api/autoresearch/workspace/clone', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dest_dir: destDir, url: 'https://github.com/karpathy/autoresearch' }),
        timeoutMs: 120000
      });
      onWorkspaceActivated(res);
    } catch (err) {
      setFieldError(document.getElementById('ar-workspace-input'), 'ar-workspace-error', err.message);
      appendRunLog(`[workspace] Clone error: ${err.message}`);
    }
  }

  async function handleInitWorkspace() {
    const destDir = validateWorkspaceInput(true);
    if (!destDir) return;
    const profileEl = document.getElementById('ar-profile-select');
    const tagInput = document.getElementById('ar-branch-tag');
    const rawTag = tagInput ? tagInput.value.trim() : '';
    if (rawTag && !BRANCH_TAG_RE.test(rawTag)) {
      validateBranchTagInput(true);
      return;
    }
    try {
      appendRunLog(`[workspace] Initializing full template in ${destDir}...`);
      const res = await arJson('/api/autoresearch/workspace/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dest_dir: destDir,
          profile: profileEl ? profileEl.value : 'auto',
          tag: rawTag || null
        }),
        timeoutMs: 30000
      });
      onWorkspaceActivated(res);
    } catch (err) {
      setFieldError(document.getElementById('ar-workspace-input'), 'ar-workspace-error', err.message);
      appendRunLog(`[workspace] Init error: ${err.message}`);
    }
  }

  async function handleOpenWorkspace() {
    const wsDir = validateWorkspaceInput(true);
    if (!wsDir) return;
    try {
      appendRunLog(`[workspace] Opening ${wsDir}...`);
      const res = await arJson('/api/autoresearch/workspace/open', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspace_dir: wsDir }),
        timeoutMs: 15000
      });
      onWorkspaceActivated(res);
    } catch (err) {
      setFieldError(document.getElementById('ar-workspace-input'), 'ar-workspace-error', err.message);
      appendRunLog(`[workspace] Open error: ${err.message}`);
    }
  }

  function onWorkspaceActivated(summary) {
    if (!summary) return;
    currentWorkspaceDir = summary.workspace_dir || '';
    try {
      if (currentWorkspaceDir) localStorage.setItem(WORKSPACE_STORAGE_KEY, currentWorkspaceDir);
    } catch (_) {}
    renderWorkspaceSummary(summary);
    refreshWorkspaceData();
  }

  function renderWorkspaceSummary(summary) {
    if (!summary) return;
    const branchEl = document.getElementById('ar-git-branch');
    const headEl = document.getElementById('ar-git-head');
    const keptEl = document.getElementById('ar-last-kept');
    const oracleEl = document.getElementById('ar-oracle-badge');
    if (branchEl) branchEl.textContent = summary.git_branch || '--';
    if (headEl) headEl.textContent = summary.git_head || '--';
    if (keptEl) keptEl.textContent = summary.last_kept_commit || '--';
    if (oracleEl) {
      const valid = summary.oracle_valid !== false;
      oracleEl.textContent = valid ? '🔒 Oracle Verified (prepare.py SHA-256)' : '⚠️ Oracle Modified!';
      oracleEl.dataset.status = valid ? 'ok' : 'danger';
    }
    if (summary.cache_status) renderCacheBadge(summary.cache_status);
  }

  async function handleCreateBranch() {
    const tag = validateBranchTagInput(true);
    if (!tag) return;
    try {
      const res = await arJson('/api/autoresearch/branch/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ tag, force_checkout: false }),
        timeoutMs: 15000
      });
      renderWorkspaceSummary(res);
      refreshWorkspaceData();
      appendRunLog(`[git] Checked out branch autoresearch/${tag}`);
    } catch (err) {
      if (err.status === 409) {
        // Offer force checkout on existing branch via simple confirmation
        try {
          const res = await arJson('/api/autoresearch/branch/create', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tag, force_checkout: true }),
            timeoutMs: 15000
          });
          renderWorkspaceSummary(res);
          refreshWorkspaceData();
          appendRunLog(`[git] Switched to existing branch autoresearch/${tag}`);
          return;
        } catch (err2) {
          setFieldError(document.getElementById('ar-branch-tag'), 'ar-branch-error', err2.message);
          return;
        }
      }
      setFieldError(document.getElementById('ar-branch-tag'), 'ar-branch-error', err.message);
    }
  }

  async function handleRunPrepare() {
    const numShardsEl = document.getElementById('ar-num-shards');
    const corpusEl = document.getElementById('ar-local-corpus');
    const pyEl = document.getElementById('ar-python-select');
    const numShards = parseInt(numShardsEl ? numShardsEl.value : '2', 10) || 2;
    const localCorpus = corpusEl && corpusEl.value.trim() ? corpusEl.value.trim() : null;
    try {
      appendRunLog(`[prepare.py] Starting preparation (${numShards} shards)...`);
      const res = await arJson('/api/autoresearch/prepare/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          num_shards: numShards,
          local_corpus: localCorpus,
          vocab_size: 8192,
          python_exe: pyEl ? pyEl.value : null
        })
      });
      updateLoopState(res.loop_state || 'preparing');
    } catch (err) {
      appendRunLog(`[prepare.py] Error: ${err.message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Workspace Files, Git Diff/Log, Results & Analysis Refresh
  // -------------------------------------------------------------------------

  async function refreshWorkspaceData() {
    if (!isDaemonOnline || !currentWorkspaceDir) return;
    await Promise.allSettled([
      refreshFiles(),
      refreshGitLog(),
      refreshResultsAndAnalysis()
    ]);
  }

  async function refreshFiles() {
    try {
      const data = await arJson('/api/autoresearch/files', { timeoutMs: 8000 });
      const progEl = document.getElementById('ar-editor-program');
      const trainEl = document.getElementById('ar-editor-train');
      const prepEl = document.getElementById('ar-viewer-prepare');
      const shaEl = document.getElementById('ar-prepare-sha256');
      const oracleEl = document.getElementById('ar-oracle-badge');
      const diffEl = document.getElementById('ar-git-diff');
      const branchEl = document.getElementById('ar-git-branch');
      const headEl = document.getElementById('ar-git-head');
      const keptEl = document.getElementById('ar-last-kept');

      if (progEl && document.activeElement !== progEl) {
        progEl.value = data.program_md || '';
      }
      if (trainEl && document.activeElement !== trainEl) {
        trainEl.value = data.train_py || '';
      }
      if (prepEl && data.prepare_py) {
        prepEl.value = data.prepare_py.content || '';
      }
      if (shaEl && data.prepare_py) {
        shaEl.textContent = data.prepare_py.locked_sha256 || data.prepare_py.sha256 || '--';
      }
      if (oracleEl && data.prepare_py) {
        const valid = data.prepare_py.oracle_valid !== false;
        oracleEl.textContent = valid ? '🔒 Oracle Verified (prepare.py SHA-256)' : '⚠️ Oracle Tampered!';
        oracleEl.dataset.status = valid ? 'ok' : 'danger';
      }
      if (diffEl) {
        diffEl.textContent = (data.git_diff && data.git_diff.trim()) ? data.git_diff : '(No uncommitted diff on train.py)';
      }
      if (branchEl) branchEl.textContent = data.git_branch || '--';
      if (headEl) headEl.textContent = data.git_head || '--';
      if (keptEl) keptEl.textContent = data.last_kept_commit || '--';
      if (data.run_log && typeof data.run_log.tail === 'string' && logLinesBuffer.length === 0 && data.run_log.tail) {
        setRunLogText(data.run_log.tail);
      }
      if (data.cache_status) renderCacheBadge(data.cache_status);
    } catch (_) {}
  }

  async function refreshGitLog() {
    try {
      const data = await arJson('/api/autoresearch/git/log?limit=40', { timeoutMs: 8000 });
      const listEl = document.getElementById('ar-git-commits');
      if (!listEl) return;
      listEl.textContent = '';
      const commits = Array.isArray(data.commits) ? data.commits : [];
      if (commits.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'ar-muted';
        empty.textContent = 'No commits yet.';
        listEl.appendChild(empty);
        return;
      }
      commits.forEach((c) => {
        const row = document.createElement('div');
        row.className = 'ar-commit-item';

        const info = document.createElement('div');
        info.className = 'ar-commit-info';
        const hash = document.createElement('code');
        hash.textContent = c.short_hash || '';
        const msg = document.createElement('span');
        msg.textContent = c.message || '';
        info.appendChild(hash);
        if (c.is_head) {
          const headBadge = document.createElement('span');
          headBadge.className = 'ar-mini-badge';
          headBadge.textContent = 'HEAD';
          info.appendChild(headBadge);
        }
        if (c.is_kept) {
          const keptBadge = document.createElement('span');
          keptBadge.className = 'ar-mini-badge ar-mini-badge-ok';
          keptBadge.textContent = 'KEPT';
          info.appendChild(keptBadge);
        }
        info.appendChild(msg);

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ar-btn ar-btn-xs';
        btn.textContent = 'Rollback';
        btn.disabled = Boolean(c.is_head);
        btn.addEventListener('click', () => handleRollback(c.short_hash));

        row.appendChild(info);
        row.appendChild(btn);
        listEl.appendChild(row);
      });
    } catch (_) {}
  }

  async function refreshResultsAndAnalysis() {
    const [resRes, anaRes] = await Promise.allSettled([
      arJson('/api/autoresearch/results', { timeoutMs: 8000 }),
      arJson('/api/autoresearch/analysis', { timeoutMs: 8000 })
    ]);

    if (resRes.status === 'fulfilled') {
      const resData = resRes.value;
      updateLoopState(resData.loop_state || 'idle');
      currentResultsRows = Array.isArray(resData.rows) ? resData.rows : [];
      renderResultsTable(currentResultsRows);
      renderLastRunTelemetry(currentResultsRows);
    }
    if (anaRes.status === 'fulfilled') {
      renderAnalysis(anaRes.value);
    }
  }

  async function handleSaveProgramMd() {
    const progEl = document.getElementById('ar-editor-program');
    if (!progEl) return;
    try {
      await arJson('/api/autoresearch/files/program.md', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: progEl.value })
      });
      appendRunLog('[files] Saved and committed program.md');
      refreshGitLog();
    } catch (err) {
      appendRunLog(`[files] Failed to save program.md: ${err.message}`);
    }
  }

  async function handleSaveTrainPy() {
    const trainEl = document.getElementById('ar-editor-train');
    const errBanner = document.getElementById('ar-train-syntax-error');
    if (!trainEl) return false;
    if (errBanner) {
      errBanner.classList.add('hidden');
      errBanner.textContent = '';
    }
    try {
      await arJson('/api/autoresearch/files/train.py', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: trainEl.value })
      });
      appendRunLog('[files] AST-validated and saved train.py');
      refreshFiles();
      return true;
    } catch (err) {
      if (errBanner) {
        errBanner.textContent = err.message;
        errBanner.classList.remove('hidden');
      }
      appendRunLog(`[train.py] Validation error: ${err.message}`);
      return false;
    }
  }

  async function handleRollback(commitHash) {
    if (!commitHash) return;
    try {
      const summary = await arJson('/api/autoresearch/git/rollback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commit: commitHash })
      });
      renderWorkspaceSummary(summary);
      refreshWorkspaceData();
      appendRunLog(`[git] Rolled back HEAD to ${commitHash}`);
    } catch (err) {
      appendRunLog(`[git] Rollback failed: ${err.message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Autonomous Loop Controls
  // -------------------------------------------------------------------------

  function getLoopParams() {
    const budgetEl = document.getElementById('ar-time-budget');
    const maxExpEl = document.getElementById('ar-max-experiments');
    const modelEl = document.getElementById('ar-model-select');
    const profileEl = document.getElementById('ar-profile-select');
    const pyEl = document.getElementById('ar-python-select');

    const timeBudget = parseInt(budgetEl ? budgetEl.value : '300', 10);
    const maxExperiments = parseInt(maxExpEl ? maxExpEl.value : '0', 10);
    return {
      time_budget_sec: (timeBudget && timeBudget > 0) ? timeBudget : null,
      max_experiments: (maxExperiments >= 0) ? maxExperiments : 0,
      model: modelEl && modelEl.value ? modelEl.value : null,
      profile: profileEl ? profileEl.value : 'auto',
      python_exe: pyEl && pyEl.value ? pyEl.value : null
    };
  }

  async function handleLoopAction(endpoint, payload) {
    try {
      const res = await arJson(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload || {})
      });
      if (res && res.loop_state) {
        updateLoopState(res.loop_state);
      }
      if (endpoint.endsWith('/stop')) {
        const ms = typeof res.termination_ms === 'number' ? `${res.termination_ms.toFixed(2)}ms` : '<8ms';
        appendRunLog(`[STOP] Job Object terminated in ${ms}`);
        refreshWorkspaceData();
      }
    } catch (err) {
      appendRunLog(`[loop] ${err.message}`);
    }
  }

  async function handleManualTrial() {
    const saved = await handleSaveTrainPy();
    if (!saved) return;
    const descEl = document.getElementById('ar-manual-desc');
    const p = getLoopParams();
    await handleLoopAction('/api/autoresearch/loop/manual-trial', {
      description: (descEl && descEl.value.trim()) ? descEl.value.trim() : 'manual train.py edit',
      time_budget_sec: p.time_budget_sec,
      profile: p.profile,
      python_exe: p.python_exe
    });
  }

  // -------------------------------------------------------------------------
  // KPI Strip, Top Hits, SVG Frontier Plot & progress.png
  // -------------------------------------------------------------------------

  function renderLastRunTelemetry(rows) {
    const telEl = document.getElementById('ar-kpi-telemetry');
    const memEl = document.getElementById('ar-kpi-memory');
    if (!rows || rows.length === 0) {
      if (telEl) telEl.textContent = '--';
      if (memEl) memEl.textContent = '--';
      return;
    }
    const latest = rows[rows.length - 1];
    const m = latest.metrics || {};
    const mfu = typeof m.mfu_percent === 'number' ? `${m.mfu_percent.toFixed(1)}%` : '--';
    const steps = typeof m.num_steps === 'number' ? `${m.num_steps}` : '--';
    const params = typeof m.num_params_M === 'number' ? `${m.num_params_M.toFixed(1)}M` : '--';
    const depth = typeof m.depth === 'number' ? `d${m.depth}` : '--';
    if (telEl) telEl.textContent = `${mfu} · ${steps} steps · ${params} · ${depth}`;

    const maxMem = rows.reduce((acc, r) => Math.max(acc, Number(r.memory_gb) || 0), 0);
    if (memEl) memEl.textContent = maxMem > 0 ? `${maxMem.toFixed(1)} GB` : '--';
  }

  function renderAnalysis(ana) {
    if (!ana) return;
    const baseEl = document.getElementById('ar-kpi-baseline');
    const bestEl = document.getElementById('ar-kpi-best');
    const impEl = document.getElementById('ar-kpi-improvement');
    const rateEl = document.getElementById('ar-kpi-keep-rate');
    const expEl = document.getElementById('ar-kpi-experiments');

    if (baseEl) {
      baseEl.textContent = typeof ana.baseline_bpb === 'number' ? ana.baseline_bpb.toFixed(6) : '--';
    }
    if (bestEl) {
      bestEl.textContent = typeof ana.best_bpb === 'number' ? ana.best_bpb.toFixed(6) : '--';
    }
    if (impEl) {
      if (typeof ana.improvement_bpb === 'number' && typeof ana.improvement_pct === 'number') {
        impEl.textContent = `-${ana.improvement_bpb.toFixed(6)} (-${ana.improvement_pct.toFixed(2)}%)`;
      } else {
        impEl.textContent = '--';
      }
    }
    if (rateEl) {
      rateEl.textContent = typeof ana.keep_rate_pct === 'number' ? `${ana.keep_rate_pct.toFixed(1)}%` : '--';
    }
    if (expEl && ana.counts) {
      expEl.textContent = `${ana.counts.keep || 0} / ${ana.counts.discard || 0} / ${ana.counts.crash || 0}`;
    }

    renderTopHits(Array.isArray(ana.top_hits) ? ana.top_hits : []);
    renderFrontierSvg(Array.isArray(ana.frontier) ? ana.frontier : []);

    const img = document.getElementById('ar-progress-png');
    const empty = document.getElementById('ar-progress-png-empty');
    if (img && empty) {
      if (ana.progress_png_exists && ana.progress_png_url) {
        img.src = `${getBaseUrl()}${ana.progress_png_url}`;
        img.classList.remove('hidden');
        empty.classList.add('hidden');
      } else {
        img.classList.add('hidden');
        empty.classList.remove('hidden');
      }
    }
  }

  function renderTopHits(hits) {
    const list = document.getElementById('ar-top-hits');
    if (!list) return;
    list.textContent = '';
    if (hits.length === 0) {
      const li = document.createElement('li');
      li.className = 'ar-muted';
      li.textContent = 'Run at least 2 kept experiments to see step-over-step delta improvements.';
      list.appendChild(li);
      return;
    }
    hits.forEach((hit) => {
      const li = document.createElement('li');
      li.className = 'ar-top-hit-item';

      const delta = document.createElement('strong');
      delta.className = 'ar-hit-delta';
      const sign = hit.delta >= 0 ? '-' : '+';
      delta.textContent = `${sign}${Math.abs(hit.delta).toFixed(6)}`;

      const commit = document.createElement('code');
      commit.textContent = hit.commit || '';

      const desc = document.createElement('span');
      desc.className = 'ar-hit-desc';
      desc.textContent = hit.description || '';

      li.appendChild(delta);
      li.appendChild(commit);
      li.appendChild(desc);
      list.appendChild(li);
    });
  }

  function renderFrontierSvg(frontier) {
    const svg = document.getElementById('ar-frontier-svg');
    if (!svg) return;
    const NS = 'http://www.w3.org/2000/svg';
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    const W = 720;
    const H = 260;
    const PAD_L = 58;
    const PAD_R = 20;
    const PAD_T = 18;
    const PAD_B = 34;

    if (!frontier || frontier.length === 0) {
      const txt = document.createElementNS(NS, 'text');
      txt.setAttribute('x', String(W / 2));
      txt.setAttribute('y', String(H / 2));
      txt.setAttribute('text-anchor', 'middle');
      txt.setAttribute('fill', 'currentColor');
      txt.setAttribute('opacity', '0.6');
      txt.textContent = 'No completed experiments yet — run Baseline or Loop to plot val_bpb frontier.';
      svg.appendChild(txt);
      return;
    }

    const sortedBpbs = frontier.map((d) => Number(d.val_bpb)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
    const yMinRaw = sortedBpbs[0];
    const q98Idx = Math.min(sortedBpbs.length - 1, Math.max(0, Math.floor(0.98 * (sortedBpbs.length - 1))));
    const yMaxRaw = sortedBpbs[q98Idx];
    const span = Math.max(yMaxRaw - yMinRaw, 1e-3);
    const yMin = yMinRaw - span * 0.12;
    const yMax = yMaxRaw + span * 0.12;

    const minX = frontier[0].index;
    const maxX = Math.max(frontier[frontier.length - 1].index, minX + 1);

    const mapX = (idx) => PAD_L + ((idx - minX) / (maxX - minX)) * (W - PAD_L - PAD_R);
    const mapY = (val) => {
      const clamped = Math.min(yMax, Math.max(yMin, val));
      return PAD_T + ((yMax - clamped) / (yMax - yMin)) * (H - PAD_T - PAD_B);
    };

    // Gridlines
    for (let g = 0; g <= 4; g++) {
      const ratio = g / 4;
      const yVal = yMin + ratio * (yMax - yMin);
      const yPx = mapY(yVal);
      const line = document.createElementNS(NS, 'line');
      line.setAttribute('x1', String(PAD_L));
      line.setAttribute('x2', String(W - PAD_R));
      line.setAttribute('y1', yPx.toFixed(1));
      line.setAttribute('y2', yPx.toFixed(1));
      line.setAttribute('stroke', 'currentColor');
      line.setAttribute('stroke-opacity', '0.14');
      line.setAttribute('stroke-dasharray', '4 4');
      svg.appendChild(line);

      const label = document.createElementNS(NS, 'text');
      label.setAttribute('x', String(PAD_L - 8));
      label.setAttribute('y', (yPx + 4).toFixed(1));
      label.setAttribute('text-anchor', 'end');
      label.setAttribute('font-size', '10');
      label.setAttribute('fill', 'currentColor');
      label.setAttribute('opacity', '0.7');
      label.textContent = yVal.toFixed(4);
      svg.appendChild(label);
    }

    // Step frontier polyline for kept commits
    const kept = frontier.filter((d) => d.status === 'keep' && typeof d.cummin_bpb === 'number');
    if (kept.length > 0) {
      const pts = [];
      for (let i = 0; i < kept.length; i++) {
        const x = mapX(kept[i].index);
        const y = mapY(kept[i].cummin_bpb);
        if (i > 0) {
          const prevY = mapY(kept[i - 1].cummin_bpb);
          pts.push(`${x.toFixed(1)},${prevY.toFixed(1)}`);
        }
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }
      const lastX = mapX(frontier[frontier.length - 1].index);
      const lastY = mapY(kept[kept.length - 1].cummin_bpb);
      pts.push(`${lastX.toFixed(1)},${lastY.toFixed(1)}`);

      const poly = document.createElementNS(NS, 'polyline');
      poly.setAttribute('fill', 'none');
      poly.setAttribute('stroke', '#2563eb');
      poly.setAttribute('stroke-width', '2.4');
      poly.setAttribute('points', pts.join(' '));
      svg.appendChild(poly);
    }

    // Discarded & Kept points
    frontier.forEach((pt) => {
      const cx = mapX(pt.index);
      const cy = mapY(pt.val_bpb);
      const isKeep = pt.status === 'keep';
      const circle = document.createElementNS(NS, 'circle');
      circle.setAttribute('cx', cx.toFixed(1));
      circle.setAttribute('cy', cy.toFixed(1));
      circle.setAttribute('r', isKeep ? '5' : '3.5');
      circle.setAttribute('fill', isKeep ? '#16a34a' : '#94a3b8');
      circle.setAttribute('fill-opacity', isKeep ? '0.95' : '0.65');
      if (isKeep) {
        circle.setAttribute('stroke', '#ffffff');
        circle.setAttribute('stroke-width', '1.2');
      }
      const title = document.createElementNS(NS, 'title');
      title.textContent = `#${pt.index} [${pt.status}] ${pt.commit} — val_bpb=${Number(pt.val_bpb).toFixed(6)} | ${pt.description || ''}`;
      circle.appendChild(title);
      svg.appendChild(circle);
    });
  }

  async function handleRenderProgressPng() {
    try {
      const res = await arJson('/api/autoresearch/analysis/render-png', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        timeoutMs: 30000
      });
      const img = document.getElementById('ar-progress-png');
      const empty = document.getElementById('ar-progress-png-empty');
      if (img && res.progress_png_url) {
        img.src = `${getBaseUrl()}${res.progress_png_url}`;
        img.classList.remove('hidden');
        if (empty) empty.classList.add('hidden');
      }
      appendRunLog('[analysis] Rendered progress.png (16x8 150 DPI)');
    } catch (err) {
      appendRunLog(`[analysis] Render progress.png failed: ${err.message}`);
    }
  }

  // -------------------------------------------------------------------------
  // Accessible Sortable & Responsive results.tsv Table
  // -------------------------------------------------------------------------

  function renderResultsTable(rows) {
    const tbody = document.getElementById('ar-results-tbody');
    if (!tbody) return;
    tbody.textContent = '';

    if (!rows || rows.length === 0) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'ar-muted ar-empty-cell';
      td.textContent = isDaemonOnline
        ? 'No experiments recorded in results.tsv yet.'
        : 'Start AutoResearch daemon (:5015) and open a workspace to view results.tsv.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const frag = document.createDocumentFragment();
    rows.forEach((r) => {
      const tr = document.createElement('tr');
      tr.dataset.status = r.status || '';

      const tdIdx = document.createElement('td');
      tdIdx.dataset.label = '#';
      tdIdx.dataset.value = String(r.index);
      tdIdx.textContent = String(r.index);

      const tdCommit = document.createElement('td');
      tdCommit.dataset.label = 'Commit';
      tdCommit.dataset.value = r.commit || '';
      const code = document.createElement('code');
      code.textContent = r.commit || '';
      tdCommit.appendChild(code);

      const tdBpb = document.createElement('td');
      tdBpb.dataset.label = 'val_bpb';
      tdBpb.dataset.value = String(Number(r.val_bpb || 0));
      tdBpb.textContent = Number(r.val_bpb || 0).toFixed(6);

      const tdMem = document.createElement('td');
      tdMem.dataset.label = 'Memory (GB)';
      tdMem.dataset.value = String(Number(r.memory_gb || 0));
      tdMem.textContent = Number(r.memory_gb || 0).toFixed(1);

      const tdStatus = document.createElement('td');
      tdStatus.dataset.label = 'Status';
      tdStatus.dataset.value = r.status || '';
      const badge = document.createElement('span');
      badge.className = `ar-status-pill ar-status-${r.status || 'unknown'}`;
      badge.textContent = r.status || '';
      tdStatus.appendChild(badge);

      const tdDesc = document.createElement('td');
      tdDesc.dataset.label = 'Description';
      tdDesc.dataset.value = r.description || '';
      tdDesc.textContent = r.description || '';

      const tdAct = document.createElement('td');
      tdAct.dataset.label = 'Actions';
      if (r.status === 'keep' && r.commit) {
        const rb = document.createElement('button');
        rb.type = 'button';
        rb.className = 'ar-btn ar-btn-xs';
        rb.textContent = 'Rollback';
        rb.addEventListener('click', () => handleRollback(r.commit));
        tdAct.appendChild(rb);
      } else {
        tdAct.textContent = '—';
      }

      tr.appendChild(tdIdx);
      tr.appendChild(tdCommit);
      tr.appendChild(tdBpb);
      tr.appendChild(tdMem);
      tr.appendChild(tdStatus);
      tr.appendChild(tdDesc);
      tr.appendChild(tdAct);
      frag.appendChild(tr);
    });
    tbody.appendChild(frag);

    applyTableSort(sortState.col, sortState.dir, false);
  }

  function applyTableSort(colName, direction, announce = true) {
    const table = document.getElementById('ar-results-table');
    const tbody = document.getElementById('ar-results-tbody');
    if (!table || !tbody) return;

    const headers = Array.from(table.querySelectorAll('thead th[data-col]'));
    const colIndex = headers.findIndex((th) => th.getAttribute('data-col') === colName);
    if (colIndex < 0) return;

    const activeTh = headers[colIndex];
    const dataType = activeTh.getAttribute('data-type') || 'text';

    // Remove aria-sort from all headers, set strictly on active header (never "none")
    headers.forEach((th) => th.removeAttribute('aria-sort'));
    activeTh.setAttribute('aria-sort', direction);

    const rows = Array.from(tbody.querySelectorAll('tr')).filter((tr) => tr.children.length >= 6);
    if (rows.length > 1) {
      const mult = direction === 'descending' ? -1 : 1;
      rows.sort((a, b) => {
        const cellA = a.children[colIndex];
        const cellB = b.children[colIndex];
        const rawA = cellA ? (cellA.dataset.value ?? cellA.textContent ?? '') : '';
        const rawB = cellB ? (cellB.dataset.value ?? cellB.textContent ?? '') : '';
        if (dataType === 'number') {
          return (Number(rawA) - Number(rawB)) * mult;
        }
        return textCollator.compare(rawA, rawB) * mult;
      });

      // Reorder existing <tr> nodes in place using moveBefore when available
      const canMoveBefore = typeof tbody.moveBefore === 'function';
      rows.forEach((row) => {
        if (canMoveBefore) {
          try {
            tbody.moveBefore(row, null);
            return;
          } catch (_) {}
        }
        tbody.appendChild(row);
      });
    }

    if (announce) {
      const statusEl = document.getElementById('ar-table-status');
      if (statusEl) {
        statusEl.textContent = `Sorted by ${colName} ${direction}, ${rows.length} rows`;
      }
    }
  }

  function initSortableTable() {
    const table = document.getElementById('ar-results-table');
    if (!table) return;
    table.querySelectorAll('thead th[data-col] button.sort-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const th = btn.closest('th');
        if (!th) return;
        const col = th.getAttribute('data-col');
        const current = th.getAttribute('aria-sort');
        const nextDir = current === 'ascending' ? 'descending' : 'ascending';
        sortState = { col, dir: nextDir };
        applyTableSort(col, nextDir, true);
      });
    });
  }

  // -------------------------------------------------------------------------
  // Live SSE Event Stream
  // -------------------------------------------------------------------------

  function connectSse() {
    if (eventSource) {
      try { eventSource.close(); } catch (_) {}
      eventSource = null;
    }
    if (typeof EventSource === 'undefined' || !isDaemonOnline) return;

    const es = new EventSource(`${getBaseUrl()}/api/autoresearch/events`);
    eventSource = es;

    const parsePayload = (ev) => {
      try { return JSON.parse(ev.data || '{}'); } catch (_) { return {}; }
    };

    es.addEventListener('connected', (ev) => {
      const data = parsePayload(ev);
      if (data.loop_state) updateLoopState(data.loop_state);
      if (data.workspace_dir && !currentWorkspaceDir) {
        currentWorkspaceDir = data.workspace_dir;
        const wsInput = document.getElementById('ar-workspace-input');
        if (wsInput && !wsInput.value.trim()) wsInput.value = data.workspace_dir;
        refreshWorkspaceData();
      }
    });

    es.addEventListener('prepare_log', (ev) => {
      const d = parsePayload(ev);
      if (d.line) appendRunLog(d.line);
    });

    es.addEventListener('prepare_completed', (ev) => {
      const d = parsePayload(ev);
      appendRunLog(`[prepare.py] Finished (exit=${d.exit_code}${d.aborted ? ', aborted' : ''})`);
      if (d.cache_status) renderCacheBadge(d.cache_status);
      updateLoopState('idle');
    });

    es.addEventListener('trial_started', (ev) => {
      const d = parsePayload(ev);
      trialStartMs = Date.now();
      startElapsedClock();
      appendRunLog(`=== Trial Started: ${d.commit || ''} | ${d.description || ''} ===`);
      const liveEl = document.getElementById('ar-live-metrics');
      if (liveEl) liveEl.textContent = `Running ${d.commit || ''} (${d.description || ''})...`;
    });

    es.addEventListener('trial_log', (ev) => {
      const d = parsePayload(ev);
      if (d.line) appendRunLog(d.line);
    });

    const onStep = (ev) => {
      const d = parsePayload(ev);
      const liveEl = document.getElementById('ar-live-metrics');
      if (liveEl && d.step !== undefined) {
        const loss = typeof d.loss === 'number' ? d.loss.toFixed(4) : '--';
        const tps = typeof d.tok_per_sec === 'number' ? d.tok_per_sec.toFixed(0) : '--';
        const rem = typeof d.remaining_s === 'number' ? `${d.remaining_s.toFixed(0)}s` : '--';
        liveEl.textContent = `step ${d.step} | loss: ${loss} | tok/s: ${tps} | rem: ${rem}`;
      }
    };
    es.addEventListener('trial_progress', onStep);
    es.addEventListener('trial_step', onStep);

    es.addEventListener('trial_completed', (ev) => {
      const d = parsePayload(ev);
      const bpb = typeof d.val_bpb === 'number' ? d.val_bpb.toFixed(6) : '0.000000';
      appendRunLog(`=== Trial Finished: ${d.commit || ''} -> ${d.status || ''} (val_bpb=${bpb}) ===`);
      const crashBanner = document.getElementById('ar-crash-banner');
      const crashTail = document.getElementById('ar-crash-tail');
      if (d.status === 'crash' && crashBanner && crashTail) {
        crashTail.textContent = logLinesBuffer.slice(-50).join('\n');
        crashBanner.classList.remove('hidden');
      } else if (crashBanner) {
        crashBanner.classList.add('hidden');
      }
      refreshWorkspaceData();
    });

    ['proposal_ready', 'proposer_completed'].forEach((evt) => {
      es.addEventListener(evt, (ev) => {
        const d = parsePayload(ev);
        appendRunLog(`[proposer] Ready: ${d.description || ''}`);
        refreshFiles();
      });
    });

    es.addEventListener('proposer_error', (ev) => {
      const d = parsePayload(ev);
      appendRunLog(`[proposer error] ${d.error || ''}`);
    });

    es.addEventListener('loop_started', (ev) => {
      const d = parsePayload(ev);
      updateLoopState('running_loop');
      appendRunLog(`[loop] Started (${d.mode || 'LOOP'})`);
    });

    es.addEventListener('loop_finished', (ev) => {
      const d = parsePayload(ev);
      updateLoopState(d.loop_state || 'idle');
      appendRunLog(`[loop] Finished (${d.completed || 0} trials)`);
      refreshWorkspaceData();
    });

    es.addEventListener('loop_stopped', (ev) => {
      const d = parsePayload(ev);
      updateLoopState('stopped');
      appendRunLog(`[STOP] Terminated in ${d.termination_ms ?? '<8'}ms`);
      refreshWorkspaceData();
    });

    es.addEventListener('loop_error', (ev) => {
      const d = parsePayload(ev);
      updateLoopState('error');
      appendRunLog(`[loop error] ${d.error || ''}`);
    });

    es.addEventListener('state_changed', (ev) => {
      const d = parsePayload(ev);
      if (d.loop_state) updateLoopState(d.loop_state);
      updateSidebarServiceFooter(true, d);
    });

    es.addEventListener('progress_png_rendered', (ev) => {
      const d = parsePayload(ev);
      const img = document.getElementById('ar-progress-png');
      const empty = document.getElementById('ar-progress-png-empty');
      if (img && d.url) {
        img.src = `${getBaseUrl()}${d.url}`;
        img.classList.remove('hidden');
        if (empty) empty.classList.add('hidden');
      }
    });

    ['file_saved', 'branch_created', 'workspace_opened', 'workspace_initialized', 'git_rollback'].forEach((evt) => {
      es.addEventListener(evt, () => {
        refreshWorkspaceData();
      });
    });

    es.onerror = () => {
      try { es.close(); } catch (_) {}
      eventSource = null;
      if (!sseReconnectTimer) {
        sseReconnectTimer = setTimeout(() => {
          sseReconnectTimer = null;
          probeAutoResearchHealth();
        }, 3000);
      }
    };
  }

  // -------------------------------------------------------------------------
  // Connection Preferences (:5015 Port Field)
  // -------------------------------------------------------------------------

  function initSettingsPortHook() {
    const portInput = document.getElementById('setting-autoresearch-port');
    const testBtn = document.getElementById('ar-btn-test-conn');
    const testRes = document.getElementById('ar-test-conn-result');
    const saveBtn = document.getElementById('btn-save-settings');

    if (portInput) {
      portInput.value = String(getAutoResearchPort());
    }
    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        const port = setAutoResearchPort(portInput ? portInput.value : DEFAULT_AR_PORT);
        if (testRes) {
          testRes.className = 'test-result';
          testRes.textContent = `Probing :${port}...`;
        }
        const ok = await probeAutoResearchHealth();
        if (testRes) {
          testRes.className = `test-result ${ok ? 'success' : 'error'}`;
          testRes.textContent = ok ? `✓ AutoResearch :${port} Online` : `✗ Port :${port} Offline`;
        }
      });
    }
    if (saveBtn && portInput) {
      saveBtn.addEventListener('click', () => {
        setAutoResearchPort(portInput.value);
        probeAutoResearchHealth();
      });
    }
  }

  // -------------------------------------------------------------------------
  // Boot Initialization
  // -------------------------------------------------------------------------

  document.addEventListener('DOMContentLoaded', () => {
    initModeTabs();
    initSubTabs();
    initComputerUseStrip();
    initValidationListeners();
    initSortableTable();
    initSettingsPortHook();

    // Restore saved workspace path
    const wsInput = document.getElementById('ar-workspace-input');
    if (wsInput && !wsInput.value.trim()) {
      try {
        const savedWs = localStorage.getItem(WORKSPACE_STORAGE_KEY);
        if (savedWs) wsInput.value = savedWs;
      } catch (_) {}
    }

    // Wire Workspace & Loop Buttons
    const bind = (id, fn) => {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };

    bind('ar-btn-retry-conn', () => probeAutoResearchHealth());
    bind('ar-btn-clone', handleCloneWorkspace);
    bind('ar-btn-init', handleInitWorkspace);
    bind('ar-btn-open', handleOpenWorkspace);
    bind('ar-btn-branch', handleCreateBranch);
    bind('ar-btn-prepare', handleRunPrepare);
    bind('ar-btn-save-program', handleSaveProgramMd);
    bind('ar-btn-save-train', handleSaveTrainPy);
    bind('ar-btn-manual-trial', handleManualTrial);
    bind('ar-btn-render-png', handleRenderProgressPng);

    bind('ar-btn-baseline', () => {
      const p = getLoopParams();
      handleLoopAction('/api/autoresearch/loop/baseline', {
        time_budget_sec: p.time_budget_sec,
        profile: p.profile,
        python_exe: p.python_exe
      });
    });

    bind('ar-btn-step', () => {
      const p = getLoopParams();
      handleLoopAction('/api/autoresearch/loop/step', {
        model: p.model,
        time_budget_sec: p.time_budget_sec,
        profile: p.profile,
        python_exe: p.python_exe
      });
    });

    bind('ar-btn-start', () => {
      const p = getLoopParams();
      handleLoopAction('/api/autoresearch/loop/start', {
        max_experiments: p.max_experiments,
        time_budget_sec: p.time_budget_sec,
        model: p.model,
        profile: p.profile,
        python_exe: p.python_exe
      });
    });

    bind('ar-btn-pause', () => handleLoopAction('/api/autoresearch/loop/pause', {}));
    bind('ar-btn-stop', () => handleLoopAction('/api/autoresearch/loop/stop', {}));

    document.querySelectorAll('.ar-budget-preset').forEach((btn) => {
      btn.addEventListener('click', () => {
        const b = btn.getAttribute('data-budget');
        const input = document.getElementById('ar-time-budget');
        if (input && b) input.value = b;
      });
    });

    // Initial 400ms health check + gentle 4s background poll
    probeAutoResearchHealth();
    pollTimer = setInterval(() => {
      probeAutoResearchHealth();
    }, 4000);
  });

  window.switchBrowserMode = switchBrowserMode;
  window.probeAutoResearchHealth = probeAutoResearchHealth;
  window.refreshAutoResearchWorkspace = refreshWorkspaceData;
})();
