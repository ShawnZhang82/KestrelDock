#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Explicit, hermetic security regression gate.
 * Keep this file list reviewable: adding/removing coverage is an intentional security decision.
 */
const SECURITY_TEST_FILES = [
  'role-policy/policy.test.js',
  'unit/lifecycle-manager.test.js',
  'unit/lifecycle-policy.test.js',
  'unit/tool-permissions.test.js',
  'unit/sandbox-cleanup.test.js',
  'unit/sandbox-paths.test.js',
  'unit/sandbox-tempdir.test.js',
  'unit/secret-hygiene.test.js',
  'unit/log-manager.test.js',
  'unit/run-asset-registry.test.js',
  'unit/task-recovery.test.js',
  'unit/scheduler-recovery.test.js',
  'integration/phase4-cross-platform.test.js',
  'integration/external-workers.test.js',
  'integration/mcp-pool.test.js',
  'integration/remote-federation.test.js',
  'integration/state-store.test.js',
  'integration/dispatcher.test.js',
  'integration/web.test.js',
  'integration/reviewer-hardening.test.js',
  'integration/retry-affinity.test.js',
  'integration/role-groups.test.js',
  'integration/writer-approval.test.js',
  'integration/tester.test.js',
];

const safeTmpBase = fs.realpathSync(process.cwd());
const testConfigRoot = fs.mkdtempSync(path.join(safeTmpBase, '.kestreldock-security-test-env-'));

try {
  const testFiles = SECURITY_TEST_FILES.map((relative) => path.join(safeTmpBase, 'dist', 'tests', relative));
  const missing = testFiles.filter((file) => !fs.existsSync(file));
  if (missing.length > 0) {
    console.error('Security regression suite is incomplete; build or restore these compiled tests:');
    for (const file of missing) console.error(` - ${path.relative(safeTmpBase, file)}`);
    process.exitCode = 1;
  } else {
    console.log(`Running ${testFiles.length} explicit security regression files.`);
    const result = spawnSync(process.execPath, ['--test', ...testFiles], {
      stdio: 'inherit',
      env: {
        ...process.env,
        TMPDIR: safeTmpBase,
        TMP: safeTmpBase,
        TEMP: safeTmpBase,
        KESTRELDOCK_USER_ROLES_DIR: path.join(testConfigRoot, 'roles'),
        KESTRELDOCK_MCP_SERVERS_FILE: path.join(testConfigRoot, 'mcp_servers.yaml'),
      },
    });
    if (result.error) {
      console.error(`Failed to start security regression tests: ${result.error.message}`);
      process.exitCode = 1;
    } else {
      process.exitCode = result.status ?? 1;
    }
  }
} finally {
  fs.rmSync(testConfigRoot, { recursive: true, force: true });
}
