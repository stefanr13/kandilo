import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStripe } from '../../functions/src/shared/clients';
import { isFunctionsEmulatorTestMode } from '../../functions/src/shared/emulatorTest';
import {
  appCheckCallableOptions,
  replayProtectedCallableOptions,
  assertFreshAppCheck,
  assertSuperAdmin,
  getPrimaryVerifiedEmailsForUids,
  assertVerifiedNonAnonymousUser,
} from '../../functions/src/shared/security';

type CallableRequest = Parameters<typeof assertSuperAdmin>[0];

const getUsers = vi.hoisted(() => vi.fn());
vi.mock('../../functions/src/shared/firebase', () => ({ auth: { getUsers }, db: {} }));
afterEach(() => vi.unstubAllEnvs());

describe('Production request security boundaries', () => {
  it('sends restricted email only to verified enabled accounts', async () => {
    getUsers.mockResolvedValueOnce({ users: [
      { email: 'Member@Example.com', emailVerified: true, disabled: false },
      { email: 'disabled@example.com', emailVerified: true, disabled: true },
      { email: 'unverified@example.com', emailVerified: false, disabled: false },
    ] });
    await expect(getPrimaryVerifiedEmailsForUids(['member', 'disabled', 'unverified'])).resolves.toEqual(['member@example.com']);
  });

  it('does not accept test identities when only the test-mode environment variable is set', () => {
    vi.stubEnv('FUNCTIONS_EMULATOR', 'false');
    vi.stubEnv('KANDILO_FUNCTIONS_TEST_MODE', 'true');
    const forged = {
      data: { __testAuth: { uid: 'forged-admin', superAdmin: true, emailVerified: true } },
      rawRequest: { header: () => 'forged-admin' },
    } as unknown as CallableRequest;
    expect(isFunctionsEmulatorTestMode()).toBe(false);
    expect(() => assertSuperAdmin(forged)).toThrow('Must be signed in.');
    expect(() => assertVerifiedNonAnonymousUser(forged)).toThrow('Must be signed in.');
  });

  it('requires attestation and rejects consumed mutation tokens', () => {
    vi.stubEnv('FUNCTIONS_EMULATOR', 'false');
    expect(appCheckCallableOptions).toMatchObject({ enforceAppCheck: true });
    expect(replayProtectedCallableOptions).toMatchObject({ enforceAppCheck: true, consumeAppCheckToken: true });
    expect(() => assertFreshAppCheck({} as CallableRequest)).toThrow('Valid app attestation is required.');
    expect(() => assertFreshAppCheck({ app: { alreadyConsumed: true } } as CallableRequest)).toThrow('This request was already used.');
    expect(() => assertFreshAppCheck({ app: { alreadyConsumed: false } } as CallableRequest)).not.toThrow();
  });

  it('verifies the original webhook bytes with the real Stripe SDK, including signature age', () => {
    vi.stubEnv('FUNCTIONS_EMULATOR', 'false');
    // The SDK here only verifies local signatures and never calls the provider.
    vi.stubEnv('STRIPE_SECRET_KEY', 'rk_live_local_signature_fixture');
    const stripe = getStripe();
    const secret = 'whsec_security_regression';
    const payload = JSON.stringify({ id: 'evt_security', type: 'checkout.session.completed', data: { object: { amount_total: 1000 } } });
    const header = stripe.webhooks.generateTestHeaderString({ payload, secret });
    expect(stripe.webhooks.constructEvent(Buffer.from(payload), header, secret).id).toBe('evt_security');
    expect(() => stripe.webhooks.constructEvent(Buffer.from(payload.replace('1000', '1')), header, secret)).toThrow();
    expect(() => stripe.webhooks.constructEvent(Buffer.from(payload), header, 'whsec_wrong')).toThrow();
    const expired = stripe.webhooks.generateTestHeaderString({ payload, secret, timestamp: Math.floor(Date.now() / 1000) - 600 });
    expect(() => stripe.webhooks.constructEvent(Buffer.from(payload), expired, secret)).toThrow();
  });
});
