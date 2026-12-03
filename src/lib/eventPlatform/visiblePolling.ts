/** Refresh immediately on return to the page, with at most one request in flight. */
export function pollWhileVisible(refresh: () => Promise<void | false>, intervalMs: number): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  let stopped = false;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visibilityChanged);
  };
  const poll = async () => {
    if (stopped || running || document.hidden) return;
    running = true;
    try {
      if (await refresh() === false) stop();
    } finally {
      running = false;
      if (!stopped && !document.hidden) timer = setTimeout(poll, intervalMs);
    }
  };
  const visibilityChanged = () => {
    clearTimeout(timer);
    if (!document.hidden) void poll();
  };
  document.addEventListener('visibilitychange', visibilityChanged);
  void poll();
  return stop;
}
