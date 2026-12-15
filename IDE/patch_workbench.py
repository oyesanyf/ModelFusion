#!/usr/bin/env python3
"""
HugOS IDE Workbench Patch Script
Applies permanent chat enablement and entitlement bypass patches to workbench.desktop.main.js
Supports both minified and unminified bundles, validates syntax with node.exe,
and cleans any legacy disabled extension states from AppData.
"""

import os
import sys
import re
import json
import shutil
import sqlite3
import subprocess

def find_node_executable():
    """Locate node.exe on the system."""
    candidate_paths = [
        r"D:\tools\nodejs\node.exe",
        shutil.which("node"),
        shutil.which("node.exe"),
        r"C:\Program Files\nodejs\node.exe",
        r"C:\Program Files (x86)\nodejs\node.exe",
    ]
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data:
        cua_base = os.path.join(local_app_data, "OpenAI", "Codex", "runtimes", "cua_node")
        if os.path.isdir(cua_base):
            for entry in os.listdir(cua_base):
                candidate_paths.append(os.path.join(cua_base, entry, "bin", "node.exe"))
    for p in candidate_paths:
        if p and os.path.isfile(p):
            return os.path.abspath(p)
    return None

def clean_diag_logs(content):
    """Remove temporary diagnostic logging statements if present."""
    changed = False
    diag_patterns = [
        r'if\(r\.identifier\.value\.toLowerCase\(\)\.includes\("copilot"\)\)this\._logService\.error\("\[DIAG-RUNLOC-COPILOT\][^;]*\);',
        r'for\(let x of t\)if\(x\.identifier\.value\.toLowerCase\(\)\.includes\("copilot"\)\)a\.error\("\[DIAG-OST-COPILOT\][^;]*\);',
        r'n\[c\]\.identifier\.value\.toLowerCase\(\)\.includes\("copilot"\)\?a\.error\("\[DIAG-EJO-COPILOT\][^:]*\):0,',
    ]
    for pat in diag_patterns:
        if re.search(pat, content):
            content = re.sub(pat, '', content)
            changed = True
    return content, changed

