import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { db } from '../../functions/src/shared/firebase';
import { checkoutGivingId, persistGivingCheckoutSession, reserveGivingCheckout } from '../../functions/src/modules/giving/checkout-attempt';

const ids: string[] = [];
afterEach(async () => {
  await Promise.all(ids.splice(0).flatMap((id) => [db.doc(`giving/${id}`).delete(), db.doc(`givingPaymentMetadata/${id}`).delete()]));
});

describe('checkout response and webhook races', () => {
  it.each(['completed', 'refunded', 'failed'])('does not overwrite webhook state %s with a late checkout response', async (status) => {
    const id = `attempt-${randomUUID()}`; ids.push(id);
    const ref = db.doc(`giving/${id}`);
    await ref.set({ status });
    await persistGivingCheckoutSession(ref, { stripeCheckoutSessionId: 'cs_late' }, { status: 'pending' });
    expect((await ref.get()).get('status')).toBe(status);
    expect((await db.doc(`givingPaymentMetadata/${id}`).get()).get('stripeCheckoutSessionId')).toBe('cs_late');
  });

  it('freezes parameters and expiry across concurrent retries and never replaces the existing giving record', async () => {
    const id = checkoutGivingId('donor', randomUUID())!; ids.push(id);
    const ref = db.doc(`giving/${id}`);
    const expires = Math.floor(Date.now() / 1000) + 3600;
    const requests = await Promise.all([
      reserveGivingCheckout(ref, { churchId: 'church', userId: 'donor', status: 'creating' }, 'fingerprint', { expires_at: expires, customer_email: 'original@example.test' }),
      reserveGivingCheckout(ref, { churchId: 'church', userId: 'donor', status: 'creating' }, 'fingerprint', { expires_at: expires + 100, customer_email: 'later@example.test' }),
    ]);
    expect(requests[0].parameters).toEqual(requests[1].parameters);
    await persistGivingCheckoutSession(ref, { stripeCheckoutSessionId: 'cs_stable', checkoutUrl: 'https://checkout.stripe.com/c/pay/cs_stable' }, { status: 'pending' });
    const retry = await reserveGivingCheckout(ref, {}, 'fingerprint', {});
    expect(retry.cached?.sessionId).toBe('cs_stable');
    expect((await ref.get()).get('status')).toBe('pending');
    await expect(reserveGivingCheckout(ref, {}, 'changed', {})).rejects.toMatchObject({ code: 'failed-precondition' });
  });
});
