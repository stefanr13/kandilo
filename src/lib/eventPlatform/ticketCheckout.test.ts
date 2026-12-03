import { describe, expect, it, vi, afterEach } from 'vitest';
import { clearTicketAttempt, createTicketRefreshGate, readTicketAttempt, ticketCheckoutFailureAllowsRecoveryLookup, ticketCheckoutReturnId, ticketSaleIsOpen, writeTicketAttempt } from './ticketCheckout';

afterEach(() => vi.unstubAllGlobals());

describe('ticket checkout recovery', () => {
  it.each([
    [{ code: 'functions/resource-exhausted' }, true, false],
    [{ code: 'functions/resource-exhausted' }, false, true],
    [{ code: 'functions/resource-exhausted', details: { checkoutNotReserved: true } }, true, true],
    [{ code: 'functions/resource-exhausted', details: { checkoutNotReserved: 'true' } }, true, false],
    [{ code: 'functions/unavailable', details: { checkoutNotReserved: true } }, true, false],
    [{ code: 'functions/deadline-exceeded' }, false, false],
    [{ code: 'functions/failed-precondition' }, true, true],
    [null, true, false],
  ])('only resolves prior ambiguous attempts after a definitive rejection (%j)', (error, previous, expected) => {
    expect(ticketCheckoutFailureAllowsRecoveryLookup(error, previous)).toBe(expected);
  });
  it('keeps the same request in memory when browser storage is unavailable and isolates accounts', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => { throw new Error('Unavailable'); }, setItem: () => { throw new Error('Unavailable'); }, removeItem: () => { throw new Error('Unavailable'); } });
    const attempt = { requestId: '11111111-1111-4111-8111-111111111111', tierId: 'tier', quantity: 2 };
    writeTicketAttempt('one', 'event', attempt);
    expect(readTicketAttempt('one', 'event')).toEqual(attempt);
    expect(readTicketAttempt('two', 'event')).toBeNull();
    clearTicketAttempt('one', 'event');
    expect(readTicketAttempt('one', 'event')).toBeNull();
  });
  it('rejects malformed persisted state and invalid return IDs', () => {
    vi.stubGlobal('sessionStorage', { getItem: () => '{"requestId":42,"quantity":"2"}' });
    expect(readTicketAttempt('malformed', 'event')).toBeNull();
    expect(ticketCheckoutReturnId('?ticketPurchaseId=abc_123')).toBe('abc_123');
    expect(ticketCheckoutReturnId('?ticketPurchaseId=../../another')).toBeUndefined();
  });
  it('rejects request IDs the backend cannot recover and accepts its maximum quantity', () => {
    const item = { requestId: 'a'.repeat(32), tierId: 'tier', quantity: 50 };
    vi.stubGlobal('sessionStorage', { getItem: () => JSON.stringify(item) });
    expect(readTicketAttempt('invalid-request', 'event')).toBeNull();
    item.requestId = '11111111-1111-4111-8111-111111111111';
    expect(readTicketAttempt('fifty-tickets', 'event')).toEqual(item);
    item.quantity = 51;
    expect(readTicketAttempt('too-many-tickets', 'event')).toBeNull();
  });
  it('closes sales exactly at the sale or event end and rejects invalid event dates', () => {
    const tier = { active: true, saleStartsAt: new Date(1000), saleEndsAt: new Date(2000) };
    expect(ticketSaleIsOpen(tier, new Date(3000), 999)).toBe(false);
    expect(ticketSaleIsOpen(tier, new Date(3000), 1000)).toBe(true);
    expect(ticketSaleIsOpen(tier, new Date(3000), 2000)).toBe(false);
    expect(ticketSaleIsOpen({ ...tier, saleEndsAt: null }, new Date(2000), 2000)).toBe(false);
    expect(ticketSaleIsOpen(tier, new Date('invalid'), 1500)).toBe(false);
  });
  it('closes paid sales 31 minutes before the earlier sale or event cutoff, while free tickets keep their full window', () => {
    const cutoff = 4_000_000;
    const tier = { active: true, priceCents: 500, saleStartsAt: null, saleEndsAt: new Date(cutoff) };
    const lastPaidStart = cutoff - 31 * 60_000;
    expect(ticketSaleIsOpen(tier, new Date(cutoff + 5000), lastPaidStart)).toBe(true);
    expect(ticketSaleIsOpen(tier, new Date(cutoff + 5000), lastPaidStart + 1)).toBe(false);
    expect(ticketSaleIsOpen({ ...tier, saleEndsAt: null }, new Date(cutoff), lastPaidStart + 1)).toBe(false);
    expect(ticketSaleIsOpen({ ...tier, priceCents: 0 }, new Date(cutoff), cutoff - 1)).toBe(true);
    expect(ticketSaleIsOpen({ ...tier, priceCents: 0 }, new Date(cutoff), cutoff)).toBe(false);
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void; let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

describe('ticket refresh coordination', () => {
  it('coalesces simultaneous manual and polling refreshes of the same purchase', async () => {
    const gate = createTicketRefreshGate(); const result = deferred<string>();
    const read = vi.fn(() => result.promise); const apply = vi.fn(); const fail = vi.fn();
    const first = gate.run('purchase-1', read, apply, fail);
    const second = gate.run('purchase-1', read, apply, fail);
    expect(first).toBe(second);
    expect(gate.isPending()).toBe(true);
    result.resolve('completed'); await first;
    expect(read).toHaveBeenCalledOnce(); expect(apply).toHaveBeenCalledWith('completed');
    expect(fail).not.toHaveBeenCalled(); expect(gate.isPending()).toBe(false);
  });

  it('ignores a slow response after selecting another purchase', async () => {
    const gate = createTicketRefreshGate(); const old = deferred<string>(); const current = deferred<string>();
    const apply = vi.fn(); const fail = vi.fn();
    const first = gate.run('old', () => old.promise, apply, fail);
    const second = gate.run('current', () => current.promise, apply, fail);
    old.resolve('stale'); await first;
    expect(apply).not.toHaveBeenCalled(); expect(gate.isPending()).toBe(true);
    current.resolve('current'); await second;
    expect(apply).toHaveBeenCalledExactlyOnceWith('current');
  });

  it('discards pre-cancellation reads and allows an immediate fresh read of the same purchase', async () => {
    const gate = createTicketRefreshGate(); const old = deferred<string>();
    const apply = vi.fn(); const fail = vi.fn();
    const first = gate.run('same', () => old.promise, apply, fail);
    gate.invalidate();
    await gate.run('same', async () => 'expired', apply, fail);
    old.resolve('pending'); await first;
    expect(apply).toHaveBeenCalledExactlyOnceWith('expired');
  });

  it('does not apply obsolete errors and recovers after the current read fails', async () => {
    const gate = createTicketRefreshGate(); const old = deferred<string>();
    const apply = vi.fn(); const fail = vi.fn();
    const first = gate.run('old', () => old.promise, apply, fail);
    gate.invalidate(); old.reject(new Error('Old failure')); await first;
    expect(fail).not.toHaveBeenCalled();
    await gate.run('new', async () => { throw new Error('Offline'); }, apply, fail);
    expect(fail).toHaveBeenCalledOnce(); expect(gate.isPending()).toBe(false);
    await gate.run('new', async () => 'completed', apply, fail);
    expect(apply).toHaveBeenCalledExactlyOnceWith('completed');
  });
});
