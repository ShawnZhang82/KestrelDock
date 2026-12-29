import { useEffect, useState } from 'preact/hooks';
import { ConfirmDialog } from './ConfirmDialog';

export interface ConfirmRequestOptions {
  title?: string;
  message: string;
  danger?: boolean;
  confirmLabel?: string;
  confirmText?: string;
  cancelText?: string;
  testId?: string;
}

interface PendingConfirm extends ConfirmRequestOptions {
  resolve: (accepted: boolean) => void;
}

export type ToastTone = 'ok' | 'err' | 'accent';

export interface ToastItem {
  id: string;
  tone: ToastTone;
  text: string;
}

let confirmListener: ((pending: PendingConfirm | null) => void) | null = null;
let toastListener: ((items: ToastItem[]) => void) | null = null;
let toastQueue: ToastItem[] = [];

function emitToasts() {
  toastListener?.([...toastQueue]);
}

export function showToast(tone: ToastTone, text: string, durationMs?: number): void {
  const clean = text.trim();
  if (!clean) return;
  const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  toastQueue = [...toastQueue.slice(-3), { id, tone, text: clean }];
  emitToasts();
  const ms = durationMs ?? (tone === 'err' ? 6000 : 3200);
  if (ms > 0) {
    window.setTimeout(() => {
      dismissToast(id);
    }, ms);
  }
}

export function dismissToast(id: string): void {
  const next = toastQueue.filter((t) => t.id !== id);
  if (next.length !== toastQueue.length) {
    toastQueue = next;
    emitToasts();
  }
}

/**
 * Unified async confirmation dialog backed by <ConfirmDialog /> (replaces native window.confirm).
 */
export function confirmAction(opts: ConfirmRequestOptions | string): Promise<boolean> {
  const options: ConfirmRequestOptions =
    typeof opts === 'string' ? { message: opts } : { ...opts, confirmText: opts.confirmText ?? opts.confirmLabel };
  if (!confirmListener) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>((resolve) => {
    confirmListener?.({ ...options, resolve });
  });
}

export function GlobalFeedbackHost({ zh }: { zh: boolean }) {
  const [pending, setPending] = useState<PendingConfirm | null>(null);
  const [toasts, setToasts] = useState<ToastItem[]>(() => [...toastQueue]);

  useEffect(() => {
    confirmListener = setPending;
    toastListener = setToasts;
    return () => {
      if (confirmListener === setPending) confirmListener = null;
      if (toastListener === setToasts) toastListener = null;
    };
  }, []);

  return (
    <>
      {pending && (
        <ConfirmDialog
          title={pending.title ?? (zh ? '请确认操作' : 'Confirm action')}
          message={pending.message}
          confirmText={pending.confirmText ?? (zh ? '确认' : 'Confirm')}
          cancelText={pending.cancelText ?? (zh ? '取消' : 'Cancel')}
          testId={pending.testId ?? 'global-confirm-dialog'}
          onConfirm={() => {
            const r = pending.resolve;
            setPending(null);
            r(true);
          }}
          onCancel={() => {
            const r = pending.resolve;
            setPending(null);
            r(false);
          }}
        />
      )}

      {toasts.length > 0 && (
        <div
          data-global-toasts
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            right: '18px',
            bottom: '18px',
            zIndex: 1200,
            display: 'flex',
            flexDirection: 'column',
            gap: '8px',
            maxWidth: 'min(420px, calc(100vw - 36px))',
            pointerEvents: 'none',
          }}
        >
          {toasts.map((item) => (
            <div
              key={item.id}
              class={`status-chip ${item.tone}`}
              style={{
                pointerEvents: 'auto',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
                padding: '10px 14px',
                borderRadius: '10px',
                boxShadow: '0 8px 24px rgba(15, 23, 42, 0.18)',
                whiteSpace: 'normal',
                lineHeight: 1.45,
                fontSize: '12.5px',
              }}
            >
              <span>{item.text}</span>
              <button
                type="button"
                aria-label={zh ? '关闭提示' : 'Dismiss'}
                onClick={() => dismissToast(item.id)}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'inherit',
                  cursor: 'pointer',
                  fontSize: '13px',
                  padding: '0 2px',
                  opacity: 0.75,
                }}
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
