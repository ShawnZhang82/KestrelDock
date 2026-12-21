import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findNativeBinaryEntries, getArtifactPlatform } from './build-artifact.mjs';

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
