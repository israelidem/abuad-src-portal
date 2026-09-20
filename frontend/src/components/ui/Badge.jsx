/**
 * Pill badge.
 *
 * Promoted out of TicketCard, where it was defined inline, so status and
 * urgency chips, category tags and the private/overdue markers all share one
 * shape. The colour comes from the caller (see lib/constants.js) via
 * `className`, which keeps the semantic palette in one place.
 */

export default function Badge({ children, className = '' }) {
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${className}`}
    >
      {children}
    </span>
  );
}
