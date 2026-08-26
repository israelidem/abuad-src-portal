/**
 * Small formatting helpers shared by the console panels.
 *
 * Separate from DevUI.jsx because a module that exports both components and plain
 * functions breaks Fast Refresh — React cannot tell whether the change is
 * hot-swappable and reloads the tree, losing every panel's filter state.
 */

/**
 * Maps an HTTP status, or a health word, onto a pill tone.
 *
 * One place, so a 503 is never amber on one screen and red on another. Accepts
 * both shapes because the console genuinely shows both: numeric statuses from the
 * request inspector, and words like `degraded` or `not-configured` from the
 * health and dependency probes.
 */
export const statusTone = (value) => {
  if (typeof value === 'number') {
    if (value >= 500) return 'bad';
    if (value >= 400) return 'warn';
    if (value >= 300) return 'info';
    return 'good';
  }

  const word = String(value ?? '').toLowerCase();
  if (['ok', 'up', 'good', 'healthy', 'true'].includes(word)) return 'good';
  if (['degraded', 'warn', 'warning', 'not-configured', 'partial'].includes(word)) return 'warn';
  if (['error', 'down', 'failed', 'bad'].includes(word)) return 'bad';
  return 'neutral';
};

/**
 * Bytes as a human figure.
 *
 * Rounds to one decimal from megabytes upward. Table and index sizes are read to
 * compare magnitudes, not to audit exact allocation, so "42.7 MB" is more useful
 * than "44774195".
 */
export const formatBytes = (bytes) => {
  const value = Number(bytes ?? 0);
  if (!value) return '0 B';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} KB`;
  if (value < 1024 * 1024 * 1024) return `${Math.round((value / 1024 / 1024) * 10) / 10} MB`;
  return `${Math.round((value / 1024 / 1024 / 1024) * 100) / 100} GB`;
};

/** Seconds as a rounded minutes/hours figure, for uptimes. */
export const formatDuration = (seconds) => {
  const value = Number(seconds ?? 0);
  if (value < 60) return `${Math.round(value)}s`;
  if (value < 3600) return `${Math.round(value / 60)}m`;
  if (value < 86_400) return `${Math.round((value / 3600) * 10) / 10}h`;
  return `${Math.round((value / 86_400) * 10) / 10}d`;
};
