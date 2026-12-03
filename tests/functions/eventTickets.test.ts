import { randomUUID } from 'node:crypto';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

const projectId = 'kandilo-2f7a9';
const app = initializeApp({ projectId }, 'ticket-regressions');
const db = getFirestore(app);
const auth = getAuth(app);
const eventId = 'ticket-regression-event';
const churchId = 'ticket-regression-church';
const tierId = 'ticket-regression-tier';
const buyer = { uid: 'ticket-buyer', email: 'ticket-buyer@example.com' };
const staff = { uid: 'ticket-priest', email: 'ticket-priest@example.com' };
const base = `http://127.0.0.1:5008/${projectId}/us-central1`;

async function call(name: string, data: Record<string, unknown>, user = buyer): Promise<any> {
  const result = await fetch(`${base}/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ data: { ...data, __testAuth: user } }) });
  const body = await result.json() as any;
  if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.status });
  return body.result;
}
async function create(quantity = 1, requestId = randomUUID()) {
  return call('createEventTicketCheckout', { eventId, tierId, quantity, requestId });
}
async function webhook(purchaseId: string, type = 'checkout.session.completed', overrides: Record<string, unknown> = {}, eventName = `evt_${randomUUID()}`) {
  const purchase = (await db.doc(`eventTicketPurchases/${purchaseId}`).get()).data()!;
  const payload = { id: eventName, type, livemode: false, data: { object: {
    id: purchase.stripeSessionId, metadata: purchase.checkoutParams.metadata, amount_total: purchase.totalCents,
    amount: purchase.totalCents, currency: purchase.currency.toLowerCase(), payment_status: 'paid',
    payment_intent: `pi_${purchaseId}`, ...overrides,
  } } };
  const response = await fetch(`${base}/stripeWebhook`, { method: 'POST', headers: { 'content-type': 'application/json', 'stripe-signature': 'emulator' }, body: JSON.stringify(payload) });
  expect(response.status, await response.text()).toBe(200);
}
async function inventory() { return (await db.doc(`eventTicketInventory/${tierId}`).get()).data(); }
async function purchase(purchaseId: string, user = buyer) { return call('getEventTicketPurchase', { eventId, purchaseId }, user); }

async function holdPurchase(purchaseId: string) {
  const ref = db.doc(`eventTicketPurchases/${purchaseId}`);
  const [record, tickets] = await Promise.all([ref.get(), db.collection('eventTickets').where('purchaseId', '==', purchaseId).get()]);
  const batch = db.batch();
  batch.update(ref, { status: 'payment_review_required', statusBeforeFinancialReview: record.get('status'), stripeFinancialReview: true });
  for (const ticket of tickets.docs) {
    if (['paid', 'checked_in'].includes(ticket.get('status'))) {
      batch.update(ticket.ref, { status: 'payment_review_required', statusBeforeFinancialReview: ticket.get('status') });
    }
  }
  await batch.commit();
}

async function resolveReview(purchaseId: string, refundedCents: number, lostDisputeCents: number) {
  const { db: runtimeDb } = await import('../../functions/src/shared/firebase');
  const { reconcileReviewedTickets } = await import('../../functions/src/modules/eventTickets');
  await runtimeDb.runTransaction(async (tx) => {
    const snap = await tx.get(runtimeDb.doc(`eventTicketPurchases/${purchaseId}`));
    await reconcileReviewedTickets(tx, snap, { refundedCents, lostDisputeCents });
  });
}

beforeEach(async () => {
  await Promise.all([
    fetch(`http://${process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8088'}/emulator/v1/projects/${projectId}/databases/(default)/documents`, { method: 'DELETE' }),
    fetch(`http://${process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9098'}/emulator/v1/projects/${projectId}/accounts`, { method: 'DELETE' }),
  ]);
  for (const user of [buyer, staff, { uid: 'other-buyer', email: 'other@example.com' }]) await auth.createUser({ ...user, emailVerified: true, password: 'RegressionPass123!' });
  await db.doc(`churches/${churchId}`).set({ name: 'Ticket parish', country: 'CA', isActive: true });
  await db.doc(`churches/${churchId}/members/${staff.uid}`).set({ userId: staff.uid, churchId, status: 'active', role: 'priest' });
  await db.doc(`eventPortals/${eventId}`).set({ churchId, slug: eventId, title: 'Parish festival', status: 'published', ticketsEnabled: true,
    gateScanningEnabled: true, reEntryEnabled: false, endsAt: Timestamp.fromMillis(Date.now() + 86400000), startsAt: Timestamp.now() });
  await db.doc(`eventTicketTiers/${tierId}`).set({ eventId, name: 'General entry', description: '', priceCents: 500, currency: 'CAD', capacity: 5,
    perOrderLimit: 5, active: true, saleStartsAt: null, saleEndsAt: null });
});
afterAll(() => deleteApp(app));

