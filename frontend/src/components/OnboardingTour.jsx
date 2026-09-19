/**
 * First-run guided tour.
 *
 * WHAT IT IS
 * ------------------------------------------------------------
 * A short, per-page walkthrough that points at real elements on the screen and
 * explains what they do. It appears once for a newly registered account and can
 * be replayed from the profile page.
 *
 * WHY IT ANCHORS TO REAL ELEMENTS RATHER THAN DESCRIBING THEM
 * ------------------------------------------------------------
 * A modal that says "the Report button is in the header" is a second thing to
 * read and immediately goes stale when the header changes. Highlighting the
 * actual element cannot drift, because if the element is gone the step is
 * skipped — the tour is derived from the page rather than describing it.
 *
 * Steps target `data-tour="…"` attributes, so a step and its target are linked by
 * a name rather than by a CSS selector that a class change would break. A step
 * whose target is absent for the current viewer — the admin nav for a student,
 * anything hidden at the current viewport — is dropped when the tour is built,
 * so nobody is shown a highlight over empty space or told about a control they
 * do not have. Mobile navigation is a deliberate exception: its menu steps are
 * retained until the hamburger opens, because the menu is the thing the tour is
 * teaching.
 *
 * WHY IT IS DEFERRED, AND WHY IT DOES NOT BLOCK ANYTHING
 * ------------------------------------------------------------
 * A tour that starts before the page has settled points at elements that are
 * still moving, so it waits for its targets to exist and gives up after a few
 * seconds. It renders nothing at all for an account that has already seen it, so
 * the cost to everybody else is one localStorage read — see lib/tour.js for why
 * that state is local rather than server-backed.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowRight, X } from 'lucide-react';

import { useAuth } from '../context/AuthContext.jsx';
import { hasSeenTour, markTourSeen } from '../lib/tour.js';

/** How long to wait for the steps' targets before giving up on the tour. */
const TARGET_TIMEOUT_MS = 4_000;

/**
 * The steps, in order.
 *
 * `target` is a `data-tour` name. `audience` narrows a step to a role — a student
 * is not told about the moderation queue.
 */
const STEPS = [
  {
    target: 'nav-report',
    title: 'Report an issue',
    body: 'Start here. Describe what is wrong, add a photo, and choose which SRC desk should handle it. You can submit anonymously if you would rather not be named.',
  },
  {
    target: 'nav-issues',
    title: 'The issue board',
    body: 'Every public report, most upvoted first. If somebody has already reported your problem, upvoting theirs carries more weight than filing a duplicate.',
  },
  {
    target: 'nav-dashboard',
    title: 'Your dashboard',
    body: 'Your own reports and where each one has got to. This is where you check whether anything has moved.',
  },
  {
    target: 'notification-bell',
    title: 'Updates arrive here',
    body: 'You are notified when a representative replies, changes a status, or resolves your report. Turn on device notifications from your profile to hear about it without opening the portal.',
  },
  {
    target: 'nav-admin',
    audience: 'staff',
    title: 'Representative tools',
    body: 'Analytics, user management, the moderation queue and the department desks. What appears in here depends on your role.',
  },
  {
    target: 'nav-feedback',
    title: 'Something wrong with the portal itself?',
    body: 'Report a fault in the website here. This reaches whoever maintains it, rather than the SRC casework queue.',
  },
];

