/**
 * Announcements and polls.
 *
 * Read-only for students; staff get a composer and can close polls.
 * Poll results stay hidden until you've voted — showing the tally first
 * nudges people toward the leading option.
 */

import { useCallback, useEffect, useState } from 'react';

import { announcementApi } from '../lib/api.js';
import { useAuth } from '../context/AuthContext.jsx';
import { useToast } from '../context/ToastContext.jsx';
import { timeAgo } from '../lib/constants.js';
import UserName from '../components/UserName.jsx';
import { Button, Card, ConfirmDialog, Field, inputClasses } from '../components/ui';

function Poll({ poll, onVoted }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const hasVoted = Boolean(poll.myVoteOptionId);
  const showResults = hasVoted || !poll.isActive;

  const vote = async (optionId) => {
    if (busy) return;
    setBusy(true);
    try {
      const { poll: updated } = await announcementApi.vote(poll.id, optionId);
      onVoted(updated);
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 rounded-lg border border-slate-200 p-4 dark:border-slate-700">
      <p className="font-medium text-slate-900 dark:text-white">{poll.question}</p>

      <div className="mt-3 space-y-2">
        {poll.options.map((option) => {
          // Guard against 0/0 on a poll nobody has voted in yet.
          const pct = poll.totalVotes
            ? Math.round((option.voteCount / poll.totalVotes) * 100)
            : 0;
          const isMine = poll.myVoteOptionId === option.id;

          return (
            <button
              key={option.id}
              type="button"
              disabled={!poll.isActive || busy}
              onClick={() => vote(option.id)}
              className={`focus-ring relative w-full overflow-hidden rounded-lg border px-3 py-2 text-left text-sm transition ${
                isMine
                  ? 'border-brand bg-brand/10 dark:border-brand-light dark:bg-brand/20'
                  : 'border-slate-200 hover:border-slate-300 dark:border-slate-700'
              } ${!poll.isActive ? 'cursor-default' : ''}`}
            >
              {showResults && (
                <span
                  aria-hidden="true"
                  className="absolute inset-y-0 left-0 bg-brand/15 transition-all dark:bg-brand/25"
                  style={{ width: `${pct}%` }}
                />
              )}

              <span className="relative flex items-center justify-between gap-3">
                <span className="text-slate-800 dark:text-slate-100">
                  {option.label}
                  {isMine && ' ✓'}
                </span>
                {showResults && (
                  <span className="shrink-0 font-medium text-slate-600 dark:text-slate-300">
                    {pct}%
                  </span>
                )}
              </span>
            </button>
          );
        })}
      </div>

      <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
        {poll.totalVotes} {poll.totalVotes === 1 ? 'vote' : 'votes'}
        {!poll.isActive && ' · closed'}
        {poll.isActive && !hasVoted && ' · vote to see results'}
      </p>
    </div>
  );
}

function Composer({ onCreated }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [isPinned, setIsPinned] = useState(false);
  const [saving, setSaving] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    setSaving(true);
    try {
      const { announcement } = await announcementApi.create({
        title: title.trim(),
        body: body.trim(),
        isPinned,
        publish: true,
      });
      toast.success('Announcement published.');
      setTitle('');
      setBody('');
      setIsPinned(false);
      setOpen(false);
      onCreated(announcement);
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setSaving(false);
    }
  };

  if (!open) {
    return (
      <Button type="button" onClick={() => setOpen(true)} className="mb-6">
        New announcement
      </Button>
    );
  }

  return (
    <Card as="form" onSubmit={submit} padding="md" className="mb-6 space-y-3">
      <Field label="Title" htmlFor="announcement-title" required>
        <input
          id="announcement-title"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Title"
          required
          minLength={3}
          maxLength={150}
          className={inputClasses()}
        />
      </Field>
      <Field label="Body" htmlFor="announcement-body" required>
        <textarea
          id="announcement-body"
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="What do students need to know?"
          required
          minLength={3}
          maxLength={5000}
          rows={4}
          className={inputClasses()}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-300">
        <input
          type="checkbox"
          checked={isPinned}
          onChange={(e) => setIsPinned(e.target.checked)}
          className="focus-ring rounded border-slate-300 text-brand focus:ring-brand dark:border-slate-700"
        />
        Pin to the top
      </label>

      <div className="flex gap-2">
        <Button type="submit" loading={saving}>
          {saving ? 'Publishing…' : 'Publish'}
        </Button>
        <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </Card>
  );
}

