'use strict';

/**
 * IDE/tests/test_openfrognano_coding_loop.js
 * Unit & integration verification for OpenFrogNano-4B Loop-RL coding loop,
 * auto-pull completion gating, shell-safety rejection, and mandatory LeanGate verification.
 */

const assert = require('assert');
const http = require('http');
const path = require('path');

const {
  OPENFROGNANO_MODEL_TAG,
  normalizeLoopbackOllamaUrl,
  isOpenFrogNanoTag,
  ensureOpenFrogNanoInstalled,
  parseTestCommandArgv,
  parseModelTurnResponse,
  inspectEditsForHygiene,
  runMultiTurnCodingLoop,
} = require('../openfrognano_coding_loop');

function startLocalMockOllamaServer({ initiallyInstalled = false, failFirstTurn = true } = {}) {
  let installed = initiallyInstalled;
  let pullCalled = false;
  let pullCompleted = false;
  let chatTurns = 0;
  const chatRequests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'GET' && req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: installed ? [{ name: OPENFROGNANO_MODEL_TAG }] : [{ name: 'qwen2.5:7b' }],
          })
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/api/pull') {
        pullCalled = true;
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(JSON.stringify({ status: 'pulling manifest' }) + '\n');
        setTimeout(() => {
          res.write(JSON.stringify({ status: 'downloading', completed: 50, total: 100 }) + '\n');
          setTimeout(() => {
            installed = true;
            pullCompleted = true;
            res.write(JSON.stringify({ status: 'success', completed: 100, total: 100 }) + '\n');
            res.end();
          }, 20);
        }, 20);
        return;
      }

      if (req.method === 'POST' && req.url === '/api/chat') {
        chatTurns += 1;
        const parsed = JSON.parse(bodyStr || '{}');
        chatRequests.push(parsed);
        assert.strictEqual(
          installed,
          true,
          'Chat must NOT execute before OpenFrogNano-4B pull finishes!'
        );
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (failFirstTurn && chatTurns === 1) {
          res.end(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  plan: 'Initial attempt at fix',
                  edits: [{ file: 'src/math.js', content: 'exports.add = (a, b) => a - b;' }],
                  testCommand: 'node --version',
                  summary: 'Attempt 1',
                  finalAnswer: 'Initial attempt',
                }),
              },
            })
          );
        } else {
          res.end(
            JSON.stringify({
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  plan: 'Fixed add implementation after stderr feedback',
                  edits: [{ file: 'src/math.js', content: 'exports.add = (a, b) => a + b;' }],
                  testCommand: 'node --version',
                  summary: 'Verified add(a, b) fix',
                  finalAnswer: 'Fixed add(a, b) and passed tests.',
                }),
              },
            })
          );
        }
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        getState: () => ({ installed, pullCalled, pullCompleted, chatTurns, chatRequests }),
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