const MOBILE_STEPS = [
  {
    target: 'mobile-menu',
    title: 'Open the menu',
    body: 'Tap the menu button to open navigation. The tour will continue through the links inside it.',
  },
  {
    target: 'mobile-nav-report',
    title: 'Report an issue',
    body: 'Start here. Describe what is wrong, add a photo, and choose which SRC desk should handle it. You can submit anonymously if you would rather not be named.',
  },
  {
    target: 'mobile-nav-issues',
    title: 'The issue board',
    body: 'Browse public reports, with the most upvoted first. Upvote an existing report when it describes the same problem.',
  },
  {
    target: 'mobile-nav-dashboard',
    title: 'Your dashboard',
    body: 'Check your own reports and where each one has got to.',
  },
  {
    target: 'mobile-notification-bell',
    title: 'Updates arrive here',
    body: 'The notification bell shows replies, status changes, and resolutions. It stays beside the menu so you can check it quickly.',
  },
  {
    target: 'mobile-nav-feedback',
    title: 'Portal feedback',
    body: 'Use Feedback to report a fault in the website itself. This reaches whoever maintains the portal, rather than the SRC casework queue.',
  },
  {
    target: 'mobile-nav-admin',
    audience: 'staff',
    title: 'Representative tools',
    body: 'Admin tools appear in this section for SRC reps and administrators. What appears depends on your role.',
  },
];

/** Finds a step's element, or null. */
const findTarget = (name) => document.querySelector(`[data-tour="${name}"]`);

/** A matching selector is not enough: desktop links remain in the DOM at mobile widths. */
const isVisible = (element) => {
  if (!element || !element.isConnected) return false;
  const style = window.getComputedStyle(element);
  const box = element.getBoundingClientRect();
  return style.display !== 'none' && style.visibility !== 'hidden' && box.width > 0 && box.height > 0;
};

const isMobileViewport = () => window.matchMedia('(max-width: 767px)').matches;

