/**
 * Reusable modal dialog.
 *
 * Generalised from ContactDeveloper's hand-rolled dialog, which got the
 * accessibility right — focus moves in on open and back to the opener on
 * close, Tab cycles within, Escape and backdrop close, the page behind is
 * scroll-locked and inert. That behaviour is worth having everywhere a modal
 * appears rather than reimplemented per dialog, so it lives here now.
 *
 * This is also what replaces the native `window.confirm`/`window.prompt`
 * calls (account deletion, flagging a comment): those cannot be styled, do
 * not match the app, and on some mobile browsers are easy to dismiss by
 * accident. See ConfirmDialog, which is built on this.
 */

import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

let dialogCount = 0;

export default function Modal({ open, onClose, title, description, children, initialFocusRef }) {
  const dialogRef = useRef(null);
  const closeRef = useRef(null);
  const titleId = useRef(`modal-title-${(dialogCount += 1)}`).current;
  const descId = useRef(`modal-desc-${dialogCount}`).current;

  useEffect(() => {
    if (!open) return undefined;

    const opener = document.activeElement;
    // Prefer the caller's chosen field (e.g. a text input) so a keyboard or
    // screen-reader user lands somewhere useful; fall back to the close button.
    (initialFocusRef?.current ?? closeRef.current)?.focus();

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;

      const nodes = dialogRef.current?.querySelectorAll(FOCUSABLE);
      if (!nodes?.length) return;

      const first = nodes[0];
      const last = nodes[nodes.length - 1];

      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (opener instanceof HTMLElement && document.contains(opener)) opener.focus();
    };
  }, [open, onClose, initialFocusRef]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 p-4 sm:items-center"
      onClick={onClose}
      role="presentation"
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descId : undefined}
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl dark:bg-slate-900"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <h2 id={titleId} className="text-base font-semibold text-slate-900 dark:text-white">
            {title}
          </h2>
          <button
            ref={closeRef}
            type="button"
            onClick={onClose}
            aria-label="Close"
            className="focus-ring -mr-2 -mt-2 flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100 dark:text-slate-400 dark:hover:bg-slate-800"
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>

        {description && (
          <p id={descId} className="mb-4 text-sm text-slate-600 dark:text-slate-400">
            {description}
          </p>
        )}

        {children}
      </div>
    </div>
  );
}
