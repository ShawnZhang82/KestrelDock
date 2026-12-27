import type { NodeSummary, StatusSnapshot, StorageStatusSummary } from './api';

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function normalizeReadiness(value: unknown): NodeSummary['readiness_layers'] | undefined {
  const source = record(value);
  const result: NonNullable<NodeSummary['readiness_layers']> = {};
  for (const key of ['node', 'tool', 'worker'] as const) {
    const layer = record(source[key]);
    const status = stringValue(layer['status']) ?? stringValue(layer['state']);
    if (status) result[key] = { ...layer, status };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function normalizeNode(input: unknown): NodeSummary {
  const source = record(input);
  const result = {
    ...source,
    id: stringValue(source['id']) ?? stringValue(source['node_id']) ?? '',
  } as NodeSummary;
  const readiness = normalizeReadiness(source['readiness_layers']);
  if (readiness) result.readiness_layers = readiness;
  return result;
}

export function normalizeNodesResponse(input: unknown, status?: StatusSnapshot): NodeSummary[] {
  const source = record(input);
  const result: NodeSummary[] = [];
  if (source['local']) {
    const local = normalizeNode(source['local']);
    local.local = true;
    if (!local.version && status?.version) local.version = status.version;
    if (!local.readiness_layers && status?.readiness_layers) local.readiness_layers = status.readiness_layers;
    result.push(local);
  }
  if (Array.isArray(source['nodes'])) result.push(...source['nodes'].map(normalizeNode));
  return result;
}

export function normalizeStatusSnapshot(input: unknown): StatusSnapshot {
  const source = record(input);
  const result = { ...source } as StatusSnapshot;
  const scheduler = record(source['scheduler']);
  if (Object.keys(scheduler).length > 0) {
    const normalized: NonNullable<StatusSnapshot['scheduler']> = {};
    const values = {
      activeModelWorkers: numberValue(scheduler['activeModelWorkers'] ?? scheduler['activeModel']),
      effectiveModelLimit: numberValue(scheduler['effectiveModelLimit']),
      activeToolWorkers: numberValue(scheduler['activeToolWorkers'] ?? scheduler['activeTool']),
      maxToolWorkers: numberValue(scheduler['maxToolWorkers'] ?? scheduler['activeToolLimit']),
      queuedTotal: numberValue(scheduler['queuedTotal']),
    };
    for (const [key, value] of Object.entries(values)) {
      if (value !== undefined) normalized[key as keyof typeof values] = value;
    }
    result.scheduler = normalized;
  }
  const readiness = normalizeReadiness(record(source['worker_health'])['readiness_layers'] ?? source['readiness_layers']);
  if (readiness) result.readiness_layers = readiness;
  return result;
}

export function normalizeStorageStatus(input: unknown): StorageStatusSummary {
  const source = record(input);
  const result = { ...source } as StorageStatusSummary;
  const filesystem = record(source['filesystem']);
  const disk = record(source['disk']);
  const usedPercent = numberValue(disk['used_percent'] ?? filesystem['usedPercent']);
  const availableBytes = numberValue(disk['available_bytes'] ?? filesystem['freeBytes']);
  const totalBytes = numberValue(disk['total_bytes'] ?? filesystem['totalBytes']);
  if (usedPercent !== undefined || availableBytes !== undefined || totalBytes !== undefined) {
    result.disk = {
      ...(usedPercent !== undefined ? { used_percent: usedPercent } : {}),
      ...(availableBytes !== undefined ? { available_bytes: availableBytes } : {}),
      ...(totalBytes !== undefined ? { total_bytes: totalBytes } : {}),
    };
  }
  const pressure = stringValue(source['pressure']) ?? stringValue(filesystem['level']);
  if (pressure) result.pressure = pressure;

  const roots = record(source['roots']);
  const rootBytes = ['runs', 'outputs', 'conversations'].map((key) => numberValue(record(roots[key])['bytes']));
  const measuredRootBytes = rootBytes.filter((value): value is number => value !== undefined);
  const totals = record(source['totals']);
  const runDataBytes = numberValue(totals['total_bytes'])
    ?? (measuredRootBytes.length > 0 ? measuredRootBytes.reduce((sum, value) => sum + value, 0) : undefined);
  if (runDataBytes !== undefined) result.totals = { ...totals, total_bytes: runDataBytes };
  return result;
}

export function mergeStatusSnapshot(
  current: StatusSnapshot | null,
  incoming: StatusSnapshot,
): StatusSnapshot {
  return { ...(current ?? {}), ...incoming };
}
