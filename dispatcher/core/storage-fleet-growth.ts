import type { NodeFederationManager } from './node-federation.js';
import {
  DEFAULT_GROWTH_DAYS,
  MAX_GROWTH_DAYS,
  MIN_GROWTH_DAYS,
  StorageSnapshotStore,
  type StorageGrowthPoint,
  type StorageGrowthReport,
} from './storage-snapshot.js';
import type { ComputeNodeConfig } from './types.js';
import {
  calculateStorageForecast,
  DEFAULT_STORAGE_FORECAST_HORIZON_DAYS,
  MAX_STORAGE_FORECAST_HORIZON_DAYS,
  MIN_STORAGE_FORECAST_HORIZON_DAYS,
  type StorageForecastReport,
} from './storage-forecast.js';

export const STORAGE_FLEET_GROWTH_VERSION = 1;
export const STORAGE_FLEET_NODE_STALE_AFTER_MS = 36 * 60 * 60 * 1000;
export const STORAGE_FLEET_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const STORAGE_FLEET_REMOTE_CONCURRENCY = 4;

export type StorageFleetNodeState =
  | 'ok'
  | 'empty'
  | 'stale'
  | 'offline'
  | 'disabled'
  | 'error';

export interface StorageFleetGrowthNode {
  nodeId: string;
  title: string;
  enabled: boolean;
  online: boolean;
  state: StorageFleetNodeState;
  latencyMs?: number;
  latestCapturedAt: string | null;
  report?: StorageGrowthReport;
  error?: string;
}

/**
 * A UTC-day bucket over the latest sample from each node in that bucket.
 * observedManagedBytes is deliberately not named totalBytes: when a node
 * is missing, the value is only a partial sum and must not look like a fleet
 * total. complete and node counts make coverage explicit.
 */
export interface StorageFleetGrowthPoint {
  utcDate: string;
  observedManagedBytes: number;
  observedNodeCount: number;
  expectedNodeCount: number;
  complete: boolean;
  deltaBytes: number | null;
  deltaDays: number | null;
  growthPercent: number | null;
  observedFilesystemCapacityBytes: number | null;
  filesystemCapacityNodeCount: number;
}

export interface StorageFleetGrowthReport {
  version: typeof STORAGE_FLEET_GROWTH_VERSION;
  status: 'empty' | 'ok' | 'partial';
  localNodeId: string;
  generatedAt: string;
  days: number;
  expectedNodeCount: number;
  reportedNodeCount: number;
  nodes: StorageFleetGrowthNode[];
  points: StorageFleetGrowthPoint[];
  forecast: StorageForecastReport;
}

export interface StorageFleetGrowthManagerOptions {
  userDataDir: string;
  localNodeId: string;
  nodeFederation: Pick<
    NodeFederationManager,
    'listNodes' | 'probeNode' | 'callRemoteMcpTool'
  >;
  now?: () => number;
  remoteConcurrency?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNullableNonNegativeNumber(value: unknown): value is number | null {
  return value === null || isNonNegativeNumber(value);
}

function isNullableFiniteNumber(value: unknown): value is number | null {
  return value === null || isFiniteNumber(value);
}

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseGrowthReport(value: unknown, days: number): StorageGrowthReport | null {
  if (!isRecord(value) || value['days'] !== days) return null;
  const status = value['status'];
  const rawPoints = value['points'];
  if ((status !== 'empty' && status !== 'ok') || !Array.isArray(rawPoints)
    || rawPoints.length > days) {
    return null;
  }

  const byLocalDate = new Map<string, StorageGrowthPoint>();
  for (const rawPoint of rawPoints) {
    if (!isRecord(rawPoint)) return null;
    const localDate = rawPoint['localDate'];
    const capturedAt = rawPoint['capturedAt'];
    const totalBytes = rawPoint['totalBytes'];
    const filesystemTotalBytes = rawPoint['filesystemTotalBytes'];
    const filesystemCapacityUsedBytes = rawPoint['filesystemCapacityUsedBytes'];
    const filesystemFreeBytes = rawPoint['filesystemFreeBytes'];
    const filesystemAvailableBytes = rawPoint['filesystemAvailableBytes'];
    const filesystemUsedPercent = rawPoint['filesystemUsedPercent'];
    const deltaBytes = rawPoint['deltaBytes'];
    const growthPercent = rawPoint['growthPercent'];

    if (typeof localDate !== 'string' || !LOCAL_DATE_RE.test(localDate)
      || typeof capturedAt !== 'string' || !Number.isFinite(Date.parse(capturedAt))
      || !isNonNegativeNumber(totalBytes)
      || !isNullableNonNegativeNumber(filesystemTotalBytes)
      || !isNullableNonNegativeNumber(filesystemCapacityUsedBytes)
      || !isNullableNonNegativeNumber(filesystemFreeBytes)
      || !isNullableNonNegativeNumber(filesystemAvailableBytes)
      || !(filesystemUsedPercent === null
        || (isFiniteNumber(filesystemUsedPercent)
          && filesystemUsedPercent >= 0 && filesystemUsedPercent <= 100))
      || !isNullableFiniteNumber(deltaBytes)
      || !isNullableFiniteNumber(growthPercent)) {
      return null;
    }

    const point: StorageGrowthPoint = {
      localDate,
      capturedAt,
      totalBytes,
      filesystemTotalBytes,
      filesystemCapacityUsedBytes,
      filesystemFreeBytes,
      filesystemAvailableBytes,
      filesystemUsedPercent,
      deltaBytes,
      growthPercent,
    };
    const existing = byLocalDate.get(localDate);
    if (!existing || Date.parse(point.capturedAt) > Date.parse(existing.capturedAt)) {
      byLocalDate.set(localDate, point);
    }
  }

  const points = [...byLocalDate.values()].sort(
    (a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt),
  );
  if ((status === 'empty') !== (points.length === 0)) return null;
  return { status, days, points };
}

function assessNodeState(
  report: StorageGrowthReport,
  nowMs: number,
): { state: 'ok' | 'empty' | 'stale'; latestCapturedAt: string | null } {
  if (report.points.length === 0) return { state: 'empty', latestCapturedAt: null };
  const latest = report.points[report.points.length - 1]!;
  const ageMs = nowMs - Date.parse(latest.capturedAt);
  if (ageMs > STORAGE_FLEET_NODE_STALE_AFTER_MS
    || ageMs < -STORAGE_FLEET_MAX_CLOCK_SKEW_MS) {
    return { state: 'stale', latestCapturedAt: latest.capturedAt };
  }
  return { state: 'ok', latestCapturedAt: latest.capturedAt };
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
): Promise<R[]> {
  if (values.length === 0) return [];
  const requestedLimit = Number.isFinite(concurrency) ? Math.floor(concurrency) : 1;
  const limit = Math.max(1, Math.min(values.length, requestedLimit));
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  await Promise.all(Array.from({ length: limit }, async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      results[index] = await mapper(values[index]!);
    }
  }));
  return results;
}

