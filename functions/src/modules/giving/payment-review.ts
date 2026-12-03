import { DocumentData, FieldValue, Timestamp } from 'firebase-admin/firestore';
import { db } from '../../shared/firebase';
import { getStripe } from '../../shared/clients';
import { isFullyRefundedGiving, reversedGivingCents } from './helpers';
import { matchesPurchase } from '../eventTickets';
import { findGivingRefForCharge, givingPaymentMetadataRef, stripeObjectId } from './checkout-helpers';

export const PAYMENT_REVIEW_EVENTS = ['charge.dispute.created', 'charge.dispute.closed', 'refund.failed'];

function chargeMatchesPayment(charge: DocumentData, event: DocumentData, payment: DocumentData,
  id: string, storedIntent: string | undefined, ticket: boolean): boolean {
  const intent = stripeObjectId(charge.payment_intent);
  if (!intent || (storedIntent && intent !== storedIntent) || charge.livemode !== event.livemode
    || String(charge.currency).trim().toLowerCase() !== String(payment.currency).trim().toLowerCase()) return false;

  if (ticket) {
    return payment.livemode === event.livemode && payment.totalCents === charge.amount
      && matchesPurchase(charge, id, payment);
  }

  const amount = payment.amountCents ?? Math.round((payment.amount ?? 0) * 100);
  const metadata = charge.metadata ?? {};
  const metadataMatches = metadata.givingId === id && metadata.churchId === payment.churchId
    && metadata.userId === payment.userId && metadata.amountCents === String(amount)
    && metadata.currency === charge.currency;
  return amount === charge.amount && (intent === storedIntent || metadataMatches);
}

/** These reversals have their own lifecycle. Keep the financial record on hold
 * until operations reconciles the final disposition with the Stripe balance. */
export async function handleStripePaymentReview(event: DocumentData, stripe: ReturnType<typeof getStripe>): Promise<boolean> {
  const subsequentRefund = event.type === 'charge.refunded';
  if (!subsequentRefund && !PAYMENT_REVIEW_EVENTS.includes(event.type)) return false;
  const object = event.data.object;
  const eventRef = db.collection('stripeWebhookEvents').doc(event.id);
  if (!subsequentRefund && (await eventRef.get()).exists) return true;
  const chargeId = subsequentRefund ? object.id : stripeObjectId(object.charge);
  if (!chargeId) throw new Error('A payment review event is missing its charge.');
  const charge = subsequentRefund ? object : await stripe.charges.retrieve(chargeId);
  const metadata = charge.metadata ?? {};
  const ticket = metadata.purchaseType === 'event_ticket';
  const intent = stripeObjectId(charge.payment_intent);
  let ref: FirebaseFirestore.DocumentReference | null = null;
  if (!ticket) {
    ref = await findGivingRefForCharge(charge);
  } else if (/^[A-Za-z0-9_-]{1,128}$/.test(metadata.ticketPurchaseId)) {
    ref = db.collection('eventTicketPurchases').doc(metadata.ticketPurchaseId);
  }
  if (subsequentRefund) {
    if (!ref) return false;
    const history = ticket ? ref : givingPaymentMetadataRef(ref.id);
    if (!(await history.get()).get('lastFinancialReviewEventId')) return false;
  }
  if (!ref && !metadata.givingId && !ticket) return true; // Another integration shares this Stripe account.

  await db.runTransaction(async (tx) => {
    if ((await tx.get(eventRef)).exists) return;
    const record = ref ? (await tx.get(ref)).data() : undefined;
    const detailsRef = ref && !ticket ? givingPaymentMetadataRef(ref.id) : null;
    const details = detailsRef ? (await tx.get(detailsRef)).data() : undefined;
    const storedIntent = details?.stripePaymentIntentId ?? record?.stripePaymentIntentId;
    const audit: DocumentData = {
      type: event.type, livemode: event.livemode, stripeChargeId: chargeId,
      stripePaymentIntentId: intent, stripeObjectId: object.id, providerStatus: object.status ?? null,
      processedAt: FieldValue.serverTimestamp(),
    };
    if (ref) audit[ticket ? 'ticketPurchaseId' : 'givingId'] = ref.id;
    if (!ref || !record || charge.id !== chargeId || !chargeMatchesPayment(charge, event, record, ref.id, storedIntent, ticket)) {
      tx.set(eventRef, { ...audit, status: 'validation_failed' });
      return;
    }
    const now = FieldValue.serverTimestamp();
    if (ticket) {
      const tickets = await tx.get(db.collection('eventTickets').where('purchaseId', '==', ref.id));
      for (const doc of tickets.docs) {
        const previous = doc.get('status');
        if (previous === 'paid' || previous === 'checked_in') {
          tx.update(doc.ref, { status: 'payment_review_required', statusBeforeFinancialReview: previous, updatedAt: now });
        }
      }
      tx.update(ref, { status: 'payment_review_required', stripeFinancialReview: true, lastFinancialReviewEventId: event.id,
        statusBeforeFinancialReview: record.statusBeforeFinancialReview ?? record.status,
        stripePaymentIntentId: intent, updatedAt: now });
    } else if (detailsRef) {
      const detailsUpdate: DocumentData = { stripePaymentIntentId: intent, lastFinancialReviewEventId: event.id, updatedAt: now };
      if (record.status !== 'payment_review_required') {
        // Legacy full refunds may have only a status. Preserve the prior
        // financial effect before the public status becomes a review hold.
        detailsUpdate.reversedCentsBeforeReview = isFullyRefundedGiving(record) ? charge.amount : reversedGivingCents(record);
      }
      tx.set(detailsRef, detailsUpdate, { merge: true });
      tx.update(ref, { status: 'payment_review_required', updatedAt: now,
        completedAt: record.completedAt ?? Timestamp.fromMillis(charge.created * 1000) });
    }
    tx.set(eventRef, { ...audit, status: 'payment_review_required', churchId: record.churchId });
  });
  return true;
}
