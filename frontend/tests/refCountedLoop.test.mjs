/**
 * The reference-counting invariant behind the duplicate-polling fix.
 *
 * The defect: `NotificationBell` is mounted twice by the shell (desktop and
 * mobile header clusters, both always in the React tree because their
 * responsive visibility is CSS-only), and each instance owned its own 60s
 * `setInterval`. Every signed-in tab therefore polled `GET /api/notifications`
 * twice a minute instead of once — and that endpoint costs three database
 * queries per call.
 *
 * The fix moves the loop into a module-level store built on
 * `createRefCountedLoop`. What follows asserts the property that makes the fix
 * structural rather than cosmetic: one loop for any number of subscribers, and
 * none when there are none. If this file passes, adding a third bell cannot
 * re-introduce duplicate polling.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createRefCountedLoop } from '../src/lib/refCountedLoop.js';

/** Records start/stop calls so the assertions can be about counts, not spies. */
const tracker = () => {
  const calls = { start: 0, stop: 0 };
  const loop = createRefCountedLoop({
    start: () => {
      calls.start += 1;
    },
    stop: () => {
      calls.stop += 1;
    },
  });
  return { loop, calls };
};

describe('createRefCountedLoop', () => {
  it('requires start and stop functions', () => {
    assert.throws(() => createRefCountedLoop({}), TypeError);
    assert.throws(() => createRefCountedLoop({ start: () => {} }), TypeError);
  });

  it('does not start until something subscribes', () => {
    const { loop, calls } = tracker();
    assert.equal(calls.start, 0);
    assert.equal(loop.count, 0);
    assert.equal(loop.running, false);
  });

  it('starts exactly once for the first subscriber', () => {
    const { loop, calls } = tracker();
    loop.acquire();
    assert.equal(calls.start, 1);
    assert.equal(loop.running, true);
  });

  /**
   * This is the regression test for the reported defect. Two bells, one loop.
   */
  it('does not start a second loop for a second subscriber', () => {
    const { loop, calls } = tracker();
    loop.acquire();
    loop.acquire();

    assert.equal(calls.start, 1, 'two subscribers must share one loop');
    assert.equal(loop.count, 2);
    assert.equal(loop.running, true);
  });

  it('holds the invariant for any number of subscribers', () => {
    const { loop, calls } = tracker();
    const releases = [];
    for (let i = 0; i < 25; i += 1) releases.push(loop.acquire());

    assert.equal(calls.start, 1, '25 subscribers must still share one loop');
    assert.equal(loop.count, 25);

    // Releasing all but one must not stop it.
    for (let i = 0; i < 24; i += 1) releases[i]();
    assert.equal(calls.stop, 0, 'the loop must survive while any subscriber remains');
    assert.equal(loop.running, true);

    releases[24]();
    assert.equal(calls.stop, 1);
    assert.equal(loop.running, false);
    assert.equal(loop.count, 0);
  });

  it('keeps running while one of two subscribers leaves', () => {
    const { loop, calls } = tracker();
    const offA = loop.acquire();
    loop.acquire();

    offA();
    assert.equal(calls.stop, 0);
    assert.equal(loop.count, 1);
    assert.equal(loop.running, true);
  });

  it('stops when the last subscriber leaves', () => {
    const { loop, calls } = tracker();
    const off = loop.acquire();
    off();

    assert.equal(calls.stop, 1);
    assert.equal(loop.running, false);
  });

  /**
   * A double release would drive the count negative and the loop would then
   * never stop — a leaked interval for the life of the tab.
   */
  it('treats a repeated release as a no-op', () => {
    const { loop, calls } = tracker();
    const offA = loop.acquire();
    loop.acquire();

    offA();
    offA();
    offA();

    assert.equal(loop.count, 1, 'a double release must not drive the count negative');
    assert.equal(calls.stop, 0);
    assert.equal(loop.running, true);
  });

  it('restarts cleanly, preserving the subscriber count', () => {
    const { loop, calls } = tracker();
    loop.acquire();
    loop.acquire();

    loop.restart();

    assert.equal(calls.stop, 1);
    assert.equal(calls.start, 2);
    assert.equal(loop.count, 2, 'restart must not disturb the subscriber count');
    assert.equal(loop.running, true);
  });

  /**
   * `resetNotifications()` is called on sign-out. If nothing is subscribed —
   * the signed-out shell renders no bell — clearing state must not start a
   * loop as a side effect.
   */
  it('restart is a no-op when nothing is subscribed', () => {
    const { loop, calls } = tracker();
    loop.restart();

    assert.equal(calls.start, 0, 'restart must not start a loop with no subscribers');
    assert.equal(calls.stop, 0);
    assert.equal(loop.running, false);
  });

  it('can be re-acquired after fully stopping', () => {
    const { loop, calls } = tracker();
    const off = loop.acquire();
    off();
    loop.acquire();

    assert.equal(calls.start, 2);
    assert.equal(calls.stop, 1);
    assert.equal(loop.running, true);
  });

  it('never reports running with zero subscribers', () => {
    const { loop } = tracker();
    const releases = [loop.acquire(), loop.acquire(), loop.acquire()];
    for (const release of releases) {
      release();
      assert.ok(
        loop.count > 0 || loop.running === false,
        'running must be false whenever the count reaches zero'
      );
    }
    assert.equal(loop.count, 0);
    assert.equal(loop.running, false);
  });
});
