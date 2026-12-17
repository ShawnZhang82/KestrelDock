import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateStorageForecast } from '../../dispatcher/core/storage-forecast.js';
import type { StorageFleetGrowthPoint } from '../../dispatcher/core/storage-fleet-growth.js';

function point(
  utcDate: string,
  bytes: number,
  options: Partial<StorageFleetGrowthPoint> = {},
): StorageFleetGrowthPoint {
  return {
    utcDate,
    observedManagedBytes: bytes,
    observedNodeCount: 2,
    expectedNodeCount: 2,
    complete: true,
    deltaBytes: null,
    deltaDays: null,
    growthPercent: null,
    observedFilesystemCapacityBytes: 1_000_000,
    filesystemCapacityNodeCount: 2,
    ...options,
  };
}

test('returns insufficient history instead of fabricating values for fewer than three samples', () => {
  const forecast = calculateStorageForecast([
    point('2026-12-01', 100),
    point('2026-12-03', 140),
  ], 30);
  assert.equal(forecast.status, 'insufficient');
  assert.equal(forecast.dataQuality, 'insufficient');
  assert.equal(forecast.sampleCount, 2);
  assert.equal(forecast.projectedManagedBytes, null);
  assert.equal(forecast.estimatedDailyGrowthBytes, null);
});

test('uses robust pairwise median slope, resists a one-day outlier, and does not fill missing days', () => {
  const forecast = calculateStorageForecast([
    point('2026-12-01', 100),
    point('2026-12-02', 120),
    point('2026-12-03', 14_000),
    point('2026-12-04', 160),
    point('2026-12-07', 220),
  ], 30);
  assert.equal(forecast.status, 'available');
  assert.equal(forecast.method, 'theil_sen_median_slope');
  assert.equal(forecast.sampleCount, 5);
  assert.equal(forecast.intervalCount, 10);
  assert.equal(forecast.estimatedDailyGrowthBytes, 20);
  assert.equal(forecast.estimatedHorizonChangeBytes, 600);
  assert.equal(forecast.baselineManagedBytes, 220);
  assert.equal(forecast.projectedManagedBytes, 820);
  assert.equal(forecast.dataQuality, 'low');
  assert.equal(forecast.capacityContinuity, 'stable');
});

test('excludes partial and topology-mismatched buckets', () => {
  const forecast = calculateStorageForecast([
    point('2026-12-01', 100),
    point('2026-12-02', 120, { complete: false, observedNodeCount: 1 }),
    point('2026-12-03', 140, { expectedNodeCount: 3 }),
    point('2026-12-04', 160),
  ], 30);
  assert.equal(forecast.status, 'insufficient');
  assert.equal(forecast.sampleCount, 2);
  assert.equal(forecast.projectedManagedBytes, null);
});

test('restarts the forecast window after a filesystem capacity change', () => {
  const forecast = calculateStorageForecast([
    point('2026-12-01', 100, { observedFilesystemCapacityBytes: 1_000_000 }),
    point('2026-12-02', 120, { observedFilesystemCapacityBytes: 1_000_000 }),
    point('2026-12-03', 400, { observedFilesystemCapacityBytes: 2_000_000 }),
    point('2026-12-04', 420, { observedFilesystemCapacityBytes: 2_000_000 }),
    point('2026-12-05', 440, { observedFilesystemCapacityBytes: 2_000_000 }),
  ], 30);
  assert.equal(forecast.status, 'available');
  assert.equal(forecast.capacityContinuity, 'changed');
  assert.equal(forecast.sampleCount, 3);
  assert.equal(forecast.firstSampleDate, '2026-12-03');
  assert.equal(forecast.estimatedDailyGrowthBytes, 20);
  assert.match(forecast.note, /capacity change was detected/);
});

test('reports unknown capacity continuity when filesystem samples are missing', () => {
  const forecast = calculateStorageForecast([
    point('2026-12-01', 100, {
      observedFilesystemCapacityBytes: null,
      filesystemCapacityNodeCount: 0,
    }),
    point('2026-12-02', 120, {
      observedFilesystemCapacityBytes: null,
      filesystemCapacityNodeCount: 0,
    }),
    point('2026-12-03', 140, {
      observedFilesystemCapacityBytes: null,
      filesystemCapacityNodeCount: 0,
    }),
  ], 30);
  assert.equal(forecast.status, 'available');
  assert.equal(forecast.capacityContinuity, 'unknown');
  assert.match(forecast.note, /cannot be fully ruled out/);
});

test('supports contraction and never projects managed bytes below zero', () => {
  const forecast = calculateStorageForecast([
    point('2026-12-01', 40),
    point('2026-12-02', 20),
    point('2026-12-03', 5),
  ], 30);
  assert.equal(forecast.status, 'available');
  assert.equal(forecast.trend, 'contraction');
  assert.equal(forecast.projectedManagedBytes, 0);
  assert.ok((forecast.estimatedHorizonChangeBytes ?? 0) < 0);
});

test('rejects invalid forecast horizons', () => {
  assert.throws(() => calculateStorageForecast([], 0), /between 1 and 365/);
  assert.throws(() => calculateStorageForecast([], 366), /between 1 and 365/);
});
