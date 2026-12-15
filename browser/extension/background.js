// HugOS Browser Extension Background Service Worker
// Manages Side Panel, CDP connection bridging, and ModelFusion IPC

const MODELFUSION_IPC_ENDPOINT = 'http://127.0.0.1:5000';
const OLLAMA_ENDPOINT = 'http://127.0.0.1:11434';

let lastHackerOneTabStatus = null;

function isHackerOneUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\x00-\x1f]/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  return (
    lower === 'https://hackerone.com' ||
    lower === 'https://www.hackerone.com' ||
    lower.startsWith('https://hackerone.com/') ||
    lower.startsWith('https://www.hackerone.com/')
  );
}

function buildHackerOneTabStatus(tab) {
  if (!tab || !isHackerOneUrl(tab.url)) return null;
  return {
    type: 'HACKERONE_TAB_STATUS',
    tabId: typeof tab.id === 'number' ? tab.id : null,
    url: tab.url,
    title: tab.title || '',
    status: tab.status || 'complete',
    isHackerOne: true,
    hitlRequired: true,
    submissionAllowed: false,
    updatedAt: new Date().toISOString()
  };
}

function relayHackerOneTabStatus(tab) {
  const payload = buildHackerOneTabStatus(tab);
  if (!payload) return;
  lastHackerOneTabStatus = payload;

  try {
    if (chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ hugos_hackerone_tab_status: payload }).catch(() => {});
    }
  } catch (_) {}

  try {
    const maybePromise = chrome.runtime.sendMessage(payload);
    if (maybePromise && typeof maybePromise.catch === 'function') {
      maybePromise.catch(() => {});
    }
  } catch (_) {}

  // Relay read-only tab URL/title status to local HugOS Browser UI tabs (never inject into HackerOne tabs).
  try {
    if (chrome.tabs && chrome.tabs.query && chrome.scripting && chrome.scripting.executeScript) {
      chrome.tabs.query({ url: ['http://127.0.0.1:5000/*', 'http://localhost:5000/*'] }, (uiTabs) => {
        if (chrome.runtime.lastError || !Array.isArray(uiTabs)) return;
        for (const uiTab of uiTabs) {
          if (!uiTab || typeof uiTab.id !== 'number') continue;
          chrome.scripting.executeScript({
            target: { tabId: uiTab.id },
            func: (statusPayload) => {
              try {
                window.postMessage({ source: 'hugos-extension', ...statusPayload }, window.location.origin);
              } catch (_) {}
            },
            args: [payload]
          }).catch(() => {});
        }
      });
    }
  } catch (_) {}
}

// Open side panel on action button click
chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  }
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.id && chrome.sidePanel) {
    await chrome.sidePanel.open({ tabId: tab.id });
  }
});

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!tab || !isHackerOneUrl(tab.url)) return;
    if (changeInfo.url || changeInfo.title || changeInfo.status === 'complete') {
      relayHackerOneTabStatus(tab);
    }
  });
}

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener((activeInfo) => {
    if (!activeInfo || typeof activeInfo.tabId !== 'number') return;
    chrome.tabs.get(activeInfo.tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) return;
      if (isHackerOneUrl(tab.url)) {
        relayHackerOneTabStatus(tab);
      }
    });
  });
}

// IPC Message Router
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;

  if (message.type === 'CHECK_MODELFUSION_STATUS') {
    checkModelFusionStatus().then(sendResponse);
    return true;
  }

  if (message.type === 'EXECUTE_CLI_COMMAND') {
    executeCliCommand(message.command).then(sendResponse);
    return true;
  }

  if (message.type === 'GET_HACKERONE_TAB_STATUS') {
    if (chrome.tabs && chrome.tabs.query) {
      chrome.tabs.query({}, (tabs) => {
        if (chrome.runtime.lastError || !Array.isArray(tabs)) {
          sendResponse(lastHackerOneTabStatus || { type: 'HACKERONE_TAB_STATUS', url: '', title: '', isHackerOne: false });
          return;
        }
        const activeH1 = tabs.find(t => t && t.active && isHackerOneUrl(t.url)) || tabs.find(t => t && isHackerOneUrl(t.url));
        if (activeH1) {
          const status = buildHackerOneTabStatus(activeH1);
          lastHackerOneTabStatus = status;
          sendResponse(status);
        } else {
          sendResponse(lastHackerOneTabStatus || { type: 'HACKERONE_TAB_STATUS', url: '', title: '', isHackerOne: false });
        }
      });
      return true;
    }
    sendResponse(lastHackerOneTabStatus || { type: 'HACKERONE_TAB_STATUS', url: '', title: '', isHackerOne: false });
    return false;
  }

  if (message.type === 'HACKERONE_TAB_STATUS') {
    if (isHackerOneUrl(message.url)) {
      const normalized = {
        type: 'HACKERONE_TAB_STATUS',
        tabId: typeof message.tabId === 'number' ? message.tabId : (sender && sender.tab ? sender.tab.id : null),
        url: message.url,
        title: message.title || '',
        status: message.status || 'complete',
        isHackerOne: true,
        hitlRequired: true,
        submissionAllowed: false,
        updatedAt: new Date().toISOString()
      };
      lastHackerOneTabStatus = normalized;
      sendResponse({ received: true, ...normalized });
      return false;
    }
    sendResponse({ received: false, isHackerOne: false });
    return false;
  }

  if (message.type === 'FORWARD_TO_ACTIVE_TAB') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs[0] && tabs[0].id) {
        chrome.tabs.sendMessage(tabs[0].id, message.payload, sendResponse);
      } else {
        sendResponse({ error: 'No active tab found' });
      }
    });
    return true;
  }
});

async function checkModelFusionStatus() {
  try {
    const res = await fetch(`${OLLAMA_ENDPOINT}/api/tags`, { method: 'GET' });
    if (res.ok) {
      const data = await res.json();
      return { online: true, models: (data.models || []).map(m => m.name) };
    }
  } catch (e) {
    // Fallback probe
  }
  return { online: false, models: [] };
}

async function executeCliCommand(command) {
  try {
    const res = await fetch(`${MODELFUSION_IPC_ENDPOINT}/api/cli`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command })
    });
    if (res.ok) {
      return await res.json();
    }
    return { error: `Server returned ${res.status}` };
  } catch (e) {
    return { error: `ModelFusion IPC offline: ${e.message}` };
  }
}
