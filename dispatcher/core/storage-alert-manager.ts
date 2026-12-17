import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { LifecycleConfig } from './config.js';
import type { StorageFleetGrowthReport } from './storage-fleet-growth.js';
import type { NodeStorageCapacity } from './types.js';

export const STORAGE_ALERT_STATE_VERSION = 1;
export const STORAGE_ALERT_STATE_FILE = 'storage-alert-state.json';
export const STORAGE_ALERT_MAX_CAPACITY_SAMPLE_AGE_MS = 15 * 60 * 1000;
export const STORAGE_ALERT_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const STORAGE_ALERT_MAX_EVENTS = 200;

export type StorageAlertSeverity = 'warning' | 'critical';
export type StorageAlertType = 'disk_capacity' | 'growth_anomaly';
export type StorageAlertEventAction = 'opened' | 'escalated' | 'downgraded' | 'resolved';

export interface StorageAlertNodeObservation {
  nodeId: string;
  title: string;
  enabled: boolean;
  online: boolean;
  storageCapacity: NodeStorageCapacity | null;
}

export interface StorageAlert {
  key: string;
  type: StorageAlertType;
  nodeId: string;
  title: string;
  severity: StorageAlertSeverity;
  status: 'active';
  openedAt: string;
  lastObservedAt: string;
  sampleCount: number;
  value: number;
  threshold: number;
  message: string;
}

export interface StorageAlertEvent {
  id: string;
  key: string;
  type: StorageAlertType;
  nodeId: string;
  title: string;
  action: StorageAlertEventAction;
  severity: StorageAlertSeverity | null;
  createdAt: string;
  value: number;
  threshold: number;
  message: string;
}

export interface StorageAlertReport {
  version: typeof STORAGE_ALERT_STATE_VERSION;
  enabled: boolean;
  status: 'ok' | 'warning' | 'critical' | 'unknown' | 'disabled';
  generatedAt: string;
  expectedNodeCount: number;
  observedNodeCount: number;
  unavailableNodeCount: number;
  pendingCount: number;
  activeAlerts: StorageAlert[];
  recentEvents: StorageAlertEvent[];
}

interface TrackedAlertState {
  key: string;
  type: StorageAlertType;
  nodeId: string;
  title: string;
  status: 'pending' | 'active' | 'resolved';
  severity: StorageAlertSeverity | null;
  candidateSeverity: StorageAlertSeverity | null;
  candidateCount: number;
  clearCount: number;
  sampleCount: number;
  lastSampleAt: string | null;
  firstObservedAt: string | null;
  openedAt: string | null;
  resolvedAt: string | null;
  lastObservedAt: string | null;
  lastValue: number;
  lastThreshold: number;
  message: string;
}

interface StoredStorageAlertState {
  version: typeof STORAGE_ALERT_STATE_VERSION;
  updatedAt: string;
  alerts: Record<string, TrackedAlertState>;
  events: StorageAlertEvent[];
}

export interface StorageAlertManagerOptions {
  userDataDir: string;
  disk: LifecycleConfig['disk'];
  config: LifecycleConfig['alerts'];
  now?: () => number;
}

interface AlertCondition {
  key: string;
  type: StorageAlertType;
  nodeId: string;
  title: string;
  sampleAt: string;
  value: number;
  warningThreshold: number;
  criticalThreshold: number;
  message: (severity: StorageAlertSeverity, value: number, threshold: number) => string;
}

const stateLocks = new Map<string, Promise<void>>();

async function withStateLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = stateLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  stateLocks.set(key, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (stateLocks.get(key) === current) stateLocks.delete(key);
  }
}