/**
 * Edit/delete controls, shown to staff while the window is still open.
 *
 * The countdown is driven by `editWindowMs` from the API rather than by
 * comparing `publishedAt` to the browser clock: a phone a few minutes
 * fast would otherwise show an edit button the server refuses to honour.
 */
function AnnouncementActions({ announcement, onUpdated, onDeleted }) {
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(announcement.title);
  const [body, setBody] = useState(announcement.body);
  const [busy, setBusy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);

  // Counts down from the server's figure, captured once on mount.
  const [remaining, setRemaining] = useState(announcement.editWindowMs ?? 0);

  useEffect(() => {
    if (remaining <= 0) return undefined;
    const startedAt = Date.now();
    const initial = remaining;

    const id = setInterval(() => {
      const left = initial - (Date.now() - startedAt);
      setRemaining(left > 0 ? left : 0);
    }, 1000);

    return () => clearInterval(id);
    // Only re-arm when the window reopens (i.e. after a save), not on
    // every tick — `remaining` changing each second would thrash the
    // interval.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [announcement.id, announcement.editWindowMs]);

  const canEdit = remaining > 0;
  const minutes = Math.floor(remaining / 60000);
  const seconds = Math.floor((remaining % 60000) / 1000);

  const save = async (event) => {
    event.preventDefault();
    setBusy(true);
    try {
      const { announcement: updated } = await announcementApi.update(announcement.id, {
        title: title.trim(),
        body: body.trim(),
      });
      onUpdated(updated);
      setEditing(false);
      toast.success('Announcement updated.');
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await announcementApi.remove(announcement.id);
      onDeleted(announcement.id);
      toast.success('Announcement deleted.');
    } catch (err) {
      toast.error(err.displayMessage);
      setBusy(false);
      throw err; // keep the dialog open on failure
    }
  };

  if (editing) {
    return (
      <form onSubmit={save} className="mt-3 space-y-2">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          maxLength={150}
          required
          aria-label="Announcement title"
          className={inputClasses()}
        />
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={4}
          maxLength={5000}
          required
          aria-label="Announcement body"
          className={inputClasses()}
        />
        <div className="flex gap-2">
          <Button type="submit" size="sm" loading={busy}>
            {busy ? 'Saving…' : 'Save'}
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => {
              setEditing(false);
              setTitle(announcement.title);
              setBody(announcement.body);
            }}
          >
            Cancel
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="mt-3 flex items-center gap-3 border-t border-slate-100 pt-3 dark:border-slate-800">
      {canEdit ? (
        <>
          <button
            type="button"
            onClick={() => setEditing(true)}
            className="focus-ring text-xs font-medium text-brand hover:underline dark:text-brand-light"
          >
            Edit
          </button>
          <span className="text-xs text-slate-400 dark:text-slate-500">
            {minutes}:{String(seconds).padStart(2, '0')} left to edit
          </span>
        </>
      ) : (
        <span className="text-xs text-slate-400 dark:text-slate-500">
          Edit window closed
        </span>
      )}

      <button
        type="button"
        onClick={() => setConfirmOpen(true)}
        disabled={busy}
        className="focus-ring ml-auto text-xs font-medium text-red-600 hover:underline disabled:opacity-60 dark:text-red-400"
      >
        Delete
      </button>

      <ConfirmDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={remove}
        title="Delete this announcement?"
        description="This removes it for everyone who was notified. This cannot be undone."
        confirmLabel="Delete"
      />
    </div>
  );
}

export default function Announcements() {
  const { isStaff } = useAuth();
  const toast = useToast();

  const [announcements, setAnnouncements] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(
    async (signal) => {
      try {
        const data = await announcementApi.list(undefined, { signal });
        setAnnouncements(data.announcements);
      } catch (err) {
        if (err.name !== 'AbortError') toast.error(err.displayMessage);
      } finally {
        setLoading(false);
      }
    },
    [toast]
  );

  useEffect(() => {
    // Aborted on unmount so a slow response can't setState on a gone component.
    const controller = new AbortController();
    // Fetch-on-mount. Every setState in `load` happens after the await, so
    // there's no cascading render here — the rule can't see past the call.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  /** Swaps one poll in place so voting doesn't refetch the whole list. */
  const replacePoll = (updated) => {
    setAnnouncements((current) =>
      current.map((a) => ({
        ...a,
        polls: a.polls.map((p) => (p.id === updated.id ? updated : p)),
      }))
    );
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-3xl py-8" role="status" aria-busy="true" aria-label="Loading announcements">
        <div className="mb-6 h-8 w-48 animate-pulse rounded bg-slate-200 dark:bg-slate-700" aria-hidden="true" />
        <div className="space-y-4">
          {Array.from({ length: 3 }, (_, i) => (
            <Card key={i} padding="md" aria-hidden="true">
              <div className="h-5 w-2/3 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
              <div className="mt-3 h-4 w-full animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
              <div className="mt-2 h-4 w-4/5 animate-pulse rounded bg-slate-200 dark:bg-slate-700" />
            </Card>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-3xl py-8">
      <h1 className="mb-6 text-2xl font-semibold text-slate-900 dark:text-white">
        Announcements
      </h1>

      {isStaff && (
        <Composer onCreated={(a) => setAnnouncements((c) => [{ ...a, polls: [] }, ...c])} />
      )}

      {announcements.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-300 py-12 text-center text-slate-500 dark:border-slate-700 dark:text-slate-400">
          Nothing has been posted yet.
        </p>
      ) : (
        <div className="space-y-4">
          {announcements.map((a) => (
            <Card as="article" key={a.id}>
              <div className="flex items-start justify-between gap-4">
                <h2 className="font-semibold text-slate-900 dark:text-white">
                  {a.isPinned && <span aria-label="Pinned">📌 </span>}
                  {a.title}
                </h2>
                <time className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
                  {timeAgo(a.publishedAt ?? a.createdAt)}
                </time>
              </div>

              <p className="mt-2 whitespace-pre-wrap text-sm text-slate-700 dark:text-slate-300">
                {a.body}
              </p>

              {a.author && (
                /*
                 * Rendered through UserName so the author carries their
                 * verification badge, as they do on every ticket and comment.
                 * This was a bare `{a.author.fullName}`, which meant an
                 * announcement — the one place the SRC speaks to everybody at
                 * once, and therefore the place impersonation would matter most
                 * — was the only surface with no verification mark at all.
                 */
                <p className="mt-3 flex items-center gap-1 text-xs text-slate-500 dark:text-slate-400">
                  <span aria-hidden="true">—</span>
                  <UserName user={a.author} showRoleLabel />
                </p>
              )}

              {a.polls?.map((poll) => (
                <Poll key={poll.id} poll={poll} onVoted={replacePoll} />
              ))}

              {isStaff && (
                <AnnouncementActions
                  announcement={a}
                  onUpdated={(updated) =>
                    setAnnouncements((current) =>
                      current.map((item) =>
                        // Keep the polls already loaded: the update
                        // response doesn't include them.
                        item.id === updated.id ? { ...item, ...updated } : item
                      )
                    )
                  }
                  onDeleted={(id) =>
                    setAnnouncements((current) => current.filter((item) => item.id !== id))
                  }
                />
              )}
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
