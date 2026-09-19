/**
 * Department management.
 *
 * Departments are the routing backbone: every ticket must pick one, and
 * the choice sets the ticket's category. The API has supported full CRUD
 * (admin-only) since the beginning, but there was no screen for it — so
 * standing up a new desk, renaming one, or retiring one required direct
 * database access. That is the gap this closes.
 *
 * Two behaviours worth knowing, both enforced server-side:
 *
 *   - Removal is not always a delete. If any ticket references the
 *     department, the API deactivates it instead so the historical record
 *     survives. The UI reports which actually happened rather than
 *     claiming "deleted" either way.
 *   - Inactive departments stay listed here but disappear from the
 *     student submission form.
 *
 * WHY THIS SCREEN READ AS DORMANT, AND WHAT CHANGED
 * ------------------------------------------------------------
 * Every desk showed "0 reports" at the top of an alphabetical list. That was
 * true of the first four and false of three others further down, so the page
 * looked broken while actually being accurate-but-useless: a *total* count is a
 * historical figure, and the number an admin acts on is how many reports are
 * still open.
 *
 * The bigger gap was staffing. `profiles.department_id` — the account's SRC desk
 * — existed in the schema with nothing able to write it, so every desk had zero
 * staff and no way to gain any. Reports could only be routed to a desk, never to
 * a person, and "who covers Welfare?" had no answer anywhere in the portal.
 *
 * So each desk now shows open reports, total reports and its staff list, and can
 * have people added to and removed from it. A desk with open reports and nobody
 * on it is called out explicitly — that is the condition this screen exists to
 * make visible.
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Building2,
  Plus,
  Power,
  Trash2,
  X,
  AlertCircle,
  Users,
  UserPlus,
  UserMinus,
  ChevronDown,
} from 'lucide-react';

import { departmentApi } from '../lib/api.js';
import { useToast } from '../context/ToastContext.jsx';
import { CATEGORIES } from '../lib/constants.js';
import { roleLabel } from '../lib/roles.js';
import { Skeleton, Spinner } from '../components/Spinner.jsx';
import UserName from '../components/UserName.jsx';

/** Mirrors the API's slug rule so the error appears before the round trip. */
const slugify = (value) =>
  value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);

const EMPTY_FORM = { name: '', slug: '', description: '', category: 'OTHER' };

const inputClassForField = (error) =>
  `w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-1 dark:bg-slate-950 dark:text-white ${
    error
      ? 'border-red-300 focus:border-red-500 focus:ring-red-500'
      : 'border-slate-300 focus:border-[#006633] focus:ring-[#006633] dark:border-slate-700'
  }`;

