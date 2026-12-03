import { createHash, randomBytes } from 'node:crypto';
import { DocumentData, DocumentSnapshot, FieldValue, Timestamp, Transaction } from 'firebase-admin/firestore';
import { HttpsError, onCall } from 'firebase-functions/v2/https';
import { onSchedule } from 'firebase-functions/v2/scheduler';
import { auth, db } from '../shared/firebase';
import { getStripe, stripeSecretKeyMode } from '../shared/clients';
import { appCheckCallableOptions, assertActiveChurchRole, assertFreshAppCheck, assertVerifiedNonAnonymousUser, checkRateLimit, replayProtectedCallableOptions } from '../shared/security';
import { assertBoolean, assertIntegerInRange, assertNonEmptyString, callableDataRecord } from '../shared/validation';
import { checkoutUrlIsSafe, getAppUrl, stripeConnectDestinationForChurch, stripeObjectId } from './giving/checkout-helpers';
import { donationCurrencyForChurch } from './giving/helpers';
import { SCHEDULE_REGION } from '../shared/regions';
import { ticketHasExpired } from '../shared/eventAdmission';

const PURCHASES = 'eventTicketPurchases';
const INVENTORY = 'eventTicketInventory';
const ACTIVE_STATUSES = ['creating', 'pending', 'processing'];
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const purchaseRef = (id: string) => db.collection(PURCHASES).doc(id);

function documentId(value: unknown, field: string): string {
  const id = assertNonEmptyString(value, 128, field);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new HttpsError('invalid-argument', `${field} is not valid.`);
  return id;
}

function eventId(value: unknown): string {
  const id = documentId(value, 'eventId');
  if (!/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/.test(id)) throw new HttpsError('invalid-argument', 'Event link is not valid.');
  return id;
}

function checkoutRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value)) {
    throw new HttpsError('invalid-argument', 'A valid checkout request ID is required.');
  }
  return value.toLowerCase();
}

function ticketPurchaseId(uid: string, portalId: string, requestId: string): string {
  return hash(`${uid}:${portalId}:${requestId}`);
}

function optionalTimestamp(value: unknown, field: string): Timestamp | null {
  if (value === null || value === undefined || value === '') return null;
  const millis = typeof value === 'string' ? Date.parse(value) : NaN;
  if (!Number.isFinite(millis)) throw new HttpsError('invalid-argument', `${field} must be a valid date.`);
  return Timestamp.fromMillis(millis);
}

function nonnegativeCount(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new HttpsError('failed-precondition', 'Ticket inventory needs staff review.');
  }
  return value;
}

async function inventoryState(tx: Transaction, tierId: string): Promise<{ reserved: number; sold: number }> {
  const inventory = await tx.get(db.collection(INVENTORY).doc(tierId));
  if (inventory.exists) return { reserved: nonnegativeCount(inventory.data()?.reserved), sold: nonnegativeCount(inventory.data()?.sold) };
  // Previously issued tickets must be reconciled before enabling automated sales.
  const legacy = await tx.get(db.collection('eventTickets').where('tierId', '==', tierId).limit(1));
  const legacyAlias = await tx.get(db.collection('eventTickets').where('ticketTierId', '==', tierId).limit(1));
  if (!legacy.empty || !legacyAlias.empty) throw new HttpsError('failed-precondition', 'Existing ticket inventory must be reconciled before sales can open.');
  return { reserved: 0, sold: 0 };
}

