const WAIT_MS = 10_000;
let gaveUp = false;

/**
 * Runs `run` while the other tabs wait. Without the lock where the browser has none or refuses it, and
 * where it does not come free in time: Safari could keep one after a reload (WebKit bug 283528).
 */
export async function withLock<T>(name: string, run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks || gaveUp) return run();
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), WAIT_MS);
  let running: Promise<T> | undefined;
  try {
    await locks.request(name, { signal: wait.signal }, () => {
      clearTimeout(timer);
      running = run();
      return running.catch(() => {});
    });
  } catch {
    gaveUp = true;
  } finally {
    clearTimeout(timer);
  }
  return running ?? run();
}
