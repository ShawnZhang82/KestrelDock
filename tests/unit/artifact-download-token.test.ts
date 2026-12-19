import assert from 'node:assert/strict';
import test from 'node:test';
import { createArtifactDownloadToken, verifyArtifactDownloadToken } from '../../dispatcher/core/artifact-download-token.js';

const secret = 'test-only-signing-secret-with-at-least-32-bytes';
const input = {
  nodeId: 'nanjing-vps',
  runId: 'run_20261219_abc123',
  artifactName: 'result.zip',
  sha256: 'a'.repeat(64),
};

test('token binds node, run, artifact and checksum and returns a bounded expiry', () => {
  const token = createArtifactDownloadToken(input, secret, { nowMs: 1_000_000, ttlSeconds: 60 });
  const claims = verifyArtifactDownloadToken(token, secret, { nowMs: 1_020_000 });
  assert.equal(claims.version, 1);
  assert.equal(claims.node_id, input.nodeId);
  assert.equal(claims.run_id, input.runId);
  assert.equal(claims.artifact_name, input.artifactName);
  assert.equal(claims.sha256, input.sha256);
  assert.equal(claims.exp, 1060);
});

test('token verifier rejects expired, tampered and wrongly signed tokens', () => {
  const token = createArtifactDownloadToken(input, secret, { nowMs: 1_000_000, ttlSeconds: 30 });
  assert.throws(() => verifyArtifactDownloadToken(token, secret, { nowMs: 1_031_000 }), /expired/);
  assert.throws(() => verifyArtifactDownloadToken(token + 'x', secret, { nowMs: 1_010_000 }), /signature|token/);
  assert.throws(() => verifyArtifactDownloadToken(token, 'different-signing-secret-with-32-bytes', { nowMs: 1_010_000 }), /signature/);
});

test('token creation rejects unsafe paths, malformed IDs, invalid hashes and weak secrets', () => {
  assert.throws(() => createArtifactDownloadToken({ ...input, artifactName: '../secret' }, secret), /artifact_name/);
  assert.throws(() => createArtifactDownloadToken({ ...input, artifactName: 'nested/file.zip' }, secret), /artifact_name/);
  assert.throws(() => createArtifactDownloadToken({ ...input, nodeId: '../node' }, secret), /node_id/);
  assert.throws(() => createArtifactDownloadToken({ ...input, sha256: 'not-a-hash' }, secret), /sha256/);
  assert.throws(() => createArtifactDownloadToken(input, 'short'), /32 bytes/);
});

test('token lifetime is capped to 30 minutes', () => {
  const token = createArtifactDownloadToken(input, secret, { nowMs: 10_000, ttlSeconds: 60 * 60 });
  const claims = verifyArtifactDownloadToken(token, secret, { nowMs: 10_001 });
  assert.equal(claims.exp, 1810);
});
