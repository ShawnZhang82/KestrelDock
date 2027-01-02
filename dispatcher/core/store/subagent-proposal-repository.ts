import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import { normalizeLimit } from './sqlite-helpers.js';

export type SubagentProposalStatus = 'pending' | 'running' | 'completed' | 'cancelled' | 'failed';
export type SubagentProposalDecision = 'approve' | 'inline' | 'cancel';
export type SubagentProposalItemKind = 'agent' | 'instance';
export type SubagentProposalSelectionMode = 'multi' | 'single';
export type SubagentProposalChannelId =
  | 'direct_write'
  | 'external_worker_write'
  | 'kimi_code_write'
  | 'worktree_writer';

export interface SubagentProposalItem {
  itemId: string;
  kind: SubagentProposalItemKind;
  agentId: string | null;
  instanceId: string | null;
  role: string;
  label: string;
  task: string;
  inputs?: Record<string, unknown>;
  /** P62.2: Optional concrete external worker ref pinned for external_worker_write channels. */
  workerRef?: string;
  runId: string | null;
  /** Set when the pipeline wait budget expired and the background child was cancelled/stopped. */
  wait_timed_out?: boolean;
  channelId?: SubagentProposalChannelId;
  fileContentRef?: { stagedPath: string; sha256: string; bytes: number; preview: string };
}

export interface SubagentProposalRecord {
  proposalId: string;
  threadId: string | null;
  parentRunId: string;
  parentAgentId: string | null;
  parentRole: string;
  tenantId: string | null;
  status: SubagentProposalStatus;
  decision: SubagentProposalDecision | null;
  policy: string;
  reason: string;
  items: SubagentProposalItem[];
  originalRequest: string;
  parentSummary: string | null;
  workspace: string | null;
  originMessageId: number | null;
  synthesisRunId: string | null;
  error: string | null;
  createdAt: string;
  decidedAt: string | null;
  finishedAt: string | null;
  ownerPid: number | null;
  selectionMode: SubagentProposalSelectionMode;
}

const VALID_STATUSES = new Set<SubagentProposalStatus>(['pending', 'running', 'completed', 'cancelled', 'failed']);

function normalizeFileContentRef(v: unknown): { stagedPath: string; sha256: string; bytes: number; preview: string } | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (typeof r['stagedPath'] !== 'string' || !r['stagedPath']
    || typeof r['sha256'] !== 'string' || !r['sha256']
    || typeof r['bytes'] !== 'number' || !Number.isFinite(r['bytes'])) return null;
  return { stagedPath: r['stagedPath'], sha256: r['sha256'], bytes: r['bytes'], preview: String(r['preview'] ?? '') };
}

function normalizeItems(raw: unknown): SubagentProposalItem[] {
  if (!Array.isArray(raw)) return [];
  const out: SubagentProposalItem[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const itemId = typeof r['itemId'] === 'string' && r['itemId'] ? r['itemId'] : `it_${out.length}`;
    const role = String(r['role'] ?? '').trim();
    if (!role) continue;
    const fileContentRef = normalizeFileContentRef(r['fileContentRef']);
    out.push({
      itemId,
      kind: r['kind'] === 'instance' ? 'instance' : 'agent',
      agentId: typeof r['agentId'] === 'string' && r['agentId'] ? r['agentId'] : null,
      instanceId: typeof r['instanceId'] === 'string' && r['instanceId'] ? r['instanceId'] : null,
      role,
      label: String(r['label'] ?? role).slice(0, 120),
      task: String(r['task'] ?? '').slice(0, 12000),
      ...(r['inputs'] && typeof r['inputs'] === 'object' && !Array.isArray(r['inputs'])
        ? { inputs: r['inputs'] as Record<string, unknown> }
        : {}),
      ...(typeof r['workerRef'] === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(r['workerRef'].trim())
        ? { workerRef: r['workerRef'].trim() }
        : {}),
      runId: typeof r['runId'] === 'string' && r['runId'] ? r['runId'] : null,
      ...(r['wait_timed_out'] === true ? { wait_timed_out: true } : {}),
      ...(r['channelId'] === 'direct_write'
        || r['channelId'] === 'external_worker_write'
        || r['channelId'] === 'kimi_code_write'
        || r['channelId'] === 'worktree_writer'
        ? { channelId: r['channelId'] }
        : {}),
      ...(fileContentRef ? { fileContentRef } : {}),
    });
  }
  return out;
}

