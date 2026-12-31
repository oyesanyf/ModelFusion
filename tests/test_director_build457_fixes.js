'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const {
  DirectorDaemon,
  parseSwarmJsonFromStdout,
  extractSwarmFindings,
} = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
const { createDirectorLogRouter } = require(path.join(REPO_ROOT, 'IDE', 'director_log_router.js'));
const bridge = require(path.join(REPO_ROOT, 'IDE', 'rfchunt_ide_bridge.js'));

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

async function main() {
  console.log('Running Build 457 Director Runtime Fixes Verification Suite...\n');

  await runTest('Fix 4: parseSwarmJsonFromStdout handles multi-line JSON with trailing stray scalars & extractSwarmFindings extracts clusters/ensemble/acdso', async () => {
    const noisyStdout = [
      '[RFCHunt] starting scan {ignored unclosed brace',
      '{',
      '  "status": "completed",',
      '  "clusters": [',
      '    {',
      '      "cluster_id": "CL-1",',
      '      "title": "SSRF via {untrusted} url",',
      '      "file_path": "src/proxy.ts",',
      '      "line": 42,',
      '      "severity": "HIGH",',
      '      "cwe_family": "CWE-918",',
      '      "ensemble_confidence": 0.91,',
      '      "engines": ["semgrep", "mantis"],',
      '      "disposition": "ENSEMBLE_CORROBORATED_STATIC",',
      '      "poc_verified": false',
      '    },',
      '    {',
      '      "cluster_id": "CL-NOISE",',
      '      "title": "Low confidence item",',
      '      "disposition": "LOW_CONFIDENCE_NOISE"',
      '    }',
      '  ]',
      '}',
      '42',
      '42',
      'true',
    ].join('\n');

    const parsed = parseSwarmJsonFromStdout(noisyStdout);
    assert.ok(parsed && parsed.status === 'completed', 'Must extract multi-line JSON despite trailing 42/42/true and stray {');
    const extracted = extractSwarmFindings(parsed);
    assert.strictEqual(extracted.length, 1, 'Must filter LOW_CONFIDENCE_NOISE and normalize cluster');
    assert.strictEqual(extracted[0].cluster_id, 'CL-1');
    assert.strictEqual(extracted[0].cwe, 'CWE-918');
    assert.strictEqual(extracted[0].confidence, 0.91);
    assert.deepStrictEqual(extracted[0].engines, ['semgrep', 'mantis']);

    const ensNested = extractSwarmFindings({
      ensemble: {
        clusters: [{ id: 'E1', title: 'Nested cluster', file: 'a.js', line: 9, severity: 'CRITICAL', cwe: 'CWE-78', confidence: 0.88 }],
      },
    });
    assert.strictEqual(ensNested.length, 1);
    assert.strictEqual(ensNested[0].id, 'E1');

    const acdsoFallback = extractSwarmFindings({
      acdso_stage2: {
        selected: [{ title: 'ACDSO item', file_path: 'b.py', line: 5, severity: 'HIGH' }],
      },
    });
    assert.strictEqual(acdsoFallback.length, 1);
    assert.strictEqual(acdsoFallback[0].title, 'ACDSO item');
  });

  await runTest('Fix 7: Stage 7 sinkKey collapses duplicate [SOURCE_TO_SINK_TAINT] entries at same file+line while keeping distinct CWEs/lines separate', async () => {
    const tmpDir = makeTempDir('b457-fix7-');
    const tmpRfc = path.join(tmpDir, 'rfc');
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'src', 'http-proxy.ts'), 'export function p() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'tools', 'provision_report.json'), JSON.stringify({ installed_count: 1, total: 1 }), 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'rfc_hunt_swarm.py'), 'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n', 'utf8');

    const verifierCalls = [];
    const mockBridge = {
      resolveRfcHuntRoot: () => tmpRfc,
      resolvePythonExecutable: () => process.execPath,
      validateHackerOneUrl: bridge.validateHackerOneUrl,
      validateProxyArg: bridge.validateProxyArg,
      parseDirectorStages: bridge.parseDirectorStages,
      getHunt247StatePaths: bridge.getHunt247StatePaths,
      getRfcHuntProvisionReport: () => ({ exists: true, summary: { installed_count: 1, total: 1 } }),
      checkHackerOneEnvLocalConfigured: () => ({ env_local_exists: true, username_configured: true, token_configured: true }),
      buildRfcHuntEnsembleArgs: (opts) => bridge.buildRfcHuntEnsembleArgs(opts),
      invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
        if (toolName === 'bb_run_fast_ooda') {
          return {
            status: 'completed',
            top_candidates: [
              { title: '[SOURCE_TO_SINK_TAINT] SSRF via req.url -> fetch', rule_id: 'taint-a-1', cwe: 'CWE-918', file_path: 'src/http-proxy.ts', line: 532, severity: 'HIGH' },
              { title: '[SOURCE_TO_SINK_TAINT] SSRF via req.target -> fetch', rule_id: 'taint-b-2', cwe: 'CWE-918', file_path: 'src/http-proxy.ts', line: 532, severity: 'HIGH' },
              { title: '[SOURCE_TO_SINK_TAINT] SSRF via req.host -> fetch', rule_id: 'taint-c-3', cwe: 'CWE-20', file_path: 'src/http-proxy.ts', line: 532, severity: 'HIGH' },
              { title: '[SOURCE_TO_SINK_TAINT] SSRF at different line', rule_id: 'taint-d-4', cwe: 'CWE-918', file_path: 'src/http-proxy.ts', line: 540, severity: 'HIGH' },
              { title: 'Path traversal at same line', rule_id: 'path-trav', cwe: 'CWE-22', file_path: 'src/http-proxy.ts', line: 532, severity: 'HIGH' },
            ],
          };
        }
        if (toolName === 'run_evidence_verifier') {
          verifierCalls.push(toolArgs.finding.rule_id);
          return { status: 'UNKNOWN', epistemic_status: 'UNKNOWN' };
        }
        if (toolName === 'bb_synthesize_and_stage_drafts') {
          return { status: 'completed', qa_passed_count: 0, staged_count: 0, filtered_noise_count: 0, staged_drafts: [] };
        }
        return { status: 'ok', findings: [] };
      },
    };

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      writeFiles: true,
      bridge: mockBridge,
    });
    try {
      const rep = await daemon.runOnce({
        target: tmpRfc,
        program: 'anthropic',
        stages: ['fast_ooda', 'qa_and_handoff'],
      });
      assert.strictEqual(rep.status, 'ok');
      // 3 [SOURCE_TO_SINK_TAINT] at 532 collapse to 1, plus line 540 taint, plus line 532 CWE-22 = 3 unique groups
      assert.strictEqual(verifierCalls.length, 3, `Expected 3 unique verifier calls, got ${verifierCalls.length}: ${JSON.stringify(verifierCalls)}`);
      const s7 = rep.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.strictEqual(s7.details.pre_staging_verification.sink_cache_hits, 2);
    } finally {
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('Fix 9: getDirectorStatus prefers newer director_latest.json over stale stateObj.last_report', async () => {
    const tmpDir = makeTempDir('b457-fix9-');
    const prevLocalAppData = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = tmpDir;
    try {
      const logDir = path.join(tmpDir, 'HugOS IDE', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      fs.writeFileSync(
        path.join(logDir, 'director_state.json'),
        JSON.stringify({
          loop_state: 'cycle_active',
          cycle_number: 11,
          last_report: {
            cycle_number: 8,
            finished_at: '2026-12-30T08:00:00Z',
            status: 'ok',
            target: 'old_target',
          },
        }),
        'utf8'
      );
      fs.writeFileSync(
        path.join(logDir, 'director_latest.json'),
        JSON.stringify({
          cycle_number: 10,
          finished_at: '2026-12-31T06:00:00Z',
          status: 'ok',
          target: 'newer_target',
        }),
        'utf8'
      );

      const st = bridge.getDirectorStatus({});
      assert.strictEqual(st.report.cycle_number, 10, 'getDirectorStatus must pick newer cycle 10 report');
      assert.strictEqual(st.report.target, 'newer_target');
      assert.strictEqual(st.state.last_report.cycle_number, 10);
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
      removeDirSafe(tmpDir);
    }
  });

  await runTest('Fix 2: Target selection rotates away from recently_audited_targets when all BBP repos audited & passes exclude_targets to replenish_hunt_queue', async () => {
    const tmpDir = makeTempDir('b457-fix2-');
    const tmpRfc = path.join(tmpDir, 'rfc');
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    const cacheDir = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache');
    const repoBbp = path.join(cacheDir, 'anthropics__sandbox-runtime');
    const repoOther = path.join(cacheDir, 'awslabs__mcp');
    fs.mkdirSync(repoBbp, { recursive: true });
    fs.mkdirSync(repoOther, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'tools', 'provision_report.json'), JSON.stringify({ installed_count: 1, total: 1 }), 'utf8');

    const repArgsSeen = [];
    const rotBridge = {
      resolveRfcHuntRoot: () => tmpRfc,
      resolvePythonExecutable: () => process.execPath,
      validateHackerOneUrl: bridge.validateHackerOneUrl,
      validateProxyArg: bridge.validateProxyArg,
      parseDirectorStages: bridge.parseDirectorStages,
      getHunt247StatePaths: bridge.getHunt247StatePaths,
      getRfcHuntProvisionReport: () => ({ exists: true, summary: { installed_count: 1, total: 1 } }),
      checkHackerOneEnvLocalConfigured: () => ({ env_local_exists: true, username_configured: true, token_configured: true }),
      buildRfcHuntEnsembleArgs: (opts) => bridge.buildRfcHuntEnsembleArgs(opts),
      invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
        if (toolName === 'bb_rank_programs') {
          return {
            ranked_programs: [
              { handle: 'anthropic', offers_bounties: true, is_vdp: false, roe_automated_prohibited: false },
              { handle: 'aws_vdp', offers_bounties: false, is_vdp: true, roe_automated_prohibited: false },
            ],
          };
        }
        if (toolName === 'replenish_hunt_queue') {
          repArgsSeen.push(toolArgs);
          return { status: 'ok', replenished_targets: [] };
        }
        return { status: 'ok' };
      },
    };

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      workspaceRoot: tmpDir,
      explicitTarget: false,
      includeVdp: false,
      writeFiles: true,
      bridge: rotBridge,
    });
    try {
      const r1 = await daemon.runOnce({ target: tmpDir, explicitTarget: false, stages: ['program_rank'] });
      assert.strictEqual(path.basename(r1.target), 'anthropics__sandbox-runtime', 'Cycle 1 prefers unaudited BBP');
      const r2 = await daemon.runOnce({ target: tmpDir, explicitTarget: false, stages: ['program_rank'] });
      assert.strictEqual(path.basename(r2.target), 'awslabs__mcp', 'Cycle 2 rotates to unaudited repo when all BBP repos audited');
      assert.ok(Array.isArray(repArgsSeen[1].exclude_targets) && repArgsSeen[1].exclude_targets.includes('anthropics__sandbox-runtime'));
    } finally {
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('Fix 8: runBridgeCliJsonAsync with quietStdoutLog avoids pretty-printed JSON spam in director.log', async () => {
    const tmpDir = makeTempDir('b457-fix8-');
    const tmpRfc = path.join(tmpDir, 'rfc');
    const logDir = path.join(tmpDir, 'logs');
    fs.mkdirSync(tmpRfc, { recursive: true });
    const fakeCli = path.join(tmpDir, 'fake_bridge.js');
    fs.writeFileSync(
      fakeCli,
      [
        'let s = "";',
        'process.stdin.on("data", (c) => s += c);',
        'process.stdin.on("end", () => {',
        '  const payload = { status: "ok", program_handle: "anthropic", schema_sha256: "abcdef1234567890", schema: { program_handle: "anthropic", big_lines: Array.from({length: 50}, (_, i) => "line_" + i) } };',
        '  process.stdout.write(JSON.stringify(payload, null, 2) + "\\n");',
        '});',
      ].join('\n'),
      'utf8'
    );

    const router = createDirectorLogRouter(null, { logDir, writeFiles: true });
    const prevRouter = bridge.getBridgeLogRouter();
    bridge.setBridgeLogRouter(router);
    try {
      const res = await bridge.buildOrLoadProgramScopeSchemaAsync({
        programHandle: 'anthropic',
        rfchuntRoot: tmpRfc,
        pythonExecutable: process.execPath,
        bridgeCliPath: fakeCli,
        reportsDir: path.join(tmpDir, 'reports'),
        dryRun: true,
        persist: false,
      });
      assert.strictEqual(res.program_handle, 'anthropic');
      router.flushAll();
      const logContent = fs.readFileSync(path.join(logDir, 'director.log'), 'utf8');
      assert.ok(logContent.includes('[program-schema-build] handle=anthropic'), 'Must log compact 1-line summary');
      assert.ok(!logContent.includes('"big_lines"'), 'Must NOT dump pretty-printed JSON lines into director.log');
      assert.ok(!logContent.includes('line_25'), 'Must NOT dump array lines into director.log');
    } finally {
      bridge.setBridgeLogRouter(prevRouter || null);
      router.dispose();
      removeDirSafe(tmpDir);
    }
  });

  console.log('\n======================================================================');
  console.log(`Build 457 Fixes Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
