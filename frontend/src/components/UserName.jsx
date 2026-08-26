/**
 * The one place a person's name is rendered.
 *
 * Before this component there were eighteen bare `{user.fullName}`
 * interpolations and three hand-rolled role pills, one of which labelled
 * SUPER_ADMIN as "SRC Rep" because it only special-cased 'ADMIN'. Adding a
 * verification badge to eighteen call sites individually would have
 * reproduced that class of bug immediately, so the name and its badge are
 * now a single unit.
 *
 * DESIGN
 *
 * One mark, not five. A verification badge answers a single question — "is
 * this actually the SRC?" — and the recognisable thing about the pattern on
 * every platform that uses it is that the mark is always the same shape.
 * Giving each role its own glyph would turn a badge into a legend nobody
 * reads, so REP, ADMIN and SUPER_ADMIN share one tick in the portal's
 * forest green and differ only in the label a hover or a screen reader
 * gets.
 *
 * DEV is the exception and gets its own mark. It is not a rank above
 * SUPER_ADMIN in the council's hierarchy; it is a different kind of account
 * entirely — the person who maintains the software — and reusing the SRC
 * tick for it would say something untrue.
 *
 * Students get nothing. A badge everyone has communicates nothing, and the
 * absence is what carries the meaning.
 */

import { BadgeCheck, Code2 } from 'lucide-react';

import { roleLabel } from '../lib/roles.js';

/**
 * How each verified role is drawn. The *set* of verified roles is
 * VERIFIED_ROLES in lib/roles.js (mirroring backend/src/config/roles.js);
 * this map only decides the icon and tone for each one.
 *
 * The server decides who is verified. `role` arrives on the author object
 * from the API; it is never inferred client-side, so a student cannot award
 * themselves a badge by editing local state. The worst a tampered client can
 * do is show its own user a badge that nobody else sees.
 *
 * DEV gets a distinct mark rather than the shared green tick: it is not an
 * SRC office, and a reader should be able to tell the maintainer from an
 * elected representative at a glance.
 */
const BADGES = {
  REP: {
    Icon: BadgeCheck,
    label: 'SRC Representative',
    className: 'text-[#006633] dark:text-green-400',
  },
  ADMIN: {
    Icon: BadgeCheck,
    label: 'SRC Admin',
    className: 'text-[#006633] dark:text-green-400',
  },
  SUPER_ADMIN: {
    Icon: BadgeCheck,
    label: 'SRC Super Admin',
    className: 'text-[#006633] dark:text-green-400',
  },
  DEV: {
    Icon: Code2,
    label: 'Portal Developer',
    className: 'text-indigo-500 dark:text-indigo-400',
  },
};

/**
 * Which badge a role gets, or null.
 *
 * Module-local, and no longer exported. It was exported alongside the two
 * components in this file, which breaks Fast Refresh: React cannot tell whether
 * a change to a plain function is safe to hot-swap, so it reloads the tree and
 * every open form loses its state. Nothing outside this file used it.
 *
 * The `ROLE_LABELS` re-export that sat here has gone for the same reason. It was
 * a shim for importers that had already moved to lib/roles.js — which is where
 * every current consumer, including the developer console, imports it from.
 */
const badgeFor = (role) => BADGES[role] ?? null;

/**
 * The badge on its own, for the rare spot that already renders a name and
 * only needs the mark appended.
 *
 * The tooltip lives on the wrapping <span>, not as an SVG <title> child:
 * whether an icon library forwards children into its <svg> is an
 * implementation detail, and a `title` attribute on a span is not.
 *
 * Accessibility: the icon is `aria-hidden` and the meaning is carried by
 * adjacent `.sr-only` text. An <svg role="img" aria-label> is announced
 * inconsistently across screen readers; real text is read reliably
 * everywhere.
 */
export function VerifiedBadge({ role, size = 13, className = '' }) {
  const badge = badgeFor(role);
  if (!badge) return null;

  const { Icon, label, className: tone } = badge;

  return (
    <span className={`inline-flex items-center ${className}`} title={`Verified ${label}`}>
      <Icon size={size} className={`shrink-0 ${tone}`} aria-hidden="true" />
      <span className="sr-only">{`(verified ${label})`}</span>
    </span>
  );
}

/**
 * Name + badge.
 *
 * @param user          `{ fullName, role }` from the API. Null/undefined is
 *                      expected and renders `fallback` — anonymous tickets
 *                      and system-generated timeline events both arrive
 *                      that way, so this is a normal path, not an error.
 * @param fallback      Shown when there is no user. "Anonymous" for
 *                      authored content, "System" for timeline events.
 * @param italicFallback Anonymous authorship reads better in italics, which
 *                      is what TicketDetail already did by hand.
 * @param showRoleLabel Adds the text pill ("Admin", "SRC Rep") next to the
 *                      badge. Off by default — the badge alone is enough in
 *                      a dense list, and the pill is for surfaces where the
 *                      exact role matters, like the comment thread.
 */
export default function UserName({
  user,
  fallback = 'Anonymous',
  italicFallback = false,
  showRoleLabel = false,
  className = '',
}) {
  const name = user?.fullName?.trim();

  if (!name) {
    return (
      <span className={`${italicFallback ? 'italic' : ''} ${className}`.trim()}>{fallback}</span>
    );
  }

  const badge = badgeFor(user?.role);

  return (
    // inline-flex with `align-middle` keeps the badge on the text baseline
    // without the line-height jump a raw inline <svg> causes. `min-w-0` and
    // the inner `truncate` mean a very long name shortens instead of
    // pushing the badge — or the whole header row — off the screen, which
    // is the mobile overflow failure this component would otherwise add to
    // eighteen places at once.
    <span className={`inline-flex min-w-0 max-w-full items-center gap-1 align-middle ${className}`}>
      <span className="truncate">{name}</span>
      {badge && <VerifiedBadge role={user.role} />}
      {showRoleLabel && badge && (
        <span className="shrink-0 text-[11px] font-medium text-slate-500 dark:text-slate-400">
          {roleLabel(user.role)}
        </span>
      )}
    </span>
  );
}
