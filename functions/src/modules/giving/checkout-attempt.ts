import { createHash } from 'node:crypto';
import { FieldValue, Timestamp } from 'firebase-admin/firestore';
import { HttpsError } from 'firebase-functions/v2/https';
import { db } from '../../shared/firebase';
import { givingPaymentMetadataRef } from './checkout-helpers';

export function checkoutGivingId(uid: string, requestId: unknown): string | undefined {
  // Older installed clients do not send a request ID yet.
  if (requestId === undefined) return undefined;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{20,80}$/.test(requestId)) {
    throw new HttpsError('invalid-argument', 'Invalid checkout request ID.');
  }
  return `checkout_${createHash('sha256').update(`${uid}:${requestId}`).digest('hex')}`;
}

export async function reserveGivingCheckout(
  givingRef: FirebaseFirestore.DocumentReference,
  giving: Record<string, unknown>,
  requestFingerprint: string,
  checkoutParameters: Record<string, unknown>,
): Promise<{ parameters: Record<string, unknown>; cached: { checkoutUrl: string; givingId: string; sessionId: string } | null }> {
  const metadataRef = givingPaymentMetadataRef(givingRef.id);
  return db.runTransaction(async (tx) => {
    const [existing, metadata] = await Promise.all([tx.get(givingRef), tx.get(metadataRef)]);
    if (existing.exists) {
      const previous = metadata.data() ?? {};
      if (previous.checkoutRequestFingerprint !== requestFingerprint) {
        throw new HttpsError('failed-precondition', 'This checkout request already has different donation details.', { code: 'checkout_request_changed' });
      }
      if (existing.get('status') === 'completed' || existing.get('status') === 'refunded') {
        throw new HttpsError('already-exists', 'This donation has already been paid. Check your giving history.', { code: 'checkout_already_paid' });
      }
      if (existing.get('status') === 'payment_review_required') {
        throw new HttpsError('failed-precondition', 'This payment is under review. Contact the parish before making another donation.');
      }
      if (existing.get('status') === 'failed') {
        throw new HttpsError('failed-precondition', 'This payment has failed or expired. Start a new donation.', { code: 'checkout_expired' });
      }
      if (!(previous.checkoutRetryUntil instanceof Timestamp) || previous.checkoutRetryUntil.toMillis() <= Date.now()) {
        throw new HttpsError('failed-precondition', 'This checkout has expired. Start a new donation.', { code: 'checkout_expired' });
      }
      if (!previous.checkoutParameters || typeof previous.checkoutParameters !== 'object') {
        throw new HttpsError('failed-precondition', 'This checkout cannot be resumed.');
      }
      return {
        parameters: previous.checkoutParameters,
        cached: typeof previous.checkoutUrl === 'string' && typeof previous.stripeCheckoutSessionId === 'string'
          ? { checkoutUrl: previous.checkoutUrl, sessionId: previous.stripeCheckoutSessionId, givingId: givingRef.id }
          : null,
      };
    }
    tx.create(givingRef, giving);
    tx.create(metadataRef, {
      churchId: giving.churchId,
      userId: giving.userId,
      checkoutRequestFingerprint: requestFingerprint,
      checkoutParameters,
      checkoutRetryUntil: Timestamp.fromMillis(Number(checkoutParameters.expires_at) * 1000),
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { parameters: checkoutParameters, cached: null };
  });
}

// A webhook may win the race with the HTTP response. Never replace a completed,
// refunded, or expired payment with the initial pending state.
export async function persistGivingCheckoutSession(
  givingRef: FirebaseFirestore.DocumentReference,
  metadata: Record<string, unknown>,
  pendingUpdate: Record<string, unknown>,
): Promise<void> {
  await db.runTransaction(async (tx) => {
    const giving = await tx.get(givingRef);
    if (!giving.exists) throw new HttpsError('not-found', 'Donation not found.');
    tx.set(givingPaymentMetadataRef(givingRef.id), metadata, { merge: true });
    if (giving.get('status') === 'creating') tx.set(givingRef, pendingUpdate, { merge: true });
  });
}
