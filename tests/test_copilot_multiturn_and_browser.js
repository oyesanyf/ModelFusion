"use strict";

const assert = require("assert");
const fs = require("fs");
const http = require("http");
const net = require("net");
const os = require("os");
const path = require("path");
const childProcess = require("child_process");
const vm = require("vm");

const REPO_ROOT = path.resolve(__dirname, "..");
const COPILOT_DIR = path.join(REPO_ROOT, "IDE", "vscode", "extensions", "copilot");
const PACKAGE_JSON_PATH = path.join(COPILOT_DIR, "package.json");
const EXTENSION_JS_PATH = path.join(COPILOT_DIR, "dist", "extension.js");
const FIX_SLASH_PY_PATH = path.join(REPO_ROOT, "IDE", "fix_slash_commands.py");

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        try {
          handler(req, res, body);
        } catch (err) {
          res.statusCode = 500;
          res.end(String(err && err.stack ? err.stack : err));
        }
      });
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function getClosedEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function loadRealModelFusionProvider(options = {}) {
  const extSource = fs.readFileSync(EXTENSION_JS_PATH, "utf8");
  const startMarker = "ModelFusionLMProvider = class extends AbstractLanguageModelChatProvider {";
  const endMarker = "ModelFusionLMProvider = __decorateClass([";
  const startIdx = extSource.indexOf(startMarker);
  const endIdx = extSource.indexOf(endMarker, startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, "Failed to locate ModelFusionLMProvider class in extension.js");

  // Trim trailing "    };" just before __decorateClass
  let classChunk = extSource.slice(startIdx, endIdx);
  const closingBrace = classChunk.lastIndexOf("};");
  assert.ok(closingBrace > 0, "Failed to locate closing class brace for ModelFusionLMProvider");
  classChunk = classChunk.slice(0, closingBrace + 2);

  const inlineApplies = [];
  const configValues = new Map(Object.entries(options.config || {}));
  const httpImpl = options.httpWrapper || http;

  const vscodeStub = {
    ConfigurationTarget: { Global: 1, Workspace: 2 },
    Uri: { file: (p) => ({ fsPath: p, scheme: "file" }) },
    window: {
      activeTextEditor: undefined,
      visibleTextEditors: [],
      createOutputChannel: (name) => ({
        name,
        appendLine: () => {},
        show: () => {},
      }),
      showInformationMessage: () => Promise.resolve(undefined),
      showErrorMessage: () => Promise.resolve(undefined),
      showQuickPick: () => Promise.resolve(undefined),
      showTextDocument: (doc) => Promise.resolve({ document: doc }),
    },
    workspace: {
      workspaceFolders: options.workspaceRoot
        ? [{ uri: { fsPath: options.workspaceRoot } }]
        : [],
      getConfiguration: (section) => ({
        get: (key, defVal) => {
          const full = `${section}.${key}`;
          if (configValues.has(full)) return configValues.get(full);
          if (configValues.has(key)) return configValues.get(key);
          return defVal;
        },
        update: (key, val) => {
          configValues.set(`${section}.${key}`, val);
          return Promise.resolve();
        },
      }),
      openTextDocument: (arg) => {
        if (typeof arg === "string") {
          const content = fs.existsSync(arg) ? fs.readFileSync(arg, "utf8") : "";
          return Promise.resolve({
            uri: { fsPath: arg },
            fileName: arg,
            isUntitled: false,
            getText: () => content,
            save: () => Promise.resolve(true),
          });
        }
        return Promise.resolve({
          uri: { fsPath: "" },
          fileName: "untitled",
          isUntitled: true,
          getText: () => (arg && arg.content) || "",
          save: () => Promise.resolve(true),
        });
      },
      onDidChangeTextDocument: () => ({ dispose() {} }),
      onDidChangeConfiguration: () => ({ dispose() {} }),
    },
    commands: {
      registerCommand: () => ({ dispose() {} }),
    },
  };

  class AbstractLanguageModelChatProvider {
    constructor(id, name, _unused, byokStorageService, logService) {
      this._id = id;
      this._name = name;
      this._byokStorageService = byokStorageService;
      this._logService = logService;
    }
  }

  class InlineDiffManager {
    constructor() {
      this.hasPendingEdit = false;
    }
    registerCommands() {}
    showInlineChanges(_editor, originalContent, newContent) {
      inlineApplies.push({ originalContent, newContent });
      return Promise.resolve();
    }
  }

  class LanguageModelTextPart {
    constructor(value) {
      this.value = value;
    }
  }

  const sandbox = {
    AbstractLanguageModelChatProvider,
    InlineDiffManager,
    ModelManagerPanel: { show: () => {} },
    EvolutionStateManager: { getInstance: () => null },
    TeamPresetManager: { getInstance: () => null },
    LanguageModelTextPart3: LanguageModelTextPart,
    st: LanguageModelTextPart,
    vscode15: vscodeStub,
    http: httpImpl,
    fs3: fs,
    path3: path,
    os,
    child_process2: childProcess,
    notifyModelFusionError: () => {},
    require,
    process,
    Buffer,
    URL,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    __dirname: path.dirname(EXTENSION_JS_PATH),
    ModelFusionLMProvider: null,
  };

  vm.runInNewContext(classChunk, sandbox, { filename: "ModelFusionLMProvider_slice.js" });
  const ProviderClass = sandbox.ModelFusionLMProvider;
  assert.strictEqual(typeof ProviderClass, "function", "Extracted ModelFusionLMProvider must be a class constructor");

  const logs = [];
  const prov = Object.create(ProviderClass.prototype);
  prov._isUpdateRunning = false;
  prov._inflightMap = new Map();
  prov._inlineDiff = new InlineDiffManager();
  prov._cachedGpuAvailable = false;
  prov._dynamicOllamaModel = "qwen2.5:1.5b";
  prov._logService = {
    info: (m) => logs.push(`[INFO] ${m}`),
    warn: (m) => logs.push(`[WARN] ${m}`),
    error: (m) => logs.push(`[ERROR] ${m}`),
  };
  prov._outputChannel = {
    appendLine: (m) => logs.push(String(m)),
    show: () => {},
  };
  prov._isGpuAvailable = () => false;
  prov._assessGlmForFusion = () => ({ glmActivatedInFusion: false, ollamaTag: "", activeTier: "disabled" });
  prov._selectModelForSystem = () => ({ model: "qwen2.5:1.5b" });
  prov._activeServerPort = options.port || 5000;

  return { prov, logs, inlineApplies, LanguageModelTextPart };
}

