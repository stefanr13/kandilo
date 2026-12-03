import { createHash } from 'node:crypto';
import { DocumentData, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db } from '../../shared/firebase';
import { getStripe } from '../../shared/clients';
import { reconcileReviewedTickets } from '../eventTickets';
import { givingPaymentMetadataRef, stripeObjectId } from './checkout-helpers';
import { annualFinancialRevisionRef, annualReceiptYear, datePartsForReceipt, isFullyRefundedGiving, reversedGivingCents } from './helpers';
import { STRIPE_PARTIAL_REFUND_REVIEW_REASON } from './constants';
import { voidTaxReceiptInTransaction } from './operations';

type Adjustment = { id: string; amount: number; currency: string; status: string; charge: unknown };
export function settledAdjustments(charge: DocumentData, refunds: Adjustment[], disputes: Adjustment[]) {
  if (!charge.paid || charge.captured !== true || charge.amount_captured !== charge.amount
    || !Number.isSafeInteger(charge.amount) || charge.amount <= 0) throw new Error('The charge is not fully captured.');
  for (const item of [...refunds, ...disputes]) {
    if (stripeObjectId(item.charge) !== charge.id || item.currency !== charge.currency
      || !Number.isSafeInteger(item.amount) || item.amount < 0) throw new Error('Charge adjustment mismatch.');
  }
  if (refunds.some((row) => !['succeeded', 'failed', 'canceled'].includes(row.status))
    || disputes.some((row) => !['won', 'lost', 'warning_closed', 'prevented'].includes(row.status))) {
    throw new Error('A refund or dispute is still open. Keep the hold and retry after Stripe settles it.');
  }
  const refundedCents = refunds.reduce((sum, row) => sum + (row.status === 'succeeded' ? row.amount : 0), 0);
  const lostDisputeCents = disputes.reduce((sum, row) => sum + (row.status === 'lost' ? row.amount : 0), 0);
  if (refundedCents + lostDisputeCents > charge.amount) {
    throw new Error('Reversals exceed the charge. Resolve overlapping credits with Stripe before releasing the hold.');
  }
  return { refundedCents, lostDisputeCents };
}

async function reconcileReviewedDonation(tx: FirebaseFirestore.Transaction, gift: FirebaseFirestore.DocumentSnapshot,
  charge: DocumentData, amounts: ReturnType<typeof settledAdjustments>, eventId: string) {
  const giving = gift.data()!;
  const reversed = amounts.refundedCents + amounts.lostDisputeCents;
  const full = reversed === charge.amount;
  const partial = reversed > 0 && !full;
  let refundStatus: string | FieldValue = FieldValue.delete();
  if (full) refundStatus = 'refunded';
  if (partial) refundStatus = 'partially_refunded';
  const update: DocumentData = { status: full ? 'refunded' : 'completed', stripeAmountRefundedCents: amounts.refundedCents,
    stripeDisputeLostCents: amounts.lostDisputeCents, stripeRefundStatus: refundStatus,
    refundedAt: full ? FieldValue.serverTimestamp() : FieldValue.delete(), failureReason: FieldValue.delete(),
    updatedAt: FieldValue.serverTimestamp() };
  const metadataRef = givingPaymentMetadataRef(gift.id);
  const savedPriorAmount = (await tx.get(metadataRef)).get('reversedCentsBeforeReview');
  let priorAmount = savedPriorAmount;
  if (typeof priorAmount !== 'number') {
    priorAmount = isFullyRefundedGiving(giving) ? charge.amount : reversedGivingCents(giving);
  }
  if (reversed !== priorAmount) {
    const church = (await tx.get(db.doc(`churches/${giving.churchId}`))).data();
    const received = giving.completedAt ?? Timestamp.fromMillis(charge.created * 1000);
    const year = datePartsForReceipt(received, church?.timezone).year;
    const receipts = await tx.get(db.collection('taxReceipts').where('userId', '==', giving.userId).where('churchId', '==', giving.churchId));
    for (const receipt of receipts.docs) {
      const data = receipt.data();
      if (data.givingId === gift.id || (data.kind === 'annual' && annualReceiptYear(data) === year)) {
        voidTaxReceiptInTransaction(tx, receipt.ref, receipt, 'stripe_payment_reconciled', 'system', FieldValue.serverTimestamp());
      }
    }
    // A number and retained PDF remain immutable. A fresh correction gets a
    // new ID even when a failed refund moves the net back to a prior amount.
    tx.set(annualFinancialRevisionRef(giving.churchId, giving.userId, year), { revision: eventId });
    update.financialReceiptRevision = 'reissue_' + createHash('sha256').update(eventId + ':' + gift.id).digest('hex');
    update.taxReceiptStatus = FieldValue.delete();
    if (full) update.taxReceiptStatus = 'voided';
    if (partial) update.taxReceiptStatus = 'error';
    update.taxReceiptCorrectionRequired = partial ? true : FieldValue.delete();
    update.taxReceiptCorrectionReason = partial ? STRIPE_PARTIAL_REFUND_REVIEW_REASON : FieldValue.delete();
    update.taxReceiptError = partial ? STRIPE_PARTIAL_REFUND_REVIEW_REASON : FieldValue.delete();
    for (const key of ['taxReceiptNumber', 'taxReceiptId', 'taxReceiptSentAt', 'taxReceiptIssuedAt', 'taxReceiptEmailError',
      'taxReceiptVoidedAt', 'taxReceiptVoidReason', 'taxReceiptCorrectionMarkedAt']) update[key] = FieldValue.delete();
  }
  tx.update(gift.ref, update);
  tx.set(metadataRef, { stripeAmountRefundedCents: amounts.refundedCents, reversedCentsBeforeReview: FieldValue.delete(),
    stripeDisputeLostCents: amounts.lostDisputeCents, stripeRefundStatus: update.stripeRefundStatus,
    updatedAt: FieldValue.serverTimestamp() }, { merge: true });
}

