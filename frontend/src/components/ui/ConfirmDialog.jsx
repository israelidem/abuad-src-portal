/**
 * Confirmation dialog — the styled replacement for `window.confirm` /
 * `window.prompt`.
 *
 * Two escalating levels of friction, both accessible and on-brand:
 *   - a plain confirm (delete an announcement);
 *   - `confirmPhrase`, which requires the user to type an exact phrase before
 *     the action unlocks (permanent account deletion);
 *   - `requireReason`, which collects a required note the caller needs (the
 *     reason attached when a comment is flagged).
 *
 * `onConfirm` receives the typed reason when `requireReason` is set. It may be
 * async; the confirm button shows a spinner while it resolves.
 */

import { useEffect, useRef, useState } from 'react';
import Modal from './Modal.jsx';
import Button from './Button.jsx';
import { inputClasses } from './Field.jsx';

export default function ConfirmDialog({
  open,
  onClose,
  onConfirm,
  title,
  description,
  confirmLabel = 'Confirm',
  variant = 'danger',
  confirmPhrase,
  requireReason = false,
  reasonLabel = 'Reason',
  reasonPlaceholder = '',
}) {
  const [phrase, setPhrase] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const firstFieldRef = useRef(null);

  // Reset the transient input each time the dialog opens, so a cancelled
  // attempt does not leave a half-typed phrase behind for the next one.
  useEffect(() => {
    if (open) {
      setPhrase('');
      setReason('');
      setBusy(false);
    }
  }, [open]);

  const phraseOk = !confirmPhrase || phrase === confirmPhrase;
  const reasonOk = !requireReason || reason.trim().length > 0;
  const canConfirm = phraseOk && reasonOk && !busy;

  const handleConfirm = async () => {
    if (!canConfirm) return;
    setBusy(true);
    try {
      await onConfirm?.(requireReason ? reason.trim() : undefined);
    } finally {
      // The caller closes on success; if it threw, re-enable so the user can retry.
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      description={description}
      initialFocusRef={confirmPhrase || requireReason ? firstFieldRef : undefined}
    >
      {confirmPhrase && (
        <label className="mb-4 block">
          <span className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
            Type <span className="font-mono text-slate-900 dark:text-white">{confirmPhrase}</span> to confirm
          </span>
          <input
            ref={firstFieldRef}
            type="text"
            value={phrase}
            onChange={(e) => setPhrase(e.target.value)}
            autoComplete="off"
            className={inputClasses()}
          />
        </label>
      )}

      {requireReason && (
        <label className="mb-4 block">
          <span className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
            {reasonLabel}
          </span>
          <textarea
            ref={firstFieldRef}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            placeholder={reasonPlaceholder}
            className={inputClasses()}
          />
        </label>
      )}

      <div className="flex justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button
          variant={variant === 'danger' ? 'danger' : 'primary'}
          size="sm"
          onClick={handleConfirm}
          disabled={!canConfirm}
          loading={busy}
        >
          {confirmLabel}
        </Button>
      </div>
    </Modal>
  );
}
