import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  STORAGE_ALERT_STATE_FILE,
  StorageAlertManager,
} from '../../dispatcher/core/storage-alert-manager.js';
import type { LifecycleConfig } from '../../dispatcher/core/config.js';
import type { StorageFleetGrowthPoint, StorageFleetGrowthReport } from '../../dispatcher/core/storage-fleet-growth.js';
import type { NodeStorageCapacity } from '../../dispatcher/core/types.js';

const DISK: LifecycleConfig['disk'] = {
  warning_percent: 70,
  cleanup_percent: 85,
  emergency_percent: 92,
};

function alertConfig(overrides: Partial<LifecycleConfig['alerts']> = {}): LifecycleConfig['alerts'] {
  return {
    enabled: true,
    hysteresis_percent: 5,
    sustained_samples: 2,
    sample_cooldown_seconds: 300,
    growth_anomaly_multiplier: 3,
    minimum_growth_bytes_per_day: 100,
    dedupe_window_minutes: 60,
    ...overrides,
  };
}

function makeCapacity(usedPercent: number, sampledAt: number): NodeStorageCapacity {
  const totalBytes = 100_000;
  const availableBytes = Math.round(totalBytes * (1 - usedPercent / 100));
  return {
    state: 'ok',
    total_bytes: totalBytes,
    available_bytes: availableBytes,
    used_percent: usedPercent,
    pressure_level: usedPercent >= 92 ? 'emergency' : usedPercent >= 85 ? 'cleanup' : usedPercent >= 70 ? 'warning' : 'normal',
    sampled_at: new Date(sampledAt).toISOString(),
  };
}

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'kdk-storage-alert-test-'));
}

function manager(userDataDir: string, now: () => number, overrides: Partial<LifecycleConfig['alerts']> = {}): StorageAlertManager {
  return new StorageAlertManager({
    userDataDir,
    disk: DISK,
    config: alertConfig(overrides),
    now,
  });
}

function node(sampleAt: number, usedPercent: number, online = true) {
  return {
    nodeId: 'hub',
    title: 'Hub',
    enabled: true,
    online,
    storageCapacity: makeCapacity(usedPercent, sampleAt),
  };
}

function growthPoint(
  date: string,
  bytes: number,
  deltaBytes: number | null,
): StorageFleetGrowthPoint {
  return {
    utcDate: date,
    observedManagedBytes: bytes,
    observedNodeCount: 2,
    expectedNodeCount: 2,
    complete: true,
    deltaBytes,
    deltaDays: deltaBytes === null ? null : 1,
    growthPercent: null,
    observedFilesystemCapacityBytes: 1_000_000,
    filesystemCapacityNodeCount: 2,
  };
}

function growthReport(points: StorageFleetGrowthPoint[]): StorageFleetGrowthReport {
  return {
    version: 1,
    status: 'ok',
    localNodeId: 'hub',
    generatedAt: new Date(Date.parse('2026-12-17T12:00:00.000Z')).toISOString(),
    days: 365,
    expectedNodeCount: 2,
    reportedNodeCount: 2,
    nodes: [],
    points,
    forecast: {
      status: 'insufficient',
      method: 'theil_sen_median_slope',
      horizonDays: 30,
      dataQuality: 'insufficient',
      trend: 'unknown',
      capacityContinuity: 'stable',
      sampleCount: points.length,
      intervalCount: 0,
      firstSampleDate: points[0]?.utcDate ?? null,
      lastSampleDate: points[points.length - 1]?.utcDate ?? null,
      baselineManagedBytes: points[points.length - 1]?.observedManagedBytes ?? null,
      estimatedDailyGrowthBytes: null,
      estimatedHorizonChangeBytes: null,
      projectedManagedBytes: null,
      projectedRangeLowerBytes: null,
      projectedRangeUpperBytes: null,
      note: 'test forecast placeholder',
    },
  };
}

