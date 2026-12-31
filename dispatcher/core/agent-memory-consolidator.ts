import type { StateStore } from './state-store.js';
import type { WorkflowBlackboardStateRecord } from './workflow-platform-hook.js';

const SAFE_MEMORY_KEY_RE = /^[A-Za-z0-9._:/-]{1,80}$/;
const MAX_UPDATES_PER_RUN = 12;
const MAX_BLACKBOARD_PATCH_KEYS = 32;
const MAX_REMOTE_BLACKBOARD_BYTES = 8192;

export interface AgentMemoryConsolidationInput {
  stateStore: StateStore;
  memoryNamespace?: string | null;
  source: 'chat' | 'team' | 'workflow' | 'schedule';
  runId?: string | null;
  workflowId?: string | null;
  stageId?: string | null;
  prompt: string;
  replySummary: string;
  result?: Record<string, unknown> | null;
  tenantId?: string | null;
}

/**
 * P40.1 — Unified, fail-safe Agent persistent memory consolidator shared across
 * Command Center chats, Team runs, Resident Schedules, and Workflow stages.
 */
export function consolidateAgentMemoryEntry(input: AgentMemoryConsolidationInput): {
  episodicKey: string | null;
  cursorKeys: string[];
  semanticKeys: string[];
  proposedRuleKeys: string[];
} {
  const ns = input.memoryNamespace?.trim();
  if (!ns) return { episodicKey: null, cursorKeys: [], semanticKeys: [], proposedRuleKeys: [] };

  const now = new Date().toISOString();
  const cursorKeys: string[] = [];
  const semanticKeys: string[] = [];
  const proposedRuleKeys: string[] = [];
  let episodicKey: string | null = null;

  try {
    const resObj =
      input.result && typeof input.result === 'object' && !Array.isArray(input.result)
        ? input.result
        : null;
    const cursorUpdates =
      resObj &&
      resObj['cursor_updates'] &&
      typeof resObj['cursor_updates'] === 'object' &&
      !Array.isArray(resObj['cursor_updates'])
        ? (resObj['cursor_updates'] as Record<string, unknown>)
        : null;
    const memoryUpdates =
      resObj &&
      resObj['memory_updates'] &&
      typeof resObj['memory_updates'] === 'object' &&
      !Array.isArray(resObj['memory_updates'])
        ? (resObj['memory_updates'] as Record<string, unknown>)
        : null;

    if (cursorUpdates) {
      for (const [rawKey, val] of Object.entries(cursorUpdates).slice(0, MAX_UPDATES_PER_RUN)) {
        const k = rawKey.trim();
        if (!SAFE_MEMORY_KEY_RE.test(k)) continue;
        try {
          input.stateStore.putAgentMemoryEntry({
            namespace: ns,
            entryKey: k,
            kind: 'cursor',
            value: val,
            tenantId: input.tenantId ?? null,
          });
          cursorKeys.push(k);
        } catch {
          // Best-effort per-entry persistence
        }
      }
    }

    if (memoryUpdates) {
      for (const [rawKey, val] of Object.entries(memoryUpdates).slice(0, MAX_UPDATES_PER_RUN)) {
        const k = rawKey.trim();
        if (!SAFE_MEMORY_KEY_RE.test(k)) continue;
        try {
          input.stateStore.putAgentMemoryEntry({
            namespace: ns,
            entryKey: k,
            kind: 'semantic',
            value: val,
            tenantId: input.tenantId ?? null,
          });
          semanticKeys.push(k);
        } catch {
          // Best-effort per-entry persistence
        }
      }
    }

    // P56.4: Extract optional structured `rule_proposals` into status='proposed' rules (never auto-confirmed).
    const rawRuleProposals = resObj && Array.isArray(resObj['rule_proposals'])
      ? (resObj['rule_proposals'] as unknown[]).slice(0, 3)
      : [];
    for (const item of rawRuleProposals) {
      try {
        let ruleText = '';
        let entryKey: string | undefined;
        let source = `consolidator:${input.source}`;
        if (typeof item === 'string') {
          ruleText = item.trim();
        } else if (item && typeof item === 'object' && !Array.isArray(item)) {
          const obj = item as Record<string, unknown>;
          ruleText = String(obj['rule'] ?? obj['rule_text'] ?? obj['text'] ?? '').trim();
          if (typeof obj['key'] === 'string' && SAFE_MEMORY_KEY_RE.test(obj['key'].trim())) {
            entryKey = obj['key'].trim();
          }
          if (typeof obj['source'] === 'string' && obj['source'].trim()) {
            source = obj['source'].trim().slice(0, 64);
          }
        }
        if (ruleText.length >= 6) {
          const saved = input.stateStore.proposeAgentRuleMemory({
            namespace: ns,
            ruleText,
            ...(entryKey ? { entryKey } : {}),
            source,
            autoConfirm: false,
            tenantId: input.tenantId ?? null,
          });
          proposedRuleKeys.push(saved.entryKey);
        }
      } catch {
        // Best-effort rule proposal persistence
      }
    }

    const prefix = input.source === 'workflow' ? 'wf' : input.source;
    const rawSuffix = input.runId
      ? `${input.stageId ? `${input.stageId}_` : ''}${input.runId}`
      : `${input.stageId ? `${input.stageId}_` : ''}${Date.now().toString(36)}`;
    const sanitized = rawSuffix.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
    const key = `${prefix}_${sanitized}`;
    const summaryText = (input.replySummary || '').trim();
    const promptText = (input.prompt || '').trim();
    const stageTag =
      input.source === 'workflow' && input.workflowId
        ? `[${input.workflowId}${input.stageId ? `/${input.stageId}` : ''}] `
        : '';

    input.stateStore.putAgentMemoryEntry({
      namespace: ns,
      entryKey: key,
      kind: 'episodic',
      value: {
        source: input.source,
        ...(input.workflowId ? { workflowId: input.workflowId } : {}),
        ...(input.stageId ? { stageId: input.stageId } : {}),
        prompt: promptText.slice(0, 300),
        summary: summaryText.slice(0, 600),
        runId: input.runId ?? null,
        recordedAt: now,
      },
      summary: `${stageTag}Q: ${promptText.slice(0, 120)} -> A: ${summaryText.slice(0, 240)}`,
      tenantId: input.tenantId ?? null,
    });
    episodicKey = key;
  } catch {
    // Best-effort consolidation must never fail a completed turn or workflow stage
  }

  return { episodicKey, cursorKeys, semanticKeys, proposedRuleKeys };
}