function emptyStoredState(nowMs: number): StoredStorageAlertState {
  return {
    version: STORAGE_ALERT_STATE_VERSION,
    updatedAt: new Date(nowMs).toISOString(),
    alerts: {},
    events: [],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseStoredState(raw: string): StoredStorageAlertState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Storage alert state file contains invalid JSON');
  }
  if (!isRecord(parsed) || parsed['version'] !== STORAGE_ALERT_STATE_VERSION
    || !isRecord(parsed['alerts']) || !Array.isArray(parsed['events'])) {
    throw new Error('Storage alert state file has an unsupported or invalid format');
  }

  const alerts: Record<string, TrackedAlertState> = {};
  for (const [key, value] of Object.entries(parsed['alerts'])) {
    if (!isRecord(value)
      || value['key'] !== key
      || (value['type'] !== 'disk_capacity' && value['type'] !== 'growth_anomaly')
      || typeof value['nodeId'] !== 'string'
      || typeof value['title'] !== 'string'
      || (value['status'] !== 'pending' && value['status'] !== 'active' && value['status'] !== 'resolved')
      || !(value['severity'] === null || value['severity'] === 'warning' || value['severity'] === 'critical')
      || !(value['candidateSeverity'] === null || value['candidateSeverity'] === 'warning' || value['candidateSeverity'] === 'critical')
      || !Number.isInteger(value['candidateCount']) || (value['candidateCount'] as number) < 0
      || !Number.isInteger(value['clearCount']) || (value['clearCount'] as number) < 0
      || !Number.isInteger(value['sampleCount']) || (value['sampleCount'] as number) < 0
      || !(value['lastSampleAt'] === null || (typeof value['lastSampleAt'] === 'string' && Number.isFinite(Date.parse(value['lastSampleAt']))))
      || !(value['firstObservedAt'] === null || (typeof value['firstObservedAt'] === 'string' && Number.isFinite(Date.parse(value['firstObservedAt']))))
      || !(value['openedAt'] === null || (typeof value['openedAt'] === 'string' && Number.isFinite(Date.parse(value['openedAt']))))
      || !(value['resolvedAt'] === null || (typeof value['resolvedAt'] === 'string' && Number.isFinite(Date.parse(value['resolvedAt']))))
      || !(value['lastObservedAt'] === null || (typeof value['lastObservedAt'] === 'string' && Number.isFinite(Date.parse(value['lastObservedAt']))))
      || typeof value['lastValue'] !== 'number' || !Number.isFinite(value['lastValue'])
      || typeof value['lastThreshold'] !== 'number' || !Number.isFinite(value['lastThreshold'])
      || typeof value['message'] !== 'string') {
      throw new Error('Storage alert state file contains an invalid alert record');
    }
    alerts[key] = value as unknown as TrackedAlertState;
  }

  const events: StorageAlertEvent[] = [];
  for (const value of parsed['events']) {
    if (!isRecord(value)
      || typeof value['id'] !== 'string'
      || typeof value['key'] !== 'string'
      || (value['type'] !== 'disk_capacity' && value['type'] !== 'growth_anomaly')
      || typeof value['nodeId'] !== 'string'
      || typeof value['title'] !== 'string'
      || !(['opened', 'escalated', 'downgraded', 'resolved'] as unknown[]).includes(value['action'])
      || !(value['severity'] === null || value['severity'] === 'warning' || value['severity'] === 'critical')
      || typeof value['createdAt'] !== 'string' || !Number.isFinite(Date.parse(value['createdAt']))
      || typeof value['value'] !== 'number' || !Number.isFinite(value['value'])
      || typeof value['threshold'] !== 'number' || !Number.isFinite(value['threshold'])
      || typeof value['message'] !== 'string') {
      throw new Error('Storage alert state file contains an invalid event record');
    }
    events.push(value as unknown as StorageAlertEvent);
  }

  if (typeof parsed['updatedAt'] !== 'string' || !Number.isFinite(Date.parse(parsed['updatedAt']))) {
    throw new Error('Storage alert state file has an invalid updatedAt timestamp');
  }
  return {
    version: STORAGE_ALERT_STATE_VERSION,
    updatedAt: parsed['updatedAt'],
    alerts,
    events: events.slice(-STORAGE_ALERT_MAX_EVENTS),
  };
}

async function readStoredState(filePath: string, nowMs: number): Promise<StoredStorageAlertState> {
  try {
    const stat = await fs.lstat(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Storage alert state path must be a regular file, not a symlink');
    }
    return parseStoredState(await fs.readFile(filePath, 'utf8'));
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') {
      return emptyStoredState(nowMs);
    }
    throw error;
  }
}

