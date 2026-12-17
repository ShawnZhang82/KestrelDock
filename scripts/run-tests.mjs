#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Hermetic test runner: isolates unit & integration tests from the user's live
 * `~/.kestreldock/roles` and `~/.kestreldock/mcp_servers.yaml` overrides.
 */
const safeTmpBase =
  process.platform === 'win32'
    ? process.env['TEMP'] ?? process.env['TMP'] ?? os.tmpdir()
    : '/tmp';
const tmpRoot = fs.mkdtempSync(path.join(safeTmpBase, 'kestreldock-test-env-'));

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
