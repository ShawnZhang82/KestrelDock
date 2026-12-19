import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { StateStore } from '../../dispatcher/core/state-store.js';
import { RunAssetRegistry } from '../../dispatcher/core/run-asset-registry.js';

const roots: string[] = [];
const stores: StateStore[] = [];

async function fixture(artifactContent: string | Buffer = 'asset-registry-content') {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'kdk-assets-'));
  roots.push(root);
  const runsDir = path.join(root, 'runs');
  const outputsDir = path.join(root, 'outputs');
  const conversationsDir = path.join(root, 'conversations');
  const store = new StateStore(path.join(root, 'state.sqlite'), runsDir, { outputsDir, conversationsDir });
  stores.push(store);
  const runId = 'run_asset_001';
  store.createTask({
    runId,
    batchId: null,
    role: 'tester',
    task: 'asset registry fixture',
    requestJson: JSON.stringify({ prompt: 'fixture' }),
    affinityKey: 'asset-test',
    priority: 0,
    maxRetries: 0,
    timeoutSeconds: 30,
    sourceWorkspace: root,
  });
  const artifact = await store.writeArtifact(
    runId,
    'report.txt',
    artifactContent,
    Buffer.isBuffer(artifactContent) ? 'application/octet-stream' : 'text/plain; charset=utf-8',
  );
  store.transitionStatus(runId, 'succeeded', {
    result: { ok: true },
    artifacts: [artifact],
    summary: 'fixture complete',
  });
  fs.writeFileSync(path.join(runsDir, runId, 'worker.log'), 'worker output\n');
  fs.writeFileSync(path.join(runsDir, runId, 'worker.log.1'), 'rotated worker output');
  return { root, store, runId, artifact, registry: new RunAssetRegistry(store) };
}

