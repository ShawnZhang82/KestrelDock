import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import type { LifecycleStatus } from '../../dispatcher/core/storage-snapshot.js';
import {
  DEFAULT_GROWTH_DAYS,
  STORAGE_SNAPSHOT_FILE,
  STORAGE_SNAPSHOT_VERSION,
  StorageSnapshotStore,
} from '../../dispatcher/core/storage-snapshot.js';

const tempRoots: string[] = [];

async function makeDataRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kdk-storage-snapshot-'));
  tempRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) =>
    fs.rm(root, { recursive: true, force: true }),
  ));
});

function makeStatus(overrides: {
  runsBytes?: number;
  outputsBytes?: number;
  conversationsBytes?: number;
  runsFiles?: number;
  filesystem?: LifecycleStatus['filesystem'];
  quarantineJobs?: number;
} = {}): LifecycleStatus {
  return {
    enabled: true,
    dryRunByDefault: true,
    roots: {
      runs: { path: '/data/runs', files: overrides.runsFiles ?? 3, bytes: overrides.runsBytes ?? 1000 },
      outputs: { path: '/data/outputs', files: 2, bytes: overrides.outputsBytes ?? 500 },
      conversations: { path: '/data/conversations', files: 1, bytes: overrides.conversationsBytes ?? 250 },
    },
    filesystem: overrides.filesystem !== undefined ? overrides.filesystem : {
      probePath: '/data',
      totalBytes: 1_000_000,
      capacityUsedBytes: 400_000,
      freeBytes: 600_000,
      availableBytes: 550_000,
      usedPercent: 45,
      level: 'normal',
      sampledAt: '2026-12-17T10:00:00.000Z',
      thresholds: { warningPercent: 70, cleanupPercent: 85, emergencyPercent: 92 },
    },
    quarantineJobs: overrides.quarantineJobs ?? 0,
    quarantineDays: 7,
    warnings: [],
  };
}

function fixedNow(isoLocal: string): () => number {
  // Construct via local-time parts so the injected clock is deterministic
  // regardless of the machine's timezone.
  const [year, month, day, hour = '12', minute = '00', second = '00'] = isoLocal.split(/[T\- :]/);
  return () => new Date(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second),
  ).getTime();
}

async function readLines(filePath: string): Promise<string[]> {
  return (await fs.readFile(filePath, 'utf8')).split('\n').filter((line) => line !== '');
}