describe('Event ticket purchases', () => {
  it('uses the current event end for a purchased ticket at the gate and in the buyer account', async () => {
    const result = await create();
    await webhook(result.purchaseId);
    const ticket = (await purchase(result.purchaseId)).purchase.tickets[0];
    const oldEnd = Timestamp.fromMillis(Date.now() - 60_000);
    await db.doc(`eventTickets/${ticket.id}`).update({ expiresAt: oldEnd });
    await db.doc(`eventPortals/${eventId}`).update({ endsAt: oldEnd });
    expect((await purchase(result.purchaseId)).purchase.tickets[0].status).toBe('expired');
    expect(await call('scanEventTicket', { eventId, code: ticket.manualCode }, staff)).toMatchObject({ admitted: false, result: 'expired' });
    await db.doc(`eventPortals/${eventId}`).update({ endsAt: Timestamp.fromMillis(Date.now() + 86_400_000) });
    expect((await purchase(result.purchaseId)).purchase.tickets[0].status).toBe('paid');
    expect(await call('scanEventTicket', { eventId, code: ticket.manualCode }, staff)).toMatchObject({ admitted: true });
  });

  it.each(['ended', 'unpublished', 'parish inactive'])('releases a reservation once if a delayed payment settles with admission closed (%s)', async (reason) => {
    const result = await create();
    await webhook(result.purchaseId, 'checkout.session.completed', { payment_status: 'unpaid' });
    if (reason === 'ended') await db.doc(`eventPortals/${eventId}`).update({ endsAt: Timestamp.fromMillis(Date.now() - 5000) });
    if (reason === 'unpublished') await db.doc(`eventPortals/${eventId}`).update({ status: 'draft' });
    if (reason === 'parish inactive') await db.doc(`churches/${churchId}`).update({ isActive: false });
    await webhook(result.purchaseId, 'checkout.session.async_payment_succeeded');
    await webhook(result.purchaseId, 'checkout.session.async_payment_succeeded');
    expect((await purchase(result.purchaseId)).purchase).toMatchObject({ status: 'payment_review_required', tickets: [] });
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
    await webhook(result.purchaseId, 'charge.refunded', { amount_refunded: 500, refunded: true });
    expect((await purchase(result.purchaseId)).purchase.status).toBe('refunded');
  });

  it('emails a verified nonmember buyer once and stops after a full refund', async () => {
    const result = await create(2);
    await webhook(result.purchaseId);
    const announce = () => call('sendEventAnnouncement', { eventId, title: 'Gate update', body: 'Doors are open.', channels: ['email'] }, staff);
    expect(await announce()).toMatchObject({ emailSent: true, emailRecipientCount: 2 });
    await auth.updateUser(buyer.uid, { emailVerified: false });
    expect(await announce()).toMatchObject({ emailSent: true, emailRecipientCount: 1 });
    await auth.updateUser(buyer.uid, { emailVerified: true });
    await webhook(result.purchaseId, 'charge.refunded', { amount_refunded: 1000, refunded: true });
    expect(await announce()).toMatchObject({ emailSent: true, emailRecipientCount: 1 });
  });

  it('resolves an ambiguous checkout request only for its owner, including authoritative absence', async () => {
    const requestId = randomUUID();
    expect((await call('getEventTicketPurchase', { eventId, requestId })).purchase).toBeNull();
    const result = await create(1, requestId);
    expect((await call('getEventTicketPurchase', { eventId, requestId: requestId.toUpperCase() })).purchase.id).toBe(result.purchaseId);
    const absent = await call('getEventTicketPurchase', { eventId, requestId: randomUUID() });
    expect(absent.purchase).toBeNull();
    expect(absent.purchases.map((row: any) => row.id)).toContain(result.purchaseId);
    expect((await call('getEventTicketPurchase', { eventId, requestId }, { uid: 'other-buyer', email: 'other@example.com' })).purchase).toBeNull();
    await expect(call('getEventTicketPurchase', { eventId, requestId, purchaseId: result.purchaseId })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(call('getEventTicketPurchase', { eventId, requestId: 'not-a-request-id' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('freezes server pricing, reuses retries, and issues scannable tickets only after paid webhook', async () => {
    const requestId = randomUUID();
    const first = await create(2, requestId);
    expect(first.status).toBe('pending');
    expect(await inventory()).toMatchObject({ reserved: 2, sold: 0 });
    await db.doc(`eventTicketTiers/${tierId}`).update({ priceCents: 999 });
    expect(await create(2, requestId)).toEqual(first);
    expect((await purchase(first.purchaseId)).purchase.tickets).toEqual([]);
    await webhook(first.purchaseId, 'checkout.session.completed', { payment_status: 'unpaid' });
    expect((await purchase(first.purchaseId)).purchase.status).toBe('processing');
    await webhook(first.purchaseId, 'checkout.session.async_payment_succeeded');
    await webhook(first.purchaseId, 'checkout.session.async_payment_succeeded');
    const result = (await purchase(first.purchaseId)).purchase;
    expect(result).toMatchObject({ totalCents: 1000, quantity: 2, status: 'completed', checkoutUrl: null });
    expect(result.tickets).toHaveLength(2);
    expect(result.tickets[0].manualCode).toMatch(/^[A-F0-9]{20}$/);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 2 });
    const scan = await call('scanEventTicket', { eventId, code: result.tickets[0].qrToken }, staff);
    expect(scan.admitted).toBe(true);
    expect((await call('scanEventTicket', { eventId, code: result.tickets[0].manualCode }, staff)).admitted).toBe(false);
    await expect(purchase(first.purchaseId, { uid: 'other-buyer', email: 'other@example.com' })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(create(3, requestId)).rejects.toMatchObject({ code: 'ALREADY_EXISTS' });
  });

  it('does not oversell simultaneous purchases and returns capacity after confirmed cancellation', async () => {
    await db.doc(`eventTicketTiers/${tierId}`).update({ capacity: 1 });
    const attempts = await Promise.allSettled([create(), create()]);
    expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(1);
    expect(await inventory()).toMatchObject({ reserved: 1, sold: 0 });
    const accepted = (attempts.find((item) => item.status === 'fulfilled') as PromiseFulfilledResult<any>).value;
    await expect(call('cancelEventTicketCheckout', { eventId, purchaseId: accepted.purchaseId }, { uid: 'other-buyer', email: 'other@example.com' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await call('cancelEventTicketCheckout', { eventId, purchaseId: accepted.purchaseId })).toEqual({ success: true, status: 'expired' });
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
    await create();
    // An unexpected delayed paid event after released capacity never admits extra people.
    await webhook(accepted.purchaseId);
    expect((await purchase(accepted.purchaseId)).purchase).toMatchObject({ status: 'payment_review_required', tickets: [] });
    expect(await inventory()).toMatchObject({ reserved: 1, sold: 0 });
  });

  it('ignores wrong amounts, metadata, modes and session ids without issuing or releasing tickets', async () => {
    const result = await create();
    await webhook(result.purchaseId, 'checkout.session.completed', { amount_total: 1 });
    await webhook(result.purchaseId, 'checkout.session.expired', { id: 'cs_wrong' });
    await webhook(result.purchaseId, 'checkout.session.completed', { livemode: true });
    expect((await purchase(result.purchaseId)).purchase).toMatchObject({ status: 'pending', tickets: [] });
    expect(await inventory()).toMatchObject({ reserved: 1, sold: 0 });
  });

  it('keeps asynchronous payments reserved until failure and permits no cancellation after processing', async () => {
    const result = await create();
    await webhook(result.purchaseId, 'checkout.session.completed', { payment_status: 'unpaid' });
    await webhook(result.purchaseId, 'checkout.session.expired', { payment_status: 'unpaid' });
    expect(await inventory()).toMatchObject({ reserved: 1, sold: 0 });
    await expect(call('cancelEventTicketCheckout', { eventId, purchaseId: result.purchaseId })).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    await webhook(result.purchaseId, 'checkout.session.async_payment_failed', { payment_status: 'unpaid' });
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
  });

  it('handles partial refunds before fulfillment, zero net ticket revenue, and replayed full refunds', async () => {
    const result = await create(2);
    await webhook(result.purchaseId, 'charge.refunded', { amount_refunded: 999 });
    await webhook(result.purchaseId);
    let current = (await purchase(result.purchaseId)).purchase;
    expect(current.status).toBe('partially_refunded');
    expect(current.tickets).toHaveLength(2);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 2 });
    const dashboard = await call('getEventDashboardMetrics', { eventId }, staff);
    expect(dashboard.entrySalesCents).toBe(1);
    await webhook(result.purchaseId, 'charge.refunded', { amount_refunded: 1000, refunded: true });
    await webhook(result.purchaseId, 'charge.refunded', { amount_refunded: 1000, refunded: true });
    current = (await purchase(result.purchaseId)).purchase;
    expect(current.status).toBe('refunded');
    expect(current.tickets.every((ticket: any) => ticket.status === 'refunded')).toBe(true);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
    expect((await call('scanEventTicket', { eventId, code: current.tickets[0].qrToken }, staff)).admitted).toBe(false);
  });

  it('restores paid and checked-in passes after review with exact net revenue and no duplicate allocation', async () => {
    const { purchaseId } = await create(2);
    await webhook(purchaseId);
    const { tickets } = (await purchase(purchaseId)).purchase;
    expect(await call('scanEventTicket', { eventId, code: tickets[0].qrToken }, staff)).toMatchObject({ admitted: true });
    await holdPurchase(purchaseId);
    await resolveReview(purchaseId, 100, 101);
    const restored = (await purchase(purchaseId)).purchase;
    expect(restored.status).toBe('partially_refunded');
    expect(restored.tickets).toMatchObject([
      { id: tickets[0].id, status: 'checked_in', scanCount: 1, qrToken: tickets[0].qrToken },
      { id: tickets[1].id, status: 'paid', scanCount: 0, qrToken: tickets[1].qrToken },
    ]);
    expect((await call('getEventDashboardMetrics', { eventId }, staff)).entrySalesCents).toBe(799);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 2 });
    await holdPurchase(purchaseId);
    await resolveReview(purchaseId, 100, 900);
    expect((await purchase(purchaseId)).purchase.tickets).toMatchObject([{ status: 'refunded', scanCount: 1 }, { status: 'refunded' }]);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
  });

  it('records a matching refund arriving during a financial hold and invalidates an older resolution snapshot', async () => {
    const { purchaseId } = await create();
    await webhook(purchaseId);
    await holdPurchase(purchaseId);
    const ref = db.doc(`eventTicketPurchases/${purchaseId}`);
    const before = await ref.get();
    const charge = { id: 'ch_review_race', amount_refunded: 500, refunded: true };
    await webhook(purchaseId, 'charge.refunded', { ...charge, payment_intent: 'pi_wrong' }, 'evt_wrong_review_refund');
    expect((await db.doc('stripeWebhookEvents/evt_wrong_review_refund').get()).get('result')).toBe('ticket_payment_mismatch');
    expect((await ref.get()).updateTime!.isEqual(before.updateTime!)).toBe(true);
    await webhook(purchaseId, 'charge.refunded', charge, 'evt_review_refund');
    const audit = await db.doc('stripeWebhookEvents/evt_review_refund').get();
    expect(audit.data()).toMatchObject({ status: 'payment_review_required', type: 'charge.refunded', ticketPurchaseId: purchaseId,
      stripeChargeId: charge.id, stripePaymentIntentId: `pi_${purchaseId}`, churchId, livemode: false });
    expect(audit.get('processedAt')).toBeInstanceOf(Timestamp);
    const held = await ref.get();
    expect(held.get('stripeFinancialReview')).toBe(true);
    expect(held.updateTime!.isEqual(before.updateTime!)).toBe(false);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 1 });
    await webhook(purchaseId, 'charge.refunded', charge, 'evt_review_refund');
    expect((await ref.get()).updateTime!.isEqual(held.updateTime!)).toBe(true);
  });

  it('holds a reversed refund when its seats were resold and restores the same passes once capacity is available', async () => {
    await db.doc(`eventTicketTiers/${tierId}`).update({ capacity: 1 });
    const { purchaseId } = await create();
    await webhook(purchaseId);
    const [pass] = (await purchase(purchaseId)).purchase.tickets;
    await webhook(purchaseId, 'charge.refunded', { amount_refunded: 500, refunded: true });
    const other = await create();
    await holdPurchase(purchaseId);
    await expect(resolveReview(purchaseId, 0, 0)).rejects.toThrow('capacity');
    expect((await purchase(purchaseId)).purchase.status).toBe('payment_review_required');
    expect(await inventory()).toMatchObject({ reserved: 1, sold: 0 });
    await call('cancelEventTicketCheckout', { eventId, purchaseId: other.purchaseId });
    await resolveReview(purchaseId, 0, 0);
    expect((await purchase(purchaseId)).purchase.tickets).toMatchObject([{ id: pass.id, qrToken: pass.qrToken, status: 'paid' }]);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 1 });
  });

  it('fulfills a reviewed payment from its existing reservation only while admission is open', async () => {
    const { purchaseId } = await create();
    await holdPurchase(purchaseId);
    await db.doc(`eventPortals/${eventId}`).update({ status: 'archived' });
    await expect(resolveReview(purchaseId, 0, 0)).rejects.toThrow('Admission is closed');
    expect(await inventory()).toMatchObject({ reserved: 1, sold: 0 });
    await db.doc(`eventPortals/${eventId}`).update({ status: 'published' });
    await resolveReview(purchaseId, 0, 0);
    expect((await purchase(purchaseId)).purchase.tickets).toMatchObject([{ status: 'paid' }]);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 1 });
  });

  it('full refund before fulfillment prevents later paid events from creating tickets', async () => {
    const result = await create();
    await webhook(result.purchaseId, 'charge.refunded', { amount_refunded: 500, refunded: true });
    await webhook(result.purchaseId);
    expect((await purchase(result.purchaseId)).purchase).toMatchObject({ status: 'refunded', tickets: [] });
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
  });

  it('issues free tickets atomically, validates sale windows and current verified account state', async () => {
    await db.doc(`eventTicketTiers/${tierId}`).update({ priceCents: 0 });
    const result = await create();
    expect(result).toMatchObject({ status: 'completed', checkoutUrl: null });
    expect((await purchase(result.purchaseId)).purchase.tickets).toHaveLength(1);
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 1 });
    await db.doc(`eventTicketTiers/${tierId}`).update({ saleEndsAt: Timestamp.fromMillis(Date.now() - 10000) });
    await expect(create()).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    await auth.updateUser(buyer.uid, { emailVerified: false });
    await expect(create()).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
  });

  it('supports blank tier descriptions and blocks capacity reduction below outstanding reservations', async () => {
    await create(2);
    const input = { eventId, tierId, name: 'General entry', description: '', priceCents: 1000, currency: 'CAD', capacity: 2,
      perOrderLimit: 5, saleStartsAt: null, saleEndsAt: null, active: true };
    await expect(call('upsertEventTicketTier', input, buyer)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await call('upsertEventTicketTier', input, staff)).toMatchObject({ success: true, tierId });
    await expect(call('upsertEventTicketTier', { ...input, capacity: 1 }, staff)).rejects.toMatchObject({ code: 'FAILED_PRECONDITION' });
    await expect(call('upsertEventTicketTier', { ...input, currency: 'USD' }, staff)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('recovers checkout cancellation after an ambiguous create response omitted its session id', async () => {
    const result = await create();
    const { FieldValue } = await import('firebase-admin/firestore');
    await db.doc(`eventTicketPurchases/${result.purchaseId}`).update({ status: 'creating', stripeSessionId: FieldValue.delete() });
    expect(await call('cancelEventTicketCheckout', { eventId, purchaseId: result.purchaseId })).toMatchObject({ status: 'expired' });
    expect(await inventory()).toMatchObject({ reserved: 0, sold: 0 });
  });

  it('serializes simultaneous tier creation at the public projection limit while allowing existing edits', async () => {
    const batch = db.batch();
    for (let index = 0; index < 498; index++) batch.set(db.doc(`eventTicketTiers/limit-tier-${index}`), { eventId });
    await batch.commit();
    const input = { eventId, name: 'Another tier', description: '', priceCents: 500, currency: 'CAD', capacity: null,
      perOrderLimit: 5, saleStartsAt: null, saleEndsAt: null, active: true };
    const outcomes = await Promise.allSettled([call('upsertEventTicketTier', input, staff), call('upsertEventTicketTier', input, staff)]);
    expect(outcomes.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(outcomes.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect((await db.collection('eventTicketTiers').where('eventId', '==', eventId).count().get()).data().count).toBe(500);
    await expect(call('upsertEventTicketTier', { ...input, tierId }, staff)).resolves.toMatchObject({ success: true, tierId });
  });
});
