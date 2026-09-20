/**
 * Route definitions.
 *
 * Replaces the previous single 1,100-line component that switched views
 * with useState. Real routes mean the back button, deep links, bookmarks
 * and refresh all behave as users expect.
 *
 * CODE SPLITTING: WHAT IS LAZY AND WHAT IS NOT
 * ------------------------------------------------------------
 * The rule is now explicit, because the previous one — "lazy-load everything" —
 * was costing more than it saved on the pages that matter most.
 *
 * **Eager**: the four pages an ordinary student actually visits (`Home`,
 * `TicketList`, `TicketDetail`, `Dashboard`). A lazy route cannot be discovered
 * by the browser until the entry chunk has executed, so it is a *serial* round
 * trip before the page can even start fetching its data. On the ticket list that
 * put a chunk download directly in front of `GET /api/tickets`, and it showed a
 * full-page spinner while it happened. These four are small — no charts, no heavy
 * dependencies — and belong in the entry bundle they were being excluded from.
 *
 * **Lazy**: everything a student never opens. The admin pages pull in Recharts
 * (about 400 kB), the DEV console pulls in thirty-five tool panels, and the auth
 * pages are visited once. Keeping those out of the student bundle is the reason
 * lazy loading is here at all, and that reasoning is unchanged.
 *
 * The measurable effect is that a student downloads *less* than before, not more:
 * the four eager pages together are a fraction of what was already being sent,
 * and vite.config.js now splits the vendor code so React and the router are
 * cached separately from application code.
 *
 * SUSPENSE PLACEMENT
 * ------------------------------------------------------------
 * `<Suspense>` is inside `<Layout>` rather than around it. Above the layout, a
 * lazy route meant the entire shell — header, navigation, theme — waited on the
 * chunk, so the app rendered as a blank spinner and then appeared all at once.
 * Inside, the shell paints immediately and only the page area waits, which is
 * both faster to first paint and far less jarring.
 */

import { lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate, Outlet, useLocation } from 'react-router-dom';

import { AuthProvider, useAuth } from './context/AuthContext.jsx';
import { ToastProvider } from './context/ToastContext.jsx';
import { ThemeProvider } from './context/ThemeContext.jsx';
import { usePortalSettings } from './hooks/usePortalSettings.js';
import ErrorBoundary from './components/ErrorBoundary.jsx';
import Layout from './components/Layout.jsx';
import MaintenanceScreen from './components/MaintenanceScreen.jsx';
import UpdatePrompt from './components/UpdatePrompt.jsx';
import { FullPageSpinner } from './components/Spinner.jsx';
import {
  RequireAuth,
  RequireStaff,
  RequireAdmin,
  RequireSuperAdmin,
  RequireDev,
  RedirectIfAuthenticated,
} from './components/RouteGuards.jsx';

/*
 * Eager: the student path. See the note above on why these are not lazy.
 */
import Home from './pages/Home.jsx';
import TicketList from './pages/TicketList.jsx';
import TicketDetail from './pages/TicketDetail.jsx';
import Dashboard from './pages/Dashboard.jsx';

/*
 * Lazy: visited once (auth), occasionally (profile, feedback, announcements), or
 * only by staff. Grouped by audience rather than alphabetically so the split is
 * legible at a glance.
 */
const Login = lazy(() => import('./pages/Login.jsx'));
const Signup = lazy(() => import('./pages/Signup.jsx'));
const ForgotPassword = lazy(() => import('./pages/ForgotPassword.jsx'));
const ResetPassword = lazy(() => import('./pages/ResetPassword.jsx'));

const NewTicket = lazy(() => import('./pages/NewTicket.jsx'));
const Profile = lazy(() => import('./pages/Profile.jsx'));
const Feedback = lazy(() => import('./pages/Feedback.jsx'));
const Announcements = lazy(() => import('./pages/Announcements.jsx'));
const TrackTicket = lazy(() => import('./pages/TrackTicket.jsx'));

/*
 * Staff and admin. These are the chunks worth keeping out of a student's
 * download: Analytics alone pulls in Recharts.
 */
const AdminDashboard = lazy(() => import('./pages/AdminDashboard.jsx'));
const Analytics = lazy(() => import('./pages/Analytics.jsx'));
const UserManagement = lazy(() => import('./pages/UserManagement.jsx'));
const Moderation = lazy(() => import('./pages/Moderation.jsx'));
const FeedbackReview = lazy(() => import('./pages/FeedbackReview.jsx'));
const DepartmentManagement = lazy(() => import('./pages/DepartmentManagement.jsx'));
const PortalSettings = lazy(() => import('./pages/PortalSettings.jsx'));

const NotFound = lazy(() => import('./pages/NotFound.jsx'));
const Forbidden = lazy(() => import('./pages/Forbidden.jsx'));

/**
 * The DEV Command Center.
 *
 * One lazy import for the shell; the thirty-five tool panels are themselves
 * lazily loaded per category inside it. Nothing here is downloaded by a student
 * or by an admin — the same reasoning that keeps Recharts out of the student
 * bundle, applied to a console that only one account can open.
 */
const DevConsole = lazy(() => import('./pages/dev/DevConsole.jsx'));
const DevToolView = lazy(() => import('./pages/dev/DevToolView.jsx'));

/**
 * The shell, with the page area behind its own Suspense boundary.
 *
 * `Layout` renders the header and navigation and puts an `<Outlet />` where the
 * page goes; this wraps that outlet so a lazy page suspends *inside* the shell
 * instead of replacing it.
 */