export default function OnboardingTour() {
  const { isAuthenticated, isStaff, profile } = useAuth();

  const [steps, setSteps] = useState(null);
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState(null);
  const [mobile, setMobile] = useState(() => isMobileViewport());

  const dialogRef = useRef(null);
  const startedRef = useRef(false);

  const finish = useCallback(() => {
    markTourSeen();
    setSteps(null);
    setRect(null);
  }, []);

  /**
   * Decide whether to run, and build the step list from what is on screen.
   *
   * Polls rather than assuming the shell has painted: the navigation is built
   * from the viewer's role, which arrives with the profile, so the elements this
   * points at appear a beat after mount. `startedRef` means a re-render from the
   * parent cannot restart a tour the user has already dismissed.
   *
   * State is written from the interval callback, not from the effect body, so
   * this does not trigger a cascading render on mount.
   */
  useEffect(() => {
    const updateViewport = () => setMobile(isMobileViewport());
    window.addEventListener('resize', updateViewport);

    if (!isAuthenticated || startedRef.current || hasSeenTour()) {
      return () => window.removeEventListener('resize', updateViewport);
    }

    let cancelled = false;
    const deadline = Date.now() + TARGET_TIMEOUT_MS;
    const source = mobile ? MOBILE_STEPS : STEPS;

    const poll = window.setInterval(() => {
      if (cancelled) return;

      const applicable = STEPS.filter((step) => {
        if (step.audience === 'staff' && !isStaff) return false;
        return isVisible(findTarget(step.target));
      });

      const mobileMenu = mobile && isVisible(findTarget('mobile-menu'));
      const mobileApplicable = source.filter((step) => {
        if (step.audience === 'staff' && !isStaff) return false;
        if (step.target === 'mobile-menu') return mobileMenu;
        // Keep menu destinations in the sequence until the menu is opened.
        return true;
      });

      // At least two steps, or it is not a tour — a single highlighted button is
      // noise rather than an introduction.
      if ((mobile && mobileApplicable.length >= 2) || (!mobile && applicable.length >= 2)) {
        window.clearInterval(poll);
        startedRef.current = true;
        setIndex(0);
        setSteps(mobile ? mobileApplicable : applicable);
        return;
      }

      if (Date.now() > deadline) {
        window.clearInterval(poll);
        // Deliberately *not* marked as seen: the elements were missing rather
        // than skipped, so the next visit should try again.
      }
    }, 250);

    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.removeEventListener('resize', updateViewport);
    };
    // `profile` is a dependency because `isStaff` derives from it, and the
    // navigation this measures is not rendered until it arrives.
  }, [isAuthenticated, isStaff, mobile, profile]);

  const step = steps?.[index] ?? null;

  /**
   * Advances, and finishes on the last step.
   *
   * Deciding this in the handler rather than letting `index` run past the end and
   * catching it in an effect: an effect that calls `finish()` is a state update
   * during a render pass, and the "past the end" state would exist for a frame
   * before being cleaned up. Here the terminal click simply ends the tour.
   */
  const next = useCallback(() => {
    if (!steps) return;

    // The first mobile step is intentionally interactive. If someone presses
    // Next instead of tapping the highlighted button, open the same menu they
    // were shown; the mutation observer below then advances to its first link.
    if (mobile && step?.target === 'mobile-menu' && !isVisible(findTarget('mobile-nav-report'))) {
      findTarget('mobile-menu')?.click();
      return;
    }

    if (index + 1 >= steps.length) {
      finish();
      return;
    }
    setIndex((current) => current + 1);
  }, [finish, index, mobile, step, steps]);

  /**
   * Measure the current target.
   *
   * `useLayoutEffect` so the highlight is positioned before the browser paints;
   * in a plain effect the ring appears at the top-left for one frame and then
   * jumps, which reads as a glitch.
   */
  useLayoutEffect(() => {
    if (!step) return undefined;

    const measure = () => {
      const element = findTarget(step.target);
      if (!element) {
        // A closed mobile menu is recoverable: open it and measure again when
        // React inserts the menu targets. Other missing targets are skipped.
        if (mobile && step.target.startsWith('mobile-nav-')) {
          const menu = findTarget('mobile-menu');
          if (menu?.getAttribute('aria-expanded') !== 'true') menu?.click();
          return;
        }
        setIndex((current) => current + 1);
        return;
      }

      if (!isVisible(element)) return;

      // Long admin menus scroll inside the header rather than the page. Bring
      // the current link into that scrollport before measuring, otherwise the
      // ring can be mathematically correct but physically outside the viewport.
      const boxBeforeScroll = element.getBoundingClientRect();
      if (boxBeforeScroll.top < 12 || boxBeforeScroll.bottom > window.innerHeight - 12) {
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }

      const box = element.getBoundingClientRect();
      setRect({ top: box.top, left: box.left, width: box.width, height: box.height });
    };

    measure();

    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    const observer = new MutationObserver(measure);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'class', 'style'],
    });
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      observer.disconnect();
    };
  }, [mobile, step]);

  // Once the hamburger has opened, move from the invitation to the first real
  // destination. MutationObserver catches the menu being mounted without
  // coupling the tour to Layout's private `menuOpen` state.
  useEffect(() => {
    if (!mobile || !steps || step?.target !== 'mobile-menu') return undefined;

    const advanceWhenOpen = () => {
      if (isVisible(findTarget('mobile-nav-report'))) setIndex(1);
    };
    const observer = new MutationObserver(advanceWhenOpen);
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-expanded', 'class', 'style'],
    });
    advanceWhenOpen();
    return () => observer.disconnect();
  }, [mobile, step, steps]);

  // Focus the card so the tour is keyboard-operable from the moment it opens,
  // and so a screen reader announces it.
  useEffect(() => {
    if (step) dialogRef.current?.focus();
  }, [step]);

  useEffect(() => {
    if (!steps) return undefined;

    const onKeyDown = (event) => {
      if (event.key === 'Escape') finish();
      if (event.key === 'Enter' || event.key === 'ArrowRight') next();
    };

    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [steps, finish, next]);

  if (!steps || !step || !rect) return null;

  /*
   * The card goes below the target, or above it when there is no room, and is
   * clamped to the viewport. On a phone the nav items sit close to both edges,
   * which is exactly where an unclamped tooltip ends up off-screen.
   */
  const CARD_WIDTH = Math.min(300, Math.max(1, window.innerWidth - 24));
  const CARD_MAX_HEIGHT = Math.min(320, Math.max(120, window.innerHeight - 24));
  const CARD_ESTIMATED_HEIGHT = 190;
  const below = rect.top + rect.height + 12;
  const above = rect.top - CARD_ESTIMATED_HEIGHT - 12;
  const preferredTop = below + CARD_ESTIMATED_HEIGHT <= window.innerHeight - 12 ? below : above;
  const top = Math.min(
    Math.max(12, preferredTop),
    Math.max(12, window.innerHeight - CARD_MAX_HEIGHT - 12)
  );

  const cardStyle = {
    width: `${CARD_WIDTH}px`,
    top: `${top}px`,
    left: `${Math.min(
      Math.max(12, rect.left + rect.width / 2 - CARD_WIDTH / 2),
      Math.max(12, window.innerWidth - CARD_WIDTH - 12)
    )}px`,
  };

  return (
    <>
      {/*
        The dimmer. A single element with a transparent hole would need an SVG
        mask; four rectangles around the target achieve the same thing with no
        mask and no clipping surprises, and the whole layer is
        `pointer-events-none` so the page underneath stays interactive — a tour
        that blocks the thing it is pointing at teaches nothing.
      */}
      <div className="pointer-events-none fixed inset-0 z-[80]" aria-hidden="true">
        <div className="absolute inset-x-0 top-0 bg-slate-900/60" style={{ height: rect.top }} />
        <div
          className="absolute inset-x-0 bottom-0 bg-slate-900/60"
          style={{ top: rect.top + rect.height }}
        />
        <div
          className="absolute left-0 bg-slate-900/60"
          style={{ top: rect.top, height: rect.height, width: rect.left }}
        />
        <div
          className="absolute right-0 bg-slate-900/60"
          style={{ top: rect.top, height: rect.height, left: rect.left + rect.width }}
        />

        {/* The ring around the target itself, in the portal's accent yellow so
            it reads against both the green header and a white page. */}
        <div
          className="absolute rounded-lg ring-2 ring-[#FAF92A]"
          style={{
            top: rect.top - 2,
            left: rect.left - 2,
            width: rect.width + 4,
            height: rect.height + 4,
          }}
        />
      </div>

      <div
        ref={dialogRef}
        role="dialog"
        // Not modal: the page stays usable, and the tour is a guide rather than
        // a gate. `aria-modal="true"` would tell a screen reader the rest of the
        // page is unavailable, which would be untrue.
        aria-modal="false"
        aria-labelledby="tour-title"
        tabIndex={-1}
        style={cardStyle}
         className="fixed z-[81] max-h-[calc(100dvh-24px)] overflow-y-auto rounded-xl border border-slate-200 bg-white p-4 shadow-2xl focus:outline-none dark:border-slate-700 dark:bg-slate-900"
      >
        <div className="flex items-start justify-between gap-2">
          <h2 id="tour-title" className="text-sm font-semibold text-slate-900 dark:text-white">
            {step.title}
          </h2>
          <button
            type="button"
            onClick={finish}
            aria-label="Skip the tour"
            className="-mr-1 -mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X size={16} />
          </button>
        </div>

        <p className="mt-1.5 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
          {step.body}
        </p>

        <div className="mt-3 flex items-center justify-between gap-3">
          <span className="text-[0.7rem] text-slate-400 dark:text-slate-500">
            {index + 1} of {steps.length}
          </span>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={finish}
              className="min-h-9 rounded-lg px-2 text-xs font-medium text-slate-500 hover:underline dark:text-slate-400"
            >
              Skip
            </button>
            <button
              type="button"
              onClick={next}
              className="flex min-h-9 items-center gap-1.5 rounded-lg bg-[#006633] px-3 text-xs font-semibold text-white hover:brightness-110"
            >
              {index + 1 === steps.length ? 'Done' : 'Next'}
              {index + 1 < steps.length && <ArrowRight size={13} />}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
