import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { ChatThreadSummary } from '../../lib/api';
import {
  buildThreadMenuItems,
  computeThreadMenuPosition,
  type ThreadMenuAction,
} from '../../lib/chat-thread-menu';

interface ThreadRowItemProps {
  thread: ChatThreadSummary;
  active: boolean;
  zh: boolean;
  projectLabel?: string | null;
  onSelect: () => void;
  onAction: (action: ThreadMenuAction, title?: string) => void;
}

const ACTION_ICONS: Record<ThreadMenuAction, string> = {
  rename: '✎',
  archive: '🗄',
  unarchive: '↩',
  link_project: '📁',
  convert_project: '⊕',
  unlink_project: '✕',
  delete: '🗑',
};

export function ThreadRowItem({ thread, active, zh, projectLabel, onSelect, onAction }: ThreadRowItemProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 0, top: 0 });
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(thread.title ?? '');
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const commitGuardRef = useRef(false);

  const items = buildThreadMenuItems(thread, zh);

  useLayoutEffect(() => {
    if (!menuOpen || !btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const w = menuRef.current?.offsetWidth || 190;
    const h = menuRef.current?.offsetHeight || items.length * 32 + 30;
    const next = computeThreadMenuPosition(rect, { width: w, height: h }, { width: window.innerWidth, height: window.innerHeight });
    setPos((prev) => (prev.left === next.left && prev.top === next.top ? prev : next));
  }, [menuOpen]);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: Event) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (menuRef.current?.contains(target) || btnRef.current?.contains(target)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.stopPropagation();
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [menuOpen]);

  function openMenu() {
    if (!btnRef.current) return;
    const rect = btnRef.current.getBoundingClientRect();
    const estH = items.length * 32 + 30;
    setPos(computeThreadMenuPosition(rect, { width: 192, height: estH }, { width: window.innerWidth, height: window.innerHeight }));
    setMenuOpen((prev) => !prev);
  }

  function handleMenuAction(action: ThreadMenuAction) {
    setMenuOpen(false);
    if (action === 'rename') {
      setDraftTitle(thread.title ?? '');
      setRenaming(true);
      return;
    }
    onAction(action);
  }

  function commitRename() {
    if (commitGuardRef.current) return;
    commitGuardRef.current = true;
    const trimmed = draftTitle.trim();
    setRenaming(false);
    if (trimmed && trimmed !== (thread.title ?? '')) onAction('rename', trimmed);
    window.setTimeout(() => { commitGuardRef.current = false; }, 0);
  }

  function cancelRename() {
    commitGuardRef.current = true;
    setRenaming(false);
    window.setTimeout(() => { commitGuardRef.current = false; }, 0);
  }

  return (
    <div class={`thread-row-wrap ${active ? 'is-active' : ''}`}>
      {renaming ? (
        <input
          type="text"
          class="thread-rename-input"
          value={draftTitle}
          data-thread-rename-input={thread.threadId}
          autoFocus
          onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
          onInput={(e) => setDraftTitle((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              e.stopPropagation();
              commitRename();
            } else if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              cancelRename();
            }
          }}
          onBlur={commitRename}
        />
      ) : (
        <button
          type="button"
          class={`thread-item ${active ? 'active' : ''}`}
          onClick={onSelect}
          title={projectLabel ? `${thread.title ?? ''} · ${projectLabel}` : (thread.title ?? '')}
        >
          <span class="thread-title">{thread.title || thread.targetId || thread.threadId}</span>
          {projectLabel && <span class="thread-proj-chip" title={projectLabel}>📁 {projectLabel}</span>}
        </button>
      )}

      {!renaming && (
        <button
          ref={btnRef}
          type="button"
          class={`thread-more-btn ${menuOpen ? 'is-open' : ''}`}
          aria-label={zh ? `会话管理 ${thread.title ?? ''}` : `Manage conversation ${thread.title ?? ''}`}
          title={zh ? '会话管理' : 'Conversation options'}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          data-thread-more={thread.threadId}
          onClick={(ev) => {
            ev.stopPropagation();
            openMenu();
          }}
        >
          ⋯
        </button>
      )}

      {menuOpen &&
        createPortal(
          <div
            ref={menuRef}
            class="thread-context-menu"
            role="menu"
            aria-label={zh ? '会话管理菜单' : 'Conversation menu'}
            data-thread-menu={thread.threadId}
            style={{ position: 'fixed', left: `${pos.left}px`, top: `${pos.top}px` }}
            onPointerDown={(e) => e.stopPropagation()}
          >
            {items.map((it) => (
              <div key={it.action}>
                <button
                  type="button"
                  role="menuitem"
                  class={`thread-menu-item ${it.danger ? 'danger' : ''}`}
                  data-thread-action={it.action}
                  onClick={() => handleMenuAction(it.action)}
                >
                  <span class="thread-menu-icon" aria-hidden="true">{ACTION_ICONS[it.action]}</span>
                  <span>{it.label}</span>
                </button>
                {it.dividerAfter && <div class="thread-menu-divider" role="separator" />}
              </div>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