function LayoutWithSuspense() {
  return (
    <Layout>
      <Suspense fallback={<FullPageSpinner />}>
        <Outlet />
      </Suspense>
    </Layout>
  );
}

/**
 * Whole-portal maintenance gate.
 *
 * When maintenance mode is on, everyone except the DEV role sees the full
 * maintenance screen instead of the app — a student cannot slip past it by
 * visiting another route, which the thin banner it replaces allowed. DEV keeps
 * full access because DEV owns the emergency toggle and must be able to lift it.
 *
 * The `/login` route stays reachable so a developer can sign in to do exactly
 * that; RedirectIfAuthenticated then sends an already-signed-in DEV onward. The
 * server enforces the same rule (middleware/maintenance.js), so this is the UX
 * half of a control that cannot be bypassed by hiding the screen.
 */
function MaintenanceGate({ children }) {
  const { settings } = usePortalSettings();
  const { isDev } = useAuth();
  const location = useLocation();

  const onLogin = location.pathname === '/login';

  if (settings.maintenanceMode && !isDev && !onLogin) {
    return (
      <MaintenanceScreen
        portalName={settings.portalName}
        message={settings.maintenanceMessage}
        description={settings.portalDescription}
      />
    );
  }

  return children;
}

export default function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        {/* Theme sits outermost: it must apply even if auth or the API fail. */}
        <ThemeProvider>
          <AuthProvider>
            <ToastProvider>
              {/* Inside ToastProvider (it needs useToast) but outside the
                  route tree, so a waiting update can still be announced while
                  a lazy route is loading. */}
              <UpdatePrompt />

              <MaintenanceGate>
              <Routes>
                <Route element={<LayoutWithSuspense />}>
                  {/* Public */}
                  <Route index element={<Home />} />
                  <Route path="tickets" element={<TicketList />} />
                  <Route path="announcements" element={<Announcements />} />
                  <Route path="track" element={<TrackTicket />} />

                  {/* Before /tickets/:id, or "new" is read as an id. */}
                  <Route path="tickets/new" element={<RequireAuth />}>
                    <Route index element={<NewTicket />} />
                  </Route>
                  <Route path="tickets/:id" element={<TicketDetail />} />

                  <Route
                    path="login"
                    element={
                      <RedirectIfAuthenticated>
                        <Login />
                      </RedirectIfAuthenticated>
                    }
                  />
                  <Route
                    path="signup"
                    element={
                      <RedirectIfAuthenticated>
                        <Signup />
                      </RedirectIfAuthenticated>
                    }
                  />
                  <Route path="forgot-password" element={<ForgotPassword />} />
                  {/* Reached from the emailed link — stays open by design */}
                  <Route path="reset-password" element={<ResetPassword />} />

                  {/* Signed in */}
                  <Route element={<RequireAuth />}>
                    <Route path="dashboard" element={<Dashboard />} />
                    <Route path="profile" element={<Profile />} />
                    {/* Signed-in only: every report is attributed, which is
                        what makes the per-user daily cap enforceable. */}
                    <Route path="feedback" element={<Feedback />} />
                  </Route>

                  {/* REP and ADMIN */}
                  <Route element={<RequireStaff />}>
                    <Route path="admin" element={<AdminDashboard />} />
                    <Route path="admin/analytics" element={<Analytics />} />
                    <Route path="admin/users" element={<UserManagement />} />
                    {/* Staff-level: matches requireStaff on GET /api/feedback.
                        Reviewing bug reports needs no unmasking ability, so it
                        does not belong behind the stricter admin guard. */}
                    <Route path="admin/feedback" element={<FeedbackReview />} />
                  </Route>

                  {/* ADMIN only — the moderation queue can unmask an
                      anonymous author, so a REP must not reach it. */}
                  <Route element={<RequireAdmin />}>
                    <Route path="admin/moderation" element={<Moderation />} />
                    {/* Admin, not staff: creating and retiring departments
                        reshapes where every future report is routed, which
                        matches the requireAdmin guard already on the API. */}
                    <Route path="admin/departments" element={<DepartmentManagement />} />
                  </Route>

                  {/* SUPER_ADMIN only — can lock everyone out */}
                  <Route element={<RequireSuperAdmin />}>
                    <Route path="admin/settings" element={<PortalSettings />} />
                  </Route>

                  {/*
                    DEV only — the Command Center.
                    ----------------------------
                    Deliberately not nested under /admin. It is not a deeper tier
                    of portal administration: a SUPER_ADMIN cannot open it, which
                    would read as an inconsistency if it sat inside the admin
                    section. `RequireDev` is the only guard here that the rank
                    hierarchy does not satisfy.

                    Two paths, one shell. `/dev` is the Command Center and
                    `/dev/:toolId` is every other tool, resolved from the shared
                    registry — so adding a tool changes no routing.

                    This guard is a courtesy. Every /api/dev endpoint sits behind
                    `requireDev` on the server, applied once at the router in
                    backend/src/routes/dev/index.js, so removing this guard in the
                    browser yields a console full of 403s rather than access.
                  */}
                  <Route element={<RequireDev />}>
                    <Route path="dev" element={<DevConsole />}>
                      <Route index element={<DevToolView />} />
                      <Route path=":toolId" element={<DevToolView />} />
                    </Route>
                  </Route>

                  <Route path="403" element={<Forbidden />} />
                  <Route path="404" element={<NotFound />} />
                  <Route path="*" element={<Navigate to="/404" replace />} />
                </Route>
              </Routes>
              </MaintenanceGate>
            </ToastProvider>
          </AuthProvider>
        </ThemeProvider>
      </BrowserRouter>
    </ErrorBoundary>
  );
}
