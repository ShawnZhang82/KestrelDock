import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateArchiveEntries, verifyArtifact } from './verify-artifact.mjs';

function fixture(t, { deployable = true, symlink = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-deploy-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(path.join(packageRoot, 'dist', 'dispatcher', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.4.0' }));
  fs.writeFileSync(path.join(packageRoot, 'dist', 'dispatcher', 'cli', 'index.js'), 'console.log("ok");');
  fs.writeFileSync(path.join(packageRoot, 'build-info.json'), JSON.stringify({ package: 'kestreldock', version: '0.4.0', gitCommit: '468dc619afe3b3d26e791e6b47858da1ad722eb9' }));
  if (symlink) fs.symlinkSync('/etc/passwd', path.join(packageRoot, 'external-link'));
  const artifactPath = path.join(root, 'kestreldock-v0.4.0-linux-x64.tar.gz');
  const tar = spawnSync('tar', ['-czf', artifactPath, '-C', root, 'package']);
  assert.equal(tar.status, 0, tar.stderr?.toString());
  const bytes = fs.readFileSync(artifactPath);
  const manifest = {
    schemaVersion: 1, package: 'kestreldock', version: '0.4.0',
    gitCommit: '468dc619afe3b3d26e791e6b47858da1ad722eb9',
    deployable, target: { platform: process.platform, arch: process.arch, node: '>=22.5.0' },
    artifact: path.basename(artifactPath), sizeBytes: bytes.length,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  };
  const manifestPath = `${artifactPath}.manifest.json`;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  return { artifactPath, manifestPath };
}

test('accepts canonical package paths and rejects traversal/absolute paths', () => {
  assert.equal(validateArchiveEntries(['package/', 'package/package.json', 'package/dist/index.js']), true);
  assert.throws(() => validateArchiveEntries(['package/../../etc/passwd']), /traversal/);
  assert.throws(() => validateArchiveEntries(['/etc/passwd']), /Unsafe/);
  assert.throws(() => validateArchiveEntries(['outside/file']), /outside package root/);
});

test('verifies a valid artifact and manifest hash', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  assert.equal(verifyArtifact(artifactPath, manifestPath).ok, true);
});

test('rejects an artifact whose bytes were modified after manifest creation', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  fs.appendFileSync(artifactPath, Buffer.from('tamper'));
  assert.throws(() => verifyArtifact(artifactPath, manifestPath), /size does not match|SHA-256 mismatch/);
});

test('rejects artifacts built from a dirty worktree', (t) => {
  const { artifactPath, manifestPath } = fixture(t, { deployable: false });
  assert.throws(() => verifyArtifact(artifactPath, manifestPath), /dirty worktree/);
});

test('rejects archive symlinks before extraction', (t) => {
  const { artifactPath, manifestPath } = fixture(t, { symlink: true });
  assert.throws(() => verifyArtifact(artifactPath, manifestPath), /symlink, hard link, or special file/);
});

test('rejects artifacts for a different operating system', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.target.platform = process.platform === 'linux' ? 'darwin' : 'linux';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyArtifact(artifactPath, manifestPath), /Artifact target mismatch/);
});

test('accepts universal pure-JS artifacts on any OS/arch and rejects universal artifacts containing native binaries', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.target.platform = 'any';
  manifest.target.arch = 'any';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.equal(verifyArtifact(artifactPath, manifestPath).ok, true);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-universal-native-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pkgDir = path.join(root, 'package');
  fs.mkdirSync(path.join(pkgDir, 'dist', 'dispatcher', 'cli'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'kestreldock', version: '0.7.3' }));
  fs.writeFileSync(path.join(pkgDir, 'dist', 'dispatcher', 'cli', 'index.js'), 'console.log("ok");');
  fs.writeFileSync(path.join(pkgDir, 'build-info.json'), JSON.stringify({ package: 'kestreldock', version: '0.7.3', gitCommit: '468dc619afe3b3d26e791e6b47858da1ad722eb9' }));
  fs.writeFileSync(path.join(pkgDir, 'addon.node'), 'binary');
  const badTar = path.join(root, 'kestreldock-v0.7.3-universal.tar.gz');
  const tarRes = spawnSync('tar', ['-czf', badTar, '-C', root, 'package']);
  assert.equal(tarRes.status, 0);
  const badBytes = fs.readFileSync(badTar);
  const badManifest = `${badTar}.manifest.json`;
  fs.writeFileSync(badManifest, JSON.stringify({
    schemaVersion: 1, package: 'kestreldock', version: '0.7.3',
    gitCommit: '468dc619afe3b3d26e791e6b47858da1ad722eb9',
    deployable: true, target: { platform: 'any', artifactPlatform: 'universal', arch: 'any', node: '>=22.5.0' },
    artifact: path.basename(badTar), sizeBytes: badBytes.length,
    sha256: crypto.createHash('sha256').update(badBytes).digest('hex'),
  }));
  assert.throws(() => verifyArtifact(badTar, badManifest), /must not contain native binary/);
});

test('rejects artifacts requiring a newer Node.js runtime', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.target.node = '>=99.0.0';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyArtifact(artifactPath, manifestPath), /requires Node.js/);
});

test('runs verify-artifact CLI cleanly when invoked through a symlink path (e.g. macOS /tmp)', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-verify-cli-link-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const actualScript = fileURLToPath(new URL('./verify-artifact.mjs', import.meta.url));
  const linkedScript = path.join(base, 'verify-artifact.mjs');
  fs.symlinkSync(actualScript, linkedScript);
  const res = spawnSync(process.execPath, [linkedScript, artifactPath, manifestPath], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  const parsed = JSON.parse(res.stdout);
  assert.equal(parsed.ok, true);
});

test('rejects a manifest whose Git commit differs from embedded build identity', (t) => {
  const { artifactPath, manifestPath } = fixture(t);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.gitCommit = '0000000000000000000000000000000000000000';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  assert.throws(() => verifyArtifact(artifactPath, manifestPath), /build identity does not match/);
});
