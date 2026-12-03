import { afterEach, expect, it, vi } from 'vitest';
import { pollWhileVisible } from './visiblePolling';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it('pauses in the background, refreshes on return and never overlaps a pending request', async () => {
  vi.useFakeTimers();
  const page = Object.assign(new EventTarget(), { hidden: true });
  vi.stubGlobal('document', page);
  const visible = (value: boolean) => {
    page.hidden = !value;
    page.dispatchEvent(new Event('visibilitychange'));
  };
  let release!: () => void;
  const refresh = vi.fn<() => Promise<void>>()
    .mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }))
    .mockResolvedValue(undefined);
  const stop = pollWhileVisible(refresh, 1000);
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).not.toHaveBeenCalled();
  visible(true);
  visible(false);
  visible(true);
  expect(refresh).toHaveBeenCalledTimes(1);
  release();
  await vi.advanceTimersByTimeAsync(1000);
  expect(refresh).toHaveBeenCalledTimes(2);
  visible(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(refresh).toHaveBeenCalledTimes(2);
  visible(true);
  expect(refresh).toHaveBeenCalledTimes(3);
  stop();
  visible(false);
  visible(true);
  await vi.advanceTimersByTimeAsync(3000);
  expect(refresh).toHaveBeenCalledTimes(3);
});
