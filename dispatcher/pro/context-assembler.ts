/**
 * P14.4 — Scoped Context & Memory Assembler.
 *
 * Enforces explicit scope ownership (task, agent_local, workflow_shared, opt-in long_term),
 * tenant isolation, artifact-reference-first assembly, bounded byte/entry budgets,
 * deterministic truncation/compaction, and attribution provenance.
 *
 * Lives strictly under dispatcher/pro and depends only on dispatcher/core.
 */
import crypto from 'node:crypto';
import { isValidTenantId } from '../core/tenant-scope.js';

export const CONTEXT_BUNDLE_SCHEMA_VERSION = 1 as const;

export const CONTEXT_SCOPES = ['task', 'agent_local', 'workflow_shared', 'long_term'] as const;
export type ContextScope = (typeof CONTEXT_SCOPES)[number];

export const CONTEXT_ITEM_KINDS = ['artifact_ref', 'structured_summary', 'state_kv'] as const;
export type ContextItemKind = (typeof CONTEXT_ITEM_KINDS)[number];

export const DEFAULT_MAX_CONTEXT_ENTRIES = 64;
export const DEFAULT_MAX_CONTEXT_BYTES = 32 * 1024;
export const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024;
export const HARD_MAX_CONTEXT_BYTES = 256 * 1024;

export interface ContextProvenanceV1 {
  sourceKind: 'caller' | 'agent' | 'tool' | 'workflow_node' | 'artifact_registry' | 'memory_store';
  producerId: string;
  createdAt: string;
  sourceRunId?: string;
  sha256?: string;
}

export interface ContextArtifactRefPayloadV1 {
  kind: 'artifact_ref';
  runId: string;
  artifactName: string;
  nodeId?: string;
  mimeType?: string;
  sizeBytes?: number;
  sha256: string;
  summary: string;
}

export interface ContextStructuredSummaryPayloadV1 {
  kind: 'structured_summary';
  title: string;
  summary: string;
  tags?: string[];
}

export interface ContextStateKvPayloadV1 {
  kind: 'state_kv';
  key: string;
  value: string | number | boolean | null;
}

export type ContextItemPayloadV1 =
  | ContextArtifactRefPayloadV1
  | ContextStructuredSummaryPayloadV1
  | ContextStateKvPayloadV1;

export interface ContextEntryInputV1 {
  id: string;
  scope: ContextScope;
  /** Tenant boundary; required for any tenant-scoped assembly. */
  tenantId: string | null;
  /** Owning run ID (required for task and agent_local entries). */
  runId?: string;
  /** Owning agent ID (required for agent_local entries). */
  agentId?: string;
  /** Owning workflow ID (required for workflow_shared entries). */
  workflowId?: string;
  /** Higher priority items are retained first under byte/entry pressure. */
  priority?: number;
  /** Optional explicit retention deadline (required for opt-in long_term memory). */
  expiresAt?: string;
  provenance: ContextProvenanceV1;
  payload: ContextItemPayloadV1;
}

export interface AssembledContextEntryV1 {
  id: string;
  scope: ContextScope;
  kind: ContextItemKind;
  priority: number;
  byteLength: number;
  truncated: boolean;
  provenance: ContextProvenanceV1;
  payload: ContextItemPayloadV1;
}

export interface RejectedContextEntryV1 {
  id: string;
  scope: ContextScope;
  reasonCode:
    | 'tenant_mismatch'
    | 'invalid_tenant_id'
    | 'run_scope_mismatch'
    | 'agent_scope_mismatch'
    | 'workflow_scope_mismatch'
    | 'long_term_not_enabled'
    | 'long_term_missing_expiry'
    | 'expired'
    | 'invalid_artifact_sha256'
    | 'budget_exceeded';
}

export interface ContextAssemblyTargetV1 {
  tenantId: string | null;
  runId: string;
  agentId?: string;
  workflowId?: string;
  allowLongTermMemory?: boolean;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  nowMs?: number;
}