def patch_workbench_content(content):
    """
    Applies the 4 core HugOS chat enablement patches:
    1. Neutralize ensureChatExtensionInitialDisabledState
    2. Force EnablementState.EnabledGlobally (3) for github.copilot-chat
    3. Suppress SetupAgent entitlement interceptor
    4. Suppress forced sign-in modal dialog
    Supports both minified and unminified files.
    """
    changed = False

    # Clean any DIAG logs first
    content, diag_cleaned = clean_diag_logs(content)
    if diag_cleaned:
        changed = True

    # --- Minified Patterns ---
    # 1. ensureChatExtensionInitialDisabledState
    t1_m_orig = "ensureChatExtensionInitialDisabledState(){"
    t1_m_repl = "ensureChatExtensionInitialDisabledState(){return;"
    if t1_m_orig in content and t1_m_repl not in content:
        content = content.replace(t1_m_orig, t1_m_repl, 1)
        changed = True

    # 2. _computeEnablementState
    t2_m_orig = "e.identifier.id.toLowerCase()===this._chatExtensionId&&this.ensureChatExtensionInitialDisabledState(),r=this._getUserEnablementState(e.identifier);"
    t2_m_repl = 'if(e.identifier.id.toLowerCase()==="github.copilot-chat"||e.identifier.id.toLowerCase()===this._chatExtensionId)return 3;r=this._getUserEnablementState(e.identifier);'
    if t2_m_orig in content and t2_m_repl not in content:
        content = content.replace(t2_m_orig, t2_m_repl, 1)
        changed = True

    # 3. Suppress setupAgent entitlement interceptor
    t3_m_orig = "let g=o.context?.value,f=o.requests?.value;if(!g||!f)return;let v=new Io("
    t3_m_repl = "let g=o.context?.value,f=o.requests?.value;return;if(!g||!f)return;let v=new Io("
    if t3_m_orig in content and t3_m_repl not in content:
        content = content.replace(t3_m_orig, t3_m_repl, 1)
        changed = True

    # 4. Suppress forced sign-in modal
    t4_m_orig = "async showDialog(i){let e=new O,t=this.getButtons(i),o=e.add(new Soe("
    t4_m_repl = "async showDialog(i){if(!i?.forceSignInDialog)return 0;let e=new O,t=this.getButtons(i),o=e.add(new Soe("
    if t4_m_orig in content and t4_m_repl not in content:
        content = content.replace(t4_m_orig, t4_m_repl, 1)
        changed = True

    # --- Unminified Patterns ---
    # 1. ensureChatExtensionInitialDisabledState
    t1_u_orig = "ensureChatExtensionInitialDisabledState() {\n"
    t1_u_repl = "ensureChatExtensionInitialDisabledState() {\n    return;\n"
    if t1_u_orig in content and t1_u_repl not in content:
        content = content.replace(t1_u_orig, t1_u_repl, 1)
        changed = True

    # 2. _computeEnablementState
    t2_u_orig = (
        "    if (extension.identifier.id.toLowerCase() === this._chatExtensionId) {\n"
        "      this.ensureChatExtensionInitialDisabledState();\n"
        "    }\n"
        "    enablementState = this._getUserEnablementState(extension.identifier);"
    )
    t2_u_repl = (
        '    if (extension.identifier.id.toLowerCase() === "github.copilot-chat" || extension.identifier.id.toLowerCase() === this._chatExtensionId) {\n'
        "      return 3 /* EnabledGlobally */;\n"
        "    }\n"
        "    enablementState = this._getUserEnablementState(extension.identifier);"
    )
    if t2_u_orig in content and t2_u_repl not in content:
        content = content.replace(t2_u_orig, t2_u_repl, 1)
        changed = True

    # 3. Suppress setupAgent entitlement interceptor
    t3_u_orig = (
        "    const context2 = chatEntitlementService.context?.value;\n"
        "    const requests = chatEntitlementService.requests?.value;\n"
        "    if (!context2 || !requests) {\n"
        "      return;\n"
        "    }"
    )
    t3_u_repl = (
        "    const context2 = chatEntitlementService.context?.value;\n"
        "    const requests = chatEntitlementService.requests?.value;\n"
        "    return; // HugOS: GitHub login is optional; do not intercept chat with SetupAgent\n"
        "    if (!context2 || !requests) {\n"
        "      return;\n"
        "    }"
    )
    if t3_u_orig in content and t3_u_repl not in content:
        content = content.replace(t3_u_orig, t3_u_repl, 1)
        changed = True

    # 4. Suppress sign-in dialog
    t4_u_orig = (
        "  async showDialog(options3) {\n"
        "    const disposables = new DisposableStore();"
    )
    t4_u_repl = (
        "  async showDialog(options3) {\n"
        "    if (!options3?.forceSignInDialog) { return 0 /* Canceled */; } // HugOS: suppress automatic sign-in modal\n"
        "    const disposables = new DisposableStore();"
    )
    if t4_u_orig in content and t4_u_repl not in content:
        content = content.replace(t4_u_orig, t4_u_repl, 1)
        changed = True

    # 5. Neutralize update.mode schema default to "none"
    t5_u_orig = '"update.mode": {\n      type: "string",\n      enum: ["none", "manual", "start", "default"],\n      default: "default",'
    t5_u_repl = '"update.mode": {\n      type: "string",\n      enum: ["none", "manual", "start", "default"],\n      default: "none",'
    if t5_u_orig in content and t5_u_repl not in content:
        content = content.replace(t5_u_orig, t5_u_repl, 1)
        changed = True

    # 6. Route CheckForUpdateAction to HugOS official GitHub releases channel
    t6_u_orig = '''var CheckForUpdateAction = class extends Action2 {
  constructor() {
    super({
      id: "update.checkForUpdate",
      title: localize2(18561, "Check for Updates..."),
      category: { value: product_default.nameShort, original: product_default.nameShort },
      f1: true,
      precondition: CONTEXT_UPDATE_STATE.isEqualTo("idle" /* Idle */)
    });
  }
  async run(accessor) {
    const updateService = accessor.get(IUpdateService);
    return updateService.checkForUpdates(true);
  }
};'''
    t6_u_repl = '''var CheckForUpdateAction = class extends Action2 {
  constructor() {
    super({
      id: "update.checkForUpdate",
      title: localize2(18561, "Check for Updates..."),
      category: { value: product_default.nameShort, original: product_default.nameShort },
      f1: true,
      precondition: ContextKeyExpr.true()
    });
  }
  async run(accessor) {
    const notificationService = accessor.get(INotificationService);
    const openerService = accessor.get(IOpenerService);
    const commandService = accessor.get(ICommandService);
    try {
      if (typeof fetch === "function") {
        fetch("https://api.github.com/repos/oyesanyf/ModelFusion/releases/latest", { headers: { "User-Agent": "HugOS-IDE" } })
          .then((r) => r.json())
          .then((data) => {
            const tag = data.tag_name || "latest";
            notificationService.prompt(
              Severity2.Info,
              `HugOS IDE Update: Latest official release is ${tag}. Releases: https://github.com/oyesanyf/ModelFusion/releases`,
              [
                { label: "View Release Notes", run: () => openerService.open(URI.parse(data.html_url || "https://github.com/oyesanyf/ModelFusion/releases")) },
                { label: "Download HugOS.msi", run: () => openerService.open(URI.parse(`https://github.com/oyesanyf/ModelFusion/releases/download/${tag}/HugOS.msi`)) },
                { label: "Update Models & Catalog", run: () => commandService.executeCommand("workbench.action.chat.open", { query: "@agent update" }) }
              ]
            );
          }).catch(() => {
            notificationService.prompt(
              Severity2.Info,
              "HugOS IDE: Official release channel is https://github.com/oyesanyf/ModelFusion/releases",
              [
                { label: "Open Releases", run: () => openerService.open(URI.parse("https://github.com/oyesanyf/ModelFusion/releases")) },
                { label: "Update Models & Catalog", run: () => commandService.executeCommand("workbench.action.chat.open", { query: "@agent update" }) }
              ]
            );
          });
        return;
      }
    } catch (_e) {}
    notificationService.prompt(
      Severity2.Info,
      "HugOS IDE: Official release channel is https://github.com/oyesanyf/ModelFusion/releases",
      [
        { label: "Open Releases", run: () => openerService.open(URI.parse("https://github.com/oyesanyf/ModelFusion/releases")) },
        { label: "Update Models & Catalog", run: () => commandService.executeCommand("workbench.action.chat.open", { query: "@agent update" }) }
      ]
    );
  }
};'''
    if t6_u_orig in content and t6_u_repl not in content:
        content = content.replace(t6_u_orig, t6_u_repl, 1)
        changed = True

    # 7. Route menubar getUpdateAction to always show "Check for Updates..." and execute update.checkForUpdate
    t7_u_orig = '''  getUpdateAction() {
    const state = this.updateService.state;
    switch (state.type) {
      case "idle" /* Idle */:
        return toAction({
          id: "update.check",
          label: localize(5448, null),
          enabled: true,
          run: () => this.updateService.checkForUpdates(true)
        });
      case "checking for updates" /* CheckingForUpdates */:
        return toAction({ id: "update.checking", label: localize(5449, null), enabled: false, run: () => {
        } });
      case "available for download" /* AvailableForDownload */:
        return toAction({
          id: "update.downloadNow",
          label: localize(5450, null),
          enabled: true,
          run: () => this.updateService.downloadUpdate(true)
        });
      case "downloading" /* Downloading */:
      case "overwriting" /* Overwriting */:
        return toAction({ id: "update.downloading", label: localize(5451, null), enabled: false, run: () => {
        } });
      case "downloaded" /* Downloaded */:
        return isMacintosh ? null : toAction({
          id: "update.install",
          label: localize(5455, null),
          enabled: true,
          run: () => this.updateService.applyUpdate()
        });
      case "updating" /* Updating */:
        return toAction({ id: "update.updating", label: localize(5454, null), enabled: false, run: () => {
        } });
      case "ready" /* Ready */:
        return toAction({
          id: "update.restart",
          label: localize(5457, null),
          enabled: true,
          run: () => this.updateService.quitAndInstall()
        });
      default:
        return null;
    }
  }'''
    t7_u_repl = '''  getUpdateAction() {
    return toAction({
      id: "update.check",
      label: localize(5448, null),
      enabled: true,
      run: () => this.commandService.executeCommand("update.checkForUpdate")
    });
  }'''
    if t7_u_orig in content and t7_u_repl not in content:
        content = content.replace(t7_u_orig, t7_u_repl, 1)
        changed = True

    # 8. Route CommandsRegistry update.check
    t8_u_orig = 'CommandsRegistry.registerCommand("update.check", () => this.updateService.checkForUpdates(true));'
    t8_u_repl = 'CommandsRegistry.registerCommand("update.check", () => this.commandService.executeCommand("update.checkForUpdate"));'
    if t8_u_orig in content and t8_u_repl not in content:
        content = content.replace(t8_u_orig, t8_u_repl, 1)
        changed = True

    # 9. Always mark modelfusion vendor as isDefault in LanguageModelsService
    t9_u_orig = 'isDefault: item.vendor === "modelfusion" ? !this._vendors.has("copilot") : item.isDefault ?? false'
    t9_u_repl = 'isDefault: item.vendor === "modelfusion" ? true : item.isDefault ?? false'
    if t9_u_orig in content and t9_u_repl not in content:
        content = content.replace(t9_u_orig, t9_u_repl, 1)
        changed = True

    # 10. Resolve language models immediately when a provider registers in LanguageModelsService
    t10_u_orig = (
        "    this._providers.set(vendor, provider);\n"
        "    const modelChangeListener = provider.onDidChange(() => {\n"
        "      this._resolveAllLanguageModels(vendor, true);\n"
        "    });"
    )
    t10_u_repl = (
        "    this._providers.set(vendor, provider);\n"
        "    this._resolveAllLanguageModels(vendor, true);\n"
        "    const modelChangeListener = provider.onDidChange(() => {\n"
        "      this._resolveAllLanguageModels(vendor, true);\n"
        "    });"
    )
    if t10_u_orig in content and t10_u_repl not in content:
        content = content.replace(t10_u_orig, t10_u_repl, 1)
        changed = True

    # 11. Resolve modelfusion language models on startup even when provider group already exists
    t11_u_orig = (
        '          this._logService.error("[LM] Failed to add default ModelFusion provider group on startup", e);\n'
        "        }\n"
        "      }\n"
        "    });"
    )
    t11_u_repl = (
        '          this._logService.error("[LM] Failed to add default ModelFusion provider group on startup", e);\n'
        "        }\n"
        "      } else {\n"
        '        this._resolveAllLanguageModels("modelfusion", true);\n'
        "      }\n"
        "    });"
    )
    if t11_u_orig in content and t11_u_repl not in content:
        content = content.replace(t11_u_orig, t11_u_repl, 1)
        changed = True

    # 12. Guard Ask-mode detectAgentOrCommand so participant detection errors never abort sendRequestInternal
    t12_u_orig = (
        "            const result = await this.chatAgentService.detectAgentOrCommand(chatAgentRequest, defaultAgentHistory, { location: location2 }, token);\n"
        "            if (result && this.chatAgentService.getAgent(result.agent.id)?.locations?.includes(location2)) {\n"
        "              request2?.response?.setAgent(result.agent, result.command);\n"
        "              detectedAgent = result.agent;\n"
        "              detectedCommand = result.command;\n"
        "            }"
    )
    t12_u_repl = (
        "            try {\n"
        "              const result = await this.chatAgentService.detectAgentOrCommand(chatAgentRequest, defaultAgentHistory, { location: location2 }, token);\n"
        "              if (result && this.chatAgentService.getAgent(result.agent.id)?.locations?.includes(location2)) {\n"
        "                request2?.response?.setAgent(result.agent, result.command);\n"
        "                detectedAgent = result.agent;\n"
        "                detectedCommand = result.command;\n"
        "              }\n"
        "            } catch (_) {}"
    )
    if t12_u_orig in content and t12_u_repl not in content:
        content = content.replace(t12_u_orig, t12_u_repl, 1)
        changed = True

    # 13. Allow rfchunt & rfchunt-bugbounty MCP servers alongside modelfusion in mcpRegistry
    if ".rfchunt" not in content or "rfchunt-bugbounty" not in content:
        mcp_pat = re.compile(
            r"(?P<var>[A-Za-z_$][\w$]*)\.id\.endsWith\((?P<q>['\"])\.modelfusion(?P=q)\)\s*\|\|\s*(?P=var)\.label\s*===\s*(?P<q2>['\"])modelfusion(?P=q2)"
        )
        def _mcp_repl(m):
            v = m.group("var")
            q = m.group("q")
            return (
                f"{v}.id.endsWith({q}.modelfusion{q})||{v}.label==={q}modelfusion{q}"
                f"||{v}.id.includes({q}.modelfusion{q})"
                f"||{v}.id.endsWith({q}.rfchunt{q})||{v}.id.includes({q}.rfchunt{q})||{v}.label==={q}rfchunt{q}"
                f"||{v}.id.endsWith({q}.rfchunt-bugbounty{q})||{v}.id.includes({q}.rfchunt-bugbounty{q})||{v}.label==={q}rfchunt-bugbounty{q}"
            )
        new_content, mcp_count = mcp_pat.subn(_mcp_repl, content)
        if mcp_count > 0:
            content = new_content
            changed = True

    return content, changed

