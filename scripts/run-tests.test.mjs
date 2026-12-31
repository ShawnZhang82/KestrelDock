import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  collectTestFiles,
  createFileEnv,
  cleanupFileEnv,
  parseJobsOption,
  runTestFiles,
  runTestFilesConcurrent,
  selectTestFiles,
} from './run-tests.mjs';
import * as securityRunner from './run-tests.mjs';

const ISOLATED_KEYS = [
  'KESTRELDOCK_AGENTS_FILE',
  'KESTRELDOCK_BACKENDS_FILE',
  'KESTRELDOCK_MCP_SERVERS_FILE',
  'KESTRELDOCK_NODES_FILE',
  'KESTRELDOCK_USER_ROLES_DIR',
  'KESTRELDOCK_USER_SKILLS_DIR',
];

const HUB_RELEASE_CACHE_SECURITY_FILES = [
  'unit/release-download-grant.test.js',
  'integration/hub-release-cache.test.js',
];

const WORKER_INFERENCE_SECURITY_FILES = [
  'unit/worker-inference-modes.test.js',
  'integration/worker-inference-modes.test.js',
];

const P27_SECURITY_FILES = [
  'unit/worker-health.test.js',
  'unit/resource-aware-scheduling.test.js',
  'unit/p27-role-fallback-plans.test.js',
  'unit/p27-worker-candidates.test.js',
  'integration/p27-worker-aware-routing.test.js',
  'integration/p27-degradation.test.js',
  'integration/p27-observability.test.js',
];

test('security allowlist includes every P27 routing/degradation suite exactly once', () => {
  for (const relativePath of P27_SECURITY_FILES) {
    assert.ok(securityRunner.SECURITY_TEST_FILES?.includes(relativePath), `${relativePath} must be security-listed`);
  }
  for (const relativePath of WORKER_INFERENCE_SECURITY_FILES) {
    assert.ok(securityRunner.SECURITY_TEST_FILES?.includes(relativePath), `${relativePath} must be security-listed`);
  }
  for (const relativePath of HUB_RELEASE_CACHE_SECURITY_FILES) {
    assert.ok(securityRunner.SECURITY_TEST_FILES?.includes(relativePath), `${relativePath} must be security-listed`);
  }
  assert.ok(
    securityRunner.SECURITY_TEST_FILES?.includes('unit/p0-review-hardening.test.js'),
    'unit/p0-review-hardening.test.js must be security-listed',
  );
  assert.equal(
    new Set(securityRunner.SECURITY_TEST_FILES).size,
    securityRunner.SECURITY_TEST_FILES.length,
    'security entries must be unique',
  );
});

test('legacy security entry delegates to the canonical P27 allowlist', () => {
  const base = makeTmpBase();
  try {
    for (const relativePath of securityRunner.SECURITY_TEST_FILES) {
      const target = path.join(base, 'dist', 'tests', relativePath);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, '');
    }
    const sentinel = path.join(base, 'dist', 'tests', 'integration', 'p27-observability.test.js');
    fs.writeFileSync(sentinel, "throw new Error('P27 security sentinel');\n");
    const entry = path.resolve('scripts', 'run-security-tests.mjs');
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(process.execPath, [entry], { cwd: base, encoding: 'utf8', env });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0, 'legacy entry must execute the failing P27 sentinel');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function makeTmpBase() {
  const safeTmpBase = fs.realpathSync(process.cwd());
  return fs.realpathSync(fs.mkdtempSync(path.join(safeTmpBase, '.run-tests-spec-')));
}

/** Fake spawnSync that records every invocation and replays scripted results. */
function makeFakeSpawn(results) {
  const calls = [];
  let index = 0;
  const spawn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const scripted = results[Math.min(index, results.length - 1)];
    index += 1;
    return scripted;
  };
  return { spawn, calls };
}