/**
 * P40.1 — Safely extracts optional `blackboard_patches` returned by a remote or local
 * workflow Agent stage so Hub can validate namespaces and apply an authoritative CAS merge.
 */
export function extractBlackboardPatchesFromOutput(
  output: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!output || typeof output !== 'object' || Array.isArray(output)) return null;
  const raw = output['blackboard_patches'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const entries = Object.entries(raw as Record<string, unknown>).slice(0, MAX_BLACKBOARD_PATCH_KEYS);
  if (entries.length === 0) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    const trimmed = k.trim();
    if (!trimmed || trimmed.length > 128) continue;
    cleaned[trimmed] = v;
  }
  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

/**
 * P40.1 — Builds a bounded (<= 8 KiB) read-only Shared Blackboard context snapshot for
 * federated remote workflow stages, plus the optional `blackboard_patches` write contract.
 */
export function buildRemoteBlackboardContextText(
  blackboard: WorkflowBlackboardStateRecord | null | undefined,
  writeNamespaces?: readonly string[],
): string {
  const hasData = Boolean(blackboard && Object.keys(blackboard.data ?? {}).length > 0);
  const hasWritable = Boolean(writeNamespaces && writeNamespaces.length > 0);
  if (!hasData && !hasWritable) return '';

  const version = blackboard?.version ?? 0;
  const lines: string[] = [
    `## Shared Workflow Blackboard (Snapshot v${version})`,
    'This is a read-only Hub snapshot for cross-node workflow coordination.',
  ];
  if (hasData && blackboard) {
    let serialized = JSON.stringify(blackboard.data, null, 2);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_REMOTE_BLACKBOARD_BYTES - 600) {
      serialized = `${serialized.slice(0, MAX_REMOTE_BLACKBOARD_BYTES - 700)}\n...(truncated)`;
    }
    lines.push('```json', serialized, '```');
  } else {
    lines.push('- Current blackboard is empty (`{}`).');
  }
  if (hasWritable && writeNamespaces) {
    lines.push(
      `- **Allowed Write Namespaces**: ${writeNamespaces.join(', ')}`,
      '- To contribute structured entries back to Hub Blackboard from a remote node, include a top-level `"blackboard_patches": { "<namespace>.<key>": <value> }` object in your final JSON output (Hub enforces namespace allowlists and 64 KiB cap via CAS).',
    );
  }
  const combined = lines.join('\n');
  return Buffer.byteLength(combined, 'utf8') > MAX_REMOTE_BLACKBOARD_BYTES
    ? `${combined.slice(0, MAX_REMOTE_BLACKBOARD_BYTES - 24)}\n...(truncated)`
    : combined;
}