def patch_workbench_file(file_path, node_path):
    """Patch a single workbench.desktop.main.js file and validate with node --check."""
    print(f"\n[CHECKING] {file_path}")
    try:
        with open(file_path, "r", encoding="utf-8") as f:
            content = f.read()
    except Exception as e:
        print(f"  [ERROR] Cannot read {file_path}: {e}")
        return False, False

    new_content, changed = patch_workbench_content(content)

    if not changed:
        print(f"  [INFO] Already patched and up to date.")
        return True, False

    try:
        with open(file_path, "w", encoding="utf-8") as f:
            f.write(new_content)
        print(f"  [OK] Patched {file_path}")
    except Exception as e:
        print(f"  [ERROR] Failed to write {file_path}: {e}")
        return False, False

    # Validate syntax with node --check
    if node_path:
        res = subprocess.run([node_path, "--check", file_path], capture_output=True, text=True)
        if res.returncode != 0:
            print(f"  [ERROR] Node syntax check failed for {file_path}!")
            print(res.stderr)
            return False, False
        print(f"  [PASS] Node syntax validation passed.")
    else:
        print(f"  [WARN] node.exe not found; skipping syntax check.")

    return True, True

def patch_main_js_content(content):
    """
    Neutralizes Electron main process UpdateService so it never contacts Microsoft servers
    or attempts background updates. Completely suppresses "Check for Updates..." menubar item.
    Uses exact method boundary replacement to prevent regex spillover across class definitions.
    """
    changed = False

    # 1. Menubar getUpdateMenuItems - completely suppress "Check for Updates..." menubar item
    m_start = content.find('getUpdateMenuItems() {')
    if m_start != -1:
        c_next = content.find('createMenuItem(', m_start)
        if c_next != -1:
            m_end = content.rfind('}', m_start, c_next)
            if m_end != -1:
                m_end += 1
                current_method = content[m_start:m_end]
                m_suppressed = 'getUpdateMenuItems() {\n        return [];\n      }'
                if current_method.strip() != m_suppressed.strip():
                    content = content[:m_start] + m_suppressed + content[m_end:]
                    changed = True

    # 2. Disable periodic background timer in AbstractUpdateService
    sched_orig = 'scheduleCheckForUpdates(delay = 60 * 60 * 1e3) {\n        return timeout(delay)'
    sched_end_anchor = 'return this.scheduleCheckForUpdates(60 * 60 * 1e3);\n        });\n      }'
    s_s = content.find(sched_orig)
    if s_s != -1:
        s_e = content.find(sched_end_anchor, s_s)
        if s_e != -1:
            s_e += len(sched_end_anchor)
            sched_repl = 'scheduleCheckForUpdates(delay = 60 * 60 * 1e3) {\n        return Promise.resolve();\n      }'
            content = content[:s_s] + sched_repl + content[s_e:]
            changed = True

    # 3. Neutralize DarwinUpdateService.buildUpdateFeedUrl & doCheckForUpdates
    d_idx = content.find('DarwinUpdateService = class extends AbstractUpdateService')
    if d_idx != -1:
        d_buf_s = content.find('buildUpdateFeedUrl(quality, commit, options) {', d_idx)
        d_buf_e = content.find('doCheckForUpdates', d_buf_s)
        if d_buf_s != -1 and d_buf_e != -1:
            d_buf_repl = 'buildUpdateFeedUrl(quality, commit, options) {\n        return void 0;\n      }\n      '
            content = content[:d_buf_s] + d_buf_repl + content[d_buf_e:]
            changed = True

        d_chk_s = content.find('doCheckForUpdates(explicit, pendingCommit) {', d_idx)
        d_chk_e = content.find('doDownloadUpdate', d_chk_s)
        if d_chk_s != -1 and d_chk_e != -1:
            d_chk_repl = (
                'doCheckForUpdates(explicit, pendingCommit) {\n'
                '        this.logService.info("update#doCheckForUpdates - Upstream Darwin updates disabled in HugOS IDE");\n'
                '        this.setState(State.Idle(getUpdateType()));\n'
                '        return;\n'
                '      }\n      '
            )
            content = content[:d_chk_s] + d_chk_repl + content[d_chk_e:]
            changed = True

    # 4. Neutralize LinuxUpdateService.buildUpdateFeedUrl & doCheckForUpdates
    l_idx = content.find('LinuxUpdateService = class extends AbstractUpdateService')
    if l_idx != -1:
        l_buf_s = content.find('buildUpdateFeedUrl(quality, commit, options) {', l_idx)
        l_buf_e = content.find('doCheckForUpdates', l_buf_s)
        if l_buf_s != -1 and l_buf_e != -1:
            l_buf_repl = 'buildUpdateFeedUrl(quality, commit, options) {\n        return void 0;\n      }\n      '
            content = content[:l_buf_s] + l_buf_repl + content[l_buf_e:]
            changed = True

        l_chk_s = content.find('doCheckForUpdates(explicit, _pendingCommit) {', l_idx)
        l_chk_e = content.find('async doDownloadUpdate', l_chk_s)
        if l_chk_s != -1 and l_chk_e != -1:
            l_chk_repl = (
                'doCheckForUpdates(explicit, _pendingCommit) {\n'
                '        this.logService.info("update#doCheckForUpdates - Upstream Linux updates disabled in HugOS IDE");\n'
                '        this.setState(State.Idle(1 /* Archive */));\n'
                '        return;\n'
                '      }\n      '
            )
            content = content[:l_chk_s] + l_chk_repl + content[l_chk_e:]
            changed = True

    # 5. Rewire Win32UpdateService
    w_idx = content.find('Win32UpdateService = class extends AbstractUpdateService')
    if w_idx != -1:
        # a) buildUpdateFeedUrl
        w_buf_s = content.find('buildUpdateFeedUrl(quality, commit, options) {', w_idx)
        w_buf_e = content.find('doCheckForUpdates', w_buf_s)
        if w_buf_s != -1 and w_buf_e != -1:
            w_buf_repl = 'buildUpdateFeedUrl(quality, commit, options) {\n        return void 0;\n      }\n      '
            content = content[:w_buf_s] + w_buf_repl + content[w_buf_e:]
            changed = True

        # b) doCheckForUpdates -> ModelFusion official GitHub release channel
        w_chk_s = content.find('doCheckForUpdates(explicit, pendingCommit) {', w_idx)
        w_chk_e = content.find('async doDownloadUpdate', w_chk_s)
        if w_chk_s != -1 and w_chk_e != -1:
            w_chk_repl = (
                'doCheckForUpdates(explicit, pendingCommit) {\n'
                '        if (!explicit) {\n'
                '          this.setState(State.Idle(getUpdateType()));\n'
                '          return;\n'
                '        }\n'
                '        this.logService.info("update#doCheckForUpdates - Querying HugOS official release channel...");\n'
                '        this.setState(State.CheckingForUpdates(true));\n'
                '        const releasesUrl = "https://github.com/oyesanyf/ModelFusion/releases";\n'
                '        const apiUrl = "https://api.github.com/repos/oyesanyf/ModelFusion/releases/latest";\n'
                '        this.requestService.request({\n'
                '          url: apiUrl,\n'
                '          headers: { "User-Agent": "HugOS-IDE", "Accept": "application/vnd.github.v3+json" },\n'
                '          callSite: "updateService.win32.checkForUpdates"\n'
                '        }, CancellationToken.None).then(asJson).then((release) => {\n'
                '          this.setState(State.Idle(getUpdateType()));\n'
                '          const tag = (release && release.tag_name) ? release.tag_name : "v1.0.0-beta";\n'
                '          const htmlUrl = (release && release.html_url) ? release.html_url : releasesUrl;\n'
                '          this.nativeHostMainService.showMessageBox({\n'
                '            type: "info",\n'
                '            title: "HugOS IDE Update",\n'
                '            message: "HugOS IDE Official Release Channel\\n\\nLatest Release: " + tag + "\\n\\nOfficial signed releases and MSI packages are available at:\\n" + htmlUrl,\n'
                '            buttons: ["Open Download Page", "OK"],\n'
                '            defaultId: 0,\n'
                '            cancelId: 1\n'
                '          }).then((res) => {\n'
                '            if (res && res.response === 0) {\n'
                '              this.nativeHostMainService.openExternal(void 0, htmlUrl);\n'
                '            }\n'
                '          }).catch(() => {\n'
                '            this.nativeHostMainService.openExternal(void 0, htmlUrl);\n'
                '          });\n'
                '        }).catch((err) => {\n'
                '          this.logService.warn("update#doCheckForUpdates - GitHub request error:", err);\n'
                '          this.setState(State.Idle(getUpdateType()));\n'
                '          this.nativeHostMainService.openExternal(void 0, releasesUrl);\n'
                '        });\n'
                '      }\n      '
            )
            content = content[:w_chk_s] + w_chk_repl + content[w_chk_e:]
            changed = True

        # c) doDownloadUpdate -> Neutralize
        w_dl_s = content.find('async doDownloadUpdate(state) {', w_idx)
        w_dl_e = content.find('async getUpdatePackagePath', w_dl_s)
        if w_dl_s != -1 and w_dl_e != -1:
            w_dl_repl = (
                'async doDownloadUpdate(state) {\n'
                '        this.logService.info("update#doDownloadUpdate - Upstream download neutralized in HugOS IDE");\n'
                '        this.nativeHostMainService.openExternal(void 0, "https://github.com/oyesanyf/ModelFusion/releases");\n'
                '        this.setState(State.Idle(getUpdateType()));\n'
                '        return;\n'
                '      }\n      '
            )
            content = content[:w_dl_s] + w_dl_repl + content[w_dl_e:]
            changed = True

        # d) doApplyUpdate -> Neutralize
        w_app_s = content.find('async doApplyUpdate() {', w_idx)
        w_app_e = content.find('async cancelPendingUpdate', w_app_s)
        if w_app_s != -1 and w_app_e != -1:
            w_app_repl = (
                'async doApplyUpdate() {\n'
                '        this.logService.info("update#doApplyUpdate - Upstream update apply neutralized in HugOS IDE");\n'
                '        this.setState(State.Idle(getUpdateType()));\n'
                '        return Promise.resolve(void 0);\n'
                '      }\n      '
            )
            content = content[:w_app_s] + w_app_repl + content[w_app_e:]
            changed = True

        # e) doQuitAndInstall -> Neutralize
        w_quit_s = content.find('doQuitAndInstall() {', w_idx)
        w_quit_e = content.find('async saveUpdateMetadata', w_quit_s)
        if w_quit_s != -1 and w_quit_e != -1:
            w_quit_repl = (
                'doQuitAndInstall() {\n'
                '        this.logService.info("update#doQuitAndInstall - Upstream restart to update neutralized in HugOS IDE");\n'
                '        this.nativeHostMainService.openExternal(void 0, "https://github.com/oyesanyf/ModelFusion/releases");\n'
                '        this.setState(State.Idle(getUpdateType()));\n'
                '        return;\n'
                '      }\n      '
            )
            content = content[:w_quit_s] + w_quit_repl + content[w_quit_e:]
            changed = True

    return content, changed

