import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveJson, redactSensitiveText } from '../secret-hygiene.js';
import { normalizeLimit } from './sqlite-helpers.js';

export type SubagentInstanceStatus = 'active' | 'archived';

export interface SubagentInstanceRecord {
  instanceId: string;
  threadId: string | null;
  originRunId: string | null;
  tenantId: string | null;
  baseRole: string;
  label: string;
  spec: Record<string, unknown>;
  status: SubagentInstanceStatus;
  runCount: number;
  createdAt: string;
  lastUsedAt: string | null;
}

export class SubagentInstanceRepository {
  constructor(private readonly db: DatabaseSync) {}

  private mapRow(row: Record<string, unknown>): SubagentInstanceRecord {
    let spec: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(String(row['spec_json'] ?? '{}')) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) spec = parsed as Record<string, unknown>;
    } catch {
      spec = {};
    }
    return {
      instanceId: String(row['instance_id']),
      threadId: typeof row['thread_id'] === 'string' && row['thread_id'] ? row['thread_id'] : null,
      originRunId: typeof row['origin_run_id'] === 'string' && row['origin_run_id'] ? row['origin_run_id'] : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      baseRole: String(row['base_role']),
      label: String(row['label'] ?? ''),
      spec,
      status: row['status'] === 'archived' ? 'archived' : 'active',
      runCount: Number(row['run_count'] ?? 0),
      createdAt: String(row['created_at'] ?? ''),
      lastUsedAt: typeof row['last_used_at'] === 'string' && row['last_used_at'] ? row['last_used_at'] : null,
    };
  }

  public create(input: {
    instanceId: string;
    threadId?: string | null;
    originRunId?: string | null;
    tenantId?: string | null;
    baseRole: string;
    label: string;
    spec: Record<string, unknown>;
  }): SubagentInstanceRecord {
    const instanceId = input.instanceId.trim();
    const baseRole = input.baseRole.trim();
    if (!instanceId || !baseRole) throw new Error('instanceId and baseRole are required');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO subagent_instances (
          instance_id, thread_id, origin_run_id, tenant_id, base_role, label, spec_json, status, run_count, created_at, last_used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, NULL)`,
      )
      .run(
        instanceId,
        input.threadId?.trim() || null,
        input.originRunId?.trim() || null,
        input.tenantId ?? null,
        baseRole,
        redactSensitiveText(String(input.label ?? '').trim()).slice(0, 120),
        redactSensitiveJson(JSON.stringify(input.spec ?? {})),
        now,
      );
    this.pruneArchived(2000);
    const created = this.get(instanceId);
    if (!created) throw new Error(`Subagent instance '${instanceId}' missing after insert`);
    return created;
  }

  public get(instanceId: string): SubagentInstanceRecord | null {
    const row = this.db.prepare('SELECT * FROM subagent_instances WHERE instance_id = ?').get(instanceId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRow(row) : null;
  }

  public listByThread(
    threadId: string,
    options: { tenantId?: string; limit?: number } = {},
  ): SubagentInstanceRecord[] {
    const limit = normalizeLimit(options.limit, 100, 500);
    const rows = options.tenantId !== undefined
      ? this.db
          .prepare('SELECT * FROM subagent_instances WHERE thread_id = ? AND tenant_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(threadId, options.tenantId, limit)
      : this.db
          .prepare('SELECT * FROM subagent_instances WHERE thread_id = ? ORDER BY created_at DESC LIMIT ?')
          .all(threadId, limit);
    return (rows as Array<Record<string, unknown>>).map((r) => this.mapRow(r));
  }

  public markUsed(instanceId: string): void {
    this.db
      .prepare('UPDATE subagent_instances SET run_count = run_count + 1, last_used_at = ? WHERE instance_id = ?')
      .run(new Date().toISOString(), instanceId);
  }

  public archive(instanceId: string): boolean {
    const res = this.db
      .prepare("UPDATE subagent_instances SET status = 'archived' WHERE instance_id = ? AND status = 'active'")
      .run(instanceId);
    return Number(res.changes ?? 0) > 0;
  }

  public deleteByThread(threadId: string, tenantId?: string): number {
    const res = tenantId !== undefined
      ? this.db.prepare('DELETE FROM subagent_instances WHERE thread_id = ? AND tenant_id = ?').run(threadId, tenantId)
      : this.db.prepare('DELETE FROM subagent_instances WHERE thread_id = ?').run(threadId);
    return Number(res.changes ?? 0);
  }

  public pruneArchived(maxKeep = 2000): number {
    const keep = Math.max(0, Math.floor(maxKeep));
    const res = this.db
      .prepare(
        `DELETE FROM subagent_instances
         WHERE status = 'archived'
           AND instance_id NOT IN (
             SELECT instance_id FROM subagent_instances WHERE status = 'archived'
             ORDER BY COALESCE(last_used_at, created_at) DESC, created_at DESC LIMIT ?
           )`,
      )
      .run(keep);
    return Number(res.changes ?? 0);
  }
}
