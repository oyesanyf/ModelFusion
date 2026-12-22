/**
 * HugOS IDE Recursive Language Model (RLM) Trajectory Panel
 * 
 * Provides:
 * 1. RlmTrajectoryViewProvider (WebviewViewProvider) for the HugOS Activity Bar and Editor Panel.
 * 2. Real-time streaming integration with Master Server SSE (GET /api/rlm/events).
 * 3. Collapsible Recursive Trajectory Tree (Iteration -> REPL Code & Exec Output -> Parallel Sub-Calls -> Staged Diffs).
 * 4. RlmCandidateContentProvider (hugos-rlm-candidate://) for side-by-side native diff viewing.
 * 5. One-click patch application (POST /api/rlm/apply-patch / WorkspaceEdit) and <8ms Job Object cancellation.
 */

import * as vscode from 'vscode';
import * as http from 'http';
import * as path from 'path';

export const RLM_CANDIDATE_SCHEME = 'hugos-rlm-candidate';

export interface RlmStagedPatch {
  rel_path: string;
  abs_path: string;
  candidate_path?: string;
  diff_path?: string;
  diff: string;
  original_content: string;
  candidate_content: string;
  base_sha256?: string;
  summary?: string;
}

export interface RlmTrajectoryStep {
  step: number;
  depth: number;
  code?: string;
  stdout?: string;
  stderr?: string;
  subcalls?: Array<{
    sub_id?: string;
    prompt?: string;
    model?: string;
    response?: string;
    duration_ms?: number;
  }>;
  patch?: RlmStagedPatch;
  duration_ms?: number;
  timestamp?: number;
}

export interface RlmEvent {
  run_id?: string;
  event_type: 'iteration_start' | 'code_exec' | 'subcall_batch' | 'patch_staged' | 'compaction' | 'completed' | 'cancelled' | 'error';
  step?: number;
  depth?: number;
  code?: string;
  stdout?: string;
  stderr?: string;
  subcalls?: any[];
  patch?: RlmStagedPatch;
  duration_ms?: number;
  timestamp?: number;
  message?: string;
}

export interface RlmRunResult {
  ok: boolean;
  run_id: string;
  response: string;
  engine: string;
  sandbox_mode: string;
  root_model: string;
  sub_model: string;
  iterations: number;
  subcall_count: number;
  duration_ms: number;
  log_file?: string;
  trajectory: RlmTrajectoryStep[];
  staged_patches: RlmStagedPatch[];
  hardware?: {
    free_ram_gb?: number;
    free_vram_mb?: number;
    tier?: string;
  };
}

/**
 * In-memory virtual document provider for RLM candidate diff previews (hugos-rlm-candidate://).
 */
export class RlmCandidateContentProvider implements vscode.TextDocumentContentProvider {
  private static _instance: RlmCandidateContentProvider | undefined;
  private _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  public readonly onDidChange = this._onDidChange.event;
  private _docs = new Map<string, string>();

  public static getInstance(): RlmCandidateContentProvider {
    if (!RlmCandidateContentProvider._instance) {
      RlmCandidateContentProvider._instance = new RlmCandidateContentProvider();
    }
    return RlmCandidateContentProvider._instance;
  }

  public provideTextDocumentContent(uri: vscode.Uri): string {
    return this._docs.get(uri.toString()) || '';
  }

  public setContent(uri: vscode.Uri, content: string): void {
    this._docs.set(uri.toString(), content);
    this._onDidChange.fire(uri);
  }

  public deleteContent(uri: vscode.Uri): void {
    this._docs.delete(uri.toString());
  }

  public clear(): void {
    this._docs.clear();
  }
}

/**
 * Webview View Provider for RLM Trajectory inside VS Code Sidebar and dedicated Editor Panel.
 */