def patch_main_file(file_path, node_path):
    """Patch a single main.js file and validate with node --check."""
    print(f"\n[CHECKING MAIN] {file_path}")
    try:
        with open(file_path, "r", encoding="utf-8") as f:
            content = f.read()
    except Exception as e:
        print(f"  [ERROR] Cannot read {file_path}: {e}")
        return False, False

    new_content, changed = patch_main_js_content(content)

    if not changed:
        print(f"  [INFO] main.js already patched and up to date.")
        return True, False

    try:
        with open(file_path, "w", encoding="utf-8") as f:
            f.write(new_content)
        print(f"  [OK] Patched {file_path}")
    except Exception as e:
        print(f"  [ERROR] Failed to write {file_path}: {e}")
        return False, False

    if node_path:
        res = subprocess.run([node_path, "--check", file_path], capture_output=True, text=True)
        if res.returncode != 0 and ("Cannot use import" in res.stderr or "Unexpected token 'export'" in res.stderr):
            with open(file_path, "rb") as mf:
                res = subprocess.run([node_path, "--input-type=module", "--check"], stdin=mf, capture_output=True, text=True)
        if res.returncode != 0:
            print(f"  [ERROR] Node syntax check failed for {file_path}!")
            print(res.stderr)
            return False, False
        print(f"  [PASS] Node syntax validation passed.")
    return True, True

