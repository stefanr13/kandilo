import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ doc: vi.fn(), subscribe: vi.fn(), stop: vi.fn() }));
vi.mock('../firebase/firestore', () => ({ db: {} }));
vi.mock('firebase/firestore', () => ({ doc: mocks.doc, onSnapshot: mocks.subscribe }));
import { subscribeToUserChurchMembershipState } from './memberships';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.doc.mockReturnValue('private-membership-reference');
  mocks.subscribe.mockReturnValue(mocks.stop);
});

it.each([
  [undefined, 'missing'],
  [{ status: 'active', churchActive: true }, 'active'],
  [{ status: 'active' }, 'active'],
  [{ status: 'active', churchActive: false }, 'inactive'],
  [{ status: 'pending' }, 'inactive'],
  [{ status: 'suspended' }, 'inactive'],
  [{ status: 'invalid' }, 'inactive'],
])('distinguishes missing from inactive memberships (%j)', (data, expected) => {
  const callback = vi.fn();
  const stop = subscribeToUserChurchMembershipState('member-1', 'parish-1', callback);
  mocks.subscribe.mock.calls[0][1]({ exists: () => data !== undefined, data: () => data });
  expect(callback).toHaveBeenCalledWith(expected);
  expect(mocks.doc).toHaveBeenCalledWith({}, 'users', 'member-1', 'churchMemberships', 'parish-1');
  expect(stop).toBe(mocks.stop);
});

it('keeps a failed membership read separate from a missing membership', () => {
  const callback = vi.fn(); const onError = vi.fn();
  subscribeToUserChurchMembershipState('member-1', 'parish-1', callback, onError);
  const failure = new Error('Permission denied');
  mocks.subscribe.mock.calls[0][2](failure);
  expect(onError).toHaveBeenCalledWith(failure);
  expect(callback).not.toHaveBeenCalled();
});