test('createFileEnv gives each file a distinct, fully isolated config root', () => {
  const base = makeTmpBase();
  const first = createFileEnv(base);
  const second = createFileEnv(base);
  try {
    assert.notEqual(first.root, second.root);
    for (const key of ISOLATED_KEYS) {
      assert.notEqual(first.env[key], second.env[key], `${key} must differ per file`);
      assert.ok(first.env[key].startsWith(first.root), `${key} must live inside its own root`);
      assert.ok(second.env[key].startsWith(second.root), `${key} must live inside its own root`);
    }
    assert.equal(first.env.TMPDIR, path.join(first.root, 'tmp'));
    assert.equal(first.env.TMP, path.join(first.root, 'tmp'));
    assert.equal(first.env.TEMP, path.join(first.root, 'tmp'));
    assert.equal(fs.existsSync(first.env.TMPDIR), true);
    assert.notEqual(first.env.TMPDIR, second.env.TMPDIR);
  } finally {
    cleanupFileEnv(first.root);
    cleanupFileEnv(second.root);
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('cleanupFileEnv removes the per-file root reliably', () => {
  const base = makeTmpBase();
  const { root } = createFileEnv(base);
  fs.mkdirSync(path.join(root, 'roles'), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents.yaml'), 'agents: []\n');
  cleanupFileEnv(root);
  assert.equal(fs.existsSync(root), false);
  // Idempotent: cleaning an already-removed root must not throw.
  cleanupFileEnv(root);
  fs.rmSync(base, { recursive: true, force: true });
});

test('runTestFiles passes --test-concurrency=1 and one file per spawn', () => {
  const base = makeTmpBase();
  const files = [path.join(base, 'a.test.js'), path.join(base, 'b.test.js')];
  const { spawn, calls } = makeFakeSpawn([{ status: 0 }]);
  const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 0);
    assert.equal(calls.length, 2);
    for (const call of calls) {
      assert.equal(call.cmd, process.execPath);
      assert.deepEqual(call.args.slice(0, 2), ['--test', '--test-concurrency=1']);
      assert.equal(call.args.length, 3, 'each spawn must run exactly one test file');
    }
    assert.notEqual(calls[0].args[2], calls[1].args[2]);
    // Serial execution: env roots must not overlap between invocations.
    assert.notEqual(
      calls[0].options.env.KESTRELDOCK_AGENTS_FILE,
      calls[1].options.env.KESTRELDOCK_AGENTS_FILE,
    );
    // Base env is preserved and merged with the isolated overrides.
    assert.equal(calls[0].options.env.PATH, undefined);
    assert.ok(calls[0].options.env.KESTRELDOCK_AGENTS_FILE.includes('.kestreldock-test-env-'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles gives each spawn unique per-file config paths and safeTmpBase temp vars', () => {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const base = makeTmpBase();
  assert.ok(
    base.startsWith(`${projectRoot}${path.sep}`),
    `safeTmpBase ${base} must live inside the project/worktree`,
  );
  const files = ['a.test.js', 'b.test.js'].map((name) => path.join(base, name));
  const { spawn, calls } = makeFakeSpawn([{ status: 0 }, { status: 0 }]);
  const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 0);
    assert.equal(calls.length, 2, 'one spawn per test file');
    const seenRoots = [];
    for (const call of calls) {
      const env = call.options.env;
      // TMPDIR/TMP/TEMP must all point inside the per-file isolated root under
      // safeTmpBase, never directly to safeTmpBase or the system temp directory.
      const root = path.dirname(env.KESTRELDOCK_AGENTS_FILE);
      const expectedTmp = path.join(root, 'tmp');
      assert.equal(env.TMPDIR, expectedTmp, 'TMPDIR must equal per-file tmp dir');
      assert.equal(env.TMP, expectedTmp, 'TMP must equal per-file tmp dir');
      assert.equal(env.TEMP, expectedTmp, 'TEMP must equal per-file tmp dir');
      // Each config path must live inside its own per-file root.
      assert.equal(env.KESTRELDOCK_BACKENDS_FILE, path.join(root, 'backends.yaml'));
      assert.equal(env.KESTRELDOCK_MCP_SERVERS_FILE, path.join(root, 'mcp_servers.yaml'));
      assert.equal(env.KESTRELDOCK_USER_ROLES_DIR, path.join(root, 'roles'));
      assert.equal(env.KESTRELDOCK_USER_SKILLS_DIR, path.join(root, 'skills'));
      assert.ok(root.startsWith(`${base}${path.sep}`), `per-file root ${root} must live under safeTmpBase`);
      seenRoots.push(root);
    }
    // The two files must never share a config root or any config path.
    assert.equal(new Set(seenRoots).size, 2, 'each file must get its own root');
    for (const key of ISOLATED_KEYS) {
      assert.notEqual(calls[0].options.env[key], calls[1].options.env[key], `${key} must be unique per spawn`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles continues after a failing file and returns exit code 1', () => {
  const base = makeTmpBase();
  const files = ['a.test.js', 'b.test.js', 'c.test.js'].map((name) => path.join(base, name));
  const { spawn, calls } = makeFakeSpawn([{ status: 0 }, { status: 1 }, { status: 0 }]);
  const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 1, 'a single failing file must fail the whole run');
    assert.equal(calls.length, 3, 'remaining files must still execute after a failure');
    assert.deepEqual(
      calls.map((call) => path.basename(call.args[2])),
      ['a.test.js', 'b.test.js', 'c.test.js'],
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles treats spawn errors as failures and keeps going', () => {
  const base = makeTmpBase();
  const files = ['a.test.js', 'b.test.js'].map((name) => path.join(base, name));
  const { spawn, calls } = makeFakeSpawn([
    { status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    { status: 0 },
  ]);
  const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 1);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles treats thrown spawn exceptions as failures and keeps going', () => {
  const base = makeTmpBase();
  const files = ['a.test.js', 'b.test.js'].map((name) => path.join(base, name));
  const calls = [];
  const spawn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    if (calls.length === 1) throw new Error('boom');
    return { status: 0 };
  };
  const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 1);
    assert.equal(calls.length, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles cleans each per-file root after success, failure, spawn error and throw', () => {
  const base = makeTmpBase();
  const files = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'].map((name) =>
    path.join(base, name),
  );
  const seenRoots = [];
  const calls = [];
  const spawn = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    const root = path.dirname(options.env.KESTRELDOCK_AGENTS_FILE);
    seenRoots.push(root);
    // Simulate a test writing state into its own root while it runs.
    fs.writeFileSync(path.join(root, 'agents.yaml'), 'agents: []\n');
    if (calls.length === 1) return { status: 0 };
    if (calls.length === 2) return { status: 1 };
    if (calls.length === 3) return { status: null, error: new Error('ENOENT') };
    throw new Error('boom');
  };
  const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 1);
    assert.equal(seenRoots.length, 4);
    assert.equal(new Set(seenRoots).size, 4, 'every file must get its own root');
    for (const root of seenRoots) {
      assert.equal(fs.existsSync(root), false, `root ${root} must be removed after its file`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles continues after a per-file cleanup failure', () => {
  const base = makeTmpBase();
  const files = ['a.test.js', 'b.test.js'].map((name) => path.join(base, name));
  const { spawn, calls } = makeFakeSpawn([{ status: 0 }]);
  let cleanupCalls = 0;
  const cleanup = (root) => {
    cleanupCalls += 1;
    if (cleanupCalls === 1) throw new Error('cleanup denied');
    cleanupFileEnv(root);
  };
  try {
    const exitCode = runTestFiles(files, { baseEnv: {}, safeTmpBase: base, spawn, cleanup });
    assert.equal(exitCode, 1, 'cleanup failure must fail the overall run');
    assert.equal(calls.length, 2, 'remaining files must still execute');
    assert.equal(cleanupCalls, 2);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runTestFiles returns 0 for an empty selection', () => {
  const base = makeTmpBase();
  const { spawn, calls } = makeFakeSpawn([{ status: 0 }]);
  const exitCode = runTestFiles([], { baseEnv: {}, safeTmpBase: base, spawn });
  try {
    assert.equal(exitCode, 0);
    assert.equal(calls.length, 0);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('selectTestFiles collects *.test.js recursively and sorts them', () => {
  const base = makeTmpBase();
  fs.mkdirSync(path.join(base, 'unit'), { recursive: true });
  fs.mkdirSync(path.join(base, 'integration', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(base, 'unit', 'b.test.js'), '');
  fs.writeFileSync(path.join(base, 'unit', 'a.test.js'), '');
  fs.writeFileSync(path.join(base, 'integration', 'nested', 'c.test.js'), '');
  fs.writeFileSync(path.join(base, 'unit', 'helper.js'), '');
  try {
    const files = collectTestFiles(base);
    assert.deepEqual(
      files.map((file) => path.relative(base, file)),
      [
        path.join('integration', 'nested', 'c.test.js'),
        path.join('unit', 'a.test.js'),
        path.join('unit', 'b.test.js'),
      ],
    );
    const selected = selectTestFiles({ distTestsRoot: base });
    assert.deepEqual(selected, files.map((file) => path.resolve(file)));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('selectTestFiles fails closed on missing files', () => {
  const base = makeTmpBase();
  try {
    assert.throws(
      () => selectTestFiles({ securityMode: true, distTestsRoot: base }),
      /Test selection is invalid/,
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('parseJobsOption parses CLI flags, env var, and rejects invalid values', () => {
  assert.equal(parseJobsOption([], {}, 3), 3);
  assert.equal(parseJobsOption([], { KDK_TEST_JOBS: '2' }, 4), 2);
  assert.equal(parseJobsOption(['--jobs=4'], { KDK_TEST_JOBS: '2' }, 1), 4);
  assert.equal(parseJobsOption(['--jobs', '3'], {}, 1), 3);
  assert.equal(parseJobsOption(['-j', '2'], {}, 1), 2);
  assert.equal(parseJobsOption(['-j3'], {}, 1), 3);

  assert.throws(() => parseJobsOption(['--jobs=0'], {}, 1), /Invalid --jobs/);
  assert.throws(() => parseJobsOption(['--jobs=abc'], {}, 1), /Invalid --jobs/);
  assert.throws(() => parseJobsOption(['--jobs=99'], {}, 1), /Invalid --jobs/);
  assert.throws(() => parseJobsOption(['--jobs'], {}, 1), /Missing value/);
  assert.throws(() => parseJobsOption([], { KDK_TEST_JOBS: '0' }, 1), /Invalid KDK_TEST_JOBS/);
});

test('runTestFilesConcurrent enforces job cap, isolates roots, buffers output atomically, and cleans up', async () => {
  const base = makeTmpBase();
  const files = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'].map((name) => path.join(base, name));
  const seenRoots = new Set();
  const flushedStdout = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const spawnAsync = (cmd, args, options) => {
    assert.equal(cmd, process.execPath);
    assert.deepEqual(args.slice(0, 2), ['--test', '--test-concurrency=1']);
    const root = path.dirname(options.env.KESTRELDOCK_AGENTS_FILE);
    assert.equal(options.env.TMPDIR, path.join(root, 'tmp'));
    assert.equal(fs.existsSync(options.env.TMPDIR), true);
    seenRoots.add(root);

    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};

    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    const label = path.basename(args[2]);
    setTimeout(() => {
      child.stdout.emit('data', Buffer.from(`TAP:${label}:1\n`));
      child.stdout.emit('data', Buffer.from(`TAP:${label}:2\n`));
      inFlight -= 1;
      child.emit('close', label === 'c.test.js' ? 1 : 0);
    }, 15);
    return child;
  };

  try {
    const exitCode = await runTestFilesConcurrent(files, {
      jobs: 2,
      baseEnv: {},
      safeTmpBase: base,
      spawnAsync,
      writeStdout: (text) => flushedStdout.push(text),
      writeStderr: () => {},
    });
    assert.equal(exitCode, 1, 'failure in one file must return exit code 1');
    assert.equal(seenRoots.size, 4, 'every file must get a distinct isolated root');
    assert.equal(maxInFlight, 2, 'concurrency must respect jobs=2 cap');
    assert.equal(flushedStdout.length, 4, 'each file stdout must flush atomically once');
    for (const chunk of flushedStdout) {
      const lines = chunk.trim().split('\n');
      assert.equal(lines.length, 2, 'atomic per-file output must not interleave');
      assert.equal(lines[0].split(':')[1], lines[1].split(':')[1]);
    }
    for (const root of seenRoots) {
      assert.equal(fs.existsSync(root), false, `root ${root} must be cleaned up`);
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});