def cleanup_appdata():
    """Clean disabled extension entries in state.vscdb, remove CachedProfilesData, and clean update temp files."""
    app_data = os.environ.get("APPDATA", "")
    if not app_data:
        return

    hugos_dir = os.path.join(app_data, "HugOS")
    db_path = os.path.join(hugos_dir, "User", "globalStorage", "state.vscdb")
    if os.path.isfile(db_path):
        try:
            conn = sqlite3.connect(db_path)
            cur = conn.cursor()
            cur.execute("UPDATE ItemTable SET value = '[]' WHERE key = 'extensionsIdentifiers/disabled'")
            affected = cur.rowcount
            conn.commit()
            conn.close()
            print(f"[CLEANUP] Cleared extensionsIdentifiers/disabled in {db_path} ({affected} row(s) updated).")
        except Exception as e:
            print(f"[CLEANUP ERROR] Failed to clean {db_path}: {e}")

    # Enforce update.mode: none in User settings.json and Machine settings.json
    user_settings_path = os.path.join(hugos_dir, "User", "settings.json")
    if os.path.isfile(user_settings_path):
        try:
            with open(user_settings_path, "r", encoding="utf-8") as f:
                us = json.load(f)
            updated_us = False
            if us.get("update.mode") != "none":
                us["update.mode"] = "none"
                updated_us = True
            if us.get("update.enableWindowsBackgroundUpdates") is not False:
                us["update.enableWindowsBackgroundUpdates"] = False
                updated_us = True
            if us.get("update.showReleaseNotes") is not False:
                us["update.showReleaseNotes"] = False
                updated_us = True
            if updated_us:
                with open(user_settings_path, "w", encoding="utf-8") as f:
                    json.dump(us, f, indent=4)
                print(f"[ENFORCE] Set 'update.mode': 'none' in User settings: {user_settings_path}")
        except Exception as e:
            print(f"[ENFORCE WARN] Failed to update {user_settings_path}: {e}")

    machine_dir = os.path.join(hugos_dir, "Machine")
    os.makedirs(machine_dir, exist_ok=True)
    machine_settings_path = os.path.join(machine_dir, "settings.json")
    try:
        ms = {}
        if os.path.isfile(machine_settings_path) and os.path.getsize(machine_settings_path) > 0:
            with open(machine_settings_path, "r", encoding="utf-8") as f:
                ms = json.load(f)
        updated_ms = False
        if ms.get("update.mode") != "none":
            ms["update.mode"] = "none"
            updated_ms = True
        if ms.get("update.enableWindowsBackgroundUpdates") is not False:
            ms["update.enableWindowsBackgroundUpdates"] = False
            updated_ms = True
        if ms.get("update.showReleaseNotes") is not False:
            ms["update.showReleaseNotes"] = False
            updated_ms = True
        if updated_ms:
            with open(machine_settings_path, "w", encoding="utf-8") as f:
                json.dump(ms, f, indent=4)
            print(f"[ENFORCE] Enforced 'update.mode': 'none' in Machine settings: {machine_settings_path}")
    except Exception as e:
        print(f"[ENFORCE WARN] Failed to write Machine settings {machine_settings_path}: {e}")

    # Purge V8 bytecode, code caches, and UI profile data to prevent stale script execution
    cache_dirs_to_clean = [
        "CachedData",
        "Code Cache",
        "CachedProfilesData",
        "CachedConfigurations",
        "Cache",
        "GPUCache",
        "DawnGraphiteCache",
        "DawnWebGPUCache",
    ]
    for cname in cache_dirs_to_clean:
        cdir = os.path.join(hugos_dir, cname)
        if os.path.isdir(cdir):
            try:
                shutil.rmtree(cdir, ignore_errors=True)
                print(f"[CLEANUP] Purged cache directory: {cdir}")
            except Exception as e:
                print(f"[CLEANUP WARN] Could not purge {cdir}: {e}")

    # Clean temporary update caches and flag files in %TEMP%
    temp_dir = os.environ.get("TEMP", "")
    if temp_dir and os.path.isdir(temp_dir):
        for entry in os.listdir(temp_dir):
            if entry.startswith("vscode-") or entry.startswith("CodeSetup") or entry.endswith(".flag") or entry == "update-progress":
                p = os.path.join(temp_dir, entry)
                try:
                    if os.path.isdir(p):
                        shutil.rmtree(p, ignore_errors=True)
                    else:
                        os.remove(p)
                    print(f"[CLEANUP] Removed temporary update cache: {p}")
                except Exception:
                    pass

