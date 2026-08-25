/**
 * Delete control for a comment, with the remaining window shown on it.
 *
 * A student may remove their own comment for 30 minutes after posting.
 * Telling them how long is left is the point: a button that silently stops
 * working reads as a bug, and one that disappears mid-read reads as data
 * loss.
 *
 * WHOSE CLOCK
 *
 * The countdown runs off `deleteWindowMs`, the *remaining duration* the API
 * sent with the comment, not off `createdAt + 30 minutes` computed here.
 * That distinction is the whole reason this component holds state at all.
 * A device with a clock five minutes fast would otherwise hide the button
 * while the server would still have honoured it, or — worse — offer it
 * after the server had stopped. The API is the authority; this only counts
 * down from the number it gave, and the API re-checks on the DELETE
 * regardless.
 *
 * Same pattern as `editWindowMs` on announcements, deliberately: two
 * time-limited actions in one product should not have two different
 * mechanisms.
 */

import { useEffect, useState } from 'react';
import { Trash2 } from 'lucide-react';

import { Spinner } from './Spinner.jsx';

/** "4m 12s left" — precise enough to be useful near the boundary. */
const formatRemaining = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return `${seconds}s left`;
  return `${minutes}m left`;
};

export default function CommentDeleteButton({ comment, onDelete }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  /**
   * Local deadline, derived once from the server's remaining duration.
   *
   * `deleteWindowMs` is a duration, so this converts it to a local instant
   * by adding it to the clock *now*. Only the elapsed time since the
   * response is read from the device clock — never an absolute comparison —
   * so an offset clock is irrelevant. Only drift during the few minutes the
   * page is open could matter, and that is far below the resolution anyone
   * notices.
   *
   * `null` means no limit (staff).
   *
   * Re-derived by remount rather than by an effect: TicketDetail keys this
   * component on the comment id *and* its window, so a refetch that returns
   * a new duration produces a fresh component with a fresh deadline. That
   * avoids the "reset state when a prop changes" effect, which is the
   * pattern React explicitly recommends against.
   */
  const [deadline] = useState(() =>
    comment.deleteWindowMs == null ? null : Date.now() + comment.deleteWindowMs
  );

  // Ticks the render, so `remaining` below is recomputed from the clock
  // rather than accumulated. A throttled background tab therefore catches
  // up on return instead of reporting minutes that have already elapsed.
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (deadline === null || deadline - Date.now() <= 0) return undefined;

    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [deadline]);

  const remaining = deadline === null ? null : Math.max(0, deadline - now);

  // Server said no. Rendering nothing rather than a disabled button: an
  // affordance for something that cannot happen is just noise.
  if (!comment.permissions?.canDelete) return null;

  if (remaining !== null && remaining <= 0) {
    return (
      <span className="text-[11px] text-slate-400 dark:text-slate-500">
        Deletion window closed
      </span>
    );
  }

  const run = async () => {
    setBusy(true);
    try {
      await onDelete(comment);
    } finally {
      // Left busy on success is fine — the row unmounts. Reset anyway so a
      // failure re-enables the button rather than stranding it.
      setBusy(false);
      setConfirming(false);
    }
  };

  if (confirming) {
    return (
      <span className="flex flex-wrap items-center gap-2">
        <span className="text-[11px] text-slate-600 dark:text-slate-400">Delete this comment?</span>
        <button
          type="button"
          onClick={run}
          disabled={busy}
          className="inline-flex min-h-8 items-center gap-1 rounded-md bg-red-600 px-2 py-1 text-[11px] font-semibold text-white hover:brightness-110 disabled:opacity-60"
        >
          {busy ? <Spinner size="sm" /> : <Trash2 size={11} aria-hidden="true" />}
          Yes, delete
        </button>
        <button
          type="button"
          onClick={() => setConfirming(false)}
          disabled={busy}
          className="min-h-8 rounded-md px-2 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-200/60 disabled:opacity-60 dark:text-slate-300 dark:hover:bg-slate-700/60"
        >
          Cancel
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => setConfirming(true)}
      className="inline-flex min-h-8 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium text-slate-500 transition-colors hover:bg-red-50 hover:text-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500 dark:text-slate-400 dark:hover:bg-red-950/40 dark:hover:text-red-400"
      // The window is in the accessible name, not only in the visual label,
      // so it reaches a screen reader too.
      aria-label={
        remaining === null
          ? 'Delete comment'
          : `Delete comment — ${formatRemaining(remaining)}`
      }
    >
      <Trash2 size={11} aria-hidden="true" />
      Delete
      {remaining !== null && (
        <span className="font-normal text-slate-400 dark:text-slate-500">
          · {formatRemaining(remaining)}
        </span>
      )}
    </button>
  );
}
