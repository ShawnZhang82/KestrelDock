#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Explicit P10.6 security regression allowlist. Keep this list narrow, reviewed,
// and fail-closed: a missing compiled test must fail the gate rather than silently
// reducing coverage. The full suite remains the default when --security is absent.
const SECURITY_TEST_FILES = Object.freeze([
  'role-policy/policy.test.js',
  'integration/agent-workflow-store.test.js',
  'integration/agent-quality-store.test.js',
  'integration/agent-registry-audit.test.js',
  'integration/dispatcher.test.js',
  'integration/external-workers.test.js',
  'integration/installer.test.js',
  'integration/mcp-pool.test.js',
  'integration/phase4-cross-platform.test.js',
  'integration/remote-federation.test.js',
  'integration/reviewer-hardening.test.js',
  'integration/retry-affinity.test.js',
  'integration/role-groups.test.js',
  'integration/state-store.test.js',
  'integration/tester.test.js',
  'integration/web.test.js',
  'integration/writer-approval.test.js',
  'unit/lifecycle-manager.test.js',
  'unit/lifecycle-policy.test.js',
  'unit/log-manager.test.js',
  'unit/role-queue-policy.test.js',
  'unit/run-asset-registry.test.js',
  'unit/agent-capability-profile.test.js',
  'unit/agent-registry.test.js',
  'unit/agent-routing.test.js',
  'unit/agent-workflow.test.js',
  'unit/agent-quality-metrics.test.js',
  'unit/sandbox-cleanup.test.js',
  'unit/sandbox-paths.test.js',
  'unit/sandbox-tempdir.test.js',
  'unit/scheduler-recovery.test.js',
  'unit/secret-hygiene.test.js',
  'unit/task-recovery.test.js',
  'unit/tool-permissions.test.js',
]);

/**
 * Hermetic test runner: isolates unit & integration tests from the user's live
 * `~/.kestreldock/roles` and `~/.kestreldock/mcp_servers.yaml` overrides.
 */
// Keep test temp files inside the active project/worktree. Worker sandboxes
// intentionally restrict host /tmp and protect ~/.kestreldock state; the current
// worktree is the explicitly authorized writable root for this test run.
const safeTmpBase = fs.realpathSync(process.cwd());
const tmpRoot = fs.mkdtempSync(path.join(safeTmpBase, '.kestreldock-test-env-'));

function collectTestFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectTestFiles(full, out);
    } else if (entry.name.endsWith('.test.js')) {
      out.push(full);
    }
  }
  return out;
}

try {
  const distTestsRoot = path.resolve('dist', 'tests');
  const securityMode = process.argv.includes('--security');
  const testFiles = securityMode
    ? SECURITY_TEST_FILES.map((relativePath) => path.resolve(distTestsRoot, relativePath))
    : collectTestFiles(distTestsRoot).sort();
  const missingTestFiles = testFiles.filter((file) => !fs.existsSync(file));
  const outsideTestFiles = testFiles.filter((file) => !file.startsWith(`${distTestsRoot}${path.sep}`));
  if (missingTestFiles.length > 0 || outsideTestFiles.length > 0) {
    throw new Error(
      `Test selection is invalid. Missing: ${missingTestFiles.map((file) => path.relative(distTestsRoot, file)).join(', ') || 'none'}; outside root: ${outsideTestFiles.length}`,
    );
  }
  if (securityMode) {
    console.log(`[security] Running ${testFiles.length} allowlisted security regression files`);
  }
  const res = spawnSync(process.execPath, ['--test', ...testFiles], {
    stdio: 'inherit',
    env: {
      ...process.env,
      TMPDIR: safeTmpBase,
      TMP: safeTmpBase,
      TEMP: safeTmpBase,
      KESTRELDOCK_USER_ROLES_DIR: path.join(tmpRoot, 'roles'),
      KESTRELDOCK_MCP_SERVERS_FILE: path.join(tmpRoot, 'mcp_servers.yaml'),
      KESTRELDOCK_AGENTS_FILE: path.join(tmpRoot, 'agents.yaml'),
    },
  });
  process.exitCode = res.status ?? 1;
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
