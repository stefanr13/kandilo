import { expect, it } from 'vitest';
import { completeFoodOrderRequest, foodOrderRequest, restoreFoodOrderRequest } from './foodOrderSession';

it('keeps one order identity synchronously until confirmation, independent of cart changes', () => {
  const eventId = crypto.randomUUID();
  const original = foodOrderRequest(eventId);
  expect(foodOrderRequest(eventId)).toBe(original);
  completeFoodOrderRequest(eventId, original);
  expect(foodOrderRequest(eventId)).not.toBe(original);
});

it('recovers an old receipt once and keeps it scoped across sign-out and account changes', () => {
  const eventId = crypto.randomUUID();
  const original = foodOrderRequest(eventId);
  const owner = JSON.stringify([eventId, 'owner']);
  expect(restoreFoodOrderRequest(eventId, owner)?.requestId).toBe(original);
  expect(restoreFoodOrderRequest(eventId, JSON.stringify([eventId, null]))).toBeNull();
  expect(restoreFoodOrderRequest(eventId, JSON.stringify([eventId, 'other']))).toBeNull();
  expect(foodOrderRequest(owner)).toBe(original);
});
