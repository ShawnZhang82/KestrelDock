import { useState } from 'preact/hooks';
import { ModalDialog } from './ModalDialog';

export interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmText: string;
  cancelText?: string;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
  testId?: string;
}

export function ConfirmDialog({ title, message, confirmText, cancelText = '取消', onConfirm, onCancel, testId }: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <ModalDialog
      title={title}
      size="sm"
      testId={testId ?? 'confirm-dialog'}
      closeOnBackdrop={!busy}
      onClose={() => { if (!busy) onCancel(); }}
      footer={(
        <>
          <button type="button" class="pill-btn" disabled={busy} onClick={onCancel}>{cancelText}</button>
          <button
            type="button"
            class="pill-btn primary"
            data-confirm-action
            style={{ background: 'var(--err, #dc2626)', borderColor: 'var(--err, #dc2626)' }}
            disabled={busy}
            onClick={() => {
              if (busy) return;
              setBusy(true);
              void Promise.resolve(onConfirm()).then(
                () => onCancel(),
                () => onCancel(),
              );
            }}
          >
            {busy ? '…' : confirmText}
          </button>
        </>
      )}
    >
      <div style={{ fontSize: '13.5px', lineHeight: 1.65, whiteSpace: 'pre-wrap' }}>{message}</div>
    </ModalDialog>
  );
}
