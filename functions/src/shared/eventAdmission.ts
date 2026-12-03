import { DocumentData, Timestamp } from 'firebase-admin/firestore';

export function ticketHasExpired(ticket: DocumentData, eventEndsAt: unknown, now = Date.now()): boolean {
  const eventEnded = eventEndsAt instanceof Timestamp && eventEndsAt.toMillis() <= now;
  // Checkout-issued admission covers the entire event, including reschedules.
  // Imported passes may carry their own, earlier expiry.
  if (typeof ticket.purchaseId === 'string' && /^[a-f0-9]{64}$/.test(ticket.purchaseId)) {
    return !(eventEndsAt instanceof Timestamp) || eventEnded;
  }
  return eventEnded || (ticket.expiresAt instanceof Timestamp && ticket.expiresAt.toMillis() <= now);
}
