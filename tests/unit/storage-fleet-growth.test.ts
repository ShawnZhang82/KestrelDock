import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { StorageFleetGrowthManager } from '../../dispatcher/core/storage-fleet-growth.js';
import { StorageSnapshotStore, type LifecycleStatus, type StorageGrowthReport } from '../../dispatcher/core/storage-snapshot.js';
import type { ComputeNodeConfig } from '../../dispatcher/core/types.js';

const NOW = Date.parse('2026-12-17T13:00:00.000Z');

function makeNode(id: string, enabled = true): ComputeNodeConfig {
  return {
    id,
    title: id.toUpperCase(),
    enabled,
    url: 'http://100.64.0.10:8790',
    readonly_only: false,
    trust_zone: 'private_lan',
    allow_private_http: false,
    priority: 0,
    tags: [],
    timeout_seconds: 10,
  };
}

function makeStatus(bytes: number): LifecycleStatus {
  return {
    roots: {
      runs: { files: 1, bytes },
      outputs: { files: 0, bytes: 0 },
      conversations: { files: 0, bytes: 0 },
    },
    filesystem: null,
    quarantineJobs: 0,
  } as LifecycleStatus;
}

function makeReport(samples: Array<{ date: string; bytes: number }>, days = 30): StorageGrowthReport {
  return {
    status: samples.length === 0 ? 'empty' : 'ok',
    days,
    points: samples.map((sample, index) => ({
      localDate: sample.date,
      capturedAt: sample.date + 'T12:00:00.000Z',
      totalBytes: sample.bytes,
      filesystemTotalBytes: null,
      filesystemCapacityUsedBytes: null,
      filesystemFreeBytes: null,
      filesystemAvailableBytes: null,
      filesystemUsedPercent: null,
      deltaBytes: index === 0 ? null : sample.bytes - samples[index - 1]!.bytes,
      growthPercent: index === 0 || samples[index - 1]!.bytes === 0
        ? null
        : Math.round(((sample.bytes - samples[index - 1]!.bytes) / samples[index - 1]!.bytes) * 1000) / 10,
    })),
  };
}

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'kdk-storage-fleet-test-'));
}

function makeFederation(
  nodes: ComputeNodeConfig[],
  reports: Record<string, unknown>,
  offline: string[] = [],
  onRemoteCall?: () => void,
) {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  return {
    listNodes: () => nodes,
    probeNode: async (id: string) => ({
      node: byId.get(id)!,
      online: !offline.includes(id),
      latencyMs: 2,
      checkedAt: new Date(NOW).toISOString(),
    }),
    callRemoteMcpTool: async (id: string, toolName: string, args: Record<string, unknown>) => {
      assert.equal(toolName, 'storage_growth');
      assert.equal(args['days'], 30);
      onRemoteCall?.();
      if (!(id in reports)) throw new Error('missing report');
      return reports[id];
    },
  };
}