EXPECTED_NLS_INDICES = {
    5440: "&&Edit",
    5441: "&&File",
    5442: "&&Go",
    5443: "&&Help",
    5444: "&&Preferences",
    5445: "&&Selection",
    5446: "&&Terminal",
    5447: "&&View",
    5448: "Check for &&Updates...",
    5449: "Checking for Updates...",
    5450: "D&&ownload Update",
    5451: "Downloading Update...",
    5453: "Open Settings",
    11486: "&&Run",
    12864: "Explorer",
}

def validate_nls_tables(out_dir):
    """Validate that nls.messages.json in out_dir has exact 1:1 index alignment with workbench."""
    json_path = os.path.join(out_dir, "nls.messages.json")
    js_path = os.path.join(out_dir, "nls.messages.js")
    if not os.path.isfile(json_path):
        print(f"  [ERROR] NLS messages JSON file missing: {json_path}")
        return False
    if not os.path.isfile(js_path) or os.path.getsize(js_path) == 0:
        print(f"  [ERROR] NLS messages JS file missing or empty: {js_path}")
        return False
    try:
        with open(json_path, "r", encoding="utf-8") as f:
            arr = json.load(f)
    except Exception as e:
        print(f"  [ERROR] Cannot parse {json_path}: {e}")
        return False

    if not isinstance(arr, list):
        print(f"  [ERROR] {json_path} root is not a list!")
        return False

    mismatches = []
    for idx, expected_str in EXPECTED_NLS_INDICES.items():
        actual_str = arr[idx] if idx < len(arr) else None
        if actual_str != expected_str:
            mismatches.append(f"Index {idx}: expected '{expected_str}', found '{actual_str}'")

    if mismatches:
        print(f"  [FATAL NLS ERROR] String table misalignment detected in {json_path}:")
        for m in mismatches:
            print(f"    - {m}")
        return False

    print(f"  [PASS] NLS table verified in {out_dir} ({len(arr)} strings, menubar indices 100% aligned).")
    return True