describe('StorageSnapshotStore', () => {
  it('appends a versioned JSONL snapshot under userDataDir', async () => {
    const root = await makeDataRoot();
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T10:00:00'),
    });
    const record = await store.append(makeStatus());

    assert.equal(record.version, STORAGE_SNAPSHOT_VERSION);
    assert.equal(record.localDate, '2025-03-01');
    assert.equal(record.nodeId, 'node-a');
    assert.equal(store.snapshotPath, path.join(root, STORAGE_SNAPSHOT_FILE));

    const lines = await readLines(store.snapshotPath);
    assert.equal(lines.length, 1);
    assert.deepEqual(JSON.parse(lines[0]!), record);
  });

  it('is idempotent per (localDate, nodeId): same-day repeat returns existing snapshot', async () => {
    const root = await makeDataRoot();
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T10:00:00'),
    });
    const first = await store.append(makeStatus({ runsBytes: 1000 }));
    const second = await store.append(makeStatus({ runsBytes: 9999 }));

    assert.deepEqual(second, first);
    const lines = await readLines(store.snapshotPath);
    assert.equal(lines.length, 1);
  });

  it('serializes same-day appends across separate store instances', async () => {
    const root = await makeDataRoot();
    const options = {
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T08:00:00'),
    };
    const firstStore = new StorageSnapshotStore(options);
    const secondStore = new StorageSnapshotStore(options);
    const [first, second] = await Promise.all([
      firstStore.append(makeStatus({ runsBytes: 1000 })),
      secondStore.append(makeStatus({ runsBytes: 9000 })),
    ]);
    assert.deepEqual(first, second);
    assert.equal((await readLines(firstStore.snapshotPath)).length, 1);
  });

  it('keeps history across dates and computes growth between real snapshots', async () => {
    const root = await makeDataRoot();
    let now = fixedNow('2025-03-01T08:00:00');
    const store = new StorageSnapshotStore({ userDataDir: root, nodeId: 'node-a', now: () => now() });

    await store.append(makeStatus({ runsBytes: 1000, outputsBytes: 500, conversationsBytes: 250 }));
    now = fixedNow('2025-03-02T08:00:00');
    await store.append(makeStatus({ runsBytes: 1100, outputsBytes: 500, conversationsBytes: 250 }));
    now = fixedNow('2025-03-05T08:00:00');
    await store.append(makeStatus({ runsBytes: 1350, outputsBytes: 500, conversationsBytes: 250 }));

    const lines = await readLines(store.snapshotPath);
    assert.equal(lines.length, 3);

    const report = await store.readGrowth(30);
    assert.equal(report.status, 'ok');
    assert.equal(report.days, 30);
    assert.equal(report.points.length, 3);
    assert.deepEqual(report.points.map((point) => point.localDate), [
      '2025-03-01', '2025-03-02', '2025-03-05',
    ]);

    const [first, second, third] = report.points;
    assert.equal(first!.deltaBytes, null);
    assert.equal(first!.growthPercent, null);
    assert.equal(second!.deltaBytes, 100);
    assert.equal(second!.growthPercent, 5.7);
    assert.equal(second!.filesystemTotalBytes, 1_000_000);
    assert.equal(second!.filesystemCapacityUsedBytes, 400_000);
    assert.equal(second!.filesystemFreeBytes, 600_000);
    assert.equal(second!.filesystemAvailableBytes, 550_000);
    assert.equal(second!.filesystemUsedPercent, 45);
    // No interpolation: the gap day (03-03/03-04) is absent, delta spans the gap.
    assert.equal(third!.deltaBytes, 250);
    assert.equal(third!.growthPercent, 13.5);
  });

  it('returns status empty for missing file and empty history', async () => {
    const root = await makeDataRoot();
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T08:00:00'),
    });
    const report = await store.readGrowth();
    assert.equal(report.status, 'empty');
    assert.deepEqual(report.points, []);
    assert.equal(report.days, DEFAULT_GROWTH_DAYS);
  });

  it('preserves filesystem=null and aggregates root totals', async () => {
    const root = await makeDataRoot();
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T08:00:00'),
    });
    const record = await store.append(makeStatus({
      runsBytes: 100,
      outputsBytes: 200,
      conversationsBytes: 300,
      runsFiles: 4,
      filesystem: null,
      quarantineJobs: 2,
    }));

    assert.equal(record.filesystem, null);
    assert.deepEqual(record.totals, { files: 4 + 2 + 1, bytes: 600 });
    assert.deepEqual(record.roots.runs, { files: 4, bytes: 100 });
    assert.equal(record.quarantineJobs, 2);
  });

  it('skips corrupt records and a torn final line without failing', async () => {
    const root = await makeDataRoot();
    let now = fixedNow('2025-03-01T08:00:00');
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: () => now(),
    });
    await store.append(makeStatus({ runsBytes: 1000 }));

    const good = JSON.stringify({
      version: STORAGE_SNAPSHOT_VERSION,
      localDate: '2025-03-02',
      nodeId: 'node-a',
      capturedAt: '2025-03-02T08:00:00.000Z',
      roots: {
        runs: { files: 1, bytes: 1200 },
        outputs: { files: 1, bytes: 500 },
        conversations: { files: 1, bytes: 250 },
      },
      totals: { files: 3, bytes: 1950 },
      filesystem: null,
      quarantineJobs: 0,
    });
    await fs.appendFile(store.snapshotPath, [
      '', // blank line
      good + '\n',
      '{"version":99,"localDate":"2025-03-03","nodeId":"node-a"}\n', // unknown version
      '{"version":1,"localDate":"nope","nodeId":"node-a"}\n', // bad date
      '{"version":1,"localDate":"2025-03-04","nodeId":"node-b","capturedAt":"2025-03-04T08:00:00.000Z","roots":{"runs":{"files":0,"bytes":0},"outputs":{"files":0,"bytes":0},"conversations":{"files":0,"bytes":0}},"totals":{"files":0,"bytes":0},"filesystem":null,"quarantineJobs":0}\n', // other node
      '{"broken": true', // torn final line (no newline terminator)
    ].join(''));

    const report = await store.readGrowth(30);
    assert.equal(report.status, 'ok');
    assert.deepEqual(report.points.map((point) => point.localDate), ['2025-03-01', '2025-03-02']);
    assert.equal(report.points[1]!.deltaBytes, 200);

    // A subsequent append on 03-02 must reuse the surviving good record.
    now = fixedNow('2025-03-02T09:00:00');
    const again = await store.append(makeStatus({ runsBytes: 9999 }));
    assert.equal(again.localDate, '2025-03-02');
    assert.equal(again.totals.bytes, 1950);
  });

  it('validates the days parameter (default 30, range 1..365)', async () => {
    const root = await makeDataRoot();
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T08:00:00'),
    });
    assert.equal((await store.readGrowth()).days, DEFAULT_GROWTH_DAYS);
    assert.equal((await store.readGrowth(1)).days, 1);
    assert.equal((await store.readGrowth(365)).days, 365);
    for (const invalid of [0, 366, -1, 1.5, NaN, Infinity]) {
      await assert.rejects(() => store.readGrowth(invalid), /integer between 1 and 365/);
    }
  });

  it('honors the days window cutoff', async () => {
    const root = await makeDataRoot();
    let now = fixedNow('2025-03-01T08:00:00');
    const store = new StorageSnapshotStore({ userDataDir: root, nodeId: 'node-a', now: () => now() });
    await store.append(makeStatus({ runsBytes: 100 }));
    now = fixedNow('2025-03-10T08:00:00');
    await store.append(makeStatus({ runsBytes: 200 }));

    const windowed = await store.readGrowth(5);
    assert.deepEqual(windowed.points.map((point) => point.localDate), ['2025-03-10']);
    assert.equal(windowed.points[0]!.deltaBytes, null);

    const full = await store.readGrowth(30);
    assert.equal(full.points.length, 2);
  });

  it('rejects non-finite numeric fields in status input', async () => {
    const root = await makeDataRoot();
    const store = new StorageSnapshotStore({
      userDataDir: root,
      nodeId: 'node-a',
      now: fixedNow('2025-03-01T08:00:00'),
    });
    const status = makeStatus();
    (status.roots.runs as { bytes: number }).bytes = Number.NaN;
    await assert.rejects(() => store.append(status), /Invalid status root stats/);
  });
});