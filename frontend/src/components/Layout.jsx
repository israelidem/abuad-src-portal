/**
 * Application shell — header, navigation, footer.
 *
 * Nav links are filtered by role, but that's presentation only; the
 * matching routes are guarded and the API re-checks on every request.
 */

import { useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import {
  LayoutDashboard,
  ListChecks,
  Megaphone,
  PlusCircle,
  Shield,
  User,
  LogOut,
  Menu,
  X,
  BarChart3,
  Users,
  Settings,
  ShieldAlert,
  ChevronDown,
  Building2,
  Code2,
  MessageSquareWarning,
  Star,
  Terminal,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext.jsx';
import { usePortalSettings } from '../hooks/usePortalSettings.js';
import Logo from './Logo.jsx';
import NotificationBell from './NotificationBell.jsx';
import ThemeToggle from './ThemeToggle.jsx';
import ContactDeveloper from './ContactDeveloper.jsx';
import UserName from './UserName.jsx';
import RatingPrompt from './RatingPrompt.jsx';
import OnboardingTour from './OnboardingTour.jsx';

const FOREST_GREEN = '#006633';

/*
 * `tour` names the element for the onboarding walkthrough.
 *
 * A name rather than a CSS selector, so a class change cannot silently break a
 * step, and so a step whose element is absent for this viewer is simply dropped —
 * see components/OnboardingTour.jsx.
 */
const NAV = [
  { to: '/dashboard', label: 'Dashboard', icon: LayoutDashboard, access: 'auth', tour: 'nav-dashboard' },
  { to: '/tickets', label: 'Issues', icon: ListChecks, access: 'public', tour: 'nav-issues' },
  { to: '/announcements', label: 'News', icon: Megaphone, access: 'public' },
  { to: '/tickets/new', label: 'Report', icon: PlusCircle, access: 'auth', tour: 'nav-report' },
  /**
   * §9. Sits beside "Report" deliberately: the two are adjacent in the
   * user's mind ("something is wrong") and putting them side by side is
   * what makes the labels do the disambiguating — "Report" raises an SRC
   * issue, "Feedback" reports a fault in the website itself.
   */
  { to: '/feedback', label: 'Feedback', icon: MessageSquareWarning, access: 'auth', tour: 'nav-feedback' },
];

/**
 * Admin pages live behind a dropdown rather than in the main bar.
 *
 * They were previously routed but linked from nowhere, which made
 * analytics, user management and the maintenance toggle reachable only
 * by typing the URL. Grouping them keeps the top bar short while still
 * surfacing them.
 */
const ADMIN_NAV = [
  { to: '/admin', label: 'Overview', icon: Shield, access: 'staff' },
  { to: '/admin/analytics', label: 'Analytics', icon: BarChart3, access: 'staff' },
  { to: '/admin/users', label: 'Users', icon: Users, access: 'staff' },
  { to: '/admin/moderation', label: 'Moderation', icon: ShieldAlert, access: 'admin' },
  /**
   * Staff, not admin: reviewing bug reports and ratings needs no ability
   * to unmask an anonymous author, so it matches the requireStaff guard on
   * GET /api/feedback rather than the stricter moderation guard.
   */
  { to: '/admin/feedback', label: 'Feedback & ratings', icon: Star, access: 'staff' },
  { to: '/admin/departments', label: 'Departments', icon: Building2, access: 'admin' },
  { to: '/admin/settings', label: 'Portal settings', icon: Settings, access: 'superadmin' },
  /**
   * The DEV Command Center.
   *
   * Sits at the bottom of the admin menu rather than in its own top-level link:
   * for the one account that can see it, it belongs with the other
   * administrative destinations, and a permanent extra item in a header that is
   * already tight on a phone would cost every other user nothing but space.
   *
   * `access: 'dev'` is the only value here that a super admin does not satisfy.
   * That is the same asymmetry as `requireDev` on the server — see DEV_ROLES in
   * lib/roles.js — and it is why this is not `access: 'superadmin'`.
   */
  { to: '/dev', label: 'Developer tools', icon: Terminal, access: 'dev' },
];

const linkClass = ({ isActive }) =>
  `flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
    isActive ? 'bg-white/15 text-white' : 'text-white/75 hover:bg-white/10 hover:text-white'
  }`;

/** Desktop-only dropdown grouping the admin pages. */
function AdminMenu({ items }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  // Close on outside click and on Escape, so the panel can't be left
  // hanging over the page after navigating away with the keyboard.
  useEffect(() => {
    if (!open) return undefined;

    const onPointerDown = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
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

  if (items.length === 0) return null;

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        // Named for the onboarding tour. Present only when there are admin
        // items, so a student's tour drops that step rather than pointing at
        // nothing — see components/OnboardingTour.jsx.
        data-tour="nav-admin"
        className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-white/75 transition-colors hover:bg-white/10 hover:text-white"
      >
        <Shield size={16} />
        Admin
        <ChevronDown size={14} className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
      </button>

      {open && (
        <div
          role="menu"
          className="absolute right-0 z-50 mt-1 w-52 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          {items.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === '/admin'}
              role="menuitem"
              onClick={() => setOpen(false)}
              className={({ isActive }) =>
                `flex items-center gap-2 px-3 py-2 text-sm transition-colors ${
                  isActive
                    ? 'bg-slate-100 font-medium text-slate-900 dark:bg-slate-800 dark:text-white'
                    : 'text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800'
                }`
              }
            >
              <Icon size={16} />
              {label}
            </NavLink>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * @param children The page area. Supplied by App.jsx as an `<Outlet />` wrapped
 *   in its own `<Suspense>`, so a lazy page suspends *inside* the shell rather
 *   than replacing it — the header and navigation paint immediately and only the
 *   content area shows a spinner. Falls back to a bare `<Outlet />` so the
 *   component still works if rendered as a plain layout route.
 */
export default function Layout({ children }) {
  const { isAuthenticated, isStaff, isAdmin, isSuperAdmin, canUseDevTools, profile, signOut } =
    useAuth();
  const navigate = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);

  // Lives in the shell rather than the footer so the dialog renders as a
  // sibling of <footer>, not inside it — a fixed-position child of a
  // bordered footer inherits stacking context and clips oddly on iOS.
  const [contactOpen, setContactOpen] = useState(false);

  // Public endpoint, so the banner also shows on the sign-in page — which
  // is exactly where someone who can't submit will end up looking.
  //
  // Shared through usePortalSettings rather than fetched here: the report form
  // and the signup page need the same payload, and this used to be one of three
  // independent requests for it on a single-instance API. The hook resolves them
  // all from one call — see hooks/usePortalSettings.js.
  const { settings: portalSettings } = usePortalSettings();
  const maintenance = portalSettings.maintenanceMode ? portalSettings : null;

  const visible = NAV.filter((item) => {
    if (item.access === 'public') return true;
    if (item.access === 'auth') return isAuthenticated;
    if (item.access === 'staff') return isStaff;
    return false;
  });

  // Portal settings can lock everyone out, so it stays SUPER_ADMIN-only —
  // matching RequireSuperAdmin on the route itself. The developer console is
  // narrower still: `canUseDevTools` is false for a super admin, deliberately,
  // because the console is the maintainer's surface rather than a higher admin
  // tier. Hiding it from accounts the API would refuse avoids offering a link
  // that only leads to a 403.
  const adminLinks = ADMIN_NAV.filter((item) => {
    if (item.access === 'dev') return canUseDevTools;
    if (item.access === 'superadmin') return isSuperAdmin;
    if (item.access === 'admin') return isAdmin;
    return isStaff;
  });

  const handleSignOut = async () => {
    await signOut();
    navigate('/');
  };

  return (
    <div className="app-backdrop flex min-h-screen flex-col">
      {/* Keyboard users can jump straight to content */}
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-50 focus:rounded focus:bg-white focus:px-4 focus:py-2 focus:text-sm focus:font-semibold"
      >
        Skip to content
      </a>

      {/*
        `pt-safe` and `px-safe`: index.html sets `viewport-fit=cover`, so on
        a notched iPhone the layout viewport starts *under* the status bar
        and extends into the rounded corners in landscape. Without these the
        logo sat beneath the clock and the bell was clipped by the corner
        radius. `px-safe` falls back to the 1rem the header always had, so
        nothing changes on hardware that reports no inset.
      */}
      {/*
        The header carries the one deliberate place the brand's two colours
        meet: a forest-green bar finished with a thin university-gold hairline
        along its base. The gradient (a hair darker on the left) gives the bar
        depth without an image; `backgroundColor` stays as an inline fallback so
        the bar is never bare green-less if the gradient utility is stripped.
      */}
      <header
        style={{ backgroundColor: FOREST_GREEN }}
        className="sticky top-0 z-40 border-b-2 border-accent/80 bg-gradient-to-r from-brand-700 via-brand to-brand-600 pt-safe shadow-e2"
      >
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-2 px-safe py-3">
          <Link to="/" className="flex min-w-0 items-center gap-2 text-white">
            <Logo size="sm" />
            <span className="hidden truncate font-semibold sm:block">ABUAD SRC Portal</span>
          </Link>

          <nav className="hidden items-center gap-1 md:flex" aria-label="Main">
            {visible.map(({ to, label, icon: Icon, tour }) => (
              <NavLink
                key={to}
                to={to}
                className={linkClass}
                end={to === '/tickets'}
                data-tour={tour}
              >
                <Icon size={16} />
                {label}
              </NavLink>
            ))}
            <AdminMenu items={adminLinks} />
          </nav>

          <div className="hidden items-center gap-2 md:flex">
            <ThemeToggle />

            {isAuthenticated ? (
              <>
                {/* Signed-in only — the endpoint is per-user and 401s
                    without a session. */}
                <span data-tour="notification-bell">
                  <NotificationBell />
                </span>
                <Link
                  to="/profile"
                  className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-white/75 hover:bg-white/10 hover:text-white"
                >
                  <User size={16} />
                  <UserName
                    user={profile}
                    fallback="Profile"
                    className="max-w-[10rem] text-sm"
                  />
                </Link>
                <button
                  type="button"
                  onClick={handleSignOut}
                  className="flex items-center gap-2 rounded-lg px-3 py-2 text-sm text-white/75 hover:bg-white/10 hover:text-white"
                >
                  <LogOut size={16} />
                  Sign out
                </button>
              </>
            ) : (
              <>
                <Link
                  to="/login"
                  className="rounded-lg px-3 py-2 text-sm font-medium text-white/85 hover:bg-white/10"
                >
                  Sign in
                </Link>
                <Link
                  to="/signup"
                  className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-brand hover:brightness-95"
                >
                  Create account
                </Link>
              </>
            )}
          </div>

          {/*
            Mobile header controls.
            ----------------------
            The bell used to live only in the `hidden md:flex` cluster
            above, so below 768px it was display:none — and the collapsed
            menu never rendered it either. On a phone the notification
            feature simply did not exist, which is the reported bug.

            It sits outside the collapsible menu deliberately: an unread
            badge is only useful if it is visible without first opening a
            menu, and it is the one control students check most often.
          */}
          <div className="flex items-center gap-1 md:hidden">
             {isAuthenticated && (
               <span data-tour="mobile-notification-bell">
                 <NotificationBell />
               </span>
             )}

            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              // h-11/w-11 to match the bell: two adjacent 44px targets
              // cannot be mis-tapped for one another the way a 34px pair
              // can.
              className="flex h-11 w-11 items-center justify-center rounded-lg text-white"
              aria-label={menuOpen ? 'Close menu' : 'Open menu'}
              aria-expanded={menuOpen}
              aria-controls="mobile-nav"
              data-tour="mobile-menu"
            >
              {menuOpen ? <X size={22} /> : <Menu size={22} />}
            </button>
          </div>

        </div>

        {menuOpen && (
          <nav
            id="mobile-nav"
            /*
             * Scrollable, and capped to the space actually below the header.
             *
             * A developer sees eleven nav items — six portal links plus five
             * admin ones including the console — and on a phone that pushed
             * "Sign out" and the theme toggle off the bottom of the screen with
             * no way to reach them: the panel had no height limit, so the page
             * itself did not scroll to accommodate it.
             *
             * `100dvh` rather than `100vh` because mobile Safari's `vh` includes
             * the area behind the collapsing address bar, which is exactly the
             * strip the last item would hide under. The 4rem allowance is the
             * header this sits beneath, and `pb-safe` keeps the final item clear
             * of the home indicator.
             *
             * `overscroll-contain` stops a scroll gesture that reaches the end of
             * the menu from continuing into the page behind it.
             */
            className="max-h-[calc(100dvh-4rem)] overflow-y-auto overscroll-contain border-t border-white/10 px-safe pb-[max(1rem,env(safe-area-inset-bottom))] md:hidden"
            aria-label="Mobile"
          >

            <div className="flex flex-col gap-1 pt-3">
               {visible.map(({ to, label, icon: Icon, tour }) => (
                 <NavLink
                   key={to}
                   to={to}
                   className={linkClass}
                   onClick={() => setMenuOpen(false)}
                   end={to === '/tickets'}
                   data-tour={tour ? `mobile-${tour}` : undefined}
                >
                  <Icon size={16} />
                  {label}
                </NavLink>
              ))}

              {adminLinks.length > 0 && (
                <div className="mt-2 border-t border-white/10 pt-2">
                   <p
                     className="px-3 pb-1 text-xs font-semibold uppercase tracking-wide text-white/50"
                     data-tour="mobile-nav-admin"
                   >
                    Admin
                  </p>
                  {adminLinks.map(({ to, label, icon: Icon }) => (
                    <NavLink
                      key={to}
                      to={to}
                      end={to === '/admin'}
                      className={linkClass}
                      onClick={() => setMenuOpen(false)}
                    >
                      <Icon size={16} />
                      {label}
                    </NavLink>
                  ))}
                </div>
              )}

              <div className="mt-2 flex justify-center border-t border-white/10 pt-3">
                <ThemeToggle />
              </div>

              <div className="mt-2 border-t border-white/10 pt-2">
                {isAuthenticated ? (
                  <>
                    <NavLink to="/profile" className={linkClass} onClick={() => setMenuOpen(false)}>
                      <User size={16} />
                      <UserName user={profile} fallback="Profile" />
                    </NavLink>
                    <button
                      type="button"
                      onClick={() => {
                        setMenuOpen(false);
                        handleSignOut();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-sm text-white/75 hover:bg-white/10"
                    >
                      <LogOut size={16} />
                      Sign out
                    </button>
                  </>
                ) : (
                  <>
                    <NavLink to="/login" className={linkClass} onClick={() => setMenuOpen(false)}>
                      Sign in
                    </NavLink>
                    <NavLink to="/signup" className={linkClass} onClick={() => setMenuOpen(false)}>
                      Create account
                    </NavLink>
                  </>
                )}
              </div>
            </div>
          </nav>
        )}
      </header>

      {maintenance && (
        <div
          role="status"
          className="border-b border-amber-300 bg-amber-100 px-4 py-2 text-center text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200"
        >
          {maintenance.maintenanceMessage ||
            'The portal is in maintenance mode. You can browse, but new reports and comments are paused.'}
        </div>
      )}

      <main id="main" className="mx-auto w-full max-w-7xl flex-1 px-safe py-6">
        {children ?? <Outlet />}
      </main>

      <footer className="border-t border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto max-w-7xl px-safe py-6 pb-safe text-center text-sm text-slate-500 dark:text-slate-400">
          <p>Afe Babalola University Students&apos; Representative Council</p>
          <p className="mt-1">
            Need help? Email{' '}
            <a href="mailto:src@abuad.edu.ng" className="text-brand underline">
              src@abuad.edu.ng
            </a>
          </p>

          {/* Separate from the SRC address above on purpose: students were
              emailing the council about broken pages, which is a different
              queue from a portal bug. */}
          <p className="mt-2">
            <button
              type="button"
              onClick={() => setContactOpen(true)}
              className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-2 text-slate-600 underline decoration-1 underline-offset-2 hover:text-brand hover:no-underline focus:outline-none focus-visible:ring-2 focus-visible:ring-brand dark:text-slate-400 dark:hover:text-brand-light"
            >
              <Code2 size={14} aria-hidden="true" />
              Contact developer
            </button>
          </p>
        </div>
      </footer>

      <ContactDeveloper open={contactOpen} onClose={() => setContactOpen(false)} />

      {/*
        §10. Mounted in the shell so the timer survives navigation — a
        per-page mount would restart the countdown on every click and the
        prompt would never reach its threshold for an active user.

        It renders null unless the server says to ask, so for the vast
        majority of page views this costs one cached request and nothing
        else. Only for signed-in users: the endpoint requires a session.
      */}
      {isAuthenticated && <RatingPrompt />}

      {/*
        The first-run walkthrough.

        In the shell rather than on a page because it points at the header's own
        navigation, which is what a new account most needs explaining. It renders
        nothing at all for an account that has already seen it, so the cost to
        everybody else is one localStorage read.
      */}
      {isAuthenticated && <OnboardingTour />}
    </div>
  );
}
