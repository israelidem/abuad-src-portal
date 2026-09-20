/**
 * The full-screen maintenance notice.
 *
 * Shown to everyone except the DEV role while maintenance mode is on (see
 * App.jsx's MaintenanceGate). It is deliberately a whole-page takeover rather
 * than the thin banner used previously: the requirement is that ordinary users
 * cannot use the portal during maintenance, not merely that writes are refused.
 *
 * The animation is CSS-only — a slow orbiting gear and a breathing gradient —
 * so it costs nothing to load and respects `prefers-reduced-motion` through the
 * `motion-reduce:` variants. Branding comes from the live portal settings so a
 * renamed portal is named correctly here too, and no technical detail is shown.
 */

import { Wrench } from 'lucide-react';

import Logo from './Logo.jsx';

export default function MaintenanceScreen({ portalName, message, description }) {
  const name = portalName || 'ABUAD SRC Portal';

  return (
    <main
      role="alert"
      aria-live="polite"
      className="relative flex min-h-[100dvh] flex-col items-center justify-center overflow-hidden bg-slate-950 px-6 py-12 text-center text-white"
    >
      {/* Ambient gradient wash. Sits behind everything and breathes slowly.
          Purely decorative, so it is hidden from assistive tech and stilled
          for anyone who asked for reduced motion. */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-70 motion-safe:animate-pulse"
        style={{
          background:
            'radial-gradient(60rem 60rem at 50% -10%, rgba(0,102,51,0.35), transparent 60%), radial-gradient(40rem 40rem at 80% 110%, rgba(16,185,129,0.18), transparent 60%)',
        }}
      />

      <div className="relative z-10 flex w-full max-w-md flex-col items-center">
        <div className="relative mb-8 flex h-28 w-28 items-center justify-center">
          {/* Orbiting ring. */}
          <span
            aria-hidden="true"
            className="absolute inset-0 rounded-full border border-emerald-400/30 motion-safe:animate-spin"
            style={{ animationDuration: '9s' }}
          />
          <span
            aria-hidden="true"
            className="absolute inset-2 rounded-full border border-dashed border-emerald-300/40 motion-safe:animate-spin"
            style={{ animationDuration: '14s', animationDirection: 'reverse' }}
          />
          <span className="relative flex h-16 w-16 items-center justify-center rounded-2xl bg-[#006633] shadow-lg shadow-emerald-900/40">
            <Wrench
              size={30}
              aria-hidden="true"
              className="text-white motion-safe:animate-bounce"
              style={{ animationDuration: '2.4s' }}
            />
          </span>
        </div>

        <div className="mb-5 flex items-center gap-2 text-sm font-medium text-emerald-300">
          <Logo size="sm" />
          <span className="truncate">{name}</span>
        </div>

        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
          We&apos;re making things better
        </h1>

        <p className="mt-3 text-sm leading-relaxed text-slate-300">
          {message ||
            `${name} is temporarily unavailable while we carry out scheduled maintenance. Thanks for your patience — please check back shortly.`}
        </p>

        {description && (
          <p className="mt-4 text-xs leading-relaxed text-slate-400">{description}</p>
        )}

        {/* A calm activity strip, so the page never looks frozen. */}
        <div
          aria-hidden="true"
          className="mt-8 h-1 w-40 overflow-hidden rounded-full bg-white/10"
        >
          <span
            className="block h-full w-1/3 rounded-full bg-emerald-400 motion-safe:animate-pulse"
            style={{ animationDuration: '1.8s' }}
          />
        </div>
      </div>
    </main>
  );
}
