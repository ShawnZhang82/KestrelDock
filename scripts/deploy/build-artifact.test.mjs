import assert from 'node:assert/strict';
import test from 'node:test';
import { getArtifactPlatform } from './build-artifact.mjs';

test('uses macos as the published slug while preserving other runtime platforms', () => {
  assert.equal(getArtifactPlatform('darwin'), 'macos');
  assert.equal(getArtifactPlatform('linux'), 'linux');
  assert.equal(getArtifactPlatform('win32'), 'win32');
});
