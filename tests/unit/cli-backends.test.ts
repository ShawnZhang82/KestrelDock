import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();
const CLI = path.join(REPO_ROOT, 'dist/dispatcher/cli/index.js');

function runCli(args: string[]) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-cli-backends-'));
  try {
    return spawnSync(process.execPath, [CLI, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        KESTRELDOCK_DATA_DIR: dataDir,
        KESTRELDOCK_BACKENDS_FILE: path.join(dataDir, 'backends.yaml'),
        NODE_NO_WARNINGS: '1',
      },
    });
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test('backends list and health use the first positional as the subcommand', () => {
  for (const subcommand of ['list', 'health']) {
    const result = runCli(['backends', subcommand]);
    assert.equal(result.status, 0, result.stderr);
    const snapshot = JSON.parse(result.stdout) as { backends?: unknown[] };
    assert.ok(Array.isArray(snapshot.backends));
  }
});

test('backends probe reads the backend name and model flag at the correct positions', () => {
  const missingName = runCli(['backends', 'probe']);
  assert.notEqual(missingName.status, 0);
  assert.match(missingName.stderr, /Usage: kdk backends probe <backend_name>/);

  const result = runCli([
    'backends',
    'probe',
    'missing_backend',
    '--model',
    'qwen/qwen4-35b-a3b',
    '--force',
  ]);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stderr, /Unknown backends subcommand/);
  assert.match(result.stderr, /missing_backend/);
});

test('backends model enable and disable read action, backend and model at the correct positions', () => {
  for (const action of ['enable', 'disable']) {
    const missingArgs = runCli(['backends', 'model', action]);
    assert.notEqual(missingArgs.status, 0);
    assert.match(missingArgs.stderr, /Usage: kdk backends model enable\|disable/);

    const result = runCli(['backends', 'model', action, 'missing_backend', 'qwen/qwen4-35b-a3b']);
    assert.notEqual(result.status, 0);
    assert.doesNotMatch(result.stderr, /Unknown backends subcommand/);
    assert.match(result.stderr, /missing_backend/);
  }
});
