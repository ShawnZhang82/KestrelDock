import type { ProjectSummary, TaskSummary } from '../../lib/api';

export const TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'cancelled', 'timed_out'];
export const TASK_STATUS_FILTER_OPTIONS = [
  '',
  'running',
  'queued',
  'retry_wait',
  'succeeded',
  'failed',
  'cancelled',
  'timed_out',
];

type Result<T> = { ok: true } & T | { ok: false; error: string };

function queryString(pairs: Array<[string, string]>): string {
  return pairs.length ? '?' + pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&') : '';
}

export function isTaskCancellable(status: string): boolean {
  return !TERMINAL_TASK_STATUSES.includes(status);
}

export function filterTasksClientSide(
  tasks: TaskSummary[],
  f: { role?: string; status?: string; query?: string; timeWindowMs?: number; nowMs?: number },
): TaskSummary[] {
  const role = (f.role ?? '').trim();
  const status = (f.status ?? '').trim();
  const q = (f.query ?? '').trim().toLowerCase();
  const win = typeof f.timeWindowMs === 'number' && f.timeWindowMs > 0 ? f.timeWindowMs : null;
  const nowMs = f.nowMs ?? Date.now();
  return tasks.filter((t) => {
    if (role && t.role !== role && t.role.split('/').pop() !== role) return false;
    if (status && t.status !== status) return false;
    if (win) {
      const ts = t.created_at ? Date.parse(t.created_at) : NaN;
      if (Number.isFinite(ts) && ts < nowMs - win) return false;
    }
    if (q) {
      const hay = `${t.run_id} ${t.role} ${t.summary ?? ''} ${t.agent_id ?? ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function summarizeTaskLine(t: TaskSummary): string {
  if (typeof t.summary === 'string' && t.summary.trim()) return t.summary;
  if (t.error && (t.error.code || t.error.message)) {
    return `${t.error.code || 'error'}: ${t.error.message || ''}`;
  }
  return '进行中 / In progress';
}

export function extractTaskDiffPreview(res: Record<string, unknown>): {
  approvalStatus: string;
  changedFiles: string[];
  patchText: string;
  reviewRunId: string | null;
} {
  const rawPatch = res['patch_diff'] ?? res['diff'] ?? res['patch'];
  const changedRaw = res['changed_files'];
  return {
    approvalStatus: typeof res['approval_status'] === 'string' ? res['approval_status'] : '',
    changedFiles: Array.isArray(changedRaw) ? changedRaw.map(String) : [],
    patchText: typeof rawPatch === 'string' ? rawPatch : '',
    reviewRunId: typeof res['review_run_id'] === 'string' && res['review_run_id'].trim() ? res['review_run_id'] : null,
  };
}

export function buildTaskApproveRejectBody(note: string, action: 'approve' | 'reject'): { note: string } {
  const trimmed = note.trim();
  return {
    note: trimmed || (action === 'approve' ? 'Approved via KestrelDock Web Dashboard' : 'Rejected via KestrelDock Web Dashboard'),
  };
}

export function buildQuickDispatchBody(f: {
  role: string;
  task: string;
  targetNode?: string;
  projectId?: string;
  workspace?: string;
  pathsText?: string;
}): Result<{ body: Record<string, unknown> }> {
  const role = f.role.trim();
  const task = f.task.trim();
  if (!role) return { ok: false, error: '请选择执行角色 (role)' };
  if (!task) return { ok: false, error: '请填写任务指令 (task)' };
  const body: Record<string, unknown> = {
    role,
    task,
    target_node: (f.targetNode || 'local').trim() || 'local',
    wait_seconds: 2,
  };
  if (f.projectId?.trim()) body['project'] = f.projectId.trim();
  const workspace = f.workspace?.trim() || '';
  const paths = (f.pathsText ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (workspace || paths.length) {
    body['inputs'] = {
      ...(workspace ? { workspace } : {}),
      ...(paths.length ? { paths } : {}),
    };
  }
  return { ok: true, body };
}

export type SessionFilterMode = 'active' | 'pinned' | 'session' | 'project' | 'archived';

export function buildSessionsQuery(f: {
  nodeScope?: string;
  filterMode: SessionFilterMode;
  query?: string;
  limit?: number;
}): Result<{ query: string }> {
  const nodeScope = (f.nodeScope || 'local').trim() || 'local';
  const pairs: Array<[string, string]> = [
    ['node_id', nodeScope],
    ['archived', f.filterMode === 'archived' ? 'true' : 'false'],
  ];
  if (f.filterMode === 'pinned') pairs.push(['pinned', 'true']);
  if (f.filterMode === 'session' || f.filterMode === 'project') pairs.push(['work_mode', f.filterMode]);
  const q = (f.query ?? '').trim();
  if (q) pairs.push(['q', q]);
  if (f.limit !== undefined) {
    if (!Number.isInteger(f.limit) || f.limit < 1 || f.limit > 200) return { ok: false, error: 'limit 需为 1–200 整数' };
    pairs.push(['limit', String(f.limit)]);
  }
  return { ok: true, query: queryString(pairs) };
}

export function buildSessionCreateBody(f: {
  title: string;
  workMode: 'session' | 'project';
  clientId?: string;
  defaultNodeId?: string;
  projectId?: string;
}): Result<{ body: Record<string, unknown> }> {
  const title = f.title.trim();
  if (!title) return { ok: false, error: '会话标题不能为空' };
  const body: Record<string, unknown> = {
    title,
    work_mode: f.workMode === 'project' ? 'project' : 'session',
    client_id: f.clientId?.trim() || 'web',
  };
  if (f.defaultNodeId?.trim()) body['default_node_id'] = f.defaultNodeId.trim();
  if (f.projectId?.trim()) body['project_id'] = f.projectId.trim();
  return { ok: true, body };
}

export function buildSessionPatchBody(patch: {
  title?: string;
  pinned?: boolean;
  archived?: boolean;
  defaultNodeId?: string | null;
  summary?: string | null;
}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (patch.pinned !== undefined) out['pinned'] = patch.pinned;
  if (patch.archived !== undefined) out['archived'] = patch.archived;
  if (patch.title !== undefined && patch.title.trim()) out['title'] = patch.title.trim();
  if (patch.defaultNodeId !== undefined) out['default_node_id'] = patch.defaultNodeId;
  if (patch.summary !== undefined) out['summary'] = patch.summary;
  return out;
}

export function buildSessionDispatchBody(f: {
  role: string;
  task: string;
  targetNode?: string;
}): Result<{ body: { role: string; task: string; target_node: string } }> {
  const role = f.role.trim();
  const task = f.task.trim();
  if (!role) return { ok: false, error: '请选择执行角色' };
  if (!task) return { ok: false, error: '请填写续跑任务指令' };
  return { ok: true, body: { role, task, target_node: f.targetNode?.trim() || 'local' } };
}

export function buildSessionPromoteBody(title: string): { title?: string } {
  const t = title.trim();
  return t ? { title: t } : {};
}

export function sessionDeletionPreviewPath(sessionId: string, mode: 'cleanup' | 'all'): string {
  const m = mode === 'all' ? 'all' : 'cleanup';
  return `/api/sessions/${encodeURIComponent(sessionId)}/deletion-preview?mode=${m}`;
}

export function sessionDeletePath(sessionId: string, mode: string): string {
  if (mode !== 'cleanup' && mode !== 'all') throw new Error('Invalid deletion mode');
  return `/api/sessions/${encodeURIComponent(sessionId)}?mode=${mode}`;
}

export function canConfirmSessionDeletion(
  preview: { deletable: boolean; blockers: unknown[] } | null,
  mode: 'cleanup' | 'all',
  typedTitle: string,
  sessionTitle: string,
): { ok: boolean; reason: string | null } {
  if (!preview) return { ok: false, reason: '预览加载中或不可用' };
  if (!preview.deletable || preview.blockers.length > 0) {
    return { ok: false, reason: '存在活跃任务/待审批/远端节点阻塞，暂不可删除' };
  }
  if (mode === 'all' && !(sessionTitle.trim().length > 0 && typedTitle.trim() === sessionTitle.trim())) {
    return { ok: false, reason: '永久删除需输入完整会话标题确认' };
  }
  return { ok: true, reason: null };
}

export function buildProjectSaveBody(f: {
  action: 'create' | 'attach';
  id?: string;
  title?: string;
  path?: string;
  description?: string;
  nodeId?: string;
  gitInit?: boolean;
}): Result<{ body: Record<string, unknown> }> {
  const body: Record<string, unknown> = {
    action: f.action === 'attach' ? 'attach' : 'create',
    description: (f.description ?? '').trim(),
  };
  const path = (f.path ?? '').trim();
  const title = (f.title ?? '').trim();
  if (f.action === 'attach' && !path) return { ok: false, error: '关联目录必须填写目录路径 (path)' };
  if (f.action === 'create' && !title && !path) return { ok: false, error: '新建项目请至少填写标题或目录路径' };
  if (f.id?.trim()) body['id'] = f.id.trim();
  if (title) body['title'] = title;
  if (path) body['path'] = path;
  if (f.nodeId?.trim()) body['node_id'] = f.nodeId.trim();
  if (f.action === 'create') body['git_init'] = Boolean(f.gitInit);
  return { ok: true, body };
}

export function buildProjectPatchBody(f: {
  title: string;
  description: string;
  archived?: boolean;
}): Result<{ body: Record<string, unknown> }> {
  if (!f.title.trim()) return { ok: false, error: '项目标题不能为空' };
  return {
    ok: true,
    body: {
      title: f.title.trim(),
      description: f.description.trim(),
      ...(f.archived !== undefined ? { archived: f.archived } : {}),
    },
  };
}

export function canDeleteProjectFiles(
  p: Pick<ProjectSummary, 'mode' | 'node_id'>,
  localNodeId?: string,
): boolean {
  if (p.mode !== 'managed') return false;
  if (!p.node_id || p.node_id === 'local') return true;
  return localNodeId ? p.node_id === localNodeId : true;
}

export function paginateItems<T>(
  items: T[],
  page: number,
  pageSize: number,
  defaultPageSize = 20,
): { rows: T[]; page: number; pageSize: number; total: number; totalPages: number } {
  const size = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : defaultPageSize;
  const total = items.length;
  const totalPages = Math.max(1, Math.ceil(total / size));
  const safePage = Number.isFinite(page) ? Math.min(totalPages, Math.max(1, Math.round(page))) : 1;
  return {
    rows: items.slice((safePage - 1) * size, (safePage - 1) * size + size),
    page: safePage,
    pageSize: size,
    total,
    totalPages,
  };
}
