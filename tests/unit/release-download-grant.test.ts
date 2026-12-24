import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  createReleaseDownloadGrant,
  releaseDownloadPath,
  verifyReleaseDownloadGrant,
} from '../../dispatcher/core/release-download-grant.js';
import { hashFileInChunks } from '../../dispatcher/core/remote-server.js';

const credential = 'hub-test-credential-with-at-least-32-bytes';
const input = {
  nodeId: 'nanjing-vps',
  releaseId: 'v0.9.6',
  artifactName: 'kestreldock-v0.9.6-universal.tar.gz',
  sha256: 'a'.repeat(64),
  downloadOrigin: 'http://100.100.10.10:8790',
};

describe('Hub Release download grants', () => {
  it('signs and verifies node, Release, artifact, digest, origin, and canonical path', () => {
    const nowMs = Date.parse('2026-12-24T00:00:00.000Z');
    const token = createReleaseDownloadGrant(input, credential, { nowMs });
    assert.equal(releaseDownloadPath(token), `/dl/release/${token}`);
    assert.deepEqual(verifyReleaseDownloadGrant(token, credential, { nowMs: nowMs + 1000 }), {
      version: 1,
      node_id: input.nodeId,
      release_id: input.releaseId,
      artifact_name: input.artifactName,
      sha256: input.sha256,
      download_origin: input.downloadOrigin,
      exp: nowMs / 1000 + 600,
    });
  });

  it('rejects tampering, wrong credentials, and expiry', () => {
    const nowMs = Date.parse('2026-12-24T00:00:00.000Z');
    const token = createReleaseDownloadGrant(input, credential, { nowMs });
    assert.throws(() => verifyReleaseDownloadGrant(`${token.slice(0, -1)}x`, credential, { nowMs }));
    assert.throws(() => verifyReleaseDownloadGrant(token, 'different-credential-with-at-least-32-bytes', { nowMs }));
    assert.throws(() => verifyReleaseDownloadGrant(token, credential, { nowMs: nowMs + 601_000 }), /expired/i);
  });

  it('rejects malformed claims and out-of-range TTLs', () => {
    for (const invalid of [
      { ...input, nodeId: '../other' },
      { ...input, releaseId: '../v0.9.6' },
      { ...input, artifactName: '../artifact' },
      { ...input, sha256: 'not-a-sha' },
      { ...input, downloadOrigin: 'http://100.100.10.10:8790/path' },
      { ...input, downloadOrigin: 'file:///tmp/release' },
    ]) {
      assert.throws(() => createReleaseDownloadGrant(invalid, credential));
    }
    const nowMs = Date.parse('2026-12-24T00:00:00.000Z');
    const token = createReleaseDownloadGrant(input, credential, { nowMs, ttlSeconds: 60_000 });
    assert.equal(verifyReleaseDownloadGrant(token, credential, { nowMs }).exp, nowMs / 1000 + 1800);
  });

  it('hashes files as a stream without loading the full artifact into memory', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-release-digest-'));
    try {
      const file = path.join(tmp, 'artifact.tar.gz');
      const bytes = Buffer.alloc(2 * 1024 * 1024, 7);
      fs.writeFileSync(file, bytes);
      assert.equal(await hashFileInChunks(file, { chunkBytes: 32 * 1024 }), createHash('sha256').update(bytes).digest('hex'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
