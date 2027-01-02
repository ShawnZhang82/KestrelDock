import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { redactSensitiveText } from '../secret-hygiene.js';
import { TERMINAL_TASK_STATUSES, type TaskRecord } from '../types.js';
import { mapTaskRow, normalizeLimit, type RawTaskRow } from './sqlite-helpers.js';

export interface SessionRecord {
  sessionId: string;
  title: string;
  workMode: 'session' | 'project';
  projectId: string | null;
  clientId: string | null;
  tenantId: string | null;
  defaultNodeId: string | null;
  tags: string[];
  summary: string | null;
  pinned: boolean;
  archived: boolean;
  taskCount: number;
  lastTaskAt: string | null;
  lastTaskStatus: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatTaskAttributionRow {
  runId: string;
  sessionId: string | null;
  status: string;
  approvalStatus: string | null;
}

export interface SessionRepositoryOptions {
  nodeId: string | null;
  getConversationLogPath: (runId: string, createdAt?: string | null) => string;
}

export class SessionRepository {
  private readonly db: DatabaseSync;
  private readonly nodeId: string | null;
  private readonly getConversationLogPathFn: (runId: string, createdAt?: string | null) => string;

  constructor(db: DatabaseSync, options: SessionRepositoryOptions) {
    this.db = db;
    this.nodeId = options.nodeId;
    this.getConversationLogPathFn = options.getConversationLogPath;
  }

