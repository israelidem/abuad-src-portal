/**
 * Public landing page.
 *
 * Shows live counts so the board looks active to a first-time visitor,
 * and degrades quietly to zeros if the stats call fails.
 */

import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight, ShieldCheck, Clock, Users } from 'lucide-react';
import { ticketApi } from '../lib/api.js';
import { useAuth } from '../context/AuthContext.jsx';

const POINTS = [
  {
    icon: ShieldCheck,
    title: 'Report anonymously',
    body: 'Raise sensitive issues without your name attached to them.',
  },
  {
    icon: Clock,
    title: 'Track every step',
    body: 'Each issue has a target resolution time and a public timeline.',
  },
  {
    icon: Users,
    title: 'Back what matters',
    body: 'Upvote issues so the SRC can see what affects the most students.',
  },
];

export default function Home() {
  const { isAuthenticated } = useAuth();
  const [stats, setStats] = useState(null);

  useEffect(() => {
    // Public counts; failure just hides the tiles.
    //
    // Aborted on unmount so a fast navigation away does not leave a response
    // in flight to be parsed and thrown away, and does not set state on an
    // unmounted component. `/api/tickets/stats` is the most expensive read in
    // the portal (five whole-table aggregates), which is also why it now
    // carries a 30s cache header — see backend/src/routes/ticketRoutes.js.
    const controller = new AbortController();

    ticketApi
      .stats({ signal: controller.signal })
      .then(setStats)
      .catch(() => {
        if (!controller.signal.aborted) setStats(null);
      });

    return () => controller.abort();
  }, []);

  return (
    <div>
      {/*
        Hero.

        Previously a flat forest-green block. Now a deeper gradient with a
        subtle radial highlight and a thin accent-yellow rule under the
        heading, so the one place the brand's two colours meet reads as a
        deliberate identity rather than a coloured rectangle. The gradient and
        overlay are pure CSS — no image, no extra request.
      */}
      <section className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-brand-700 via-brand to-brand-600 px-6 py-20 text-center text-white shadow-e3 ring-1 ring-brand-900/20 sm:px-12">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(ellipse_at_top,rgba(250,249,42,0.16),transparent_55%)]"
        />
        {/* A faint gold arc in the lower corner echoes the header hairline so
            the two brand colours meet in more than one place, without turning
            the hero into a pattern. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-24 -right-16 h-64 w-64 rounded-full bg-accent/10 blur-2xl"
        />
        <div className="relative">
          <h1 className="mx-auto mb-4 max-w-2xl text-4xl font-bold leading-[1.05] sm:text-6xl">
            Campus problems, tracked until they&apos;re fixed
          </h1>
          <span aria-hidden="true" className="mx-auto mb-6 block h-1 w-16 rounded-full bg-accent" />
          <p className="mx-auto mb-8 max-w-xl text-base text-white/85 sm:text-lg">
            Report an issue to the Students&apos; Representative Council and follow it from submission
            to resolution.
          </p>

          <div className="flex flex-wrap justify-center gap-3">
            <Link
              to={isAuthenticated ? '/tickets/new' : '/signup'}
              className="focus-ring flex items-center gap-2 rounded-lg bg-accent px-6 py-3 text-sm font-semibold text-brand shadow-sm transition-transform hover:-translate-y-0.5 hover:bg-accent-hover"
            >
              {isAuthenticated ? 'Report an issue' : 'Get started'}
              <ArrowRight size={16} />
            </Link>
            <Link
              to="/tickets"
              className="focus-ring rounded-lg border border-white/30 px-6 py-3 text-sm font-semibold hover:bg-white/10"
            >
              Browse issues
            </Link>
          </div>
        </div>
      </section>

      {stats && (
        <dl className="mt-6 grid grid-cols-3 gap-4">
          {[
            ['Reported', stats.total],
            ['Resolved', stats.byStatus?.RESOLVED ?? 0],
            ['In progress', stats.byStatus?.IN_PROGRESS ?? 0],
          ].map(([label, value]) => (
            <div
              key={label}
              className="rounded-2xl border border-slate-200/80 bg-white p-5 text-center shadow-e1 dark:border-slate-800 dark:bg-slate-900"
            >
              <dd className="text-3xl font-bold tracking-tight text-brand dark:text-brand-light">{value ?? 0}</dd>
              <dt className="mt-1 text-xs font-medium text-slate-500 dark:text-slate-400">{label}</dt>
            </div>
          ))}
        </dl>
      )}

      <section className="mt-10 grid gap-5 sm:grid-cols-3">
        {POINTS.map(({ icon: Icon, title, body }) => (
          <div
            key={title}
            className="card-interactive rounded-2xl border border-slate-200/80 bg-white p-6 shadow-e1 dark:border-slate-800 dark:bg-slate-900"
          >
            <span className="mb-4 inline-flex h-12 w-12 items-center justify-center rounded-xl bg-brand/10 text-brand ring-1 ring-brand/10 dark:bg-brand-light/10 dark:text-brand-light dark:ring-brand-light/10">
              <Icon size={22} aria-hidden="true" />
            </span>
            <h2 className="mb-1.5 text-lg font-semibold text-slate-900 dark:text-white">{title}</h2>
            <p className="text-sm leading-relaxed text-slate-600 dark:text-slate-400">{body}</p>
          </div>
        ))}
      </section>
    </div>
  );
}
