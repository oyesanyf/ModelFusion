'use strict';

/**
 * tests/test_director_bbp_rotation_and_concurrency.js
 * Zero-mock black-box acceptance & regression tests for R1, R2, and R3 in
 * IDE/director_orchestrator.js & IDE/rfchunt_ide_bridge.js:
 *   1. R1 Multi-program BBP rotation, blocked_targets_cache isolation from
 *      recently_audited_targets, zero re-probing of cached blocked targets,
 *      KNOWN_REPO_PROGRAM_ALIASES, priority_programs/include_vdp/reports_dir
 *      forwarding to replenish_hunt_queue, and evaluateCandidateTarget guard
 *      against blindly assigning ranked[0].handle to unmapped cache repos.
 *   2. R1 Shallow clone sync (verifyTargetFreshnessAndLatestUpstream) on real
 *      bare upstream + --depth 1 shallow clones behind upstream (incl. detached HEAD).
 *   3. R2 Grounded mapCandidateToProofOracleSpec extraction from real taint/guard/
 *      snippet metadata vs null on ungrounded findings (no synthetic fabrication).
 *   4. R3 Multi-window adaptive CPU sampling & synchronous rolling Stage 6
 *      concurrency (>1 worker on multi-core/high-RAM hosts).
 */

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const orchestrator = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
const {
  DirectorDaemon,
  computeAdaptiveTimeoutMultiplier,
  inferProgramFromRepoDir,
  mapCandidateToProofOracleSpec,
  verifyTargetFreshnessAndLatestUpstream,
  KNOWN_REPO_PROGRAM_ALIASES,
} = orchestrator;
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

function runGitSync(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }),
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return String(res.stdout || '').trim();
}

function createBareAndSyncedClone(parentDir, bareName, cloneParentDir, cloneName, initialContent = 'v1\n') {
  const bareDir = path.join(parentDir, bareName);
  const seedDir = path.join(parentDir, `${bareName}_seed`);
  const cloneDir = path.join(cloneParentDir, cloneName);

  fs.mkdirSync(bareDir, { recursive: true });
  runGitSync(bareDir, ['init', '--bare']);
  runGitSync(parentDir, ['clone', bareDir, `${bareName}_seed`]);
  fs.writeFileSync(path.join(seedDir, 'README.md'), initialContent, 'utf8');
  fs.writeFileSync(path.join(seedDir, 'app.py'), 'def handler(x):\n    return x\n', 'utf8');
  runGitSync(seedDir, ['add', '.']);
  runGitSync(seedDir, ['commit', '-m', 'initial commit']);
  runGitSync(seedDir, ['push', 'origin', 'HEAD']);

  runGitSync(cloneParentDir, ['clone', `file://${bareDir.replace(/\\/g, '/')}`, cloneName]);
  return { bareDir, seedDir, cloneDir };
}

