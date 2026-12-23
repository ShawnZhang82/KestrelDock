import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installRelease, assertServiceStateReady } from './install-release.mjs';

function fixture(t, { version = '0.4.1', targetPlatform = process.platform, targetArch = process.arch, artifactFilename = 'artifact.tar.gz' } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-installer-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const packageRoot = path.join(base, 'package');
  fs.mkdirSync(path.join(packageRoot, 'dist', 'dispatcher', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'kestreldock', version }));
  fs.writeFileSync(path.join(packageRoot, 'dist', 'dispatcher', 'cli', 'index.js'), 'console.log("healthy")');
  fs.writeFileSync(path.join(packageRoot, 'build-info.json'), JSON.stringify({ package: 'kestreldock', version, gitCommit: '468dc619afe3b3d26e791e6b47858da1ad722eb9' }));
  const artifactPath = path.join(base, artifactFilename);
  const tar = spawnSync('tar', ['-czf', artifactPath, '-C', base, 'package']);
  assert.equal(tar.status, 0, tar.stderr?.toString());
  const bytes = fs.readFileSync(artifactPath);
  const manifest = {
    schemaVersion: 1, package: 'kestreldock', version,
    gitCommit: '468dc619afe3b3d26e791e6b47858da1ad722eb9',
    deployable: true, target: { platform: targetPlatform, arch: targetArch, node: '>=22.5.0' },
    artifact: path.basename(artifactPath), sizeBytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
  const manifestPath = `${artifactPath}.manifest.json`;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { base, artifactPath, manifestPath };
}

function symlinkTarget(root) {
  const target = fs.readlinkSync(path.join(root, 'current'));
  const relative = path.isAbsolute(target) ? path.relative(root, target) : target;
  return relative.replace(/\\/g, '/');
}

test('installs a verified release and atomically switches current', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  let restarted = 0;
  const result = await installRelease({
    ...f, rootDir: root,
    restartService: async () => { restarted += 1; },
    healthCheck: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(restarted, 1);
  assert.equal(symlinkTarget(root), `releases/${result.releaseName}`);
  const installedEntrypoint = path.join(root, 'releases', result.releaseName, 'dist/dispatcher/cli/index.js');
  assert.equal(fs.existsSync(installedEntrypoint), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(installedEntrypoint).mode & 0o777, 0o755);
  }
});

test('installs a release when the artifact uses its published release filename', async (t) => {
  const f = fixture(t, { artifactFilename: 'kestreldock-v0.4.2-linux-x64.tar.gz' });
  const root = path.join(f.base, 'node');
  let restarted = 0;
  const result = await installRelease({
    ...f, rootDir: root,
    restartService: async () => { restarted += 1; },
    healthCheck: async () => true,
  });
  assert.equal(result.ok, true);
  assert.equal(restarted, 1);
  assert.equal(symlinkTarget(root), `releases/${result.releaseName}`);
});

test('installs a universal pure-JS release artifact cleanly', async (t) => {
  const f = fixture(t, {
    targetPlatform: 'any',
    targetArch: 'any',
    artifactFilename: 'kestreldock-v0.7.3-universal.tar.gz',
  });
  const root = path.join(f.base, 'node');
  const result = await installRelease({ ...f, rootDir: root, restartService: async () => {}, healthCheck: async () => true });
  assert.equal(result.ok, true);
  assert.equal(symlinkTarget(root), `releases/${result.releaseName}`);
});

test('continues to install legacy macOS darwin artifact filenames', async (t) => {
  const f = fixture(t, { artifactFilename: 'kestreldock-v0.4.5-darwin-arm64.tar.gz' });
  const root = path.join(f.base, 'node');
  const result = await installRelease({ ...f, rootDir: root, restartService: async () => {}, healthCheck: async () => true });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(path.join(root, 'releases', result.releaseName, 'dist/dispatcher/cli/index.js')), true);
});

test('runs installer CLI when invoked through a symlink path', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-installer-cli-test-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const actualScript = fileURLToPath(new URL('./install-release.mjs', import.meta.url));
  const linkedScript = path.join(base, 'install-release.mjs');
  fs.symlinkSync(actualScript, linkedScript);
  const result = spawnSync(process.execPath, [linkedScript, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Usage: node scripts\/deploy\/install-release\.mjs/);
});

test('preserves the previous current release when health check fails', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(path.join(root, 'releases'), { recursive: true });
  fs.mkdirSync(path.join(root, 'releases', 'previous'));
  fs.symlinkSync('releases/previous', path.join(root, 'current'), 'dir');
  let restartCount = 0;
  await assert.rejects(() => installRelease({
    ...f, rootDir: root,
    restartService: async () => { restartCount += 1; },
    healthCheck: async () => false,
  }), /restored previous release/);
  assert.equal(symlinkTarget(root), 'releases/previous');
  assert.equal(restartCount, 2);
});

test('rejects a tampered artifact before changing current', async (t) => {
  const f = fixture(t);
  fs.appendFileSync(f.artifactPath, 'tamper');
  const root = path.join(f.base, 'node');
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /size does not match|SHA-256 mismatch/);
  assert.equal(fs.existsSync(path.join(root, 'current')), false);
});

test('rejects an artifact for a different platform or architecture', async (t) => {
  const mismatchedPlatform = process.platform === 'darwin' ? 'linux' : 'darwin';
  const f = fixture(t, { targetPlatform: mismatchedPlatform });
  const root = path.join(f.base, 'node');
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /Artifact target mismatch/);
  assert.equal(fs.existsSync(path.join(root, 'current')), false);
});