function aggregatePoints(
  nodes: StorageFleetGrowthNode[],
  expectedNodeCount: number,
): StorageFleetGrowthPoint[] {
  const buckets = new Map<string, Map<string, StorageGrowthPoint>>();
  for (const node of nodes) {
    if (!node.report || node.state !== 'ok') continue;
    for (const point of node.report.points) {
      const utcDate = new Date(point.capturedAt).toISOString().slice(0, 10);
      let samples = buckets.get(utcDate);
      if (!samples) {
        samples = new Map<string, StorageGrowthPoint>();
        buckets.set(utcDate, samples);
      }
      const existing = samples.get(node.nodeId);
      if (!existing || Date.parse(point.capturedAt) > Date.parse(existing.capturedAt)) {
        samples.set(node.nodeId, point);
      }
    }
  }

  const dates = [...buckets.keys()].sort();
  const result: StorageFleetGrowthPoint[] = [];
  let previous: StorageFleetGrowthPoint | null = null;
  for (const utcDate of dates) {
    const samples = buckets.get(utcDate)!;
    const observedNodeCount = samples.size;
    const sampleValues = [...samples.values()];
    const observedManagedBytes = sampleValues
      .reduce((sum, point) => sum + point.totalBytes, 0);
    const filesystemCapacitySamples = sampleValues
      .filter((point) => isNonNegativeNumber(point.filesystemTotalBytes) && point.filesystemTotalBytes > 0);
    const filesystemCapacityNodeCount = filesystemCapacitySamples.length;
    const observedFilesystemCapacityBytes = filesystemCapacityNodeCount === observedNodeCount
      ? filesystemCapacitySamples.reduce((sum, point) => sum + (point.filesystemTotalBytes ?? 0), 0)
      : null;
    const complete = observedNodeCount === expectedNodeCount;
    const deltaDays = previous
      ? Math.round((Date.parse(utcDate + 'T00:00:00.000Z')
        - Date.parse(previous.utcDate + 'T00:00:00.000Z')) / 86_400_000)
      : null;
    const deltaBytes = previous?.complete && complete
      ? observedManagedBytes - previous.observedManagedBytes
      : null;
    const growthPercent = deltaBytes !== null && previous!.observedManagedBytes > 0
      ? Math.round((deltaBytes / previous!.observedManagedBytes) * 1000) / 10
      : null;
    const point: StorageFleetGrowthPoint = {
      utcDate,
      observedManagedBytes,
      observedNodeCount,
      expectedNodeCount,
      complete,
      deltaBytes,
      deltaDays: deltaBytes === null ? null : deltaDays,
      growthPercent,
      observedFilesystemCapacityBytes,
      filesystemCapacityNodeCount,
    };
    result.push(point);
    previous = point;
  }
  return result;
}

export class StorageFleetGrowthManager {
  private readonly options: StorageFleetGrowthManagerOptions;
  private readonly now: () => number;

  constructor(options: StorageFleetGrowthManagerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  async readGrowth(
    days: number = DEFAULT_GROWTH_DAYS,
    horizonDays: number = DEFAULT_STORAGE_FORECAST_HORIZON_DAYS,
  ): Promise<StorageFleetGrowthReport> {
    if (!Number.isInteger(days) || days < MIN_GROWTH_DAYS || days > MAX_GROWTH_DAYS) {
      throw new Error('Growth days must be an integer between '
        + MIN_GROWTH_DAYS + ' and ' + MAX_GROWTH_DAYS);
    }
    if (!Number.isInteger(horizonDays)
      || horizonDays < MIN_STORAGE_FORECAST_HORIZON_DAYS
      || horizonDays > MAX_STORAGE_FORECAST_HORIZON_DAYS) {
      throw new Error('Forecast horizon must be an integer between '
        + MIN_STORAGE_FORECAST_HORIZON_DAYS + ' and ' + MAX_STORAGE_FORECAST_HORIZON_DAYS);
    }

    const nowMs = this.now();
    const localStore = new StorageSnapshotStore({
      userDataDir: this.options.userDataDir,
      nodeId: this.options.localNodeId,
      now: this.now,
    });
    let localNode: StorageFleetGrowthNode;
    try {
      const report = await localStore.readGrowth(days);
      const assessed = assessNodeState(report, nowMs);
      localNode = {
        nodeId: this.options.localNodeId,
        title: this.options.localNodeId,
        enabled: true,
        online: true,
        state: assessed.state,
        latestCapturedAt: assessed.latestCapturedAt,
        report,
      };
    } catch {
      localNode = {
        nodeId: this.options.localNodeId,
        title: this.options.localNodeId,
        enabled: true,
        online: true,
        state: 'error',
        latestCapturedAt: null,
        error: 'Unable to read local storage snapshots',
      };
    }

    const configuredNodes = this.options.nodeFederation.listNodes();
    const remoteNodes = await mapWithConcurrency(
      configuredNodes,
      this.options.remoteConcurrency ?? STORAGE_FLEET_REMOTE_CONCURRENCY,
      async (node: ComputeNodeConfig): Promise<StorageFleetGrowthNode> => {
        if (!node.enabled) {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: false,
            online: false,
            state: 'disabled',
            latestCapturedAt: null,
          };
        }

        let probe;
        try {
          probe = await this.options.nodeFederation.probeNode(node.id, {
            forceRefresh: true,
            timeoutMs: 5000,
          });
        } catch {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: false,
            state: 'offline',
            latestCapturedAt: null,
            error: 'Node health probe failed',
          };
        }
        if (!probe.online) {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: false,
            state: 'offline',
            latencyMs: probe.latencyMs,
            latestCapturedAt: null,
            error: 'Node is offline or did not respond to the health probe',
          };
        }

        try {
          const raw = await this.options.nodeFederation.callRemoteMcpTool<unknown>(
            node.id,
            'storage_growth',
            { days },
            { timeoutMs: 10000 },
          );
          const report = parseGrowthReport(raw, days);
          if (!report) {
            return {
              nodeId: node.id,
              title: node.title,
              enabled: true,
              online: true,
              state: 'error',
              latencyMs: probe.latencyMs,
              latestCapturedAt: null,
              error: 'Remote storage_growth response was invalid or incompatible',
            };
          }
          const assessed = assessNodeState(report, nowMs);
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: true,
            state: assessed.state,
            latencyMs: probe.latencyMs,
            latestCapturedAt: assessed.latestCapturedAt,
            report,
          };
        } catch {
          return {
            nodeId: node.id,
            title: node.title,
            enabled: true,
            online: true,
            state: 'error',
            latencyMs: probe.latencyMs,
            latestCapturedAt: null,
            error: 'Remote storage growth data is unavailable',
          };
        }
      },
    );

    const nodes = [localNode, ...remoteNodes];
    const expectedNodeCount = 1 + configuredNodes.filter((node) => node.enabled).length;
    const points = aggregatePoints(nodes, expectedNodeCount);
    const forecast = calculateStorageForecast(points, horizonDays);
    const reportedNodeCount = nodes.filter((node) => node.report?.points.length).length;
    const hasAnySamples = nodes.some((node) => (node.report?.points.length ?? 0) > 0);
    const allNodesEmptyOrDisabled = nodes.every(
      (node) => node.state === 'empty' || node.state === 'disabled',
    );
    const hasIncompleteNodeCoverage = nodes.some(
      (node) => node.enabled && node.state !== 'ok',
    );
    const status = !hasAnySamples && allNodesEmptyOrDisabled
      ? 'empty'
      : hasIncompleteNodeCoverage ? 'partial' : 'ok';

    return {
      version: STORAGE_FLEET_GROWTH_VERSION,
      status,
      localNodeId: this.options.localNodeId,
      generatedAt: new Date(nowMs).toISOString(),
      days,
      expectedNodeCount,
      reportedNodeCount,
      nodes,
      points,
      forecast,
    };
  }
}
