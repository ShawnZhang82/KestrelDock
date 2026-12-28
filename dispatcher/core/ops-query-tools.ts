/**
 * Read-only `ops_*` chat tools for the `ops/operator` role (P44 Task 11).
 *
 * Pure tool-definition + argument-validation + bounded-serialization layer:
 * no dispatcher, state store, or network imports. The actual data access goes
 * through the injected `OpsQueryRuntimeHook`, and every tool result is capped
 * at ~24 KiB serialized so a single runaway payload can never blow the agent
 * context budget.
 */
import { z } from 'zod';
import type { ChatToolDefinition } from './types.js';
import type { OpsQueryRuntimeHook } from './ops-types.js';

export const OPS_QUERY_TOOL_NAMES = [
  'ops_fleet_overview',
  'ops_node_status',
  'ops_local_diagnostic_runbook',
  'ops_storage_overview',
  'ops_list_incidents',
  'ops_autonomy_status',
] as const;

export type OpsQueryToolName = (typeof OPS_QUERY_TOOL_NAMES)[number];

const OPS_QUERY_TOOL_NAME_SET = new Set<string>(OPS_QUERY_TOOL_NAMES);

export function isOpsQueryToolName(name: string): boolean {
  return OPS_QUERY_TOOL_NAME_SET.has(name);
}

/** Only the ops/operator role may see the read-only ops query chat tools. */
export function shouldEnableOpsQueryForRole(roleId: string): boolean {
  return roleId === 'ops/operator';
}

const RUNBOOK_ID_ENUM = [
  'collect_local_diagnostics',
  'inspect_scheduler_pressure',
  'inspect_recent_operations',
  'inspect_metrics_window',
] as const;

const FleetOverviewArgsSchema = z.object({
  refresh: z.boolean().optional(),
}).strict();

const NodeStatusArgsSchema = z.object({
  node_id: z.string().min(1).max(64),
}).strict();

const LocalDiagnosticRunbookArgsSchema = z.object({
  runbook_id: z.enum(RUNBOOK_ID_ENUM),
  // Default 16 KiB keeps the full runbook envelope inside the 24 KiB tool-result cap.
  max_bytes: z.number().int().min(4096).max(32768).default(16384),
}).strict();

const StorageOverviewArgsSchema = z.object({}).strict();

const IncidentListArgsSchema = z.object({
  status: z.enum(['open', 'acknowledged', 'resolved']).optional(),
  limit: z.number().int().min(1).max(50).default(20),
}).strict();

const AutonomyStatusArgsSchema = z.object({}).strict();

export function buildOpsQueryToolDefinitions(): ChatToolDefinition[] {
  return [
    {
      type: 'function',
      function: {
        name: 'ops_fleet_overview',
        description:
          'Read-only fleet overview: hub identity, node online/offline status, versions, pressure and circuit state. The `view` field tells whether data is Hub-authoritative (hub_client, fetched over MCP from the Hub) or locally built (local_direct). Set refresh=true to force fresh node probes. Use this first for any "fleet / 全网节点" health question.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            refresh: { type: 'boolean', description: 'Force fresh node probes instead of cached status' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_node_status',
        description:
          'Read-only diagnostics for a single fleet node (online, version, git commit, pressure level, latency, circuit state, deploy eligibility, consecutive probe failures).',
        parameters: {
          type: 'object',
          required: ['node_id'],
          additionalProperties: false,
          properties: {
            node_id: { type: 'string', minLength: 1, maxLength: 64, description: 'Fleet node id, e.g. kdk-hub' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_local_diagnostic_runbook',
        description:
          'Run a bounded read-only diagnostic runbook against the LOCAL node executing this turn (health, scheduler pressure, recent operations, or metrics window). Never mutates anything.',
        parameters: {
          type: 'object',
          required: ['runbook_id'],
          additionalProperties: false,
          properties: {
            runbook_id: {
              type: 'string',
              enum: [...RUNBOOK_ID_ENUM],
              description: 'Which read-only runbook to execute',
            },
            max_bytes: {
              type: 'integer',
              minimum: 4096,
              maximum: 32768,
              default: 16384,
              description: 'Max serialized runbook output bytes (bounded)',
            },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_storage_overview',
        description:
          'Read-only storage & retention overview of the LOCAL node executing this turn (managed root sizes, disk pressure, quarantine jobs, lifecycle candidate counts). For fleet-wide disk status use ops_fleet_overview instead.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_list_incidents',
        description:
          'List stored operations incidents (open / acknowledged / resolved) with severity, category, affected node and timestamps. Read-only.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', enum: ['open', 'acknowledged', 'resolved'], description: 'Filter by incident status' },
            limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Max incidents to return' },
          },
        },
      },
    },
    {
      type: 'function',
      function: {
        name: 'ops_autonomy_status',
        description:
          'Read-only autonomy configuration and per-action-kind circuit breaker states, plus the most recent autonomy ledger entries. Use before proposing any remediation.',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
      },
    },
  ];
}

const RESULT_CAP_BYTES = 24 * 1024;
const PREVIEW_BUDGET_BYTES = 20 * 1024;
const SCALARS_CAP_BYTES = 4 * 1024;
const SCALARS_MAX_KEYS = 12;
const SCALAR_STRING_MAX_CHARS = 200;
const NESTED_VALUE_MAX_BYTES = 2 * 1024;
const SUMMARY_CAP_BYTES = 1000;

/**
 * Longest string PREFIX whose UTF-8 encoding fits `maxBytes`. The cut never
 * splits a surrogate pair, and the returned prefix always satisfies
 * `Buffer.byteLength(out, 'utf8') <= maxBytes`.
 */
function utf8ByteSlice(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0 && lo < text.length) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1;
  }
  return text.slice(0, lo);
}