test('rejects a non-symlink current path without replacing it', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'current'), 'do not replace');
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /not a symlink/);
  assert.equal(fs.readFileSync(path.join(root, 'current'), 'utf8'), 'do not replace');
});

test('rejects duplicate release versions instead of overwriting immutable releases', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  const releaseName = 'v0.4.1-468dc619afe3';
  fs.mkdirSync(path.join(root, 'releases', releaseName), { recursive: true });
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /Release already exists/);
});

test('does not switch current when service preflight fails', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(path.join(root, 'releases', 'previous'), { recursive: true });
  fs.symlinkSync('releases/previous', path.join(root, 'current'), 'dir');
  let restarted = 0;
  await assert.rejects(() => installRelease({
    ...f, rootDir: root,
    preflight: async () => { throw new Error('service layout mismatch'); },
    restartService: async () => { restarted += 1; },
    healthCheck: async () => true,
  }), /service layout mismatch/);
  assert.equal(symlinkTarget(root), 'releases/previous');
  assert.equal(restarted, 0);
});

test('refuses activation when the systemd preflight fails', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  let restarted = 0;
  await assert.rejects(() => installRelease({
    ...f, rootDir: root,
    preflight: async () => { throw new Error('service is not configured to use current'); },
    restartService: async () => { restarted += 1; },
    healthCheck: async () => true,
  }), /service is not configured to use current/);
  assert.equal(fs.existsSync(path.join(root, 'current')), false);
  assert.equal(restarted, 0);
});

test('rejects a concurrent deployment lock without changing current', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(path.join(root, 'releases', 'previous'), { recursive: true });
  fs.symlinkSync('releases/previous', path.join(root, 'current'), 'dir');
  fs.mkdirSync(path.join(root, '.deploy.lock'));
  fs.writeFileSync(path.join(root, '.deploy.lock', 'pid'), `${process.pid}\n`);
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /Another deployment is already in progress/);
  assert.equal(symlinkTarget(root), 'releases/previous');
});

test('rejects a broken current symlink before staging a new release', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync('releases/missing', path.join(root, 'current'), 'dir');
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /ENOENT/);
  assert.equal(symlinkTarget(root), 'releases/missing');
  assert.equal(fs.existsSync(path.join(root, '.deploy.lock')), false);
});


test('service preflight permits active services and inactive services with a free port', () => {
  assert.doesNotThrow(() => assertServiceStateReady({ activeState: 'active', listenerOutput: 'LISTEN pid=123' }));
  assert.doesNotThrow(() => assertServiceStateReady({ activeState: 'inactive', listenerOutput: '' }));
});

test('service preflight rejects inactive services with an occupied port and failed states', () => {
  assert.throws(() => assertServiceStateReady({ activeState: 'inactive', listenerOutput: 'LISTEN pid=123' }), /port is still occupied/);
  assert.throws(() => assertServiceStateReady({ activeState: 'failed', listenerOutput: '' }), /must be active or inactive/);
});


test('reclaims a stale deployment lock left by a dead process without leaving stale claim dirs', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(path.join(root, '.deploy.lock'), { recursive: true });
  fs.writeFileSync(path.join(root, '.deploy.lock', 'pid'), '999999999\n');
  const result = await installRelease({ ...f, rootDir: root, restartService: async () => {}, healthCheck: async () => true });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(path.join(root, '.deploy.lock')), false);
  const leftovers = fs.readdirSync(root).filter((name) => name.startsWith('.deploy.lock.stale.'));
  assert.deepEqual(leftovers, []);
});

test('rejects an unverifiable legacy deployment lock without deleting it', async (t) => {
  const f = fixture(t);
  const root = path.join(f.base, 'node');
  fs.mkdirSync(path.join(root, '.deploy.lock'), { recursive: true });
  await assert.rejects(() => installRelease({ ...f, rootDir: root }), /lock holder cannot be verified/);
  assert.equal(fs.existsSync(path.join(root, '.deploy.lock')), true);
});

test('prunes old releases after a healthy switch while preserving current and previous', async (t) => {
  const f = fixture(t, { version: '0.9.2', gitCommit: 'b'.repeat(40) });
  const root = path.join(f.base, 'node');
  const releasesDir = path.join(root, 'releases');
  const oldNames = ['v0.4.1-aaaaaaaaaaaa', 'v0.5.0-bbbbbbbbbbbb', 'v0.6.0-cccccccccccc', 'v0.9.1-dddddddddddd'];
  for (let i = 0; i < oldNames.length; i += 1) {
    const dir = path.join(releasesDir, oldNames[i]);
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date(1700000000000 + i * 60_000);
    fs.utimesSync(dir, ts, ts);
  }
  fs.symlinkSync('releases/v0.9.1-dddddddddddd', path.join(root, 'current'), 'dir');

  const result = await installRelease({
    ...f,
    rootDir: root,
    keepReleases: 3,
    restartService: async () => {},
    healthCheck: async () => true,
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.prunedReleases.sort(), ['v0.4.1-aaaaaaaaaaaa', 'v0.5.0-bbbbbbbbbbbb']);
  const remaining = fs.readdirSync(releasesDir).sort();
  assert.deepEqual(remaining, ['v0.6.0-cccccccccccc', 'v0.9.1-dddddddddddd', result.releaseName].sort());
});
