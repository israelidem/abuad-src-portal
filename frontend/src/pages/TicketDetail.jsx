/**
 * Single ticket: full description, attachments, timeline and comments.
 *
 * Staff controls (status, assignment, internal notes) render only for
 * REP/ADMIN — and the API enforces the same rules, so hiding them is
 * convenience, not security.
 */

import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft,
  MapPin,
  Clock,
  ThumbsUp,
  Lock,
  Send,
  AlertCircle,
  CheckCircle2,
  Star,
  Flag,
} from 'lucide-react';

import { ticketApi } from '../lib/api.js';
import { getAttachmentUrl } from '../lib/uploads.js';
import { useAuth } from '../context/AuthContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { usePortalSettings } from '../hooks/usePortalSettings.js';
import { STATUSES, URGENCIES, CATEGORIES, timeAgo, dueLabel, formatDate } from '../lib/constants.js';
import Badge from '../components/ui/Badge.jsx';
import { Alert, ConfirmDialog } from '../components/ui';
import { Spinner, FullPageSpinner } from '../components/Spinner.jsx';

import StaffControls from '../components/StaffControls.jsx';
import ResolutionActions from '../components/ResolutionActions.jsx';
import UserName from '../components/UserName.jsx';
import CommentDeleteButton from '../components/CommentDeleteButton.jsx';

/**
 * Renders the star line for a RATED timeline entry.
 *
 * Five glyphs rather than "4/5" alone: the filled/empty pair is readable at
 * a glance in a dense list, and the numeric label after it is what a screen
 * reader and anyone comparing two entries actually needs.
 */
function RatingStars({ score }) {
  return (
    <span className="inline-flex items-center gap-1 align-middle">
      <span aria-hidden="true" className="inline-flex">
        {[1, 2, 3, 4, 5].map((n) => (
          <Star
            key={n}
            size={13}
            className={
              n <= score
                ? 'fill-amber-400 text-amber-400'
                : 'text-slate-300 dark:text-slate-600'
            }
          />
        ))}
      </span>
      <span className="text-xs font-medium text-slate-600 dark:text-slate-400">
        {score}/5
      </span>
    </span>
  );
}

