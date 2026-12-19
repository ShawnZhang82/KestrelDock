export const DIAGNOSTIC_BUNDLE_SCHEMA_VERSION = 1 as const;
export const DEFAULT_DIAGNOSTIC_BUNDLE_MAX_BYTES = 512 * 1024;
export const MAX_DIAGNOSTIC_BUNDLE_BYTES = 1024 * 1024;

export interface DiagnosticBundleV1 {
  schemaVersion: 1;
  scope: 'local_node';
  generatedAt: string;
  nodeId: string;
  sizeBytes: number;
  redactionCount: number;
  truncated: boolean;
  truncatedSections: string[];
  sections: Record<string, unknown>;
}

export interface DiagnosticBundleInput {
  generatedAt: string;
  nodeId: string;
  sections: Record<string, unknown>;
}

export interface DiagnosticBundleOptions {
  maxBytes?: number;
}

const SENSITIVE_KEY = /(?:token|secret|password|api[_-]?key|authorization|cookie|credential|private[_-]?key|base[_-]?url|(?:^|_)url(?:$|_)|path|prompt|input|output|message|(?:^|_)raw(?:$|_)|fingerprint|hostname|environment|^env$|argv|arguments)/i;
const ALLOWED_KEYS = new Set([
  'health', 'platform', 'os', 'release', 'architecture', 'resources', 'state', 'sampledAt',
  'freshnessTtlMs', 'cpu', 'logicalCores', 'loadAverage1m', 'loadAverage5m', 'loadAverage15m',
  'memory', 'totalBytes', 'freeBytes', 'usedBytes', 'usedPercent', 'disk', 'availableBytes',
  'pressureLevel', 'gpu', 'backendReady', 'runtimeMetricsState', 'confidence', 'workerHealth',
  'scheduler', 'queuedTotal', 'queuedModel', 'queuedTool', 'activeModel', 'activeTool',
  'maxQueueSize', 'effectiveModelLimit', 'activeToolLimit', 'taskCounts', 'total', 'pending',
  'running', 'completed', 'failed', 'cancelled', 'backends', 'name', 'driver', 'available',
  'latencyMs', 'modelCount', 'nodes', 'id', 'enabled', 'priority', 'trustZone', 'readonlyOnly',
  'incidents', 'incidentKey', 'titleCode', 'category', 'severity', 'status', 'resource',
  'runId', 'nodeId', 'traceId', 'correlationId', 'firstSeenAt', 'lastSeenAt', 'occurrenceCount',
  'recentEvents', 'eventKey', 'eventType', 'summaryCode', 'occurredAt', 'metrics', 'kind',
  'value', 'unit', 'subjectKind', 'source', 'attribution',
]);

const SECRET_PATTERNS: RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
];

export interface DiagnosticRedactionResult {
  value: unknown;
  redactionCount: number;
  truncated: boolean;
}

export function redactDiagnosticValue(input: unknown): DiagnosticRedactionResult {
  let redactionCount = 0;
  let truncated = false;
  const visit = (value: unknown, key: string | null, depth: number): unknown => {
    if (key && SENSITIVE_KEY.test(key)) {
      redactionCount += 1;
      return '[REDACTED]';
    }
    if (depth > 8) {
      truncated = true;
      return '[DEPTH_LIMIT]';
    }
    if (typeof value === 'string') {
      let output = value;
      for (const pattern of SECRET_PATTERNS) {
        pattern.lastIndex = 0;
        output = output.replace(pattern, () => { redactionCount += 1; return '[REDACTED]'; });
      }
      if (output.length > 512) {
        output = `${output.slice(0, 512)}…[TRUNCATED]`;
        truncated = true;
      }
      return output;
    }
    if (typeof value === 'number') return Number.isFinite(value) ? value : null;
    if (typeof value === 'boolean' || value === null) return value;
    if (Array.isArray(value)) {
      if (value.length > 100) truncated = true;
      return value.slice(0, 100).map((item) => visit(item, null, depth + 1));
    }
    if (value && typeof value === 'object') {
      const entries = Object.entries(value as Record<string, unknown>);
      if (entries.length > 100) truncated = true;
      const output: Record<string, unknown> = {};
      for (const [childKey, childValue] of entries.slice(0, 100)) {
        if (!ALLOWED_KEYS.has(childKey)) { redactionCount += 1; continue; }
        output[childKey] = visit(childValue, childKey, depth + 1);
      }
      return output;
    }
    return null;
  };
  return { value: visit(input, null, 0), redactionCount, truncated };
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

export function buildDiagnosticBundle(input: DiagnosticBundleInput, options: DiagnosticBundleOptions = {}): DiagnosticBundleV1 {
  const maxBytes = options.maxBytes ?? DEFAULT_DIAGNOSTIC_BUNDLE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1024 || maxBytes > MAX_DIAGNOSTIC_BUNDLE_BYTES) {
    throw new RangeError(`Diagnostic bundle maxBytes must be from 1024 to ${MAX_DIAGNOSTIC_BUNDLE_BYTES}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(input.generatedAt)
    || !Number.isFinite(Date.parse(input.generatedAt)) || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.nodeId)) {
    throw new RangeError('Invalid diagnostic bundle identity or timestamp');
  }
  const redacted = redactDiagnosticValue(input.sections);
  const sections = redacted.value as Record<string, unknown>;
  const truncatedSections = new Set<string>();
  const bundle: DiagnosticBundleV1 = {
    schemaVersion: DIAGNOSTIC_BUNDLE_SCHEMA_VERSION,
    scope: 'local_node',
    generatedAt: input.generatedAt,
    nodeId: input.nodeId,
    sizeBytes: 0,
    redactionCount: redacted.redactionCount,
    truncated: redacted.truncated,
    truncatedSections: [],
    sections,
  };
  const trimOrder = ['recentEvents', 'metrics', 'incidents', 'nodes'];
  const updateSizeBytes = (): number => {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const actualBytes = byteLength(bundle);
      if (bundle.sizeBytes === actualBytes) return actualBytes;
      bundle.sizeBytes = actualBytes;
    }
    throw new Error('Diagnostic bundle size did not converge');
  };
  while (true) {
    bundle.truncatedSections = [...truncatedSections];
    const actualBytes = updateSizeBytes();
    if (actualBytes <= maxBytes) return bundle;
    const sectionName = trimOrder.find((name) => Array.isArray(bundle.sections[name])
      && (bundle.sections[name] as unknown[]).length > 0);
    if (!sectionName) throw new RangeError('Diagnostic bundle cannot fit within the configured size limit');
    const section = bundle.sections[sectionName] as unknown[];
    section.splice(0, Math.max(1, Math.ceil(section.length / 2)));
    truncatedSections.add(sectionName);
    bundle.truncated = true;
  }
}
