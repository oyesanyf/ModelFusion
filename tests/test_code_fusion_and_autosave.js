'use strict';

/**
 * tests/test_code_fusion_and_autosave.js
 * Build 460 Zero-Mock Regression Suite for:
 *   1. Workspace-confined file writer & auto-save (resolveWorkspaceSafePath + applyWorkspaceEdits + VS Code WorkspaceEdit/doc.save)
 *   2. Self-correcting Loop-RL when targeted edit snippet is not found
 *   3. Multi-turn chat history extraction (ChatRequestTurn + ChatResponseTurn + plain arrays)
 *   4. Runtime free-RAM-aware Coding Fusion panel sizing & real loopback multi-model Ollama Fusion Arbiter
 *   5. Full 2-turn Antigravity natural-language conversation (Turn 1 clarifying questions -> Turn 2 build, save, verify)
 *   6. patch_rfchunt_ide.py standardized 4-agent UX (@code, @director, @agent, @help), --no-auto-launch, and node --check
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  OPENFROGNANO_MODEL_TAG,
  resolveWorkspaceSafePath,
  applyWorkspaceEdits,
  extractChatHistoryMessages,
  selectCodingFusionPanel,
  runMultiTurnCodingLoop,
} = require(path.join(REPO_ROOT, 'IDE', 'openfrognano_coding_loop.js'));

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

function startLoopbackFusionOllamaServer({ models, handler }) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' && req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: models.map((m) => ({ name: m })) }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/chat') {
        const parsed = JSON.parse(bodyStr || '{}');
        requests.push({ model: parsed.model, messages: parsed.messages });
        try {
          const reply = await handler(parsed, requests.length);
          if (reply && reply.statusCode && reply.statusCode >= 400) {
            res.writeHead(reply.statusCode, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: reply.error || 'Simulated server error' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            message: {
              role: 'assistant',
              content: typeof reply === 'string' ? reply : JSON.stringify(reply),
            },
          }));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err.message }));
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  console.log('Running Build 460 @code Coding Fusion, Auto-Save & Clarifying-Questions Suite...\n');

  await runTest('1. resolveWorkspaceSafePath enforces strict workspace confinement and rejects escapes/UNC/ADS/.git', async () => {
    const ws = makeTempDir('b460-safe-path-');
    try {
      const r1 = resolveWorkspaceSafePath(ws, 'src/app.js');
      assert.strictEqual(r1.relPath, 'src/app.js');
      assert.strictEqual(r1.absPath, path.resolve(ws, 'src', 'app.js'));

      const r2 = resolveWorkspaceSafePath(ws, path.join(ws, 'nested', 'util.ts'));
      assert.strictEqual(r2.relPath, 'nested/util.ts');

      const outsideAbs = path.resolve(ws, '..', 'outside_escape.js');
      const badPaths = [
        '',
        '   ',
        '.',
        '../escape.js',
        '..\\escape.js',
        'src/../../escape.js',
        outsideAbs,
        '%2e%2e/escape.js',
        'src%2fapp.js',
        'src%5capp.js',
        'src%00app.js',
        '\\\\evil-server\\share\\payload.js',
        '//evil-server/share/payload.js',
        'file.txt:hidden_stream',
        path.join(ws, 'file.txt:ads'),
        '.git/config',
        '.git\\hooks\\pre-commit',
        'sub/.git/config',
        'bad\x00file.js',
      ];
      for (const bad of badPaths) {
        assert.throws(
          () => resolveWorkspaceSafePath(ws, bad),
          `Must reject unsafe path: ${JSON.stringify(bad)}`
        );
      }
    } finally {
      removeDirSafe(ws);
    }
  });

  await runTest('2. applyWorkspaceEdits creates, targeted-replaces, line-range-replaces, supports dryRun & VS Code WorkspaceEdit+save', async () => {
    const ws = makeTempDir('b460-edits-');
    try {
      // Create new file
      const createRes = await applyWorkspaceEdits(
        [{ file: 'src/math.js', content: 'const a = 1;\nconst b = 2;\nconst c = 3;\n' }],
        ws
      );
      assert.strictEqual(createRes.errors.length, 0);
      assert.strictEqual(createRes.savedFiles.length, 1);
      assert.strictEqual(createRes.savedFiles[0].action, 'created');
      assert.strictEqual(
        fs.readFileSync(path.join(ws, 'src', 'math.js'), 'utf8'),
        'const a = 1;\nconst b = 2;\nconst c = 3;\n'
      );

      // Targeted replace (preserving literal $1/$& characters)
      const targetRes = await applyWorkspaceEdits(
        [{ file: 'src/math.js', target: 'const b = 2;', replacement: 'const b = 20; // $1 $$' }],
        ws
      );
      assert.strictEqual(targetRes.errors.length, 0);
      assert.strictEqual(targetRes.savedFiles[0].action, 'updated');
      assert.ok(fs.readFileSync(path.join(ws, 'src', 'math.js'), 'utf8').includes('const b = 20; // $1 $$'));

      // Line-range replace
      const lineRes = await applyWorkspaceEdits(
        [{ file: 'src/math.js', startLine: 3, endLine: 3, replacement: 'const c = 300;' }],
        ws
      );
      assert.strictEqual(lineRes.errors.length, 0);
      assert.strictEqual(
        fs.readFileSync(path.join(ws, 'src', 'math.js'), 'utf8'),
        'const a = 1;\nconst b = 20; // $1 $$\nconst c = 300;\n'
      );

      // Dry-run does not modify disk
      const dryRes = await applyWorkspaceEdits(
        [{ file: 'src/dry.js', content: 'console.log("never");' }],
        ws,
        { dryRun: true }
      );
      assert.strictEqual(dryRes.dryRun, true);
      assert.strictEqual(dryRes.savedFiles[0].action, 'would_create');
      assert.strictEqual(fs.existsSync(path.join(ws, 'src', 'dry.js')), false);

      // Missing target snippet returns error without corrupting file
      const beforeFail = fs.readFileSync(path.join(ws, 'src', 'math.js'), 'utf8');
      const missRes = await applyWorkspaceEdits(
        [{ file: 'src/math.js', target: 'DOES_NOT_EXIST', replacement: 'X' }],
        ws
      );
      assert.strictEqual(missRes.errors.length, 1);
      assert.ok(missRes.errors[0].error.includes('Target snippet not found'));
      assert.strictEqual(fs.readFileSync(path.join(ws, 'src', 'math.js'), 'utf8'), beforeFail);

      // VS Code WorkspaceEdit + doc.save() integration
      let wsEditCalled = false;
      let docSaveCalled = false;
      const mathAbs = path.join(ws, 'src', 'math.js');
      const fakeVscode = {
        Uri: { file: (p) => ({ fsPath: p }) },
        Range: class Range {
          constructor(sl, sc, el, ec) { this.sl = sl; this.sc = sc; this.el = el; this.ec = ec; }
        },
        WorkspaceEdit: class WorkspaceEdit {
          replace(uri, range, text) { this.uri = uri; this.range = range; this.text = text; }
        },
        workspace: {
          openTextDocument: async (uri) => {
            const cur = fs.readFileSync(uri.fsPath, 'utf8');
            const lines = cur.split(/\r?\n/);
            return {
              lineCount: lines.length,
              lineAt: (idx) => ({ text: lines[idx] || '' }),
              save: async () => { docSaveCalled = true; return true; },
            };
          },
          applyEdit: async (edit) => {
            wsEditCalled = true;
            fs.writeFileSync(edit.uri.fsPath, edit.text, 'utf8');
            return true;
          },
        },
      };
      const vsRes = await applyWorkspaceEdits(
        [{ file: 'src/math.js', content: 'exports.v = 42;\n' }],
        ws,
        { vscodeApi: fakeVscode }
      );
      assert.strictEqual(vsRes.errors.length, 0);
      assert.strictEqual(wsEditCalled, true);
      assert.strictEqual(docSaveCalled, true);
      assert.strictEqual(fs.readFileSync(mathAbs, 'utf8'), 'exports.v = 42;\n');
    } finally {
      removeDirSafe(ws);
    }
  });

  await runTest('3. Loop-RL feeds target-snippet edit error into Turn 2 so model self-corrects and saves on disk', async () => {
    const ws = makeTempDir('b460-loop-edit-retry-');
    const targetFile = path.join(ws, 'calc.js');
    fs.writeFileSync(targetFile, 'exports.mul = (a, b) => a + b;\n', 'utf8');

    const srv = await startLoopbackFusionOllamaServer({
      models: [OPENFROGNANO_MODEL_TAG],
      handler: (req, callIdx) => {
        if (callIdx === 1) {
          return {
            plan: 'Try targeted replace with wrong snippet',
            edits: [{ file: 'calc.js', target: 'exports.multiply = (a, b) => a + b;', replacement: 'exports.mul = (a, b) => a * b;' }],
            testCommand: null,
            summary: 'Attempt 1',
            finalAnswer: 'Attempt 1',
          };
        }
        const sawEditError = req.messages.some(
          (m) => m.role === 'user' && m.content.includes('Target snippet not found in file')
        );
        assert.strictEqual(sawEditError, true, 'Turn 2 must receive exact edit failure from Turn 1');
        return {
          plan: 'Use exact snippet exports.mul',
          edits: [{ file: 'calc.js', target: 'exports.mul = (a, b) => a + b;', replacement: 'exports.mul = (a, b) => a * b;' }],
          testCommand: 'node -e "process.exit(require(\'./calc.js\').mul(3,4)===12?0:1)"',
          summary: 'Fixed exports.mul',
          finalAnswer: 'Updated calc.js and verified 3 * 4 === 12.',
        };
      },
    });
    try {
      const res = await runMultiTurnCodingLoop({
        prompt: 'Fix mul(a, b) in calc.js',
        workspaceRoot: ws,
        ollamaBaseUrl: srv.baseUrl,
        writeFiles: true,
        maxTurns: 3,
        runLeanGateFn: async () => ({ passed: true, gate: 'leangate_static_hygiene' }),
      });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.totalTurns, 2);
      assert.strictEqual(res.savedFiles.length, 1);
      assert.strictEqual(fs.readFileSync(targetFile, 'utf8'), 'exports.mul = (a, b) => a * b;\n');
    } finally {
      await srv.close();
      removeDirSafe(ws);
    }
  });

  await runTest('4. extractChatHistoryMessages normalizes VS Code ChatRequestTurn/ChatResponseTurn & plain arrays', async () => {
    const vsContext = {
      history: [
        { prompt: 'First question' },
        { response: [{ value: 'First answer part 1' }, { value: { value: 'First answer part 2' } }] },
        { role: 'user', content: 'Follow-up question' },
        { role: 'assistant', content: 'Follow-up answer' },
      ],
    };
    const extracted = extractChatHistoryMessages(vsContext);
    assert.deepStrictEqual(extracted, [
      { role: 'user', content: 'First question' },
      { role: 'assistant', content: 'First answer part 1\nFirst answer part 2' },
      { role: 'user', content: 'Follow-up question' },
      { role: 'assistant', content: 'Follow-up answer' },
    ]);

    const longHistory = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 === 0 ? 'user' : 'assistant',
      content: `msg-${i}-` + 'x'.repeat(5000),
    }));
    const capped = extractChatHistoryMessages(longHistory, 2);
    assert.strictEqual(capped.length, 4, 'Must cap to maxTurns * 2');
    assert.strictEqual(capped[0].content.length, 4000, 'Each message capped at 4000 chars');
    assert.ok(capped[3].content.startsWith('msg-19-'));
  });

  await runTest('5. selectCodingFusionPanel enforces runtime freeRamGb tiers and excludes vision/embedding models', async () => {
    const installed = [
      OPENFROGNANO_MODEL_TAG,
      'qwen2.5:32b',
      'qwen2.5:14b',
      'qwen2.5:7b',
      'qwen2.5:3b',
      'flint:latest',
      'moondream:latest',
      'nomic-embed-text:latest',
    ];

    const panel16 = selectCodingFusionPanel(installed, { freeRamGb: 16, maxSpecialists: 3 });
    assert.strictEqual(panel16[0], OPENFROGNANO_MODEL_TAG);
    assert.ok(panel16.includes('flint:latest'));
    assert.ok(panel16.includes('qwen2.5:7b'));
    assert.ok(!panel16.includes('qwen2.5:32b'));
    assert.ok(!panel16.includes('qwen2.5:14b'));
    assert.ok(!panel16.includes('moondream:latest'));
    assert.ok(!panel16.includes('nomic-embed-text:latest'));

    const panel8 = selectCodingFusionPanel(installed, { freeRamGb: 8, maxSpecialists: 3 });
    assert.strictEqual(panel8[0], OPENFROGNANO_MODEL_TAG);
    assert.ok(panel8.includes('flint:latest'));
    assert.ok(panel8.includes('qwen2.5:3b'));
    assert.ok(!panel8.includes('qwen2.5:7b'));
    assert.ok(!panel8.includes('qwen2.5:14b'));

    const panel4 = selectCodingFusionPanel([...installed, 'qwen2.5:1.5b'], { freeRamGb: 4, maxSpecialists: 3 });
    assert.deepStrictEqual(panel4, [OPENFROGNANO_MODEL_TAG, 'qwen2.5:1.5b']);
  });

  await runTest('6. Full 2-Turn Antigravity Natural-Language Conversation: Coding Fusion asks clarifying questions (Turn 1), then builds, saves & verifies (Turn 2)', async () => {
    const ws = makeTempDir('b460-antigravity-2turn-');
    const seenModelsChat1 = [];
    const seenModelsChat2 = [];
    let chatTurnPhase = 1;

    const srv = await startLoopbackFusionOllamaServer({
      models: [OPENFROGNANO_MODEL_TAG, 'flint:latest', 'qwen2.5:7b', 'moondream:latest'],
      handler: (req) => {
        const isArbiter = req.messages.some((m) => m.role === 'system' && m.content.includes('Coding Fusion Arbiter'));
        if (chatTurnPhase === 1) {
          seenModelsChat1.push(req.model);
          if (isArbiter) {
            return {
              needsClarification: true,
              questions: [
                'Which runtime/framework would you like (e.g., Node.js HTTP, Express, or Python FastAPI)?',
                'Which port and file path should I save the server to?',
              ],
              plan: 'Gather runtime and file location preferences before generating server code.',
              edits: [],
              testCommand: null,
              summary: 'Ready to build your API server once preferences are confirmed.',
              finalAnswer: "I'd love to build that API server for you! Before I write any files, could you confirm two quick details?",
            };
          }
          return {
            needsClarification: true,
            questions: ['Which runtime and file path should I use?'],
            plan: 'Clarify runtime',
            edits: [],
            testCommand: null,
            summary: 'Clarifying',
            finalAnswer: 'Need runtime details.',
          };
        }

        // Chat Turn 2
        seenModelsChat2.push(req.model);
        if (isArbiter) {
          return {
            needsClarification: false,
            questions: [],
            plan: 'Create server.js with Node.js http on port 3000 and verify syntax + module load',
            edits: [
              {
                file: 'server.js',
                content: "const http = require('http');\nconst server = http.createServer((req, res) => {\n  res.writeHead(200, { 'Content-Type': 'application/json' });\n  res.end(JSON.stringify({ ok: true }));\n});\nif (require.main === module) server.listen(3000, '127.0.0.1');\nmodule.exports = server;\n",
              },
            ],
            testCommand: 'node --check server.js',
            summary: 'Created and verified server.js on port 3000.',
            finalAnswer: 'I built your Node.js HTTP API server in `server.js` configured for port `3000` and verified it passes syntax and LeanGate checks.',
          };
        }
        return {
          needsClarification: false,
          questions: [],
          plan: `Proposal from ${req.model}`,
          edits: [{ file: 'server.js', content: '// draft' }],
          testCommand: 'node --check server.js',
          summary: `Draft from ${req.model}`,
          finalAnswer: `Draft from ${req.model}`,
        };
      },
    });

    try {
      // --- Chat Turn 1: vague prompt -> Coding Fusion asks clarifying questions without writing files ---
      const res1 = await runMultiTurnCodingLoop({
        prompt: 'build me an API server',
        workspaceRoot: ws,
        ollamaBaseUrl: srv.baseUrl,
        writeFiles: true,
        useFusion: true,
        freeRamGb: 16,
      });

      assert.strictEqual(res1.ok, true);
      assert.strictEqual(res1.needsClarification, true);
      assert.strictEqual(res1.questions.length, 2);
      assert.strictEqual(res1.savedFiles.length, 0);
      assert.strictEqual(res1.fusion.used, true);
      assert.strictEqual(fs.existsSync(path.join(ws, 'server.js')), false, 'Turn 1 clarification must NOT write files');
      assert.ok(res1.markdown.includes('1. Which runtime/framework'));
      assert.ok(res1.markdown.includes('2. Which port and file path'));
      assert.strictEqual(seenModelsChat1.filter((m) => m === 'flint:latest').length, 1);
      assert.strictEqual(seenModelsChat1.filter((m) => m === 'qwen2.5:7b').length, 1);
      assert.strictEqual(seenModelsChat1.filter((m) => m === OPENFROGNANO_MODEL_TAG).length, 2, 'Primary + Arbiter');

      // --- Chat Turn 2: user answers in natural language with VS Code-shaped conversationHistory ---
      chatTurnPhase = 2;
      const vsContextTurn2 = {
        history: [
          { prompt: 'build me an API server' },
          { response: [{ value: { value: res1.markdown } }] },
        ],
      };
      const res2 = await runMultiTurnCodingLoop({
        prompt: 'Use Node.js HTTP on port 3000 and save to server.js',
        workspaceRoot: ws,
        conversationHistory: vsContextTurn2,
        ollamaBaseUrl: srv.baseUrl,
        writeFiles: true,
        useFusion: true,
        freeRamGb: 16,
      });

      assert.strictEqual(res2.ok, true);
      assert.strictEqual(res2.verified, true);
      assert.strictEqual(res2.needsClarification, false);
      assert.strictEqual(res2.fusion.used, true);
      assert.strictEqual(res2.savedFiles.length, 1);
      assert.strictEqual(res2.savedFiles[0].file, 'server.js');
      assert.ok(res2.historyTurnsUsed >= 2, `Expected historyTurnsUsed >= 2, got ${res2.historyTurnsUsed}`);
      assert.strictEqual(res2.leangate.passed, true);
      assert.ok(fs.existsSync(path.join(ws, 'server.js')), 'server.js must be saved on disk');
      assert.ok(fs.readFileSync(path.join(ws, 'server.js'), 'utf8').includes('server.listen(3000'));
      assert.ok(res2.markdown.includes('server.js'));

      // Verify Ollama /api/chat received prior Q&A in chronological order
      const turn2Req = srv.requests.find((r) => r.model === 'flint:latest' && r.messages.some((m) => m.content.includes('port 3000')));
      assert.ok(turn2Req, 'flint:latest must receive Turn 2 user request');
      const roles = turn2Req.messages.map((m) => m.role);
      assert.deepStrictEqual(roles, ['system', 'user', 'assistant', 'user']);
      assert.ok(turn2Req.messages[1].content.includes('build me an API server'));
      assert.ok(turn2Req.messages[2].content.includes('Which runtime/framework'));
    } finally {
      await srv.close();
      removeDirSafe(ws);
    }
  });

  await runTest('7. Coding Fusion gracefully falls back when 2 of 3 specialists fail HTTP 500', async () => {
    const ws = makeTempDir('b460-fusion-fallback-');
    const srv = await startLoopbackFusionOllamaServer({
      models: [OPENFROGNANO_MODEL_TAG, 'flint:latest', 'qwen2.5:7b'],
      handler: (req) => {
        if (req.model === 'flint:latest' || req.model === 'qwen2.5:7b') {
          return { statusCode: 500, error: `${req.model} overloaded` };
        }
        return {
          needsClarification: false,
          questions: [],
          plan: 'Single survivor writes ok.js',
          edits: [{ file: 'ok.js', content: 'module.exports = { ok: true };\n' }],
          testCommand: 'node --check ok.js',
          summary: 'Saved ok.js via survivor',
          finalAnswer: 'Saved ok.js cleanly.',
        };
      },
    });
    try {
      const res = await runMultiTurnCodingLoop({
        prompt: 'Create ok.js exporting { ok: true }',
        workspaceRoot: ws,
        ollamaBaseUrl: srv.baseUrl,
        writeFiles: true,
        useFusion: true,
        freeRamGb: 16,
      });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.fusion.used, false, 'Only 1 specialist survived -> single-model fallback');
      assert.deepStrictEqual(res.fusion.specialistsResponded, [OPENFROGNANO_MODEL_TAG]);
      assert.strictEqual(res.savedFiles.length, 1);
      assert.strictEqual(fs.readFileSync(path.join(ws, 'ok.js'), 'utf8'), 'module.exports = { ok: true };\n');
    } finally {
      await srv.close();
      removeDirSafe(ws);
    }
  });

  await runTest('8. patch_rfchunt_ide.py enforces 4-agent UX (@code, @director, @agent, @help), --no-auto-launch default true, and passes node --check idempotently', async () => {
    const tmpDir = makeTempDir('b460-patcher-');
    const pyExe = fs.existsSync('C:\\Python314\\python.exe') ? 'C:\\Python314\\python.exe' : 'python';
    try {
      const pkgPath = path.join(tmpDir, 'package.json');
      fs.writeFileSync(pkgPath, JSON.stringify({
        name: 'copilot-chat',
        contributes: {
          chatParticipants: [
            {
              id: 'github.copilot.editsAgent',
              name: 'agent',
              commands: [
                { name: 'computer-use', description: 'Computer Use' },
                { name: 'hackerone', description: 'Legacy duplicate' },
                { name: 'rfchunt', description: 'Legacy duplicate' },
                { name: 'code', description: 'Legacy duplicate' },
              ],
            },
            { id: 'hugos.rfchunt', name: 'rfchunt', commands: [] },
            { id: 'hugos.raptor', name: 'raptor', commands: [] },
            { id: 'hugos.formal', name: 'formal', commands: [] },
          ],
        },
      }), 'utf8');

      const minimalExt = [
        'function activate(vscode90) {',
        '  const provider = { provideMcpServerDefinitions: () => [] };',
        '  vscode90.lm.registerMcpServerDefinitionProvider("modelfusion", provider);',
        '}',
      ].join('\n');

      const pyScript = `
import json, sys
from pathlib import Path
sys.path.insert(0, ${JSON.stringify(path.join(REPO_ROOT, 'IDE'))})
import patch_rfchunt_ide as p

pkg_p = Path(${JSON.stringify(pkgPath)})
c1 = p.patch_copilot_package_json(pkg_p)
c2 = p.patch_copilot_package_json(pkg_p)
pkg = json.loads(pkg_p.read_text(encoding='utf-8'))
ids = [x['id'] for x in pkg['contributes']['chatParticipants']]
by_id = {x['id']: [c['name'] for c in x.get('commands', [])] for x in pkg['contributes']['chatParticipants']}

ext1, ch1 = p._inject_rfchunt_chat_participants(${JSON.stringify(minimalExt)})
ext2, ch2 = p._inject_rfchunt_chat_participants(ext1)
ext_file = Path(${JSON.stringify(path.join(tmpDir, 'extension.js'))})
ext_file.write_text(ext1, encoding='utf-8')
syntax_ok = p.validate_js_syntax(ext_file)

print(json.dumps({
  'c1': c1, 'c2': c2, 'ids': ids, 'by_id': by_id,
  'ch1': ch1, 'ch2': ch2, 'syntax_ok': syntax_ok, 'same': ext1 == ext2,
  'has_code': 'createChatParticipant("hugos.code"' in ext1,
  'has_followup': 'followupProvider' in ext1,
  'has_write': 'writeFiles: _writeFilesCode' in ext1,
  'has_history': 'conversationHistory: _context' in ext1,
  'has_fusion': 'useFusion: _useFusionCode' in ext1,
  'has_evolve': '_evolveModeCode' in ext1,
  'has_no_auto_launch': r'autoLaunchBrowser: /--no-auto-launch(?:-browser)?\\b/i.test(prompt) ? false : true' in ext1,
  'has_dir_scope': 'dirSub === "scope"' in ext1,
  'has_dir_raptor': 'dirSub === "raptor"' in ext1,
  'has_dir_formal': 'dirSub === "formal"' in ext1,
}))
`;
      const runRes = spawnSync(pyExe, ['-c', pyScript], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 20000,
      });
      assert.strictEqual(runRes.status, 0, `Patcher script failed: ${runRes.stderr}`);
      const out = JSON.parse(runRes.stdout.trim());
      assert.strictEqual(out.c1, true);
      assert.strictEqual(out.c2, false);
      assert.deepStrictEqual(out.ids, ['github.copilot.editsAgent', 'hugos.code', 'hugos.director', 'hugos.help']);
      assert.deepStrictEqual(out.by_id['github.copilot.editsAgent'], ['computer-use']);
      assert.deepStrictEqual(out.by_id['hugos.code'], ['fusion', 'evolve', 'fix', 'test', 'review']);
      assert.deepStrictEqual(out.by_id['hugos.director'], ['start', 'run', 'pause', 'resume', 'stop', 'status', 'plan', 'sync-drafts', 'scope', 'raptor', 'formal']);
      assert.deepStrictEqual(out.by_id['hugos.help'], ['all', 'code', 'director', 'agent', 'cli', 'shortcuts']);
      assert.strictEqual(out.ch1, true);
      assert.strictEqual(out.ch2, false);
      assert.strictEqual(out.same, true);
      assert.strictEqual(out.syntax_ok, true);
      assert.strictEqual(out.has_code, true);
      assert.strictEqual(out.has_followup, true);
      assert.strictEqual(out.has_write, true);
      assert.strictEqual(out.has_history, true);
      assert.strictEqual(out.has_fusion, true);
      assert.strictEqual(out.has_evolve, true);
      assert.strictEqual(out.has_no_auto_launch, true);
      assert.strictEqual(out.has_dir_scope, true);
      assert.strictEqual(out.has_dir_raptor, true);
      assert.strictEqual(out.has_dir_formal, true);
    } finally {
      removeDirSafe(tmpDir);
    }
  });

  console.log('\n======================================================================');
  console.log(`Build 460 @code Coding Fusion & Auto-Save Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
