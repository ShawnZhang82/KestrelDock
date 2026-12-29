import { useEffect, useRef, useState } from 'preact/hooks';
import type { ComponentChildren } from 'preact';

export type ModalDialogSize = 'sm' | 'md' | 'lg' | 'xl';

export interface ModalDialogProps {
  title: string;
  onClose: () => void;
  children: ComponentChildren;
  footer?: ComponentChildren;
  headerRight?: ComponentChildren;
  subtitle?: string;
  size?: ModalDialogSize;
  cardClassName?: string;
  testId?: string;
  closeOnBackdrop?: boolean;
  error?: string | null;
}

let modalMountSeq = 0;
let bodyScrollLockCount = 0;
let savedBodyOverflow = '';

function lockBodyScroll(): void {
  if (typeof document === 'undefined') return;
  if (bodyScrollLockCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  bodyScrollLockCount += 1;
}

function unlockBodyScroll(): void {
  if (typeof document === 'undefined') return;
  bodyScrollLockCount = Math.max(0, bodyScrollLockCount - 1);
  if (bodyScrollLockCount === 0) {
    document.body.style.overflow = savedBodyOverflow;
  }
}

export function ModalDialog({
  title,
  onClose,
  children,
  footer,
  headerRight,
  subtitle,
  size = 'md',
  cardClassName,
  testId,
  closeOnBackdrop = true,
  error,
}: ModalDialogProps) {
  const [zIndex] = useState(() => 90 + (++modalMountSeq * 2));
  const backdropRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    lockBodyScroll();
    return () => unlockBodyScroll();
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const backdrops = Array.from(document.querySelectorAll('.kdk-modal-backdrop')) as HTMLElement[];
      if (backdrops.length === 0) return;
      const centerStack = document.elementsFromPoint(Math.floor(window.innerWidth / 2), Math.floor(window.innerHeight / 2));
      const visualTop = centerStack
        .map((el) => (el as HTMLElement).closest ? (el as HTMLElement).closest('.kdk-modal-backdrop') as HTMLElement | null : null)
        .find((el): el is HTMLElement => Boolean(el));
      const topmost = visualTop ?? backdrops[backdrops.length - 1]!;
      if (topmost !== backdropRef.current) return;
      e.stopPropagation();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  return (
    <div
      ref={backdropRef}
      class="kdk-modal-backdrop"
      data-modal-backdrop={testId ?? 'dialog'}
      style={{ zIndex }}
      onClick={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) onClose();
      }}
    >
      <div
        class={`kdk-modal-card kdk-modal-dialog kdk-modal-dialog-${size}${cardClassName ? ` ${cardClassName}` : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
      >
        <div class="kdk-modal-dialog-head">
          <div class="kdk-modal-dialog-title-wrap">
            <strong>{title}</strong>
            {subtitle && <span class="kdk-modal-dialog-subtitle">{subtitle}</span>}
          </div>
          <div class="kdk-modal-dialog-head-actions">
            {headerRight}
            <button type="button" class="pill-btn" data-modal-dialog-close aria-label="Close" onClick={onClose}>✕</button>
          </div>
        </div>
        <div class="kdk-modal-dialog-body">{children}</div>
        {error && (
          <div
            data-modal-error
            role="alert"
            style={{ flex: '0 0 auto', padding: '10px 18px', borderTop: '1px solid rgba(239,68,68,0.3)', background: 'rgba(239,68,68,0.10)', color: 'var(--err, #dc2626)', fontSize: '12.5px', fontWeight: 500, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}
          >
            {error}
          </div>
        )}
        {footer && <div class="kdk-modal-dialog-foot">{footer}</div>}
      </div>
    </div>
  );
}