export const upsertEventTicketTier = onCall(replayProtectedCallableOptions, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);
  await checkRateLimit(request.auth!.uid, 'upsertEventTicketTier', 30);
  const input = callableDataRecord(request.data);
  const id = eventId(input.eventId);
  const portalRef = db.collection('eventPortals').doc(id);
  const portal = (await portalRef.get()).data();
  if (!portal) throw new HttpsError('not-found', 'Event not found.');
  await assertActiveChurchRole(portal.churchId, request.auth!.uid, ['admin', 'priest'], 'Only event administrators can edit ticket tiers.');
  const name = assertNonEmptyString(input.name, 120, 'name');
  const description = input.description == null || input.description === '' ? '' : assertNonEmptyString(input.description, 500, 'description');
  const priceCents = assertIntegerInRange(input.priceCents, 0, 10000000, 'priceCents');
  if (priceCents > 0 && priceCents < 50) throw new HttpsError('invalid-argument', 'Paid tickets must cost at least 50 cents.');
  const perOrderLimit = assertIntegerInRange(input.perOrderLimit, 1, 50, 'perOrderLimit');
  const capacity = input.capacity == null ? null : assertIntegerInRange(input.capacity, 0, 1000000, 'capacity');
  const saleStartsAt = optionalTimestamp(input.saleStartsAt, 'saleStartsAt');
  const saleEndsAt = optionalTimestamp(input.saleEndsAt, 'saleEndsAt');
  if (saleStartsAt && saleEndsAt && saleStartsAt.toMillis() >= saleEndsAt.toMillis()) throw new HttpsError('invalid-argument', 'Sale end must be after sale start.');
  const active = assertBoolean(input.active, 'active');
  const tierRef = input.tierId ? db.collection('eventTicketTiers').doc(documentId(input.tierId, 'tierId')) : db.collection('eventTicketTiers').doc();
  await db.runTransaction(async (tx) => {
    const [currentPortal, church, existing, membership] = await Promise.all([
      tx.get(portalRef), tx.get(db.collection('churches').doc(portal.churchId)), tx.get(tierRef),
      tx.get(db.collection('churches').doc(portal.churchId).collection('members').doc(request.auth!.uid)),
    ]);
    const inventory = await inventoryState(tx, tierRef.id);
    if (currentPortal.data()?.churchId !== portal.churchId || church.data()?.isActive !== true
      || membership.data()?.status !== 'active' || !['admin', 'priest'].includes(membership.data()?.role)) {
      throw new HttpsError('permission-denied', 'Event administration access has changed.');
    }
    if (existing.exists && existing.data()?.eventId !== id) throw new HttpsError('permission-denied', 'Ticket tier belongs to another event.');
    if (!existing.exists) {
      const tiers = await tx.get(db.collection('eventTicketTiers').where('eventId', '==', id).limit(500));
      if (tiers.size >= 500) throw new HttpsError('resource-exhausted', 'This event has reached its ticket tier limit.');
    }
    if (capacity !== null && capacity < inventory.reserved + inventory.sold) throw new HttpsError('failed-precondition', 'Capacity cannot be below tickets already sold or reserved.');
    const currency = donationCurrencyForChurch(church.data()!).toUpperCase();
    if (input.currency && input.currency !== currency) throw new HttpsError('invalid-argument', `This parish uses ${currency}.`);
    const now = FieldValue.serverTimestamp();
    tx.set(tierRef, { eventId: id, name, description, priceCents, currency, capacity, perOrderLimit,
      saleStartsAt, saleEndsAt, active, createdAt: existing.data()?.createdAt ?? now, updatedAt: now });
    tx.update(portalRef, { commerceUpdatedAt: now });
  });
  return { success: true, tierId: tierRef.id };
});

function netTicketTotal(totalCents: number, refundedCents: number, lostDisputeCents: number): number {
  return Math.max(0, totalCents - refundedCents - lostDisputeCents);
}

function issueTickets(tx: Transaction, id: string, purchase: DocumentData): void {
  const now = FieldValue.serverTimestamp();
  const netTotal = netTicketTotal(purchase.totalCents, purchase.refundedCents ?? 0, purchase.lostDisputeCents ?? 0);
  for (let index = 0; index < purchase.quantity; index++) {
    const ticketId = `${id}_${index + 1}`;
    const qrToken = randomBytes(32).toString('hex');
    const manualCode = randomBytes(10).toString('hex').toUpperCase();
    tx.create(db.collection('eventTickets').doc(ticketId), {
      eventId: purchase.eventId, churchId: purchase.churchId, purchaseId: id,
      tierId: purchase.tierId, tierName: purchase.tierName, userId: purchase.userId,
      quantity: 1, unitPriceCents: purchase.unitPriceCents,
      totalCents: Math.floor(netTotal / purchase.quantity) + (index < netTotal % purchase.quantity ? 1 : 0),
      currency: purchase.currency, status: 'paid', scanCount: 0, expiresAt: purchase.eventEndsAt,
      reEntryEnabled: purchase.reEntryEnabled, createdAt: now, updatedAt: now,
    });
    tx.create(db.collection('eventTicketPrivate').doc(ticketId), {
      ticketId, eventId: purchase.eventId, purchaseId: id, qrToken, manualCode,
      qrTokenHash: hash(qrToken), manualCodeHash: hash(manualCode), createdAt: now,
    });
  }
}

function checkoutResponse(id: string, purchase: DocumentData) {
  return { purchaseId: id, status: purchase.status,
    checkoutUrl: ['creating', 'pending'].includes(purchase.status) && checkoutUrlIsSafe(purchase.checkoutUrl) ? purchase.checkoutUrl : null };
}