async function writeStoredState(filePath: string, state: StoredStorageAlertState): Promise<void> {
  const directory = path.dirname(filePath);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) {
    throw new Error('Storage alert state directory must be a real directory');
  }
  try {
    const existing = await fs.lstat(filePath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error('Storage alert state path must be a regular file, not a symlink');
    }
  } catch (error) {
    if (!(isRecord(error) && error['code'] === 'ENOENT')) throw error;
  }

  const temporaryPath = path.join(directory, '.storage-alert-state-' + randomUUID() + '.tmp');
  const handle = await fs.open(temporaryPath, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(state, null, 2) + '\n', 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(temporaryPath, filePath);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function freshCapacity(
  capacity: NodeStorageCapacity | null,
  nowMs: number,
): capacity is NodeStorageCapacity & { used_percent: number; sampled_at: string } {
  if (!capacity || capacity.state !== 'ok'
    || typeof capacity.used_percent !== 'number'
    || !Number.isFinite(capacity.used_percent)
    || capacity.used_percent < 0 || capacity.used_percent > 100
    || typeof capacity.available_bytes !== 'number'
    || !Number.isFinite(capacity.available_bytes) || capacity.available_bytes < 0
    || typeof capacity.total_bytes !== 'number'
    || !Number.isFinite(capacity.total_bytes) || capacity.total_bytes <= 0
    || typeof capacity.sampled_at !== 'string'
    || !Number.isFinite(Date.parse(capacity.sampled_at))) {
    return false;
  }
  const ageMs = nowMs - Date.parse(capacity.sampled_at);
  return ageMs <= STORAGE_ALERT_MAX_CAPACITY_SAMPLE_AGE_MS
    && ageMs >= -STORAGE_ALERT_MAX_CLOCK_SKEW_MS;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[middle - 1]! + sorted[middle]!) / 2
    : sorted[middle]!;
}

function createTrackedState(condition: AlertCondition): TrackedAlertState {
  return {
    key: condition.key,
    type: condition.type,
    nodeId: condition.nodeId,
    title: condition.title,
    status: 'pending',
    severity: null,
    candidateSeverity: null,
    candidateCount: 0,
    clearCount: 0,
    sampleCount: 0,
    lastSampleAt: null,
    firstObservedAt: null,
    openedAt: null,
    resolvedAt: null,
    lastObservedAt: null,
    lastValue: condition.value,
    lastThreshold: condition.warningThreshold,
    message: '',
  };
}

export class StorageAlertManager {
  private readonly options: StorageAlertManagerOptions;
  private readonly now: () => number;
  private readonly filePath: string;

  constructor(options: StorageAlertManagerOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.filePath = path.join(options.userDataDir, STORAGE_ALERT_STATE_FILE);
  }

  async evaluate(input: {
    nodes: StorageAlertNodeObservation[];
    growth: StorageFleetGrowthReport | null;
  }): Promise<StorageAlertReport> {
    const nowMs = this.now();
    const generatedAt = new Date(nowMs).toISOString();
    const lockKey = path.resolve(this.filePath);
    return withStateLock(lockKey, async () => {
      const stored = await readStoredState(this.filePath, nowMs);
      let changed = false;
      let observedNodeCount = 0;
      let unavailableNodeCount = 0;

      if (this.options.config.enabled) {
        for (const node of input.nodes) {
          if (!node.enabled || !node.online || !freshCapacity(node.storageCapacity, nowMs)) {
            unavailableNodeCount += 1;
            continue;
          }
          observedNodeCount += 1;
          const capacity = node.storageCapacity!;
          const value = capacity.used_percent;
          const condition: AlertCondition = {
            key: 'disk:' + node.nodeId,
            type: 'disk_capacity',
            nodeId: node.nodeId,
            title: node.title,
            sampleAt: capacity.sampled_at,
            value,
            warningThreshold: this.options.disk.warning_percent,
            criticalThreshold: this.options.disk.emergency_percent,
            message: (severity, measured, threshold) =>
              node.title + ' filesystem usage is ' + measured.toFixed(1)
              + '% (' + severity + ' threshold ' + threshold + '%).',
          };
          changed = this.applyCondition(stored, condition, nowMs) || changed;
        }

        if (input.growth) {
          const growthCondition = this.buildGrowthCondition(input.growth);
          if (growthCondition) {
            changed = this.applyCondition(stored, growthCondition, nowMs) || changed;
          }
        }
      }

      if (changed) {
        stored.updatedAt = generatedAt;
        await writeStoredState(this.filePath, stored);
      }

      const activeAlerts: StorageAlert[] = Object.values(stored.alerts)
        .filter((alert) => alert.status === 'active' && alert.severity !== null)
        .map((alert) => ({
          key: alert.key,
          type: alert.type,
          nodeId: alert.nodeId,
          title: alert.title,
          severity: alert.severity!,
          status: 'active' as const,
          openedAt: alert.openedAt ?? alert.firstObservedAt ?? generatedAt,
          lastObservedAt: alert.lastObservedAt ?? generatedAt,
          sampleCount: alert.sampleCount,
          value: alert.lastValue,
          threshold: alert.lastThreshold,
          message: alert.message,
        }))
        .sort((a, b) => (a.severity === b.severity
          ? a.nodeId.localeCompare(b.nodeId)
          : a.severity === 'critical' ? -1 : 1));
      const pendingCount = Object.values(stored.alerts)
        .filter((alert) => alert.status === 'pending' && alert.candidateCount > 0).length;
      const hasCritical = activeAlerts.some((alert) => alert.severity === 'critical');
      const status: StorageAlertReport['status'] = !this.options.config.enabled
        ? 'disabled'
        : hasCritical ? 'critical'
          : activeAlerts.length > 0 ? 'warning'
            : observedNodeCount === 0 && input.nodes.length > 0 ? 'unknown' : 'ok';

      return {
        version: STORAGE_ALERT_STATE_VERSION,
        enabled: this.options.config.enabled,
        status,
        generatedAt,
        expectedNodeCount: input.nodes.length,
        observedNodeCount,
        unavailableNodeCount,
        pendingCount,
        activeAlerts,
        recentEvents: stored.events.slice(-50).reverse(),
      };
    });
  }