export class SubagentProposalRepository {
  constructor(private readonly db: DatabaseSync) {}

  private mapRow(row: Record<string, unknown>): SubagentProposalRecord {
    let items: SubagentProposalItem[] = [];
    try {
      items = normalizeItems(JSON.parse(String(row['items_json'] ?? '[]')));
    } catch {
      items = [];
    }
    const statusRaw = String(row['status'] ?? 'pending') as SubagentProposalStatus;
    const decisionRaw = row['decision'];
    return {
      proposalId: String(row['proposal_id']),
      threadId: typeof row['thread_id'] === 'string' && row['thread_id'] ? row['thread_id'] : null,
      parentRunId: String(row['parent_run_id']),
      parentAgentId: typeof row['parent_agent_id'] === 'string' && row['parent_agent_id'] ? row['parent_agent_id'] : null,
      parentRole: String(row['parent_role']),
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      status: VALID_STATUSES.has(statusRaw) ? statusRaw : 'pending',
      decision: decisionRaw === 'approve' || decisionRaw === 'inline' || decisionRaw === 'cancel' ? decisionRaw : null,
      policy: String(row['policy'] ?? 'auto_review'),
      reason: String(row['reason'] ?? ''),
      items,
      originalRequest: String(row['original_request'] ?? ''),
      parentSummary: typeof row['parent_summary'] === 'string' ? row['parent_summary'] : null,
      workspace: typeof row['workspace'] === 'string' ? row['workspace'] : null,
      originMessageId: row['origin_message_id'] !== null && row['origin_message_id'] !== undefined ? Number(row['origin_message_id']) : null,
      synthesisRunId: typeof row['synthesis_run_id'] === 'string' && row['synthesis_run_id'] ? row['synthesis_run_id'] : null,
      error: typeof row['error'] === 'string' && row['error'] ? row['error'] : null,
      createdAt: String(row['created_at'] ?? ''),
      decidedAt: typeof row['decided_at'] === 'string' ? row['decided_at'] : null,
      finishedAt: typeof row['finished_at'] === 'string' ? row['finished_at'] : null,
      ownerPid: row['owner_pid'] !== null && row['owner_pid'] !== undefined ? Number(row['owner_pid']) : null,
      selectionMode: row['selection_mode'] === 'single' ? 'single' : 'multi',
    };
  }