/** Searchable/typeable picker for the fixed ticket-category vocabulary. */
function CategoryPicker({ value, onChange, error }) {
  const [query, setQuery] = useState(CATEGORIES[value]?.label ?? value ?? '');
  const [open, setOpen] = useState(false);

  const needle = query.trim().toLowerCase();
  const matches = Object.entries(CATEGORIES).filter(([key, category]) =>
    !needle || key.toLowerCase().includes(needle) || category.label.toLowerCase().includes(needle)
  );

  const choose = ([key, category]) => {
    onChange(key);
    setQuery(category.label);
    setOpen(false);
  };

  return (
    <div className="relative">
      <input
        id="dept-category"
        type="text"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls="dept-category-options"
        aria-invalid={Boolean(error)}
        value={query}
        onFocus={(event) => {
          setOpen(true);
          event.currentTarget.select();
        }}
        onChange={(event) => {
          setQuery(event.target.value);
          setOpen(true);
          // A typed value must be explicitly chosen from the enum options.
          onChange('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            setQuery(CATEGORIES[value]?.label ?? value ?? '');
            setOpen(false);
          } else if (event.key === 'Enter' && matches.length > 0) {
            event.preventDefault();
            choose(matches[0]);
          }
        }}
        onBlur={() => {
          // Let an option's click handler run before the popup closes.
          window.setTimeout(() => setOpen(false), 0);
          setQuery(CATEGORIES[value]?.label ?? value ?? '');
        }}
        placeholder="Type to search categories"
        autoComplete="off"
        className={inputClassForField(error)}
      />

      {open && matches.length > 0 && (
        <ul
          id="dept-category-options"
          role="listbox"
          className="absolute z-10 mt-1 max-h-48 w-full overflow-auto rounded-lg border border-slate-200 bg-white p-1 shadow-lg dark:border-slate-700 dark:bg-slate-900"
        >
          {matches.map((entry) => (
            <li key={entry[0]} role="option" aria-selected={entry[0] === value}>
              <button
                type="button"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(entry)}
                className="w-full rounded-md px-3 py-2 text-left text-sm text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-slate-800"
              >
                {entry[1].label}
                <span className="ml-2 text-xs text-slate-400">{entry[0]}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function DepartmentSkeleton() {
  return (
    <div className="rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-800 dark:bg-slate-900">
      <div className="mb-2 flex items-center gap-3">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-5 w-16" />
      </div>
      <Skeleton className="mb-2 h-4 w-full" />
      <Skeleton className="h-4 w-1/3" />
    </div>
  );
}

/**
 * The staffing panel for one desk, expanded on demand.
 *
 * Collapsed by default. The shared staff directory is loaded once by the page,
 * so opening a panel can show its current members immediately and staffing
 * changes can update every panel without another cached request.
 *
 * `allStaff` is passed down rather than fetched here so the picker's options come
 * from one request shared by every desk on the page.
 */
function StaffPanel({ department, allStaff, onChanged }) {
  const toast = useToast();

  const [selected, setSelected] = useState('');
  const [busy, setBusy] = useState(false);

  const staff = (allStaff ?? []).filter((member) => member.srcDepartmentId === department.id);

  /*
   * Only people who are not already on a desk, plus anyone on *this* desk (who
   * is listed separately anyway). Offering somebody already staffing another
   * desk would silently move them, which is a different and more surprising
   * action than the button says.
   */
  const available = (allStaff ?? []).filter(
    (member) => !member.srcDepartmentId || member.srcDepartmentId === department.id
  );
  const assignable = available.filter((member) => member.srcDepartmentId !== department.id);

  const add = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const result = await departmentApi.addStaff(department.id, selected);
      setSelected('');
      toast.success(result.message);
      onChanged?.({ action: 'added', department, member: result.staff });
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (member) => {
    setBusy(true);
    try {
      const result = await departmentApi.removeStaff(department.id, member.id);
      toast.success(result.message);

      // Said out loud rather than handled silently: their existing assignments
      // stay pointed at them, which the admin needs to know about.
      if (result.openAssignmentsLeftInPlace > 0) {
        toast.info(
          `${result.openAssignmentsLeftInPlace} open report(s) are still assigned to ${member.fullName}. Reassign them from each report.`
        );
      }

      onChanged?.({ action: 'removed', department, member });
    } catch (err) {
      toast.error(err.displayMessage ?? err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 dark:border-slate-800 dark:bg-slate-950/40">
      {staff.length === 0 ? (
        <p className="text-xs text-slate-500 dark:text-slate-400">
          No SRC reps are assigned to this desk yet.
        </p>
      ) : (
        <ul className="space-y-1.5">
          {staff.map((member) => (
            <li key={member.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex min-w-0 items-center gap-2 text-sm">
                <UserName user={member} className="text-slate-800 dark:text-slate-100" />
                <span className="shrink-0 rounded-full bg-slate-200 px-2 py-0.5 text-[0.7rem] text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                  {roleLabel(member.role)}
                </span>
              </span>
              <button
                type="button"
                onClick={() => remove(member)}
                disabled={busy}
                className="flex min-h-9 shrink-0 items-center gap-1 text-xs font-medium text-red-700 hover:underline disabled:opacity-50 dark:text-red-400"
              >
                <UserMinus size={13} />
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}

          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="min-w-[12rem] flex-1">
              <label
                htmlFor={`add-staff-${department.id}`}
                className="mb-1 block text-xs font-medium text-slate-600 dark:text-slate-300"
              >
                Add a representative or admin
              </label>
              <select
                id={`add-staff-${department.id}`}
                value={selected}
                onChange={(event) => setSelected(event.target.value)}
                disabled={busy || assignable.length === 0}
                className="min-h-11 w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm dark:border-slate-700 dark:bg-slate-950 dark:text-white"
              >
                <option value="">
                  {assignable.length === 0 ? 'Nobody available' : 'Choose an account…'}
                </option>
                {assignable.map((member) => (
                  <option key={member.id} value={member.id}>
                    {member.fullName} · {roleLabel(member.role)}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="button"
              onClick={add}
              disabled={busy || !selected}
              className="flex min-h-11 items-center gap-1.5 rounded-lg bg-[#006633] px-3 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-50"
            >
              {busy ? <Spinner size="sm" /> : <UserPlus size={14} />}
              Add
            </button>
          </div>

          {assignable.length === 0 && (allStaff ?? []).length > 0 && (
            <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">
              All SRC reps are already assigned to a desk. Remove them from their current desk
              first, or promote another account in User management.
            </p>
          )}
    </div>
  );
}

export default function DepartmentManagement() {
  const toast = useToast();

  const [departments, setDepartments] = useState([]);
  const [unrouted, setUnrouted] = useState(0);
  const [allStaff, setAllStaff] = useState([]);
  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [expanded, setExpanded] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState({});
  const [categoryPickerKey, setCategoryPickerKey] = useState(0);

  const load = useCallback(
    async (signal) => {
      try {
        /*
         * Both lists together. The staff list is what the per-desk pickers offer,
         * and fetching it once here rather than inside each panel means eight
         * expanded desks share one request.
         */
        const [data, staffData] = await Promise.all([
          // listAll, not list: an admin needs to see the retired desks in
          // order to bring one back.
          departmentApi.listAll({ signal }),
          departmentApi.staff({ signal }).catch(() => ({ staff: [] })),
        ]);

        setDepartments(data.departments);
        setUnrouted(data.unrouted ?? 0);
        setAllStaff(staffData.staff ?? []);
      } catch (err) {
        if (err.name !== 'AbortError') toast.error(err.displayMessage);
      } finally {
        setLoading(false);
      }
    },
    [toast]
  );

  useEffect(() => {
    const controller = new AbortController();
    // Fetch-on-mount, matching the other admin pages. The rule guards
    // against cascading renders, but the list has to come from the server
    // before anything can be shown, and the request aborts on unmount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const handleCreate = async (event) => {
    event.preventDefault();
    setFieldErrors({});

    // Derive the slug if the admin didn't type one. Asking for both a
    // name and a URL-safe key is a detail they shouldn't have to think
    // about for the common case.
    const payload = {
      ...form,
      slug: form.slug.trim() || slugify(form.name),
      description: form.description.trim() || undefined,
    };

    if (!payload.slug) {
      return setFieldErrors({ name: 'Please enter a name.' });
    }

    setCreating(true);
    try {
      const { department } = await departmentApi.create(payload);
      setDepartments((prev) =>
        [...prev, { ...department, ticketCount: 0, openTicketCount: 0, staffCount: 0 }].sort(
          (a, b) => a.name.localeCompare(b.name)
        )
      );
      setForm(EMPTY_FORM);
      setCategoryPickerKey((key) => key + 1);
      toast.success(`${department.name} added.`);
    } catch (err) {
      setFieldErrors(err.fieldErrors ?? {});
      toast.error(err.displayMessage);
    } finally {
      setCreating(false);
    }
  };

  const toggleActive = async (dept) => {
    setBusyId(dept.id);
    try {
      const { department } = await departmentApi.update(dept.id, {
        isActive: !dept.isActive,
      });
      setDepartments((prev) =>
        prev.map((d) => (d.id === dept.id ? { ...d, isActive: department.isActive } : d))
      );
      toast.success(
        department.isActive
          ? `${dept.name} is accepting reports again.`
          : `${dept.name} is hidden from the report form.`
      );
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (dept) => {
    // Spell out the consequence, which differs depending on usage.
    const warning =
      dept.ticketCount > 0
        ? `${dept.name} has ${dept.ticketCount} report(s), so it will be deactivated rather than deleted. Continue?`
        : `Delete ${dept.name}? This cannot be undone.`;

    if (!window.confirm(warning)) return;

    setBusyId(dept.id);
    try {
      const result = await departmentApi.remove(dept.id);

      if (result.deactivated) {
        // Still present, just retired — reflect that instead of removing
        // the row, which would wrongly imply the data is gone.
        setDepartments((prev) =>
          prev.map((d) => (d.id === dept.id ? { ...d, isActive: false } : d))
        );
      } else {
        setDepartments((prev) => prev.filter((d) => d.id !== dept.id));
      }

      toast.success(result.message);
    } catch (err) {
      toast.error(err.displayMessage);
    } finally {
      setBusyId(null);
    }
  };

  const handleStaffChanged = ({ action, department, member }) => {
    const added = action === 'added';
    setAllStaff((prev) =>
      prev.map((candidate) =>
        candidate.id === member.id
          ? {
              ...candidate,
              srcDepartmentId: added ? department.id : null,
              srcDepartment: added ? { id: department.id, name: department.name } : null,
            }
          : candidate
      )
    );
    setDepartments((prev) =>
      prev.map((candidate) =>
        candidate.id === department.id
          ? { ...candidate, staffCount: Math.max(0, candidate.staffCount + (added ? 1 : -1)) }
          : candidate
      )
    );
  };

  const inputClass = (field) =>
    `w-full rounded-lg border px-3 py-2 text-sm focus:outline-none focus:ring-1 dark:bg-slate-950 dark:text-white ${
      fieldErrors[field]
        ? 'border-red-300 focus:border-red-500 focus:ring-red-500'
        : 'border-slate-300 focus:border-[#006633] focus:ring-[#006633] dark:border-slate-700'
    }`;

  return (
    <div className="mx-auto max-w-4xl py-8">
      <div className="mb-6">
        <h1 className="flex items-center gap-2 text-2xl font-bold text-slate-900 dark:text-white">
          <Building2 size={22} className="text-[#006633]" />
          Departments
        </h1>
        <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
          These are the desks students choose from when reporting an issue. The department
          also decides the report&apos;s category.
        </p>
      </div>

      <form
        onSubmit={handleCreate}
        className="mb-8 rounded-xl border border-slate-200 bg-white p-5 dark:border-slate-800 dark:bg-slate-900"
      >
        <h2 className="mb-4 flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
          <Plus size={17} className="text-[#006633]" />
          Add a department
        </h2>

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="dept-name"
              className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              Name <span className="text-red-500">*</span>
            </label>
            <input
              id="dept-name"
              type="text"
              value={form.name}
              onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
              required
              placeholder="e.g. Hostel & Accommodation"
              className={inputClass('name')}
            />
            {fieldErrors.name && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">{fieldErrors.name}</p>
            )}
          </div>

          <div>
            <label
              htmlFor="dept-category"
              className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              Category <span className="text-red-500">*</span>
            </label>
            <CategoryPicker
              key={categoryPickerKey}
              value={form.category}
              onChange={(category) => setForm((p) => ({ ...p, category }))}
              error={fieldErrors.category}
            />
            {fieldErrors.category && (
              <p className="mt-1 text-xs text-red-600 dark:text-red-400">{fieldErrors.category}</p>
            )}
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Applied to every report sent here.
            </p>
          </div>

          <div className="sm:col-span-2">
            <label
              htmlFor="dept-description"
              className="mb-1 block text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              Description{' '}
              <span className="font-normal text-slate-400 dark:text-slate-500">(optional)</span>
            </label>
            <input
              id="dept-description"
              type="text"
              value={form.description}
              onChange={(e) => setForm((p) => ({ ...p, description: e.target.value }))}
              placeholder="What this desk handles"
              className={inputClass('description')}
            />
            {fieldErrors.slug && (
              <p className="mt-1 flex items-start gap-1 text-xs text-red-600 dark:text-red-400">
                <AlertCircle size={13} className="mt-0.5 shrink-0" />
                {fieldErrors.slug}
              </p>
            )}
          </div>
        </div>

        <div className="mt-4 flex justify-end">
          <button
            type="submit"
            disabled={creating || !form.name.trim()}
            className="rounded-lg bg-[#006633] px-5 py-2 text-sm font-semibold text-white hover:brightness-110 disabled:opacity-60"
          >
            {creating ? 'Adding…' : 'Add department'}
          </button>
        </div>
      </form>

      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
        Current departments {!loading && `(${departments.length})`}
      </h2>

      {/*
        Reports that reached no desk at all.
        
        Shown here because this is where somebody would come looking for the
        discrepancy between "five reports exist" and "the desks add up to four".
        An unrouted report is on the board and in nobody's queue.
      */}
      {!loading && unrouted > 0 && (
        <div
          role="status"
          className="mb-4 flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200"
        >
          <AlertCircle size={15} className="mt-0.5 shrink-0" />
          <span>
            {unrouted} open report{unrouted === 1 ? '' : 's'} {unrouted === 1 ? 'has' : 'have'} no
            department, so {unrouted === 1 ? 'it is' : 'they are'} in nobody&apos;s queue. Route{' '}
            {unrouted === 1 ? 'it' : 'them'} from the report page.
          </span>
        </div>
      )}

      {loading ? (
        <div className="space-y-3" role="status" aria-label="Loading departments">
          {Array.from({ length: 4 }, (_, i) => (
            <DepartmentSkeleton key={i} />
          ))}
        </div>
      ) : departments.length === 0 ? (
        <p className="rounded-xl border border-dashed border-slate-300 p-8 text-center text-sm text-slate-500 dark:border-slate-700 dark:text-slate-400">
          No departments yet. Add one above so students have somewhere to send reports.
        </p>
      ) : (
        <ul className="space-y-3">
          {departments.map((dept) => (
            <li
              key={dept.id}
              className={`rounded-xl border p-4 ${
                dept.isActive
                  ? 'border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900'
                  : // Retired desks are dimmed rather than hidden: an admin
                    // needs to find one to reactivate it.
                    'border-slate-200 bg-slate-50 opacity-75 dark:border-slate-800 dark:bg-slate-950'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold text-slate-900 dark:text-white">
                      {dept.name}
                    </h3>

                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                      {CATEGORIES[dept.category]?.label ?? dept.category}
                    </span>

                    {!dept.isActive && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                        Hidden from students
                      </span>
                    )}

                    {/*
                      The condition this screen exists to surface: work waiting
                      at a desk nobody staffs. Called out rather than left for
                      an admin to deduce from two separate numbers.
                    */}
                    {dept.isActive && dept.staffCount === 0 && dept.openTicketCount > 0 && (
                      <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800 dark:bg-red-950 dark:text-red-300">
                        Unstaffed with open reports
                      </span>
                    )}
                  </div>

                  {dept.description && (
                    <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                      {dept.description}
                    </p>
                  )}

                  {/*
                    Open first, because that is the number an admin acts on. The
                    total was the only figure shown before, which made every desk
                    read as idle — including the three that had a live backlog.
                  */}
                  <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500 dark:text-slate-500">
                    <span
                      className={
                        dept.openTicketCount > 0
                          ? 'font-semibold text-slate-700 dark:text-slate-300'
                          : ''
                      }
                    >
                      {dept.openTicketCount} open
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {dept.ticketCount} total report{dept.ticketCount === 1 ? '' : 's'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span className="inline-flex items-center gap-1">
                      <Users size={12} />
                       {dept.staffCount} SRC rep{dept.staffCount === 1 ? '' : 's'}
                    </span>
                    <span aria-hidden="true">·</span>
                    <code className="font-mono">{dept.slug}</code>
                  </p>
                </div>

                <div className="flex shrink-0 flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => setExpanded((current) => (current === dept.id ? null : dept.id))}
                    aria-expanded={expanded === dept.id}
                    className="flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <Users size={13} />
                     SRC Reps ({dept.staffCount})
                    <ChevronDown
                      size={13}
                      className={`transition-transform ${expanded === dept.id ? 'rotate-180' : ''}`}
                      aria-hidden="true"
                    />
                  </button>

                  <button
                    type="button"
                    onClick={() => toggleActive(dept)}
                    disabled={busyId === dept.id}
                    className="flex min-h-9 items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                  >
                    <Power size={13} />
                    {dept.isActive ? 'Hide' : 'Restore'}
                  </button>

                  <button
                    type="button"
                    onClick={() => remove(dept)}
                    disabled={busyId === dept.id}
                    aria-label={`Remove ${dept.name}`}
                    className="flex min-h-9 items-center gap-1.5 rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50 dark:border-red-900/50 dark:text-red-400 dark:hover:bg-red-950/40"
                  >
                    {dept.ticketCount > 0 ? <X size={13} /> : <Trash2 size={13} />}
                    Remove
                  </button>
                </div>
              </div>

              {/* Mounted only when expanded, so its request is made on demand
                  rather than eight times on page load. */}
              {expanded === dept.id && (
                  <StaffPanel
                    department={dept}
                    allStaff={allStaff}
                    onChanged={handleStaffChanged}
                  />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