/** Invoked by the restricted operator CLI. The provider determines the amounts;
 * --apply only authorizes recording that verified state in Firestore. */
export async function reconcilePaymentReview(eventId: string, apply: boolean, stripe = getStripe()) {
  if (!/^evt_[A-Za-z0-9_-]{1,120}$/.test(eventId)) throw new Error('A Stripe event ID is required.');
  const eventRef = db.collection('stripeWebhookEvents').doc(eventId);
  const event = (await eventRef.get()).data();
  if (event?.status === 'payment_review_resolved') return { status: 'already_resolved' };
  if (event?.status !== 'payment_review_required' || (!event.ticketPurchaseId && !event.givingId)) {
    throw new Error('No open payment review for this event.');
  }
  const ticket = Boolean(event.ticketPurchaseId);
  const ref = ticket ? db.doc(`eventTicketPurchases/${event.ticketPurchaseId}`) : db.doc(`giving/${event.givingId}`);
  const before = await ref.get();
  const charge = await stripe.charges.retrieve(event.stripeChargeId);
  if (charge.id !== event.stripeChargeId || stripeObjectId(charge.payment_intent) !== event.stripePaymentIntentId
    || charge.livemode !== event.livemode || String(charge.currency).trim().toLowerCase() !== String(before.get('currency')).trim().toLowerCase()
    || charge.amount !== (ticket ? before.get('totalCents') : before.get('amountCents') ?? Math.round(before.get('amount') * 100))) {
    throw new Error('Provider charge does not match this reviewed payment.');
  }
  const refunds: Adjustment[] = [];
  const disputes: Adjustment[] = [];
  for await (const row of stripe.refunds.list({ charge: charge.id, limit: 100 })) refunds.push(row);
  for await (const row of stripe.disputes.list({ charge: charge.id, limit: 100 })) disputes.push(row);
  if ((event.type === 'refund.failed' && !refunds.some((row) => row.id === event.stripeObjectId))
    || (event.type.startsWith('charge.dispute.') && !disputes.some((row) => row.id === event.stripeObjectId))) {
    throw new Error('The original financial review case is missing from the provider response.');
  }
  const amounts = settledAdjustments(charge, refunds, disputes);
  if (!apply) return { status: 'ready', currency: charge.currency, grossCents: charge.amount, ...amounts };
  await db.runTransaction(async (tx) => {
    const current = await tx.get(ref);
    const pending = await tx.get(db.collection('stripeWebhookEvents').where('stripeChargeId', '==', charge.id)
      .where('status', '==', 'payment_review_required'));
    if (!current.updateTime?.isEqual(before.updateTime!) || current.get('status') !== 'payment_review_required'
      || !pending.docs.some((doc) => doc.id === eventId)) throw new Error('The review changed. Run the command again.');
    if (ticket) await reconcileReviewedTickets(tx, current, amounts);
    else await reconcileReviewedDonation(tx, current, charge, amounts, eventId);
    for (const item of pending.docs) tx.update(item.ref, { status: 'payment_review_resolved',
      resolvedAt: FieldValue.serverTimestamp(), ...amounts });
  });
  return { status: 'resolved', currency: charge.currency, grossCents: charge.amount, ...amounts };
}