export const createEventTicketCheckout = onCall({ ...replayProtectedCallableOptions, secrets: ['STRIPE_SECRET_KEY'] }, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);
  const input = callableDataRecord(request.data);
  const id = eventId(input.eventId);
  const tierId = documentId(input.tierId, 'tierId');
  const quantity = assertIntegerInRange(input.quantity, 1, 50, 'quantity');
  const requestId = checkoutRequestId(input.requestId);
  const uid = request.auth!.uid;
  await checkRateLimit(uid, 'createEventTicketCheckout', 10);
  const user = await auth.getUser(uid);
  if (user.disabled || !user.emailVerified || !user.email) throw new HttpsError('failed-precondition', 'A verified active account is required.');
  const purchaseId = ticketPurchaseId(uid, id, requestId);
  const ref = purchaseRef(purchaseId);
  const existing = (await ref.get()).data();
  if (existing && (existing.tierId !== tierId || existing.quantity !== quantity)) throw new HttpsError('already-exists', 'This checkout request was already used for another selection.');
  if (existing && existing.status !== 'creating') return checkoutResponse(purchaseId, existing);
  let purchase = existing;
  if (!purchase) {
    const portal = (await db.collection('eventPortals').doc(id).get()).data();
    if (!portal || typeof portal.churchId !== 'string') throw new HttpsError('not-found', 'Event not found.');
    const tier = (await db.collection('eventTicketTiers').doc(tierId).get()).data();
    const stripe = tier?.priceCents > 0 ? getStripe() : null;
    const destination = stripe ? await stripeConnectDestinationForChurch(stripe, portal.churchId) : '';
    const appUrl = getAppUrl();
    const expiresAtSeconds = Math.floor(Date.now() / 1000) + 40 * 60;
    purchase = await db.runTransaction(async (tx) => {
      const [prior, eventSnap, tierSnap, churchSnap, paymentSettings] = await Promise.all([
        tx.get(ref), tx.get(db.collection('eventPortals').doc(id)), tx.get(db.collection('eventTicketTiers').doc(tierId)),
        tx.get(db.collection('churches').doc(portal.churchId)),
        tx.get(db.collection('churchPaymentSettings').doc(portal.churchId)),
      ]);
      if (prior.exists) {
        if (prior.data()?.tierId !== tierId || prior.data()?.quantity !== quantity) throw new HttpsError('already-exists', 'This checkout request was already used for another selection.');
        return prior.data()!;
      }
      const event = eventSnap.data();
      const currentTier = tierSnap.data();
      const nowMs = Date.now();
      if (!event || event.slug !== id || event.status !== 'published' || event.ticketsEnabled !== true
        || event.churchId !== portal.churchId || churchSnap.data()?.isActive !== true
        || !(event.endsAt instanceof Timestamp) || event.endsAt.toMillis() <= nowMs) {
        throw new HttpsError('failed-precondition', 'This event is not accepting ticket purchases.');
      }
      if (!currentTier || currentTier.eventId !== id || currentTier.active !== true
        || (currentTier.saleStartsAt instanceof Timestamp && currentTier.saleStartsAt.toMillis() > nowMs)
        || (currentTier.saleEndsAt instanceof Timestamp && currentTier.saleEndsAt.toMillis() <= nowMs)) {
        throw new HttpsError('failed-precondition', 'This ticket tier is not on sale.');
      }
      const unitPriceCents = assertIntegerInRange(currentTier.priceCents, 0, 10000000, 'ticket price');
      if (unitPriceCents > 0 && (!stripe || unitPriceCents < 50)) throw new HttpsError('failed-precondition', 'Ticket price changed. Please retry.');
      if (unitPriceCents > 0 && ((paymentSettings.data()?.stripeConnectEnabled === true) !== Boolean(destination)
        || (destination && paymentSettings.data()?.stripeConnectAccountId !== destination))) {
        throw new HttpsError('failed-precondition', 'The parish payment account changed. Please retry.');
      }
      if ((currentTier.saleStartsAt != null && !(currentTier.saleStartsAt instanceof Timestamp))
        || (currentTier.saleEndsAt != null && !(currentTier.saleEndsAt instanceof Timestamp))) {
        throw new HttpsError('failed-precondition', 'Ticket sale dates need staff review.');
      }
      const checkoutExpiresAt = Math.min(expiresAtSeconds, Math.floor(event.endsAt.toMillis() / 1000),
        currentTier.saleEndsAt instanceof Timestamp ? Math.floor(currentTier.saleEndsAt.toMillis() / 1000) : Infinity);
      // Stripe requires at least 30 minutes for a newly created Checkout URL.
      // Do not offer a URL that could charge someone after ticket sales close.
      if (unitPriceCents > 0 && checkoutExpiresAt < Math.ceil(nowMs / 1000) + 31 * 60) {
        throw new HttpsError('failed-precondition', 'Online checkout closes 31 minutes before the ticket sales window ends.');
      }
      if (!Number.isInteger(currentTier.perOrderLimit) || quantity > currentTier.perOrderLimit) throw new HttpsError('invalid-argument', 'Ticket quantity exceeds this tier’s per-order limit.');
      const currency = donationCurrencyForChurch(churchSnap.data()!).toUpperCase();
      if (currentTier.currency !== currency) throw new HttpsError('failed-precondition', 'Ticket currency does not match this parish.');
      const totalCents = unitPriceCents * quantity;
      if (totalCents > 10000000) throw new HttpsError('invalid-argument', 'Ticket order total is too large.');
      const inventory = await inventoryState(tx, tierId);
      if (currentTier.capacity !== null && (!Number.isInteger(currentTier.capacity) || inventory.reserved + inventory.sold + quantity > currentTier.capacity)) {
        throw new HttpsError('resource-exhausted', 'There are not enough tickets available.', { checkoutNotReserved: true });
      }
      const metadata = { purchaseType: 'event_ticket', ticketPurchaseId: purchaseId, eventId: id, churchId: portal.churchId,
        userId: uid, tierId, quantity: String(quantity), amountCents: String(totalCents), currency: currency.toLowerCase() };
      const createdAt = Timestamp.now();
      const record = { eventId: id, churchId: portal.churchId, userId: uid, tierId, tierName: currentTier.name,
        eventTitle: event.title, quantity, unitPriceCents, totalCents, currency, status: totalCents ? 'creating' : 'completed',
        eventEndsAt: event.endsAt, reEntryEnabled: event.reEntryEnabled === true,
        reservationActive: totalCents > 0, soldAllocated: totalCents === 0,
        livemode: stripeSecretKeyMode(process.env.STRIPE_SECRET_KEY ?? '') === 'live',
        sessionExpiresAt: Timestamp.fromMillis(checkoutExpiresAt * 1000), createdAt, updatedAt: createdAt,
        reconcileAfter: Timestamp.fromMillis((checkoutExpiresAt + 120) * 1000),
        checkoutParams: totalCents ? {
          mode: 'payment', integration_identifier: 'kandilo_tickets_qnzjrxpt', expires_at: checkoutExpiresAt,
          success_url: `${appUrl}/e/${id}?ticketPurchaseId=${purchaseId}&ticketCheckout=success`,
          cancel_url: `${appUrl}/e/${id}?ticketPurchaseId=${purchaseId}&ticketCheckout=cancel`,
          customer_email: user.email, client_reference_id: purchaseId, metadata,
          payment_intent_data: { metadata, ...(destination ? { transfer_data: { destination } } : {}) },
          line_items: [{ quantity, price_data: { currency: currency.toLowerCase(), unit_amount: unitPriceCents,
            product_data: { name: `${event.title} — ${currentTier.name}`.slice(0, 250) } } }],
        } : null,
      };
      tx.set(db.collection(INVENTORY).doc(tierId), { eventId: id, reserved: inventory.reserved + (totalCents ? quantity : 0),
        sold: inventory.sold + (totalCents ? 0 : quantity), updatedAt: createdAt });
      tx.create(ref, record);
      if (!totalCents) issueTickets(tx, purchaseId, record);
      return record;
    });
  }
  if (purchase.status !== 'creating') return checkoutResponse(purchaseId, purchase);
  // Frozen parameters and a stable key recover ambiguous network failures safely.
  const session = await getStripe().checkout.sessions.create(purchase.checkoutParams, { idempotencyKey: `ticket_checkout_${purchaseId}` });
  if (!checkoutUrlIsSafe(session.url) || typeof session.id !== 'string') throw new HttpsError('unavailable', 'Checkout could not be opened. Retry the same request.');
  await db.runTransaction(async (tx) => {
    const current = (await tx.get(ref)).data();
    if (!current) throw new HttpsError('not-found', 'Ticket purchase not found.');
    if (current.stripeSessionId && current.stripeSessionId !== session.id) throw new HttpsError('internal', 'Checkout session conflict.');
    tx.update(ref, { stripeSessionId: session.id, checkoutUrl: session.url,
      ...(current.status === 'creating' ? { status: 'pending' } : {}), updatedAt: FieldValue.serverTimestamp() });
  });
  return checkoutResponse(purchaseId, (await ref.get()).data()!);
});

