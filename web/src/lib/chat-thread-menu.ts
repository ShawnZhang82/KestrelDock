import type { ChatThreadSummary } from './api';

export type ThreadMenuAction =
  | 'rename'
  | 'archive'
  | 'unarchive'
  | 'link_project'
  | 'convert_project'
  | 'unlink_project'
  | 'delete';

export interface ThreadMenuItem {
  action: ThreadMenuAction;
  label: string;
  danger?: boolean;
  dividerAfter?: boolean;
}

export function buildThreadMenuItems(
  thread: { archived?: boolean; projectId?: string | null },
  zh: boolean,
): ThreadMenuItem[] {
  const group1: ThreadMenuItem[] = [
    { action: 'rename', label: zh ? '重命名' : 'Rename' },
    thread.archived
      ? { action: 'unarchive', label: zh ? '取消归档' : 'Unarchive' }
      : { action: 'archive', label: zh ? '归档' : 'Archive' },
  ];
  const group2: ThreadMenuItem[] = [
    { action: 'link_project', label: zh ? '关联到项目…' : 'Move to project…' },
    { action: 'convert_project', label: zh ? '转为新项目…' : 'Convert to new project…' },
  ];
  if (thread.projectId) {
    group2.push({ action: 'unlink_project', label: zh ? '移出当前项目' : 'Remove from project' });
  }
  const withDividers: ThreadMenuItem[] = [
    ...group1.map((it, i) => (i === group1.length - 1 ? { ...it, dividerAfter: true } : it)),
    ...group2.map((it, i) => (i === group2.length - 1 ? { ...it, dividerAfter: true } : it)),
  ];
  return [...withDividers, { action: 'delete', label: zh ? '删除' : 'Delete', danger: true }];
}

export function computeThreadMenuPosition(
  anchor: { top: number; bottom: number; left: number; right: number },
  menuSize: { width: number; height: number },
  viewport: { width: number; height: number },
): { left: number; top: number } {
  const margin = 8;
  const maxLeft = Math.max(margin, viewport.width - menuSize.width - margin);
  let left = anchor.left;
  if (left + menuSize.width > viewport.width - margin) {
    left = anchor.right - menuSize.width;
  }
  left = Math.max(margin, Math.min(left, maxLeft));

  let top = anchor.bottom + 4;
  if (top + menuSize.height > viewport.height - margin) {
    const aboveTop = anchor.top - menuSize.height - 4;
    top = aboveTop >= margin ? aboveTop : Math.max(margin, viewport.height - menuSize.height - margin);
  }
  return { left: Math.round(left), top: Math.round(top) };
}

export function filterSidebarThreads(
  threads: readonly ChatThreadSummary[],
  options: { showArchived: boolean; query: string; projectId?: string | null },
): ChatThreadSummary[] {
  const q = (options.query ?? '').trim().toLowerCase();
  return threads.filter((th) => {
    if (Boolean(th.archived) !== Boolean(options.showArchived)) return false;
    if (options.projectId !== undefined && (th.projectId ?? null) !== options.projectId) return false;
    if (!q) return true;
    return `${th.title ?? ''} ${th.targetId ?? ''} ${th.threadId}`.toLowerCase().includes(q);
  });
}

export type ChatThreadDeleteMode = 'chat_only' | 'cleanup' | 'all';

export function canConfirmChatThreadDeletion(args: {
  mode: ChatThreadDeleteMode;
  preview?: { blockers?: unknown[] } | null;
  previewLoading?: boolean;
  typedTitle: string;
  threadTitle: string;
  busy?: boolean;
}): boolean {
  if (args.busy) return false;
  if (args.mode === 'chat_only') return true;
  if (args.previewLoading || !args.preview) return false;
  if ((args.preview.blockers ?? []).length > 0) return false;
  if (args.mode === 'all') return args.threadTitle.length > 0 && args.typedTitle === args.threadTitle;
  return true;
}