  private buildGrowthCondition(growth: StorageFleetGrowthReport): AlertCondition | null {
    const points = growth.points
      .filter((point) => point.complete
        && point.observedNodeCount === point.expectedNodeCount
        && Number.isFinite(point.observedManagedBytes)
        && point.observedManagedBytes >= 0)
      .sort((a, b) => a.utcDate.localeCompare(b.utcDate));
    if (points.length < 5) return null;

    const latest = points[points.length - 1]!;
    if (latest.deltaBytes === null || latest.deltaDays === null || latest.deltaDays <= 0) {
      return null;
    }
    const latestRate = latest.deltaBytes / latest.deltaDays;
    const baselineRates = points.slice(Math.max(1, points.length - 5), -1)
      .filter((point) => point.deltaBytes !== null && point.deltaDays !== null && point.deltaDays > 0)
      .map((point) => point.deltaBytes! / point.deltaDays!);
    if (baselineRates.length < 3) return null;
    const baseline = median(baselineRates) ?? 0;
    const threshold = Math.max(
      this.options.config.minimum_growth_bytes_per_day,
      Math.max(0, baseline) * this.options.config.growth_anomaly_multiplier,
    );
    const criticalThreshold = Math.max(
      this.options.config.minimum_growth_bytes_per_day * 2,
      Math.max(0, baseline) * this.options.config.growth_anomaly_multiplier * 2,
    );

    return {
      key: 'growth:fleet',
      type: 'growth_anomaly',
      nodeId: 'fleet',
      title: 'Fleet',
      sampleAt: latest.utcDate + 'T00:00:00.000Z',
      value: latestRate,
      warningThreshold: threshold,
      criticalThreshold,
      message: (severity, measured, limit) =>
        'Fleet managed-data growth is ' + Math.round(measured)
        + ' bytes/day (' + severity + ' anomaly threshold ' + Math.round(limit) + ' bytes/day).',
    };
  }

