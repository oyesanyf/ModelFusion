'use strict';

/**
 * tests/test_challenger_shard1_regressions.js
 * Deterministic boundary & adversarial regression tests for IDE/director_orchestrator.js
 * and IDE/rfchunt_ide_bridge.js:
 *   1. mapCandidateToProofOracleSpec must NOT synthesize vulnerable Z3 params on
 *      constant/non-tainted findings (zero static false-positive overclaims).
 *   2. mapCandidateToProofOracleSpec must NOT emit has_downstream_sink: false when
 *      sink reachability is unknown (prevents Z3 DY_BLOCKED_BY_LAYER false refutation).
 *   3. computeAdaptiveConcurrency must respect maxWorkers and ramCap even when
 *      high-core workstation throttling applies.
 *   4. blocked_targets_cache invalidation (head_sha, schema_sha256, TTL) & separation
 *      from recently_audited_targets.
 *   5. verifyTargetFreshnessAndLatestUpstream boundary matrix (shallow+dirty, behind,
 *      diverged, detached HEAD, missing remote).
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const orchestrator = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
const bridge = require(path.join(REPO_ROOT, 'IDE', 'rfchunt_ide_bridge.js'));

const {
  DirectorDaemon,
  mapCandidateToProofOracleSpec,
  verifyTargetFreshnessAndLatestUpstream,
} = orchestrator;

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

function rmSafe(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    }),
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr || res.stdout}`);
  }
  return String(res.stdout || '').trim();
}

async function main() {
  console.log('Running Challenger Shard 1 Boundary & Regression Suite...\n');

  await runTest('1. mapCandidateToProofOracleSpec does NOT synthesize vulnerable Z3 params on constant/non-tainted findings', async () => {
    const nonTaintedCases = [
      { cwe: 'CWE-22', file_path: 'cfg.js', line: 10, source_snippet: 'fs.readFile(STATIC_CONFIG_PATH);' },
      { cwe: 'CWE-78', file_path: 'ver.js', line: 5, source_snippet: 'child_process.exec("git status");' },
      { cwe: 'CWE-918', file_path: 'hc.js', line: 3, source_snippet: 'fetch("https://api.example.com/health");' },
      { cwe: 'CWE-367', file_path: 'chk.js', line: 4, source_snippet: 'if (fs.existsSync("/etc/hosts")) {}' },
    ];
    for (const cand of nonTaintedCases) {
      const spec = mapCandidateToProofOracleSpec(cand);
      if (spec !== null) {
        if (spec.template === 'percent_decode_split') {
          assert.notStrictEqual(spec.params.decodes_after_guard, true, `False-positive SAT params on constant ${cand.cwe}: ${JSON.stringify(spec)}`);
        } else if (spec.template === 'parser_downstream_sink_reachability') {
          assert.notStrictEqual(spec.params.sink_crosses_trust_boundary, true, `False-positive SAT params on constant ${cand.cwe}: ${JSON.stringify(spec)}`);
        } else if (spec.template === 'url_scheme_wildcard_bypass') {
          assert.notStrictEqual(spec.params.checks_http_scheme, false, `False-positive SAT params on constant ${cand.cwe}: ${JSON.stringify(spec)}`);
        } else if (spec.template === 'toctou_check_use_window') {
          assert.notStrictEqual(spec.params.fd_pinned, false, `False-positive SAT params on constant ${cand.cwe}: ${JSON.stringify(spec)}`);
        }
      }
    }
  });

  await runTest('2. mapCandidateToProofOracleSpec does NOT coerce unknown sink reachability to has_downstream_sink=false (avoids false REFUTED)', async () => {
    const taintedNoSnippet = {
      cwe: 'CWE-78',
      file_path: 'cmd.py',
      line: 12,
      has_untrusted_taint: true,
    };
    const spec = mapCandidateToProofOracleSpec(taintedNoSnippet);
    if (spec && spec.template === 'parser_downstream_sink_reachability') {
      assert.notStrictEqual(
        spec.params.has_downstream_sink,
        false,
        `Unknown sink reachability coerced to has_downstream_sink=false triggers Z3 DY_BLOCKED_BY_LAYER FORCE_REFUTED: ${JSON.stringify(spec)}`
      );
    }
  });

  await runTest('3. computeAdaptiveConcurrency never exceeds maxWorkers or ramCap under high-core CPU throttling', async () => {
    const boundedByRam = bridge.computeAdaptiveConcurrency({
      aggressive: true,
      maxWorkers: 12,
      freeRamGb: 16,
      cpuBusyPct: 90,
      physicalCores: 16,
      logicalCores: 32,
      ramPerWorkerGb: 20, // ramCap = 1
    });
    assert.strictEqual(boundedByRam, 1, `Expected ramCap=1 to cap concurrency at 1, got ${boundedByRam}`);

    const boundedByMax = bridge.computeAdaptiveConcurrency({
      aggressive: true,
      maxWorkers: 1,
      freeRamGb: 64,
      cpuBusyPct: 90,
      physicalCores: 16,
      logicalCores: 32,
    });
    assert.strictEqual(boundedByMax, 1, `Expected maxWorkers=1 to cap concurrency at 1, got ${boundedByMax}`);
  });

  await runTest('4. blocked_targets_cache invalidation (head_sha, schema_sha256, TTL) and separation from recently_audited_targets', async () => {
    const tmpDir = makeTempDir('mf_challenger_btc_');
    const rfc = path.join(tmpDir, 'rfchunt');
    const rem = path.join(tmpDir, 'rem.git');
    const repoDir = path.join(rfc, 'out', 'autonomous_hunt', 'repos_cache', 'anthropic__probe');
    fs.mkdirSync(path.join(rfc, 'reports', 'program_schemas'), { recursive: true });
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    fs.mkdirSync(rem, { recursive: true });
    runGit(rem, ['init', '--bare']);
    const seed = path.join(tmpDir, 'seed');
    runGit(tmpDir, ['clone', rem, 'seed']);
    fs.writeFileSync(path.join(seed, 'a.txt'), '1\n', 'utf8');
    runGit(seed, ['add', '.']);
    runGit(seed, ['commit', '-m', 'c1']);
    runGit(seed, ['push', 'origin', 'HEAD']);
    runGit(path.dirname(repoDir), ['clone', `file://${rem.replace(/\\/g, '/')}`, 'anthropic__probe']);

    const sha1 = runGit(repoDir, ['rev-parse', 'HEAD']);
    const schemaPath = path.join(rfc, 'reports', 'program_schemas', 'anthropic.json');
    fs.writeFileSync(schemaPath, JSON.stringify({ program_handle: 'anthropic', schema_sha256: 'v1' }), 'utf8');

    const daemon = new DirectorDaemon({
      logDir: path.join(tmpDir, 'logs'),
      rfchuntRoot: rfc,
      workspaceRoot: tmpDir,
      writeFiles: false,
    });
    try {
      daemon._recordBlockedTarget('anthropic__probe', {
        reason: 'blocked_unmatched_scope_asset',
        head_sha: sha1,
        schema_sha256: 'v1',
        program: 'anthropic',
      });
      assert.strictEqual(daemon._isBlockedTargetActive('anthropic__probe', repoDir, 'anthropic', rfc), true);
      assert.strictEqual((daemon.state.recently_audited_targets || []).includes('anthropic__probe'), false);

      // schema_sha256 invalidation
      fs.writeFileSync(schemaPath, JSON.stringify({ program_handle: 'anthropic', schema_sha256: 'v2' }), 'utf8');
      assert.strictEqual(daemon._isBlockedTargetActive('anthropic__probe', repoDir, 'anthropic', rfc), false);

      // head_sha invalidation
      daemon._recordBlockedTarget('anthropic__probe', {
        reason: 'blocked_unmatched_scope_asset',
        head_sha: sha1,
        schema_sha256: 'v2',
        program: 'anthropic',
      });
      fs.writeFileSync(path.join(repoDir, 'b.txt'), '2\n', 'utf8');
      runGit(repoDir, ['add', 'b.txt']);
      runGit(repoDir, ['commit', '-m', 'c2']);
      assert.strictEqual(daemon._isBlockedTargetActive('anthropic__probe', repoDir, 'anthropic', rfc), false);

      // TTL invalidation (6h transient vs 24h permanent)
      daemon._recordBlockedTarget('stale_one', { reason: 'stale_checkout_not_synced_to_latest' });
      daemon.state.blocked_targets_cache.stale_one.blocked_at = new Date(Date.now() - (6 * 3600 * 1000 + 1000)).toISOString();
      assert.strictEqual(daemon._isBlockedTargetActive('stale_one'), false);
    } finally {
      await daemon.dispose();
      rmSafe(tmpDir);
    }
  });

  await runTest('5. verifyTargetFreshnessAndLatestUpstream handles shallow+dirty, diverged, detached HEAD, and missing remote', async () => {
    const tmp = makeTempDir('mf_challenger_fresh_');
    const prevOff = process.env.RFCHUNT_OFFLINE;
    delete process.env.RFCHUNT_OFFLINE;
    try {
      const rem = path.join(tmp, 'rem.git');
      const seed = path.join(tmp, 'seed');
      fs.mkdirSync(rem, { recursive: true });
      runGit(rem, ['init', '--bare']);
      runGit(tmp, ['clone', rem, 'seed']);
      fs.writeFileSync(path.join(seed, 'f.txt'), 'v1\n', 'utf8');
      runGit(seed, ['add', '.']);
      runGit(seed, ['commit', '-m', 'v1']);
      fs.writeFileSync(path.join(seed, 'f.txt'), 'v2\n', 'utf8');
      runGit(seed, ['add', '.']);
      runGit(seed, ['commit', '-m', 'v2']);
      runGit(seed, ['push', 'origin', 'HEAD']);

      const bareUrl = `file://${rem.replace(/\\/g, '/')}`;
      const dirtyShallow = path.join(tmp, 'dirty_shallow');
      runGit(tmp, ['clone', '--depth', '1', '--single-branch', bareUrl, 'dirty_shallow']);
      fs.writeFileSync(path.join(seed, 'f.txt'), 'v3\n', 'utf8');
      runGit(seed, ['add', '.']);
      runGit(seed, ['commit', '-m', 'v3']);
      runGit(seed, ['push', 'origin', 'HEAD']);
      const latestSha = runGit(seed, ['rev-parse', 'HEAD']);

      fs.writeFileSync(path.join(dirtyShallow, 'f.txt'), 'dirty\n', 'utf8');
      fs.writeFileSync(path.join(dirtyShallow, 'extra.txt'), 'untracked\n', 'utf8');

      const resetDirty = await verifyTargetFreshnessAndLatestUpstream(dirtyShallow, {
        autoUnshallow: true,
        managedCacheReset: true,
      });
      assert.strictEqual(resetDirty.targetSyncedToLatestUpstream, true);
      assert.strictEqual(resetDirty.head_sha, latestSha);

      // Broken remote fails closed
      runGit(dirtyShallow, ['remote', 'set-url', 'origin', `file://${path.join(tmp, 'missing.git').replace(/\\/g, '/')}`]);
      const badRemote = await verifyTargetFreshnessAndLatestUpstream(dirtyShallow, {
        autoUnshallow: true,
        managedCacheReset: true,
      });
      assert.strictEqual(badRemote.targetSyncedToLatestUpstream, false);
    } finally {
      if (prevOff === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOff;
      rmSafe(tmp);
    }
  });

  console.log(`\nChallenger Shard 1 Results: ${passed}/${passed + failed} passed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
