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
  normalizeIntervalMinutes,
  loadAndSummarizeEmailRules,
  isProgramTestingFreezeActive,
  verifyTargetFreshnessAndLatestUpstream,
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

  console.log('\n======================================================================');
  console.log(`Director ProgramScope & Freshness Results: ${passed}/${passed + failed} passed`);
  console.log('======================================================================');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
