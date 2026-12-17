import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { buildDockerArgs } from '../../dispatcher/platforms/docker.js';
import { buildBwrapArgs } from '../../dispatcher/platforms/linux.js';
import {
  canonicalizeSandboxPaths,
  SandboxPathValidationError,
} from '../../dispatcher/platforms/sandbox-paths.js';
import type { SandboxWrapOptions } from '../../dispatcher/core/types.js';

let root = '';
let workdir = '';
let runDir = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-sandbox-paths-'));
  workdir = path.join(root, 'workspace');
  runDir = path.join(root, 'run');
  fs.mkdirSync(workdir);
  fs.mkdirSync(runDir);
});

afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function options(overrides: Partial<SandboxWrapOptions> = {}): SandboxWrapOptions {
  return {
    profile: 'readonly_local_only',
    workdir,
    runDir,
    ...overrides,
  };
}

test('canonicalizes existing sandbox directories to real absolute paths', () => {
  const result = canonicalizeSandboxPaths(workdir, runDir);
  assert.equal(result.workdir, fs.realpathSync(workdir));
  assert.equal(result.runDir, fs.realpathSync(runDir));
  assert.ok(path.isAbsolute(result.workdir));
  assert.ok(path.isAbsolute(result.runDir));
});

test('rejects a final workdir symlink', { skip: process.platform === 'win32' }, () => {
  const link = path.join(root, 'workspace-link');
  fs.symlinkSync(workdir, link, 'dir');
  assert.throws(
    () => canonicalizeSandboxPaths(link, runDir),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'final_symlink',
  );
});

test('rejects a final runDir symlink', { skip: process.platform === 'win32' }, () => {
  const link = path.join(root, 'run-link');
  fs.symlinkSync(runDir, link, 'dir');
  assert.throws(
    () => canonicalizeSandboxPaths(workdir, link),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'final_symlink',
  );
});

test('rejects missing paths', () => {
  assert.throws(
    () => canonicalizeSandboxPaths(path.join(root, 'missing'), runDir),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'missing',
  );
});

test('rejects non-directory paths', () => {
  const file = path.join(root, 'file.txt');
  fs.writeFileSync(file, 'x');
  assert.throws(
    () => canonicalizeSandboxPaths(file, runDir),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'not_directory',
  );
});

test('rejects identical and nested sandbox roots', () => {
  assert.throws(
    () => canonicalizeSandboxPaths(workdir, workdir),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'overlap',
  );
  const nested = path.join(workdir, 'nested-run');
  fs.mkdirSync(nested);
  assert.throws(
    () => canonicalizeSandboxPaths(workdir, nested),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'overlap',
  );
});

test('Bubblewrap uses a private tmpfs /tmp and retains explicitly documented host networking', () => {
  const args = buildBwrapArgs('node', ['script.js'], options());
  const tmpfsIndex = args.indexOf('--tmpfs');
  assert.ok(tmpfsIndex >= 0);
  assert.equal(args[tmpfsIndex + 1], '/tmp');
  assert.ok(args.some((value, index) => value === '--chmod' && args[index + 1] === '1777'));
  assert.ok(!args.includes('--unshare-net'));
});

test('Docker uses a bounded private tmpfs and disables container networking', () => {
  const args = buildDockerArgs('node', ['script.js'], options(), 'node:22-slim');
  assert.ok(args.includes('--network'));
  assert.equal(args[args.indexOf('--network') + 1], 'none');
  assert.ok(args.includes('--tmpfs'));
  assert.equal(
    args[args.indexOf('--tmpfs') + 1],
    '/tmp:rw,nosuid,nodev,size=256m,mode=1777',
  );
  assert.ok(args.includes('TMPDIR=/tmp'));
  assert.ok(args.includes('TMP=/tmp'));
  assert.ok(args.includes('TEMP=/tmp'));
});