test('aggregates complete local and remote samples by UTC day', async () => {
  const userDataDir = await makeTempDir();
  try {
    let now = Date.parse('2026-12-16T12:00:00.000Z');
    const localStore = new StorageSnapshotStore({
      userDataDir,
      nodeId: 'hub',
      now: () => now,
    });
    await localStore.append(makeStatus(100));
    now = Date.parse('2026-12-17T12:00:00.000Z');
    await localStore.append(makeStatus(120));

    const nodes = [makeNode('tokyo')];
    const federation = makeFederation(nodes, {
      tokyo: makeReport([
        { date: '2026-12-16', bytes: 200 },
        { date: '2026-12-17', bytes: 240 },
      ]),
    });
    const manager = new StorageFleetGrowthManager({
      userDataDir,
      localNodeId: 'hub',
      nodeFederation: federation as never,
      now: () => NOW,
    });

    const report = await manager.readGrowth(30);
    assert.equal(report.status, 'ok');
    assert.equal(report.expectedNodeCount, 2);
    assert.equal(report.reportedNodeCount, 2);
    assert.equal(report.points.length, 2);
    assert.deepEqual(report.points.map((point) => point.observedManagedBytes), [300, 360]);
    assert.ok(report.points.every((point) => point.complete && point.observedNodeCount === 2));
    assert.equal(report.points[1]!.deltaBytes, 60);
    assert.equal(report.points[1]!.deltaDays, 1);
    assert.equal(report.points[1]!.growthPercent, 20);
    assert.equal(report.nodes.find((node) => node.nodeId === 'tokyo')!.state, 'ok');
    assert.equal(report.forecast.status, 'insufficient');
    assert.equal(report.forecast.horizonDays, 30);
    assert.equal(report.forecast.sampleCount, 2);
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test('keeps offline nodes unknown and marks the fleet sum as partial', async () => {
  const userDataDir = await makeTempDir();
  try {
    const nodes = [makeNode('tokyo'), makeNode('nanjing'), makeNode('disabled', false)];
    const federation = makeFederation(
      nodes,
      { tokyo: makeReport([{ date: '2026-12-17', bytes: 900 }]) },
      ['nanjing'],
    );
    const manager = new StorageFleetGrowthManager({
      userDataDir,
      localNodeId: 'hub',
      nodeFederation: federation as never,
      now: () => NOW,
    });

    const report = await manager.readGrowth(30);
    assert.equal(report.status, 'partial');
    assert.equal(report.expectedNodeCount, 3);
    assert.equal(report.nodes.find((node) => node.nodeId === 'nanjing')!.state, 'offline');
    assert.equal(report.nodes.find((node) => node.nodeId === 'disabled')!.state, 'disabled');
    const point = report.points[0]!;
    assert.equal(point.observedManagedBytes, 900);
    assert.equal(point.observedNodeCount, 1);
    assert.equal(point.complete, false);
    assert.equal(point.deltaBytes, null);
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test('rejects malformed remote payloads and reports stale samples explicitly', async () => {
  const userDataDir = await makeTempDir();
  try {
    const staleReport = makeReport([{ date: '2026-12-15', bytes: 100 }]);
    const malformedReport = makeReport([{ date: '2026-12-17', bytes: 100 }]);
    malformedReport.points[0]!.totalBytes = -1;
    const nodes = [makeNode('stale'), makeNode('malformed')];
    const federation = makeFederation(nodes, {
      stale: staleReport,
      malformed: malformedReport,
    });
    const manager = new StorageFleetGrowthManager({
      userDataDir,
      localNodeId: 'hub',
      nodeFederation: federation as never,
      now: () => NOW,
    });

    const report = await manager.readGrowth(30);
    assert.equal(report.status, 'partial');
    assert.equal(report.nodes.find((node) => node.nodeId === 'stale')!.state, 'stale');
    assert.equal(report.nodes.find((node) => node.nodeId === 'malformed')!.state, 'error');
    assert.equal(report.nodes.find((node) => node.nodeId === 'malformed')!.report, undefined);
    assert.deepEqual(report.points, [], 'stale and malformed samples must not be counted in fleet aggregates');
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test('bounds concurrent remote node reads', async () => {
  const userDataDir = await makeTempDir();
  try {
    const nodes = ['n1', 'n2', 'n3', 'n4', 'n5'].map((id) => makeNode(id));
    const reports = Object.fromEntries(nodes.map((node) => [
      node.id,
      makeReport([{ date: '2026-12-17', bytes: 10 }]),
    ]));
    let active = 0;
    let maxActive = 0;
    const federation = makeFederation(nodes, reports, [], () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
    });
    const wrappedFederation = {
      ...federation,
      callRemoteMcpTool: async (id: string, toolName: string, args: Record<string, unknown>) => {
        try {
          const result = await federation.callRemoteMcpTool(id, toolName, args);
          await new Promise((resolve) => setTimeout(resolve, 10));
          return result;
        } finally {
          active -= 1;
        }
      },
    };
    const manager = new StorageFleetGrowthManager({
      userDataDir,
      localNodeId: 'hub',
      nodeFederation: wrappedFederation as never,
      now: () => NOW,
      remoteConcurrency: 2,
    });

    await manager.readGrowth(30);
    assert.ok(maxActive <= 2);
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});

test('validates the requested history window', async () => {
  const userDataDir = await makeTempDir();
  try {
    const manager = new StorageFleetGrowthManager({
      userDataDir,
      localNodeId: 'hub',
      nodeFederation: makeFederation([], {}) as never,
      now: () => NOW,
    });
    await assert.rejects(manager.readGrowth(0), /between 1 and 365/);
    await assert.rejects(manager.readGrowth(366), /between 1 and 365/);
    await assert.rejects(manager.readGrowth(30, 0), /Forecast horizon must be an integer between 1 and 365/);
    await assert.rejects(manager.readGrowth(30, 366), /Forecast horizon must be an integer between 1 and 365/);
  } finally {
    await fs.rm(userDataDir, { recursive: true, force: true });
  }
});