export interface AssembledContextBundleV1 {
  schemaVersion: typeof CONTEXT_BUNDLE_SCHEMA_VERSION;
  bundleHash: string;
  target: {
    tenantId: string | null;
    runId: string;
    agentId?: string;
    workflowId?: string;
  };
  entries: AssembledContextEntryV1[];
  rejected: RejectedContextEntryV1[];
  stats: {
    totalInputEntries: number;
    includedEntries: number;
    rejectedEntries: number;
    droppedForBudget: number;
    truncatedEntries: number;
    totalBytes: number;
    maxTotalBytes: number;
    compacted: boolean;
  };
}

function isValidSha256(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  const suffix = '…[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const limit = Math.max(0, maxBytes - suffixBytes);
  let acc = '';
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (used + chBytes > limit) break;
    acc += ch;
    used += chBytes;
  }
  return { text: acc + suffix, truncated: true };
}

function compactPayload(
  payload: ContextItemPayloadV1,
  maxEntryBytes: number,
): { payload: ContextItemPayloadV1; byteLength: number; truncated: boolean } {
  const initialBytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (initialBytes <= maxEntryBytes) {
    return { payload: structuredClone(payload), byteLength: initialBytes, truncated: false };
  }

  if (payload.kind === 'artifact_ref') {
    const overhead = Buffer.byteLength(
      JSON.stringify({ ...payload, summary: '' }),
      'utf8',
    );
    const allowedSummaryBytes = Math.max(32, maxEntryBytes - overhead);
    const { text, truncated } = truncateUtf8(payload.summary, allowedSummaryBytes);
    const next: ContextArtifactRefPayloadV1 = { ...payload, summary: text };
    return {
      payload: next,
      byteLength: Buffer.byteLength(JSON.stringify(next), 'utf8'),
      truncated,
    };
  }

  if (payload.kind === 'structured_summary') {
    const overhead = Buffer.byteLength(
      JSON.stringify({ ...payload, summary: '' }),
      'utf8',
    );
    const allowedSummaryBytes = Math.max(32, maxEntryBytes - overhead);
    const { text, truncated } = truncateUtf8(payload.summary, allowedSummaryBytes);
    const next: ContextStructuredSummaryPayloadV1 = {
      ...payload,
      summary: text,
      ...(payload.tags ? { tags: [...payload.tags] } : {}),
    };
    return {
      payload: next,
      byteLength: Buffer.byteLength(JSON.stringify(next), 'utf8'),
      truncated,
    };
  }

  // state_kv
  if (typeof payload.value === 'string') {
    const overhead = Buffer.byteLength(JSON.stringify({ kind: 'state_kv', key: payload.key, value: '' }), 'utf8');
    const allowedValueBytes = Math.max(32, maxEntryBytes - overhead);
    const { text, truncated } = truncateUtf8(payload.value, allowedValueBytes);
    const next: ContextStateKvPayloadV1 = { kind: 'state_kv', key: payload.key, value: text };
    return {
      payload: next,
      byteLength: Buffer.byteLength(JSON.stringify(next), 'utf8'),
      truncated,
    };
  }

  return {
    payload: structuredClone(payload),
    byteLength: initialBytes,
    truncated: false,
  };
}

/**
 * Assembles a bounded, tenant-isolated, provenance-attributed context bundle.
 * Never allows cross-tenant or out-of-scope entries into the assembled output.
 */