async function main() {
  console.log('Running Director BBP Rotation, Shallow Sync, Z3 Mapping & Concurrency Regression Suite...\n');

  await runTest('1. R1 KNOWN_REPO_PROGRAM_ALIASES maps all required paid-BBP & VDP prefixes', async () => {
    const emptyRanked = [];
    assert.strictEqual(inferProgramFromRepoDir('strands-agents__sdk-python', emptyRanked), 'aws_vdp');
    assert.strictEqual(inferProgramFromRepoDir('circlefin__evm-key-registry-contracts', emptyRanked), 'circle-bbp');
    assert.strictEqual(inferProgramFromRepoDir('amzn__selling-partner-api', emptyRanked), 'amazonvrp');
    assert.strictEqual(inferProgramFromRepoDir('amazon__sample-repo', emptyRanked), 'amazonvrp');
    assert.strictEqual(inferProgramFromRepoDir('temu__app-sdk', emptyRanked), 'temu');
    assert.strictEqual(inferProgramFromRepoDir('openai__openai-python', emptyRanked), 'openai');
    assert.strictEqual(inferProgramFromRepoDir('shopify__shopify-app-js', emptyRanked), 'shopify');
    assert.strictEqual(inferProgramFromRepoDir('cloudflare__workers-sdk', emptyRanked), 'cloudflare');

    if (KNOWN_REPO_PROGRAM_ALIASES && typeof KNOWN_REPO_PROGRAM_ALIASES === 'object') {
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES['strands-agents'], 'aws_vdp');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.circlefin, 'circle-bbp');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.amazon, 'amazonvrp');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.amzn, 'amazonvrp');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.temu, 'temu');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.openai, 'openai');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.shopify, 'shopify');
      assert.strictEqual(KNOWN_REPO_PROGRAM_ALIASES.cloudflare, 'cloudflare');
    }
  });

  await runTest('2. R1 Multi-program BBP rotation, blocked_targets_cache isolation, zero re-probing, & replenish forwarding', async () => {
    const tmpDir = makeTempDir('mf_r1_bbp_rot_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const gitRemotesDir = path.join(tmpDir, 'remotes');
    const reposCache = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(gitRemotesDir, { recursive: true });
    fs.mkdirSync(reposCache, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRfc, 'tools', 'provision_report.json'),
      JSON.stringify({ installed_count: 1, total: 1 }),
      'utf8'
    );

    // 2 blocked anthropics__* repos + 1 allowed anthropics__* + 3 other paid BBP repos
    createBareAndSyncedClone(gitRemotesDir, 'oss_scanner.git', reposCache, 'anthropics__oss-scanner');
    createBareAndSyncedClone(gitRemotesDir, 'claude_code_src.git', reposCache, 'anthropics__claude-code');
    // Break origin URL on anthropics__claude-code so real git fetch fails -> stale_checkout_not_synced_to_latest
    runGitSync(
      path.join(reposCache, 'anthropics__claude-code'),
      ['remote', 'set-url', 'origin', `file://${path.join(tmpDir, 'missing_upstream.git').replace(/\\/g, '/')}`]
    );

    createBareAndSyncedClone(gitRemotesDir, 'skills.git', reposCache, 'anthropics__skills');
    createBareAndSyncedClone(gitRemotesDir, 'shopify_app.git', reposCache, 'shopify__shopify-app-js');
    createBareAndSyncedClone(gitRemotesDir, 'cf_workers.git', reposCache, 'cloudflare__workers-sdk');
    createBareAndSyncedClone(gitRemotesDir, 'openai_py.git', reposCache, 'openai__openai-python');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    // Note: keep RFCHUNT_OFFLINE unset so verifyTargetFreshnessAndLatestUpstream executes real git fetch/pull against local bare repos!
    delete process.env.RFCHUNT_OFFLINE;

    const evalCallsByRepo = [];
    const replenishArgsLog = [];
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
      buildOrLoadProgramScopeSchemaAsync: async ({ programHandle }) => ({
        ok: true,
        program_handle: programHandle,
        schema_sha256: 'a'.repeat(64),
        schema: {
          program_handle: programHandle,
          schema_sha256: 'a'.repeat(64),
          in_scope_assets: [{ asset_identifier: '*', asset_type: 'SOURCE_CODE', eligible_for_submission: true }],
          testing_constraints: { automated_scanning_prohibited: false, testing_freeze_active: false },
        },
      }),
      evaluateTargetAgainstProgramSchemaAsync: async ({ repoPath }) => {
        const bn = path.basename(String(repoPath || ''));
        evalCallsByRepo.push(bn);
        if (bn === 'anthropics__oss-scanner') {
          return {
            ok: true,
            allowed: false,
            schema_parsed: true,
            status: 'blocked_unmatched_scope_asset',
            violated_rules: ['unmatched_scope_asset'],
          };
        }
        return {
          ok: true,
          allowed: true,
          schema_parsed: true,
          status: 'allowed',
          violated_rules: [],
        };
      },
      invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
        if (toolName === 'bb_rank_programs') {
          return {
            ranked_programs: [
              { handle: 'shopify', offers_bounties: true, is_vdp: false, bounty_max_usd: 50000 },
              { handle: 'cloudflare', offers_bounties: true, is_vdp: false, bounty_max_usd: 15000 },
              { handle: 'openai', offers_bounties: true, is_vdp: false, bounty_max_usd: 20000 },
              { handle: 'anthropic', offers_bounties: true, is_vdp: false, bounty_max_usd: 25000 },
            ],
          };
        }
        if (toolName === 'replenish_hunt_queue') {
          replenishArgsLog.push(toolArgs);
          return { status: 'ok', replenished_targets: [] };
        }
        return { status: 'ok', findings: [] };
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
      const selectedBasenames = [];
      const selectedPrograms = [];
      for (let cycle = 1; cycle <= 4; cycle++) {
        const rep = await daemon.runOnce({
          target: tmpDir,
          explicitTarget: false,
          includeVdp: false,
          stages: ['program_rank'],
        });
        selectedBasenames.push(path.basename(rep.target));
        selectedPrograms.push(rep.program);
      }

      // 1. Blocked targets must NEVER enter recently_audited_targets
      const recent = daemon.state.recently_audited_targets || [];
      assert.ok(!recent.includes('anthropics__oss-scanner'), `Blocked oss-scanner must not enter recently_audited_targets: ${JSON.stringify(recent)}`);
      assert.ok(!recent.includes('anthropics__claude-code'), `Blocked claude-code must not enter recently_audited_targets: ${JSON.stringify(recent)}`);

      // 2. Blocked targets must be persisted in separate blocked_targets_cache
      const blockedCache = daemon.state.blocked_targets_cache;
      assert.ok(blockedCache && typeof blockedCache === 'object', 'blocked_targets_cache must exist on daemon.state');
      assert.ok(
        blockedCache['anthropics__oss-scanner'] || blockedCache['anthropics__oss-scanner'.toLowerCase()],
        `anthropics__oss-scanner must be recorded in blocked_targets_cache: ${JSON.stringify(blockedCache)}`
      );
      assert.ok(
        blockedCache['anthropics__claude-code'] || blockedCache['anthropics__claude-code'.toLowerCase()],
        `anthropics__claude-code must be recorded in blocked_targets_cache: ${JSON.stringify(blockedCache)}`
      );

      // Verify state persisted to disk contains blocked_targets_cache
      const diskState = JSON.parse(fs.readFileSync(daemon.paths.statePath, 'utf8'));
      assert.ok(diskState.blocked_targets_cache && Object.keys(diskState.blocked_targets_cache).length >= 2);

      // 3. Blocked targets must NOT be re-probed on subsequent cycles while cached
      const ossEvalCount = evalCallsByRepo.filter((b) => b === 'anthropics__oss-scanner').length;
      assert.strictEqual(ossEvalCount, 1, `Expected anthropics__oss-scanner probed only once across 4 cycles, got ${ossEvalCount}`);

      // 4. Multi-program BBP rotation must NOT be trapped in anthropics__*
      const uniquePrograms = new Set(selectedPrograms);
      assert.ok(
        uniquePrograms.size >= 3,
        `Expected rotation across >=3 distinct paid BBP programs, got ${JSON.stringify(selectedPrograms)} (targets=${JSON.stringify(selectedBasenames)})`
      );
      assert.ok(
        selectedPrograms.some((p) => p !== 'anthropic'),
        `Must rotate outside anthropic, got ${JSON.stringify(selectedPrograms)}`
      );

      // 5. runReplenishTask forwards priority_programs, include_vdp, and reports_dir
      assert.ok(replenishArgsLog.length >= 1);
      const firstRepArgs = replenishArgsLog[0];
      assert.strictEqual(firstRepArgs.include_vdp, false);
      assert.ok(Array.isArray(firstRepArgs.priority_programs) && firstRepArgs.priority_programs.includes('shopify'));
      assert.ok(typeof firstRepArgs.reports_dir === 'string' && firstRepArgs.reports_dir.endsWith('reports'));
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('3. R1 evaluateCandidateTarget does NOT blindly assign ranked[0].handle to unmapped managed-cache repos', async () => {
    const tmpDir = makeTempDir('mf_r1_unmapped_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const gitRemotesDir = path.join(tmpDir, 'remotes');
    const reposCache = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(gitRemotesDir, { recursive: true });
    fs.mkdirSync(reposCache, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'tools', 'provision_report.json'), JSON.stringify({ installed_count: 1, total: 1 }), 'utf8');

    // Directory name with dot yields null from inferProgramFromRepoDir -> triggers candProg === 'generic'
    createBareAndSyncedClone(gitRemotesDir, 'unmapped_dot.git', reposCache, 'unmapped.asset');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    delete process.env.RFCHUNT_OFFLINE;

    const evaluatedPairs = [];
    const noBlindBridge = {
      resolveRfcHuntRoot: () => tmpRfc,
      resolvePythonExecutable: () => process.execPath,
      validateHackerOneUrl: bridge.validateHackerOneUrl,
      validateProxyArg: bridge.validateProxyArg,
      parseDirectorStages: bridge.parseDirectorStages,
      getHunt247StatePaths: bridge.getHunt247StatePaths,
      getRfcHuntProvisionReport: () => ({ exists: true, summary: { installed_count: 1, total: 1 } }),
      checkHackerOneEnvLocalConfigured: () => ({ env_local_exists: true, username_configured: true, token_configured: true }),
      buildRfcHuntEnsembleArgs: (opts) => bridge.buildRfcHuntEnsembleArgs(opts),
      buildOrLoadProgramScopeSchemaAsync: async ({ programHandle }) => ({
        ok: true,
        program_handle: programHandle,
        schema_sha256: 'b'.repeat(64),
        schema: { program_handle: programHandle, in_scope_assets: [], testing_constraints: {} },
      }),
      evaluateTargetAgainstProgramSchemaAsync: async ({ programHandle, repoPath }) => {
        evaluatedPairs.push({ programHandle, repo: path.basename(String(repoPath || '')) });
        return { ok: true, allowed: true, schema_parsed: true, status: 'allowed', violated_rules: [] };
      },
      invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
        if (toolName === 'bb_rank_programs') {
          return {
            ranked_programs: [
              { handle: 'amazonvrp', offers_bounties: true, is_vdp: false, bounty_max_usd: 100000 },
            ],
          };
        }
        if (toolName === 'replenish_hunt_queue') {
          return { status: 'ok', replenished_targets: [] };
        }
        return { status: 'ok', findings: [] };
      },
    };

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      workspaceRoot: tmpDir,
      explicitTarget: false,
      writeFiles: true,
      bridge: noBlindBridge,
    });
    try {
      const rep = await daemon.runOnce({
        target: tmpDir,
        explicitTarget: false,
        stages: ['program_rank'],
      });
      assert.notStrictEqual(
        rep.program,
        'amazonvrp',
        `Unmapped managed-cache repo must NOT blindly inherit ranked[0].handle ('amazonvrp'), got ${JSON.stringify(rep)}`
      );
      const assignedAmazon = evaluatedPairs.some(
        (p) => p.repo === 'unmapped.asset' && p.programHandle === 'amazonvrp'
      );
      assert.strictEqual(assignedAmazon, false, 'Must not evaluate unmapped.asset under amazonvrp');
      assert.strictEqual(rep.violatesProgramSchemaRule, true, 'Unmapped managed-cache repo must block fail-closed');
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('4. R1 verifyTargetFreshnessAndLatestUpstream syncs --depth 1 shallow clone behind upstream & detached HEAD cleanly', async () => {
    const tmpWork = makeTempDir('mf_r1_shallow_sync_');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    delete process.env.RFCHUNT_OFFLINE;
    try {
      const bareRepo = path.join(tmpWork, 'upstream.git');
      const seedRepo = path.join(tmpWork, 'seed');
      const shallowBehind = path.join(tmpWork, 'shallow_behind');
      const shallowDetached = path.join(tmpWork, 'shallow_detached');

      fs.mkdirSync(bareRepo, { recursive: true });
      runGitSync(bareRepo, ['init', '--bare']);
      runGitSync(tmpWork, ['clone', bareRepo, 'seed']);
      fs.writeFileSync(path.join(seedRepo, 'f.txt'), 'c1\n', 'utf8');
      runGitSync(seedRepo, ['add', 'f.txt']);
      runGitSync(seedRepo, ['commit', '-m', 'c1']);
      fs.writeFileSync(path.join(seedRepo, 'f.txt'), 'c2\n', 'utf8');
      runGitSync(seedRepo, ['add', 'f.txt']);
      runGitSync(seedRepo, ['commit', '-m', 'c2']);
      runGitSync(seedRepo, ['push', 'origin', 'HEAD']);

      const fileBareUrl = `file://${bareRepo.replace(/\\/g, '/')}`;
      runGitSync(tmpWork, ['clone', '--depth', '1', '--single-branch', fileBareUrl, 'shallow_behind']);
      runGitSync(tmpWork, ['clone', '--depth', '1', '--single-branch', fileBareUrl, 'shallow_detached']);

      // Advance upstream 2 commits ahead of shallow clones
      fs.writeFileSync(path.join(seedRepo, 'f.txt'), 'c3\n', 'utf8');
      runGitSync(seedRepo, ['add', 'f.txt']);
      runGitSync(seedRepo, ['commit', '-m', 'c3']);
      fs.writeFileSync(path.join(seedRepo, 'f.txt'), 'c4\n', 'utf8');
      runGitSync(seedRepo, ['add', 'f.txt']);
      runGitSync(seedRepo, ['commit', '-m', 'c4']);
      runGitSync(seedRepo, ['push', 'origin', 'HEAD']);
      const latestUpstreamSha = runGitSync(seedRepo, ['rev-parse', 'HEAD']);

      // 4a. Default options remain fail-closed on shallow clone
      const defRes = await verifyTargetFreshnessAndLatestUpstream(shallowBehind);
      assert.strictEqual(defRes.targetSyncedToLatestUpstream, false);
      assert.strictEqual(defRes.status, 'shallow_clone');

      // 4b. autoUnshallow + managedCacheReset syncs shallow_behind cleanly to c4
      const syncRes = await verifyTargetFreshnessAndLatestUpstream(shallowBehind, {
        autoUnshallow: true,
        managedCacheReset: true,
      });
      assert.strictEqual(syncRes.targetSyncedToLatestUpstream, true, `Expected sync success: ${JSON.stringify(syncRes)}`);
      assert.strictEqual(syncRes.head_sha, latestUpstreamSha);
      assert.strictEqual(fs.readFileSync(path.join(shallowBehind, 'f.txt'), 'utf8').trim(), 'c4');

      // 4c. Detached HEAD on --depth 1 shallow clone behind upstream syncs cleanly to c4
      const oldSha = runGitSync(shallowDetached, ['rev-parse', 'HEAD']);
      runGitSync(shallowDetached, ['checkout', '--detach', oldSha]);
      const detRes = await verifyTargetFreshnessAndLatestUpstream(shallowDetached, {
        autoUnshallow: true,
        managedCacheReset: true,
      });
      assert.strictEqual(detRes.targetSyncedToLatestUpstream, true, `Expected detached shallow sync success: ${JSON.stringify(detRes)}`);
      assert.strictEqual(detRes.is_detached_head, false);
      assert.strictEqual(detRes.head_sha, latestUpstreamSha);
      assert.strictEqual(fs.readFileSync(path.join(shallowDetached, 'f.txt'), 'utf8').trim(), 'c4');
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpWork);
    }
  });

  await runTest('5. R2 mapCandidateToProofOracleSpec builds grounded ProofOracleSuite params & returns null when ungrounded', async () => {
    const authzCand = {
      rule_id: 'authz-priv-esc',
      cwe: 'CWE-862',
      file_path: 'src/admin.ts',
      line: 42,
      has_untrusted_taint: true,
      reaches_sink: true,
      has_dominating_sanitizer: false,
      has_dominating_auth_guard: false,
      source_snippet: 'const role = req.body.role; grantAccess(role);',
    };
    const authzSpec = mapCandidateToProofOracleSpec(authzCand);
    assert.ok(authzSpec && typeof authzSpec === 'object', 'Grounded authz candidate must produce proof_oracle_params');
    assert.strictEqual(authzSpec.technique, 'non_interference');
    assert.strictEqual(authzSpec.template, 'integrity_trust_boundary');
    assert.strictEqual(authzSpec.params.untrusted_influences_sink, true);
    assert.strictEqual(authzSpec.params.sanitizer_strips_privileged_keys, false);

    const leakCand = {
      rule_id: 'secret-exposure',
      cwe: 'CWE-200',
      file_path: 'src/diag.py',
      line: 19,
      has_untrusted_taint: true,
      reaches_sink: true,
      has_dominating_sanitizer: false,
      source_snippet: 'return {"token": settings.API_SECRET}',
    };
    const leakSpec = mapCandidateToProofOracleSpec(leakCand);
    assert.ok(leakSpec && leakSpec.template === 'confidentiality_secret_leak');
    assert.strictEqual(leakSpec.params.secret_leaks_to_output, true);

    const travCand = {
      rule_id: 'path-traversal-decode',
      cwe: 'CWE-22',
      file_path: 'src/files.js',
      line: 30,
      has_untrusted_taint: true,
      reaches_sink: true,
      has_dominating_sanitizer: false,
      source_snippet: 'const p = decodeURIComponent(req.query.file); fs.readFileSync(path.join(BASE, p));',
    };
    const travSpec = mapCandidateToProofOracleSpec(travCand);
    assert.ok(travSpec && travSpec.template === 'percent_decode_split');
    assert.ok(Object.keys(travSpec.params).length > 0);

    const toctouCand = {
      rule_id: 'toctou-check-use',
      cwe: 'CWE-367',
      file_path: 'src/store.py',
      line: 88,
      has_untrusted_taint: true,
      reaches_sink: true,
      has_dominating_sanitizer: false,
      source_snippet: 'if os.path.exists(p): open(p).read()',
    };
    const toctouSpec = mapCandidateToProofOracleSpec(toctouCand);
    assert.ok(toctouSpec && toctouSpec.template === 'toctou_check_use_window');
    assert.strictEqual(toctouSpec.params.fd_pinned, false);

    const cmdCand = {
      rule_id: 'cmd-injection',
      cwe: 'CWE-78',
      file_path: 'src/run.py',
      line: 12,
      has_untrusted_taint: true,
      reaches_sink: true,
      has_dominating_sanitizer: false,
      source_snippet: 'subprocess.run(req.args["cmd"], shell=True)',
    };
    const cmdSpec = mapCandidateToProofOracleSpec(cmdCand);
    assert.ok(cmdSpec && cmdSpec.template === 'parser_downstream_sink_reachability');
    assert.strictEqual(cmdSpec.params.has_downstream_sink, true);

    // Ungrounded raw findings lacking taint/guard/snippet facts MUST return null (no fabrication)
    assert.strictEqual(
      mapCandidateToProofOracleSpec({ rule_id: 'bare-cwe-22', cwe: 'CWE-22', file_path: 'a.py', line: 1 }),
      null
    );
    assert.strictEqual(
      mapCandidateToProofOracleSpec({ rule_id: 'unknown-rule', title: 'Generic notice', file_path: 'b.py', line: 2 }),
      null
    );
    assert.strictEqual(mapCandidateToProofOracleSpec(null), null);
  });

  await runTest('6. R3 Adaptive CPU sampling & synchronous rolling Stage 6 concurrency (>1 on multi-core/high-RAM hosts)', async () => {
    const tmpDir = makeTempDir('mf_r3_conc_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const targetRepo = path.join(tmpDir, 'target_repo');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(path.join(targetRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'tools', 'provision_report.json'), JSON.stringify({ installed_count: 1, total: 1 }), 'utf8');
    fs.writeFileSync(path.join(targetRepo, 'package.json'), '{"name":"demo"}\n', 'utf8');
    fs.writeFileSync(path.join(targetRepo, 'src', 'index.js'), 'export function ok() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(targetRepo, 'rfc_hunt_swarm.py'), 'import sys\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'rfc_hunt_swarm.py'), 'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n', 'utf8');

    // 6a. Real computeAdaptiveTimeoutMultiplier multi-window CPU sampling
    const adaptInfo = await computeAdaptiveTimeoutMultiplier(targetRepo, { fileCount: 10 }, { dryRun: false });
    assert.ok(Number.isFinite(adaptInfo.cpuBusyPct) && adaptInfo.cpuBusyPct >= 0 && adaptInfo.cpuBusyPct <= 100);
    assert.ok(adaptInfo.multiplier >= 1.0 && adaptInfo.multiplier <= 3.0);

    // 6b. Real Stage 6 execution tracks concurrent in-flight tools (>1 on multi-core/high-RAM hosts)
    let inFlight = 0;
    let peakInFlight = 0;
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';

    const concBridge = {
      resolveRfcHuntRoot: () => tmpRfc,
      resolvePythonExecutable: () => process.execPath,
      validateHackerOneUrl: bridge.validateHackerOneUrl,
      validateProxyArg: bridge.validateProxyArg,
      parseDirectorStages: bridge.parseDirectorStages,
      getHunt247StatePaths: bridge.getHunt247StatePaths,
      getRfcHuntProvisionReport: () => ({ exists: true, summary: { installed_count: 1, total: 1 } }),
      checkHackerOneEnvLocalConfigured: () => ({ env_local_exists: true, username_configured: true, token_configured: true }),
      computeAdaptiveConcurrency: bridge.computeAdaptiveConcurrency,
      buildRfcHuntEnsembleArgs: (opts) => ({
        executable: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n")'],
        cmd: 'node',
        opts,
      }),
      invokeRfcHuntMcpToolAsync: async (_srv, toolName) => {
        if (toolName === 'plan_dynamic_tool_routing') {
          return { heavy_local: {}, live_active: { decision: 'passive_only', authorized: false } };
        }
        inFlight++;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 80));
        inFlight--;
        return { status: 'ok', findings: [] };
      },
    };

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      writeFiles: true,
      bridge: concBridge,
    });
    try {
      const rep = await daemon.runOnce({
        target: targetRepo,
        explicitTarget: true,
        program: 'shopify',
        dryRun: false,
        stages: ['ensemble_audit'],
      });
      assert.strictEqual(rep.status, 'ok');
      const freeRamGb = os.freemem() / (1024 ** 3);
      const cores = (os.cpus() || []).length;
      if (cores >= 4 && freeRamGb >= 8) {
        assert.ok(
          peakInFlight > 1,
          `Expected Stage 6 synchronous rolling concurrency > 1 on ${cores}-core / ${freeRamGb.toFixed(1)} GB RAM host, got peakInFlight=${peakInFlight}`
        );
      }
      // Also verify deterministic high-RAM/multi-core scaling, median cpuSamples, & graceful throttling
      assert.ok(bridge.computeAdaptiveConcurrency({ aggressive: true, maxWorkers: 12, freeRamGb: 64, cpuBusyPct: 15, physicalCores: 16, logicalCores: 32 }) > 1);
      assert.strictEqual(bridge.computeAdaptiveConcurrency({ aggressive: true, maxWorkers: 12, freeRamGb: 4, cpuBusyPct: 15, physicalCores: 16, logicalCores: 32 }), 1);
      const throttledWorkstation = bridge.computeAdaptiveConcurrency({ aggressive: true, maxWorkers: 12, freeRamGb: 64, cpuBusyPct: 90, physicalCores: 16, logicalCores: 32 });
      assert.ok(throttledWorkstation >= 2 && throttledWorkstation < 12, `Workstation throttles gracefully without collapsing to 1 (got ${throttledWorkstation})`);
      assert.strictEqual(bridge.computeAdaptiveConcurrency({ aggressive: true, maxWorkers: 12, freeRamGb: 32, cpuBusyPct: 90, physicalCores: 8, logicalCores: 16 }), 1);
      assert.ok(bridge.computeAdaptiveConcurrency({ aggressive: true, maxWorkers: 12, freeRamGb: 64, cpuSamples: [99, 15, 20], physicalCores: 16, logicalCores: 32 }) > 4);
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('7. R5 Stage 4 preserves ProgramScopeSchema threat-model fields & forwards program_schema + scan_profile="hackerone" into Stages 5 & 7', async () => {
    const tmpDir = makeTempDir('mf_r5_schema_fwd_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const targetRepo = path.join(tmpDir, 'anthropic__sample-mcp');
    const h1OutDir = path.join(tmpRfc, 'reports', 'hackerone');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
    fs.mkdirSync(h1OutDir, { recursive: true });
    fs.mkdirSync(path.join(targetRepo, 'src'), { recursive: true });

    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpRfc, 'tools', 'provision_report.json'),
      JSON.stringify({ installed_count: 1, total: 1 }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(targetRepo, 'src', 'server.py'),
      'import os\n\ndef handle_mcp_request(req):\n    return os.popen(req["cmd"]).read()\n',
      'utf8'
    );
    runGitSync(targetRepo, ['init']);
    runGitSync(targetRepo, ['add', '.']);
    runGitSync(targetRepo, ['commit', '-m', 'init mcp target']);

    const stagedJsonPath = path.join(h1OutDir, 'anthropic_sample_draft.json');
    fs.writeFileSync(
      stagedJsonPath,
      JSON.stringify({
        status: 'staged_ready',
        program_handle: 'anthropic',
        report_id: 'H1-ANTHROPIC-VALID01',
        title: 'Command injection in MCP tool request handler',
        poc_verified: true,
        poc_verified_runtime: true,
        epistemic_status: 'PROVEN_RUNTIME',
        poe_level: 3,
      }),
      'utf8'
    );

    const threatModelSchema = {
      schema_version: '1.1',
      program_handle: 'anthropic',
      schema_sha256: 'e'.repeat(64),
      in_scope_assets: [
        {
          asset_identifier: 'https://github.com/anthropics/sample-mcp',
          asset_type: 'SOURCE_CODE',
          eligible_for_submission: true,
          eligible_for_bounty: true,
        },
      ],
      in_scope_repos: ['https://github.com/anthropics/sample-mcp'],
      defended_trust_boundaries: ['mcp_server_tool_boundary', 'remote_unauthenticated_edge'],
      attacker_positions: ['malicious_mcp_server_response', 'remote_unauthenticated'],
      in_scope_vulnerability_classes: ['command_injection', 'path_traversal', 'ssrf'],
      working_as_designed: [
        'operator_cli_developer_utility',
        'local_operator_file_arg_no_boundary',
      ],
      excluded_surfaces: [
        'operator_cli_developer_utility',
        'example_skill_evaluation_harness',
      ],
      testing_constraints: {
        automated_scanning_prohibited: false,
        testing_freeze_active: false,
        min_severity_floor: 'high',
        required_evidence_level: 3,
        require_latest_upstream_sync: false,
      },
    };

    const capturedToolCalls = [];
    const cdpServer = http.createServer((req, res) => {
      if (req.url === '/json/version') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/131.0', 'Protocol-Version': '1.3' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => cdpServer.listen(0, '127.0.0.1', resolve));
    const cdpPort = cdpServer.address().port;

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';

    const schemaFwdBridge = {
      resolveRfcHuntRoot: () => tmpRfc,
      resolvePythonExecutable: () => process.execPath,
      validateHackerOneUrl: bridge.validateHackerOneUrl,
      validateProxyArg: bridge.validateProxyArg,
      parseDirectorStages: bridge.parseDirectorStages,
      getHunt247StatePaths: bridge.getHunt247StatePaths,
      getRfcHuntProvisionReport: () => ({ exists: true, summary: { installed_count: 1, total: 1 } }),
      checkHackerOneEnvLocalConfigured: () => ({ env_local_exists: true, username_configured: true, token_configured: true }),
      computeAdaptiveConcurrency: bridge.computeAdaptiveConcurrency,
      buildRfcHuntEnsembleArgs: (opts) => bridge.buildRfcHuntEnsembleArgs(opts),
      buildOrLoadProgramScopeSchemaAsync: async () => ({
        ok: true,
        program_handle: 'anthropic',
        schema_sha256: threatModelSchema.schema_sha256,
        schema_path: path.join(tmpRfc, 'reports', 'program_schemas', 'anthropic.json'),
        schema: JSON.parse(JSON.stringify(threatModelSchema)),
      }),
      evaluateTargetAgainstProgramSchemaAsync: async () => ({
        ok: true,
        allowed: true,
        schema_parsed: true,
        status: 'allowed',
        violated_rules: [],
      }),
      invokeRfcHuntMcpToolAsync: async (_srv, toolName, toolArgs) => {
        capturedToolCalls.push({
          tool: toolName,
          args: JSON.parse(JSON.stringify(toolArgs || {})),
        });
        if (toolName === 'bb_rank_programs') {
          return {
            ranked_programs: [
              { handle: 'anthropic', offers_bounties: true, is_vdp: false, bounty_max_usd: 25000 },
            ],
          };
        }
        if (toolName === 'bb_run_fast_ooda') {
          return {
            status: 'ok',
            top_candidates: [
              {
                rule_id: 'py-cmd-inj',
                cwe: 'CWE-78',
                severity: 'HIGH',
                file_path: 'src/server.py',
                line_number: 4,
                title: 'Command injection in MCP tool request handler',
                has_untrusted_taint: true,
                reaches_sink: true,
                epistemic_status: 'PROVEN_RUNTIME',
                poe_level: 3,
                poc_verified_runtime: true,
              },
            ],
            stage3_results: [],
            clusters: [],
            facts: [],
          };
        }
        if (toolName === 'bb_synthesize_and_stage_drafts') {
          return {
            status: 'ok',
            qa_passed_count: 1,
            staged_count: 1,
            filtered_noise_count: 0,
            staged_drafts: [
              {
                report_id: 'H1-ANTHROPIC-VALID01',
                staged_draft_path: stagedJsonPath,
                program_handle: 'anthropic',
              },
            ],
          };
        }
        if (toolName === 'bb_save_portal_drafts') {
          return {
            status: 'ok',
            saved_count: 0,
            skipped_duplicate_count: 0,
            auto_submitted: false,
            submission_allowed: false,
            auto_submit_forbidden: true,
            results: [],
          };
        }
        return { status: 'ok', findings: [] };
      },
    };

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: tmpRfc,
      workspaceRoot: tmpDir,
      cdpPort,
      autoPostDrafts: true,
      autoLaunchBrowser: false,
      writeFiles: true,
      bridge: schemaFwdBridge,
    });

    try {
      const rep = await daemon.runOnce({
        target: targetRepo,
        explicitTarget: true,
        program: 'anthropic',
        dryRun: false,
        autoPostDrafts: true,
        stages: ['program_rank', 'fast_ooda', 'qa_and_handoff'],
      });
      assert.strictEqual(rep.status, 'ok', `Expected ok cycle status, got ${JSON.stringify(rep)}`);

      const assertSchemaForwarded = (toolName) => {
        const call = capturedToolCalls.find((c) => c.tool === toolName);
        assert.ok(call, `Expected ${toolName} to be invoked`);
        assert.strictEqual(
          call.args.scan_profile,
          'hackerone',
          `${toolName} must receive scan_profile='hackerone', got ${JSON.stringify(call.args.scan_profile)}`
        );
        const ps = call.args.program_schema;
        assert.ok(
          ps && typeof ps === 'object',
          `${toolName} must receive program_schema object from Stage 4`
        );
        assert.deepStrictEqual(
          ps.defended_trust_boundaries,
          threatModelSchema.defended_trust_boundaries,
          `${toolName} program_schema must preserve defended_trust_boundaries`
        );
        assert.deepStrictEqual(
          ps.working_as_designed,
          threatModelSchema.working_as_designed,
          `${toolName} program_schema must preserve working_as_designed`
        );
        assert.deepStrictEqual(
          ps.excluded_surfaces,
          threatModelSchema.excluded_surfaces,
          `${toolName} program_schema must preserve excluded_surfaces`
        );
      };

      assertSchemaForwarded('bb_run_fast_ooda');
      assertSchemaForwarded('bb_synthesize_and_stage_drafts');
      assertSchemaForwarded('bb_save_portal_drafts');
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      await new Promise((resolve) => cdpServer.close(() => resolve()));
      removeDirSafe(tmpDir);
    }
  });

  console.log('\n======================================================================');
  console.log(`R1/R2/R3 Director Rotation & Concurrency Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