export default function TicketDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { isAuthenticated, isStaff, isAdmin } = useAuth();
  const toast = useToast();
  const { settings: portalSettings } = usePortalSettings();
  // Portal-wide comment switch, mirrored from the same public setting the API
  // enforces. Staff keep commenting; students see a notice instead of the box.
  const commentsDisabled = portalSettings.allowComments === false && !isStaff;


  const [ticket, setTicket] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const [comment, setComment] = useState('');
  const [internal, setInternal] = useState(false);
  const [posting, setPosting] = useState(false);
  const [voting, setVoting] = useState(false);

  // The comment awaiting a flag reason, or null. Drives the ConfirmDialog that
  // replaced the old window.prompt — see handleFlagComment.
  const [flagTarget, setFlagTarget] = useState(null);


  /**
   * Loads the ticket, its comments and its timeline.
   *
   * `signal` is optional so the post-mutation reloads below can call `load()`
   * bare: those are triggered by a user action on a page that is definitely
   * still mounted, and giving them the mount effect's signal would cancel them
   * on the next navigation for no benefit.
   */
  const load = useCallback(
    async (signal) => {
      setLoading(true);
      try {
        // Comments and events are separate endpoints; fetched together so
        // the page renders in one pass rather than three staggered ones.
        const [{ ticket: found }, commentsResult, eventsResult] = await Promise.all([
          ticketApi.get(id, { signal }),
          ticketApi.comments(id, { signal }).catch(() => ({ comments: [] })),
          ticketApi.timeline(id, { signal }).catch(() => ({ events: [] })),
        ]);

        setTicket({
          ...found,
          comments: commentsResult.comments ?? [],
          events: eventsResult.events ?? [],
        });
        setError(null);
      } catch (err) {
        // An abort is a navigation, not a failure. Without this guard, moving
        // between two tickets quickly sets an error on the page being left and
        // flips `loading` off on the one being entered.
        if (signal?.aborted || err.name === 'AbortError') return;
        if (err.status === 404) return navigate('/404', { replace: true });
        if (err.status === 403) return navigate('/403', { replace: true });
        setError(err.message);
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [id, navigate]
  );

  const handleStaffUpdated = useCallback(
    (updatedTicket) => {
      // Apply the mutation response immediately, then refresh the timeline and
      // comments in the background without hiding the updated assignment.
      if (updatedTicket) {
        setTicket((current) => (current ? { ...current, ...updatedTicket } : updatedTicket));
      }
      load();
    },
    [load]
  );

  useEffect(() => {
    // Fetch-on-mount; see the note in useTickets for why the synchronous
    // loading flag is deliberate here.
    //
    // Aborted on unmount and on an `id` change. This route is reached from a
    // list, so navigating between tickets is the common case: without the
    // abort, three requests per abandoned ticket stayed in flight and the
    // slower of two loads could overwrite the newer ticket's state.
    const controller = new AbortController();
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleVote = async () => {
    if (!isAuthenticated) return toast.info('Sign in to upvote.');
    setVoting(true);
    try {
      const result = await ticketApi.toggleVote(id);
      setTicket((t) => ({ ...t, ...result }));
    } catch (err) {
      toast.error(err.message);
    } finally {
      setVoting(false);
    }
  };

  const handleComment = async (event) => {
    event.preventDefault();
    if (!comment.trim()) return;

    setPosting(true);
    try {
      const { comment: created } = await ticketApi.addComment(id, comment, internal);
      setTicket((t) => ({ ...t, comments: [...(t.comments ?? []), created] }));
      setComment('');
      setInternal(false);
    } catch (err) {
      /**
       * 409 means the thread closed underneath us — someone resolved the
       * report while this page was open. Reloading is the right response:
       * the status badge, the rating prompt and the comment box all need to
       * change together, and telling the user "comments are closed" while
       * still showing the box as open would be worse than the error.
       */
      if (err.status === 409) {
        toast.info(err.message);
        await load();
      } else {
        toast.error(err.displayMessage ?? err.message);
      }
    } finally {
      setPosting(false);
    }
  };

  /**
   * Removes a comment.
   *
   * Dropped from local state on success rather than refetching the page:
   * the only thing that changed is one row, and a full reload would scroll
   * the reader back to the top of a thread they were part-way through.
   *
   * Confirmation and the busy state live in CommentDeleteButton, which owns
   * the countdown too — so this handler is only the network call.
   *
   * A 403 here means the server disagreed about the window — the clock ran
   * out between render and click. Reloading resyncs, so the button is gone
   * next time rather than still inviting a click that will fail again.
   */
  const handleDeleteComment = async (target) => {
    try {
      await ticketApi.deleteComment(id, target.id);
      setTicket((t) => ({
        ...t,
        comments: (t.comments ?? []).filter((c) => c.id !== target.id),
      }));
      toast.success('Comment deleted.');
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
      // The window closed, or someone else removed it, while the page sat
      // open. Re-fetch so the stale control disappears.
      if (err.status === 403 || err.status === 404) await load();
    }
  };


  /**
   * Sends a comment to the moderation queue. Admin only.
   *
   * Distinct from deleting it, which is the only thing an admin could previously
   * do about a comment the automatic filter had not caught. Flagging hides the
   * comment and asks somebody to decide, leaving the moderation trail an appeal
   * would be judged on; deleting skips that entirely.
   *
   * Reloads rather than patching local state: the comment's `moderationStatus`
   * and `isHidden` both change, and which badge it should now show is the
   * server's decision — `canSeeHiddenComment` still returns it to staff and to
   * its author.
   */
  const handleFlagComment = async (reason) => {
    if (!flagTarget) return;

    if (reason.trim().length < 5) {
      toast.error('Give a reason of at least 5 characters.');
      throw new Error('reason too short'); // keeps the dialog open
    }

    try {
      await ticketApi.flagComment(id, flagTarget.id, reason.trim());
      toast.success('Comment hidden and sent to the moderation queue.');
      setFlagTarget(null);
      await load();
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
      throw err; // keeps the dialog open so the reason isn't lost
    }
  };

  if (loading && !ticket) return <FullPageSpinner label="Loading issue…" />;


  if (error) {
    return <Alert tone="error">{error}</Alert>;
  }

  const status = STATUSES[ticket.status] ?? STATUSES.PENDING;
  const urgency = URGENCIES[ticket.urgency] ?? URGENCIES.MEDIUM;
  const due = dueLabel(ticket.dueAt);

  return (
    <div className="mx-auto max-w-3xl">
      <Link
        to="/tickets"
        className="mb-4 inline-flex items-center gap-1 text-sm text-slate-600 hover:text-slate-900 dark:text-slate-400"
      >
        <ArrowLeft size={16} />
        All issues
      </Link>

      <article className="rounded-xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <Badge className={status.className}>{status.label}</Badge>
          <Badge className={urgency.className}>{urgency.label}</Badge>
          <Badge className="border-slate-200 bg-slate-50 text-slate-600 dark:border-slate-800 dark:bg-slate-900 dark:text-slate-400">
            {CATEGORIES[ticket.category]?.label ?? ticket.category}
          </Badge>
          {ticket.isOverdue && (
            <Badge className="border-red-200 bg-red-50 text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">Overdue</Badge>
          )}
          <span className="ml-auto font-mono text-xs text-slate-400 dark:text-slate-500">{ticket.ticketNumber}</span>
        </div>

        <p className="user-text mb-5 text-[15px] leading-relaxed text-slate-800 dark:text-slate-100">
          {ticket.description}
        </p>

        {ticket.attachments?.length > 0 && (
          <ul className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3">
            {ticket.attachments.map((a) => (
              <li key={a.id}>
                <a
                  href={getAttachmentUrl(a.storagePath)}
                  target="_blank"
                  rel="noreferrer"
                  className="block aspect-square overflow-hidden rounded-lg border border-slate-200 dark:border-slate-800"
                >
                  <img
                    src={getAttachmentUrl(a.storagePath)}
                    alt="Attachment"
                    loading="lazy"
                    className="h-full w-full object-cover transition-transform hover:scale-105"
                  />
                </a>
              </li>
            ))}
          </ul>
        )}

        <dl className="mb-5 grid grid-cols-2 gap-3 border-y border-slate-100 py-4 text-sm sm:grid-cols-4 dark:border-slate-800">
          <div>
            <dt className="text-xs text-slate-500 dark:text-slate-400">Reported by</dt>
            <dd className="mt-0.5 font-medium text-slate-800 dark:text-slate-100">
              {/* `italicFallback` reproduces the italic "Anonymous" this
                  used to render inline. */}
              <UserName user={ticket.isAnonymous ? null : ticket.author} fallback="Anonymous" italicFallback />
            </dd>
          </div>
          <div>
            <dt className="text-xs text-slate-500 dark:text-slate-400">Reported</dt>
            <dd className="mt-0.5 text-slate-800 dark:text-slate-100">{formatDate(ticket.createdAt)}</dd>
          </div>
          {ticket.location?.text && (
            <div>
              <dt className="text-xs text-slate-500 dark:text-slate-400">Location</dt>
              <dd className="mt-0.5 flex items-center gap-1 text-slate-800 dark:text-slate-100">
                <MapPin size={13} />
                {ticket.location.text}
              </dd>
            </div>
          )}
          {due && (
            <div>
              <dt className="text-xs text-slate-500 dark:text-slate-400">Target</dt>
              <dd className={`mt-0.5 flex items-center gap-1 ${ticket.isOverdue ? 'font-medium text-red-600' : 'text-slate-800'}`}>
                <Clock size={13} />
                {due}
              </dd>
            </div>
          )}
          {/* API field is `assignedTo`. `assignee` never existed, so this
              row never rendered even on assigned tickets. */}
          {ticket.assignedTo && (
            <div>
              <dt className="text-xs text-slate-500 dark:text-slate-400">Assigned to</dt>
              <dd className="mt-0.5 text-slate-800 dark:text-slate-100">
                <UserName user={ticket.assignedTo} fallback="Unassigned" />
              </dd>
            </div>
          )}
          {ticket.department && (
            <div>
              <dt className="text-xs text-slate-500 dark:text-slate-400">Department</dt>
              <dd className="mt-0.5 text-slate-800 dark:text-slate-100">{ticket.department.name}</dd>
            </div>
          )}
        </dl>

        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={handleVote}
            disabled={voting}
            aria-pressed={ticket.hasVoted}
            className={`focus-ring flex items-center gap-2 rounded-lg border px-4 py-2 text-sm font-medium disabled:opacity-60 ${
              ticket.hasVoted
                ? 'border-brand bg-brand/10 text-brand dark:border-brand-light dark:text-brand-light'
                : 'border-slate-300 text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800'
            }`}
          >
            <ThumbsUp size={15} />
            {ticket.hasVoted ? 'Upvoted' : 'Upvote'} ({ticket.upvoteCount})
          </button>
        </div>
      </article>

      {isAdmin && <StaffControls ticket={ticket} onUpdated={handleStaffUpdated} />}

      {/* Renders nothing unless you're the reporter and it's resolved —
          that check lives in the component, so no duplicate here. */}
      <ResolutionActions ticket={ticket} onChanged={load} />

      {ticket.events?.length > 0 && (
        <section className="mt-6 rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="mb-4 font-semibold text-slate-900 dark:text-white">Activity</h2>
          <ol className="space-y-3">
            {ticket.events.map((event) => (
              <li key={event.id} className="flex gap-3 text-sm">
                <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-slate-300" aria-hidden="true" />
                <div>
                  <p className="text-slate-700 dark:text-slate-300">
                    {event.type === 'STATUS_CHANGED' && (
                      <>
                        Status changed to{' '}
                        {/* The API returns `to` at the top level of the event;
                            `metadata` only carries the optional note. Reading
                            metadata.to left this label permanently blank. */}
                        <span
                          className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${
                            STATUSES[event.to]?.className ??
                            'border-slate-200 bg-slate-100 text-slate-700'
                          }`}
                        >
                          {STATUSES[event.to]?.label ?? event.to ?? 'unknown'}
                        </span>
                      </>
                    )}
                    {event.type === 'REOPENED' && 'Issue reopened'}
                    {event.type === 'ASSIGNED' && 'Assigned to a representative'}
                    {event.type === 'UNASSIGNED' && 'Assignment removed'}
                    {event.type === 'CREATED' && 'Issue reported'}
                    {event.type === 'COMMENTED' && 'New comment'}
                    {/* The rating was stored with a score and often a
                        comment, and the timeline said only "Resolution
                        rated". Both now come from the API's `rating` field,
                        which reads the stored ticket_ratings row — so
                        ratings left before this change render too. */}
                    {event.type === 'RATED' &&
                      (event.rating ? (
                        <span className="inline-flex flex-wrap items-center gap-1.5">
                          Resolution rated
                          <RatingStars score={event.rating.score} />
                        </span>
                      ) : (
                        'Resolution rated'
                      ))}
                    {event.type === 'ATTACHMENT_ADDED' && 'Photo added'}
                    {event.type === 'DUE_DATE_CHANGED' && 'Target date changed'}
                    {/* toName is denormalised onto the event — from/to hold
                        department UUIDs, which mean nothing to a reader. */}
                    {event.type === 'DEPARTMENT_CHANGED' && (
                      <>Routed to {event.metadata?.toName ?? 'another department'}</>
                    )}
                    {event.type === 'FLAGGED' && 'Flagged for moderation'}
                    {event.type === 'UNFLAGGED' && 'Moderation flag removed'}
                  </p>

                  {/* The note a rep leaves with a status change is the
                      "why". It was being stored and never displayed. */}
                  {event.metadata?.note && (
                    <p className="user-text mt-1 border-l-2 border-slate-200 pl-2 text-sm italic text-slate-600 dark:border-slate-800 dark:text-slate-400">
                      {event.metadata.note}
                    </p>
                  )}

                  {/* The feedback text that came with the rating. Only when
                      one was actually left — an empty quote block reads as a
                      rendering fault. */}
                  {event.type === 'RATED' && event.rating?.comment && (
                    <p className="user-text mt-1 border-l-2 border-amber-300 pl-2 text-sm italic text-slate-600 dark:border-amber-500/40 dark:text-slate-400">
                      {event.rating.comment}
                    </p>
                  )}

                  <p className="flex flex-wrap items-center gap-1 text-xs text-slate-400 dark:text-slate-500">
                    {/* UserName renders the actor plus their verification
                        badge, so a rep looks the same here as in the comment
                        list. */}
                    <UserName user={event.actor} fallback="System" />
                    <span aria-hidden="true">·</span>
                    <time dateTime={event.createdAt}>{timeAgo(event.createdAt)}</time>
                  </p>

                </div>
              </li>
            ))}
          </ol>
        </section>
      )}

      <section className="mt-6 rounded-xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
        <h2 className="mb-4 font-semibold text-slate-900 dark:text-white">
          Comments ({ticket.comments?.length ?? 0})
        </h2>

        {ticket.comments?.length === 0 && (
          <p className="mb-4 text-sm text-slate-500 dark:text-slate-400">No comments yet.</p>
        )}

        <ul className="mb-5 space-y-4">
          {ticket.comments?.map((c) => (
            <li
              key={c.id}
              className={`rounded-lg p-4 ${
                c.isInternal
                  ? 'border border-amber-200 bg-amber-50 dark:border-amber-900/50 dark:bg-amber-950/30'
                  : 'bg-slate-50 dark:bg-slate-800/60'
              }`}
            >
              <div className="mb-1 flex flex-wrap items-center gap-2 text-xs">
                {/* One component for the name and its verification badge.
                    Replaces a hand-rolled role pill that labelled every
                    non-ADMIN staff member "SRC Rep", including SUPER_ADMIN
                    and DEV. */}
                <UserName
                  user={c.author}
                  showRoleLabel
                  className="font-medium text-slate-800 dark:text-slate-100"
                />
                {c.isInternal && (
                  <Badge className="border-amber-300 bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                    <Lock size={10} className="mr-1" />
                    Internal
                  </Badge>
                )}
                {/* Moderation state was already being sent to a comment's
                    own author and never rendered, so a comment held for
                    review looked identical to one nobody had replied to. */}
                 {/* Shown to the author (so they know why nobody replies) and
                     to every staff member (so a moderator knows this comment is
                     hidden from students), but never to unrelated users. */}
                 {c.moderationStatus === 'PENDING' && (c.isOwnComment || isStaff) && (
                  <Badge className="border-amber-300 bg-amber-50 text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/40 dark:text-amber-200">
                    <Flag size={10} className="mr-1" />
                    Flagged · under review
                  </Badge>
                )}
                {c.moderationStatus === 'REJECTED' && (
                  <Badge className="border-red-300 bg-red-50 text-red-700 dark:border-red-900/50 dark:bg-red-950/40 dark:text-red-300">
                    Removed by moderator
                  </Badge>
                )}
                <time className="ml-auto text-slate-400 dark:text-slate-500" dateTime={c.createdAt}>
                  {timeAgo(c.createdAt)}
                  {c.isEdited && ' · edited'}
                </time>
              </div>
              {/* `user-text` carries whitespace-pre-wrap plus
                  overflow-wrap:anywhere — a pasted URL used to widen the
                  page and take the whole layout off-centre with it. */}
              {c.moderationStatus === 'PENDING' && c.isOwnComment ? (
                // The author: struck through with a plain-language notice, and
                // no moderation detail that would hand them a way to reword.
                <div className="relative rounded-md border border-amber-200 bg-amber-50/70 p-3 dark:border-amber-900/50 dark:bg-amber-950/20">
                  <p className="user-text text-sm text-slate-700 line-through decoration-amber-600/80 decoration-2 dark:text-slate-300">
                    {c.body}
                  </p>
                  <p className="mt-2 flex items-center gap-1 text-xs font-medium text-amber-800 dark:text-amber-300">
                    <Flag size={12} />
                    Flagged for review. This comment is temporarily unavailable to other users.
                  </p>
                </div>
              ) : c.moderationStatus === 'PENDING' && isStaff ? (
                // Staff/moderators: the text stays readable so it can be judged,
                // but it is clearly marked as flagged and hidden from students.
                <div className="relative rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-700/50 dark:bg-amber-950/30">
                  <p className="mb-2 flex items-center gap-1 text-xs font-semibold text-amber-800 dark:text-amber-300">
                    <Flag size={12} />
                    Flagged for review · hidden from everyone except this author
                  </p>
                  <p className="user-text text-sm text-slate-700 dark:text-slate-200">{c.body}</p>
                  {c.moderationReason && (
                    <p className="mt-2 border-l-2 border-amber-400 pl-2 text-xs italic text-amber-700 dark:text-amber-300">
                      {c.moderationReason}
                    </p>
                  )}
                </div>
              ) : (
                <p className="user-text text-sm text-slate-700 dark:text-slate-300">{c.body}</p>
              )}

              {/* Delete, only while the server says the window is open —
                  `permissions.canDelete` and `deleteWindowMs` are both
                  computed in the API from the comment's own createdAt
                  against the server clock. The browser never decides this,
                  it only draws what it was told, and CommentDeleteButton
                  renders nothing when it was told no.

                  Keyed on the window as well as the id so a refetch that
                  returns a new remaining time restarts the countdown from
                  the server's value rather than continuing from a stale one. */}
              <div className="mt-2 flex items-center justify-end gap-3">
                {/*
                  Flagging, admin only, and only for a comment that is not
                  already under review — the API refuses a second flag with a
                  409, so offering it would be inviting a failure.

                  Sits beside the delete control deliberately: they are the two
                  things an admin can do about a problem comment, and the
                  intermediate option was the one that did not exist.
                */}
                {isAdmin && c.moderationStatus !== 'PENDING' && (
                  <button
                    type="button"
                    onClick={() => setFlagTarget(c)}
                    className="focus-ring flex min-h-9 items-center gap-1 text-xs font-medium text-amber-700 hover:underline dark:text-amber-400"
                  >
                    <Flag size={12} />
                    Flag for review
                  </button>
                )}

                <CommentDeleteButton
                  key={`${c.id}:${c.deleteWindowMs ?? 'none'}`}
                  comment={c}
                  onDelete={handleDeleteComment}
                />
              </div>
            </li>
          ))}
        </ul>

        {/*
          Comment box, or the reason there isn't one.

          Three states, in the order they are checked:
            1. not signed in           → sign-in prompt (unchanged)
            2. thread closed by status → explanation, no box
            3. otherwise               → the form

          `commentsClosed` and its reason both come from the API, which
          decides them per-viewer: a resolved report is closed to the
          reporter and still open to staff. Deriving that here from
          `ticket.status` would duplicate a role-dependent rule in React and
          guarantee the two drift. It is the same rule the POST enforces, so
          a student who calls the endpoint directly gets a 409 carrying this
          same reason.
        */}
        {!isAuthenticated ? (
          <p className="flex items-center gap-2 rounded-lg bg-slate-50 p-4 text-sm text-slate-600 dark:bg-slate-900 dark:text-slate-400">
            <AlertCircle size={16} className="shrink-0" />
            <span>
              <Link to="/login" className="font-medium text-brand hover:underline dark:text-brand-light">
                Sign in
              </Link>{' '}
              to join the discussion.
            </span>
          </p>
        ) : commentsDisabled ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400"
          >
            <Lock size={16} className="mt-0.5 shrink-0" />
            <div>
              <p className="font-medium text-slate-700 dark:text-slate-300">Commenting is paused</p>
              <p className="mt-0.5">
                The SRC has temporarily turned off comments. Existing comments stay visible.
              </p>
            </div>
          </div>
        ) : ticket.commentsClosed ? (
          // Not a disabled textarea: an input the student cannot use is
          // worse than none, and the existing comments above stay readable
          // either way. Green rather than red — the thread closed because
          // the issue was fixed, which is a good outcome, not an error.
          <div
            role="status"
            className="flex items-start gap-2 rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400"
          >
            <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-brand dark:text-brand-light" />
            <div>
              <p className="font-medium text-slate-700 dark:text-slate-300">Comments are closed</p>
              <p className="mt-0.5">
                {ticket.commentsClosedReason ??
                  'This report has been resolved, so the discussion is now closed.'}
              </p>
            </div>
          </div>
        ) : (
          <form onSubmit={handleComment} className="space-y-3">

            <label htmlFor="comment" className="sr-only">
              Add a comment
            </label>
            <textarea
              id="comment"
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              rows={3}
              maxLength={2000}
              placeholder="Add an update or ask a question…"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-brand focus:outline-none focus:ring-1 focus:ring-brand dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder-slate-500"
            />

            <div className="flex items-center justify-between gap-3">
              {isAdmin ? (
                <label className="flex cursor-pointer items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
                  <input
                    type="checkbox"
                    checked={internal}
                    onChange={(e) => setInternal(e.target.checked)}
                    className="h-4 w-4 rounded border-slate-300 text-brand focus:ring-brand dark:border-slate-700"
                  />
                  Internal note (SRC reps only)
                </label>
              ) : (
                <span />
              )}

              <button
                type="submit"
                disabled={posting || !comment.trim()}
                className="focus-ring flex shrink-0 items-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-white hover:bg-brand-hover disabled:opacity-50"
              >
                {posting ? <Spinner size="sm" /> : <Send size={14} />}
                Post
              </button>
            </div>
          </form>
        )}
      </section>

      <ConfirmDialog
        open={Boolean(flagTarget)}
        onClose={() => setFlagTarget(null)}
        onConfirm={handleFlagComment}
        title="Flag this comment for review?"
        description="The comment is hidden from students immediately and sent to the moderation queue. Nothing is deleted. The moderator sees your reason."
        confirmLabel="Flag comment"
        variant="danger"
        requireReason
        reasonLabel="Why does this need review?"
        reasonPlaceholder="At least 5 characters"
      />
    </div>
  );
}
