import { useCallback, useState } from 'preact/hooks';
import {
  api,
  type ChatMessageItem,
  type ChatThreadDeletionPreviewView,
  type ChatThreadSummary,
  type ProjectSummary,
  type SubagentProposalView,
} from '../lib/api';
import type { ChatThreadDeleteMode, ThreadMenuAction } from '../lib/chat-thread-menu';
import type { Lang } from '../lib/i18n';

export interface UseThreadDialogsParams {
  lang: Lang;
  projects: ProjectSummary[];
  setProjects: (next: ProjectSummary[]) => void;
  activeThreadId: string | null;
  setActiveThreadId: (next: string | null) => void;
  setMessages: (next: ChatMessageItem[]) => void;
  setHasEarlierMessages: (next: boolean) => void;
  setNextBeforeId: (next: number | null) => void;
  setSubagentProposals: (next: SubagentProposalView[]) => void;
  setSendError: (err: string | null) => void;
  refreshThreadLists: () => Promise<void>;
}

/**
 * Manages thread context menu actions, deletion preview/blocker cancellation/execution,
 * and link-to-project / convert-to-project dialogs.
 */
export function useThreadDialogs({
  lang,
  projects,
  setProjects,
  activeThreadId,
  setActiveThreadId,
  setMessages,
  setHasEarlierMessages,
  setNextBeforeId,
  setSubagentProposals,
  setSendError,
  refreshThreadLists,
}: UseThreadDialogsParams) {
  const [deleteThreadTarget, setDeleteThreadTarget] = useState<ChatThreadSummary | null>(null);
  const [deleteMode, setDeleteMode] = useState<ChatThreadDeleteMode>('chat_only');
  const [deletePreview, setDeletePreview] = useState<ChatThreadDeletionPreviewView | null>(null);
  const [deletePreviewLoading, setDeletePreviewLoading] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [threadActionBusy, setThreadActionBusy] = useState(false);

  const [projectDialog, setProjectDialog] = useState<{ mode: 'link' | 'convert'; thread: ChatThreadSummary } | null>(null);
  const [projDlgSelectedId, setProjDlgSelectedId] = useState('');
  const [projDlgName, setProjDlgName] = useState('');
  const [projDlgPath, setProjDlgPath] = useState('');
  const [projDlgError, setProjDlgError] = useState<string | null>(null);

  const loadDeletePreview = useCallback(async (threadId: string) => {
    setDeletePreviewLoading(true);
    try {
      const p = await api.getChatThreadDeletionPreview(threadId, 'cleanup');
      setDeletePreview(p);
      setDeleteError(null);
    } catch (err) {
      setDeletePreview(null);
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletePreviewLoading(false);
    }
  }, []);

  const openDeleteDialog = useCallback((th: ChatThreadSummary) => {
    setDeleteMode('chat_only');
    setDeleteError(null);
    setDeletePreview(null);
    setDeleteThreadTarget(th);
    void loadDeletePreview(th.threadId);
  }, [loadDeletePreview]);

  const handleThreadMenuAction = useCallback(async (th: ChatThreadSummary, action: ThreadMenuAction, title?: string) => {
    try {
      if (action === 'rename') {
        if (!title?.trim()) return;
        await api.updateChatThread(th.threadId, { title: title.trim() });
        await refreshThreadLists();
        return;
      }
      if (action === 'archive' || action === 'unarchive') {
        await api.updateChatThread(th.threadId, { archived: action === 'archive' });
        await refreshThreadLists();
        return;
      }
      if (action === 'unlink_project') {
        await api.updateChatThread(th.threadId, { project_id: null });
        await refreshThreadLists();
        return;
      }
      if (action === 'link_project' || action === 'convert_project') {
        const nonArchivedProjects = projects.filter((p) => !(p as { archived?: boolean }).archived);
        const linked = th.projectId ? nonArchivedProjects.find((p) => p.id === th.projectId) : undefined;
        setProjDlgSelectedId(linked?.id ?? th.projectId ?? nonArchivedProjects[0]?.id ?? '');
        setProjDlgName((th.title ?? '').slice(0, 60));
        setProjDlgPath(th.lastWorkspace || linked?.root_path || nonArchivedProjects[0]?.root_path || '');
        setProjDlgError(null);
        setProjectDialog({ mode: action === 'link_project' ? 'link' : 'convert', thread: th });
        return;
      }
      if (action === 'delete') {
        openDeleteDialog(th);
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : 'Failed to update conversation');
    }
  }, [openDeleteDialog, projects, refreshThreadLists, setSendError]);

  const cancelBackgroundForDelete = useCallback(async () => {
    if (!deleteThreadTarget || threadActionBusy) return;
    setThreadActionBusy(true);
    try {
      await api.cancelChatThreadTasks(deleteThreadTarget.threadId);
      await loadDeletePreview(deleteThreadTarget.threadId);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setThreadActionBusy(false);
    }
  }, [deleteThreadTarget, loadDeletePreview, threadActionBusy]);

  const executeDeleteThread = useCallback(async () => {
    if (!deleteThreadTarget || threadActionBusy) return;
    setThreadActionBusy(true);
    setDeleteError(null);
    try {
      await api.deleteChatThread(deleteThreadTarget.threadId, {
        mode: deleteMode,
      });
      if (activeThreadId === deleteThreadTarget.threadId) {
        setActiveThreadId(null);
        setMessages([]);
        setHasEarlierMessages(false);
        setNextBeforeId(null);
        setSubagentProposals([]);
      }
      setDeleteThreadTarget(null);
      await refreshThreadLists();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : '删除失败');
      await loadDeletePreview(deleteThreadTarget.threadId);
    } finally {
      setThreadActionBusy(false);
    }
  }, [
    activeThreadId,
    deleteMode,
    deleteThreadTarget,
    loadDeletePreview,
    refreshThreadLists,
    setActiveThreadId,
    setHasEarlierMessages,
    setMessages,
    setNextBeforeId,
    setSubagentProposals,
    threadActionBusy,
  ]);

  const submitProjectDialog = useCallback(async () => {
    if (!projectDialog || threadActionBusy) return;
    setProjDlgError(null);
    setThreadActionBusy(true);
    try {
      if (projectDialog.mode === 'link') {
        if (!projDlgSelectedId) {
          setProjDlgError(lang === 'zh' ? '请选择要关联的项目' : 'Choose a project');
          return;
        }
        await api.updateChatThread(projectDialog.thread.threadId, { project_id: projDlgSelectedId });
      } else {
        const name = projDlgName.trim();
        const path = projDlgPath.trim();
        if (!name || !path) {
          setProjDlgError(lang === 'zh' ? '项目名称与目录路径均不能为空' : 'Project name and path are required');
          return;
        }
        const baseSlug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'project';
        const newId = `${baseSlug}-${Date.now().toString(36).slice(-5)}`;
        const created = (await api.createProject({
          id: newId,
          title: name,
          path,
          action: 'attach',
        })) as { project?: { id?: string } };
        const createdId = created.project?.id ?? newId;
        await api.updateChatThread(projectDialog.thread.threadId, { project_id: createdId });
        const pres = await api.getProjects();
        setProjects(pres.projects ?? []);
      }
      setProjectDialog(null);
      await refreshThreadLists();
    } catch (err) {
      setProjDlgError(err instanceof Error ? err.message : String(err));
    } finally {
      setThreadActionBusy(false);
    }
  }, [lang, projDlgName, projDlgPath, projDlgSelectedId, projectDialog, refreshThreadLists, setProjects, threadActionBusy]);

  return {
    deleteThreadTarget,
    setDeleteThreadTarget,
    deleteMode,
    setDeleteMode,
    deletePreview,
    deletePreviewLoading,
    deleteError,
    setDeleteError,
    threadActionBusy,
    projectDialog,
    setProjectDialog,
    projDlgSelectedId,
    setProjDlgSelectedId,
    projDlgName,
    setProjDlgName,
    projDlgPath,
    setProjDlgPath,
    projDlgError,
    handleThreadMenuAction,
    cancelBackgroundForDelete,
    executeDeleteThread,
    submitProjectDialog,
  };
}