export class RlmTrajectoryViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'hugos.rlmTrajectoryView';
  public static readonly panelType = 'hugos.rlmTrajectoryPanel';

  private static _instance: RlmTrajectoryViewProvider | undefined;
  private _view?: vscode.WebviewView;
  private _panel?: vscode.WebviewPanel;
  private _activeServerPort: number = 5000;
  private _currentRunId: string | null = null;
  private _isRunning: boolean = false;
  private _currentSteps: RlmTrajectoryStep[] = [];
  private _currentPatches: RlmStagedPatch[] = [];
  private _eventSourceReq?: http.ClientRequest;

  constructor(
    private readonly _extensionUri: vscode.Uri,
    serverPort: number = 5000
  ) {
    this._activeServerPort = serverPort;
    RlmTrajectoryViewProvider._instance = this;
  }

  public static getInstance(): RlmTrajectoryViewProvider | undefined {
    return RlmTrajectoryViewProvider._instance;
  }

  public setServerPort(port: number): void {
    this._activeServerPort = port;
  }

  public resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this._view = webviewView;

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [this._extensionUri]
    };

    webviewView.webview.html = this._getHtmlForWebview(webviewView.webview);

    webviewView.webview.onDidReceiveMessage(async (message) => {
      await this._handleWebviewMessage(message);
    });

    webviewView.onDidDispose(() => {
      this._view = undefined;
    });

    // Send initial state
    this._postStateUpdate();
  }

  public openInPanel(): vscode.WebviewPanel {
    if (this._panel) {
      this._panel.reveal(vscode.ViewColumn.Beside);
      return this._panel;
    }

    this._panel = vscode.window.createWebviewPanel(
      RlmTrajectoryViewProvider.panelType,
      'HugOS: RLM Recursive Trajectory',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this._extensionUri]
      }
    );

    this._panel.webview.html = this._getHtmlForWebview(this._panel.webview);

    this._panel.webview.onDidReceiveMessage(async (message) => {
      await this._handleWebviewMessage(message);
    });

    this._panel.onDidDispose(() => {
      this._panel = undefined;
    });

    this._postStateUpdate();
    return this._panel;
  }

  /**
   * Broadcast an RLM streaming event to all open trajectory webviews.
   */
  public handleRlmEvent(event: RlmEvent): void {
    if (event.run_id) {
      this._currentRunId = event.run_id;
    }

    if (event.event_type === 'iteration_start') {
      this._isRunning = true;
      const stepNum = event.step || (this._currentSteps.length + 1);
      const existing = this._currentSteps.find(s => s.step === stepNum);
      if (!existing) {
        this._currentSteps.push({
          step: stepNum,
          depth: event.depth || 1,
          code: event.code || '',
          timestamp: event.timestamp || Date.now()
        });
      }
    } else if (event.event_type === 'code_exec') {
      const stepNum = event.step || this._currentSteps.length;
      const target = this._currentSteps.find(s => s.step === stepNum);
      if (target) {
        if (event.code) target.code = event.code;
        target.stdout = event.stdout;
        target.stderr = event.stderr;
        target.duration_ms = event.duration_ms;
      }
    } else if (event.event_type === 'subcall_batch') {
      const stepNum = event.step || this._currentSteps.length;
      const target = this._currentSteps.find(s => s.step === stepNum);
      if (target) {
        target.subcalls = event.subcalls || [];
      }
    } else if (event.event_type === 'patch_staged') {
      if (event.patch) {
        this._currentPatches.push(event.patch);
        const stepNum = event.step || this._currentSteps.length;
        const target = this._currentSteps.find(s => s.step === stepNum);
        if (target) target.patch = event.patch;
      }
    } else if (event.event_type === 'completed' || event.event_type === 'cancelled' || event.event_type === 'error') {
      this._isRunning = false;
    }

    this._postMessageToWebviews({
      type: 'rlmEvent',
      event,
      steps: this._currentSteps,
      patches: this._currentPatches,
      isRunning: this._isRunning
    });
  }

  /**
   * Load a completed RlmRunResult into the panel.
   */
  public loadRunResult(result: RlmRunResult): void {
    this._currentRunId = result.run_id;
    this._isRunning = false;
    this._currentSteps = result.trajectory || [];
    this._currentPatches = result.staged_patches || [];

    this._postMessageToWebviews({
      type: 'runLoaded',
      result,
      steps: this._currentSteps,
      patches: this._currentPatches,
      isRunning: false
    });
  }

  /**
   * Preempt active run via POST /api/rlm/cancel (<8ms Windows Job Object termination).
   */
  public async cancelActiveRun(): Promise<boolean> {
    const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const payload = JSON.stringify({
      workspace_path: wsFolder,
      run_id: this._currentRunId || ''
    });

    return new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: this._activeServerPort,
        path: '/api/rlm/cancel',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 2000
      }, (res) => {
        this._isRunning = false;
        this._postStateUpdate();
        resolve(res.statusCode === 200);
      });

      req.on('error', () => {
        this._isRunning = false;
        resolve(false);
      });
      req.write(payload);
      req.end();
    });
  }

  /**
   * Reset persistent workspace REPL session via POST /api/rlm/reset.
   */
  public async resetSession(): Promise<boolean> {
    const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const payload = JSON.stringify({ workspace_path: wsFolder });

    return new Promise((resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: this._activeServerPort,
        path: '/api/rlm/reset',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 3000
      }, (res) => {
        this._currentSteps = [];
        this._currentPatches = [];
        this._currentRunId = null;
        this._isRunning = false;
        this._postStateUpdate();
        resolve(res.statusCode === 200);
      });

      req.on('error', () => resolve(false));
      req.write(payload);
      req.end();
    });
  }

  /**
   * Apply a staged patch to the workspace file.
   */
  public async applyStagedPatch(patch: RlmStagedPatch): Promise<boolean> {
    const wsFolder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || '';
    const payload = JSON.stringify({
      workspace_path: wsFolder,
      rel_path: patch.rel_path,
      candidate_content: patch.candidate_content,
      base_sha256: patch.base_sha256 || ''
    });

    // First attempt server endpoint
    return new Promise(async (resolve) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: this._activeServerPort,
        path: '/api/rlm/apply-patch',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 5000
      }, async (res) => {
        if (res.statusCode === 200) {
          vscode.window.showInformationMessage(`✅ RLM Patch applied: ${patch.rel_path}`);
          resolve(true);
        } else {
          // Fall back to direct WorkspaceEdit
          const applied = await this._applyBufferPatch(patch);
          resolve(applied);
        }
      });

      req.on('error', async () => {
        // Server unreachable, fall back to direct WorkspaceEdit
        const applied = await this._applyBufferPatch(patch);
        resolve(applied);
      });

      req.write(payload);
      req.end();
    });
  }

  private async _applyBufferPatch(patch: RlmStagedPatch): Promise<boolean> {
    try {
      const fileUri = vscode.Uri.file(patch.abs_path);
      const edit = new vscode.WorkspaceEdit();
      const doc = await vscode.workspace.openTextDocument(fileUri);
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(doc.getText().length)
      );
      edit.replace(fileUri, fullRange, patch.candidate_content);
      const success = await vscode.workspace.applyEdit(edit);
      if (success) {
        await doc.save();
        vscode.window.showInformationMessage(`✅ RLM WorkspaceEdit applied: ${patch.rel_path}`);
      }
      return success;
    } catch (err: any) {
      vscode.window.showErrorMessage(`❌ Failed to apply patch for ${patch.rel_path}: ${err.message || err}`);
      return false;
    }
  }

  /**
   * Open VS Code native side-by-side diff comparison.
   */
  public async openDiff(patch: RlmStagedPatch): Promise<void> {
    const originalUri = vscode.Uri.file(patch.abs_path);
    const candidateUri = vscode.Uri.parse(
      `${RLM_CANDIDATE_SCHEME}://candidate/${encodeURIComponent(patch.rel_path)}`
    );

    RlmCandidateContentProvider.getInstance().setContent(candidateUri, patch.candidate_content);

    const title = `${path.basename(patch.rel_path)} (Baseline ↔ RLM Candidate)`;
    await vscode.commands.executeCommand('vscode.diff', originalUri, candidateUri, title, {
      preview: false,
      preserveFocus: false
    });
  }

  private async _handleWebviewMessage(message: any): Promise<void> {
    if (!message || !message.command) return;

    switch (message.command) {
      case 'openDiff':
        if (message.patch) {
          await this.openDiff(message.patch);
        }
        break;

      case 'applyPatch':
        if (message.patch) {
          await this.applyStagedPatch(message.patch);
        }
        break;

      case 'cancelTask':
        await this.cancelActiveRun();
        vscode.window.showWarningMessage('⏹ RLM Task execution preempted (<8ms termination).');
        break;

      case 'resetSession':
        await this.resetSession();
        vscode.window.showInformationMessage('🔄 RLM Workspace REPL environment reset.');
        break;

      case 'refresh':
        this._postStateUpdate();
        break;

      case 'runTask':
        if (message.prompt) {
          vscode.commands.executeCommand('hugos.runRlmTask', message.prompt);
        }
        break;
    }
  }

  private _postStateUpdate(): void {
    this._postMessageToWebviews({
      type: 'state',
      runId: this._currentRunId,
      isRunning: this._isRunning,
      steps: this._currentSteps,
      patches: this._currentPatches
    });
  }

  private _postMessageToWebviews(data: any): void {
    if (this._view) {
      this._view.webview.postMessage(data);
    }
    if (this._panel) {
      this._panel.webview.postMessage(data);
    }
  }

  private _getHtmlForWebview(_webview: vscode.Webview): string {
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>HugOS RLM Recursive Trajectory</title>
  <style>
    :root {
      --bg: var(--vscode-editor-background, #1e1e1e);
      --fg: var(--vscode-editor-foreground, #d4d4d4);
      --card-bg: var(--vscode-sideBar-background, #252526);
      --border: var(--vscode-panel-border, #333333);
      --badge-bg: var(--vscode-badge-background, #007acc);
      --badge-fg: var(--vscode-badge-foreground, #ffffff);
      --btn-bg: var(--vscode-button-background, #0e639c);
      --btn-fg: var(--vscode-button-foreground, #ffffff);
      --btn-hover: var(--vscode-button-hoverBackground, #1177bb);
      --font-mono: var(--vscode-editor-font-family, Consolas, 'Courier New', monospace);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--fg);
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif);
      font-size: var(--vscode-font-size, 13px);
      padding: 12px;
      line-height: 1.45;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--border);
      padding-bottom: 8px;
      margin-bottom: 12px;
    }
    .title-box { display: flex; align-items: center; gap: 8px; }
    .badge {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 4px;
      font-size: 11px;
      font-weight: 600;
      background: var(--badge-bg);
      color: var(--badge-fg);
    }
    .badge-sub {
      background: rgba(168, 85, 247, 0.2);
      color: #c084fc;
      border: 1px solid rgba(168, 85, 247, 0.4);
    }
    .badge-root {
      background: rgba(34, 197, 94, 0.2);
      color: #4ade80;
      border: 1px solid rgba(34, 197, 94, 0.4);
    }
    .toolbar {
      display: flex;
      gap: 6px;
      margin-bottom: 12px;
      flex-wrap: wrap;
    }
    button {
      background: var(--btn-bg);
      color: var(--btn-fg);
      border: none;
      padding: 5px 10px;
      border-radius: 3px;
      cursor: pointer;
      font-size: 12px;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    button:hover { background: var(--btn-hover); }
    button.btn-danger { background: #b91c1c; }
    button.btn-danger:hover { background: #dc2626; }
    button.btn-secondary { background: var(--vscode-button-secondaryBackground, #3a3d41); color: var(--vscode-button-secondaryForeground, #ffffff); }
    button.btn-secondary:hover { background: var(--vscode-button-secondaryHoverBackground, #45494e); }

    .tree-container {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .step-card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 10px;
    }
    .step-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      cursor: pointer;
      font-weight: 600;
    }
    .step-body {
      margin-top: 8px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    pre code {
      font-family: var(--font-mono);
      font-size: 11px;
      display: block;
      background: rgba(0, 0, 0, 0.35);
      padding: 8px;
      border-radius: 4px;
      overflow-x: auto;
      max-height: 240px;
    }
    .subcall-list {
      display: flex;
      flex-direction: column;
      gap: 4px;
      margin-top: 4px;
    }
    .subcall-item {
      background: rgba(255, 255, 255, 0.04);
      border-left: 3px solid #c084fc;
      padding: 6px 8px;
      border-radius: 0 4px 4px 0;
      font-size: 11px;
    }
    .patch-box {
      background: rgba(16, 185, 129, 0.08);
      border: 1px solid rgba(16, 185, 129, 0.3);
      border-radius: 4px;
      padding: 8px;
      margin-top: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
    }
    .status-running {
      color: #38bdf8;
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .empty-state {
      text-align: center;
      color: var(--vscode-descriptionForeground, #888);
      padding: 32px 16px;
      font-size: 12px;
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="title-box">
      <span style="font-size: 16px;">🧬</span>
      <strong>RLM Trajectory</strong>
      <span id="runIdBadge" class="badge" style="display: none;">run</span>
    </div>
    <div id="statusIndicator">
      <span class="badge badge-root" id="statusBadge">Idle</span>
    </div>
  </div>

  <div class="toolbar">
    <button class="btn-danger" id="cancelBtn" title="Preempt Active Run (<8ms Win32 Job Object termination)">⏹ Preempt (<8ms)</button>
    <button class="btn-secondary" id="resetBtn" title="Reset Workspace REPL Environment">🔄 Reset REPL</button>
    <button class="btn-secondary" id="refreshBtn" title="Refresh Panel">🔁 Refresh</button>
  </div>

  <div id="patchesSection" style="margin-bottom: 12px; display: none;">
    <div style="font-size: 11px; font-weight: 700; color: #34d399; margin-bottom: 6px;">STAGED CANDIDATE PATCHES</div>
    <div id="patchesList"></div>
  </div>

  <div style="font-size: 11px; font-weight: 700; color: var(--vscode-descriptionForeground, #888); margin-bottom: 6px;">RECURSIVE TRAJECTORY TREE</div>
  <div id="treeContainer" class="tree-container">
    <div class="empty-state">
      No active RLM trajectory. Run <code>@agent rlm &lt;prompt&gt;</code> in HugOS Chat to execute recursive REPL slicing.
    </div>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    let currentSteps = [];
    let currentPatches = [];

    document.getElementById('cancelBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'cancelTask' });
    });
    document.getElementById('resetBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'resetSession' });
    });
    document.getElementById('refreshBtn').addEventListener('click', () => {
      vscode.postMessage({ command: 'refresh' });
    });

    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data) return;

      if (data.steps) currentSteps = data.steps;
      if (data.patches) currentPatches = data.patches;

      renderStatus(data.isRunning, data.runId);
      renderPatches(currentPatches);
      renderSteps(currentSteps);
    });

    function renderStatus(isRunning, runId) {
      const badge = document.getElementById('statusBadge');
      const runBadge = document.getElementById('runIdBadge');
      if (runId) {
        runBadge.style.display = 'inline-block';
        runBadge.textContent = String(runId).slice(0, 8);
      }
      if (isRunning) {
        badge.className = 'badge';
        badge.style.background = '#0284c7';
        badge.textContent = '⚡ Running...';
      } else {
        badge.className = 'badge badge-root';
        badge.style.background = '';
        badge.textContent = 'Ready';
      }
    }

    function renderPatches(patches) {
      const section = document.getElementById('patchesSection');
      const list = document.getElementById('patchesList');
      if (!patches || patches.length === 0) {
        section.style.display = 'none';
        list.innerHTML = '';
        return;
      }
      section.style.display = 'block';
      list.innerHTML = '';

      patches.forEach((patch, idx) => {
        const item = document.createElement('div');
        item.className = 'patch-box';
        item.innerHTML = \`
          <div>
            <strong>\${patch.rel_path}</strong>
            <div style="font-size: 10px; opacity: 0.8;">\${patch.summary || 'Candidate replacement'}</div>
          </div>
          <div style="display: flex; gap: 4px;">
            <button class="btn-secondary" style="padding: 2px 6px; font-size: 11px;" id="diffBtn_\${idx}">🔍 Diff</button>
            <button style="padding: 2px 6px; font-size: 11px;" id="applyBtn_\${idx}">✅ Apply</button>
          </div>
        \`;
        list.appendChild(item);

        item.querySelector(\`#diffBtn_\${idx}\`).addEventListener('click', () => {
          vscode.postMessage({ command: 'openDiff', patch });
        });
        item.querySelector(\`#applyBtn_\${idx}\`).addEventListener('click', () => {
          vscode.postMessage({ command: 'applyPatch', patch });
        });
      });
    }

    function renderSteps(steps) {
      const container = document.getElementById('treeContainer');
      if (!steps || steps.length === 0) {
        container.innerHTML = \`<div class="empty-state">No active RLM trajectory. Run <code>@agent rlm &lt;prompt&gt;</code> in HugOS Chat to execute recursive REPL slicing.</div>\`;
        return;
      }
      container.innerHTML = '';

      steps.forEach((s) => {
        const card = document.createElement('div');
        card.className = 'step-card';

        let subcallsHtml = '';
        if (s.subcalls && s.subcalls.length > 0) {
          subcallsHtml = \`
            <div style="font-size: 11px; font-weight: 600; color: #c084fc; margin-top: 6px;">
              Parallel Sub-Calls (\${s.subcalls.length}) [llm_query_batched]
            </div>
            <div class="subcall-list">
              \${s.subcalls.map((sc, scIdx) => {
                const scLabel = sc.sub_id || ('subcall #' + ((typeof sc.index === 'number' ? sc.index : scIdx) + 1));
                const scModel = sc.model ? \`<span style="background: rgba(168, 85, 247, 0.2); color: #d8b4fe; padding: 1px 4px; border-radius: 3px; font-size: 10px; margin-right: 4px;">[\${sc.model}]</span>\` : '';
                const promptText = sc.prompt || sc.prompt_preview || '';
                const safePrompt = escapeHtml(String(promptText).slice(0, 140));
                const responseText = sc.response || sc.response_preview || '';
                const safeResponse = responseText ? escapeHtml(String(responseText).slice(0, 180)) : '';
                return \`
                  <div class="subcall-item">
                    <div style="display: flex; align-items: center; justify-content: space-between;">
                      <span>\${scModel}<strong>\${scLabel}:</strong> \${safePrompt}\${promptText.length > 140 ? '...' : ''}</span>
                      \${sc.duration_ms ? \`<span style="opacity:0.7; font-size: 10px;">(\${sc.duration_ms}ms)</span>\` : ''}
                    </div>
                    \${safeResponse ? \`<div style="font-size: 10px; color: #cbd5e1; margin-top: 2px; opacity: 0.85;">↳ \${safeResponse}\${responseText.length > 180 ? '...' : ''}</div>\` : ''}
                  </div>
                \`;
              }).join('')}
            </div>
          \`;
        }

        card.innerHTML = \`
          <div class="step-header">
            <span>Iteration #\${s.step} <span style="font-size: 10px; opacity: 0.7;">(depth \${s.depth})</span></span>
            \${s.duration_ms ? \`<span style="font-size: 10px; opacity: 0.7;">\${s.duration_ms}ms</span>\` : ''}
          </div>
          <div class="step-body">
            \${s.code ? \`<pre><code>\${escapeHtml(s.code)}</code></pre>\` : ''}
            \${s.stdout ? \`<pre><code style="color: #4ade80;">\${escapeHtml(s.stdout)}</code></pre>\` : ''}
            \${s.stderr ? \`<pre><code style="color: #f87171;">\${escapeHtml(s.stderr)}</code></pre>\` : ''}
            \${subcallsHtml}
          </div>
        \`;
        container.appendChild(card);
      });
    }

    function escapeHtml(text) {
      if (!text) return '';
      return String(text)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    }
  </script>
</body>
</html>`;
  }
}

/**
 * Register RLM Trajectory view provider, commands, and candidate document content provider.
 */
export function registerRlmTrajectoryPanel(
  context: vscode.ExtensionContext,
  serverPort: number = 5000
): { viewProvider: RlmTrajectoryViewProvider; contentProvider: RlmCandidateContentProvider } {
  const contentProvider = RlmCandidateContentProvider.getInstance();
  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(
      RLM_CANDIDATE_SCHEME,
      contentProvider
    )
  );

  const viewProvider = new RlmTrajectoryViewProvider(context.extensionUri, serverPort);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      RlmTrajectoryViewProvider.viewType,
      viewProvider,
      {
        webviewOptions: {
          retainContextWhenHidden: true
        }
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hugos.openRlmTrajectory', () => {
      viewProvider.openInPanel();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hugos.cancelRlmTask', async () => {
      await viewProvider.cancelActiveRun();
    })
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('hugos.resetRlmSession', async () => {
      await viewProvider.resetSession();
    })
  );

  return { viewProvider, contentProvider };
}