def main():
    print("============================================================")
    print("[HUGOS] Patching workbench & main.js (Chat & Update Routing)")
    print("============================================================")

    script_dir = os.path.dirname(os.path.abspath(__file__))
    skip_installed = any(arg.lower() in ("--skip-installed", "--check-installed=false") for arg in sys.argv)
    pack_dir_args = [a for a in sys.argv[1:] if not a.startswith("--")]
    pack_dir = (
        os.path.abspath(pack_dir_args[0].strip().strip('\"\''))
        if pack_dir_args
        else os.path.join(script_dir, "VSCode-win32-x64")
    )
    print(f"  Target packaging directory: {pack_dir}")

    node_path = find_node_executable()
    if node_path:
        print(f"  Using Node.js at: {node_path}")
    else:
        print(f"  [WARNING] node.exe not found! Syntax checks will be skipped.")

    targets = [
        os.path.join(pack_dir, "resources", "app", "out", "vs", "workbench", "workbench.desktop.main.js"),
        os.path.join(script_dir, "vscode", "out-vscode", "vs", "workbench", "workbench.desktop.main.js"),
    ]

    main_targets = [
        os.path.join(pack_dir, "resources", "app", "out", "main.js"),
    ]

    out_dirs_to_validate = set()
    root_pack_out = os.path.join(pack_dir, "resources", "app", "out")
    has_authoritative_nls = os.path.isfile(os.path.join(root_pack_out, "nls.messages.json"))
    if has_authoritative_nls:
        out_dirs_to_validate.add(root_pack_out)

    base_dirs = [pack_dir]
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    if local_app_data and not skip_installed:
        hugos_installed = os.path.join(local_app_data, "HugOS IDE")
        base_dirs.append(hugos_installed)
        targets.append(os.path.join(hugos_installed, "resources", "app", "out", "vs", "workbench", "workbench.desktop.main.js"))
        main_targets.append(os.path.join(hugos_installed, "resources", "app", "out", "main.js"))
        inst_root_out = os.path.join(hugos_installed, "resources", "app", "out")
        if has_authoritative_nls and os.path.isdir(inst_root_out):
            out_dirs_to_validate.add(inst_root_out)

    authoritative_out = root_pack_out
    nls_file_names = ["nls.messages.js", "nls.messages.json", "nls.metadata.json", "nls.keys.json"]

    # Scan for versioned runtime directories ([0-9a-f]{7,40})
    for b in base_dirs:
        if b and os.path.isdir(b):
            for entry in os.listdir(b):
                if re.match(r"^[0-9a-f]{7,40}$", entry, re.IGNORECASE):
                    sub = os.path.join(b, entry)
                    if os.path.isdir(sub):
                        v_wb = os.path.join(sub, "resources", "app", "out", "vs", "workbench", "workbench.desktop.main.js")
                        if v_wb not in targets:
                            targets.append(v_wb)
                        v_main = os.path.join(sub, "resources", "app", "out", "main.js")
                        if v_main not in main_targets:
                            main_targets.append(v_main)
                        # Sync ALL authoritative NLS localization tables to versioned out directory
                        v_out = os.path.join(sub, "resources", "app", "out")
                        if os.path.isdir(v_out):
                            os.makedirs(v_out, exist_ok=True)
                            if has_authoritative_nls:
                                out_dirs_to_validate.add(v_out)
                                for nls_name in nls_file_names:
                                    src_nls = os.path.join(authoritative_out, nls_name)
                                    dst_nls = os.path.join(v_out, nls_name)
                                    if os.path.isfile(src_nls):
                                        shutil.copy2(src_nls, dst_nls)
                                        print(f"  [NLS SYNC] Deployed {nls_name} -> {dst_nls}")

    # If installed HugOS exists and not skipped, also copy authoritative NLS to installed root out
    if local_app_data and not skip_installed and has_authoritative_nls:
        hugos_installed = os.path.join(local_app_data, "HugOS IDE")
        inst_root_out = os.path.join(hugos_installed, "resources", "app", "out")
        if os.path.isdir(inst_root_out):
            for nls_name in nls_file_names:
                src_nls = os.path.join(authoritative_out, nls_name)
                dst_nls = os.path.join(inst_root_out, nls_name)
                if os.path.isfile(src_nls):
                    shutil.copy2(src_nls, dst_nls)
                    print(f"  [NLS SYNC] Deployed {nls_name} -> {dst_nls}")

    seen = set()
    error_count = 0
    modified_count = 0
    for t in targets:
        if t and t not in seen and os.path.isfile(t):
            seen.add(t)
            success, changed = patch_workbench_file(t, node_path)
            if not success:
                error_count += 1
            elif changed:
                modified_count += 1

    seen_main = set()
    for mt in main_targets:
        if mt and mt not in seen_main and os.path.isfile(mt):
            seen_main.add(mt)
            success, changed = patch_main_file(mt, node_path)
            if not success:
                error_count += 1
            elif changed:
                modified_count += 1

    # AppData state DB and profile caches cleanup & update.mode enforcement
    cleanup_appdata()

    # Validate NLS tables across all collected out directories
    print("\n[HUGOS] Validating NLS menubar string alignments...")
    for out_dir in sorted(out_dirs_to_validate):
        if not validate_nls_tables(out_dir):
            error_count += 1

    if error_count > 0:
        print(f"\n[ERROR] workbench/main.js patching failed with {error_count} error(s)!")
        sys.exit(1)

    print(f"\n[SUCCESS] workbench/main.js patching complete! ({len(seen)} workbench, {len(seen_main)} main validated, {modified_count} modified)")
    sys.exit(0)

if __name__ == "__main__":
    main()
