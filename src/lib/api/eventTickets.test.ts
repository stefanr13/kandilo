import { describe, expect, it, vi } from 'vitest';
const call = vi.hoisted(() => vi.fn().mockResolvedValue({ purchase: null }));
vi.mock('./client', () => ({ callFunction: call }));
import { getEventTicketPurchase } from './eventTickets';

describe('ticket history callable payload', () => {
  it('omits absent selectors before Firebase can encode them as null', async () => {
    await getEventTicketPurchase({ eventId: 'festival', purchaseId: undefined, requestId: undefined, cursor: undefined });
    expect(call).toHaveBeenLastCalledWith('getEventTicketPurchase', { eventId: 'festival' });
  });
  it('preserves an explicit recovery selector and history cursor', async () => {
    await getEventTicketPurchase({ eventId: 'festival', requestId: 'request', cursor: 'older' });
    expect(call).toHaveBeenLastCalledWith('getEventTicketPurchase', { eventId: 'festival', requestId: 'request', cursor: 'older' });
  });
});