  public create(input: {
    proposalId: string;
    threadId?: string | null;
    parentRunId: string;
    parentAgentId?: string | null;
    parentRole: string;
    tenantId?: string | null;
    policy: string;
    reason: string;
    items: SubagentProposalItem[];
    originalRequest: string;
    workspace?: string | null;
    selectionMode?: SubagentProposalSelectionMode;
  }): SubagentProposalRecord {
    const proposalId = input.proposalId.trim();
    if (!proposalId || !input.parentRunId.trim() || !input.parentRole.trim()) {
      throw new Error('proposalId, parentRunId and parentRole are required');
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO subagent_proposals (
          proposal_id, thread_id, parent_run_id, parent_agent_id, parent_role, tenant_id,
          status, decision, policy, reason, items_json, original_request, parent_summary,
          workspace, origin_message_id, synthesis_run_id, error, created_at, decided_at, finished_at, selection_mode
        ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, ?, ?, NULL, ?, NULL, NULL, NULL, ?, NULL, NULL, ?)`,
      )
      .run(
        proposalId,
        input.threadId?.trim() || null,
        input.parentRunId.trim(),
        input.parentAgentId?.trim() || null,
        input.parentRole.trim(),
        input.tenantId ?? null,
        input.policy,
        redactSensitiveText(String(input.reason ?? '')).slice(0, 1000),
        redactSensitiveJson(JSON.stringify(normalizeItems(input.items))),
        redactSensitiveText(String(input.originalRequest ?? '')).slice(0, 8000),
        input.workspace ?? null,
        now,
        input.selectionMode === 'single' ? 'single' : 'multi',
      );
    const created = this.get(proposalId);
    if (!created) throw new Error(`Subagent proposal '${proposalId}' missing after insert`);
    return created;
  }

  public get(proposalId: string): SubagentProposalRecord | null {
    const row = this.db.prepare('SELECT * FROM subagent_proposals WHERE proposal_id = ?').get(proposalId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  public list(
    options: { threadId?: string; parentRunId?: string; tenantId?: string; status?: SubagentProposalStatus; limit?: number } = {},
  ): SubagentProposalRecord[] {
    const limit = normalizeLimit(options.limit, 50, 200);
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (options.threadId !== undefined) {
      clauses.push('thread_id = ?');
      params.push(options.threadId);
    }
    if (options.parentRunId !== undefined) {
      clauses.push('parent_run_id = ?');
      params.push(options.parentRunId);
    }
    if (options.tenantId !== undefined) {
      clauses.push('tenant_id = ?');
      params.push(options.tenantId);
    }
    if (options.status !== undefined) {
      clauses.push('status = ?');
      params.push(options.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM subagent_proposals ${where} ORDER BY created_at ASC, rowid ASC LIMIT ?`)
      .all(...params, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRow(r));
  }

  public claimForDecision(
    proposalId: string,
    decision: SubagentProposalDecision,
    ownerPid: number | null = process.pid,
  ):
    | { ok: true; proposal: SubagentProposalRecord }
    | { ok: false; code: 'not_found' | 'already_decided' } {
    const now = new Date().toISOString();
    const status = decision === 'cancel' ? 'cancelled' : 'running';
    const finishedAt = decision === 'cancel' ? now : null;
    const res = this.db
      .prepare(
        `UPDATE subagent_proposals
         SET status = ?, decision = ?, decided_at = ?, finished_at = ?, owner_pid = ?
         WHERE proposal_id = ? AND status = 'pending'`,
      )
      .run(status, decision, now, finishedAt, decision === 'cancel' ? null : ownerPid, proposalId);
    if (Number(res.changes ?? 0) === 1) {
      const proposal = this.get(proposalId);
      if (proposal) return { ok: true, proposal };
    }
    return { ok: false, code: this.get(proposalId) ? 'already_decided' : 'not_found' };
  }

  public appendItemsToPendingProposal(
    proposalId: string,
    items: SubagentProposalItem[],
    maxItems = 6,
  ): SubagentProposalRecord | null {
    const existing = this.get(proposalId);
    if (!existing || existing.status !== 'pending' || existing.selectionMode === 'single') return null;
    const merged = [...existing.items];
    const seenIds = new Set(merged.map((it) => it.itemId));
    for (const incoming of normalizeItems(items)) {
      if (seenIds.has(incoming.itemId)) continue;
      if (merged.length >= Math.max(1, Math.floor(maxItems))) break;
      merged.push(incoming);
      seenIds.add(incoming.itemId);
    }
    const res = this.db
      .prepare("UPDATE subagent_proposals SET items_json = ? WHERE proposal_id = ? AND status = 'pending' AND selection_mode = 'multi'")
      .run(redactSensitiveJson(JSON.stringify(merged)), proposalId);
    return Number(res.changes ?? 0) === 1 ? this.get(proposalId) : null;
  }

  public setParentSummary(parentRunId: string, summary: string, originMessageId?: number): void {
    const cleanSummary = redactSensitiveText(String(summary ?? '')).slice(0, 4000);
    this.db
      .prepare('UPDATE subagent_proposals SET parent_summary = ? WHERE parent_run_id = ?')
      .run(cleanSummary, parentRunId);
    if (originMessageId !== undefined && Number.isFinite(originMessageId)) {
      this.db
        .prepare('UPDATE subagent_proposals SET origin_message_id = ? WHERE parent_run_id = ? AND origin_message_id IS NULL')
        .run(Math.trunc(originMessageId), parentRunId);
    }
  }