export const getEventTicketPurchase = onCall(appCheckCallableOptions, async (request) => {
  assertVerifiedNonAnonymousUser(request);
  await checkRateLimit(request.auth!.uid, 'getEventTicketPurchase', 60);
  const input = callableDataRecord(request.data);
  const id = eventId(input.eventId);
  if (input.purchaseId !== undefined && input.requestId !== undefined) {
    throw new HttpsError('invalid-argument', 'Choose either a purchase ID or a checkout request ID.');
  }
  const selectedId = input.purchaseId !== undefined ? documentId(input.purchaseId, 'purchaseId')
    : input.requestId !== undefined ? ticketPurchaseId(request.auth!.uid, id, checkoutRequestId(input.requestId)) : null;
  let query = db.collection(PURCHASES).where('userId', '==', request.auth!.uid).where('eventId', '==', id).orderBy('createdAt', 'desc').orderBy('__name__', 'desc');
  if (input.cursor) {
    const cursor = await purchaseRef(documentId(input.cursor, 'cursor')).get();
    if (cursor.data()?.userId !== request.auth!.uid || cursor.data()?.eventId !== id) throw new HttpsError('permission-denied', 'Purchase history cursor is not valid.');
    query = query.startAfter(cursor);
  }
  const history = await query.limit(21).get();
  const summaries = history.docs.slice(0, 20).map((doc) => {
    const value = doc.data();
    return { id: doc.id, tierName: value.tierName, quantity: value.quantity, status: value.status, createdAt: value.createdAt.toDate().toISOString() };
  });
  const nextCursor = history.size > 20 ? summaries[19].id : null;
  const selected = selectedId ? await purchaseRef(selectedId).get() : history.docs[0];
  const purchase = selected?.data();
  if (purchase && (purchase.userId !== request.auth!.uid || purchase.eventId !== id)) throw new HttpsError('permission-denied', 'This ticket purchase belongs to another account.');
  if (!purchase) return { purchase: null, purchases: summaries, nextCursor };
  const [tickets, portal] = await Promise.all([
    db.collection('eventTickets').where('purchaseId', '==', selected.id).get(),
    db.collection('eventPortals').doc(id).get(),
  ]);
  const privateTickets = tickets.empty ? [] : await db.getAll(...tickets.docs.map((doc) => db.collection('eventTicketPrivate').doc(doc.id)));
  return { purchase: { id: selected.id, eventId: id, tierName: purchase.tierName, quantity: purchase.quantity,
    totalCents: purchase.totalCents, currency: purchase.currency, status: purchase.status,
    checkoutUrl: checkoutResponse(selected.id, purchase).checkoutUrl,
    tickets: tickets.docs.map((doc, index) => {
      const ticket = doc.data();
      const status = ['paid', 'checked_in'].includes(ticket.status) && ticketHasExpired(ticket, portal.data()?.endsAt)
        ? 'expired' : ticket.status;
      return { id: doc.id, status, scanCount: ticket.scanCount,
        manualCode: privateTickets[index]?.data()?.manualCode ?? '', qrToken: privateTickets[index]?.data()?.qrToken ?? '' };
    }),
  }, purchases: summaries, nextCursor };
});