function collectScalars(result: Record<string, unknown>, budgetBytes: number): Record<string, unknown> {
  const scalars: Record<string, unknown> = {};
  let scalarsBytes = 2; // '{}'
  let keys = 0;
  for (const [key, value] of Object.entries(result)) {
    if (keys >= SCALARS_MAX_KEYS) break;
    let keep: unknown;
    if (typeof value === 'number' || typeof value === 'boolean') {
      keep = value;
    } else if (typeof value === 'string') {
      if (value.length > SCALAR_STRING_MAX_CHARS) continue;
      keep = value;
    } else if (value !== null && typeof value === 'object') {
      if (Buffer.byteLength(JSON.stringify(value), 'utf8') > NESTED_VALUE_MAX_BYTES) continue;
      keep = value;
    } else {
      continue;
    }
    const entryBytes = Buffer.byteLength(`${JSON.stringify(key)}:${JSON.stringify(keep)}`, 'utf8') + 1;
    if (scalarsBytes + entryBytes > budgetBytes) continue;
    scalars[key] = keep;
    scalarsBytes += entryBytes;
    keys += 1;
  }
  return scalars;
}

function assembleTruncatedFallback(
  serialized: string,
  scalars: Record<string, unknown>,
  summary: string | undefined,
  previewBytes: number,
): Record<string, unknown> {
  return {
    truncated: true,
    scalars,
    ...(summary !== undefined ? { summary } : {}),
    preview: utf8ByteSlice(serialized, previewBytes),
  };
}

function buildTruncatedFallback(result: Record<string, unknown>): Record<string, unknown> {
  const serialized = JSON.stringify(result);
  const fullSummary = typeof result['summary'] === 'string' ? result['summary'] : undefined;
  let scalars = collectScalars(result, SCALARS_CAP_BYTES);
  let summary = fullSummary === undefined ? undefined : utf8ByteSlice(fullSummary, SUMMARY_CAP_BYTES);
  let previewBytes = PREVIEW_BUDGET_BYTES;
  // Measure-and-shrink: JSON escaping can amplify raw bytes, so verify the
  // serialized fallback each round and shrink until it fits the hard cap.
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const fallback = assembleTruncatedFallback(serialized, scalars, summary, previewBytes);
    const bytes = Buffer.byteLength(JSON.stringify(fallback), 'utf8');
    if (bytes <= RESULT_CAP_BYTES) return fallback;
    const over = bytes - RESULT_CAP_BYTES;
    previewBytes = Math.max(0, Math.floor(previewBytes - over * 1.5) - 32);
    if (previewBytes <= 0) {
      previewBytes = 0;
      scalars = {};
      summary = undefined;
    }
  }
  return { truncated: true, preview: '' };
}

function capToolResult(result: Record<string, unknown>): Record<string, unknown> {
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= RESULT_CAP_BYTES) return result;
  const fallback = buildTruncatedFallback(result);
  // Defensive double-check: every oversized path must satisfy the hard byte cap.
  if (Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= RESULT_CAP_BYTES) return fallback;
  return { truncated: true, preview: '' };
}

/**
 * Validates the tool arguments with strict zod schemas, dispatches to the
 * matching `OpsQueryRuntimeHook` method, and caps the serialized result at
 * ~24 KiB. Throws `Unknown ops query tool: <name>` for unrecognized names and
 * a zod `Error` for invalid arguments (hook is never called in that case).
 */
export async function executeOpsQueryToolCall(
  name: string,
  args: Record<string, unknown>,
  hook: OpsQueryRuntimeHook,
): Promise<Record<string, unknown>> {
  let result: Record<string, unknown>;
  switch (name) {
    case 'ops_fleet_overview': {
      const parsed = FleetOverviewArgsSchema.parse(args);
      result = await hook.fleetOverview(parsed);
      break;
    }
    case 'ops_node_status': {
      const parsed = NodeStatusArgsSchema.parse(args);
      result = await hook.nodeDiagnostics(parsed);
      break;
    }
    case 'ops_local_diagnostic_runbook': {
      const parsed = LocalDiagnosticRunbookArgsSchema.parse(args);
      result = await hook.localDiagnosticRunbook(parsed);
      break;
    }
    case 'ops_storage_overview': {
      StorageOverviewArgsSchema.parse(args);
      result = await hook.storageOverview();
      break;
    }
    case 'ops_list_incidents': {
      const parsed = IncidentListArgsSchema.parse(args);
      result = await hook.incidentList(parsed);
      break;
    }
    case 'ops_autonomy_status': {
      AutonomyStatusArgsSchema.parse(args);
      result = await hook.autonomyStatus();
      break;
    }
    default:
      throw new Error(`Unknown ops query tool: ${name}`);
  }
  return capToolResult(result);
}
