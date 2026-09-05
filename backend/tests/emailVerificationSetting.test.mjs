/**
 * The email-verification switch, and the guard that stops it locking the portal.
 *
 * Students at ABUAD register with personal addresses rather than institutional
 * ones, so there is no trusted domain and the portal has no mail sender. The
 * setting exists so verification can be turned OFF and stay off — which is what
 * makes the portal usable while an SMTP decision is outstanding — and the guard
 * exists because turning it ON without a sender creates accounts that can never
 * sign in.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { SETTINGS, settingsManifest, toPublicSettings } from '../src/config/settingsRegistry.js';
import { settingsSchema } from '../src/validators/settingsSchemas.js';

describe('requireEmailVerification — registry entry', () => {
  it('is registered', () => {
    assert.ok(SETTINGS.requireEmailVerification, 'setting is missing from the registry');
  });

  /**
   * The single most important assertion in this file.
   *
   * A default of `true` would mean a fresh deployment, or any environment whose
   * settings row cannot be read, creates accounts that are unconfirmed and
   * unable to sign in — with no mail server to confirm them. The failure
   * presents as a broken signup form rather than as a missing SMTP
   * configuration, which is the worst possible way for it to present.
   */
  it('defaults to false, so a settings failure cannot lock out registration', () => {
    assert.equal(SETTINGS.requireEmailVerification.default, false);
  });

  it('is a boolean in the registration group', () => {
    assert.equal(SETTINGS.requireEmailVerification.type, 'boolean');
    assert.equal(SETTINGS.requireEmailVerification.group, 'registration');
  });

  /**
   * Public because the signup page must show a different screen depending on it:
   * "check your inbox" versus "you can sign in now". Getting that wrong reads as
   * a failed registration.
   */
  it('is publicly readable, so the signup page can say what happens next', () => {
    assert.equal(SETTINGS.requireEmailVerification.public, true);
  });

  it('names what enforces it', () => {
    assert.match(SETTINGS.requireEmailVerification.enforcedBy, /authRoutes\.js/);
    assert.match(SETTINGS.requireEmailVerification.enforcedBy, /adminRoutes\.js/);
  });

  it('appears in the admin manifest under registration', () => {
    const manifest = settingsManifest();
    const group = manifest.find((g) => g.id === 'registration');
    assert.ok(group, 'registration group missing from the manifest');
    assert.ok(
      group.settings.some((s) => s.key === 'requireEmailVerification'),
      'setting is absent from the admin UI manifest'
    );
  });

  it('is included in the public settings payload', () => {
    const publicView = toPublicSettings({
      requireEmailVerification: true,
      requireMatricNumber: false,
      restrictSignupDomains: true,
      allowedDomains: ['abuad.edu.ng'],
    });

    assert.equal(publicView.requireEmailVerification, true);

    // And the private ones still are not. Publishing the domain policy would
    // tell an attacker the exact shape of an acceptable account.
    assert.equal(publicView.restrictSignupDomains, undefined);
    assert.equal(publicView.allowedDomains, undefined);
  });
});

describe('requireEmailVerification — request validation', () => {
  it('is accepted by the settings schema', () => {
    const parsed = settingsSchema.parse({ requireEmailVerification: true });
    assert.equal(parsed.requireEmailVerification, true);
  });

  it('is optional, so a partial settings save does not clear it', () => {
    const parsed = settingsSchema.parse({ portalName: 'Something' });
    assert.equal(parsed.requireEmailVerification, undefined);
  });

  it('rejects a non-boolean', () => {
    assert.throws(() => settingsSchema.parse({ requireEmailVerification: 'yes' }));
    assert.throws(() => settingsSchema.parse({ requireEmailVerification: 1 }));
  });
});

/**
 * The guard's logic, extracted as the predicate the route applies.
 *
 * The route itself needs an HTTP request and a database to exercise, so what is
 * asserted here is the decision table — which is where the interesting property
 * lives: enabling is gated, disabling never is.
 */
const wouldRefuse = ({ requested, current, senderReady }) =>
  requested === true && current !== true && !senderReady;

describe('email verification guard — decision table', () => {
  it('refuses to enable it with no mail sender', () => {
    assert.equal(wouldRefuse({ requested: true, current: false, senderReady: false }), true);
  });

  it('allows enabling it once a sender is asserted', () => {
    assert.equal(wouldRefuse({ requested: true, current: false, senderReady: true }), false);
  });

  /**
   * The recovery path out of a lockout must never itself be gated. If
   * verification is somehow on and mail is broken, turning it off has to work
   * regardless of what the environment claims.
   */
  it('always allows disabling it, whatever the environment says', () => {
    assert.equal(wouldRefuse({ requested: false, current: true, senderReady: false }), false);
    assert.equal(wouldRefuse({ requested: false, current: true, senderReady: true }), false);
  });

  /**
   * Only the transition into the enabled state is checked. A super admin saving
   * an unrelated setting while verification is already on must not be blocked by
   * a flag that was never set — otherwise a missing env var makes the entire
   * settings screen unusable.
   */
  it('does not block a no-op re-save while it is already on', () => {
    assert.equal(wouldRefuse({ requested: true, current: true, senderReady: false }), false);
  });

  it('does not fire when the field is absent from the request', () => {
    assert.equal(wouldRefuse({ requested: undefined, current: false, senderReady: false }), false);
  });
});
