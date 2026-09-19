/**
 * Staff-only ticket controls: status, assignment, department, flagging.
 *
 * Rendered for ADMIN/SUPER_ADMIN/DEV only. The API re-checks the role on every
 * request, so this is a convenience layer rather than a security one.
 *
 * Status changes require a note, which becomes the audit trail entry —
 * "why was this closed?" should always have an answer.
 *
 * Status and department are saved in a single request. They used to be
 * two, which meant a failure on the second left the first applied: the
 * status really changed, the toast said it failed, and the select was
 * reset to a value the database no longer held.
 *
 * WHAT WAS ADDED, AND WHY IT WAS MISSING
 * ------------------------------------------------------------
 * `PATCH /api/tickets/:id/assign` has always accepted any staff account, but the
 * only control here was "Assign to me". A report could therefore be handed to a
 * colleague only by that colleague, which is not how a desk works — so this now
 * offers a real assignee picker, listing every rep and admin with how many open
 * reports each already holds.
 *
 * `PATCH /api/tickets/:id/flag` has also always existed with no UI at all. An
 * admin who found a report that needed review — off-topic, abusive, a duplicate
 * being used to brigade — had no way to act on it short of deleting it. Flagging
 * removes it from the public board (`canViewTicket` treats a flagged public
 * ticket as private) and puts it in the admin moderation queue, which is
 * recoverable; deleting is not.
 */

import { useEffect, useState } from 'react';
import { Settings, Check, Flag, UserCheck } from 'lucide-react';
import { ticketApi, departmentApi } from '../lib/api.js';
import { useToast } from '../context/ToastContext.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { STATUSES } from '../lib/constants.js';
import { roleLabel } from '../lib/roles.js';
import { Spinner } from './Spinner.jsx';

