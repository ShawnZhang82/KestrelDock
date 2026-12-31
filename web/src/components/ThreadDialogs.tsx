import type {
  ChatThreadDeletionPreviewView,
  ChatThreadSummary,
  ProjectSummary,
} from '../lib/api';
import { canConfirmChatThreadDeletion, type ChatThreadDeleteMode } from '../lib/chat-thread-menu';
import type { Lang } from '../lib/i18n';

export interface DeleteThreadModalProps {
  lang: Lang;
  target: ChatThreadSummary;
  deleteMode: ChatThreadDeleteMode;
  deletePreview: ChatThreadDeletionPreviewView | null;
  deletePreviewLoading: boolean;
  deleteError: string | null;
  busy: boolean;
  onSelectMode: (mode: ChatThreadDeleteMode) => void;
  onCancelBackground: () => void;
  onConfirm: () => void;
  onClose: () => void;
}

export function DeleteThreadModal({
  lang,
  target,
  deleteMode,
  deletePreview,
  deletePreviewLoading,
  deleteError,
  busy,
  onSelectMode,
  onCancelBackground,
  onConfirm,
  onClose,
}: DeleteThreadModalProps) {
  return (
    <div
      class="kdk-modal-backdrop"
      data-delete-thread-modal={target.threadId}
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div class="kdk-modal-card" role="dialog" aria-modal="true" style={{ inlineSize: 'min(500px, 94vw)' }}>
        <h3 style={{ margin: '0 0 10px', fontSize: '15px' }}>{lang === 'zh' ? '删除对话与数据' : 'Delete conversation & data'}</h3>
        <p style={{ margin: '0 0 10px', fontSize: '13px', color: 'var(--text-secondary)' }}>
          {target.title ?? target.threadId}
        </p>

        {deletePreview && (
          <div style={{ fontSize: '12px', color: 'var(--text-muted)', marginBottom: '8px' }}>
            {lang === 'zh' ? '可归属本对话的执行任务数' : 'Attributable tasks'}：{deletePreview.attributable_task_count}
            {deletePreview.bound ? (lang === 'zh' ? ' · 已绑定专属执行会话' : ' · Bound session') : ''}
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', fontSize: '12.5px' }}>
          <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="radio" name="chat-del-mode" data-delete-mode-option="chat_only" checked={deleteMode === 'chat_only'} onChange={() => onSelectMode('chat_only')} />
            <span>
              <strong>{lang === 'zh' ? '仅删除聊天记录（默认）' : 'Delete chat messages only (default)'}</strong>
              <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '保留执行会话、任务审计记录和本地文件；会自动停止仍在运行的子代理任务并防止后台回复重新写入。' : 'Keeps task runs and files; stops running subagents and prevents late replies.'}</div>
            </span>
          </label>

          <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="radio" name="chat-del-mode" data-delete-mode-option="cleanup" disabled={(deletePreview?.blockers?.length ?? 0) > 0} checked={deleteMode === 'cleanup'} onChange={() => onSelectMode('cleanup')} />
            <span>
              <strong>{lang === 'zh' ? '删除聊天并清理运行产物（安全隔离）' : 'Delete chat & quarantine run files'}</strong>
              <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '运行文件移入隔离区（可恢复），删除绑定会话并保留任务审计记录；绝不触碰其它聊天的任务。' : 'Run files quarantined (recoverable); task audit rows kept.'}</div>
            </span>
          </label>

          <label style={{ display: 'flex', gap: '8px', alignItems: 'flex-start', cursor: 'pointer' }}>
            <input type="radio" name="chat-del-mode" data-delete-mode-option="all" disabled={(deletePreview?.blockers?.length ?? 0) > 0} checked={deleteMode === 'all'} onChange={() => onSelectMode('all')} />
            <span>
              <strong style={{ color: 'var(--err)' }}>{lang === 'zh' ? '永久删除聊天与全部运行数据（不可恢复）' : 'Permanently delete all data'}</strong>
              <div style={{ fontSize: '11.5px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '在清理文件同时物理删除关联任务记录、指标与上下文数据。' : 'Permanently removes task rows, metrics, and context data.'}</div>
            </span>
          </label>
        </div>

        {deletePreviewLoading && <div style={{ marginTop: '8px', fontSize: '12px', color: 'var(--text-muted)' }}>{lang === 'zh' ? '正在读取删除预览…' : 'Loading preview…'}</div>}

        {(deletePreview?.blockers?.length ?? 0) > 0 && (
          <div data-chat-delete-blockers class="status-chip warn" style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>
            <div>{lang === 'zh' ? `检测到 ${deletePreview!.blockers.length} 个运行中/待审批任务，清理产物前需先处理（仍可直接选「仅删除聊天记录」）：` : 'Active tasks block file cleanup (chat-only delete is still available).'}</div>
            <button type="button" class="pill-btn" data-cancel-bg-tasks style={{ marginTop: '6px' }} disabled={busy} onClick={onCancelBackground}>
              {lang === 'zh' ? '先取消后台任务并刷新预览' : 'Cancel background tasks & refresh'}
            </button>
          </div>
        )}

        {deleteMode === 'all' && (
          <div data-chat-all-warning class="status-chip err" style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>
            {lang === 'zh' ? '此操作不可恢复：将永久删除关联任务记录、指标与上下文数据并移除聊天记录（文件移入隔离区）。' : 'Irreversible: removes task rows, metrics, context and chat records.'}
          </div>
        )}

        {deleteError && <div data-chat-delete-error class="status-chip err" style={{ display: 'block', marginTop: '10px', whiteSpace: 'normal' }}>{deleteError}</div>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
          <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
          <button
            type="button"
            class="pill-btn"
            data-delete-thread-confirm
            disabled={!canConfirmChatThreadDeletion({ mode: deleteMode, preview: deletePreview, previewLoading: deletePreviewLoading, busy })}
            style={{ background: '#dc2626', color: '#fff', borderColor: '#dc2626' }}
            onClick={onConfirm}
          >
            {busy ? (lang === 'zh' ? '处理中…' : 'Working…') : (deleteMode === 'chat_only' ? (lang === 'zh' ? '删除聊天记录' : 'Delete chat') : (deleteMode === 'cleanup' ? (lang === 'zh' ? '清理并删除' : 'Clean & delete') : (lang === 'zh' ? '永久删除' : 'Delete permanently')))}
          </button>
        </div>
      </div>
    </div>
  );
}

export interface ThreadProjectDialogProps {
  lang: Lang;
  mode: 'link' | 'convert';
  projects: ProjectSummary[];
  selectedId: string;
  name: string;
  path: string;
  error: string | null;
  busy: boolean;
  onChangeSelectedId: (id: string) => void;
  onChangeName: (name: string) => void;
  onChangePath: (path: string) => void;
  onConfirm: () => void;
  onClose: () => void;
}

export function ThreadProjectDialog({
  lang,
  mode,
  projects,
  selectedId,
  name,
  path,
  error,
  busy,
  onChangeSelectedId,
  onChangeName,
  onChangePath,
  onConfirm,
  onClose,
}: ThreadProjectDialogProps) {
  const activeProjects = projects.filter((p) => !(p as { archived?: boolean }).archived);
  return (
    <div
      class="kdk-modal-backdrop"
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}
    >
      <div class="kdk-modal-card" role="dialog" aria-modal="true" data-project-modal={mode} style={{ inlineSize: 'min(460px, 94vw)' }}>
        <h3 style={{ margin: '0 0 12px', fontSize: '15px' }}>
          {mode === 'link'
            ? (lang === 'zh' ? '关联到已有项目' : 'Move to project')
            : (lang === 'zh' ? '将会话转为新项目' : 'Convert to new project')}
        </h3>

        {mode === 'link' ? (
          activeProjects.length > 0 ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <label class="field-label">{lang === 'zh' ? '选择项目' : 'Select project'}</label>
              <select
                class="field-input"
                data-project-link-select
                value={selectedId}
                onChange={(e) => onChangeSelectedId((e.currentTarget as HTMLSelectElement).value)}
              >
                {activeProjects.map((p) => (
                  <option key={p.id} value={p.id}>{p.title || p.name || p.id}</option>
                ))}
              </select>
              <div style={{ fontSize: '11.5px', color: 'var(--text-muted)', marginTop: '4px' }}>
                {lang === 'zh' ? '关联后在该会话发送消息且未手动指定工作区时，会默认使用项目目录。' : 'New messages in this thread default to the project workspace unless overridden.'}
              </div>
            </div>
          ) : (
            <div style={{ fontSize: '13px', color: 'var(--text-secondary)' }}>{lang === 'zh' ? '暂无可用项目，请先选择「转为新项目」。' : 'No projects yet; convert to a new project instead.'}</div>
          )
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label class="field-label">{lang === 'zh' ? '项目名称' : 'Project name'}</label>
              <input class="field-input" data-convert-name type="text" value={name} onInput={(e) => onChangeName((e.currentTarget as HTMLInputElement).value)} />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
              <label class="field-label">{lang === 'zh' ? '项目目录（须已存在且在允许工作区范围内）' : 'Project directory'}</label>
              <input class="field-input mono" data-convert-path type="text" value={path} onInput={(e) => onChangePath((e.currentTarget as HTMLInputElement).value)} placeholder="/path/to/project" />
            </div>
            <div style={{ fontSize: '11.5px', color: 'var(--text-muted)' }}>
              {lang === 'zh' ? '将挂载该目录为一个新的 KestrelDock 项目，并把当前会话关联到该项目。' : 'Attaches this directory as a KestrelDock project and links the conversation to it.'}
            </div>
          </div>
        )}

        {error && (
          <div data-project-error style={{ marginTop: '10px', fontSize: '12px', color: 'var(--err)' }}>{error}</div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '16px' }}>
          <button type="button" class="pill-btn" disabled={busy} onClick={onClose}>
            {lang === 'zh' ? '取消' : 'Cancel'}
          </button>
          <button type="button" class="pill-btn primary" data-project-confirm disabled={busy} onClick={onConfirm}>
            {busy ? (lang === 'zh' ? '处理中…' : 'Working…') : (lang === 'zh' ? '确定' : 'Confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
