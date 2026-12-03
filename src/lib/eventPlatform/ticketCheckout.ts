export interface TicketAttempt { requestId: string; tierId: string; quantity: number; purchaseId?: string }
const memory = new Map<string, TicketAttempt>();
const key = (uid: string, eventId: string) => `kandilo:ticket:${uid}:${eventId}`;
const REQUEST_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;

export function ticketCheckoutFailureAllowsRecoveryLookup(error: unknown, hasPreviousAttempt: boolean): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  if (['functions/invalid-argument', 'functions/not-found', 'functions/failed-precondition'].includes(String(error.code))) return true;
  if (error.code !== 'functions/resource-exhausted') return false;
  if (!hasPreviousAttempt) return true;
  // A rate-limited retry may still have an earlier request running. Only the
  // server's explicit inventory rejection can prove no reservation was made.
  const details = 'details' in error ? error.details : null;
  return typeof details === 'object' && details !== null && 'checkoutNotReserved' in details && details.checkoutNotReserved === true;
}

/** Coalesce duplicate reads and discard responses from superseded selections. */
export function createTicketRefreshGate() {
  let revision = 0;
  let pending: { key: string; revision: number; promise: Promise<void> } | null = null;
  return {
    invalidate() { revision += 1; pending = null; },
    isPending() { return pending !== null; },
    run<T>(key: string, read: () => Promise<T>, apply: (value: T) => void, fail: (error: unknown) => void): Promise<void> {
      if (pending?.key === key && pending.revision === revision) return pending.promise;
      const request = { key, revision: ++revision, promise: Promise.resolve() };
      request.promise = Promise.resolve().then(read)
        .then((value) => { if (revision === request.revision) apply(value); })
        .catch((error: unknown) => { if (revision === request.revision) fail(error); })
        .finally(() => { if (pending === request) pending = null; });
      pending = request;
      return request.promise;
    },
  };
}

export function readTicketAttempt(uid: string, eventId: string): TicketAttempt | null {
  const storageKey = key(uid, eventId);
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
    if (typeof value === 'object' && value !== null) {
      const item = value as TicketAttempt;
      if (typeof item.requestId === 'string' && REQUEST_ID.test(item.requestId)
        && typeof item.tierId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.tierId)
        && Number.isInteger(item.quantity) && item.quantity > 0 && item.quantity <= 50
        && (item.purchaseId === undefined || (typeof item.purchaseId === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(item.purchaseId)))) {
        memory.set(storageKey, item);
        return item;
      }
    }
  } catch { /* Private browsing can disable storage. */ }
  return memory.get(storageKey) ?? null;
}

export function writeTicketAttempt(uid: string, eventId: string, attempt: TicketAttempt): void {
  memory.set(key(uid, eventId), attempt);
  try { sessionStorage.setItem(key(uid, eventId), JSON.stringify(attempt)); } catch { /* Keep in-memory retries stable. */ }
}

export function clearTicketAttempt(uid: string, eventId: string): void {
  memory.delete(key(uid, eventId));
  try { sessionStorage.removeItem(key(uid, eventId)); } catch { /* Memory state still clears. */ }
}

export function ticketCheckoutReturnId(search: string): string | undefined {
  const id = new URLSearchParams(search).get('ticketPurchaseId');
  return id && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? id : undefined;
}

export function ticketSaleIsOpen(tier: { active: boolean; priceCents?: number; saleStartsAt: Date | null; saleEndsAt: Date | null }, eventEnd: Date, now = Date.now()): boolean {
  const cutoff = Math.min(eventEnd.getTime(), tier.saleEndsAt?.getTime() ?? Infinity);
  return tier.active && Number.isFinite(cutoff) && cutoff > now
    && (!tier.saleStartsAt || tier.saleStartsAt.getTime() <= now)
    // The server leaves Stripe's minimum checkout duration plus one minute.
    && (!(Number(tier.priceCents) > 0) || Math.floor(cutoff / 1000) >= Math.ceil(now / 1000) + 31 * 60);
}
