/**
 * Toast notifications.
 *
 * Replaces the `alert()` calls scattered through the old app — those
 * block the main thread, can't be styled, and read poorly on mobile.
 *
 * The container is an aria-live region, so screen readers announce
 * messages without stealing focus.
 */

import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { CheckCircle, AlertCircle, Info, X } from 'lucide-react';

const ToastContext = createContext(null);

export const useToast = () => {
  const ctx = useContext(ToastContext);
  if (!ctx) throw new Error('useToast must be used inside <ToastProvider>.');
  return ctx;
};

const VARIANTS = {
  success: { icon: CheckCircle, className: 'border-green-200 bg-green-50 text-green-900 dark:border-green-200/20 dark:bg-green-950/40' },
  error: { icon: AlertCircle, className: 'border-red-200 bg-red-50 text-red-900 dark:border-red-900/50 dark:bg-red-950/40' },
  info: { icon: Info, className: 'border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-900/50 dark:bg-blue-950/40' },
};

export function ToastProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  // Tracked so timers can be cleared if a toast is dismissed early
  const timers = useRef(new Map());

  const dismiss = useCallback((id) => {
    setToasts((current) => current.filter((t) => t.id !== id));
    const timer = timers.current.get(id);
    if (timer) {
      clearTimeout(timer);
      timers.current.delete(id);
    }
  }, []);

  /**
   * `action` is an optional `{ label, onClick }`, rendered as a button
   * inside the toast. Added for the service-worker update prompt, which
   * needs to offer "Reload" rather than just stating that an update
   * exists and leaving the user to guess.
   *
   * Pass `duration: 0` alongside it — a toast with an action that
   * disappears before the user can click it is worse than none.
   */
  const show = useCallback(
    (message, variant = 'info', duration = 5000, action = null) => {
      const id = crypto.randomUUID();
      setToasts((current) => [...current, { id, message, variant, action }]);

      // Errors stay until dismissed — they usually need an action
      if (duration > 0 && variant !== 'error') {
        timers.current.set(
          id,
          setTimeout(() => dismiss(id), duration)
        );
      }

      return id;
    },
    [dismiss]
  );

  const value = useMemo(
    () => ({
      show,
      dismiss,
      success: (message, duration) => show(message, 'success', duration),
      error: (message, duration) => show(message, 'error', duration),
      info: (message, duration, action) => show(message, 'info', duration, action),
    }),
    [show, dismiss]
  );

  return (
    <ToastContext.Provider value={value}>
      {children}

      {/*
        Positioning — why this is not `right-4 w-full`.

        It used to be:

            fixed bottom-4 right-4 w-full max-w-sm px-4 sm:px-0

        `w-full` on a fixed element resolves against the initial containing
        block, i.e. the viewport. So on a 390px phone the box was 390px
        wide *and* offset 16px from the right edge, which put its left edge
        at -16px — 16px off-screen. The inner `px-4` then pushed the visible
        toast to x=0, leaving 0px of gutter on the left and 32px on the
        right. That asymmetry is the reported "messages drift to the left":
        every success, error and update toast was mispositioned by 16px on
        every phone, and the wider the toast the more obvious it was.

        Anchoring both edges instead of one removes the class of bug rather
        than tuning the offset. Below `sm` the container spans the viewport
        with `inset-x-0`, `max-w-sm` caps it, and `mx-auto` centres what is
        left — so the gutters are equal by construction at any width, with
        no value to keep in sync.

        From `sm` up, `left-auto` releases the left edge and it returns to
        being anchored bottom-right, as designed. `w-full` is safe there
        because `max-w-sm` binds before the viewport does.

        `pb-[max(...)]` is the other half of the fix. index.html sets
        `viewport-fit=cover`, which extends the layout viewport under the
        home indicator on notched iPhones; without a safe-area allowance a
        bottom-anchored toast sat partly beneath it. `max()` keeps the
        original 1rem on hardware that reports a zero inset.
      */}
      <div
        role="region"
        aria-live="polite"
        aria-label="Notifications"
<<<<<<< HEAD
        className="pointer-events-none fixed inset-x-0 bottom-0 z-[60] mx-auto flex w-full max-w-sm flex-col gap-2 p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:left-auto sm:mx-0"
=======
        /*
         * Positioning, and why it is written this way.
         *
         * It used to be `fixed bottom-4 right-4 w-full max-w-sm px-4`. On a
         * phone `max-w-sm` (24rem) is wider than the viewport, so `w-full`
         * resolved to 100vw and the box was anchored 1rem from the right —
         * putting its left edge 1rem *outside* the viewport. The toast then
         * looked shifted off-centre to the left and, because a fixed element
         * still counts towards the document's scroll width in every engine
         * except when it is clipped, the page gained a horizontal scroll.
         * The `px-4` was compensation for that, not layout.
         *
         * Now: on mobile the container is pinned to both edges
         * (`inset-x-3`), so it is exactly as wide as the space available and
         * cannot overflow in either direction whatever the viewport. From
         * `sm` up it reverts to a right-anchored column with an intrinsic
         * width, where `max-w-sm` is genuinely narrower than the viewport.
         */
        className="pointer-events-none fixed inset-x-3 bottom-3 z-50 flex flex-col gap-2 sm:inset-x-auto sm:bottom-4 sm:right-4 sm:w-full sm:max-w-sm"

>>>>>>> 6f54ac5b1fc696f234044ae73f1ebdaa72ae9e2b
      >
        {toasts.map(({ id, message, variant, action }) => {
          const { icon: Icon, className } = VARIANTS[variant] ?? VARIANTS.info;
          return (
            <div
              key={id}
              className={`pointer-events-auto flex items-start gap-3 rounded-lg border p-4 shadow-lg ${className}`}
            >
              <Icon size={18} className="mt-0.5 shrink-0" aria-hidden="true" />
              {/* min-w-0 lets `break-words` actually wrap: without it the
                  flex item refuses to shrink below its longest word and a
                  pasted URL in an error message widens the whole toast. */}
              <div className="min-w-0 flex-1">
                <p className="break-words text-sm">{message}</p>
                {action && (
                  <button
                    type="button"
                    onClick={() => {
                      dismiss(id);
                      action.onClick();
                    }}
                    className="mt-2 text-sm font-semibold underline underline-offset-2 hover:no-underline"
                  >
                    {action.label}
                  </button>
                )}
              </div>
              <button
                type="button"
                onClick={() => dismiss(id)}
                className="shrink-0 rounded p-0.5 opacity-60 hover:opacity-100"
                aria-label="Dismiss notification"
              >
                <X size={16} />
              </button>
            </div>
          );
        })}
      </div>
    </ToastContext.Provider>
  );
}
