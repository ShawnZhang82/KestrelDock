import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeVerifiedCacheManifestSidecar, createOpsServiceHost } from '../../dispatcher/core/ops-host-adapter.js';

test('warm sidecar manifest writer aligns auditHubReleaseCache so verified cache reports cache_healthy=true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kdk-cache-sidecar-'));
  try {
    const tagDir = path.join(tmp, 'release-cache', 'v0.14.1');
    fs.mkdirSync(tagDir, { recursive: true });
    const archiveName = 'kestreldock-v0.14.1-universal.tar.gz';
    const archivePath = path.join(tagDir, archiveName);
    const payload = Buffer.from('verified test tarball payload for sha256 check');
    fs.writeFileSync(archivePath, payload);
    const sha = crypto.createHash('sha256').update(payload).digest('hex');

    const manifest = {
      package: 'kestreldock',
      version: '0.14.1',
      sha256: sha,
      deployable: true,
      gitCommit: 'a'.repeat(40),
      target: { platform: 'any', arch: 'any' },
    };

    const fakeDispatcher = {
      config: { paths: { userDataDir: tmp } },
      nodeFederation: { localNodeId: 'kdk-hub' },
      checkLatestRelease: async () => ({ latest_tag: 'v0.14.1', error: null }),
    };
    const host = createOpsServiceHost(fakeDispatcher as never);

    // Before sidecar: tarball exists without manifest -> audit flags invalid
    const before = (await host.auditReleaseCache()) as Record<string, unknown>;
    assert.equal(before.cache_healthy, false);
    assert.equal(before.cache_repairable, true);
    assert.deepEqual(before.invalid_archives, [`v0.14.1/${archiveName}`]);

    await writeVerifiedCacheManifestSidecar(archivePath, manifest, sha);
    const sidecar = JSON.parse(fs.readFileSync(`${archivePath}.manifest.json`, 'utf8')) as Record<string, unknown>;
    assert.equal(sidecar.sha256, sha);

    // After sidecar: audit now verifies sha256 cleanly -> cache healthy
    const after = (await host.auditReleaseCache()) as Record<string, unknown>;
    assert.equal(after.cache_healthy, true, JSON.stringify(after));
    assert.equal(after.all_cached_valid, true);
    assert.deepEqual(after.invalid_archives, []);
    assert.equal(after.cache_repairable, false);

    // Mismatched manifest sha is refused and does not overwrite good sidecar
    await assert.rejects(
      () => writeVerifiedCacheManifestSidecar(archivePath, { ...manifest, sha256: 'b'.repeat(64) }, sha),
      /sha256 mismatch/,
    );
    const unchanged = JSON.parse(fs.readFileSync(`${archivePath}.manifest.json`, 'utf8')) as Record<string, unknown>;
    assert.equal(unchanged.sha256, sha);
    assert.deepEqual(fs.readdirSync(tagDir).filter((f) => f.endsWith('.tmp')), []);

    const src = fs.readFileSync(path.join(process.cwd(), 'dispatcher/core/ops-host-adapter.ts'), 'utf8');
    assert.ok(!src.includes("redirect: 'follow'"), 'ops-host-adapter must not use unchecked redirect follow downloads');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
