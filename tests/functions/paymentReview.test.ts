import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { auth, db } from '../../functions/src/shared/firebase';
import { finalizeTaxReceiptEmail, issueTaxReceiptForGiving } from '../../functions/src/modules/giving/operations';
import { handleStripePaymentReview } from '../../functions/src/modules/giving/payment-review';
import { reconcilePaymentReview, settledAdjustments } from '../../functions/src/modules/giving/reconcile-payment-review';

function providerFixture(amount: number) {
  const id = randomUUID();
  const eventId = 'evt_' + id;
  const charge = { id: 'ch_' + id, payment_intent: 'pi_' + id, livemode: false, paid: true, captured: true,
    amount_captured: amount, amount, created: 1767200000, currency: 'usd', metadata: { givingId: id, churchId: id, userId: id,
      amountCents: String(amount), currency: 'usd' } };
  const adjustment = { id: 'dp_' + id, status: 'won', charge: charge.id, currency: 'usd', amount };
  const stripe = { charges: { retrieve: async () => charge }, disputes: { list: () => [adjustment] }, refunds: { list: () => [] } };
  const event = { id: eventId, livemode: false, type: 'charge.dispute.closed', data: { object: adjustment } };
  return { id, charge, adjustment, stripe, event };
}

describe('financial review', () => {
  it.each(['success', 'failure'])('keeps voided receipt and mirror intact on late email %s', async (outcome) => {
    const id = randomUUID(), receipt = db.doc(`taxReceipts/${id}`), gift = db.doc(`giving/${id}`);
    const claimed = { emailSendAttemptId: 'old_provider_attempt' };
    const result = outcome === 'failure' ? { errorCode: 'tax_receipt_provider_rejected', providerResult: 'rejected' as const } : { providerResult: 'accepted' as const };
    await receipt.set({ status: 'voided', kind: 'single', givingId: id });
    await gift.set({ status: 'refunded', taxReceiptStatus: 'voided' });
    expect(await finalizeTaxReceiptEmail(receipt, claimed, 'system', result)).toBe(false);
    expect(await finalizeTaxReceiptEmail(receipt, claimed, 'system', result)).toBe(false);
    const attempts = await receipt.collection('emailDeliveryAttempts').get();
    expect(attempts.size).toBe(1);
    expect(attempts.docs[0].id).toBe(claimed.emailSendAttemptId);
    expect(attempts.docs[0].data()).toEqual({ result: result.providerResult, recordedAt: expect.anything() });
    expect((await receipt.get()).get('status')).toBe('voided');
    expect((await gift.get()).get('taxReceiptStatus')).toBe('voided');
  });

  it.each(['success', 'failure'])('releases the active claim and preserves a financial hold on late %s', async (outcome) => {
    const id = randomUUID(), receipt = db.doc(`taxReceipts/${id}`), gift = db.doc(`giving/${id}`);
    const claimed = { emailSendAttemptId: 'active_provider_attempt' };
    await receipt.set({ ...claimed, status: 'issued', kind: 'single', givingId: id });
    await gift.set({ status: 'payment_review_required', taxReceiptStatus: 'issued' });
    const result = outcome === 'failure' ? 'rejected' : 'accepted';
    expect(await finalizeTaxReceiptEmail(receipt, claimed, 'system', {
      providerResult: result, errorCode: outcome === 'failure' ? 'tax_receipt_provider_rejected' : undefined,
    })).toBe(false);
    expect((await receipt.collection('emailDeliveryAttempts').doc(claimed.emailSendAttemptId).get()).get('result')).toBe(result);
    expect((await receipt.get()).get('status')).toBe('issued');
    expect((await receipt.get()).get('emailSendAttemptId')).toBeUndefined();
    expect((await gift.get()).data()).toEqual({ status: 'payment_review_required', taxReceiptStatus: 'issued' });
  });

  it('keeps pre-send validation separate from provider results and preserves a newer claim', async () => {
    const receipt = db.doc(`taxReceipts/${randomUUID()}`);
    const superseded = { emailSendAttemptId: 'superseded_attempt_identifier' };
    await receipt.set({ status: 'issued', emailSendAttemptId: 'new_attempt_identifier' });
    await finalizeTaxReceiptEmail(receipt, superseded, 'system', { errorCode: 'tax_receipt_pdf_failed' });
    expect((await receipt.collection('emailDeliveryAttempts').get()).empty).toBe(true);
    await finalizeTaxReceiptEmail(receipt, superseded, 'system', { providerResult: 'accepted' });
    expect((await receipt.collection('emailDeliveryAttempts').doc(superseded.emailSendAttemptId).get()).get('result')).toBe('accepted');
    expect((await receipt.get()).get('emailSendAttemptId')).toBe('new_attempt_identifier');
  });

  it('holds an open dispute and restores a won gift only after verified operator resolution', async () => {
    const { id, stripe, event, adjustment } = providerFixture(2400);
    const ref = db.doc(`giving/${id}`);
    await ref.set({ churchId: id, userId: id, status: 'completed', amountCents: 2400, currency: 'usd', taxReceiptStatus: 'sent' });
    await handleStripePaymentReview(event, stripe);
    await handleStripePaymentReview(event, stripe);
    expect((await ref.get()).get('status')).toBe('payment_review_required');
    adjustment.status = 'needs_response';
    await expect(reconcilePaymentReview(event.id, true, stripe)).rejects.toThrow('still open');
    adjustment.status = 'won';
    expect((await reconcilePaymentReview(event.id, false, stripe)).status).toBe('ready');
    expect((await ref.get()).get('status')).toBe('payment_review_required');
    expect((await reconcilePaymentReview(event.id, true, stripe)).status).toBe('resolved');
    expect((await ref.get()).data()).toMatchObject({ status: 'completed', taxReceiptStatus: 'sent', stripeDisputeLostCents: 0 });
    expect((await reconcilePaymentReview(event.id, true, stripe)).status).toBe('already_resolved');
  });

  it('voids old receipts on a chargeback and preserves the separate dispute amount', async () => {
    const { id, stripe, event, adjustment } = providerFixture(1000);
    const ref = db.doc(`giving/${id}`), receipt = db.doc(`taxReceipts/${id}`);
    await ref.set({ churchId: id, userId: id, status: 'completed', amountCents: 1000, currency: 'USD' });
    await receipt.set({ churchId: id, userId: id, givingId: id, kind: 'single', status: 'sent', receiptNumber: 'ORIGINAL' });
    adjustment.status = 'lost';
    await handleStripePaymentReview(event, stripe);
    await reconcilePaymentReview(event.id, true, stripe);
    expect((await ref.get()).data()).toMatchObject({ status: 'refunded', stripeDisputeLostCents: 1000, stripeAmountRefundedCents: 0 });
    expect((await receipt.get()).data()).toMatchObject({ status: 'voided', receiptNumber: 'ORIGINAL' });
  });

  it.each([
    { label: 'numeric refund', original: { status: 'refunded', stripeAmountRefundedCents: 3000, stripeRefundStatus: 'refunded' } },
    { label: 'legacy status only', original: { status: 'refunded' } },
    { label: 'legacy refund marker only', original: { status: 'completed', stripeRefundStatus: 'refunded' } },
  ])('restores a $label with a new receipt identity after refund failure', async ({ original, label }) => {
    const { id, charge, adjustment, stripe, event } = providerFixture(3000);
    const refund = { ...adjustment, id: 're_' + id, status: 'failed' };
    const provider = { ...stripe, refunds: { list: () => [refund] }, disputes: { list: () => [] } };
    const ref = db.doc(`giving/${id}`), receipt = db.doc(`taxReceipts/${id}`);
    await ref.set({ churchId: id, userId: id, amountCents: 3000, currency: 'USD',
      ...original, taxReceiptId: id, taxReceiptStatus: 'voided' });
    await receipt.set({ churchId: id, userId: id, givingId: id, kind: 'single', status: 'voided', receiptNumber: 'OLD' });
    await handleStripePaymentReview({ ...event, type: 'refund.failed', data: { object: refund } }, provider);
    await handleStripePaymentReview({ ...event, id: event.id + '_second', type: 'refund.failed', data: { object: refund } }, provider);
    expect((await db.doc(`givingPaymentMetadata/${id}`).get()).get('reversedCentsBeforeReview')).toBe(3000);
    await reconcilePaymentReview(event.id, true, provider);
    const gift = (await ref.get()).data()!;
    expect(gift).toMatchObject({ status: 'completed', stripeAmountRefundedCents: 0, financialReceiptRevision: expect.stringMatching(/^reissue_/) });
    expect(gift.taxReceiptStatus).not.toBe('voided');
    expect(gift.taxReceiptId).toBeUndefined();
    expect(gift.financialReceiptRevision).not.toBe(id);
    expect((await receipt.get()).get('status')).toBe('voided');
    if (label === 'legacy status only') {
      expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBeTruthy();
      await auth.createUser({ uid: id, email: id + '@example.test', emailVerified: true });
      await db.doc(`users/${id}`).set({ taxReceiptLegalName: 'Fixture Donor', taxReceiptAddress: {
        line1: '10 Donor St', city: 'Chicago', region: 'IL', postalCode: '60601', country: 'US',
      } }, { merge: true });
      await db.doc(`churches/${id}`).set({ isActive: true, country: 'US', timezone: 'America/Chicago', taxReceiptSettings: {
        enabled: true, jurisdiction: 'US', eligibilityConfirmed: true, organizationName: 'Fixture Church',
        organizationAddress: '20 Test St, Chicago, IL', taxId: '12-3456789', autoIssue: false,
      } });
      const replacement = await issueTaxReceiptForGiving(ref, 'system');
      expect(replacement.receiptId).toBe(gift.financialReceiptRevision);
      expect(replacement.receiptNumber).not.toBe('OLD');
      expect((await receipt.get()).data()).toMatchObject({ status: 'voided', receiptNumber: 'OLD' });
    }
    // A previously unseen, delayed refund snapshot cannot overwrite that resolution.
    const stale = { ...event, id: event.id + '_later', type: 'charge.refunded', data: { object: { ...charge, amount_refunded: 3000 } } };
    await handleStripePaymentReview(stale, provider);
    expect((await ref.get()).get('status')).toBe('payment_review_required');
    await reconcilePaymentReview(stale.id, true, provider);
    expect((await ref.get()).get('stripeAmountRefundedCents')).toBe(0);
  });

  it('excludes failed refunds and keeps unresolved or overlapping adjustments on hold', () => {
    const { charge, adjustment } = providerFixture(2000);
    expect(settledAdjustments(charge, [{ ...adjustment, status: 'failed' }], [{ ...adjustment, status: 'lost', amount: 600 }]))
      .toEqual({ refundedCents: 0, lostDisputeCents: 600 });
    expect(() => settledAdjustments(charge, [{ ...adjustment, status: 'pending' }], [])).toThrow('still open');
    expect(() => settledAdjustments(charge, [{ ...adjustment, status: 'succeeded' }], [{ ...adjustment, status: 'lost' }])).toThrow('exceed');
  });
});