export function matchesPurchase(object: DocumentData, id: string, purchase: DocumentData): boolean {
  const metadata = object.metadata ?? {};
  return metadata.purchaseType === 'event_ticket' && metadata.ticketPurchaseId === id
    && metadata.eventId === purchase.eventId && metadata.churchId === purchase.churchId && metadata.userId === purchase.userId
    && metadata.tierId === purchase.tierId && metadata.quantity === String(purchase.quantity)
    && metadata.amountCents === String(purchase.totalCents) && metadata.currency === purchase.currency.toLowerCase();
}

/** Apply the operator-verified charge outcome in the same transaction as the review audit. */
export async function reconcileReviewedTickets(
  tx: Transaction,
  snapshot: DocumentSnapshot,
  amounts: { refundedCents: number; lostDisputeCents: number }
): Promise<void> {
  const purchase = snapshot.data();
  if (!purchase || purchase.stripeFinancialReview !== true) {
    throw new HttpsError('failed-precondition', 'This ticket purchase is no longer awaiting financial review.');
  }
  const { quantity, tierId, eventId, churchId, totalCents } = purchase;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 50 || !Number.isSafeInteger(totalCents) || totalCents <= 0
    || [amounts.refundedCents, amounts.lostDisputeCents].some((value) => !Number.isSafeInteger(value) || value < 0 || value > totalCents)) {
    throw new HttpsError('failed-precondition', 'Check this purchase quantity and charge amounts before resolving the review.');
  }
  const inventoryRef = db.collection(INVENTORY).doc(tierId);
  const [inventory, tickets] = await Promise.all([
    tx.get(inventoryRef), tx.get(db.collection('eventTickets').where('purchaseId', '==', snapshot.id)),
  ]);
  const sold = nonnegativeCount(inventory.get('sold'));
  const reserved = nonnegativeCount(inventory.get('reserved'));
  const heldSold = purchase.soldAllocated === true ? quantity : 0;
  const heldReserved = purchase.reservationActive === true ? quantity : 0;
  if (!inventory.exists || inventory.get('eventId') !== eventId || heldSold > sold || heldReserved > reserved || (heldSold && heldReserved)
    || (!tickets.empty && tickets.size !== quantity) || (tickets.empty && heldSold)
    || tickets.docs.some((ticket) => ticket.get('eventId') !== eventId || ticket.get('tierId') !== tierId || ticket.get('userId') !== purchase.userId)) {
    throw new HttpsError('failed-precondition', 'Ticket and inventory records disagree. Reconcile the purchase inventory before resolving the review.');
  }
  const netTotal = netTicketTotal(totalCents, amounts.refundedCents, amounts.lostDisputeCents);
  const nextReserved = reserved - heldReserved;
  const nextSold = sold - heldSold + (netTotal > 0 ? quantity : 0);
  if (netTotal > 0 && !heldSold) {
    const [event, church, tier] = await tx.getAll(db.collection('eventPortals').doc(eventId), db.collection('churches').doc(churchId),
      db.collection('eventTicketTiers').doc(tierId));
    const end = event.get('endsAt');
    if (church.get('isActive') !== true || event.get('churchId') !== churchId || event.get('slug') !== eventId
      || event.get('status') !== 'published' || event.get('ticketsEnabled') !== true || !(end instanceof Timestamp) || end.toMillis() <= Date.now()) {
      throw new HttpsError('failed-precondition', 'Admission is closed. Reconcile the remaining charge with the buyer before restoring tickets.');
    }
    const capacity = tier.get('capacity');
    if (!tier.exists || tier.get('eventId') !== eventId || (capacity !== null && (!Number.isSafeInteger(capacity) || nextReserved + nextSold > capacity))) {
      throw new HttpsError('failed-precondition', 'There is insufficient verified capacity. Reconcile the buyer’s payment or adjust the tier capacity first.');
    }
  }

  const now = FieldValue.serverTimestamp();
  if (netTotal > 0 && tickets.empty) issueTickets(tx, snapshot.id, { ...purchase, ...amounts });
  tickets.docs.forEach((ticket, index) => {
    let status = 'refunded';
    if (netTotal > 0) {
      const previous = ticket.get('status') === 'payment_review_required' ? ticket.get('statusBeforeFinancialReview') : ticket.get('status');
      if (!['refunded', 'paid', 'checked_in'].includes(previous)) {
        throw new HttpsError('failed-precondition', 'A ticket has a separate admission restriction. Review its status before restoring it.');
      }
      status = previous === 'checked_in' || nonnegativeCount(ticket.get('scanCount')) > 0 ? 'checked_in' : 'paid';
    }
    tx.update(ticket.ref, {
      status, statusBeforeFinancialReview: FieldValue.delete(), updatedAt: now,
      totalCents: Math.floor(netTotal / quantity) + (index < netTotal % quantity ? 1 : 0),
    });
  });
  if (nextReserved !== reserved || nextSold !== sold) tx.update(inventoryRef, { reserved: nextReserved, sold: nextSold, updatedAt: now });
  tx.update(snapshot.ref, {
    ...amounts, status: netTotal === 0 ? 'refunded' : netTotal === totalCents ? 'completed' : 'partially_refunded',
    soldAllocated: netTotal > 0, reservationActive: false, stripeFinancialReview: FieldValue.delete(),
    statusBeforeFinancialReview: FieldValue.delete(), reviewReason: FieldValue.delete(), updatedAt: now,
  });
}