async function runTests() {
  // 1. Constants and loopback SSRF guard
  assert.strictEqual(OPENFROGNANO_MODEL_TAG, 'hf.co/bartowski/Tiiny_OpenFrogNano-4B-GGUF:Q4_K_M');
  assert.strictEqual(normalizeLoopbackOllamaUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.throws(() => normalizeLoopbackOllamaUrl('http://169.254.169.254:11434'), /SSRF Guard/);
  assert.strictEqual(isOpenFrogNanoTag(OPENFROGNANO_MODEL_TAG), true);
  assert.strictEqual(isOpenFrogNanoTag('qwen2.5:7b'), false);

  // 2. Shell metacharacter & allowlist guard
  assert.deepStrictEqual(parseTestCommandArgv('cargo test --release'), ['cargo', 'test', '--release']);
  assert.throws(() => parseTestCommandArgv('node -v && whoami'), /Unsafe shell metacharacter/);
  assert.throws(() => parseTestCommandArgv('powershell -Command ls'), /not in OpenFrogNano-RL allowlist/);

  // 3. Hygiene check catches unsafe patterns
  const badIssues = inspectEditsForHygiene([{ file: 'a.py', content: 'subprocess.run("ls", shell=True)' }]);
  assert.strictEqual(badIssues.length, 1);
  assert.strictEqual(badIssues[0].rule, 'shell_true_spawn');
  assert.strictEqual(inspectEditsForHygiene([{ file: 'a.py', content: 'def ok(): return 1' }]).length, 0);

  // 4. JSON turn parsing
  const parsedTurn = parseModelTurnResponse('```json\n{"plan":"p","edits":[],"testCommand":"node -v","summary":"s","finalAnswer":"done"}\n```');
  assert.strictEqual(parsedTurn.plan, 'p');
  assert.strictEqual(parsedTurn.finalAnswer, 'done');

  // 5. Full multi-turn Loop-RL + auto-pull wait + stderr feedback + LeanGate gate
  const srv = await startLocalMockOllamaServer({ initiallyInstalled: false, failFirstTurn: true });
  try {
    const progressEvents = [];
    let commandCalls = 0;
    let leangateCalls = 0;
    let seenStderrInTurn2 = false;

    const result = await runMultiTurnCodingLoop({
      prompt: 'Fix add(a, b) in src/math.js',
      workspaceRoot: path.resolve(__dirname, '..', '..'),
      activeFile: 'src/math.js',
      diagnostics: [{ line: 1, message: 'Expected a + b' }],
      maxTurns: 4,
      ollamaBaseUrl: srv.baseUrl,
      onTurnProgress: (ev) => progressEvents.push(ev),
      runCommandFn: async (cmd) => {
        commandCalls += 1;
        assert.strictEqual(cmd, 'node --version');
        if (commandCalls === 1) {
          return { exitCode: 1, stdout: '', stderr: 'AssertionError: expected 5 got -1' };
        }
        return { exitCode: 0, stdout: 'All tests passed', stderr: '' };
      },
      runLeanGateFn: async (ctx) => {
        leangateCalls += 1;
        assert.deepStrictEqual(ctx.targetFiles, ['src/math.js']);
        return { passed: true, gate: 'leangate_check_hygiene', details: '0 hygiene issues' };
      },
    });

    const st = srv.getState();
    assert.strictEqual(st.pullCalled, true, 'Missing model must trigger /api/pull');
    assert.strictEqual(st.pullCompleted, true, 'Must wait for pull completion');
    assert.strictEqual(st.chatTurns, 2, 'Should retry after Turn 1 failure and pass on Turn 2');
    seenStderrInTurn2 = st.chatRequests[1].messages.some(
      (m) => m.role === 'user' && m.content.includes('AssertionError: expected 5 got -1')
    );
    assert.strictEqual(seenStderrInTurn2, true, 'Turn 2 must receive Turn 1 stderr');
    assert.strictEqual(leangateCalls, 1, 'LeanGate verification must run on every task');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.verified, true);
    assert.strictEqual(result.pulled, true);
    assert.strictEqual(result.totalTurns, 2);
    assert.strictEqual(result.leangate.passed, true);
    assert.ok(progressEvents.some((e) => e.phase === 'model_pull' && e.status === 'success'));
    assert.ok(progressEvents.some((e) => e.phase === 'leangate_verify'));

    // 6. When already installed, ensureOpenFrogNanoInstalled skips pull
    const ensure2 = await ensureOpenFrogNanoInstalled(srv.baseUrl);
    assert.strictEqual(ensure2.installed, true);
    assert.strictEqual(ensure2.pulled, false);

    // 7. LeanGate failure must fail final verification even if tests passed
    const failLg = await runMultiTurnCodingLoop({
      prompt: 'Simple edit',
      workspaceRoot: path.resolve(__dirname, '..', '..'),
      maxTurns: 2,
      ollamaBaseUrl: srv.baseUrl,
      runCommandFn: async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }),
      runLeanGateFn: async () => ({ passed: false, gate: 'leangate_security_scan', details: 'Blocked unsafe block' }),
    });
    assert.strictEqual(failLg.ok, false);
    assert.strictEqual(failLg.verified, false);
    assert.strictEqual(failLg.leangate.passed, false);

    console.log('✅ All OpenFrogNano-4B Multi-Turn Loop-RL & LeanGate tests passed!');
  } finally {
    await srv.close();
  }
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
