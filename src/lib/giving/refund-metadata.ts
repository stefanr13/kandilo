import type { FirestoreGivingRecord } from '../db/giving';

const PARTIAL_REFUND_STATUS = 'partially_refunded';

function originalAmountCents(record: FirestoreGivingRecord): number {
  return Number.isInteger(record.amountCents) && record.amountCents > 0 ? record.amountCents : 0;
}

export function reversedAmountCents(record: FirestoreGivingRecord): number {
  const refunded = Number.isFinite(record.stripeAmountRefundedCents) ? record.stripeAmountRefundedCents : 0;
  return refunded + (record.stripeDisputeLostCents ?? 0);
}

export function givingHasPartialRefundSignal(record: FirestoreGivingRecord): boolean {
  return record.status === 'completed'
    && (
      record.stripeRefundStatus === PARTIAL_REFUND_STATUS
      || reversedAmountCents(record) > 0
    );
}

export function givingHasCorrectablePartialRefundMetadata(record: FirestoreGivingRecord): boolean {
  if (!givingHasPartialRefundSignal(record)) {
    return false;
  }

  const originalCents = originalAmountCents(record);
  const refundedCents = reversedAmountCents(record);
  return Number.isInteger(refundedCents)
    && originalCents > 0
    && refundedCents > 0
    && refundedCents < originalCents;
}
