import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { buildDockerArgs } from '../../dispatcher/platforms/docker.js';
import { buildBwrapArgs } from '../../dispatcher/platforms/linux.js';
import {
  canonicalizeSandboxPaths,
  containsPath,
  normalizePathForComparison,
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

const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

test('rejects a final workdir symlink or NTFS junction', () => {
  const link = path.join(root, 'workspace-link');
  fs.symlinkSync(workdir, link, DIR_LINK_TYPE);
  assert.throws(
    () => canonicalizeSandboxPaths(link, runDir),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'final_symlink',
  );
});

test('rejects a final runDir symlink or NTFS junction', () => {
  const link = path.join(root, 'run-link');
  fs.symlinkSync(runDir, link, DIR_LINK_TYPE);
  assert.throws(
    () => canonicalizeSandboxPaths(workdir, link),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'final_symlink',
  );
});

test('rejects ancestor symlinks and NTFS junctions for workdir and runDir', () => {
  const nestedParent = path.join(root, 'real-parent');
  const nestedWorkdir = path.join(nestedParent, 'child-ws');
  fs.mkdirSync(nestedWorkdir, { recursive: true });
  const parentLink = path.join(root, 'parent-link');
  fs.symlinkSync(nestedParent, parentLink, DIR_LINK_TYPE);

  assert.throws(
    () => canonicalizeSandboxPaths(path.join(parentLink, 'child-ws'), runDir),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'ancestor_symlink',
  );
  assert.throws(
    () => canonicalizeSandboxPaths(workdir, path.join(parentLink, 'child-ws')),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'ancestor_symlink',
  );
});

test('normalizes Windows drive-letter casing and extended prefixes in containsPath', () => {
  assert.equal(normalizePathForComparison('C:\\Work\\Repo\\', 'win32'), 'c:\\work\\repo');
  assert.equal(normalizePathForComparison('\\\\?\\C:\\Work\\Repo', 'win32'), 'c:\\work\\repo');
  assert.equal(containsPath('C:\\Work\\Repo', 'c:\\work\\repo', 'win32'), true);
  assert.equal(containsPath('C:\\Work\\Repo', 'c:\\work\\repo\\sub\\run', 'win32'), true);
  assert.equal(containsPath('\\\\?\\C:\\Work\\Repo', 'c:/work/repo/nested', 'win32'), true);
  assert.equal(containsPath('C:\\Work\\Repo', 'C:\\Work\\Repo2', 'win32'), false);
  assert.equal(containsPath('C:\\Work\\Repo', 'D:\\Work\\Repo', 'win32'), false);
});

test('rejects drive-letter case overlap on native Windows', { skip: process.platform !== 'win32' }, () => {
  const flipped = workdir.replace(/^([A-Za-z]):/, (_, d: string) =>
    `${d === d.toUpperCase() ? d.toLowerCase() : d.toUpperCase()}:`,
  );
  assert.throws(
    () => canonicalizeSandboxPaths(workdir, flipped),
    (error: unknown) =>
      error instanceof SandboxPathValidationError && error.code === 'overlap',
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
