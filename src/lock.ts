/** What one tab does while the others wait, with a limit on the wait. */

const WAIT_MS = 10_000;
/** For a lock this page already gave up on: long enough to see that it works again. */
const WAIT_AGAIN_MS = 1_000;

const gaveUp = new Set<string>();

/**
 * Runs `run` while this tab holds the lock `name`. It also runs without the lock, once and told so, in
 * a browser that has none, that refuses it, or where it does not come free in time: Safari could keep
 * one after a reload (WebKit bug 283528), and a frozen tab keeps its own. So `run` must be safe next to
 * a holder that is only slow.
 */
export async function withLock<T>(name: string, run: (locked: boolean) => Promise<T>): Promise<T> {
  const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!locks) return run(false);
  const wait = new AbortController();
  const timer = setTimeout(() => wait.abort(), gaveUp.has(name) ? WAIT_AGAIN_MS : WAIT_MS);
  let granted = false;
  try {
    return await locks.request(name, { signal: wait.signal }, () => {
      clearTimeout(timer);
      granted = true;
      gaveUp.delete(name);
      return run(true);
    }) as T;
  } catch (error) {
    // Its own failure, not the lock's.
    if (granted) throw error;
  } finally {
    clearTimeout(timer);
  }
  gaveUp.add(name);
  return run(false);
}