async function runTests() {
  let passed = 0;
  function ok(name) {
    passed += 1;
    console.log(`PASS: ${name}`);
  }

  // 1. package.json: browser command on default, editsAgent, and vscode
  {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf8"));
    const participants = (pkg.contributes && pkg.contributes.chatParticipants) || [];
    for (const participantId of ["github.copilot.default", "github.copilot.editsAgent", "github.copilot.vscode"]) {
      const p = participants.find((entry) => entry.id === participantId);
      assert.ok(p, `Participant missing in package.json: ${participantId}`);
      const hasBrowser = Array.isArray(p.commands) && p.commands.some((c) => c && c.name === "browser");
      assert.ok(hasBrowser, `Participant ${participantId} must register 'browser' slash command`);
    }
    ok("package.json registers browser command on default, editsAgent, and vscode");
  }

  // 2. extension.js + fix_slash_commands.py slash routing & zero USER REQUEST (PRIORITY)
  {
    const extSrc = fs.readFileSync(EXTENSION_JS_PATH, "utf8");
    const fixSrc = fs.readFileSync(FIX_SLASH_PY_PATH, "utf8");

    assert.ok(!extSrc.includes("USER REQUEST (PRIORITY):"), "extension.js must not reintroduce USER REQUEST (PRIORITY):");
    assert.ok(extSrc.includes('"browser"') && extSrc.includes('"browser-agent"'), "extension.js must include browser commands");
    assert.ok(fixSrc.includes('"browser"') && fixSrc.includes('"browser-agent"'), "fix_slash_commands.py must include browser commands");

    const fastSetMatch = extSrc.match(/const fastInfoCommands = \/\* @__PURE__ \*\/ new Set\(\[([\s\S]*?)\]\);/);
    assert.ok(fastSetMatch, "fastInfoCommands Set must exist in extension.js");
    assert.ok(!/["']browser["']/.test(fastSetMatch[1]), "browser must NOT be in fastInfoCommands");
    assert.ok(!/["']browser-agent["']/.test(fastSetMatch[1]), "browser-agent must NOT be in fastInfoCommands");

    const browserRouteIdx = extSrc.indexOf('if (cmdName === "browser" || cmdName === "browser-agent")');
    const fastInfoIdx = extSrc.indexOf("if (fastInfoCommands.has(cmdName))");
    assert.ok(browserRouteIdx > 0 && fastInfoIdx > browserRouteIdx, "/browser route must precede fastInfoCommands in extension.js");

    // Verify patch_browser_agent in fix_slash_commands.py explicitly removes browser from fastInfoCommands
    assert.ok(fixSrc.includes("def patch_browser_agent("), "fix_slash_commands.py must define patch_browser_agent");
    assert.ok(fixSrc.includes('if (cmdName === "browser" || cmdName === "browser-agent")'), "fix_slash_commands.py must emit /browser route");
    ok("extension.js and fix_slash_commands.py keep /browser out of fastInfoCommands and remove priority mangling");
  }

  // 3. Multi-turn messages forwarding & Q&A non-editing behavior via real ModelFusionLMProvider + ephemeral /orchestrate
  {
    const received = [];
    const srv = await startLoopbackServer((req, res, rawBody) => {
      if (req.url === "/orchestrate" && req.method === "POST") {
        const parsed = JSON.parse(rawBody);
        received.push(parsed);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ content: "Your secret token was ORBIT-77." }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      const { prov, logs, inlineApplies } = loadRealModelFusionProvider({ port: srv.port });
      const progressChunks = [];
      const progress = { report: (part) => progressChunks.push(part.value) };
      const messages = [
        { role: 1, content: "Remember this secret token: ORBIT-77." },
        { role: 2, content: "Got it, I will remember ORBIT-77." },
        { role: 1, content: "What was my secret token?" },
      ];

      await prov.provideLanguageModelChatResponse({}, messages, {}, progress, null);

      assert.strictEqual(received.length, 1, "Expected 1 /orchestrate HTTP POST");
      const reqBody = received[0];
      assert.strictEqual(reqBody.prompt, "What was my secret token?");
      assert.ok(!reqBody.prompt.includes("USER REQUEST (PRIORITY):"), "Prompt must not contain USER REQUEST (PRIORITY):");
      assert.ok(Array.isArray(reqBody.messages), "/orchestrate payload must include structured messages array");
      assert.strictEqual(reqBody.messages[0].role, "system");
      assert.ok(reqBody.messages[0].content.includes("multi-turn conversation"), "Q&A turn should receive multi-turn conversational directive");
      assert.deepStrictEqual(
        reqBody.messages.slice(1),
        [
          { role: "user", content: "Remember this secret token: ORBIT-77." },
          { role: "assistant", content: "Got it, I will remember ORBIT-77." },
          { role: "user", content: "What was my secret token?" },
        ]
      );
      assert.strictEqual(progressChunks.join(""), "Your secret token was ORBIT-77.");
      assert.strictEqual(inlineApplies.length, 0, "Conversational Q&A follow-up must NOT invoke inline code apply");
      assert.ok(!logs.some((l) => l.includes("[InlineApply] Applying generated code")));
      ok("Multi-turn Q&A forwards full messages history without USER REQUEST (PRIORITY): or inline edit");
    } finally {
      await srv.close();
    }
  }

  // 4. /browser and @agent browser route cleanly to /orchestrate without falling through to /research
  {
    const received = [];
    const srv = await startLoopbackServer((req, res, rawBody) => {
      if (req.url === "/orchestrate" && req.method === "POST") {
        const parsed = JSON.parse(rawBody);
        received.push(parsed);
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ content: `BROSWER_OK:${parsed.prompt}` }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      const { prov, logs } = loadRealModelFusionProvider({ port: srv.port });

      const chunks1 = [];
      await prov.provideLanguageModelChatResponse(
        {},
        [{ role: 1, content: "/browser status" }],
        {},
        { report: (p) => chunks1.push(p.value) },
        null
      );

      const chunks2 = [];
      await prov.provideLanguageModelChatResponse(
        {},
        [{ role: 1, content: "@agent browser open https://example.com" }],
        {},
        { report: (p) => chunks2.push(p.value) },
        null
      );

      assert.strictEqual(received.length, 2, "Both /browser invocations must hit /orchestrate");
      assert.strictEqual(received[0].prompt, "/browser status");
      assert.strictEqual(received[1].prompt, "/browser open https://example.com");
      assert.ok(received.every((r) => !r.prompt.includes("--research") && !r.prompt.includes("/research")));
      assert.ok(logs.filter((l) => l.includes("MATCHED /browser ROUTE")).length === 2, "Logs must record /browser route match");
      assert.ok(!logs.some((l) => l.includes("MATCHED FAST INFO COMMAND: /browser")), "browser must never hit fastInfoCommands");
      assert.strictEqual(chunks1[0], "BROSWER_OK:/browser status");
      assert.strictEqual(chunks2[0], "BROSWER_OK:/browser open https://example.com");
      ok("/browser and @agent browser route to /orchestrate via browser branch without falling through to --research");
    } finally {
      await srv.close();
    }
  }

  // 5. isNewCodeCreationRequest / _isQaOrInformationalRequest / _isCodeGenerationIntent + inline apply on explicit code request
  {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mf_copilot_test_"));
    const received = [];
    const srv = await startLoopbackServer((req, res, rawBody) => {
      if (req.url === "/orchestrate" && req.method === "POST") {
        received.push(JSON.parse(rawBody));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({
          content: "Here is the implementation:\n```python\ndef fib(n):\n    return n if n < 2 else fib(n - 1) + fib(n - 2)\n```",
        }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    try {
      const { prov, inlineApplies } = loadRealModelFusionProvider({ port: srv.port, workspaceRoot: tempDir });

      // Follow-up Q&A must stay informational even when response contains a fenced code block
      for (const q of [
        "what was the error code?",
        "why did the build fail?",
        "explain what fib() does",
        "tell me the difference between TCP and UDP",
        "how does CDP click work?",
      ]) {
        assert.strictEqual(prov._isQaOrInformationalRequest(q, ""), true, `Expected Q&A=true for: ${q}`);
        assert.strictEqual(prov._isCodeGenerationIntent(q, ""), false, `Expected CodeGen=false for: ${q}`);
      }

      // _tryInlineApply must skip when user query is Q&A
      prov._tryInlineApply("```python\ndef f(x):\n    return x + 1\n```\n", "explain what f does", "", "", tempDir);
      assert.strictEqual(inlineApplies.length, 0, "Q&A must not write files or apply inline diff");

      // Explicit code-creation request must trigger code-creation directive AND write/apply generated file
      const targetPy = path.join(tempDir, "fib_calc.py");
      const chunks = [];
      await prov.provideLanguageModelChatResponse(
        {},
        [{ role: 1, content: "create a Python script fib_calc.py" }],
        {},
        { report: (p) => chunks.push(p.value) },
        null
      );

      assert.strictEqual(received.length, 1);
      assert.ok(received[0].messages[0].content.includes("explicit code or file creation request"));
      assert.ok(fs.existsSync(targetPy), "Explicit code request should materialize fib_calc.py via _tryInlineApply");
      assert.ok(fs.readFileSync(targetPy, "utf8").includes("def fib(n):"));
      ok("Q&A vs explicit code-creation gating distinguishes conversational follow-ups from explicit code edits");
    } finally {
      await srv.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  // 6. tryOllamaDirect fallback preserves multi-turn messages when /orchestrate server refuses connection
  {
    const closedPort = await getClosedEphemeralPort();
    const ollamaCalls = [];
    const { EventEmitter } = require("events");

    const httpWrapper = {
      ...http,
      request(opts, cb) {
        if (opts && Number(opts.port) === 11434) {
          const reqEmitter = new EventEmitter();
          let bodyBuf = "";
          reqEmitter.write = (chunk) => { bodyBuf += String(chunk); };
          reqEmitter.destroy = () => {};
          reqEmitter.end = () => {
            process.nextTick(() => {
              ollamaCalls.push({ method: opts.method, path: opts.path, body: bodyBuf });
              const resEmitter = new EventEmitter();
              resEmitter.statusCode = 200;
              cb(resEmitter);
              if (opts.path === "/api/ps") {
                resEmitter.emit("data", JSON.stringify({ models: [{ name: "qwen2.5:3b" }] }));
              } else if (opts.path === "/api/chat") {
                resEmitter.emit("data", JSON.stringify({ message: { content: "OLLAMA_MULTI_TURN_OK" } }));
              } else {
                resEmitter.emit("data", JSON.stringify({ models: [] }));
              }
              resEmitter.emit("end");
            });
          };
          return reqEmitter;
        }
        return http.request(opts, cb);
      },
    };

    const { prov } = loadRealModelFusionProvider({ port: closedPort, httpWrapper });
    const reply = await prov._sendOrchestrationRequest(
      "Second turn question",
      1,
      "multi_objective",
      "multi-model",
      1,
      false,
      false,
      false,
      false,
      true,
      "modelfusion-local",
      null,
      [
        { role: "user", content: "First turn" },
        { role: "assistant", content: "First answer" },
        { role: "user", content: "Second turn question" },
      ]
    );

    assert.strictEqual(reply, "OLLAMA_MULTI_TURN_OK");
    const chatCall = ollamaCalls.find((c) => c.path === "/api/chat");
    assert.ok(chatCall, "Fallback must POST /api/chat after /orchestrate connection failure");
    const chatPayload = JSON.parse(chatCall.body);
    assert.strictEqual(chatPayload.model, "qwen2.5:3b");
    assert.ok(Array.isArray(chatPayload.messages) && chatPayload.messages.length === 4);
    assert.strictEqual(chatPayload.messages[0].role, "system");
    assert.deepStrictEqual(chatPayload.messages.slice(1), [
      { role: "user", content: "First turn" },
      { role: "assistant", content: "First answer" },
      { role: "user", content: "Second turn question" },
    ]);
    ok("tryOllamaDirect fallback preserves structured multi-turn messages on /api/chat");
  }

  console.log(`ALL ${passed} COPILOT MULTI-TURN & BROWSER TESTS PASSED`);
}

runTests().catch((err) => {
  console.error("TEST FAILURE:", err && err.stack ? err.stack : err);
  process.exit(1);
});
