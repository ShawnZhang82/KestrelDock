import type { StorageFleetGrowthPoint } from './storage-fleet-growth.js';

export const DEFAULT_STORAGE_FORECAST_HORIZON_DAYS = 30;
export const MIN_STORAGE_FORECAST_HORIZON_DAYS = 1;
export const MAX_STORAGE_FORECAST_HORIZON_DAYS = 365;

export type StorageForecastQuality = 'insufficient' | 'low' | 'medium' | 'high';
export type StorageForecastTrend = 'unknown' | 'growth' | 'stable' | 'contraction';
export type StorageForecastCapacityContinuity = 'stable' | 'changed' | 'unknown';

export interface StorageForecastReport {
  status: 'available' | 'insufficient';
  method: 'theil_sen_median_slope';
  horizonDays: number;
  dataQuality: StorageForecastQuality;
  trend: StorageForecastTrend;
  capacityContinuity: StorageForecastCapacityContinuity;
  sampleCount: number;
  intervalCount: number;
  firstSampleDate: string | null;
  lastSampleDate: string | null;
  baselineManagedBytes: number | null;
  estimatedDailyGrowthBytes: number | null;
  estimatedHorizonChangeBytes: number | null;
  projectedManagedBytes: number | null;
  projectedRangeLowerBytes: number | null;
  projectedRangeUpperBytes: number | null;
  note: string;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

function dateOrdinal(value: string): number {
  return Math.floor(Date.parse(value + 'T00:00:00.000Z') / 86_400_000);
}

function insufficientForecast(
  horizonDays: number,
  points: StorageFleetGrowthPoint[],
  capacityContinuity: StorageForecastCapacityContinuity,
  note: string,
): StorageForecastReport {
  return {
    status: 'insufficient',
    method: 'theil_sen_median_slope',
    horizonDays,
    dataQuality: 'insufficient',
    trend: 'unknown',
    capacityContinuity,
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
    note,
  };
}

/**
 * Forecasts KestrelDock-managed data bytes, not total filesystem consumption.
 * Only complete fleet-day samples are used. The Theil-Sen median pairwise
 * slope reduces sensitivity to single-day spikes and uneven sample spacing.
 */
export function calculateStorageForecast(
  sourcePoints: StorageFleetGrowthPoint[],
  horizonDays = DEFAULT_STORAGE_FORECAST_HORIZON_DAYS,
): StorageForecastReport {
  if (!Number.isInteger(horizonDays)
    || horizonDays < MIN_STORAGE_FORECAST_HORIZON_DAYS
    || horizonDays > MAX_STORAGE_FORECAST_HORIZON_DAYS) {
    throw new Error(
      'Forecast horizon must be an integer between '
      + MIN_STORAGE_FORECAST_HORIZON_DAYS + ' and ' + MAX_STORAGE_FORECAST_HORIZON_DAYS,
    );
  }

  const sorted = [...sourcePoints].sort(
    (a, b) => dateOrdinal(a.utcDate) - dateOrdinal(b.utcDate),
  );
  const latestExpectedNodeCount = sorted[sorted.length - 1]?.expectedNodeCount ?? 0;
  let completePoints = sorted.filter((point) =>
    point.complete
    && point.observedNodeCount === point.expectedNodeCount
    && point.expectedNodeCount === latestExpectedNodeCount
    && Number.isFinite(point.observedManagedBytes)
    && point.observedManagedBytes >= 0,
  );

  if (completePoints.length === 0) {
    return insufficientForecast(
      horizonDays,
      [],
      'unknown',
      'No complete fleet-day samples are available. Offline, stale, partial, and missing-node samples are excluded.',
    );
  }

  // Filesystem size changes can indicate a volume resize or mount replacement.
  // Start the forecast window after the most recent confirmed capacity change.
  let lastCapacityChangeIndex = -1;
  let hasCompleteCapacityCoverage = true;
  for (let index = 0; index < completePoints.length; index += 1) {
    const point = completePoints[index]!;
    if (point.filesystemCapacityNodeCount !== point.expectedNodeCount
      || point.observedFilesystemCapacityBytes === null
      || !Number.isFinite(point.observedFilesystemCapacityBytes)) {
      hasCompleteCapacityCoverage = false;
    }
    if (index > 0) {
      const previous = completePoints[index - 1]!;
      if (previous.observedFilesystemCapacityBytes !== null
        && point.observedFilesystemCapacityBytes !== null
        && previous.observedFilesystemCapacityBytes !== point.observedFilesystemCapacityBytes) {
        lastCapacityChangeIndex = index;
      }
    }
  }

  const capacityContinuity: StorageForecastCapacityContinuity = !hasCompleteCapacityCoverage
    ? 'unknown'
    : lastCapacityChangeIndex >= 0 ? 'changed' : 'stable';

  if (lastCapacityChangeIndex >= 0) {
    completePoints = completePoints.slice(lastCapacityChangeIndex);
  }

  if (completePoints.length < 3) {
    return insufficientForecast(
      horizonDays,
      completePoints,
      capacityContinuity,
      completePoints.length === 0
        ? 'No complete samples remain after the latest filesystem capacity change.'
        : 'At least three complete daily fleet samples are required. Missing days are not synthesized.',
    );
  }

  const slopes: number[] = [];
  for (let start = 0; start < completePoints.length - 1; start += 1) {
    const first = completePoints[start]!;
    for (let end = start + 1; end < completePoints.length; end += 1) {
      const second = completePoints[end]!;
      const elapsedDays = dateOrdinal(second.utcDate) - dateOrdinal(first.utcDate);
      if (elapsedDays <= 0) continue;
      slopes.push((second.observedManagedBytes - first.observedManagedBytes) / elapsedDays);
    }
  }

  const dailyGrowth = median(slopes);
  if (dailyGrowth === null || !Number.isFinite(dailyGrowth)) {
    return insufficientForecast(
      horizonDays,
      completePoints,
      capacityContinuity,
      'A reliable growth slope could not be derived from the observed samples.',
    );
  }

  const absoluteDeviations = slopes.map((slope) => Math.abs(slope - dailyGrowth));
  const mad = median(absoluteDeviations) ?? 0;
  const robustSpread = 1.4826 * mad;
  const first = completePoints[0]!;
  const latest = completePoints[completePoints.length - 1]!;
  const baseline = latest.observedManagedBytes;
  const rawHorizonChange = Math.round(dailyGrowth * horizonDays);
  const projected = Math.max(0, baseline + rawHorizonChange);
  const horizonChange = projected - baseline;
  const rangeA = Math.max(0, baseline + Math.round((dailyGrowth - robustSpread) * horizonDays));
  const rangeB = Math.max(0, baseline + Math.round((dailyGrowth + robustSpread) * horizonDays));
  const quality: StorageForecastQuality = completePoints.length >= 14
    ? 'high'
    : completePoints.length >= 7 ? 'medium' : 'low';
  const trend: StorageForecastTrend = dailyGrowth > 1
    ? 'growth'
    : dailyGrowth < -1 ? 'contraction' : 'stable';

  const notes = [
    'Estimate applies to KestrelDock-managed data bytes, not all filesystem usage.',
    'Range is a robust dispersion band derived from median absolute deviation, not a probabilistic confidence interval.',
    capacityContinuity === 'unknown'
      ? 'Filesystem capacity coverage is incomplete; volume changes cannot be fully ruled out.'
      : capacityContinuity === 'changed'
        ? 'A filesystem capacity change was detected; samples before the latest change were excluded.'
        : 'Filesystem capacity remained stable across the forecast window.',
  ];

  return {
    status: 'available',
    method: 'theil_sen_median_slope',
    horizonDays,
    dataQuality: quality,
    trend,
    capacityContinuity,
    sampleCount: completePoints.length,
    intervalCount: slopes.length,
    firstSampleDate: first.utcDate,
    lastSampleDate: latest.utcDate,
    baselineManagedBytes: baseline,
    estimatedDailyGrowthBytes: Math.round(dailyGrowth),
    estimatedHorizonChangeBytes: horizonChange,
    projectedManagedBytes: projected,
    projectedRangeLowerBytes: Math.min(rangeA, rangeB),
    projectedRangeUpperBytes: Math.max(rangeA, rangeB),
    note: notes.join(' '),
  };
}
