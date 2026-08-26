/**
 * The client-side developer tool registry.
 *
 * WHY THIS FILE EXISTS
 * ------------------------------------------------------------
 * `src/lib/devTools.js` is a mirror of `backend/src/config/devTools.js`, and
 * mirrors go stale. The codebase already documents a bug caused by exactly this:
 * `lib/roles.js` mirrors the server's role hierarchy, and when DEV was added the
 * client's derived flags were missed, so a DEV account was authorised by every
 * endpoint and turned away by its own navigation.
 *
 * Drift is caught in two places, deliberately, because they catch different
 * mistakes:
 *
 *   - At runtime, the Command Center calls `compareWithServer` against
 *     `GET /api/dev/registry` and renders any difference. That catches a rename
 *     or a `kind` change — the cases a static count cannot see.
 *   - Here, at build time, with the same assertions the server's own test makes.
 *     That catches a miscount and a malformed entry before anything is deployed.
 *
 * These tests import the module directly with `node --test`, which means the
 * module must stay free of JSX and of any import that needs a DOM. It imports
 * only lucide icons, which are plain functions.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEV_TOOLS,
  DEV_CATEGORIES,
  KIND_LABELS,
  getDevTool,
  devToolsByCategory,
  searchDevTools,
  compareWithServer,
} from '../src/lib/devTools.js';

/** The category ids the server declares, in its order. Mirrored deliberately. */
const SERVER_CATEGORY_IDS = [
  'overview',
  'monitoring',
  'users',
  'reports',
  'notifications',
  'database',
  'pwa',
  'testing',
  'configuration',
  'diagnostics',
  'emergency',
];

describe('the client registry', () => {
  test('lists exactly 35 tools', () => {
    assert.equal(DEV_TOOLS.length, 35);
  });

  test('ids are unique and are URL-safe', () => {
    const ids = DEV_TOOLS.map((tool) => tool.id);
    assert.equal(new Set(ids).size, 35);

    for (const id of ids) {
      // These ids are URL segments and appear in bookmarks and incident
      // write-ups, so they are restricted to what survives both.
      assert.match(id, /^[a-z][a-z0-9-]*$/, `${id} is not a safe URL segment`);
    }
  });

  test('numbers are 1..35 with none missed', () => {
    const numbers = DEV_TOOLS.map((tool) => tool.number).sort((a, b) => a - b);
    assert.deepEqual(
      numbers,
      Array.from({ length: 35 }, (_, index) => index + 1)
    );
  });

  test('every tool has a category the sidebar renders', () => {
    const known = new Set(DEV_CATEGORIES.map((category) => category.id));
    for (const tool of DEV_TOOLS) {
      assert.ok(known.has(tool.category), `${tool.id}: unknown category ${tool.category}`);
    }
  });

  test('the categories match the server, in the same order', () => {
    // The order is not cosmetic: the sidebar is arranged by how an incident is
    // worked, and Emergency Controls is last so it is not clicked by habit.
    assert.deepEqual(
      DEV_CATEGORIES.map((category) => category.id),
      SERVER_CATEGORY_IDS
    );
  });

  test('every tool declares a kind the badge can render', () => {
    for (const tool of DEV_TOOLS) {
      assert.ok(KIND_LABELS[tool.kind], `${tool.id}: no label for kind ${tool.kind}`);
    }
  });

  test('every tool has an icon component and a blurb', () => {
    for (const tool of DEV_TOOLS) {
      // lucide-react icons are `forwardRef` results, which are objects rather
      // than plain functions — so this checks "renderable", not "function".
      assert.ok(tool.icon, `${tool.id}: no icon`);
      assert.ok(
        typeof tool.icon === 'function' || typeof tool.icon === 'object',
        `${tool.id}: icon is not a renderable component`
      );

      // The blurb is searched as well as displayed — somebody looking for the
      // profiler types "slow", not "Performance Profiler".
      assert.ok(tool.blurb?.length > 15, `${tool.id}: blurb is too short to be searchable`);
    }
  });

  test('every category has at least one tool', () => {
    // An empty category renders as a heading with nothing under it.
    assert.equal(devToolsByCategory().length, DEV_CATEGORIES.length);
  });

  test('grouping exposes each tool exactly once, ordered by number', () => {
    const grouped = devToolsByCategory();
    const flat = grouped.flatMap((category) => category.tools);

    assert.equal(flat.length, 35);
    assert.equal(new Set(flat.map((tool) => tool.id)).size, 35);

    for (const category of grouped) {
      const numbers = category.tools.map((tool) => tool.number);
      assert.deepEqual(numbers, [...numbers].sort((a, b) => a - b), `${category.id} is unordered`);
    }
  });

  test('getDevTool resolves a known id and refuses an unknown one', () => {
    assert.equal(getDevTool('command-center').number, 35);
    assert.equal(getDevTool('no-such-tool'), null);
  });
});

