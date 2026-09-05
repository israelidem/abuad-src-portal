/**
 * Header notification bell.
 *
 * PRESENTATION ONLY. All fetching, polling and mutation lives in
 * hooks/useNotifications.js, which owns exactly one poll loop no matter how
 * many bells are mounted.
 *
 * That separation is the fix for a real defect rather than a tidiness
 * preference: the shell mounts this component twice — once in the desktop
 * cluster and once in the mobile one, both always present in the React tree
 * because their responsive visibility is CSS-only — so when this component
 * owned its own `setInterval`, every signed-in tab ran two 60s polls, two
 * focus listeners and two service-worker listeners. See the header of
 * hooks/useNotifications.js for why the fix is a shared store and not the
 * removal of one mount point.
 *
 * Polling rather than a socket: Render's free tier idles and drops long-lived
 * connections, so a 60s poll is both cheaper and more reliable here. Realtime
 * is a later phase.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Bell, Check, Trash2 } from 'lucide-react';

import {
  useNotifications,
  markAllRead,
  markRead,
  clearAll,
} from '../hooks/useNotifications.js';

/** "3h ago" — avoids pulling in a date library for one label. */
function timeAgo(iso) {
  const seconds = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const units = [
    ['d', 86400],
    ['h', 3600],
    ['m', 60],
  ];
  for (const [label, size] of units) {
    if (seconds >= size) return `${Math.floor(seconds / size)}${label} ago`;
  }
  return 'just now';
}

