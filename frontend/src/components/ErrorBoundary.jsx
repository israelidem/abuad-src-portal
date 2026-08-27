/**
 * Error boundary.
 *
 * Without one, a render error anywhere unmounts the whole tree and the user gets
 * a blank white page with no explanation. This catches it and offers a way back.
 *
 * Must be a class — React has no hook equivalent for componentDidCatch.
 *
 * REPORTING
 * ------------------------------------------------------------
 * This used to say "This has been logged" and then only call `console.error`,
 * which meant the claim was false: a blank page on a student's phone left no
 * trace anywhere a maintainer could read. It now posts the crash to
 * `POST /api/client-errors`, which lands in the same buffer the DEV console's
 * Global Error Log reads, so browser crashes and server 5xx responses appear in
 * one list.
 *
 * The report is fire-and-forget and cannot itself throw. An error boundary that
 * fails while handling an error shows the user nothing at all, so every part of
 * the reporting path is wrapped and failure is silent.
 */

import { Component } from 'react';
import { AlertTriangle } from 'lucide-react';

/** Sent once per mounted boundary — a crash loop must not become a flood. */
const REPORT_LIMIT = 3;

export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
    this.reportCount = 0;
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    // Kept: the console is still the fastest way to see this while developing.
    console.error('[ErrorBoundary]', error, info?.componentStack);

    this.report(error, info);
  }

  /**
   * Sends the crash to the API.
   *
   * Uses `fetch` directly rather than the api client for two reasons: the api
   * client attaches a Supabase token, which involves an async refresh that can
   * itself fail during a broken render, and a report from a signed-out visitor
   * is still worth having. The server reads the session if one is present.
   */
  report(error, info) {
    if (this.reportCount >= REPORT_LIMIT) return;
    this.reportCount += 1;

    try {
      const base = import.meta.env.VITE_API_URL || 'http://localhost:5000';

      const body = {
        message: String(error?.message ?? 'Unknown render error').slice(0, 500),
        name: String(error?.name ?? 'Error').slice(0, 120),
        stack: error?.stack ? String(error.stack).slice(0, 4000) : undefined,
        componentStack: info?.componentStack
          ? String(info.componentStack).slice(0, 4000)
          : undefined,
        // Path only. The query string can carry a student's search term, and a
        // crash report is not a reason to start collecting those.
        path: `${window.location.pathname}`.slice(0, 300),
        appVersion: import.meta.env.VITE_APP_VERSION || undefined,
      };

      /*
       * `keepalive` so the report survives the navigation that "Go home"
       * triggers, and a catch that does nothing: if reporting fails the user
       * still needs the recovery UI below, and a second error thrown from here
       * would replace it with a blank page.
       */
      fetch(`${base}/api/client-errors`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Reporting is best-effort by design.
    }
  }

  handleReset = () => {
    this.setState({ error: null });
  };

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 px-4 dark:bg-slate-900">
        <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <AlertTriangle className="mx-auto mb-4 text-amber-500" size={40} />
          <h1 className="mb-2 text-xl font-semibold text-slate-900 dark:text-white">
            Something went wrong
          </h1>
          <p className="mb-6 text-sm text-slate-600 dark:text-slate-400">
            This page failed to load. The problem has been reported — please try again.
          </p>

          {import.meta.env.DEV && (
            <pre className="mb-6 max-h-40 overflow-auto rounded bg-slate-100 p-3 text-left text-xs text-red-700 dark:bg-slate-800 dark:text-red-300">
              {error.message}
            </pre>
          )}

          <div className="flex justify-center gap-3">
            <button
              type="button"
              onClick={this.handleReset}
              className="min-h-11 rounded-lg border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:border-slate-700"
            >
              Try again
            </button>
            <button
              type="button"
              onClick={() => window.location.assign('/')}
              className="min-h-11 rounded-lg bg-[#006633] px-4 py-2 text-sm font-semibold text-white hover:brightness-110"
            >
              Go home
            </button>
          </div>
        </div>
      </div>
    );
  }
}