  private mapSessionRow(row: Record<string, unknown>): SessionRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(String(row['tags_json'] ?? '[]'));
      if (Array.isArray(parsed)) tags = parsed.map((t) => String(t).trim()).filter(Boolean);
    } catch {
      tags = [];
    }
    return {
      sessionId: String(row['session_id']),
      title: String(row['title']),
      workMode: row['work_mode'] === 'project' ? 'project' : 'session',
      projectId: typeof row['project_id'] === 'string' && row['project_id'] ? row['project_id'] : null,
      clientId: typeof row['client_id'] === 'string' && row['client_id'] ? row['client_id'] : null,
      tenantId: typeof row['tenant_id'] === 'string' && row['tenant_id'] ? row['tenant_id'] : null,
      defaultNodeId: typeof row['default_node_id'] === 'string' && row['default_node_id'] ? row['default_node_id'] : null,
      tags,
      summary: typeof row['summary'] === 'string' && row['summary'] ? row['summary'] : null,
      pinned: Number(row['pinned'] ?? 0) === 1,
      archived: Number(row['archived'] ?? 0) === 1,
      taskCount: Number(row['task_count'] ?? 0),
      lastTaskAt: typeof row['last_task_at'] === 'string' && row['last_task_at'] ? row['last_task_at'] : null,
      lastTaskStatus: typeof row['last_task_status'] === 'string' && row['last_task_status'] ? row['last_task_status'] : null,
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at']),
    };
  }

  public createSession(input: {
    sessionId?: string;
    title: string;
    workMode?: 'session' | 'project';
    projectId?: string | null;
    clientId?: string | null;
    tenantId?: string | null;
    defaultNodeId?: string | null;
    tags?: string[];
    summary?: string | null;
    pinned?: boolean;
  }): SessionRecord {
    const title = redactSensitiveText(input.title.trim()).slice(0, 160);
    if (!title) throw new Error('Session title is required');
    const sessionId =
      input.sessionId && /^[a-zA-Z0-9][a-zA-Z0-9._-]{1,79}$/.test(input.sessionId.trim())
        ? input.sessionId.trim()
        : `sess_${Date.now().toString(36)}_${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    const workMode: 'session' | 'project' = input.workMode === 'project' || input.projectId ? 'project' : 'session';
    const tags = Array.isArray(input.tags)
      ? Array.from(new Set(input.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 20)
      : [];
    const summary = input.summary ? redactSensitiveText(input.summary.trim()).slice(0, 1000) : null;
    this.db
      .prepare(
        `INSERT INTO sessions (
          session_id, title, work_mode, project_id, client_id, tenant_id,
          default_node_id, tags_json, summary, pinned, archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        sessionId,
        title,
        workMode,
        input.projectId?.trim() || null,
        input.clientId?.trim() || null,
        input.tenantId?.trim() || null,
        input.defaultNodeId?.trim() || null,
        JSON.stringify(tags),
        summary,
        input.pinned ? 1 : 0,
        now,
        now,
      );
    return this.getSession(sessionId, input.tenantId ?? undefined)!;
  }

  public getSession(sessionId: string, tenantId?: string): SessionRecord | null {
    const query = tenantId !== undefined
      ? `SELECT s.*,
           (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.session_id) AS task_count,
           (SELECT MAX(t.created_at) FROM tasks t WHERE t.session_id = s.session_id) AS last_task_at,
           (SELECT t.status FROM tasks t WHERE t.session_id = s.session_id ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS last_task_status
         FROM sessions s WHERE s.session_id = ? AND s.tenant_id = ?`
      : `SELECT s.*,
           (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.session_id) AS task_count,
           (SELECT MAX(t.created_at) FROM tasks t WHERE t.session_id = s.session_id) AS last_task_at,
           (SELECT t.status FROM tasks t WHERE t.session_id = s.session_id ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS last_task_status
         FROM sessions s WHERE s.session_id = ?`;
    const row = (
      tenantId !== undefined
        ? this.db.prepare(query).get(sessionId, tenantId)
        : this.db.prepare(query).get(sessionId)
    ) as Record<string, unknown> | undefined;
    return row ? this.mapSessionRow(row) : null;
  }

  public listSessions(
    filter: {
      workMode?: 'session' | 'project';
      projectId?: string;
      clientId?: string;
      nodeId?: string;
      localNodeId?: string;
      archived?: boolean;
      pinned?: boolean;
      query?: string;
      tenantId?: string;
      limit?: number;
    } = {},
  ): SessionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.tenantId !== undefined) {
      clauses.push('s.tenant_id = ?');
      params.push(filter.tenantId);
    }
    if (filter.workMode) {
      clauses.push('s.work_mode = ?');
      params.push(filter.workMode);
    }
    if (filter.projectId) {
      clauses.push('s.project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.clientId) {
      clauses.push('s.client_id = ?');
      params.push(filter.clientId);
    }
    if (filter.nodeId && filter.nodeId !== 'all') {
      const target = filter.nodeId.trim();
      const localId = (filter.localNodeId ?? this.nodeId ?? '').trim();
      if (target === 'local' || (localId && target === localId)) {
        if (localId && localId !== 'local') {
          clauses.push("(s.default_node_id IS NULL OR s.default_node_id = '' OR s.default_node_id = 'local' OR s.default_node_id = ?)");
          params.push(localId);
        } else {
          clauses.push("(s.default_node_id IS NULL OR s.default_node_id = '' OR s.default_node_id = 'local')");
        }
      } else {
        clauses.push('s.default_node_id = ?');
        params.push(target);
      }
    }
    if (typeof filter.archived === 'boolean') {
      clauses.push('s.archived = ?');
      params.push(filter.archived ? 1 : 0);
    }
    if (typeof filter.pinned === 'boolean') {
      clauses.push('s.pinned = ?');
      params.push(filter.pinned ? 1 : 0);
    }
    if (filter.query && filter.query.trim()) {
      const like = `%${filter.query.trim()}%`;
      clauses.push('(s.title LIKE ? OR COALESCE(s.summary, \'\') LIKE ? OR s.tags_json LIKE ? OR s.session_id LIKE ? OR COALESCE(s.client_id, \'\') LIKE ?)');
      params.push(like, like, like, like, like);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = normalizeLimit(filter.limit, 50, 200);
    const rows = this.db
      .prepare(
        `SELECT s.*,
           (SELECT COUNT(*) FROM tasks t WHERE t.session_id = s.session_id) AS task_count,
           (SELECT MAX(t.created_at) FROM tasks t WHERE t.session_id = s.session_id) AS last_task_at,
           (SELECT t.status FROM tasks t WHERE t.session_id = s.session_id ORDER BY t.created_at DESC, t.rowid DESC LIMIT 1) AS last_task_status
         FROM sessions s ${where}
         ORDER BY s.archived ASC, s.pinned DESC, s.updated_at DESC, s.session_id DESC
         LIMIT ?`,
      )
      .all(...params, safeLimit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSessionRow(r));
  }

  public updateSession(
    sessionId: string,
    patch: {
      title?: string;
      workMode?: 'session' | 'project';
      projectId?: string | null;
      defaultNodeId?: string | null;
      tags?: string[];
      summary?: string | null;
      pinned?: boolean;
      archived?: boolean;
    },
    tenantId?: string,
  ): SessionRecord | null {
    const existing = this.getSession(sessionId, tenantId);
    if (!existing) return null;
    const sets: string[] = ['updated_at = ?'];
    const params: Array<string | number | null> = [new Date().toISOString()];
    if (typeof patch.title === 'string') {
      const cleanTitle = redactSensitiveText(patch.title.trim()).slice(0, 160);
      if (!cleanTitle) throw new Error('Session title cannot be empty');
      sets.push('title = ?');
      params.push(cleanTitle);
    }
    if (patch.workMode === 'session' || patch.workMode === 'project') {
      sets.push('work_mode = ?');
      params.push(patch.workMode);
    }
    if (patch.projectId !== undefined) {
      sets.push('project_id = ?');
      params.push(patch.projectId ? patch.projectId.trim() : null);
    }
    if (patch.defaultNodeId !== undefined) {
      sets.push('default_node_id = ?');
      params.push(patch.defaultNodeId ? patch.defaultNodeId.trim() : null);
    }
    if (Array.isArray(patch.tags)) {
      const cleanTags = Array.from(new Set(patch.tags.map((t) => String(t).trim()).filter(Boolean))).slice(0, 20);
      sets.push('tags_json = ?');
      params.push(JSON.stringify(cleanTags));
    }
    if (patch.summary !== undefined) {
      sets.push('summary = ?');
      params.push(patch.summary ? redactSensitiveText(patch.summary.trim()).slice(0, 1000) : null);
    }
    if (typeof patch.pinned === 'boolean') {
      sets.push('pinned = ?');
      params.push(patch.pinned ? 1 : 0);
    }
    if (typeof patch.archived === 'boolean') {
      sets.push('archived = ?');
      params.push(patch.archived ? 1 : 0);
    }
    params.push(sessionId);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE session_id = ?`).run(...params);
    return this.getSession(sessionId, tenantId);
  }

  public deleteSession(sessionId: string, tenantId?: string): { deleted: boolean; sessionId: string } {
    const existing = this.getSession(sessionId, tenantId);
    if (!existing) return { deleted: false, sessionId };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      // Use empty string sentinel so explicitly deleted sessions are not auto-recreated during sync.
      this.db.prepare("UPDATE tasks SET session_id = '' WHERE session_id = ?").run(sessionId);
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return { deleted: true, sessionId };
  }

  private readonly knownTablesCache = new Map<string, boolean>();

  private hasTable(name: string): boolean {
    const cached = this.knownTablesCache.get(name);
    if (cached !== undefined) return cached;
    const row = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as unknown as { name?: string } | undefined;
    const exists = Boolean(row?.name);
    this.knownTablesCache.set(name, exists);
    return exists;
  }

  public deleteSessionOwnedData(
    sessionId: string,
    mode: 'cleanup' | 'all',
    tenantId: string | undefined,
    expectedRunIds: string[],
  ): { deleted: boolean; sessionId: string; taskCount: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getSession(sessionId, tenantId);
      if (!existing) {
        this.db.exec('COMMIT');
        return { deleted: false, sessionId, taskCount: 0 };
      }
      const tasks = this.listAllTasksForSession(sessionId, tenantId);
      const currentRunIds = tasks.map((task) => task.runId).sort();
      const expected = [...expectedRunIds].sort();
      if (currentRunIds.length !== expected.length || currentRunIds.some((runId, index) => runId !== expected[index])) {
        throw new Error('session_changed');
      }
      if (tasks.some((task) => !TERMINAL_TASK_STATUSES.has(task.status) || task.approvalStatus === 'pending_approval')) {
        throw new Error('session_changed');
      }

      const hasWfRunsTable = this.hasTable('workflow_runs');
      const wfRows = hasWfRunsTable
        ? (this.db
            .prepare('SELECT run_id, status FROM workflow_runs WHERE session_id = ?')
            .all(sessionId) as unknown as Array<{ run_id: string; status: string }>)
        : [];
      if (wfRows.some((w) => w.status === 'queued' || w.status === 'running' || w.status === 'awaiting_approval')) {
        throw new Error('session_changed');
      }

      if (mode === 'all') {
        for (const wf of wfRows) {
          this.db.prepare('DELETE FROM workflow_run_events WHERE run_id = ?').run(wf.run_id);
          this.db.prepare('DELETE FROM workflow_runs WHERE run_id = ?').run(wf.run_id);
        }
        for (const runId of currentRunIds) {
          this.db.prepare('DELETE FROM agent_context_entries WHERE run_id = ?').run(runId);
          this.db.prepare("DELETE FROM metric_samples WHERE subject_kind = 'task' AND subject_id = ?").run(runId);
          this.db.prepare('DELETE FROM tasks WHERE run_id = ?').run(runId);
        }
      } else {
        this.db.prepare("UPDATE tasks SET session_id = '' WHERE session_id = ?").run(sessionId);
        if (hasWfRunsTable) {
          this.db.prepare('UPDATE workflow_runs SET session_id = NULL, chat_thread_id = NULL WHERE session_id = ?').run(sessionId);
        }
      }
      this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
      this.db.exec('COMMIT');
      return { deleted: true, sessionId, taskCount: currentRunIds.length };
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  public attachTaskToSession(runId: string, sessionId: string): void {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE tasks SET session_id = ? WHERE run_id = ?').run(sessionId, runId);
    this.db.prepare('UPDATE sessions SET updated_at = ? WHERE session_id = ?').run(now, sessionId);
  }

  private normalizeSessionSlug(raw: string, fallback: string, maxLen = 24): string {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, maxLen);
    return cleaned || fallback;
  }

  private deriveAutoSessionForTaskRow(
    row: {
      run_id: string;
      request_json: string;
      audit_context_json: string | null;
      created_at: string;
      updated_at: string;
    },
    localNodeId?: string,
  ): {
    sessionId: string;
    title: string;
    workMode: 'session' | 'project';
    projectId: string | null;
    clientId: string;
    tenantId: string | null;
    defaultNodeId: string;
    tags: string[];
    createdAt: string;
    updatedAt: string;
  } {
    let reqObj: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.request_json);
      if (parsed && typeof parsed === 'object') reqObj = parsed as Record<string, unknown>;
    } catch { /* ignore */ }
    let auditObj: Record<string, unknown> = {};
    try {
      if (row.audit_context_json) {
        const parsed = JSON.parse(row.audit_context_json);
        if (parsed && typeof parsed === 'object') auditObj = parsed as Record<string, unknown>;
      }
    } catch { /* ignore */ }

    const projectId = typeof reqObj['project'] === 'string' && reqObj['project'].trim() ? reqObj['project'].trim() : null;
    const rawTargetNode = typeof reqObj['target_node'] === 'string' ? reqObj['target_node'].trim() : '';
    const originNodeId = typeof auditObj['originNodeId'] === 'string' && auditObj['originNodeId'].trim()
      ? auditObj['originNodeId'].trim()
      : '';
    const fallbackNode = (localNodeId ?? this.nodeId ?? 'local').trim() || 'local';
    const nodeId =
      rawTargetNode && rawTargetNode !== 'local' && rawTargetNode !== 'auto'
        ? rawTargetNode
        : (originNodeId || fallbackNode);

    const initiator = typeof auditObj['initiator'] === 'string' && auditObj['initiator'].trim()
      ? auditObj['initiator'].trim()
      : '';
    const initiatorId = typeof auditObj['initiatorId'] === 'string' && auditObj['initiatorId'].trim()
      ? auditObj['initiatorId'].trim()
      : '';
    const clientId = initiatorId || initiator || 'local';
    const tenantId = typeof auditObj['tenantId'] === 'string' && auditObj['tenantId'].trim()
      ? auditObj['tenantId'].trim()
      : null;
    const tenantSuffix = tenantId
      ? '_' + createHash('sha256').update(tenantId).digest('hex').slice(0, 8)
      : '';
    const dateKey = (row.created_at || new Date().toISOString()).slice(0, 10);
    const nodeSlug = this.normalizeSessionSlug(nodeId, 'local', 18);

    if (projectId) {
      const projSlug = this.normalizeSessionSlug(projectId, 'project', 24);
      return {
        sessionId: `auto_proj_${projSlug}_${nodeSlug}${tenantSuffix}`.slice(0, 80),
        title: `Project: ${projectId}`,
        workMode: 'project',
        projectId,
        clientId,
        tenantId,
        defaultNodeId: nodeId,
        tags: ['auto', 'project', nodeId],
        createdAt: row.created_at,
        updatedAt: row.updated_at || row.created_at,
      };
    }

    const clientSlug = this.normalizeSessionSlug(clientId, 'local', 18);
    const labelMap: Record<string, string> = {
      mcp: 'MCP',
      mcp_client: 'MCP',
      remote_mcp: 'MCP',
      local_api: 'CLI',
      cli: 'CLI',
      web_api: 'Web',
      workflow: 'Workflow',
      system: 'System',
      local: 'Local',
    };
    const clientLabel = labelMap[clientId] ?? clientId;
    return {
      sessionId: `auto_day_${dateKey}_${nodeSlug}_${clientSlug}${tenantSuffix}`.slice(0, 80),
      title: `${clientLabel} · ${dateKey}`,
      workMode: 'session',
      projectId: null,
      clientId,
      tenantId,
      defaultNodeId: nodeId,
      tags: ['auto', clientId, nodeId],
      createdAt: row.created_at,
      updatedAt: row.updated_at || row.created_at,
    };
  }

  public ensureAutoSessionForTask(runId: string, localNodeId?: string): string | null {
    const row = this.db
      .prepare(
        `SELECT run_id, session_id, request_json, audit_context_json, created_at, updated_at
         FROM tasks WHERE run_id = ?`,
      )
      .get(runId) as
      | {
          run_id: string;
          session_id: string | null;
          request_json: string;
          audit_context_json: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    if (row.session_id !== null) return row.session_id || null;

    const derived = this.deriveAutoSessionForTaskRow(row, localNodeId);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO sessions (
            session_id, title, work_mode, project_id, client_id, tenant_id,
            default_node_id, tags_json, summary, pinned, archived, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
        )
        .run(
          derived.sessionId,
          derived.title,
          derived.workMode,
          derived.projectId,
          derived.clientId,
          derived.tenantId,
          derived.defaultNodeId,
          JSON.stringify(derived.tags),
          derived.createdAt,
          derived.updatedAt,
        );
      this.db
        .prepare('UPDATE tasks SET session_id = ? WHERE run_id = ? AND session_id IS NULL')
        .run(derived.sessionId, runId);
      this.db
        .prepare(
          `UPDATE sessions
           SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
           WHERE session_id = ?`,
        )
        .run(derived.updatedAt, derived.updatedAt, derived.sessionId);
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return derived.sessionId;
  }

  public syncUnlinkedTasksToSessions(localNodeId?: string, maxTasks = 500): number {
    const hasUnlinked = this.db
      .prepare('SELECT 1 FROM tasks WHERE session_id IS NULL LIMIT 1')
      .get();
    if (!hasUnlinked) return 0;

    const safeMax = Math.max(1, Math.min(2000, Math.floor(maxTasks)));
    const rows = this.db
      .prepare(
        `SELECT run_id, request_json, audit_context_json, created_at, updated_at
         FROM tasks
         WHERE session_id IS NULL
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeMax) as unknown as Array<{
        run_id: string;
        request_json: string;
        audit_context_json: string | null;
        created_at: string;
        updated_at: string;
      }>;
    if (rows.length === 0) return 0;

    const insertSession = this.db.prepare(
      `INSERT OR IGNORE INTO sessions (
        session_id, title, work_mode, project_id, client_id, tenant_id,
        default_node_id, tags_json, summary, pinned, archived, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
    );
    const linkTask = this.db.prepare(
      'UPDATE tasks SET session_id = ? WHERE run_id = ? AND session_id IS NULL',
    );
    const touchSession = this.db.prepare(
      `UPDATE sessions
       SET updated_at = CASE WHEN updated_at < ? THEN ? ELSE updated_at END
       WHERE session_id = ?`,
    );

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const derived = this.deriveAutoSessionForTaskRow(row, localNodeId);
        insertSession.run(
          derived.sessionId,
          derived.title,
          derived.workMode,
          derived.projectId,
          derived.clientId,
          derived.tenantId,
          derived.defaultNodeId,
          JSON.stringify(derived.tags),
          derived.createdAt,
          derived.updatedAt,
        );
        linkTask.run(derived.sessionId, row.run_id);
        touchSession.run(derived.updatedAt, derived.updatedAt, derived.sessionId);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    return rows.length;
  }

  public countTasksForSession(sessionId: string, tenantId?: string): number {
    const row = (
      tenantId !== undefined
        ? this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM tasks
               WHERE session_id = ?
                 AND audit_context_json IS NOT NULL
                 AND json_valid(audit_context_json)
                 AND json_extract(audit_context_json, '$.tenantId') = ?`,
            )
            .get(sessionId, tenantId)
        : this.db.prepare('SELECT COUNT(*) AS cnt FROM tasks WHERE session_id = ?').get(sessionId)
    ) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  public listTasksForSession(sessionId: string, tenantId?: string, limit = 100, offset = 0): TaskRecord[] {
    const safeLimit = normalizeLimit(limit, 100, 500);
    const safeOffset = typeof offset === 'number' && Number.isFinite(offset) && offset > 0 ? Math.floor(offset) : 0;
    const rows = (
      tenantId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM tasks
               WHERE session_id = ?
                 AND audit_context_json IS NOT NULL
                 AND json_valid(audit_context_json)
                 AND json_extract(audit_context_json, '$.tenantId') = ?
               ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?`,
            )
            .all(sessionId, tenantId, safeLimit, safeOffset)
        : this.db
            .prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?')
            .all(sessionId, safeLimit, safeOffset)
    ) as unknown as RawTaskRow[];
    return rows.map((r) => mapTaskRow(r));
  }

  public listTasksByChatThreadId(threadId: string): ChatTaskAttributionRow[] {
    const rows = this.db
      .prepare(
        `SELECT run_id, session_id, status, approval_status FROM tasks
         WHERE audit_context_json IS NOT NULL AND json_valid(audit_context_json)
           AND json_extract(audit_context_json, '$.chatThreadId') = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(threadId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      runId: String(r['run_id']),
      sessionId: typeof r['session_id'] === 'string' && r['session_id'] ? r['session_id'] : null,
      status: String(r['status']),
      approvalStatus: typeof r['approval_status'] === 'string' ? r['approval_status'] : null,
    }));
  }

  public rebindChatThreadTasks(threadId: string, sessionId: string): number {
    const res = this.db
      .prepare(
        `UPDATE tasks SET session_id = ?
         WHERE audit_context_json IS NOT NULL AND json_valid(audit_context_json)
           AND json_extract(audit_context_json, '$.chatThreadId') = ?`,
      )
      .run(sessionId, threadId);
    return Number(res.changes ?? 0);
  }

  public pruneEmptyAutoSessions(): number {
    const res = this.db
      .prepare(
        `DELETE FROM sessions WHERE session_id LIKE 'auto_%'
         AND NOT EXISTS (SELECT 1 FROM tasks WHERE tasks.session_id = sessions.session_id)`,
      )
      .run();
    return Number(res.changes ?? 0);
  }

  public listAllTasksForSession(sessionId: string, tenantId?: string): TaskRecord[] {
    const rows = (
      tenantId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM tasks
               WHERE session_id = ?
                 AND audit_context_json IS NOT NULL
                 AND json_valid(audit_context_json)
                 AND json_extract(audit_context_json, '$.tenantId') = ?
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(sessionId, tenantId)
        : this.db
            .prepare('SELECT * FROM tasks WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
            .all(sessionId)
    ) as unknown as RawTaskRow[];
    return rows.map((row) => mapTaskRow(row));
  }

  public readSessionTranscript(runId: string, createdAt?: string | null): string | null {
    try {
      const p = this.getConversationLogPathFn(runId, createdAt);
      if (!fs.existsSync(p)) return null;
      const st = fs.lstatSync(p);
      if (!st.isFile() || st.isSymbolicLink()) return null;
      const raw = fs.readFileSync(p, 'utf8').slice(0, 65536);
      return redactSensitiveText(raw);
    } catch {
      return null;
    }
  }
}