export default function StaffControls({ ticket, onUpdated }) {
  const toast = useToast();
  const { user, isAdmin } = useAuth();

  const [status, setStatus] = useState(ticket.status);
  const [departmentId, setDepartmentId] = useState(ticket.departmentId ?? '');
  const [assignedToId, setAssignedToId] = useState(ticket.assignedToId ?? '');
  const [note, setNote] = useState('');
  const [departments, setDepartments] = useState([]);
  const [staff, setStaff] = useState([]);
  const [saving, setSaving] = useState(false);

  const [flagging, setFlagging] = useState(false);
  const [flagReason, setFlagReason] = useState('');
  const [showFlagForm, setShowFlagForm] = useState(false);

  useEffect(() => {
    const controller = new AbortController();

    /*
     * Both lists at once. The department list is served with a 60-second
     * `Cache-Control`, so on any navigation after the first this resolves from
     * the browser cache and costs nothing.
     */
    Promise.allSettled([
      departmentApi.list({ signal: controller.signal }),
      departmentApi.staff({ signal: controller.signal }),
    ]).then(([departmentResult, staffResult]) => {
      if (controller.signal.aborted) return;

      setDepartments(
        departmentResult.status === 'fulfilled' ? departmentResult.value.departments : []
      );
      // A rep may legitimately be refused this (it is staff-only, and the role
      // could have changed under them) — an empty picker is the right
      // degradation, not an error toast on a panel they did not ask to load.
      setStaff(staffResult.status === 'fulfilled' ? staffResult.value.staff : []);
    });

    return () => controller.abort();
  }, []);

  // Keep the current assignee selectable even if their role or active status
  // changed after the staff directory was loaded. Without this, a saved ticket
  // rendered a blank picker and a second save could unintentionally unassign it.
  const assigneeOptions = staff.some((member) => member.id === ticket.assignedToId)
    ? staff
    : ticket.assignedTo
      ? [
          {
            ...ticket.assignedTo,
            id: ticket.assignedToId,
            assignedOpen: 0,
          },
          ...staff,
        ]
      : staff;

  // Re-sync when the parent reloads the ticket, otherwise the controls
  // keep showing stale values after a successful save.
  //
  // Adjusted during render rather than in an effect: an effect would paint
  // the stale value first and then immediately repaint, and React
  // specifically documents this pattern for props-derived state.
  const incoming = {
    status: ticket.status,
    departmentId: ticket.departmentId ?? '',
    assignedToId: ticket.assignedToId ?? '',
  };
  const [synced, setSynced] = useState(incoming);

  if (
    synced.status !== incoming.status ||
    synced.departmentId !== incoming.departmentId ||
    synced.assignedToId !== incoming.assignedToId
  ) {
    setSynced(incoming);
    setStatus(incoming.status);
    setDepartmentId(incoming.departmentId);
    setAssignedToId(incoming.assignedToId);
  }

  const statusChanged = status !== ticket.status;
  const deptChanged = departmentId !== (ticket.departmentId ?? '');
  const assigneeChanged = assignedToId !== (ticket.assignedToId ?? '');
  const changed = statusChanged || deptChanged || assigneeChanged;

  const handleSave = async () => {
    if (!changed) return;

    setSaving(true);
    try {
      /*
       * Assignment is its own endpoint, so it is its own request — and it goes
       * first. If the status change fails, the report is at least in the right
       * person's queue; the reverse ordering would leave a resolved ticket
       * assigned to nobody, which is harder to notice.
       */
      let updatedTicket = null;
      if (assigneeChanged) {
        const result = await ticketApi.assign(ticket.id, assignedToId || null);
        updatedTicket = result.ticket;
      }

      if (statusChanged) {
        // One request carries the status, the note and the re-route
        const result = await ticketApi.setStatus(
          ticket.id,
          status,
          note || undefined,
          deptChanged ? departmentId || null : undefined
        );
        updatedTicket = result.ticket;
      } else if (deptChanged) {
        const result = await ticketApi.update(ticket.id, { departmentId: departmentId || null });
        updatedTicket = result.ticket;
      }

      toast.success('Ticket updated.');
      setNote('');
      onUpdated?.(updatedTicket);
    } catch (err) {
      // Don't reset the selects here. The status request is atomic, so on
      // failure nothing it covers changed and the current selection is still
      // what the user asked for — clearing it would hide their input for no
      // reason. Reloading the ticket reconciles anything that did land.
      toast.error(err.displayMessage ?? err.message);
      onUpdated?.();
    } finally {
      setSaving(false);
    }
  };

  const handleAssignToMe = async () => {
    // The endpoint validates assignedToId as a UUID — it has no "me"
    // shorthand, so send the real ID.
    if (!user?.id) {
      toast.error('Could not identify your account. Try reloading.');
      return;
    }

    setSaving(true);
    try {
      const result = await ticketApi.assign(ticket.id, user.id);
      toast.success('Assigned to you.');
      onUpdated?.(result.ticket);
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleFlag = async (nextFlagged) => {
    setFlagging(true);
    try {
      await ticketApi.flag(ticket.id, nextFlagged, nextFlagged ? flagReason.trim() : undefined);
      toast.success(
        nextFlagged
          ? 'Report flagged. It is hidden from the public board and listed in Moderation.'
          : 'Flag cleared. The report is visible again.'
      );
      setFlagReason('');
      setShowFlagForm(false);
      onUpdated?.();
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
    } finally {
      setFlagging(false);
    }
  };

  const selectClass =
    'w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-[#006633] focus:outline-none focus:ring-1 focus:ring-[#006633] dark:border-slate-700 dark:bg-slate-950 dark:text-slate-100 dark:placeholder-slate-500';

  return (
    <section className="mt-6 rounded-xl border-2 border-[#006633]/20 bg-[#006633]/[0.03] p-6">
      <h2 className="mb-4 flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
        <Settings size={18} className="text-[#006633]" />
        Representative controls
      </h2>

      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <label htmlFor="staff-status" className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
            Status
          </label>
          <select
            id="staff-status"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            className={selectClass}
          >
            {Object.entries(STATUSES).map(([value, { label }]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div>
          <label htmlFor="staff-dept" className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
            Department
          </label>
          <select
            id="staff-dept"
            value={departmentId}
            onChange={(e) => setDepartmentId(e.target.value)}
            className={selectClass}
          >
            <option value="">Unassigned</option>
            {departments.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        </div>

        <div className="sm:col-span-2">
          <label
            htmlFor="staff-assignee"
            className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300"
          >
            Assigned to
          </label>
          <select
            id="staff-assignee"
            value={assignedToId}
            onChange={(e) => setAssignedToId(e.target.value)}
            className={selectClass}
          >
            <option value="">Nobody</option>
            {assigneeOptions.map((member) => (
              <option key={member.id} value={member.id}>
                {/* The open count is the number that matters when routing:
                    handing a fifth report to somebody already holding four is
                    the decision this picker exists to inform. */}
                {member.fullName} · {roleLabel(member.role)}
                {member.srcDepartment ? ` · ${member.srcDepartment.name}` : ''}
                {member.assignedOpen ? ` · ${member.assignedOpen} open` : ''}
              </option>
            ))}
          </select>
          {staff.length === 0 && (
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              No SRC rep list available. Reports can still be assigned to you with the button below.
            </p>
          )}
        </div>
      </div>

      {statusChanged && (
        <div className="mt-4">
          <label htmlFor="staff-note" className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300">
            Note <span className="font-normal text-slate-400 dark:text-slate-500">(shown to the reporter)</span>
          </label>
          <textarea
            id="staff-note"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={2}
            placeholder="Explain what changed and why."
            className={selectClass}
          />
        </div>
      )}

      <div className="mt-4 flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={handleSave}
          disabled={!changed || saving}
          className="flex min-h-11 items-center gap-2 rounded-lg bg-[#006633] px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
        >
          {saving ? <Spinner size="sm" /> : <Check size={15} />}
          Save changes
        </button>

        {/* Field is assignedToId; `assigneeId` never existed, so this
            button used to show even on already-assigned tickets. */}
        {!ticket.assignedToId && (
          <button
            type="button"
            onClick={handleAssignToMe}
            disabled={saving}
            className="flex min-h-11 items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900"
          >
            <UserCheck size={15} />
            Assign to me
          </button>
        )}

        {ticket.assignedToId === user?.id && (
          <span className="text-sm text-slate-500 dark:text-slate-400">Assigned to you</span>
        )}
      </div>

      {/*
        Flagging, admin only.

        Separated by a rule and given its own explanation because it is the one
        control here that changes who can see the report, rather than how it is
        being worked.
      */}
      {isAdmin && (
        <div className="mt-5 border-t border-[#006633]/15 pt-4">
          {ticket.isFlagged ? (
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="flex items-center gap-1.5 text-sm font-semibold text-amber-700 dark:text-amber-400">
                  <Flag size={15} />
                  Flagged for review
                </p>
                <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                  Hidden from the public board and listed in Moderation.
                  {ticket.flagReason ? ` Reason: ${ticket.flagReason}` : ''}
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleFlag(false)}
                disabled={flagging}
                className="min-h-11 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900"
              >
                {flagging ? <Spinner size="sm" /> : 'Clear flag'}
              </button>
            </div>
          ) : showFlagForm ? (
            <div>
              <label
                htmlFor="flag-reason"
                className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300"
              >
                Why does this need review?{' '}
                <span className="font-normal text-slate-400 dark:text-slate-500">(optional)</span>
              </label>
              <textarea
                id="flag-reason"
                value={flagReason}
                onChange={(e) => setFlagReason(e.target.value)}
                rows={2}
                maxLength={500}
                placeholder="Off-topic, abusive, duplicate…"
                className={selectClass}
              />
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Flagging hides the report from the public board immediately. The reporter keeps
                access to their own report, and nothing is deleted.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => handleFlag(true)}
                  disabled={flagging}
                  className="flex min-h-11 items-center gap-2 rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
                >
                  {flagging ? <Spinner size="sm" /> : <Flag size={15} />}
                  Flag for review
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowFlagForm(false);
                    setFlagReason('');
                  }}
                  className="min-h-11 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900"
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowFlagForm(true)}
              className="flex min-h-11 items-center gap-2 text-sm font-medium text-amber-700 hover:underline dark:text-amber-400"
            >
              <Flag size={15} />
              Flag this report for review
            </button>
          )}
        </div>
      )}
    </section>
  );
}
