export const PENDING_GIVING_STORAGE_KEY = 'kandilo:pendingGiving';
export const GIVING_CONFIRMATION_ATTEMPTS = 10;
export const GIVING_CONFIRMATION_DELAY_MS = 1200;

export interface PendingGivingCheckoutState {
  requestId?: string;
  userId?: string;
  churchId?: string;
  amount?: string;
  currency?: string;
  fullName?: string;
  email?: string;
  purpose?: string;
  anonymous?: boolean;
  givingId?: string;
  sessionId?: string;
  eventId?: string;
  eventPortalId?: string;
  eventCampaignId?: string;
}

export function assertStripeCheckoutUrl(url: string, errorMessage: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'checkout.stripe.com' || parsed.username || parsed.password || parsed.port) {
    throw new Error(errorMessage);
  }
  return parsed.toString();
}

export function parsePendingGivingCheckoutState(raw: string | null): PendingGivingCheckoutState | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    const result: PendingGivingCheckoutState = {};
    for (const key of ['requestId', 'userId', 'churchId', 'amount', 'currency', 'fullName', 'email', 'purpose', 'givingId', 'sessionId', 'eventId', 'eventPortalId', 'eventCampaignId'] as const) {
      if (record[key] !== undefined) {
        if (typeof record[key] !== 'string' || record[key].length > 500) return null;
        result[key] = record[key];
      }
    }
    if (record.anonymous !== undefined) {
      if (typeof record.anonymous !== 'boolean') return null;
      result.anonymous = record.anonymous;
    }
    return result;
  } catch {
    return null;
  }
}

export function checkoutRequestMatches(pending: PendingGivingCheckoutState | null, next: PendingGivingCheckoutState): boolean {
  return Boolean(pending?.requestId && /^[A-Za-z0-9_-]{20,80}$/.test(pending.requestId)
    && next.userId && next.churchId
    && ['userId', 'churchId', 'amount', 'currency', 'fullName', 'purpose', 'anonymous', 'eventPortalId', 'eventCampaignId']
      .every((key) => pending[key as keyof PendingGivingCheckoutState] === next[key as keyof PendingGivingCheckoutState]));
}

export function checkoutReturnMatchesPendingGiving(
  pending: PendingGivingCheckoutState | null,
  givingId: string,
  sessionId: string | null
): boolean {
  const expectedGivingId = pending?.givingId?.trim() ?? '';
  const expectedSessionId = pending?.sessionId?.trim() ?? '';

  if (expectedGivingId && expectedGivingId !== givingId) {
    return false;
  }
  if (expectedSessionId && expectedSessionId !== (sessionId ?? '')) {
    return false;
  }

  return true;
}
