import { callFunction } from './client';

export interface TicketPurchase {
  id: string;
  eventId: string;
  tierName: string;
  quantity: number;
  totalCents: number;
  currency: string;
  status: string;
  checkoutUrl: string | null;
  tickets: Array<{ id: string; manualCode: string; qrToken: string; status: string; scanCount: number }>;
}

export function createEventTicketCheckout(input: { eventId: string; tierId: string; quantity: number; requestId: string }) {
  return callFunction<typeof input, { purchaseId: string; status: string; checkoutUrl: string | null }>('createEventTicketCheckout', input);
}

export function cancelEventTicketCheckout(input: { eventId: string; purchaseId: string }) {
  return callFunction<typeof input, { success: boolean; status: string }>('cancelEventTicketCheckout', input);
}

export function getEventTicketPurchase(input: { eventId: string; purchaseId?: string; requestId?: string; cursor?: string }) {
  // Firebase's callable encoder maps undefined object values to null. Omit
  // unused selectors so a normal history read is not treated as an invalid ID.
  const data = { eventId: input.eventId,
    ...(input.purchaseId === undefined ? {} : { purchaseId: input.purchaseId }),
    ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
    ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
  };
  return callFunction<typeof input, {
    purchase: TicketPurchase | null;
    purchases?: Array<{ id: string; tierName: string; quantity: number; status: string }>;
    nextCursor?: string | null;
  }>('getEventTicketPurchase', data);
}

export interface TicketTierInput {
  eventId: string;
  tierId?: string;
  name: string;
  description: string;
  priceCents: number;
  currency: string;
  capacity: number | null;
  perOrderLimit: number;
  saleStartsAt: string | null;
  saleEndsAt: string | null;
  active: boolean;
}

export function upsertEventTicketTier(input: TicketTierInput) {
  return callFunction<TicketTierInput, { success: boolean; tierId: string }>('upsertEventTicketTier', input);
}