describe('search', () => {
  test('an empty query returns everything', () => {
    assert.equal(searchDevTools('').length, 35);
    assert.equal(searchDevTools(undefined).length, 35);
  });

  test('matches the name', () => {
    const results = searchDevTools('emergency');
    assert.ok(results.some((tool) => tool.id === 'emergency'));
  });

  test('matches the blurb, because people search by symptom', () => {
    // Somebody whose portal feels slow does not know the tool is called
    // "Performance Profiler".
    const results = searchDevTools('lag');
    assert.ok(
      results.some((tool) => tool.id === 'performance'),
      'searching "lag" should find the profiler'
    );
  });

  test('matches the tool number', () => {
    assert.ok(searchDevTools('34').some((tool) => tool.id === 'emergency'));
  });

  test('is case-insensitive', () => {
    assert.deepEqual(
      searchDevTools('FLAGS').map((t) => t.id),
      searchDevTools('flags').map((t) => t.id)
    );
  });

  test('an unmatched query returns nothing rather than everything', () => {
    // Falling back to the full list would silently hide that the search failed.
    assert.equal(searchDevTools('zzzzz-nothing').length, 0);
  });
});

describe('drift detection against the server registry', () => {
  /** Builds a server-shaped payload from the client list. */
  const asServerPayload = (tools = DEV_TOOLS) =>
    SERVER_CATEGORY_IDS.map((id) => ({
      id,
      tools: tools
        .filter((tool) => tool.category === id)
        .map((tool) => ({ id: tool.id, kind: tool.kind, number: tool.number })),
    }));

  test('reports in sync when the lists agree', () => {
    const result = compareWithServer(asServerPayload());

    assert.equal(result.inSync, true);
    assert.equal(result.clientCount, 35);
    assert.equal(result.serverCount, 35);
  });

  test('reports a tool the server has and this build does not', () => {
    const payload = asServerPayload();
    payload[0].tools.push({ id: 'brand-new-tool', kind: 'read', number: 36 });

    const result = compareWithServer(payload);
    assert.equal(result.inSync, false);
    assert.deepEqual(result.missingInClient, ['brand-new-tool']);
  });

  test('reports a tool this build has and the server does not', () => {
    const payload = asServerPayload(DEV_TOOLS.filter((tool) => tool.id !== 'flags'));

    const result = compareWithServer(payload);
    assert.equal(result.inSync, false);
    assert.deepEqual(result.missingOnServer, ['flags']);
  });

  /*
   * The most important of the three.
   *
   * `kind` is what the UI renders its read-only / changes-data badge from. If the
   * client believes a tool is read-only and the server treats it as a mutation,
   * the badge is a false safety claim shown to the person deciding whether to
   * click — which is worse than showing no badge.
   */
  test('reports a kind mismatch, which makes a safety badge wrong', () => {
    const payload = asServerPayload().map((category) => ({
      ...category,
      tools: category.tools.map((tool) =>
        tool.id === 'health' ? { ...tool, kind: 'mutate' } : tool
      ),
    }));

    const result = compareWithServer(payload);
    assert.equal(result.inSync, false);
    assert.deepEqual(result.kindMismatches, [
      { id: 'health', client: 'read', server: 'mutate' },
    ]);
  });

  test('returns null for a payload it cannot read', () => {
    // A failed registry fetch must not be reported as "in sync".
    assert.equal(compareWithServer(undefined), null);
    assert.equal(compareWithServer(null), null);
    assert.equal(compareWithServer({ not: 'an array' }), null);
  });
});

describe('mutating tools are visibly marked', () => {
  test('the tools that write are the ones expected to write', () => {
    /*
     * Written out rather than derived, so adding a mutating tool is a deliberate
     * change to this list and gets reviewed. The nine here are the only client
     * entries whose badge says "changes data", and every one of them is required
     * by the server registry to be audited and confirmed.
     */
    const expected = [
      'errors',
      'push-tester',
      'notification-queue',
      'test-data',
      'cleanup',
      'reconcile',
      'cache',
      'flags',
      'emergency',
    ].sort();

    const actual = DEV_TOOLS.filter((tool) => tool.kind === 'mutate')
      .map((tool) => tool.id)
      .sort();

    assert.deepEqual(actual, expected);
  });

  test('the browser-only tools cannot touch the server', () => {
    // These three act on the machine reading them. Marked 'client' so the badge
    // says so, which is what stops somebody assuming "clear caches" is portal-wide.
    const expected = ['api-tester', 'device', 'service-worker', 'client-cache'].sort();
    const actual = DEV_TOOLS.filter((tool) => tool.kind === 'client')
      .map((tool) => tool.id)
      .sort();

    assert.deepEqual(actual, expected);
  });

  test('everything else is read-only', () => {
    const counts = DEV_TOOLS.reduce((acc, tool) => {
      acc[tool.kind] = (acc[tool.kind] ?? 0) + 1;
      return acc;
    }, {});

    assert.equal(counts.mutate + counts.client + counts.read, 35);
    // The console is overwhelmingly a read surface, and it should stay that way.
    assert.ok(counts.read > counts.mutate, 'most tools should be read-only');
  });
});
