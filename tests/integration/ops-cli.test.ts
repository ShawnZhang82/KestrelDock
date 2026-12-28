import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const REPO_ROOT = process.cwd();
const CLI = path.join(REPO_ROOT, 'dist/dispatcher/cli/index.js');
const REAL_OPS_AUTONOMY_FILE = path.join(os.homedir(), '.kestreldock', 'ops-autonomy.yaml');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

function runCli(args: string[], tmpHome: string): CliResult {
  const env: Record<string, string> = {
    ...process.env,
    HOME: tmpHome,
    KDK_DISABLE_SCHEDULER: '1',
    NODE_NO_WARNINGS: '1',
  } as Record<string, string>;
  // The test brief isolates via HOME; make sure no outer env override points
  // userDataDir back at the real home directory.
  delete env['KESTRELDOCK_DATA_DIR'];
  delete env['KDK_HOME'];
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 20_000,
    env,
  }) as CliResult;
}

function makeTmpHome(t: test.TestContext): string {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-ops-cli-home-'));
  fs.mkdirSync(path.join(tmpHome, '.kestreldock'), { recursive: true, mode: 0o700 });
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return tmpHome;
}

test('ops autonomy --json on fresh HOME returns defaults with release_rollout auto=false', (t) => {
  const tmpHome = makeTmpHome(t);
  const result = runCli(['ops', 'autonomy', '--json'], tmpHome);
  assert.equal(result.error, undefined, 'process must exit naturally, not via timeout');
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as {
    config: { actions: { release_rollout: { auto: boolean } }; enabled: boolean };
    source: string;
    circuits: Record<string, unknown>;
  };
  assert.equal(parsed.source, 'defaults');
  assert.equal(parsed.config.enabled, true);
  assert.equal(parsed.config.actions.release_rollout.auto, false);
  assert.equal(typeof parsed.circuits, 'object');
});

test('ops ledger --json on fresh HOME returns an empty items array', (t) => {
  const tmpHome = makeTmpHome(t);
  const result = runCli(['ops', 'ledger', '--json'], tmpHome);
  assert.equal(result.error, undefined, 'process must exit naturally, not via timeout');
  assert.equal(result.status, 0, result.stderr);
  const parsed = JSON.parse(result.stdout) as { items: unknown[] };
  assert.ok(Array.isArray(parsed.items));
  assert.equal(parsed.items.length, 0);
});

test('ops ledger --limit rejects non-integers cleanly and clamps out-of-range values', (t) => {
  const tmpHome = makeTmpHome(t);

  const bad = runCli(['ops', 'ledger', '--limit', 'bad'], tmpHome);
  assert.equal(bad.error, undefined, 'process must exit naturally, not via timeout');
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--limit must be an integer/);
  assert.doesNotMatch(bad.stderr, /at Object|node:internal/);

  // Strict numeric parse: trailing junk is rejected, not parseInt-truncated.
  const trailing = runCli(['ops', 'ledger', '--limit', '3abc'], tmpHome);
  assert.equal(trailing.error, undefined, 'process must exit naturally, not via timeout');
  assert.notEqual(trailing.status, 0);
  assert.match(trailing.stderr, /--limit must be an integer/);
  assert.doesNotMatch(trailing.stderr, /at Object|node:internal/);

  const clamped = runCli(['ops', 'ledger', '--limit', '500', '--json'], tmpHome);
  assert.equal(clamped.error, undefined, 'process must exit naturally, not via timeout');
  assert.equal(clamped.status, 0, clamped.stderr);
  const parsed = JSON.parse(clamped.stdout) as { items: unknown[] };
  assert.ok(Array.isArray(parsed.items));

  const zero = runCli(['ops', 'ledger', '--limit', '0'], tmpHome);
  assert.equal(zero.error, undefined, 'process must exit naturally, not via timeout');
  assert.equal(zero.status, 0, zero.stderr);
});

test('ops status --json without ops-hub.yaml exits cleanly with a local-direct fleet snapshot', (t) => {
  const tmpHome = makeTmpHome(t);
  const result = runCli(['ops', 'status', '--json'], tmpHome);
  assert.equal(result.error, undefined, 'process must exit naturally, not via timeout');
  assert.equal(result.status, 0, result.stderr);
  // stdout must be pure JSON (no human hint lines leaked into stdout).
  assert.match(result.stdout.trim(), /^\{/);
  const parsed = JSON.parse(result.stdout) as {
    scope: string;
    view: string;
    hub_node_id: string;
    hub_healthy: boolean;
    nodes: Array<Record<string, unknown>>;
  };
  assert.equal(parsed.scope, 'hub_fleet');
  assert.equal(parsed.view, 'local_direct', 'local-direct snapshot carries the view marker');
  assert.equal(typeof parsed.hub_node_id, 'string');
  assert.ok(Array.isArray(parsed.nodes));
  assert.ok(
    parsed.nodes.some((node) => node['is_hub'] === true),
    'local-direct snapshot must include the local hub node entry',
  );
  for (const node of parsed.nodes) {
    assert.equal(typeof node['id'], 'string');
    assert.equal(typeof node['online'], 'boolean');
    assert.equal(typeof node['managed'], 'boolean');
    assert.equal(typeof node['deploy_enabled'], 'boolean');
  }
});

test('ops status (human mode) prints the Hub header, node rows and a local-direct hint on stderr', (t) => {
  const tmpHome = makeTmpHome(t);
  const result = runCli(['ops', 'status'], tmpHome);
  assert.equal(result.error, undefined, 'process must exit naturally, not via timeout');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Hub: .+ version=.+ healthy=(true|false)/m);
  assert.match(result.stdout, /\[(online|offline)\] .+  version=.+  pressure=.+  managed=(true|false)  circuit=/);
  assert.match(result.stderr, /未配置 ops-hub.yaml/);
});

test('ops with an unknown subcommand fails cleanly and proves the ops case is registered', (t) => {
  const tmpHome = makeTmpHome(t);
  const result = runCli(['ops', 'bogus-sub'], tmpHome);
  assert.equal(result.error, undefined, 'process must exit naturally, not via timeout');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Unknown ops subcommand 'bogus-sub'/);
  assert.doesNotMatch(result.stderr, /Unknown command: ops/);
  assert.doesNotMatch(result.stderr, /node:internal|at Object/);
});

test('top-level unknown command help output lists the ops subcommand entry', (t) => {
  const tmpHome = makeTmpHome(t);
  const result = runCli(['bogus-command-xyz'], tmpHome);
  assert.equal(result.error, undefined, 'process must exit naturally, not via timeout');
  assert.notEqual(result.status, 0);
  const combined = result.stdout + result.stderr;
  assert.match(combined, /ops <subcommand>/);
  assert.match(combined, /ops status \[--json\] \[--refresh\]/);
});

test('ops CLI never touches the real ~/.kestreldock/ops-autonomy.yaml', (t) => {
  const existedBefore = fs.existsSync(REAL_OPS_AUTONOMY_FILE);
  const tmpHome = makeTmpHome(t);
  for (const args of [
    ['ops', 'autonomy'],
    ['ops', 'autonomy', '--json'],
    ['ops', 'ledger'],
    ['ops', 'status'],
  ]) {
    const result = runCli(args, tmpHome);
    assert.equal(result.error, undefined, `args=${args.join(' ')} must exit naturally`);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fs.existsSync(REAL_OPS_AUTONOMY_FILE), existedBefore);
});