export function assembleBoundedContext(
  entries: readonly ContextEntryInputV1[],
  target: ContextAssemblyTargetV1,
): AssembledContextBundleV1 {
  const maxEntries = Math.max(1, Math.min(256, Math.trunc(target.maxEntries ?? DEFAULT_MAX_CONTEXT_ENTRIES)));
  const maxTotalBytes = Math.max(
    256,
    Math.min(HARD_MAX_CONTEXT_BYTES, Math.trunc(target.maxTotalBytes ?? DEFAULT_MAX_CONTEXT_BYTES)),
  );
  const maxEntryBytes = Math.max(
    128,
    Math.min(maxTotalBytes, Math.trunc(target.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES)),
  );
  const nowMs = target.nowMs ?? Date.now();

  if (target.tenantId !== null && !isValidTenantId(target.tenantId)) {
    throw new RangeError('Invalid target tenantId for context assembly');
  }

  const eligible: Array<{ input: ContextEntryInputV1; index: number; priority: number }> = [];
  const rejected: RejectedContextEntryV1[] = [];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;

    if (entry.tenantId !== null && !isValidTenantId(entry.tenantId)) {
      rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'invalid_tenant_id' });
      continue;
    }

    // Strict tenant isolation: tenant-scoped targets only see their own tenant's items;
    // platform-wide (null) targets also cannot silently mix tenant-owned entries.
    if (entry.tenantId !== target.tenantId) {
      rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'tenant_mismatch' });
      continue;
    }

    if (entry.expiresAt !== undefined) {
      const expMs = Date.parse(entry.expiresAt);
      if (!Number.isFinite(expMs) || expMs <= nowMs) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'expired' });
        continue;
      }
    }

    if (entry.scope === 'task') {
      if (entry.runId !== target.runId) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'run_scope_mismatch' });
        continue;
      }
    } else if (entry.scope === 'agent_local') {
      if (entry.runId !== target.runId) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'run_scope_mismatch' });
        continue;
      }
      if (!target.agentId || entry.agentId !== target.agentId) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'agent_scope_mismatch' });
        continue;
      }
    } else if (entry.scope === 'workflow_shared') {
      if (!target.workflowId || entry.workflowId !== target.workflowId) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'workflow_scope_mismatch' });
        continue;
      }
    } else if (entry.scope === 'long_term') {
      if (!target.allowLongTermMemory) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'long_term_not_enabled' });
        continue;
      }
      if (!entry.expiresAt) {
        rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'long_term_missing_expiry' });
        continue;
      }
    }

    if (entry.payload.kind === 'artifact_ref' && !isValidSha256(entry.payload.sha256)) {
      rejected.push({ id: entry.id, scope: entry.scope, reasonCode: 'invalid_artifact_sha256' });
      continue;
    }

    eligible.push({
      input: entry,
      index,
      priority: Number.isFinite(entry.priority) ? Math.trunc(entry.priority!) : 0,
    });
  }

  // Deterministic ordering: highest priority first, preserving input order on ties.
  eligible.sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.index - b.index));

  const assembled: AssembledContextEntryV1[] = [];
  let totalBytes = 0;
  let droppedForBudget = 0;
  let truncatedEntries = 0;

  for (const item of eligible) {
    if (assembled.length >= maxEntries) {
      droppedForBudget += 1;
      rejected.push({ id: item.input.id, scope: item.input.scope, reasonCode: 'budget_exceeded' });
      continue;
    }

    const compacted = compactPayload(item.input.payload, maxEntryBytes);
    if (totalBytes + compacted.byteLength > maxTotalBytes) {
      droppedForBudget += 1;
      rejected.push({ id: item.input.id, scope: item.input.scope, reasonCode: 'budget_exceeded' });
      continue;
    }

    if (compacted.truncated) truncatedEntries += 1;
    totalBytes += compacted.byteLength;
    assembled.push({
      id: item.input.id,
      scope: item.input.scope,
      kind: item.input.payload.kind,
      priority: item.priority,
      byteLength: compacted.byteLength,
      truncated: compacted.truncated,
      provenance: { ...item.input.provenance },
      payload: compacted.payload,
    });
  }

  const bundleHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ target, entries: assembled }), 'utf8')
    .digest('hex');

  return {
    schemaVersion: CONTEXT_BUNDLE_SCHEMA_VERSION,
    bundleHash,
    target: {
      tenantId: target.tenantId,
      runId: target.runId,
      ...(target.agentId ? { agentId: target.agentId } : {}),
      ...(target.workflowId ? { workflowId: target.workflowId } : {}),
    },
    entries: assembled,
    rejected,
    stats: {
      totalInputEntries: entries.length,
      includedEntries: assembled.length,
      rejectedEntries: rejected.length,
      droppedForBudget,
      truncatedEntries,
      totalBytes,
      maxTotalBytes,
      compacted: droppedForBudget > 0 || truncatedEntries > 0,
    },
  };
}