/** Call only after verifying Stripe's webhook signature, or with a session retrieved server-side. */
export async function handleEventTicketStripeEvent(event: DocumentData): Promise<boolean> {
  const object = event.data?.object;
  if (!object || object.metadata?.purchaseType !== 'event_ticket') return false;
  const id = documentId(object.metadata.ticketPurchaseId, 'ticketPurchaseId');
  const isRefund = event.type === 'charge.refunded';
  if (!isRefund && !['checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type)) return true;
  const auditRef = db.collection('stripeWebhookEvents').doc(documentId(event.id, 'eventId'));
  await db.runTransaction(async (tx) => {
    const [audit, snap] = await Promise.all([tx.get(auditRef), tx.get(purchaseRef(id))]);
    if (audit.exists) return;
    const purchase = snap.data();
    const auditRecord = { type: event.type, ticketPurchaseId: id, receivedAt: FieldValue.serverTimestamp(), processed: true };
    if (!purchase || !matchesPurchase(object, id, purchase)
      || (typeof event.livemode === 'boolean' && event.livemode !== purchase.livemode)
      || (typeof object.livemode === 'boolean' && object.livemode !== purchase.livemode)
      || (!isRefund && purchase.stripeSessionId && purchase.stripeSessionId !== object.id)
      || String(object.currency).toUpperCase() !== purchase.currency
      || (isRefund ? object.amount : object.amount_total) !== purchase.totalCents) {
      tx.set(auditRef, { ...auditRecord, result: 'ticket_mismatch' });
      return;
    }
    const paymentIntentId = stripeObjectId(object.payment_intent);
    if (isRefund && (typeof object.id !== 'string' || !object.id || !paymentIntentId
      || (purchase.stripePaymentIntentId && purchase.stripePaymentIntentId !== paymentIntentId))) {
      tx.set(auditRef, { ...auditRecord, result: 'ticket_payment_mismatch' });
      return;
    }
    const now = FieldValue.serverTimestamp();
    if (isRefund && purchase.stripeFinancialReview === true) {
      // A hold may have opened since the webhook's initial review lookup.
      // Advance the purchase version so a concurrent resolution rechecks Stripe.
      tx.update(snap.ref, { updatedAt: now });
      tx.set(auditRef, { ...auditRecord, status: 'payment_review_required', churchId: purchase.churchId,
        stripeChargeId: object.id, stripePaymentIntentId: paymentIntentId, livemode: purchase.livemode, processedAt: now });
      return;
    }
    if (purchase.stripeFinancialReview === true) {
      tx.set(auditRef, { ...auditRecord, result: 'payment_review_required' });
      return;
    }
    const inventoryRef = db.collection(INVENTORY).doc(purchase.tierId);
    const inventory = (await tx.get(inventoryRef)).data() ?? {};
    const reserved = nonnegativeCount(inventory.reserved);
    const sold = nonnegativeCount(inventory.sold);
    const update: DocumentData = { updatedAt: now };
    if (isRefund) {
      const refunded = Math.min(purchase.totalCents, nonnegativeCount(object.amount_refunded));
      if (refunded <= (purchase.refundedCents ?? 0)) { tx.set(auditRef, { ...auditRecord, result: 'duplicate_refund' }); return; }
      const remainder = netTicketTotal(purchase.totalCents, refunded, purchase.lostDisputeCents ?? 0);
      const fullyRefunded = remainder === 0;
      const ticketDocs = await tx.get(db.collection('eventTickets').where('purchaseId', '==', id));
      update.refundedCents = refunded;
      update.stripePaymentIntentId = paymentIntentId;
      update.status = fullyRefunded ? 'refunded' : ticketDocs.empty ? purchase.status : 'partially_refunded';
      ticketDocs.docs.forEach((doc, index) => tx.update(doc.ref, {
        ...(fullyRefunded ? { status: 'refunded' } : {}),
        totalCents: Math.floor(remainder / purchase.quantity) + (index < remainder % purchase.quantity ? 1 : 0), updatedAt: now,
      }));
      if (fullyRefunded && purchase.soldAllocated) {
        if (sold < purchase.quantity) throw new HttpsError('internal', 'Ticket sold inventory is inconsistent.');
        tx.update(inventoryRef, { sold: sold - purchase.quantity, updatedAt: now });
        update.soldAllocated = false;
      }
      if (fullyRefunded && purchase.reservationActive) {
        if (reserved < purchase.quantity) throw new HttpsError('internal', 'Ticket reserved inventory is inconsistent.');
        tx.update(inventoryRef, { reserved: reserved - purchase.quantity, updatedAt: now });
        update.reservationActive = false;
      }
    } else {
      update.stripeSessionId = object.id;
      if (paymentIntentId) update.stripePaymentIntentId = paymentIntentId;
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
        if (object.payment_status !== 'paid') {
          if (ACTIVE_STATUSES.includes(purchase.status)) update.status = 'processing';
        } else if (!['completed', 'partially_refunded', 'refunded', 'payment_review_required'].includes(purchase.status)) {
          const [eventSnap, churchSnap] = await tx.getAll(db.collection('eventPortals').doc(purchase.eventId),
            db.collection('churches').doc(purchase.churchId));
          const portal = eventSnap.data();
          if (!purchase.reservationActive || reserved < purchase.quantity) {
            update.status = 'payment_review_required';
            update.reviewReason = 'Payment completed after the inventory reservation was released.';
          } else if (!portal || portal.churchId !== purchase.churchId || portal.slug !== purchase.eventId
            || portal.status !== 'published' || portal.ticketsEnabled !== true || churchSnap.data()?.isActive !== true
            || !(portal.endsAt instanceof Timestamp)
            || portal.endsAt.toMillis() <= Date.now()) {
            tx.update(inventoryRef, { reserved: reserved - purchase.quantity, updatedAt: now });
            update.reservationActive = false;
            update.status = 'payment_review_required';
            update.reviewReason = 'Admission is closed. Review this payment for a refund.';
          } else {
            tx.update(inventoryRef, { reserved: reserved - purchase.quantity, sold: sold + purchase.quantity, updatedAt: now });
            issueTickets(tx, id, purchase);
            update.status = purchase.refundedCents ? 'partially_refunded' : 'completed'; update.reservationActive = false; update.soldAllocated = true;
          }
        }
      } else if (ACTIVE_STATUSES.includes(purchase.status) && !(event.type === 'checkout.session.expired' && purchase.status === 'processing')) {
        if (purchase.reservationActive) {
          if (reserved < purchase.quantity) throw new HttpsError('internal', 'Ticket reserved inventory is inconsistent.');
          tx.update(inventoryRef, { reserved: reserved - purchase.quantity, updatedAt: now });
        }
        update.status = event.type === 'checkout.session.expired' ? 'expired' : 'failed';
        update.reservationActive = false;
      }
    }
    tx.update(snap.ref, update);
    tx.set(auditRef, { ...auditRecord, result: update.status ?? 'unchanged' });
  });
  return true;
}

async function findCheckoutSession(purchase: DocumentData, id: string): Promise<DocumentData | null> {
  const stripe = getStripe();
  if (purchase.stripeSessionId) return stripe.checkout.sessions.retrieve(purchase.stripeSessionId);
  // The create call may have succeeded while its response was lost. Search only
  // its frozen creation window; never guess that an unrecorded session is unpaid.
  let cursor: string | undefined;
  do {
    const page = await stripe.checkout.sessions.list({
      created: { gte: Math.floor(purchase.createdAt.toMillis() / 1000) - 60,
        lte: Math.ceil(purchase.sessionExpiresAt.toMillis() / 1000) },
      limit: 100, ...(cursor ? { starting_after: cursor } : {}),
    });
    const match = page.data.find((session: DocumentData) => session.client_reference_id === id && matchesPurchase(session, id, purchase));
    if (match) return match;
    cursor = page.has_more && page.data.length ? page.data[page.data.length - 1].id : undefined;
  } while (cursor);
  return null;
}

async function applyRetrievedSession(session: DocumentData, purchase: DocumentData, operation: string): Promise<void> {
  const type = session.status === 'expired' ? 'checkout.session.expired'
    : session.status === 'complete' ? 'checkout.session.completed' : '';
  if (!type) return;
  await handleEventTicketStripeEvent({
    id: `ticket_reconcile_${hash(`${session.id}:${session.status}:${session.payment_status}:${operation}`)}`,
    type, livemode: purchase.livemode, data: { object: session },
  });
}

export const cancelEventTicketCheckout = onCall({ ...replayProtectedCallableOptions, secrets: ['STRIPE_SECRET_KEY'] }, async (request) => {
  assertFreshAppCheck(request);
  assertVerifiedNonAnonymousUser(request);
  await checkRateLimit(request.auth!.uid, 'cancelEventTicketCheckout', 10);
  const input = callableDataRecord(request.data);
  const id = documentId(input.purchaseId, 'purchaseId');
  const portalId = eventId(input.eventId);
  const ref = purchaseRef(id);
  const purchase = (await ref.get()).data();
  if (!purchase || purchase.userId !== request.auth!.uid || purchase.eventId !== portalId) throw new HttpsError('not-found', 'Ticket purchase not found.');
  if (['expired', 'failed'].includes(purchase.status)) return { success: true, status: purchase.status };
  if (!['creating', 'pending'].includes(purchase.status)) throw new HttpsError('failed-precondition', 'A paid or processing purchase cannot be cancelled here. Contact event staff for a refund.');
  let session = await findCheckoutSession(purchase, id);
  if (!session) throw new HttpsError('unavailable', 'Checkout is still being prepared. Retry shortly before changing your selection.');
  if (session.status === 'open') {
    const sessionId = session.id;
    try {
      session = await getStripe().checkout.sessions.expire(sessionId);
    } catch {
      // Payment and cancellation may race. Retrieve the actual outcome.
      session = await getStripe().checkout.sessions.retrieve(sessionId);
    }
  }
  if (!session) throw new HttpsError('unavailable', 'Unable to verify checkout cancellation.');
  await applyRetrievedSession(session, purchase, 'cancel');
  const current = (await ref.get()).data()!;
  if (!['expired', 'failed'].includes(current.status)) throw new HttpsError('failed-precondition', 'Payment completed or is processing. Contact event staff for a refund.');
  return { success: true, status: current.status };
});

export async function reconcileExpiredTicketPurchases(): Promise<void> {
  // Stripe can still be processing an asynchronous payment after Checkout's URL
  // expires. Only its actual terminal state releases a reservation.
  const stale = await db.collection(PURCHASES).where('status', 'in', ACTIVE_STATUSES)
    .where('reconcileAfter', '<=', Timestamp.now()).orderBy('reconcileAfter').limit(100).get();
  for (const doc of stale.docs) {
    const purchase = doc.data();
    try {
      let session = await findCheckoutSession(purchase, doc.id);
      if (session?.status === 'open') {
        const sessionId = session.id;
        try { session = await getStripe().checkout.sessions.expire(sessionId); }
        catch { session = await getStripe().checkout.sessions.retrieve(sessionId); }
      }
      if (session) {
        await applyRetrievedSession(session, purchase, 'scheduled');
      } else if (purchase.status === 'creating') {
        // No session exists after the fixed Stripe expiry. Any new attempt with
        // those exact frozen parameters is now invalid, so this hold is unused.
        await db.runTransaction(async (tx) => {
          const current = (await tx.get(doc.ref)).data();
          const inventoryRef = db.collection(INVENTORY).doc(purchase.tierId);
          const inventory = (await tx.get(inventoryRef)).data() ?? {};
          if (!current || current.status !== 'creating' || current.stripeSessionId || !current.reservationActive) return;
          const reserved = nonnegativeCount(inventory.reserved);
          if (reserved < current.quantity) throw new HttpsError('internal', 'Ticket reserved inventory is inconsistent.');
          tx.update(inventoryRef, { reserved: reserved - current.quantity, updatedAt: FieldValue.serverTimestamp() });
          tx.update(doc.ref, { status: 'expired', reservationActive: false, updatedAt: FieldValue.serverTimestamp() });
        });
      }
    } catch (error) {
      console.error('Ticket checkout reconciliation failed.', { purchaseId: doc.id, errorName: error instanceof Error ? error.name : 'UnknownError' });
    } finally {
      // Rotate long-running bank payments and transient failures so they cannot
      // occupy the entire work page and starve newer expired reservations.
      await doc.ref.update({ reconcileAfter: Timestamp.fromMillis(Date.now() + 15 * 60 * 1000) });
    }
  }
}

export const cleanupExpiredEventTicketCheckouts = onSchedule({ schedule: 'every 15 minutes', region: SCHEDULE_REGION,
  secrets: ['STRIPE_SECRET_KEY'] }, reconcileExpiredTicketPurchases);