afterEach(async () => {
  for (const store of stores.splice(0)) store.close();
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

describe('RunAssetRegistry', () => {
  it('opens only registered artifacts and hashes the same file descriptor used for streaming', async () => {
    const { runId, artifact, registry } = await fixture('binary-artifact-payload');
    const opened = await registry.openArtifactStream(runId, 'report.txt', artifact.sha256);
    const chunks: Buffer[] = [];
    for await (const chunk of opened.stream) chunks.push(Buffer.from(chunk));
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'binary-artifact-payload');
    assert.equal(opened.asset.sha256, artifact.sha256);

    await assert.rejects(
      () => registry.openArtifactStream(runId, 'missing.txt'),
      /not found/,
    );
    await assert.rejects(
      () => registry.openArtifactStream(runId, 'report.txt', 'b'.repeat(64)),
      /does not match/,
    );
    await assert.rejects(
      () => registry.openArtifactStream(runId, '../report.txt'),
      /Invalid artifact name/,
    );
    await assert.rejects(
      () => registry.openArtifactStream('run_other_tenant_001', 'report.txt', artifact.sha256),
      /not found/,
    );
  });

  it('terminates the stream if registered file contents change after preflight hashing', async () => {
    const { runId, registry } = await fixture(Buffer.from('original-binary-content'));
    const opened = await registry.openArtifactStream(runId, 'report.txt');
    assert.ok(opened.asset.path);
    fs.writeFileSync(opened.asset.path!, Buffer.from('tampered-after-preflight'));
    await assert.rejects(async () => {
      for await (const _chunk of opened.stream) {
        // Consume the complete stream so its final SHA-256 check executes.
      }
    }, /changed while it was being streamed/);
    await opened.close();
  });

  it('streams multi-megabyte artifacts in bounded chunks and closes cleanly on cancellation', async () => {
    const large = Buffer.alloc(8 * 1024 * 1024);
    for (let i = 0; i < large.length; i++) large[i] = (i * 31) % 256;
    const { runId, registry } = await fixture(large);
    const opened = await registry.openArtifactStream(runId, 'report.txt');
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of opened.stream) {
      const buffer = Buffer.from(chunk);
      chunks.push(buffer);
      total += buffer.length;
    }
    assert.equal(total, large.length);
    assert.deepEqual(Buffer.concat(chunks), large);

    const cancelled = await registry.openArtifactStream(runId, 'report.txt');
    const iterator = cancelled.stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    assert.ok(Buffer.from(first.value as Uint8Array).byteLength <= 128 * 1024);
    await iterator.return?.();
    await cancelled.close();
  });

  it('unifies SQLite records, run files, artifacts, output mirrors and conversations', async () => {
    const { runId, store, registry } = await fixture();
    const listed = registry.list({ runId, limit: 1000 });
    const kinds = new Set(listed.items.map((item) => item.kind));
    assert.ok(kinds.has('task_record'));
    assert.ok(kinds.has('request'));
    assert.ok(kinds.has('result'));
    assert.ok(kinds.has('event_records'));
    assert.ok(kinds.has('request_file'));
    assert.ok(kinds.has('event_log'));
    assert.ok(kinds.has('worker_log'));
    assert.ok(listed.items.some((item) => item.kind === 'worker_log' && item.name === 'worker.log.1'));
    assert.ok(kinds.has('artifact'));
    assert.ok(kinds.has('output_mirror'));
    assert.ok(kinds.has('conversation'));
    assert.equal(listed.summary.runCount, 1);
    assert.equal(listed.summary.missingCount, 0);

    const declaredOnlyAudit = registry.auditDuplicates({ runId });
    assert.equal(declaredOnlyAudit.duplicateGroupsTotal, 1);
    assert.equal(declaredOnlyAudit.declaredMirrorOnlyGroupsTotal, 1);
    assert.equal(declaredOnlyAudit.independentDuplicateGroupsTotal, 0);
    assert.equal(declaredOnlyAudit.independentDuplicateBytes, 0);

    const original = listed.items.find((item) => item.kind === 'artifact');
    const mirror = listed.items.find((item) => item.kind === 'output_mirror');
    assert.ok(original);
    assert.ok(mirror);
    assert.equal(mirror.relatedAssetId, original.assetId);
    const eventRecordCount = listed.items.find((item) => item.kind === 'event_records')?.eventCount;
    assert.equal(eventRecordCount, 4);
    const taskEvents = store.getEvents(runId);
    assert.ok(taskEvents.some((event) => event.eventType === 'status_changed'));
    assert.ok(taskEvents.some((event) => event.eventType === 'task_outcome'));
    const artifactEvent = taskEvents.find((event) => event.eventType === 'artifact_written');
    assert.ok(artifactEvent);
    assert.equal(artifactEvent.payload['name'], 'report.txt');
    assert.ok(!('content' in artifactEvent.payload));

    const verified = registry.verify({ runId });
    assert.ok(verified.matched >= 2, 'artifact and its output mirror should match the registered SHA-256');
    assert.equal(verified.mismatched, 0);
    assert.equal(registry.show(original.assetId)?.assetId, original.assetId);
  });

  it('keeps the exported Output mirror as an independent regular file', async () => {
    const { store, runId, artifact } = await fixture();
    const sourcePath = path.join(store.getRunDir(runId), artifact.relativePath);
    const mirrorPath = store.getOutputMirrorPath(runId, artifact.name, store.getTask(runId)?.createdAt);
    const sourceStat = fs.lstatSync(sourcePath);
    const mirrorStat = fs.lstatSync(mirrorPath);

    assert.equal(sourceStat.isFile(), true);
    assert.equal(mirrorStat.isFile(), true);
    assert.equal(mirrorStat.isSymbolicLink(), false);
    assert.notEqual(sourceStat.dev + ':' + sourceStat.ino, mirrorStat.dev + ':' + mirrorStat.ino);
    assert.equal(fs.readFileSync(mirrorPath, 'utf8'), 'asset-registry-content');

    fs.writeFileSync(mirrorPath, 'mirror-only mutation');
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), 'asset-registry-content');
    assert.equal(fs.readFileSync(mirrorPath, 'utf8'), 'mirror-only mutation');
  });

  it('keeps large CoW Output mirrors independent from their source artifact', async () => {
    const largeContent = 'x'.repeat(5 * 1024 * 1024);
    const { store, runId, artifact } = await fixture(largeContent);
    const sourcePath = path.join(store.getRunDir(runId), artifact.relativePath);
    const mirrorPath = store.getOutputMirrorPath(runId, artifact.name, store.getTask(runId)?.createdAt);
    const sourceStat = fs.lstatSync(sourcePath);
    const mirrorStat = fs.lstatSync(mirrorPath);

    assert.equal(sourceStat.isFile(), true);
    assert.equal(mirrorStat.isFile(), true);
    assert.notEqual(sourceStat.dev + ':' + sourceStat.ino, mirrorStat.dev + ':' + mirrorStat.ino);
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), largeContent);
    assert.equal(fs.readFileSync(mirrorPath, 'utf8'), largeContent);

    fs.writeFileSync(mirrorPath, 'large-mirror-only-mutation');
    assert.equal(fs.readFileSync(sourcePath, 'utf8'), largeContent);
    assert.equal(fs.readFileSync(mirrorPath, 'utf8'), 'large-mirror-only-mutation');
  });

  it('separates declared output mirrors from independent cross-Run duplicate content', async () => {
    const { root, store, runId, registry } = await fixture();
    const secondRunId = 'run_asset_002';
    store.createTask({
      runId: secondRunId,
      batchId: null,
      role: 'tester',
      task: 'second duplicate fixture',
      requestJson: JSON.stringify({ prompt: 'second fixture' }),
      affinityKey: 'asset-test',
      priority: 0,
      maxRetries: 0,
      timeoutSeconds: 30,
      sourceWorkspace: root,
    });
    const secondArtifact = await store.writeArtifact(secondRunId, 'second-report.txt', 'asset-registry-content');
    store.transitionStatus(secondRunId, 'succeeded', {
      result: { ok: true },
      artifacts: [secondArtifact],
      summary: 'second fixture complete',
    });

    const audit = registry.auditDuplicates({ limit: 10 });
    assert.equal(audit.runCount, 2);
    assert.equal(audit.candidateFiles, 4);
    assert.equal(audit.duplicateGroupsTotal, 1);
    assert.equal(audit.duplicateFileCount, 4);
    assert.equal(audit.grossDuplicateBytes, Buffer.byteLength('asset-registry-content') * 3);
    assert.equal(audit.declaredMirrorBytesInDuplicateGroups, Buffer.byteLength('asset-registry-content') * 2);
    assert.equal(audit.independentDuplicateBytes, Buffer.byteLength('asset-registry-content'));
    assert.equal(audit.independentDuplicateGroupsTotal, 1);
    assert.equal(audit.crossRunDuplicateGroupsTotal, 1);
    assert.equal(audit.crossRunDuplicateBytes, Buffer.byteLength('asset-registry-content'));
    assert.equal(audit.sameRunDuplicateBytes, 0);
    assert.equal(audit.declaredMirrorOnlyGroupsTotal, 0);
    assert.equal(audit.groups[0]?.declaredMirrorCount, 2);
    assert.equal(audit.groups[0]?.independentPhysicalCopyCount, 2);
    assert.equal(audit.groups[0]?.files.length, 4);
    assert.ok(audit.groups[0]?.files.some((file) => file.runId === runId && file.kind === 'artifact'));
    assert.ok(audit.groups[0]?.files.some((file) => file.runId === secondRunId && file.kind === 'artifact'));
  });

  it('does not treat a changed output mirror as a matching declared duplicate', async () => {
    const { runId, store, registry } = await fixture();
    const mirrorPath = store.getOutputMirrorPath(runId, 'report.txt', store.getTask(runId)?.createdAt);
    fs.writeFileSync(mirrorPath, 'altered mirror content');
    const audit = registry.auditDuplicates({ runId });
    assert.equal(audit.duplicateGroupsTotal, 0);
    assert.equal(audit.metadataMismatchFiles, 1);
  });

  it('detects changed output mirrors without changing either copy', async () => {
    const { runId, store, registry } = await fixture();
    const mirrorPath = store.getOutputMirrorPath(runId, 'report.txt', store.getTask(runId)?.createdAt);
    fs.writeFileSync(mirrorPath, 'altered mirror content');
    const result = registry.verify({ runId });
    assert.ok(result.mismatched >= 1);
    assert.ok(result.items.some((item) => item.kind === 'output_mirror' && item.state === 'mismatch'));
    assert.equal(fs.readFileSync(mirrorPath, 'utf8'), 'altered mirror content');
  });

  it('blocks symlinked artifacts that point outside the Run storage root', async () => {
    const { root, runId, store, registry } = await fixture();
    const outside = path.join(root, 'outside.txt');
    const artifactPath = path.join(store.getArtifactsDir(runId), 'report.txt');
    fs.writeFileSync(outside, 'outside secret');
    fs.unlinkSync(artifactPath);
    fs.symlinkSync(outside, artifactPath);

    const listed = registry.list({ runId, limit: 1000 });
    const artifact = listed.items.find((item) => item.kind === 'artifact');
    assert.ok(artifact);
    assert.equal(artifact.state, 'blocked');
    assert.match(artifact.stateReason ?? '', /Symbolic links/);
    const verified = registry.verify({ runId });
    assert.ok(verified.blocked >= 1);
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside secret');
  });

  it('paginates verification and reports the full number of filesystem assets', async () => {
    const { runId, registry } = await fixture();
    const first = registry.verify({ runId, limit: 1, offset: 0 });
    assert.equal(first.checked, 1);
    assert.ok(first.totalFiles > 1);
    assert.equal(first.hasMore, true);
    const second = registry.verify({ runId, limit: 1, offset: 1 });
    assert.equal(second.checked, 1);
    assert.equal(second.offset, 1);
    const artifactsOnly = registry.verify({ runId, kind: 'artifact', limit: 10 });
    assert.equal(artifactsOnly.totalFiles, 1);
    assert.ok(artifactsOnly.items.every((item) => item.kind === 'artifact'));
  });

  it('blocks a Run directory symlink that escapes the configured runs root', async () => {
    const { root, runId, store, registry } = await fixture();
    const runDir = store.getRunDir(runId);
    const outsideRun = path.join(root, 'outside-run');
    await fsp.mkdir(outsideRun, { recursive: true });
    await fsp.mkdir(path.join(outsideRun, 'artifacts'), { recursive: true });
    await fsp.writeFile(path.join(outsideRun, 'artifacts', 'report.txt'), 'outside run payload');
    await fsp.rename(runDir, path.join(root, 'moved-run'));
    fs.symlinkSync(outsideRun, runDir);

    const listed = registry.list({ runId, limit: 1000 });
    const artifact = listed.items.find((item) => item.kind === 'artifact');
    const request = listed.items.find((item) => item.kind === 'request_file');
    assert.equal(artifact?.state, 'blocked');
    assert.equal(request?.state, 'blocked');
    assert.match(artifact?.stateReason ?? '', /Run directory is a symlink/);
    const verified = registry.verify({ runId });
    assert.ok(verified.blocked >= 2);
    assert.equal(fs.readFileSync(path.join(outsideRun, 'artifacts', 'report.txt'), 'utf8'), 'outside run payload');
  });

  it('reports missing mirrors and supports kind filtering and paging', async () => {
    const { runId, store, registry } = await fixture();
    const mirrorPath = store.getOutputMirrorPath(runId, 'report.txt', store.getTask(runId)?.createdAt);
    fs.unlinkSync(mirrorPath);

    const page = registry.list({ runId, kind: 'artifact', limit: 1, offset: 0 });
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0]?.kind, 'artifact');
    const mirror = registry.list({ runId, kind: 'output_mirror', limit: 10 }).items[0];
    assert.equal(mirror?.state, 'missing');
  });
});
