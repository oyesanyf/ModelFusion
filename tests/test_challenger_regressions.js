'use strict';

/**
 * tests/test_challenger_regressions.js
 * Deterministic regression tests authored by Gate 2 Empirical Challenger
 * for reproducible bugs discovered during Gate 2 probing.
 */

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function testIdeBridgeDistParityAndFlagValidation() {
  const authPath = path.join(REPO_ROOT, 'IDE', 'rfchunt_ide_bridge.js');
  const distPath = path.join(REPO_ROOT, 'IDE', 'vscode', 'extensions', 'copilot', 'dist', 'rfchunt_ide_bridge.js');
  const authSha = sha256File(authPath);
  const distSha = sha256File(distPath);
  assert.strictEqual(
    distSha,
    authSha,
    `IDE/vscode/extensions/copilot/dist/rfchunt_ide_bridge.js (${distSha.slice(0, 12)}) must match IDE/rfchunt_ide_bridge.js (${authSha.slice(0, 12)})`
  );

  const distBridge = require(distPath);
  assert.throws(
    () => distBridge.validateProgramHandle('-flag'),
    /Invalid program handle/,
    'dist/rfchunt_ide_bridge.js must reject leading-dash handles like -flag'
  );
}

function testCliBrowserDirectUrlMustNotBypassSsrfValidation() {
  const mainRsPath = path.join(REPO_ROOT, 'crates', 'cli', 'src', 'main.rs');
  const mainRs = fs.readFileSync(mainRsPath, 'utf8');

  const marker = 'let is_structured_browser_cmd = matches!(';
  const idx = mainRs.indexOf(marker);
  assert.ok(idx > 0, 'Expected CLI --browser handler in crates/cli/src/main.rs');
  const block = mainRs.slice(idx, idx + 2200);

  // In the raw CLI --browser handler, bare URLs (e.g. http://169.254.169.254/latest/meta-data/
  // or file:///etc/passwd) must NOT bypass execute_browser_command / validate_general_browser_url
  // and pass directly into launch_hugos_browser(launch_url) / suite.navigate(task_clean).
  assert.ok(
    block.includes('validate_general_browser_url') ||
      !block.includes('task_clean.starts_with("file://")'),
    'CLI --browser handler must not permit file:// or unvalidated IMDS URLs to reach launch_hugos_browser/suite.navigate'
  );
}

function main() {
  const tests = [
    ['IDE/rfchunt_ide_bridge.js == dist/rfchunt_ide_bridge.js & -flag rejection', testIdeBridgeDistParityAndFlagValidation],
    ['CLI --browser handler blocks IMDS/file:// via validate_general_browser_url', testCliBrowserDirectUrlMustNotBypassSsrfValidation],
  ];

  let failures = 0;
  for (const [name, fn] of tests) {
    try {
      fn();
      console.log(`PASS: ${name}`);
    } catch (err) {
      failures++;
      console.error(`FAIL: ${name}\n  ${err && err.message ? err.message : err}`);
    }
  }
  if (failures > 0) {
    process.exit(1);
  }
}

main();
