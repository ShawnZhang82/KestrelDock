#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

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
  const testFiles = collectTestFiles(path.resolve('dist', 'tests')).sort();
  const res = spawnSync(process.execPath, ['--test', ...testFiles], {
    stdio: 'inherit',
    env: {
      ...process.env,
      TMPDIR: safeTmpBase,
      TMP: safeTmpBase,
      TEMP: safeTmpBase,
      KESTRELDOCK_USER_ROLES_DIR: path.join(tmpRoot, 'roles'),
      KESTRELDOCK_MCP_SERVERS_FILE: path.join(tmpRoot, 'mcp_servers.yaml'),
    },
  });
  process.exitCode = res.status ?? 1;
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