  private applyCondition(
    stored: StoredStorageAlertState,
    condition: AlertCondition,
    nowMs: number,
  ): boolean {
    let state = stored.alerts[condition.key];
    const hadStoredState = state !== undefined;
    if (!state) {
      state = createTrackedState(condition);
      stored.alerts[condition.key] = state;
    }
    const sampleMs = Date.parse(condition.sampleAt);
    if (!Number.isFinite(sampleMs)) return false;
    if (state.lastSampleAt) {
      const lastSampleMs = Date.parse(state.lastSampleAt);
      if (condition.sampleAt === state.lastSampleAt
        || sampleMs - lastSampleMs < this.options.config.sample_cooldown_seconds * 1000) {
        return false;
      }
    }

    const previousStatus = state.status;
    const warningHysteresis = condition.type === 'disk_capacity'
      ? this.options.config.hysteresis_percent
      : condition.warningThreshold * this.options.config.hysteresis_percent / 100;
    const criticalHysteresis = condition.type === 'disk_capacity'
      ? this.options.config.hysteresis_percent
      : condition.criticalThreshold * this.options.config.hysteresis_percent / 100;
    const warningReleaseThreshold = condition.warningThreshold - warningHysteresis;
    const criticalReleaseThreshold = condition.criticalThreshold - criticalHysteresis;
    let candidate: StorageAlertSeverity | null;
    if (state.status === 'active' && state.severity === 'critical') {
      candidate = condition.value >= criticalReleaseThreshold
        ? 'critical'
        : condition.value >= warningReleaseThreshold ? 'warning' : null;
    } else if (state.status === 'active' && state.severity === 'warning') {
      candidate = condition.value >= condition.criticalThreshold
        ? 'critical'
        : condition.value >= warningReleaseThreshold ? 'warning' : null;
    } else {
      candidate = condition.value >= condition.criticalThreshold
        ? 'critical'
        : condition.value >= condition.warningThreshold ? 'warning' : null;
    }

    if (candidate === null && state.status !== 'active'
      && (state.status === 'resolved' || state.candidateCount === 0)) {
      // Normal telemetry is not persisted as alert state. This keeps the state
      // file bounded and avoids rewriting it on every ordinary Dashboard refresh.
      if (state.status === 'pending' && state.candidateCount === 0 && state.sampleCount === 0) {
        delete stored.alerts[condition.key];
        return hadStoredState;
      }
      return false;
    }

    state.lastSampleAt = condition.sampleAt;
    state.lastObservedAt = condition.sampleAt;
    state.lastValue = condition.value;

    if (candidate === null) {
      state.candidateSeverity = null;
      state.candidateCount = 0;
      if (state.status === 'active') {
        state.clearCount += 1;
        if (state.clearCount >= this.options.config.sustained_samples) {
          state.status = 'resolved';
          state.severity = null;
          state.resolvedAt = condition.sampleAt;
          state.sampleCount = 0;
          state.clearCount = 0;
          state.message = 'Capacity condition recovered for ' + condition.title + '.';
          state.lastThreshold = condition.warningThreshold;
          this.emitEvent(stored, state, 'resolved', null, condition, nowMs);
        }
      } else {
        state.status = previousStatus === 'resolved' ? 'resolved' : 'pending';
        state.sampleCount = 0;
        state.clearCount = 0;
      }
      return true;
    }

    state.clearCount = 0;
    if (state.candidateSeverity === candidate) {
      state.candidateCount = Math.min(this.options.config.sustained_samples, state.candidateCount + 1);
    }
    else {
      state.candidateSeverity = candidate;
      state.candidateCount = 1;
      state.sampleCount = 0;
      if (state.status !== 'active') state.firstObservedAt = condition.sampleAt;
    }
    state.sampleCount = Math.min(1_000_000, state.sampleCount + 1);
    const candidateThreshold = candidate === 'critical'
      ? condition.criticalThreshold : condition.warningThreshold;
    const candidateMessage = condition.message(candidate, condition.value, candidateThreshold);
    if (state.status !== 'active' || state.severity === candidate) {
      state.message = candidateMessage;
      state.lastThreshold = candidateThreshold;
    }

    if (state.candidateCount >= this.options.config.sustained_samples) {
      if (state.status !== 'active') {
        state.status = 'active';
        state.severity = candidate;
        state.openedAt = condition.sampleAt;
        state.resolvedAt = null;
        state.message = candidateMessage;
        state.lastThreshold = candidateThreshold;
        this.emitEvent(stored, state, 'opened', candidate, condition, nowMs);
      } else if (state.severity !== candidate) {
        const action: StorageAlertEventAction = candidate === 'critical' ? 'escalated' : 'downgraded';
        state.severity = candidate;
        state.message = candidateMessage;
        state.lastThreshold = candidateThreshold;
        this.emitEvent(stored, state, action, candidate, condition, nowMs);
      }
      state.candidateSeverity = candidate;
      state.candidateCount = this.options.config.sustained_samples;
    }

    return true;
  }

  private emitEvent(
    stored: StoredStorageAlertState,
    state: TrackedAlertState,
    action: StorageAlertEventAction,
    severity: StorageAlertSeverity | null,
    condition: AlertCondition,
    nowMs: number,
  ): void {
    const dedupeMs = this.options.config.dedupe_window_minutes * 60 * 1000;
    const last = [...stored.events].reverse().find((event) =>
      event.key === condition.key && event.action === action && event.severity === severity,
    );
    if (last && nowMs - Date.parse(last.createdAt) < dedupeMs) return;

    stored.events.push({
      id: randomUUID(),
      key: condition.key,
      type: condition.type,
      nodeId: condition.nodeId,
      title: condition.title,
      action,
      severity,
      createdAt: new Date(nowMs).toISOString(),
      value: condition.value,
      threshold: severity === 'critical' ? condition.criticalThreshold : condition.warningThreshold,
      message: state.message,
    });
    if (stored.events.length > STORAGE_ALERT_MAX_EVENTS) {
      stored.events.splice(0, stored.events.length - STORAGE_ALERT_MAX_EVENTS);
    }
  }
}