  public updateProgress(
    proposalId: string,
    patch: { items?: SubagentProposalItem[]; synthesisRunId?: string | null },
  ): void {
    if (patch.items !== undefined) {
      this.db
        .prepare('UPDATE subagent_proposals SET items_json = ? WHERE proposal_id = ?')
        .run(redactSensitiveJson(JSON.stringify(normalizeItems(patch.items))), proposalId);
    }
    if (patch.synthesisRunId !== undefined) {
      this.db
        .prepare('UPDATE subagent_proposals SET synthesis_run_id = ? WHERE proposal_id = ?')
        .run(patch.synthesisRunId, proposalId);
    }
  }

  public finish(proposalId: string, status: 'completed' | 'failed', error?: string | null): void {
    this.db
      .prepare('UPDATE subagent_proposals SET status = ?, error = ?, finished_at = ? WHERE proposal_id = ?')
      .run(
        status,
        error ? redactSensitiveText(error).slice(0, 1000) : null,
        new Date().toISOString(),
        proposalId,
      );
  }

  public deleteByThread(threadId: string, tenantId?: string): number {
    if (tenantId !== undefined) {
      this.db.prepare('DELETE FROM session_approval_grants WHERE thread_id = ? AND tenant_id = ?').run(threadId, tenantId);
    } else {
      this.db.prepare('DELETE FROM session_approval_grants WHERE thread_id = ?').run(threadId);
    }
    const res = tenantId !== undefined
      ? this.db.prepare('DELETE FROM subagent_proposals WHERE thread_id = ? AND tenant_id = ?').run(threadId, tenantId)
      : this.db.prepare('DELETE FROM subagent_proposals WHERE thread_id = ?').run(threadId);
    return Number(res.changes ?? 0);
  }

  public upsertSessionGrant(input: { threadId: string; kind: string; category: string; tenantId?: string | null; ttlMs?: number }): void {
    if (!input.threadId.trim() || !input.category.trim()) return;
    const now = Date.now();
    this.db.prepare('DELETE FROM session_approval_grants WHERE expires_at <= ?').run(new Date(now).toISOString());
    const expiresAt = new Date(now + (input.ttlMs && input.ttlMs > 0 ? input.ttlMs : 24 * 3600_000)).toISOString();
    this.db
      .prepare(
        `INSERT INTO session_approval_grants (thread_id, grant_kind, category, tenant_id, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id, grant_kind, category, tenant_id) DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at`,
      )
      .run(input.threadId, input.kind, input.category, input.tenantId ?? '', new Date(now).toISOString(), expiresAt);
  }

  public hasSessionGrant(threadId: string, kind: string, category: string, tenantId?: string | null): boolean {
    if (!threadId) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM session_approval_grants WHERE thread_id = ? AND grant_kind = ? AND category = ? AND tenant_id = ? AND expires_at > ? LIMIT 1')
      .get(threadId, kind, category, tenantId ?? '', new Date().toISOString());
    return Boolean(row);
  }

  public listSessionGrants(threadId: string, tenantId?: string | null): Array<{ kind: string; category: string; createdAt: string; expiresAt: string }> {
    if (!threadId) return [];
    const rows = this.db
      .prepare('SELECT grant_kind, category, created_at, expires_at FROM session_approval_grants WHERE thread_id = ? AND tenant_id = ? AND expires_at > ? ORDER BY created_at ASC')
      .all(threadId, tenantId ?? '', new Date().toISOString()) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ kind: String(r['grant_kind']), category: String(r['category']), createdAt: String(r['created_at']), expiresAt: String(r['expires_at']) }));
  }

  public clearSessionGrants(threadId: string, tenantId?: string | null): number {
    const res =
      tenantId !== undefined
        ? this.db.prepare('DELETE FROM session_approval_grants WHERE thread_id = ? AND tenant_id = ?').run(threadId, tenantId ?? '')
        : this.db.prepare('DELETE FROM session_approval_grants WHERE thread_id = ?').run(threadId);
    return Number(res.changes ?? 0);
  }
}