test('opens a disk warning after distinct sustained samples and deduplicates repeat reads', async () => {
  const dir = await makeTempDir();
  try {
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const alertManager = manager(dir, () => now);
    const first = await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });
    assert.equal(first.status, 'ok');
    assert.equal(first.pendingCount, 1);
    assert.equal(first.activeAlerts.length, 0);

    now += 5 * 60 * 1000;
    const second = await alertManager.evaluate({ nodes: [node(now, 76)], growth: null });
    assert.equal(second.status, 'warning');
    assert.equal(second.activeAlerts.length, 1);
    assert.equal(second.activeAlerts[0]!.severity, 'warning');
    assert.equal(second.recentEvents.filter((event) => event.action === 'opened').length, 1);

    // Same observation is not counted again, even after cooldown has elapsed.
    now += 10 * 60 * 1000;
    const repeated = await alertManager.evaluate({ nodes: [node(now - 5 * 60 * 1000, 76)], growth: null });
    assert.equal(repeated.activeAlerts.length, 1);
    assert.equal(repeated.recentEvents.filter((event) => event.action === 'opened').length, 1);

    // A fresh manager instance loads durable state and returns the same active alert.
    const restarted = manager(dir, () => now);
    const persisted = await restarted.evaluate({ nodes: [node(now - 5 * 60 * 1000, 76)], growth: null });
    assert.equal(persisted.activeAlerts.length, 1);
    assert.equal(persisted.activeAlerts[0]!.severity, 'warning');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('uses hysteresis and sustained recovery before resolving a disk alert', async () => {
  const dir = await makeTempDir();
  try {
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const alertManager = manager(dir, () => now);
    await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });
    now += 300_000;
    await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });

    now += 300_000;
    const withinHysteresis = await alertManager.evaluate({ nodes: [node(now, 66)], growth: null });
    assert.equal(withinHysteresis.activeAlerts.length, 1);

    now += 300_000;
    const firstClear = await alertManager.evaluate({ nodes: [node(now, 64)], growth: null });
    assert.equal(firstClear.activeAlerts.length, 1);

    now += 300_000;
    const resolved = await alertManager.evaluate({ nodes: [node(now, 64)], growth: null });
    assert.equal(resolved.activeAlerts.length, 0);
    assert.equal(resolved.status, 'ok');
    assert.ok(resolved.recentEvents.some((event) => event.action === 'resolved'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('escalates sustained warning to critical and records the transition once', async () => {
  const dir = await makeTempDir();
  try {
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const alertManager = manager(dir, () => now);
    await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });
    now += 300_000;
    await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });
    assert.equal((await alertManager.evaluate({ nodes: [node(now, 75)], growth: null })).activeAlerts[0]!.severity, 'warning');

    now += 300_000;
    const firstCritical = await alertManager.evaluate({ nodes: [node(now, 95)], growth: null });
    assert.equal(firstCritical.activeAlerts[0]!.severity, 'warning');

    now += 300_000;
    const escalated = await alertManager.evaluate({ nodes: [node(now, 95)], growth: null });
    assert.equal(escalated.status, 'critical');
    assert.equal(escalated.activeAlerts[0]!.severity, 'critical');
    assert.equal(escalated.recentEvents.filter((event) => event.action === 'escalated').length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('offline and stale telemetry never clears an existing active alert', async () => {
  const dir = await makeTempDir();
  try {
    let now = Date.parse('2026-12-17T10:00:00.000Z');
    const alertManager = manager(dir, () => now);
    await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });
    now += 300_000;
    await alertManager.evaluate({ nodes: [node(now, 75)], growth: null });

    now += 300_000;
    const offline = await alertManager.evaluate({ nodes: [node(now, 20, false)], growth: null });
    assert.equal(offline.status, 'warning');
    assert.equal(offline.activeAlerts.length, 1);
    assert.equal(offline.unavailableNodeCount, 1);

    const staleAt = now - 60 * 60 * 1000;
    const stale = await alertManager.evaluate({ nodes: [node(staleAt, 20)], growth: null });
    assert.equal(stale.activeAlerts.length, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('detects sustained fleet growth anomalies from complete daily buckets', async () => {
  const dir = await makeTempDir();
  try {
    let now = Date.parse('2026-12-17T12:00:00.000Z');
    const alertManager = manager(dir, () => now, {
      minimum_growth_bytes_per_day: 100,
      growth_anomaly_multiplier: 3,
      sustained_samples: 2,
    });
    const points = [
      growthPoint('2026-12-01', 1_000, null),
      growthPoint('2026-12-02', 1_100, 100),
      growthPoint('2026-12-03', 1_200, 100),
      growthPoint('2026-12-04', 1_300, 100),
      growthPoint('2026-12-05', 1_400, 100),
      growthPoint('2026-12-06', 1_800, 400),
    ];
    const first = await alertManager.evaluate({ nodes: [], growth: growthReport(points) });
    assert.equal(first.activeAlerts.length, 0);
    assert.equal(first.pendingCount, 1);

    points.push(growthPoint('2026-12-07', 2_200, 400));
    now += 300_000;
    const second = await alertManager.evaluate({ nodes: [], growth: growthReport(points) });
    assert.equal(second.status, 'warning');
    assert.equal(second.activeAlerts.length, 1);
    assert.equal(second.activeAlerts[0]!.type, 'growth_anomaly');
    assert.equal(second.activeAlerts[0]!.nodeId, 'fleet');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('normal telemetry does not create or rewrite an alert state file', async () => {
  const dir = await makeTempDir();
  try {
    let now = Date.now();
    const alertManager = manager(dir, () => now);
    const report = await alertManager.evaluate({ nodes: [node(now, 50)], growth: null });
    assert.equal(report.status, 'ok');
    await assert.rejects(fs.access(path.join(dir, STORAGE_ALERT_STATE_FILE)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('rejects malformed persisted alert state rather than overwriting it', async () => {
  const dir = await makeTempDir();
  try {
    await fs.writeFile(path.join(dir, STORAGE_ALERT_STATE_FILE), '{"version":99}', 'utf8');
    const alertManager = manager(dir, () => Date.now());
    await assert.rejects(
      alertManager.evaluate({ nodes: [node(Date.now(), 75)], growth: null }),
      /unsupported or invalid format/,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('disabled alert policy reports disabled without generating state', async () => {
  const dir = await makeTempDir();
  try {
    const now = Date.now();
    const alertManager = manager(dir, () => now, { enabled: false });
    const report = await alertManager.evaluate({ nodes: [node(now, 99)], growth: null });
    assert.equal(report.status, 'disabled');
    assert.equal(report.activeAlerts.length, 0);
    await assert.rejects(fs.access(path.join(dir, STORAGE_ALERT_STATE_FILE)));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
