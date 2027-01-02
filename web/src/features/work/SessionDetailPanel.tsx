import { useEffect, useState } from 'preact/hooks';
import {
  api,
  artifactDownloadUrl,
  type SessionDeletionPreviewView,
  type SessionTurnView,
  type SessionRecordView,
} from '../../lib/api';
import {
  buildSessionDispatchBody,
  buildSessionPatchBody,
  buildSessionPromoteBody,
  canConfirmSessionDeletion,
} from './work-models';
import { JsonTextViewer } from '../../components/JsonViewer';

function artifactName(a: unknown): string {
  if (typeof a === 'string') return a;
  if (a && typeof a === 'object' && 'name' in (a as Record<string, unknown>)) return String((a as Record<string, unknown>)['name'] || '');
  return '';
}

export function SessionDetailModal({
  zh,
  sessionId,
  nodes,
  onClose,
  onChanged,
  onDeleted,
}: {
  zh: boolean;
  sessionId: string;
  nodes: Array<{ id: string; title?: string }>;
  onClose: () => void;
  onChanged: () => void;
  onDeleted: (text: string) => void;
}) {
  const [session, setSession] = useState<SessionRecordView | null>(null);
  const [turns, setTurns] = useState<SessionTurnView[]>([]);
  const [totalTurns, setTotalTurns] = useState<number>(0);
  const [timelineOffset, setTimelineOffset] = useState<number>(0);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [renameDraft, setRenameDraft] = useState('');
  const [promoteOpen, setPromoteOpen] = useState(false);
  const [promoteTitle, setPromoteTitle] = useState('');
  const [roles, setRoles] = useState<string[]>(['general/tool_runner', 'coding/scout']);
  const [dispatchRole, setDispatchRole] = useState('general/tool_runner');
  const [dispatchNode, setDispatchNode] = useState('local');
  const [dispatchTask, setDispatchTask] = useState('');
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteMode, setDeleteMode] = useState<'cleanup' | 'all'>('cleanup');
  const [preview, setPreview] = useState<SessionDeletionPreviewView | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [includeLinkedChat, setIncludeLinkedChat] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  async function loadTimeline() {
    setError(null);
    try {
      const res = await api.getSessionTimeline(sessionId, { limit: 100 });
      setSession(res.session);
      const loaded = res.turns ?? [];
      setTurns(loaded);
      setTotalTurns(res.total ?? loaded.length);
      setTimelineOffset(res.offset ?? 0);
      setRenameDraft((prev) => (prev && prev !== session?.title ? prev : res.session.title));
      setDispatchNode((prev) => prev || res.session.defaultNodeId || 'local');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function loadEarlierTurns() {
    if (timelineOffset <= 0 || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const nextOffset = Math.max(0, timelineOffset - 100);
      const pageSize = timelineOffset - nextOffset;
      const res = await api.getSessionTimeline(sessionId, { limit: pageSize, offset: nextOffset });
      const older = res.turns ?? [];
      setTurns((prev) => {
        const seen = new Set(prev.map((x) => x.runId));
        return [...older.filter((x) => !seen.has(x.runId)), ...prev];
      });
      setTimelineOffset(res.offset ?? nextOffset);
      if (typeof res.total === 'number') setTotalTurns(res.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingEarlier(false);
    }
  }

  useEffect(() => {
    setSession(null);
    setTurns([]);
    setDeleteOpen(false);
    setPromoteOpen(false);
    void loadTimeline();
    void api.getRoleGroups().then((r) => {
      const flat = (r.groups ?? []).flatMap((g) => (g.roles ?? []).map((x) => x.id));
      if (flat.length) {
        setRoles(flat);
        setDispatchRole((cur) => (flat.includes(cur) ? cur : flat[0]!));
      }
    }).catch(() => {});
  }, [sessionId]);

  useEffect(() => {
    if (!deleteOpen || !session) return;
    let alive = true;
    setPreview(null);
    setPreviewError(null);
    api.getSessionDeletionPreview(session.sessionId, deleteMode)
      .then((p) => { if (alive) setPreview(p); })
      .catch((err) => { if (alive) setPreviewError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [deleteOpen, deleteMode, session?.sessionId]);

  async function runPatch(patch: Record<string, unknown>, key: string) {
    if (!session) return;
    setBusyKey(key);
    setError(null);
    try {
      await api.updateSession(session.sessionId, patch);
      await loadTimeline();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function doPromote() {
    if (!session) return;
    setBusyKey('promote');
    setError(null);
    try {
      const res = await api.promoteSession(session.sessionId, buildSessionPromoteBody(promoteTitle));
      setLocalNotice(`已升级为项目: ${res.project?.id ?? res.project?.title ?? '完成'}（会话已关联到该项目）`);
      setPromoteOpen(false);
      await loadTimeline();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  async function doDispatch() {
    if (!session) return;
    const built = buildSessionDispatchBody({ role: dispatchRole, task: dispatchTask, targetNode: dispatchNode });
    if (!built.ok) {
      setError(built.error);
      return;
    }
    setBusyKey('dispatch');
    setError(null);
    try {
      const res = await api.dispatchInSession(session.sessionId, built.body);
      setLocalNotice(`已在会话内派发任务：${res.task?.run_id ?? '已提交'}`);
      setDispatchTask('');
      await loadTimeline();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  function openDelete(mode: 'cleanup' | 'all') {
    setDeleteMode(mode);
    setIncludeLinkedChat(false);
    setDeleteOpen(true);
    setError(null);
    setLocalNotice(null);
  }

  async function confirmDelete() {
    if (!session) return;
    const check = canConfirmSessionDeletion(preview, deleteMode);
    if (!check.ok) return;
    setBusyKey('delete');
    setError(null);
    try {
      const out = await api.deleteSessionData(session.sessionId, deleteMode, includeLinkedChat);
      onDeleted(
        `已删除会话（模式 ${deleteMode}）：隔离文件 ${out.quarantinedFileCount ?? 0} 个，隔离字节 ${out.quarantinedBytes ?? 0} B，隔离任务 ${out.quarantineJobId ?? '无'}，处理任务记录 ${out.taskCount ?? 0} 条${out.linked_chat_deleted ? '，已同步删除左侧栏关联聊天记录' : ''}`,
      );
      onChanged();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyKey(null);
    }
  }

  const confirmCheck = canConfirmSessionDeletion(preview, deleteMode);

  return (
    <div class="kdk-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div class="kdk-modal-card" data-session-detail-modal data-session-id={session?.sessionId ?? sessionId} style={{ maxWidth: '980px', width: '95vw', maxHeight: '90vh', overflowY: 'auto', background: 'var(--bg-surface)' }}>
        <div class="inline-card-head">
          <div>
            <strong>{session ? `${session.pinned ? '★ ' : ''}${session.title}` : (zh ? '会话详情' : 'Session Detail')}</strong>
            {session && (
              <div class="mono" style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
                {session.sessionId} · mode={session.workMode}{session.projectId ? ` · project=${session.projectId}` : ''} · node={session.defaultNodeId || 'local'}
              </div>
            )}
          </div>
          <button type="button" class="pill-btn" data-close-session-modal onClick={onClose}>✕</button>
        </div>

        {error && <div class="status-chip err" data-session-error style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>{error}</div>}
        {localNotice && <div class="status-chip ok" style={{ display: 'block', marginTop: '10px' }}>{localNotice}</div>}

        {session && (
          <div class="field-stack" style={{ marginTop: '12px', gap: '12px' }}>
            <div class="inline-card" data-session-actions>
              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', alignItems: 'center' }}>
                <input class="field-input" style={{ maxWidth: '260px' }} data-field="session-rename" value={renameDraft} onInput={(e) => setRenameDraft((e.currentTarget as HTMLInputElement).value)} />
                <button type="button" class="pill-btn" data-session-rename-btn disabled={busyKey !== null} onClick={() => void runPatch(buildSessionPatchBody({ title: renameDraft }), 'rename')}>改名</button>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void runPatch({ pinned: !session.pinned }, 'pin')}>
                  {session.pinned ? '取消置顶' : '置顶'}
                </button>
                <button type="button" class="pill-btn" disabled={busyKey !== null} onClick={() => void runPatch({ archived: !session.archived }, 'archive')}>
                  {session.archived ? '取消归档' : '归档'}
                </button>
                {session.workMode !== 'project' && (
                  <button type="button" class="pill-btn primary" data-promote-open onClick={() => { setPromoteOpen(!promoteOpen); setPromoteTitle(session.title); }}>
                    升级为项目 (Promote)
                  </button>
                )}
              </div>
              {promoteOpen && (
                <div style={{ display: 'flex', gap: '6px', marginTop: '8px', flexWrap: 'wrap' }} data-promote-row>
                  <input class="field-input" value={promoteTitle} onInput={(e) => setPromoteTitle((e.currentTarget as HTMLInputElement).value)} placeholder="项目标题" />
                  <button type="button" class="pill-btn primary" disabled={busyKey === 'promote'} onClick={() => void doPromote()}>确认升级</button>
                  <button type="button" class="pill-btn" onClick={() => setPromoteOpen(false)}>取消</button>
                </div>
              )}
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '6px' }}>
                提示：升级为项目会把会话转换为可持续使用的项目工作区上下文（返回项目 ID，任务自动继承项目 workspace）。
              </div>
            </div>

            <div class="inline-card" data-session-dispatch>
              <strong style={{ fontSize: '13px' }}>{zh ? '在会话中继续派发任务' : 'Dispatch Follow-up in Session'}</strong>
              <div class="agent-form-grid" style={{ marginTop: '8px' }}>
                <label class="field-group">
                  <span class="field-label">执行角色</span>
                  <select class="field-select" data-field="sd-role" value={dispatchRole} onChange={(e) => setDispatchRole((e.currentTarget as HTMLSelectElement).value)}>
                    {roles.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                </label>
                <label class="field-group">
                  <span class="field-label">目标算力节点</span>
                  <input class="field-input mono" list="sd-node-options" data-field="sd-node" value={dispatchNode} onInput={(e) => setDispatchNode((e.currentTarget as HTMLInputElement).value)} placeholder="local / auto / node_id" />
                  <datalist id="sd-node-options">
                    <option value="local">local</option>
                    <option value="auto">auto</option>
                    {nodes.map((n) => <option key={n.id} value={n.id}>{n.title || n.id}</option>)}
                  </datalist>
                </label>
              </div>
              <label class="field-group" style={{ marginTop: '8px' }}>
                <span class="field-label">续跑任务指令</span>
                <textarea class="field-textarea" rows={3} data-field="sd-task" value={dispatchTask} onInput={(e) => setDispatchTask((e.currentTarget as HTMLTextAreaElement).value)} />
              </label>
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: '8px' }}>
                <button type="button" class="pill-btn primary" data-sd-submit disabled={busyKey === 'dispatch'} onClick={() => void doDispatch()}>
                  {busyKey === 'dispatch' ? '派发中…' : '会话内派发'}
                </button>
              </div>
            </div>

            <div class="inline-card" data-session-delete-panel>
              <strong style={{ fontSize: '13px', color: 'var(--err)' }}>删除会话与文件（先看服务端预览，默认安全模式）</strong>
              <div style={{ display: 'flex', gap: '8px', marginTop: '8px', flexWrap: 'wrap' }}>
                <button type="button" class="pill-btn" data-open-delete-cleanup onClick={() => openDelete('cleanup')}>删除并清理文件 (cleanup)</button>
                <button type="button" class="pill-btn" style={{ color: 'var(--err)' }} data-open-delete-all onClick={() => openDelete('all')}>永久删除全部数据 (all)</button>
              </div>

              {deleteOpen && (
                <div data-session-delete-confirm style={{ marginTop: '10px', padding: '10px', border: '1px solid var(--border-default)', borderRadius: '8px' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '12.5px' }}>
                    <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start' }}>
                      <input type="radio" name={`del-mode-${session.sessionId}`} checked={deleteMode === 'cleanup'} onChange={() => setDeleteMode('cleanup')} />
                      <span><strong>cleanup（默认安全）</strong>：会话文件移入隔离区（可按隔离任务恢复），保留任务审计记录，仅删除会话归属关系。</span>
                    </label>
                    <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start' }}>
                      <input type="radio" name={`del-mode-${session.sessionId}`} checked={deleteMode === 'all'} onChange={() => setDeleteMode('all')} />
                      <span><strong style={{ color: 'var(--err)' }}>all（永久删除）</strong>：文件移入隔离区的同时，彻底删除关联任务记录、指标与上下文数据，不可恢复。</span>
                    </label>
                  </div>

                  {previewError && <div class="status-chip err" style={{ display: 'block', marginTop: '8px' }}>{previewError}</div>}
                  {!preview && !previewError && <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-muted)' }}>正在获取服务端删除预览 (mode={deleteMode})…</div>}
                  {preview && (
                    <div data-delete-preview-summary style={{ marginTop: '8px', fontSize: '12px' }}>
                      预览：任务 {preview.taskCount} 个 · 文件 {preview.fileCount} 个 · 总大小 {(preview.totalBytes / 1024).toFixed(1)} KB · 跳过共享产物 {preview.skippedSharedAssets?.length ?? 0} 项 · deletable={String(preview.deletable)}
                      {preview.blockers.length > 0 && (
                        <div class="status-chip err" data-delete-blockers style={{ display: 'block', marginTop: '6px' }}>
                          阻塞项不可删除：{preview.blockers.map((b) => `${b.code}${b.runId ? `(${b.runId})` : ''}`).join('、')}
                        </div>
                      )}
                    </div>
                  )}

                  {preview?.linked_chat_thread_id && (
                    <label data-include-linked-chat-row style={{ display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px', fontSize: '12.5px' }}>
                      <input
                        type="checkbox"
                        data-include-linked-chat
                        checked={includeLinkedChat}
                        onChange={(e) => setIncludeLinkedChat((e.currentTarget as HTMLInputElement).checked)}
                      />
                      <span>同时删除左侧栏关联的聊天记录（{preview.linked_chat_thread_id}）</span>
                    </label>
                  )}

                  {deleteMode === 'all' && (
                    <div data-all-delete-warning class="status-chip err" style={{ display: 'block', marginTop: '8px', whiteSpace: 'normal' }}>
                      永久删除不可恢复：点击确认后将删除任务记录、指标与上下文，文件移入隔离区。
                    </div>
                  )}

                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '10px', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>{!confirmCheck.ok ? confirmCheck.reason : '已满足确认条件'}</span>
                    <div style={{ display: 'flex', gap: '6px' }}>
                      <button type="button" class="pill-btn" onClick={() => { setDeleteOpen(false); setPreview(null); }}>取消删除</button>
                      <button
                        type="button"
                        class="pill-btn"
                        data-confirm-session-delete
                        style={{ background: 'var(--err)', color: '#fff' }}
                        disabled={!confirmCheck.ok || busyKey !== null}
                        onClick={() => void confirmDelete()}
                      >
                        {busyKey === 'delete' ? '删除中…' : (deleteMode === 'all' ? '确认永久删除' : '确认清理删除')}
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div class="field-stack" data-session-timeline style={{ gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
                <strong style={{ fontSize: '13.5px' }}>
                  会话时间线 ({totalTurns > turns.length ? `${turns.length} / ${totalTurns}` : turns.length} turns)
                </strong>
                {timelineOffset > 0 && (
                  <button
                    type="button"
                    class="pill-btn"
                    disabled={loadingEarlier}
                    onClick={() => void loadEarlierTurns()}
                    style={{ fontSize: '11.5px' }}
                  >
                    {loadingEarlier ? '加载中…' : `加载更早轮次 (${timelineOffset})`}
                  </button>
                )}
              </div>
              {turns.length === 0 && <div style={{ fontSize: '12px', color: 'var(--text-muted)' }}>该会话暂无关联任务轮次。</div>}
              {turns.map((t) => (
                <div key={t.runId} class="inline-card" data-session-turn={t.runId}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <span class="mono" style={{ fontSize: '12px' }}>{t.role} · {t.runId}</span>
                    <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
                      <span style={{ fontSize: '11px', color: 'var(--text-muted)' }}>{t.createdAt}</span>
                      <span class={`status-chip ${t.status === 'succeeded' ? 'ok' : t.status === 'failed' || t.status === 'timed_out' ? 'err' : 'warn'}`}>{t.status}</span>
                    </div>
                  </div>
                  <div style={{ fontSize: '12.5px', marginTop: '6px', whiteSpace: 'pre-wrap' }}>{t.task}</div>
                  {(t.artifacts ?? []).length > 0 && (
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '6px' }}>
                      {(t.artifacts ?? []).map((a) => {
                        const name = artifactName(a);
                        return name ? (
                          <a key={name} class="pill-btn" href={artifactDownloadUrl(t.runId, name)} target="_blank" rel="noreferrer" style={{ fontSize: '11px' }}>📎 {name}</a>
                        ) : null;
                      })}
                    </div>
                  )}
                  <details style={{ marginTop: '6px' }}>
                    <summary style={{ cursor: 'pointer', fontSize: '12px', color: 'var(--accent)' }}>View sanitized transcript (Markdown)</summary>
                    <JsonTextViewer text={t.transcript || '（无脱敏记录）'} zh={zh} maxHeight={300} />
                  </details>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