export default function NotificationBell() {
  // One shared snapshot across every mounted bell. Subscribing here is what
  // starts the single poll loop; unsubscribing the last bell stops it.
  const { items, unread } = useNotifications();

  const [open, setOpen] = useState(false);

  /**
   * The clear-all flow's two states.
   *
   * `confirmingClearUnread` is true once the read notifications have gone and
   * unread ones remain, which turns the button into a second, named action —
   * see `clear` below for why that is two steps rather than one.
   */
  const [confirmingClearUnread, setConfirmingClearUnread] = useState(false);
  const [clearing, setClearing] = useState(false);

  const wrapRef = useRef(null);
  const buttonRef = useRef(null);

  /**
   * Where the mobile panel's top edge goes, in viewport pixels.
   *
   * Measured rather than hardcoded. The panel is `position: fixed` below
   * `sm` so that its horizontal gutters are relative to the viewport
   * instead of to this button (see the panel's own comment), and a fixed
   * element cannot express "just below my trigger" in CSS. A constant like
   * `top-16` would be wrong the moment anything changes the header's
   * height — and something does: the maintenance banner renders above it,
   * and the header grows when the mobile nav is expanded.
   *
   * Recomputed on open and on resize/orientation change. Not on scroll: the
   * header is `sticky top-0`, so while the panel is open its trigger does
   * not move.
   */
  const [panelTop, setPanelTop] = useState(0);

  const measure = useCallback(() => {
    const rect = buttonRef.current?.getBoundingClientRect();
    if (rect) setPanelTop(Math.round(rect.bottom + 8));
  }, []);

  // Close on outside click and on Escape — a dropdown that traps the user
  // is worse than no dropdown.
  useEffect(() => {
    if (!open) return;

    const onPointerDown = (event) => {
      if (!wrapRef.current?.contains(event.target)) setOpen(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };

    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  /**
   * Keep the mobile panel under its trigger across viewport changes.
   *
   * Rotating a phone with the panel open changes the header height (and on
   * iOS, the safe-area inset), so a measurement taken at open time goes
   * stale. Only listened to while open — there is nothing to reposition
   * otherwise.
   */
  useEffect(() => {
    if (!open) return undefined;

    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('orientationchange', measure);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('orientationchange', measure);
    };
  }, [open, measure]);

  const toggle = () => {
    // Measured before the state flip so the panel's first paint is already
    // in the right place. Measuring in an effect after it renders would show
    // it at top: 0 for one frame, which reads as a jump.
    if (!open) {
      measure();
      // Fresh panel, fresh prompt. See the note on `clear` below.
      setConfirmingClearUnread(false);
    }
    setOpen((v) => !v);
  };

  const markAll = () => {
    // Optimistic inside the store, so both bells clear their badge at once.
    void markAllRead();
  };

  /**
   * Empties the list.
   *
   * "Mark all read" only changed how notifications looked, so a bell that had
   * accumulated months of them stayed full for good. This removes them.
   *
   * Two steps, deliberately. The first click clears what the user has already
   * read, which is safe and needs no confirmation. If unread ones remain, the
   * button changes to name that and asks again — because an unread notification
   * is something they have not looked at yet, and destroying it on a mis-tap in a
   * small dropdown is exactly the kind of quiet loss that stops people trusting
   * the feature. The API defaults to the safe half for the same reason.
   *
   * The prompt is reset when the panel *opens* rather than in an effect watching
   * `open`: reopening should not resume a half-finished destructive flow the user
   * walked away from, and doing it in the toggle handler keeps the state change
   * in the event that caused it.
   */
  const clear = async (unreadToo) => {
    setClearing(true);
    try {
      const { remaining } = await clearAll(unreadToo);
      setConfirmingClearUnread(!unreadToo && remaining > 0);
    } finally {
      setClearing(false);
    }
  };

  const openItem = (notification) => {
    setOpen(false);
    void markRead(notification.id);
  };

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={buttonRef}
        type="button"
        onClick={toggle}
        // min-h/min-w 44px: the icon is 18px and p-2 gave a ~34px target,
        // below the 44px minimum that makes a control reliably tappable
        // with a thumb. Desktop is unaffected — the box was already
        // larger than the glyph.
        className="relative flex h-11 w-11 items-center justify-center rounded-lg text-white/75 hover:bg-white/10 hover:text-white"
        aria-label={unread ? `Notifications (${unread} unread)` : 'Notifications'}

        aria-expanded={open}
        aria-haspopup="true"
      >
        <Bell size={18} />
        {unread > 0 && (
          // Pulled inside the button box (right-1.5/top-1.5 rather than
          // negative offsets) so the badge cannot overlap the adjacent
          // hamburger control in the tight mobile header.
          <span className="pointer-events-none absolute right-1.5 top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#FAF92A] px-1 text-[10px] font-bold text-[#006633]">
            {unread > 9 ? '9+' : unread}
          </span>
        )}
      </button>

      {open && (
        /*
          Positioning — why this is not `absolute right-0 w-[calc(100vw-2rem)]`.

          `w-[calc(100vw-2rem)]` assumed the panel's right edge sits 1rem
          from the right of the screen, which is true of the *header*, not of
          this button. In the mobile header the bell is followed by the
          hamburger (44px) and a 4px gap, so `right-0` anchored the panel
          44+4+16 = 64px in from the viewport edge while still sizing it to
          the full viewport minus 32px. Left edge = (W-64) - (W-32) = -32px:
          the panel hung 32px off the left of the screen, clipping the start
          of every notification, and left a 64px gap on the right. That is
          the reported drift, and no width value fixes it because the anchor
          itself is wrong. `100vw` also includes the classic desktop
          scrollbar, so the panel was a scrollbar-width too wide and pushed
          the document's scroll width past the viewport.

          Two anchors are needed, so there are two positioning modes:

            below `sm`  `fixed` against the viewport with `inset-x-3`, so
                        both gutters are equal at any width and the panel
                        cannot depend on where in the header the button
                        happens to sit. `top` comes from a measurement of
                        the button, published as a CSS custom property —
                        see `panelTop` below. Hardcoding a header height
                        would break the moment the maintenance banner
                        appears above it.

            `sm` and up `absolute` again, anchored to the button as before.
                        `sm:top-auto` releases the fixed offset so the
                        custom property is ignored, and `mt-2` restores the
                        original 8px gap.

          A CSS custom property rather than an inline `top`: an inline style
          would outrank `sm:top-auto` and leave the desktop panel pinned to
          a stale measurement.

          `max-h`/`overscroll-contain` stop the panel growing past the
          viewport on a short screen and stop a scroll gesture inside the
          list from scrolling the page behind it.
        */
        <div
          role="region"
          aria-label="Notifications"
          style={{ '--bell-top': `${panelTop}px` }}
          className="fixed inset-x-3 top-[var(--bell-top)] z-50 flex max-h-[min(28rem,70vh)] flex-col overflow-hidden overscroll-contain rounded-xl border border-slate-200 bg-white shadow-lg sm:absolute sm:inset-x-auto sm:right-0 sm:top-auto sm:mt-2 sm:w-80 dark:border-slate-800 dark:bg-slate-900"
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-2.5 dark:border-slate-800">
            <h2 className="text-sm font-semibold text-slate-900 dark:text-white">Notifications</h2>

            <div className="flex items-center gap-3">
              {unread > 0 && (
                <button
                  type="button"
                  onClick={markAll}
                  className="flex min-h-9 items-center gap-1 text-xs font-medium text-[#006633] hover:underline dark:text-green-400"
                >
                  <Check size={13} />
                  Mark all read
                </button>
              )}

              {items.length > 0 && (
                <button
                  type="button"
                  onClick={() => clear(confirmingClearUnread)}
                  disabled={clearing}
                  className={`flex min-h-9 items-center gap-1 text-xs font-medium hover:underline disabled:opacity-50 ${
                    confirmingClearUnread
                      ? 'text-red-600 dark:text-red-400'
                      : 'text-slate-500 dark:text-slate-400'
                  }`}
                >
                  <Trash2 size={13} />
                  {/* The label states what the click will actually do, which is
                      the whole mechanism: the second press is a different
                      action, so it reads as a different button. */}
                  {confirmingClearUnread ? `Also clear ${unread} unread?` : 'Clear'}
                </button>
              )}
            </div>
          </div>

          {items.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-slate-500 dark:text-slate-400">
              Nothing yet. Updates on your reports will show up here.
            </p>
          ) : (
            <ul className="min-h-0 flex-1 divide-y divide-slate-100 overflow-y-auto dark:divide-slate-800">
              {items.map((n) => (
                <li key={n.id}>
                  <Link
                    to={n.link ?? '/dashboard'}
                    onClick={() => openItem(n)}
                    className={`block px-4 py-3 hover:bg-slate-50 dark:hover:bg-slate-800 ${
                      n.isRead ? '' : 'bg-[#006633]/5'
                    }`}
                  >
                    <p className="flex items-start gap-2 text-sm font-medium text-slate-900 dark:text-white">
                      {!n.isRead && (
                        <span
                          className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-[#006633]"
                          aria-hidden="true"
                        />
                      )}
                      {/* break-words: notification titles carry ticket
                          numbers and pasted text, and one long token would
                          otherwise widen the panel past its own box. */}
                      <span className="min-w-0 break-words">{n.title}</span>
                    </p>
                    <p className="mt-0.5 line-clamp-2 break-words text-xs text-slate-600 dark:text-slate-400">{n.body}</p>
                    <p className="mt-1 text-[11px] text-slate-400 dark:text-slate-500">{timeAgo(n.createdAt)}</p>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
