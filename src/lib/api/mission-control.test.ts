import { beforeEach, describe, expect, it, vi } from 'vitest';

const call = vi.hoisted(() => vi.fn());
vi.mock('./client', () => ({ callFunction: call }));
import { fetchSuperAdminStats } from './mission-control';

beforeEach(() => call.mockReset());

describe('complete Mission Control statistics', () => {
  it('loads all pages and retains one current row per church', async () => {
    call.mockResolvedValueOnce({ stats: [{ churchId: 'a', memberCount: 1 }], nextCursor: 'a' })
      .mockResolvedValueOnce({ stats: [{ churchId: 'a', memberCount: 2 }, { churchId: 'b', memberCount: 3 }], nextCursor: null });
    expect(await fetchSuperAdminStats()).toEqual([{ churchId: 'a', memberCount: 2 }, { churchId: 'b', memberCount: 3 }]);
    expect(call).toHaveBeenNthCalledWith(2, 'getSuperAdminStats', { cursor: 'a' });
  });

  it('rejects a repeated cursor instead of displaying incomplete totals or looping', async () => {
    call.mockResolvedValue({ stats: [], nextCursor: 'stuck' });
    await expect(fetchSuperAdminStats()).rejects.toThrow('pagination did not advance');
    expect(call).toHaveBeenCalledTimes(2);
  });
});
