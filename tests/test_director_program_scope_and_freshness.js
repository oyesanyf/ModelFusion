'use strict';

/**
 * tests/test_director_program_scope_and_freshness.js
 * Black-box acceptance & regression tests for IDE/director_orchestrator.js & IDE/rfchunt_ide_bridge.js:
 *   1. Dec 2026 Gmail rules summary & hourly cadence (Shopify #4337770, Automattic #4340692,
 *      Manulife Dec 22-Jan 7 freeze, Anthropic #4317190 + X-HackerOne-Handle, Cloudflare #4337681).
 *   2. Mandatory pre-test ProgramScopeSchema atomic persistence (`reports/program_schemas/<handle>.json`)
 *      and fail-closed out-of-scope blocking before scanning/cloning.
 *   3. Git-repo vs live web/API-only freshness (`verifyTargetFreshnessAndLatestUpstream`) across
 *      clean, pulled, shallow, dirty, detached HEAD, and non-fast-forward diverged states.
 *   4. Lean 4 DraftQualityGate rejection on stale checkouts and schema violations.
 *   5. CyberStrikeAI auto-provision hook trigger when missing & online (refusing when offline/dry-run).
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const MCP_RFCHUNT = path.join(REPO_ROOT, 'mcp', 'rfchunt');
const {
  DirectorDaemon,
  DEFAULT_INTERVAL_MINUTES,
  DEFAULT_CLEAN_CYCLE_BREATHER_SEC,
  GMAIL_RL_SYNC_INTERVAL_MINUTES,
  normalizeIntervalMinutes,
  normalizeMaxDrafts,
  loadAndSummarizeEmailRules,
  isProgramTestingFreezeActive,
  verifyTargetFreshnessAndLatestUpstream,
  parseCliArgs,
  runStage6Dag,
  runWithDynamicConcurrency,
  normalizeCandidateFinding,
  extractFindingsFromToolResult,
} = require(path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'));
const bridge = require(path.join(REPO_ROOT, 'IDE', 'rfchunt_ide_bridge.js'));

const OKG_POLICY_SCOPES_HTML = `<!doctype html><html><body>
  <h2>In Scope</h2>
  <table>
    <thead><tr><th>Asset</th><th>Type</th><th>Max Severity</th><th>Eligible for Submission</th><th>Bounty</th></tr></thead>
    <tbody>
      <tr><td>*.okg.com</td><td>WILDCARD</td><td>Critical</td><td>Yes</td><td>Eligible</td></tr>
      <tr><td>api.okg.com</td><td>URL</td><td>Critical</td><td>Yes</td><td>Eligible</td></tr>
    </tbody>
  </table>
  <h2>Out of Scope</h2>
  <table>
    <thead><tr><th>Asset</th><th>Type</th><th>Max Severity</th><th>Eligible for Submission</th><th>Bounty</th></tr></thead>
    <tbody>
      <tr><td>admin.okg.com</td><td>URL</td><td>None</td><td>Out of scope</td><td>Ineligible</td></tr>
    </tbody>
  </table>
</body></html>`;

const SHOPIFY_INELIGIBLE_HTML = `<!doctype html><html><body>
  <h1>Ineligible Issues</h1>
  <ul>
    <li>Any issue that allows a user to be redirected to an arbitrary URL without user interaction (open redirect), unless it is chained with another vulnerability such as OAuth token theft or account takeover</li>
    <li>Reports against deprecated SDK shopify/shopify-api-php</li>
    <li>Missing security headers (CSP, HSTS, X-Frame-Options)</li>
  </ul>
</body></html>`;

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
  return res.stdout.trim();
}

function startEphemeralHttpServer() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', path: req.url }));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function main() {
  console.log('Running Director ProgramScopeSchema, Email Rules & Freshness Regression Suite...\n');

  await runTest('1. Dec 2026 Gmail rules summary, Manulife freeze window & hourly cadence', async () => {
    assert.strictEqual(DEFAULT_INTERVAL_MINUTES, 60);
    assert.strictEqual(normalizeIntervalMinutes(undefined), 60);
    assert.strictEqual(normalizeIntervalMinutes(60), 60);

    const tmpRoot = makeTempDir('mf_email_rules_');
    try {
      const rlDir = path.join(tmpRoot, 'reports', 'rl_calibration');
      fs.mkdirSync(rlDir, { recursive: true });
      fs.writeFileSync(
        path.join(rlDir, 'hackerone_email_rules.json'),
        JSON.stringify({
          schema: 'rfchunt_hackerone_email_rules_v1',
          testing_freezes: [
            {
              program_handle: 'manulife',
              freeze_start_utc: '2026-12-23T00:00:00Z',
              freeze_end_utc: '2027-01-08T00:00:00Z',
              reason: 'Manulife Year-End Testing Freeze (Dec 22 7PM EST -> Jan 7 7PM EST)',
            },
          ],
          program_roe_overrides: {
            anthropic: {
              required_headers: ['X-HackerOne-Handle'],
              requires_wearehackerone_email: true,
            },
          },
          deprecated_components: ['shopify/shopify-api-php'],
          active_rule_flags: {
            enforce_unchained_open_redirect_block: true,
            enforce_latest_upstream_freshness: true,
            enforce_program_testing_freeze: true,
            enforce_untrusted_taint_and_poc: true,
            enforce_live_api_authz_impact_proof: true,
          },
        }),
        'utf8'
      );

      const summary = loadAndSummarizeEmailRules(tmpRoot, null, new Date('2026-12-25T02:00:00Z'));
      assert.strictEqual(summary.rules_file_present, true);
      assert.strictEqual(summary.dec_2026_advisories.length, 5);

      const byId = Object.fromEntries(summary.dec_2026_advisories.map((a) => [a.id, a]));
      assert.strictEqual(byId.shopify_4337770.report_id, '4337770');
      assert.strictEqual(byId.automattic_4340692.report_id, '4340692');
      assert.strictEqual(byId.anthropic_4317190_roe.report_id, '4317190');
      assert.ok(byId.anthropic_4317190_roe.summary.includes('X-HackerOne-Handle'));
      assert.strictEqual(byId.cloudflare_4337681.report_id, '4337681');
      assert.ok(byId.manulife_testing_freeze.window.includes('Dec 22, 2026'));

      assert.ok(
        isProgramTestingFreezeActive('manulife', summary, new Date('2026-12-25T02:00:00Z')),
        'Manulife freeze must be active on Dec 25, 2026'
      );
      assert.strictEqual(
        isProgramTestingFreezeActive('manulife', summary, new Date('2027-01-09T00:00:00Z')),
        null,
        'Manulife freeze must expire after Jan 7, 2027 7PM EST'
      );
      assert.strictEqual(summary.program_roe_overrides.anthropic.required_headers[0], 'X-HackerOne-Handle');
    } finally {
      removeDirSafe(tmpRoot);
    }
  });

  await runTest('2. Mandatory pre-test ProgramScopeSchema atomic persistence, SSRF guards & fail-closed out-of-scope blocking', async () => {
    assert.strictEqual(bridge.validateProgramHandle('okg'), 'okg');
    assert.throws(() => bridge.validateProgramHandle('-bad'), /Invalid program handle/);
    assert.throws(() => bridge.validateProgramHandle('../etc'), /Invalid program handle/);
    assert.throws(() => bridge.validateExternalPolicyUrl('http://hackerone.com/okg/policy_scopes'), /https:\/\/ required/);
    assert.throws(() => bridge.validateExternalPolicyUrl('https://169.254.169.254/latest/meta-data/'), /SSRF/);
    assert.throws(() => bridge.validateExternalPolicyUrl('https://127.0.0.1/policy'), /SSRF/);

    const tmpReports = makeTempDir('mf_prog_schema_js_');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    try {
      const built = await bridge.buildOrLoadProgramScopeSchemaAsync({
        programHandle: 'okg',
        policyScopesUrl: 'https://hackerone.com/okg/policy_scopes',
        externalPolicyUrls: ['https://www.shopify.com/bugbounty/criteria?q=ineligible-issues'],
        policyScopesHtml: OKG_POLICY_SCOPES_HTML,
        externalPolicyDocs: {
          'https://www.shopify.com/bugbounty/criteria?q=ineligible-issues': SHOPIFY_INELIGIBLE_HTML,
        },
        reportsDir: tmpReports,
        rfchuntRoot: MCP_RFCHUNT,
        allowNetwork: false,
        dryRun: false,
        persist: true,
      });

      assert.strictEqual(built.program_handle, 'okg');
      assert.match(built.schema_sha256, /^[0-9a-f]{64}$/);
      assert.ok(built.schema_path && fs.existsSync(built.schema_path), 'Persisted schema JSON must exist on disk');
      assert.ok(built.markdown.includes('`*.okg.com`'));
      assert.ok(built.markdown.includes('`admin.okg.com`'));

      // Check atomic write leaves zero .tmp files
      const schemaDir = path.dirname(built.schema_path);
      const tmpFiles = fs.readdirSync(schemaDir).filter((f) => f.endsWith('.tmp'));
      assert.deepStrictEqual(tmpFiles, []);

      // Out-of-scope admin.okg.com blocked fail-closed
      const oosEval = await bridge.evaluateTargetAgainstProgramSchemaAsync({
        programHandle: 'okg',
        targetUrl: 'https://admin.okg.com/settings',
        mode: 'live',
        reportsDir: tmpReports,
        rfchuntRoot: MCP_RFCHUNT,
      });
      assert.strictEqual(oosEval.allowed, false, `Expected admin.okg.com blocked: ${JSON.stringify(oosEval)}`);
      assert.strictEqual(oosEval.violatesProgramSchemaRule, true);

      // In-scope api.okg.com permitted
      const inEval = await bridge.evaluateTargetAgainstProgramSchemaAsync({
        programHandle: 'okg',
        targetUrl: 'https://api.okg.com/v1/status',
        mode: 'live',
        reportsDir: tmpReports,
        rfchuntRoot: MCP_RFCHUNT,
      });
      assert.strictEqual(inEval.allowed, true, `Expected api.okg.com allowed: ${JSON.stringify(inEval)}`);
      assert.strictEqual(inEval.violatesProgramSchemaRule, false);

      // @hackerone /inspect-scope command parser
      const inspectRes = await bridge.runInspectScopeSchemaCommandAsync({
        prompt: '/inspect-scope https://hackerone.com/okg/policy_scopes',
        reportsDir: tmpReports,
        rfchuntRoot: MCP_RFCHUNT,
        dryRun: true,
      });
      assert.strictEqual(inspectRes.program_handle, 'okg');
      assert.ok(inspectRes.markdown.includes('@hackerone /inspect-scope'));
      assert.ok(inspectRes.markdown.includes('Schema SHA-256'));
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpReports);
    }
  });

  await runTest('3. verifyTargetFreshnessAndLatestUpstream handles git repo states (clean/pull, shallow, dirty, detached, non-ff) vs live web/API', async () => {
    const tmpWork = makeTempDir('mf_git_fresh_');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    delete process.env.RFCHUNT_OFFLINE;

    const srv = await startEphemeralHttpServer();
    try {
      // 3a. Live web/API-only target (online vs offline port)
      const liveOk = await verifyTargetFreshnessAndLatestUpstream(`http://127.0.0.1:${srv.port}/api/health`);
      assert.strictEqual(liveOk.target_kind, 'live_web_api');
      assert.strictEqual(liveOk.is_git_repo, false);
      assert.strictEqual(liveOk.git_pull_attempted, false);
      assert.strictEqual(liveOk.targetSyncedToLatestUpstream, true);

      const closedSrv = await startEphemeralHttpServer();
      const deadPort = closedSrv.port;
      await closedSrv.close();
      const liveDown = await verifyTargetFreshnessAndLatestUpstream(`http://127.0.0.1:${deadPort}/api/health`, {
        httpTimeoutMs: 1000,
      });
      assert.strictEqual(liveDown.target_kind, 'live_web_api');
      assert.strictEqual(liveDown.targetSyncedToLatestUpstream, false);

      // 3b. Real bare upstream + cloned repo
      const bareRepo = path.join(tmpWork, 'upstream.git');
      const seedRepo = path.join(tmpWork, 'seed');
      const cleanClone = path.join(tmpWork, 'clean_clone');
      const shallowClone = path.join(tmpWork, 'shallow_clone');

      fs.mkdirSync(bareRepo, { recursive: true });
      runGitSync(bareRepo, ['init', '--bare']);
      runGitSync(tmpWork, ['clone', bareRepo, 'seed']);
      fs.writeFileSync(path.join(seedRepo, 'README.md'), 'v1\n', 'utf8');
      runGitSync(seedRepo, ['add', 'README.md']);
      runGitSync(seedRepo, ['commit', '-m', 'init']);
      runGitSync(seedRepo, ['push', 'origin', 'HEAD']);

      runGitSync(tmpWork, ['clone', bareRepo, 'clean_clone']);

      // Advance upstream by 1 commit so clean_clone actually fast-forwards on verify
      fs.writeFileSync(path.join(seedRepo, 'README.md'), 'v2\n', 'utf8');
      runGitSync(seedRepo, ['add', 'README.md']);
      runGitSync(seedRepo, ['commit', '-m', 'v2']);
      runGitSync(seedRepo, ['push', 'origin', 'HEAD']);

      const cleanPull = await verifyTargetFreshnessAndLatestUpstream(cleanClone);
      assert.strictEqual(cleanPull.target_kind, 'git_repo');
      assert.strictEqual(cleanPull.is_git_repo, true);
      assert.strictEqual(cleanPull.git_pull_attempted, true);
      assert.strictEqual(cleanPull.targetSyncedToLatestUpstream, true);
      assert.strictEqual(cleanPull.status, 'pulled');

      // Shallow clone -> fail closed
      runGitSync(tmpWork, ['clone', '--depth', '1', `file://${bareRepo.replace(/\\/g, '/')}`, 'shallow_clone']);
      const shallowRes = await verifyTargetFreshnessAndLatestUpstream(shallowClone);
      assert.strictEqual(shallowRes.is_shallow_clone, true);
      assert.strictEqual(shallowRes.targetSyncedToLatestUpstream, false);
      assert.strictEqual(shallowRes.status, 'shallow_clone');

      // Dirty working tree -> fail closed
      fs.writeFileSync(path.join(cleanClone, 'dirty.txt'), 'uncommitted\n', 'utf8');
      const dirtyRes = await verifyTargetFreshnessAndLatestUpstream(cleanClone);
      assert.strictEqual(dirtyRes.is_dirty_tree, true);
      assert.strictEqual(dirtyRes.targetSyncedToLatestUpstream, false);
      assert.strictEqual(dirtyRes.status, 'dirty_working_tree');
      fs.unlinkSync(path.join(cleanClone, 'dirty.txt'));

      // Detached HEAD -> fail closed
      const headSha = runGitSync(cleanClone, ['rev-parse', 'HEAD']);
      runGitSync(cleanClone, ['checkout', '--detach', headSha]);
      const detachedRes = await verifyTargetFreshnessAndLatestUpstream(cleanClone);
      assert.strictEqual(detachedRes.is_detached_head, true);
      assert.strictEqual(detachedRes.targetSyncedToLatestUpstream, false);
      assert.strictEqual(detachedRes.status, 'detached_head');

      // Return to branch and create non-fast-forward divergence -> fail closed
      const defaultBranch = runGitSync(seedRepo, ['rev-parse', '--abbrev-ref', 'HEAD']);
      runGitSync(cleanClone, ['checkout', defaultBranch]);
      fs.writeFileSync(path.join(cleanClone, 'local_diverge.txt'), 'local\n', 'utf8');
      runGitSync(cleanClone, ['add', 'local_diverge.txt']);
      runGitSync(cleanClone, ['commit', '-m', 'local diverge']);

      fs.writeFileSync(path.join(seedRepo, 'upstream_diverge.txt'), 'remote\n', 'utf8');
      runGitSync(seedRepo, ['add', 'upstream_diverge.txt']);
      runGitSync(seedRepo, ['commit', '-m', 'remote diverge']);
      runGitSync(seedRepo, ['push', 'origin', 'HEAD']);

      const nonFfRes = await verifyTargetFreshnessAndLatestUpstream(cleanClone);
      assert.strictEqual(nonFfRes.targetSyncedToLatestUpstream, false);
      assert.strictEqual(nonFfRes.status, 'pull_failed_non_ff_or_error');
    } finally {
      await srv.close();
      if (prevOffline !== undefined) process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpWork);
    }
  });

  await runTest('4. Lean 4 DraftQualityGate rejects stale checkouts and schema violations via rfchunt_bridge_cli.py', async () => {
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    try {
      const baseFacts = {
        title: 'Unauthenticated SSRF via untrusted target_uri reaching outbound HTTP client',
        cwe: 'CWE-918',
        attacker_entry_point: 'HTTP query parameter target_uri',
        trust_boundary: 'unauthenticated HTTP edge to internal metadata SSRF boundary',
        sink_expression: 'outbound_http_client.fetch_uri(target_uri)',
        taint_path: 'target_uri -> proxy_fetch() -> outbound_http_client.fetch_uri(target_uri)',
        vulnerability_information: 'Untrusted target_uri flows without allowlist validation into outbound_http_client.fetch_uri() SSRF sink (CWE-918).',
        matched_structured_scope: true,
        eligible_for_submission: true,
        explicitly_out_of_scope: false,
        verification_kind: 'runtimeExploit',
        verification_backend: 'poe_container_runner',
        epistemic_status: 'PROVEN_RUNTIME',
        poe_level: 3,
        claimed_poe_level: 3,
        claims_proven_runtime: true,
        poc_verified_runtime: true,
        poc_transcript: 'HTTP/1.1 200 OK\nstdout: SSRF callback received from target_uri via outbound_http_client.fetch_uri()',
        has_multi_engine_corroboration: true,
        has_z3_sat_witness: true,
        has_runtime_boundary_test: true,
        has_untrusted_taint_reachability: true,
        has_reproduced_runtime_poc: true,
        target_synced_to_latest_upstream: false,
        program_schema_parsed: true,
        violates_program_schema_rule: false,
        auto_submit_forbidden: true,
        submission_allowed: false,
        requires_archive: false,
      };
      const staleGate = await bridge.verifyDraftQualityWithLean4Async({
        rfchuntRoot: MCP_RFCHUNT,
        candidateFacts: baseFacts,
      });
      assert.strictEqual(staleGate.passed, false);
      assert.ok(
        staleGate.reasons.includes('stale_checkout_not_synced_to_latest'),
        `Expected stale_checkout_not_synced_to_latest, got ${JSON.stringify(staleGate)}`
      );

      const schemaViolGate = await bridge.verifyDraftQualityWithLean4Async({
        rfchuntRoot: MCP_RFCHUNT,
        candidateFacts: Object.assign({}, baseFacts, {
          target_synced_to_latest_upstream: true,
          violates_program_schema_rule: true,
        }),
      });
      assert.strictEqual(schemaViolGate.passed, false);
      assert.ok(
        schemaViolGate.reasons.includes('violates_program_scope_schema_rule'),
        `Expected violates_program_scope_schema_rule, got ${JSON.stringify(schemaViolGate)}`
      );

      const okGate = await bridge.verifyDraftQualityWithLean4Async({
        rfchuntRoot: MCP_RFCHUNT,
        candidateFacts: Object.assign({}, baseFacts, {
          target_synced_to_latest_upstream: true,
          violates_program_schema_rule: false,
        }),
      });
      assert.strictEqual(okGate.passed, true, `Expected valid draft to pass Lean4 gate: ${JSON.stringify(okGate)}`);
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
    }
  });

  await runTest('5. CyberStrikeAI auto-provision hook triggers when missing & online, refuses when offline or dry-run', async () => {
    const tmpRfc = makeTempDir('mf_cs_prov_hook_');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    try {
      fs.mkdirSync(path.join(tmpRfc, 'tools'), { recursive: true });
      fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
      fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
      fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');

      // Offline refuses
      process.env.RFCHUNT_OFFLINE = '1';
      const offRes = await bridge.ensureCyberStrikeProvisionedIfNeededAsync(tmpRfc, {
        enableCyberStrikeAi: true,
        dryRun: false,
      });
      assert.strictEqual(offRes.attempted, false);
      assert.strictEqual(offRes.reason, 'offline_skipped');

      // Online + dryRun refuses
      delete process.env.RFCHUNT_OFFLINE;
      const dryRes = await bridge.ensureCyberStrikeProvisionedIfNeededAsync(tmpRfc, {
        enableCyberStrikeAi: true,
        dryRun: true,
      });
      assert.strictEqual(dryRes.attempted, false);
      assert.strictEqual(dryRes.reason, 'dry_run_skipped');

      // Online + missing -> invokes cyberstrike-provision hook
      const hookCalls = [];
      const onlineRes = await bridge.ensureCyberStrikeProvisionedIfNeededAsync(tmpRfc, {
        enableCyberStrikeAi: true,
        dryRun: false,
        invokeBridgeCliOverride: async (subcmd, payload) => {
          hookCalls.push({ subcmd, payload });
          return { ok: true, status: 'installed', installed: true };
        },
      });
      assert.strictEqual(onlineRes.attempted, true);
      assert.strictEqual(hookCalls.length, 1);
      assert.strictEqual(hookCalls[0].subcmd, 'cyberstrike-provision');

      // Offline real CLI fail-closed check via runBridgeCliJsonAsync
      process.env.RFCHUNT_OFFLINE = '1';
      await assert.rejects(
        () => bridge.buildOrLoadProgramScopeSchemaAsync({
          programHandle: '../bad',
          rfchuntRoot: MCP_RFCHUNT,
        }),
        /Invalid program handle/
      );
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpRfc);
    }
  });

  await runTest('6. DirectorDaemon Stage 4 blocks out-of-scope target before Stage 5/6 scanning', async () => {
    const tmpDir = makeTempDir('mf_dir_block_');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    try {
      const logDir = path.join(tmpDir, 'logs');
      const fakeRepo = path.join(tmpDir, 'target_repo');
      fs.mkdirSync(fakeRepo, { recursive: true });
      const daemon = new DirectorDaemon({
        rfchuntRoot: MCP_RFCHUNT,
        logDir,
        target: fakeRepo,
        program: 'okg',
        verbose: false,
      });

      const cliCalls = [];
      const mockMcpResults = [];
      const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;
      bridge.invokeRfcHuntMcpToolAsync = async (srv, tool) => {
        mockMcpResults.push(`${srv}.${tool}`);
        if (tool === 'bb_rank_programs') {
          return {
            ranked_programs: [
              {
                handle: 'okg',
                name: 'OKG',
                structured_scopes: [
                  { asset_identifier: '*.okg.com', asset_type: 'WILDCARD', eligible_for_submission: true },
                  { asset_identifier: 'admin.okg.com', asset_type: 'URL', eligible_for_submission: false },
                ],
                policy_text: 'Explicitly out of scope: target_repo',
              },
            ],
          };
        }
        return { status: 'ok' };
      };

      try {
        const report = await daemon.runOnce({
          dryRun: false,
          stages: ['program_rank', 'fast_ooda', 'ensemble_audit'],
          target: 'https://admin.okg.com/admin',
          explicitTarget: true,
          program: 'okg',
          requireProgramScopeSchema: true,
          invokeBridgeCliOverride: async (subcmd, payload) => {
            cliCalls.push({ subcmd, payload });
            if (subcmd === 'program-schema-build') {
              return {
                ok: true,
                program_handle: 'okg',
                schema_sha256: 'abc123',
                schema: { program_handle: 'okg', schema_sha256: 'abc123', in_scope_assets: [], out_of_scope_assets: [] },
              };
            }
            if (subcmd === 'program-schema-evaluate') {
              return {
                ok: true,
                allowed: false,
                schema_parsed: true,
                status: 'blocked_out_of_scope',
                violated_rules: ['out_of_scope:admin.okg.com'],
                rationale: 'admin.okg.com is explicitly out of scope',
              };
            }
            return { ok: true, passed: true, reasons: [] };
          },
        });

        assert.strictEqual(report.programSchemaParsed, true);
        assert.strictEqual(report.violatesProgramSchemaRule, true);
        const s4 = report.stages_executed.find((s) => s.stage === 'program_rank');
        const s5 = report.stages_executed.find((s) => s.stage === 'fast_ooda');
        const s6 = report.stages_executed.find((s) => s.stage === 'ensemble_audit');
        assert.strictEqual(s4.status, 'blocked_program_schema');
        assert.strictEqual(s5.status, 'blocked_program_schema');
        assert.strictEqual(s6.status, 'blocked_program_schema');
        assert.ok(
          !mockMcpResults.includes('rfchunt-bugbounty.bb_run_fast_ooda'),
          'fast_ooda must NOT invoke bb_run_fast_ooda when ProgramScopeSchema blocks target'
        );
        assert.ok(cliCalls.some((c) => c.subcmd === 'program-schema-build'));
        assert.ok(cliCalls.some((c) => c.subcmd === 'program-schema-evaluate'));
      } finally {
        bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
        await daemon.dispose();
      }
    } finally {
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpDir);
    }
  });

  await runTest('7. Copilot dist/ mirrors match IDE/rfchunt_ide_bridge.js and IDE/director_orchestrator.js by SHA-256', async () => {
    const sha256File = (filePath) =>
      crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');

    const pairs = [
      [
        path.join(REPO_ROOT, 'IDE', 'rfchunt_ide_bridge.js'),
        path.join(REPO_ROOT, 'IDE', 'vscode', 'extensions', 'copilot', 'dist', 'rfchunt_ide_bridge.js'),
      ],
      [
        path.join(REPO_ROOT, 'IDE', 'director_orchestrator.js'),
        path.join(REPO_ROOT, 'IDE', 'vscode', 'extensions', 'copilot', 'dist', 'director_orchestrator.js'),
      ],
    ];

    for (const [srcPath, distPath] of pairs) {
      assert.ok(fs.existsSync(srcPath), `Missing IDE source file: ${srcPath}`);
      assert.ok(fs.existsSync(distPath), `Missing Copilot dist mirror: ${distPath}`);
      const srcHash = sha256File(srcPath);
      const distHash = sha256File(distPath);
      assert.strictEqual(
        distHash,
        srcHash,
        `SHA-256 parity mismatch between ${path.relative(REPO_ROOT, srcPath)} (${srcHash}) and ${path.relative(REPO_ROOT, distPath)} (${distHash})`
      );
    }
  });

  await runTest('8. verifyTargetFreshnessAndLatestUpstream preserves default shallow fail-closed AND autoUnshallow+managedCacheReset unshallows 2-commit & 1-commit repos', async () => {
    const tmpWork = makeTempDir('mf_unshallow_');
    const prevOffline = process.env.RFCHUNT_OFFLINE;
    delete process.env.RFCHUNT_OFFLINE;
    try {
      // 8a. 2+ commit upstream repo
      const bareMulti = path.join(tmpWork, 'multi.git');
      const seedMulti = path.join(tmpWork, 'seed_multi');
      const shallowMulti = path.join(tmpWork, 'shallow_multi');
      fs.mkdirSync(bareMulti, { recursive: true });
      runGitSync(bareMulti, ['init', '--bare']);
      runGitSync(tmpWork, ['clone', bareMulti, 'seed_multi']);
      fs.writeFileSync(path.join(seedMulti, 'f.txt'), 'c1\n', 'utf8');
      runGitSync(seedMulti, ['add', 'f.txt']);
      runGitSync(seedMulti, ['commit', '-m', 'c1']);
      fs.writeFileSync(path.join(seedMulti, 'f.txt'), 'c2\n', 'utf8');
      runGitSync(seedMulti, ['add', 'f.txt']);
      runGitSync(seedMulti, ['commit', '-m', 'c2']);
      runGitSync(seedMulti, ['push', 'origin', 'HEAD']);

      runGitSync(tmpWork, ['clone', '--depth', '1', `file://${bareMulti.replace(/\\/g, '/')}`, 'shallow_multi']);
      // Advance upstream while shallow_multi is at c2
      fs.writeFileSync(path.join(seedMulti, 'f.txt'), 'c3\n', 'utf8');
      runGitSync(seedMulti, ['add', 'f.txt']);
      runGitSync(seedMulti, ['commit', '-m', 'c3']);
      runGitSync(seedMulti, ['push', 'origin', 'HEAD']);

      // Default options MUST still fail closed
      const defRes = await verifyTargetFreshnessAndLatestUpstream(shallowMulti);
      assert.strictEqual(defRes.is_shallow_clone, true);
      assert.strictEqual(defRes.targetSyncedToLatestUpstream, false);
      assert.strictEqual(defRes.status, 'shallow_clone');
      assert.strictEqual(defRes.git_pull_attempted, false);

      // With autoUnshallow + managedCacheReset -> unshallows, pulls c3, succeeds
      const unshRes = await verifyTargetFreshnessAndLatestUpstream(shallowMulti, {
        autoUnshallow: true,
        managedCacheReset: true,
      });
      assert.strictEqual(unshRes.is_shallow_clone, false);
      assert.strictEqual(unshRes.targetSyncedToLatestUpstream, true);
      assert.strictEqual(unshRes.unshallowed, true);
      assert.strictEqual(unshRes.git_pull_attempted, true);
      assert.strictEqual(unshRes.status, 'unshallowed_and_pulled');
      assert.strictEqual(fs.readFileSync(path.join(shallowMulti, 'f.txt'), 'utf8').trim(), 'c3');

      // 8b. 1-commit upstream repo
      const bareOne = path.join(tmpWork, 'one.git');
      const seedOne = path.join(tmpWork, 'seed_one');
      const shallowOne = path.join(tmpWork, 'shallow_one');
      fs.mkdirSync(bareOne, { recursive: true });
      runGitSync(bareOne, ['init', '--bare']);
      runGitSync(tmpWork, ['clone', bareOne, 'seed_one']);
      fs.writeFileSync(path.join(seedOne, 'only.txt'), 'v1\n', 'utf8');
      runGitSync(seedOne, ['add', 'only.txt']);
      runGitSync(seedOne, ['commit', '-m', 'only']);
      runGitSync(seedOne, ['push', 'origin', 'HEAD']);
      runGitSync(tmpWork, ['clone', '--depth', '1', `file://${bareOne.replace(/\\/g, '/')}`, 'shallow_one']);

      const oneRes = await verifyTargetFreshnessAndLatestUpstream(shallowOne, {
        autoUnshallow: true,
        managedCacheReset: true,
      });
      assert.strictEqual(oneRes.is_shallow_clone, false);
      assert.strictEqual(oneRes.targetSyncedToLatestUpstream, true);
      assert.strictEqual(oneRes.unshallowed, true);
    } finally {
      if (prevOffline !== undefined) process.env.RFCHUNT_OFFLINE = prevOffline;
      removeDirSafe(tmpWork);
    }
  });

  await runTest('9. Stage 4 multi-candidate fallback skips blocked candidate #1 (without marking audited) and runs Stages 5 & 6 on candidate #2', async () => {
    const tmpDir = makeTempDir('mf_s4_fallback_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const reposCache = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache');
    const cand1Dir = path.join(reposCache, 'anthropic__blocked-repo');
    const cand2Dir = path.join(reposCache, 'shopify__allowed-repo');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(cand1Dir, { recursive: true });
    fs.mkdirSync(cand2Dir, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'rfc_hunt_swarm.py'), 'process.stdout.write(JSON.stringify({ findings: [] }) + "\\n");\n', 'utf8');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;
    const mcpCalls = [];
    bridge.invokeRfcHuntMcpToolAsync = async (srv, tool, args) => {
      mcpCalls.push({ srv, tool, args });
      if (tool === 'bb_rank_programs') {
        return {
          ranked_programs: [
            { handle: 'anthropic', offers_bounties: true, bounty_max_usd: 25000, is_vdp: false },
            { handle: 'shopify', offers_bounties: true, bounty_max_usd: 15000, is_vdp: false },
          ],
        };
      }
      if (tool === 'replenish_hunt_queue') {
        return {
          status: 'ok',
          replenished_targets: [
            { local_path: cand1Dir, program_handle: 'anthropic' },
            { local_path: cand2Dir, program_handle: 'shopify' },
          ],
        };
      }
      if (tool === 'bb_run_fast_ooda') {
        return { status: 'ok', top_candidates: [], stage3_results: [], clusters: [], facts: [] };
      }
      return { status: 'ok', findings: [] };
    };

    const daemon = new DirectorDaemon({
      rfchuntRoot: tmpRfc,
      logDir: path.join(tmpDir, 'logs'),
      workspaceRoot: tmpDir,
      explicitTarget: false,
      verbose: false,
    });
    try {
      const report = await daemon.runOnce({
        dryRun: false,
        explicitTarget: false,
        stages: ['program_rank', 'fast_ooda', 'ensemble_audit'],
        invokeBridgeCliOverride: async (subcmd, payload) => {
          if (subcmd === 'program-schema-build') {
            return {
              ok: true,
              program_handle: payload.program_handle,
              schema_sha256: 'deadbeef'.repeat(8),
              schema: { program_handle: payload.program_handle, schema_sha256: 'deadbeef'.repeat(8) },
            };
          }
          if (subcmd === 'program-schema-evaluate') {
            if (payload.repo_path === cand1Dir) {
              return { ok: true, allowed: false, schema_parsed: true, status: 'blocked_out_of_scope', violated_rules: ['excluded_repo'] };
            }
            return { ok: true, allowed: true, schema_parsed: true, status: 'allowed', violated_rules: [] };
          }
          return { ok: true, passed: true, reasons: [] };
        },
      });

      assert.strictEqual(report.target, cand2Dir);
      assert.strictEqual(report.program, 'shopify');
      assert.strictEqual(report.violatesProgramSchemaRule, false);
      assert.ok(daemon.state.recently_audited_targets.includes('shopify__allowed-repo'));
      assert.ok(!daemon.state.recently_audited_targets.includes('anthropic__blocked-repo'));
      const s4 = report.stages_executed.find((s) => s.stage === 'program_rank');
      const s5 = report.stages_executed.find((s) => s.stage === 'fast_ooda');
      const s6 = report.stages_executed.find((s) => s.stage === 'ensemble_audit');
      assert.strictEqual(s4.status, 'ok');
      assert.strictEqual(s5.status, 'ok');
      assert.strictEqual(s6.status, 'ok');
      assert.ok(mcpCalls.some((c) => c.tool === 'bb_run_fast_ooda' && c.args.target === cand2Dir));
    } finally {
      bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('10. Stage 3 hackerone_vision_cdp returns server_offline and rate_limited_or_transient_error=false when port 5000 is down', async () => {
    const tmpDir = makeTempDir('mf_s3_offline_');
    const closedSrv = await startEphemeralHttpServer();
    const deadPort = closedSrv.port;
    await closedSrv.close();
    const cdpSrv = await startEphemeralHttpServer();

    const daemon = new DirectorDaemon({
      rfchuntRoot: MCP_RFCHUNT,
      logDir: path.join(tmpDir, 'logs'),
      port: deadPort,
      cdpPort: cdpSrv.port,
      verbose: false,
    });
    try {
      const report = await daemon.runOnce({
        dryRun: false,
        stages: ['hackerone_vision_cdp'],
        target: tmpDir,
      });
      const s3 = report.stages_executed.find((s) => s.stage === 'hackerone_vision_cdp');
      assert.strictEqual(s3.status, 'server_offline');
      assert.strictEqual(report.rate_limited_or_transient_error, false);
      assert.ok(s3.key_output.includes(`ModelFusion :${deadPort} offline`));
      assert.ok(s3.key_output.includes(`direct CDP :${cdpSrv.port}=online`));
    } finally {
      await daemon.dispose();
      await cdpSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('11. Stage 7 counts READY_TO_CLICK_SUBMIT.md accurately and distinguishes blocked_program_schema vs skipped_local_only', async () => {
    const tmpDir = makeTempDir('mf_s7_ready_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const h1Dir = path.join(tmpRfc, 'reports', 'hackerone');
    const outAutoDir = path.join(tmpRfc, 'out', 'autonomous_hunt');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(h1Dir, { recursive: true });
    fs.mkdirSync(outAutoDir, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    const realDraftJson = path.join(h1Dir, 'shopify_real_draft.json');
    fs.writeFileSync(realDraftJson, '{"title":"Real Draft"}\n', 'utf8');
    fs.writeFileSync(
      path.join(outAutoDir, 'READY_TO_CLICK_SUBMIT.md'),
      [
        '# Ready To Click Submit',
        '',
        `- **[HIGH] Validated SSRF in webhook handler** (\`${realDraftJson}\`)`,
      ].join('\n'),
      'utf8'
    );

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;
    bridge.invokeRfcHuntMcpToolAsync = async (_srv, tool) => {
      if (tool === 'bb_rank_programs') {
        return { ranked_programs: [{ handle: 'shopify', offers_bounties: true, is_vdp: false }] };
      }
      if (tool === 'bb_synthesize_and_stage_drafts') {
        return { status: 'completed', qa_passed_count: 0, staged_count: 0, filtered_noise_count: 0, staged_drafts: [] };
      }
      return { status: 'ok', findings: [] };
    };

    const daemon = new DirectorDaemon({
      rfchuntRoot: tmpRfc,
      logDir: path.join(tmpDir, 'logs'),
      verbose: false,
    });
    try {
      // 11a. localOnlyDrafts: true -> skipped_local_only + counts READY_TO_CLICK_SUBMIT.md
      const localOnlyRep = await daemon.runOnce({
        dryRun: false,
        localOnlyDrafts: true,
        stages: ['qa_and_handoff'],
        target: tmpDir,
        program: 'shopify',
      });
      assert.strictEqual(localOnlyRep.summary.ready_drafts_count, 1);
      assert.ok(localOnlyRep.summary.ready_md_preview.includes('Validated SSRF in webhook handler'));
      const s7Local = localOnlyRep.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.strictEqual(s7Local.status, 'ok');
      assert.strictEqual(s7Local.details.post_ready_drafts.status, 'skipped_local_only');
      assert.strictEqual(s7Local.details.portal_sync.status, 'skipped_local_only');

      // 11b. Stage 4 blocked -> Stage 7 marks blocked_program_schema instead of skipped_local_only or ok
      const blockedRep = await daemon.runOnce({
        dryRun: false,
        explicitTarget: true,
        target: 'https://admin.shopify.com/internal',
        program: 'shopify',
        stages: ['program_rank', 'qa_and_handoff'],
        invokeBridgeCliOverride: async (subcmd) => {
          if (subcmd === 'program-schema-build') {
            return { ok: true, program_handle: 'shopify', schema_sha256: 'abc', schema: { program_handle: 'shopify' } };
          }
          if (subcmd === 'program-schema-evaluate') {
            return { ok: true, allowed: false, schema_parsed: true, status: 'blocked_out_of_scope', violated_rules: ['out_of_scope'] };
          }
          return { ok: true, passed: true, reasons: [] };
        },
      });
      const s7Blocked = blockedRep.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.strictEqual(s7Blocked.status, 'blocked_program_schema');
      assert.strictEqual(s7Blocked.details.post_ready_drafts.status, 'blocked_program_schema');
      assert.strictEqual(s7Blocked.details.portal_sync.status, 'blocked_program_schema');
      assert.strictEqual(s7Blocked.details.handoff_spec, null);
    } finally {
      bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('12. Unlimited drafts (max_drafts=0 default, 30+ candidates, explicit override), sink verification dedup cache, persistent .env.local discovery & Draft-Only HITL', async () => {
    // 12a. normalizeMaxDrafts & parseCliArgs
    assert.strictEqual(normalizeMaxDrafts(0), 0);
    assert.strictEqual(normalizeMaxDrafts(null), 0);
    assert.strictEqual(normalizeMaxDrafts(undefined), 0);
    assert.strictEqual(normalizeMaxDrafts('0'), 0);
    assert.strictEqual(normalizeMaxDrafts(35), 35, 'Must allow >25 without upper cap');
    assert.strictEqual(normalizeMaxDrafts('100.9'), 100);
    assert.strictEqual(normalizeMaxDrafts(true, 4), 4, 'Rejects boolean via defaultVal');
    assert.strictEqual(normalizeMaxDrafts(false, 4), 4, 'Rejects boolean via defaultVal');
    assert.strictEqual(normalizeMaxDrafts('-5', 4), 4, 'Rejects negative string via defaultVal');
    assert.strictEqual(normalizeMaxDrafts(-2, 4), 4, 'Rejects negative number via defaultVal');
    const cliArgs = parseCliArgs(['--max-drafts', '42']);
    assert.strictEqual(normalizeMaxDrafts(cliArgs['max-drafts'], 0), 42);

    const tmpDir = makeTempDir('mf_unlimited_drafts_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const h1Dir = path.join(tmpRfc, 'reports', 'hackerone');
    const targetRepo = path.join(tmpDir, 'target_repo');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(h1Dir, { recursive: true });
    fs.mkdirSync(path.join(targetRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');

    // 12b. Persistent .env.local discovery & temp-dir isolation (read-only, never mutates process.env)
    const prevH1User = process.env.HACKERONE_API_USERNAME;
    const prevH1Token = process.env.HACKERONE_API_TOKEN;
    const prevUserAlt = process.env.HACKERONE_USERNAME;
    const prevKeyAlt = process.env.HACKERONE_API_KEY;
    delete process.env.HACKERONE_API_USERNAME;
    delete process.env.HACKERONE_API_TOKEN;
    delete process.env.HACKERONE_USERNAME;
    delete process.env.HACKERONE_API_KEY;

    const cdpSrv = await startEphemeralHttpServer();
    const closedSrv = await startEphemeralHttpServer();
    const deadCdpPort = closedSrv.port;
    await closedSrv.close();

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;

    let daemon = null;
    try {
      const envFilesTmp = bridge.resolveHackerOneEnvFiles(tmpRfc);
      assert.strictEqual(envFilesTmp.length, 2, 'Temp-dir rfchuntRoot must stay isolated from user fallback env files');
      const envFilesNonTmp = bridge.resolveHackerOneEnvFiles(path.join('d:', 'nonexistent_rfchunt_dir'));
      assert.ok(envFilesNonTmp.length > 2, 'Non-tmp rfchuntRoot includes persistent user fallback env locations');

      const emptyEnvCheck = bridge.checkHackerOneEnvLocalConfigured(tmpRfc);
      assert.strictEqual(emptyEnvCheck.env_local_exists, false);
      assert.strictEqual(emptyEnvCheck.username_configured, false);
      assert.strictEqual(emptyEnvCheck.token_configured, false);

      const tmpEnvLocal = path.join(tmpRfc, '.env.local');
      fs.writeFileSync(
        tmpEnvLocal,
        'HACKERONE_API_USERNAME="quoted_hunter"\nHACKERONE_API_TOKEN=\'quoted_tok_123\'\nRFCHUNT_GMAIL_ACCESS_TOKEN="gmail_tok_xyz"\n',
        'utf8'
      );
      const loadedVars = bridge.loadPersistentRfcHuntEnvVars(tmpRfc);
      assert.strictEqual(loadedVars.HACKERONE_API_USERNAME, 'quoted_hunter');
      assert.strictEqual(loadedVars.HACKERONE_API_TOKEN, 'quoted_tok_123');
      assert.strictEqual(loadedVars.RFCHUNT_GMAIL_ACCESS_TOKEN, 'gmail_tok_xyz');
      assert.strictEqual(process.env.HACKERONE_API_USERNAME, undefined, 'loadPersistentRfcHuntEnvVars must NOT mutate process.env');
      const configuredEnvCheck = bridge.checkHackerOneEnvLocalConfigured(tmpRfc);
      assert.strictEqual(configuredEnvCheck.env_local_exists, true);
      assert.strictEqual(configuredEnvCheck.username_configured, true);
      assert.strictEqual(configuredEnvCheck.token_configured, true);
      assert.strictEqual(configuredEnvCheck.env_local_path, path.resolve(tmpEnvLocal));
      assert.strictEqual(configuredEnvCheck.source, 'env_file');

      // 12c. runSavePortalDraftsAsync defaults to max_drafts=0 and preserves >25 values
      const portalHelperCalls = [];
      await bridge.runSavePortalDraftsAsync({
        invokeMcpOverride: async (_srv, toolName, toolArgs) => {
          portalHelperCalls.push({ toolName, toolArgs });
          return { status: 'completed', saved_count: 0, auto_submitted: false, results: [] };
        },
      });
      assert.strictEqual(portalHelperCalls[0].toolArgs.max_drafts, 0, 'runSavePortalDraftsAsync defaults to max_drafts=0 (unlimited)');

      await bridge.runSavePortalDraftsAsync({
        max_drafts: 40,
        invokeMcpOverride: async (_srv, toolName, toolArgs) => {
          portalHelperCalls.push({ toolName, toolArgs });
          return { status: 'completed', saved_count: 0, auto_submitted: false, results: [] };
        },
      });
      assert.strictEqual(portalHelperCalls[1].toolArgs.max_drafts, 40, 'runSavePortalDraftsAsync must NOT cap at 25');

      // 12d. 32 verified candidates (including 2 sibling duplicates sharing identical file+line+rule)
      const candidates = [];
      const synthDrafts = [];
      for (let i = 1; i <= 32; i++) {
        const relFile = i <= 3 ? 'src/shared_sink.js' : `src/vuln_${i}.js`;
        const absFile = path.join(targetRepo, relFile);
        if (!fs.existsSync(absFile)) {
          fs.writeFileSync(absFile, `// ${relFile}\n`, 'utf8');
        }
        const lineNum = i <= 3 ? 42 : (10 + i);
        const ruleId = i <= 3 ? 'ssrf-fetch-sink' : `rule-${i}`;
        candidates.push({
          id: `cand_${i}`,
          title: `Finding ${i}`,
          severity: 'HIGH',
          rule_id: ruleId,
          file_path: relFile,
          line: lineNum,
          cwe: 'CWE-918',
          poc_verified: true,
        });
        const draftJsonPath = path.join(h1Dir, `draft_${i}.json`);
        fs.writeFileSync(draftJsonPath, JSON.stringify({ title: `Finding ${i}`, poc_verified: true }), 'utf8');
        synthDrafts.push({
          id: i,
          title: `Finding ${i}`,
          program_handle: 'shopify',
          staged: true,
          json_path: draftJsonPath,
          vulnerability_information: `Summary for finding ${i}`,
        });
      }

      const mcpLog = [];
      bridge.invokeRfcHuntMcpToolAsync = async (_srv, toolName, toolArgs, opts = {}) => {
        mcpLog.push({ tool: toolName, args: toolArgs || {}, opts });
        if (toolName === 'bb_run_fast_ooda') {
          return { status: 'completed', top_candidates: candidates };
        }
        if (toolName === 'plan_language_verification_ladder') {
          return { plan: { steps: ['static', 'runtime'] } };
        }
        if (toolName === 'run_multi_prover_validation') {
          return { status: 'ok', epistemic_status: 'UNCONFIRMED' };
        }
        if (toolName === 'run_evidence_verifier') {
          return {
            status: 'confirmed_runtime',
            annotated_finding: {
              verification_status: 'confirmed_runtime',
              epistemic_status: 'PROVEN_RUNTIME',
              poc_verified_runtime: true,
              verification_backend: 'container_poe',
              evidence_lane: 'exec',
              poe_level: 3,
              poc_transcript: 'HTTP/1.1 200 OK',
            },
          };
        }
        if (toolName === 'bb_synthesize_and_stage_drafts') {
          return {
            status: 'completed',
            qa_passed_count: synthDrafts.length,
            staged_count: synthDrafts.length,
            filtered_noise_count: 0,
            staged_drafts: synthDrafts,
          };
        }
        if (toolName === 'bb_qa_drafts') {
          return { status: 'completed', passed_count: synthDrafts.length, reports: synthDrafts.map((d) => ({ id: d.id, passed: true })) };
        }
        if (toolName === 'post_ready_drafts') {
          return {
            status: 'completed',
            delivery_mode: toolArgs.delivery_mode,
            auto_submitted: false,
            submission_allowed: false,
            staged_count: synthDrafts.length,
            existing_portal_intents_count: synthDrafts.length,
            results: synthDrafts.map((d) => ({ staged: true, program_handle: 'shopify', report_intent_id: 9000 + d.id })),
          };
        }
        if (toolName === 'bb_save_portal_drafts') {
          return {
            status: 'completed',
            auto_submitted: false,
            submission_allowed: false,
            saved_count: synthDrafts.length,
            results: synthDrafts.map((d) => ({ saved: true, program_handle: 'shopify', portal_report_id: String(8000 + d.id) })),
          };
        }
        return { status: 'ok', findings: [] };
      };

      daemon = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir: path.join(tmpDir, 'logs'),
        cdpPort: cdpSrv.port,
        verbose: false,
      });
      const repUnlimited = await daemon.runOnce({
        dryRun: false,
        stages: ['fast_ooda', 'qa_and_handoff'],
        target: targetRepo,
        program: 'shopify',
        enforceLean4DraftGate: false,
      });

      assert.strictEqual(repUnlimited.status, 'ok');
      assert.strictEqual(repUnlimited.submission_allowed, false);
      assert.strictEqual(repUnlimited.auto_submit_forbidden, true);
      assert.strictEqual(repUnlimited.summary.max_drafts, 0);
      assert.strictEqual(repUnlimited.summary.unlimited_drafts, true);
      assert.strictEqual(repUnlimited.summary.staged_count, 32, 'All 32 candidates must be staged without cap');
      assert.strictEqual(repUnlimited.summary.api_drafts_posted, 32, 'All 32 drafts posted via API');
      assert.strictEqual(repUnlimited.summary.portal_saved_count, 32, 'All 32 drafts saved via portal sync');

      const s7 = repUnlimited.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.strictEqual(s7.details.auto_submitted, false);
      assert.strictEqual(s7.details.submission_allowed, false);
      assert.strictEqual(s7.details.auto_submit_forbidden, true);

      // Verify Stage 7a-bis sink verification dedup cache eliminated the 2 duplicate calls (32 -> 30)
      assert.strictEqual(s7.details.pre_staging_verification.candidates_inspected, 32);
      assert.strictEqual(s7.details.pre_staging_verification.sink_cache_hits, 2, 'Two sibling duplicates must hit sinkVerifyCache');
      const evCalls = mcpLog.filter((c) => c.tool === 'run_evidence_verifier');
      assert.strictEqual(evCalls.length, 30, 'run_evidence_verifier must only run once per unique (file, line, rule)');

      const synthCall = mcpLog.find((c) => c.tool === 'bb_synthesize_and_stage_drafts');
      assert.strictEqual(synthCall.args.max_drafts, 0);
      assert.strictEqual(synthCall.args.findings.length, 32);
      assert.strictEqual(synthCall.args.findings[1].epistemic_status, 'PROVEN_RUNTIME', 'Sibling candidate inherits cached epistemic_status');
      assert.strictEqual(synthCall.args.findings[2].poc_verified_runtime, true, 'Sibling candidate inherits cached poc_verified_runtime');
      assert.ok(synthCall.opts.timeoutMs >= 480000, 'Large batch scales synth timeoutMs');

      const postCall = mcpLog.find((c) => c.tool === 'post_ready_drafts');
      assert.strictEqual(postCall.args.max_drafts, 0);
      assert.strictEqual(postCall.opts.timeoutMs, 600000, 'Large batch scales post_ready_drafts timeoutMs');

      const portalCall = mcpLog.find((c) => c.tool === 'bb_save_portal_drafts');
      assert.strictEqual(portalCall.args.max_drafts, 0);
      assert.strictEqual(portalCall.args.staged_draft_paths.length, 32);
      assert.strictEqual(portalCall.opts.timeoutMs, 900000, 'Large batch scales bb_save_portal_drafts timeoutMs');

      // 12e. Explicit maxDrafts: 4 override passes 4 across 7b/7d/7e
      mcpLog.length = 0;
      const repOverride = await daemon.runOnce({
        dryRun: false,
        maxDrafts: 4,
        stages: ['fast_ooda', 'qa_and_handoff'],
        target: targetRepo,
        program: 'shopify',
        enforceLean4DraftGate: false,
      });
      assert.strictEqual(repOverride.summary.max_drafts, 4);
      assert.strictEqual(repOverride.summary.unlimited_drafts, false);
      assert.strictEqual(mcpLog.find((c) => c.tool === 'bb_synthesize_and_stage_drafts').args.max_drafts, 4);
      assert.strictEqual(mcpLog.find((c) => c.tool === 'post_ready_drafts').args.max_drafts, 4);
      assert.strictEqual(mcpLog.find((c) => c.tool === 'bb_save_portal_drafts').args.max_drafts, 4);

      // 12f. Offline CDP with pending drafts sets structured cdp_offline_local_and_api_saved
      const daemonOfflineCdp = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir: path.join(tmpDir, 'logs_offline'),
        cdpPort: deadCdpPort,
        verbose: false,
      });
      try {
        const repCdpOff = await daemonOfflineCdp.runOnce({
          dryRun: false,
          stages: ['fast_ooda', 'qa_and_handoff'],
          target: targetRepo,
          program: 'shopify',
          enforceLean4DraftGate: false,
        });
        const s7Off = repCdpOff.stages_executed.find((s) => s.stage === 'qa_and_handoff');
        assert.strictEqual(s7Off.details.portal_sync.status, 'cdp_offline_local_and_api_saved');
        assert.strictEqual(s7Off.details.portal_sync.auto_submitted, false);
        assert.strictEqual(s7Off.details.portal_sync.submission_allowed, false);
        assert.strictEqual(s7Off.details.portal_sync.auto_submit_forbidden, true);
        assert.strictEqual(s7Off.details.portal_sync.local_staged_count, 32);
        assert.strictEqual(s7Off.details.portal_sync.api_drafts_posted, 32);
        assert.ok(String(s7Off.details.portal_sync.hint || '').includes('More -> Draft'));
      } finally {
        await daemonOfflineCdp.dispose();
      }
    } finally {
      bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      if (prevH1User !== undefined) process.env.HACKERONE_API_USERNAME = prevH1User;
      if (prevH1Token !== undefined) process.env.HACKERONE_API_TOKEN = prevH1Token;
      if (prevUserAlt !== undefined) process.env.HACKERONE_USERNAME = prevUserAlt;
      if (prevKeyAlt !== undefined) process.env.HACKERONE_API_KEY = prevKeyAlt;
      if (daemon) await daemon.dispose();
      await cdpSrv.close();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('13. Stage 7b defers Lean 4 DraftQualityGate until post-synthesis (passing structured_scopes + enforce_lean4_gate) & preserves patch_delta_certified discrepancy fields', async () => {
    // 13a. extractFindingsFromToolResult + normalizeCandidateFinding preserve target_line & patch_delta_certified fields without fabricating taint_source/taint_path
    const extractedDiff = extractFindingsFromToolResult('run_formal_diff_fuzzer', {
      discrepancies: [
        {
          spec_origin: 'rfc9112',
          suite: 'http_framing',
          case_id: 'cl_te_smuggle',
          target_file: 'src/http_parser.py',
          target_line: 88,
          target_symbol: 'parse_chunked_body',
          payload_repr: 'Transfer-Encoding: chunked\\r\\n0\\r\\n\\r\\nGET /admin',
          target_output: 'accepted_smuggled_req',
          epistemic_status: 'PROVEN_RUNTIME',
          patch_delta_certified: true,
          independent_oracle_id: 'rfc9112_oracle',
          patch_delta_result: {
            failed_before_fix: true,
            passed_after_fix: true,
            unpatched_output: '200 OK /admin',
            patched_output: '400 Bad Request',
          },
        },
      ],
    });
    assert.strictEqual(extractedDiff.length, 1);
    const normDiff = normalizeCandidateFinding(extractedDiff[0], 'run_formal_diff_fuzzer');
    assert.strictEqual(normDiff.line, 88);
    assert.strictEqual(normDiff.line_number, 88);
    assert.strictEqual(normDiff.file_path, 'src/http_parser.py');
    assert.strictEqual(normDiff.function_name, 'parse_chunked_body');
    assert.strictEqual(normDiff.poc_verified, true);
    assert.strictEqual(normDiff.poc_verified_runtime, true);
    assert.strictEqual(normDiff.runtime_poe_verified, true);
    assert.strictEqual(normDiff.has_independent_runtime_oracle, true);
    assert.strictEqual(normDiff.verification_backend, 'rfc9112_oracle');
    assert.ok(normDiff.sink_expression.startsWith('parse_chunked_body('));
    assert.ok(normDiff.poc_transcript.includes('spec_origin=rfc9112'));
    assert.ok(normDiff.poc_transcript.includes('unpatched_output=200 OK /admin'));
    assert.ok(normDiff.poc_transcript.includes('patched_output=400 Bad Request'));
    assert.strictEqual(normDiff.taint_source, undefined, 'Must NOT fabricate taint_source');
    assert.strictEqual(normDiff.taint_path, undefined, 'Must NOT fabricate taint_path');

    // 13b. Stage 7b does NOT run Lean 4 pre-synthesis on raw Stage 6 candidates; runs post-synthesis fail-closed double-check
    const tmpDir = makeTempDir('mf_s7b_order_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const h1Dir = path.join(tmpRfc, 'reports', 'hackerone');
    const targetRepo = path.join(tmpDir, 'target_repo');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(h1Dir, { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(targetRepo, 'app.py'), 'print(1)\n', 'utf8');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;
    const callSeq = [];
    let synthArgsCaptured = null;

    bridge.invokeRfcHuntMcpToolAsync = async (_srv, toolName, toolArgs) => {
      callSeq.push(toolName);
      if (toolName === 'bb_rank_programs') {
        return {
          ranked_programs: [
            {
              handle: 'shopify',
              offers_bounties: true,
              is_vdp: false,
              structured_scopes: [
                { asset_identifier: '*.shopify.com', asset_type: 'WILDCARD', eligible_for_submission: true },
              ],
            },
          ],
        };
      }
      if (toolName === 'bb_run_fast_ooda') {
        return {
          status: 'completed',
          top_candidates: [
            { id: 'raw_1', title: 'Candidate One', file_path: 'app.py', line: 1, severity: 'HIGH', poc_verified: true },
            { id: 'raw_2', title: 'Candidate Two Noise', file_path: 'app.py', line: 1, severity: 'LOW' },
          ],
        };
      }
      if (toolName === 'bb_synthesize_and_stage_drafts') {
        synthArgsCaptured = toolArgs;
        return {
          status: 'completed',
          total_input_findings: toolArgs.findings.length,
          qa_passed_count: 2,
          staged_count: 2,
          filtered_noise_count: 0,
          staged_drafts: [
            {
              id: 1,
              title: 'Verified Staged Draft',
              program_handle: 'shopify',
              staged: true,
              json_path: path.join(h1Dir, 'd1.json'),
              vulnerability_information: 'Body 1',
              lean4_quality_gate: { passed: true, kernel_checked: true, reasons: [] },
            },
            {
              id: 2,
              title: 'Unverified Staged Draft',
              program_handle: 'shopify',
              staged: true,
              json_path: path.join(h1Dir, 'd2.json'),
              vulnerability_information: 'Body 2',
            },
          ],
        };
      }
      return { status: 'ok', findings: [] };
    };

    const daemon = new DirectorDaemon({
      rfchuntRoot: tmpRfc,
      logDir: path.join(tmpDir, 'logs'),
      verbose: false,
    });
    const leanCalls = [];
    try {
      const rep = await daemon.runOnce({
        dryRun: false,
        localOnlyDrafts: true,
        explicitTarget: true,
        target: targetRepo,
        program: 'shopify',
        enforceLean4DraftGate: true,
        stages: ['program_rank', 'fast_ooda', 'qa_and_handoff'],
        invokeBridgeCliOverride: async (subcmd, payload) => {
          if (subcmd === 'program-schema-build') {
            return {
              ok: true,
              program_handle: 'shopify',
              schema_sha256: 'abc'.repeat(21) + 'a',
              schema: {
                program_handle: 'shopify',
                in_scope_assets: [{ asset_identifier: '*.shopify.com', asset_type: 'WILDCARD', eligible_for_submission: true }],
              },
            };
          }
          if (subcmd === 'program-schema-evaluate') {
            return { ok: true, allowed: true, schema_parsed: true, status: 'allowed', violated_rules: [] };
          }
          if (subcmd === 'draft-gate-verify') {
            leanCalls.push({ stageSeen: callSeq.includes('bb_synthesize_and_stage_drafts') ? 'post_synth' : 'pre_synth', payload });
            const title = String((payload && payload.title) || '');
            if (title === 'Unverified Staged Draft') {
              return { ok: true, passed: false, kernel_checked: true, reasons: ['missing_runtime_poe'] };
            }
            return { ok: true, passed: true, kernel_checked: true, reasons: [] };
          }
          return { ok: true };
        },
      });

      assert.strictEqual(rep.status, 'ok');
      assert.ok(synthArgsCaptured, 'bb_synthesize_and_stage_drafts must be called');
      assert.strictEqual(synthArgsCaptured.findings.length, 2, 'ALL 2 non-blocked candidates must reach synthesizer without pre-synth Lean4 killing them');
      assert.strictEqual(synthArgsCaptured.enforce_lean4_gate, true);
      assert.ok(Array.isArray(synthArgsCaptured.structured_scopes) && synthArgsCaptured.structured_scopes.length === 1);
      assert.ok(leanCalls.every((c) => c.stageSeen === 'post_synth'), `Expected zero pre-synth Lean4 calls, got: ${JSON.stringify(leanCalls.map((c) => c.stageSeen))}`);
      assert.strictEqual(leanCalls.length, 1, 'Post-synth Lean4 fallback runs only on draft missing lean4_quality_gate');
      assert.strictEqual(rep.summary.staged_count, 1, 'Post-synth Lean4 rejection reduces staged_count from 2 to 1');
      const s7 = rep.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.strictEqual(s7.details.lean4_draft_gates.length, 2);
      assert.strictEqual(s7.details.lean4_draft_gates[0].passed, true);
      assert.strictEqual(s7.details.lean4_draft_gates[1].passed, false);
      assert.strictEqual(s7.details.synthesize_and_stage.staged_drafts.length, 1);
      assert.strictEqual(s7.details.synthesize_and_stage.staged_drafts[0].title, 'Verified Staged Draft');
    } finally {
      bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('14. Cooldown ONLY on violation/block/rate-limit (15s clean breather), hourly 60m Gmail RL cache, and continuous draft staging', async () => {
    assert.strictEqual(DEFAULT_CLEAN_CYCLE_BREATHER_SEC, 15);
    assert.strictEqual(GMAIL_RL_SYNC_INTERVAL_MINUTES, 60);

    const tmpDir = makeTempDir('mf_clean_breather_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const targetRepo = path.join(tmpDir, 'target_repo');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(targetRepo, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;
    let gmailCalls = 0;
    let portalSyncCalls = 0;

    bridge.invokeRfcHuntMcpToolAsync = async (_srv, toolName) => {
      if (toolName === 'art_sync_gmail_hackerone_rl') {
        gmailCalls++;
        return { status: 'ok', events_parsed: 1, new_events_ingested: 0, private_invitations_count: 0 };
      }
      if (toolName === 'bb_rank_programs') {
        return { ranked_programs: [{ handle: 'shopify', offers_bounties: true, is_vdp: false }] };
      }
      if (toolName === 'bb_synthesize_and_stage_drafts') {
        return {
          status: 'completed',
          qa_passed_count: 1,
          staged_count: 1,
          filtered_noise_count: 0,
          staged_drafts: [{ id: 1, title: 'Clean Draft', staged: true, vulnerability_information: 'Body' }],
        };
      }
      if (toolName === 'post_ready_drafts') {
        portalSyncCalls++;
        return { status: 'completed', auto_submitted: false, staged_count: 1, results: [{ staged: true, program_handle: 'shopify' }] };
      }
      return { status: 'ok', findings: [] };
    };

    const sleepWaitsClean = [];
    const sleepWaitsViol = [];
    let daemonClean = null;
    let daemonViol = null;

    try {
      // 14a. Clean 24/7 loop (NO explicit intervalMinutes) -> 15s breather between cycles + Gmail cached on Cycle #2
      daemonClean = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir: path.join(tmpDir, 'logs_clean'),
        verbose: true,
        sleepHook: async (ms) => {
          sleepWaitsClean.push(ms);
          await new Promise((r) => setTimeout(r, 10));
        },
      });
      await daemonClean.start247({
        target: targetRepo,
        program: 'shopify',
        maxCycles: 2,
        stages: ['gmail_rl_sync', 'qa_and_handoff'],
      });
      const dl1 = Date.now() + 8000;
      while (Date.now() < dl1 && daemonClean.state.loop_state !== 'stopped') {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(daemonClean.state.loop_state, 'stopped');
      assert.strictEqual(daemonClean.state.cycle_number, 2);
      assert.deepStrictEqual(sleepWaitsClean, [15000], 'Clean cycle without explicit intervalMinutes must use 15s breather, NOT 60m');
      assert.strictEqual(gmailCalls, 1, 'Cycle #2 must reuse cached Gmail RL sync (<60m cadence)');
      assert.strictEqual(portalSyncCalls, 2, 'Both clean cycles continue posting drafts (Draft-Only HITL)');
      assert.strictEqual(daemonClean.state.submission_allowed, false);
      assert.strictEqual(daemonClean.state.auto_submit_forbidden, true);
      const s2Cache = daemonClean.state.last_report.stages_executed.find((s) => s.stage === 'gmail_rl_sync');
      assert.ok(s2Cache && s2Cache.key_output.includes('cached (<60m Gmail cadence)'));

      // 14b. Violation/block cycle -> enters full 60m violation cooldown
      daemonViol = new DirectorDaemon({
        rfchuntRoot: tmpRfc,
        logDir: path.join(tmpDir, 'logs_viol'),
        verbose: true,
        sleepHook: async (ms) => {
          sleepWaitsViol.push(ms);
          await new Promise((r) => setTimeout(r, 10));
        },
      });
      let violCycle = 0;
      daemonViol._executeCycle = async () => {
        violCycle++;
        daemonViol.state.cycle_number++;
        return {
          status: 'ok',
          violatesProgramSchemaRule: violCycle === 1,
          rate_limited_or_transient_error: false,
          stages_executed: violCycle === 1 ? [{ stage: 'program_rank', status: 'blocked_program_schema' }] : [],
        };
      };
      await daemonViol.start247({ maxCycles: 2 });
      const dl2 = Date.now() + 8000;
      while (Date.now() < dl2 && daemonViol.state.loop_state !== 'stopped') {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.strictEqual(daemonViol.state.loop_state, 'stopped');
      assert.deepStrictEqual(sleepWaitsViol, [60 * 60 * 1000], 'Violation/blocked cycle must enter full 60m cooldown');
    } finally {
      bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      if (daemonClean) await daemonClean.dispose();
      if (daemonViol) await daemonViol.dispose();
      removeDirSafe(tmpDir);
    }
  });

  await runTest('15. Aggressive hardware-aware concurrency, live DAG throttling, parallel pre-hunt ProgramScopeSchema batching, and concurrent Stage 7a-bis sink verification', async () => {
    // 15a. computeAdaptiveConcurrency aggressive vs backward-compatible non-aggressive mode
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ freeRamGb: 32, cpuBusyPct: 20, physicalCores: 8 }), 4);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ aggressive: true, freeRamGb: 4.5, cpuBusyPct: 10, physicalCores: 8, logicalCores: 16 }), 1);
    assert.strictEqual(bridge.computeAdaptiveConcurrency({ aggressive: true, freeRamGb: 32, cpuBusyPct: 85, physicalCores: 8, logicalCores: 16 }), 1);
    const modLaptop = bridge.computeAdaptiveConcurrency({ aggressive: true, freeRamGb: 12, cpuBusyPct: 20, physicalCores: 8, logicalCores: 16 });
    assert.ok(modLaptop >= 2 && modLaptop <= 4, `12 GB laptop aggressive concurrency must be <=4 (got ${modLaptop})`);
    const hiWorkstation = bridge.computeAdaptiveConcurrency({ aggressive: true, freeRamGb: 48, cpuBusyPct: 20, physicalCores: 8, logicalCores: 16 });
    assert.strictEqual(hiWorkstation, 12, '48 GB 16-thread workstation aggressive concurrency scales to floor(16*0.75)=12');

    // 15b. runStage6Dag live getDynamicMaxConcurrent scales up & throttles down while keeping dbWriter exclusion
    let dynLimit = 4;
    let curDb = 0;
    let maxDb = 0;
    let curInFlight = 0;
    let peakInFlight = 0;
    const dagSpecs = [
      { tool: 'mantis_scan', priority: 90 },
      { tool: 'rea_analyze_surface', priority: 89 },
      { tool: 'raptor_scan_project', priority: 80 },
      { tool: 'run_pqc_cbom_scan', priority: 79 },
      { tool: 'run_physics_code_field_audit', priority: 78 },
      { tool: 'run_web_llm_security_audit', priority: 77 },
    ];
    const dagRes = await runStage6Dag(dagSpecs, async (spec) => {
      const isDb = spec.tool === 'mantis_scan' || spec.tool === 'rea_analyze_surface';
      curInFlight++;
      peakInFlight = Math.max(peakInFlight, curInFlight);
      if (isDb) {
        curDb++;
        maxDb = Math.max(maxDb, curDb);
      }
      await new Promise((r) => setTimeout(r, 20));
      if (spec.tool === 'raptor_scan_project') {
        dynLimit = 1; // throttle down mid-run
      }
      if (isDb) curDb--;
      curInFlight--;
      return { tool: spec.tool, status: 'ok' };
    }, {
      maxConcurrent: 4,
      getDynamicMaxConcurrent: () => dynLimit,
    });
    assert.strictEqual(dagRes.length, dagSpecs.length);
    assert.strictEqual(maxDb, 1, 'dbWriterTools mutual exclusion preserved under dynamic concurrency');
    assert.ok(peakInFlight >= 2, `Expected parallel DAG burst >=2, got ${peakInFlight}`);

    // 15c. Stage 4 pre-hunt ProgramScopeSchema batching builds all ranked programs once, enforces automated_scanning_prohibited, and Stage 7a-bis verifies unique sinks concurrently
    const tmpDir = makeTempDir('mf_prehunt_s7_conc_');
    const tmpRfc = path.join(tmpDir, 'rfchunt');
    const reposCache = path.join(tmpRfc, 'out', 'autonomous_hunt', 'repos_cache');
    const repoBlocked = path.join(reposCache, 'prog_blocked__app');
    const repoAllowed = path.join(reposCache, 'prog_allowed__app');
    fs.mkdirSync(path.join(tmpRfc, 'engine'), { recursive: true });
    fs.mkdirSync(repoBlocked, { recursive: true });
    fs.mkdirSync(repoAllowed, { recursive: true });
    fs.writeFileSync(path.join(tmpRfc, 'mcp_server.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'host_containment.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(tmpRfc, 'engine', 'program_scope_schema.py'), '# marker\n', 'utf8');
    fs.writeFileSync(path.join(repoAllowed, 'vuln.py'), 'print(1)\n', 'utf8');

    const prevOffline = process.env.RFCHUNT_OFFLINE;
    process.env.RFCHUNT_OFFLINE = '1';
    const origInvokeMcp = bridge.invokeRfcHuntMcpToolAsync;
    const schemaBuilds = [];
    const schemaEvals = [];
    const s7VerifyOrder = [];

    bridge.invokeRfcHuntMcpToolAsync = async (_srv, toolName, toolArgs) => {
      if (toolName === 'bb_rank_programs') {
        return {
          ranked_programs: [
            { handle: 'prog_blocked', offers_bounties: true, is_vdp: false },
            { handle: 'prog_allowed', offers_bounties: true, is_vdp: false },
          ],
        };
      }
      if (toolName === 'replenish_hunt_queue') {
        return {
          status: 'ok',
          replenished_targets: [
            { local_path: repoBlocked, program_handle: 'prog_blocked' },
            { local_path: repoAllowed, program_handle: 'prog_allowed' },
          ],
        };
      }
      if (toolName === 'bb_run_fast_ooda') {
        return {
          status: 'completed',
          top_candidates: [
            { id: 'c1', title: 'Sink A1', file_path: 'vuln.py', line: 1, rule_id: 'r_a', severity: 'HIGH' },
            { id: 'c2', title: 'Sink A2 dup', file_path: 'vuln.py', line: 1, rule_id: 'r_a', severity: 'HIGH' },
            { id: 'c3', title: 'Sink B', file_path: 'vuln.py', line: 10, rule_id: 'r_b', severity: 'HIGH' },
          ],
        };
      }
      if (toolName === 'plan_language_verification_ladder' || toolName === 'run_multi_prover_validation') {
        s7VerifyOrder.push(`${toolName}:${toolArgs.finding.id}`);
        return { status: 'ok', plan: { steps: ['static'] }, epistemic_status: 'UNCONFIRMED' };
      }
      if (toolName === 'run_evidence_verifier') {
        s7VerifyOrder.push(`run_evidence_verifier:${toolArgs.finding.id}`);
        return {
          status: 'confirmed_runtime',
          annotated_finding: {
            verification_status: 'confirmed_runtime',
            epistemic_status: 'PROVEN_RUNTIME',
            poc_verified_runtime: true,
            poe_level: 3,
            poc_transcript: 'OK',
          },
        };
      }
      if (toolName === 'bb_synthesize_and_stage_drafts') {
        return { status: 'completed', qa_passed_count: 0, staged_count: 0, filtered_noise_count: 0, staged_drafts: [] };
      }
      return { status: 'ok', findings: [] };
    };

    const daemon = new DirectorDaemon({
      rfchuntRoot: tmpRfc,
      logDir: path.join(tmpDir, 'logs'),
      workspaceRoot: tmpDir,
      explicitTarget: false,
      verbose: false,
    });
    try {
      const rep = await daemon.runOnce({
        dryRun: false,
        explicitTarget: false,
        localOnlyDrafts: true,
        enforceLean4DraftGate: false,
        stages: ['program_rank', 'fast_ooda', 'qa_and_handoff'],
        invokeBridgeCliOverride: async (subcmd, payload) => {
          if (subcmd === 'program-schema-build') {
            schemaBuilds.push(payload.program_handle);
            const isBlocked = payload.program_handle === 'prog_blocked';
            return {
              ok: true,
              program_handle: payload.program_handle,
              schema_sha256: 'deadbeef'.repeat(8),
              schema: {
                program_handle: payload.program_handle,
                schema_sha256: 'deadbeef'.repeat(8),
                testing_constraints: {
                  automated_scanning_prohibited: isBlocked,
                  max_rps: isBlocked ? 0 : 2,
                  required_headers: isBlocked ? [] : ['X-HackerOne-Research'],
                },
              },
            };
          }
          if (subcmd === 'program-schema-evaluate') {
            schemaEvals.push(payload.program_handle);
            return { ok: true, allowed: true, schema_parsed: true, status: 'allowed', violated_rules: [] };
          }
          return { ok: true, passed: true, reasons: [] };
        },
      });

      assert.strictEqual(rep.status, 'ok');
      assert.strictEqual(schemaBuilds.filter((h) => h === 'prog_blocked').length, 1, 'prog_blocked built once in pre-hunt batch');
      assert.strictEqual(schemaBuilds.filter((h) => h === 'prog_allowed').length, 1, 'prog_allowed built once and reused in O(1)');
      assert.strictEqual(rep.program, 'prog_allowed', 'prog_blocked excluded by pre-hunt automated_scanning_prohibited rule');
      assert.strictEqual(rep.target, repoAllowed);
      const s4 = rep.stages_executed.find((s) => s.stage === 'program_rank');
      assert.strictEqual(s4.details.pre_hunt_program_schemas.programs, 2);
      assert.strictEqual(s4.details.pre_hunt_program_schemas.blocked_by_rules, 1);
      assert.deepStrictEqual(s4.details.testing_constraints.required_headers, ['X-HackerOne-Research']);

      const s7 = rep.stages_executed.find((s) => s.stage === 'qa_and_handoff');
      assert.strictEqual(s7.details.pre_staging_verification.candidates_inspected, 3);
      assert.strictEqual(s7.details.pre_staging_verification.sink_cache_hits, 1, 'Duplicate c2 must hit sink group dedup');
      assert.strictEqual(s7.details.pre_staging_verification.evidence_verifiers_count, 2, 'Only 2 unique sinks verified');
      assert.ok(s7VerifyOrder.indexOf('run_multi_prover_validation:c1') < s7VerifyOrder.indexOf('run_evidence_verifier:c1'));
    } finally {
      bridge.invokeRfcHuntMcpToolAsync = origInvokeMcp;
      if (prevOffline === undefined) delete process.env.RFCHUNT_OFFLINE;
      else process.env.RFCHUNT_OFFLINE = prevOffline;
      await daemon.dispose();
      removeDirSafe(tmpDir);
    }
  });

  console.log('\n======================================================================');
  console.log(`Director ProgramScope & Freshness Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
