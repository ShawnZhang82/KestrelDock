import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findNativeBinaryEntries, getArtifactPlatform, getTarArgs, getNpmInvocation } from './build-artifact.mjs';

test('uses macos as the published slug while preserving other runtime platforms', () => {
  assert.equal(getArtifactPlatform('darwin'), 'macos');
  assert.equal(getArtifactPlatform('linux'), 'linux');
  assert.equal(getArtifactPlatform('win32'), 'win32');
});

test('detects native binary entries inside staged package trees', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-native-scan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'node_modules', 'pure-js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'node_modules', 'pure-js', 'index.js'), 'export default 1;\n');
  assert.deepEqual(findNativeBinaryEntries(dir), []);

  fs.writeFileSync(path.join(dir, 'node_modules', 'pure-js', 'addon.node'), 'fake-binary');
  assert.deepEqual(findNativeBinaryEntries(dir), ['node_modules/pure-js/addon.node']);
});


test('uses reproducible GNU tar flags only on Linux', () => {
  const args = getTarArgs('/tmp/x', { platform: 'linux' });
  assert.ok(args.includes('--sort=name'));
  assert.ok(args.includes('--mtime=@0'));
  assert.ok(args.includes('--numeric-owner'));
});

test('omits unsupported GNU tar flags on macOS and Windows', () => {
  for (const platform of ['darwin', 'win32']) {
    const args = getTarArgs('/tmp/x', { platform });
    assert.equal(args.includes('--sort=name'), false);
    assert.equal(args.includes('--mtime=@0'), false);
    assert.equal(args.includes('--numeric-owner'), false);
    assert.deepEqual(args.slice(0, 2), ['-cf', '-']);
  }
});

test('suppresses macOS metadata that becomes AppleDouble entries on Linux', () => {
  const args = getTarArgs('/tmp/x', { platform: 'darwin' });
  assert.ok(args.includes('--no-xattrs'));
  assert.ok(args.includes('--no-mac-metadata'));
});


test('uses the Windows command interpreter for npm and direct npm on POSIX', () => {
  const win = getNpmInvocation('win32');
  assert.equal(win.command, process.env.ComSpec || 'cmd.exe');
  assert.deepEqual(win.args, ['/d', '/s', '/c', 'npm']);
  assert.deepEqual(getNpmInvocation('darwin'), { command: 'npm', args: [] });
  assert.deepEqual(getNpmInvocation('linux'), { command: 'npm', args: [] });
});
