import { KEYS, get } from './store';

/**
 * Tells the other open tabs that somebody else uses this browser now. Storage is shared, what a tab
 * holds in memory is not.
 *
 * The message only asks a tab to look: the stored anonymous id says whether the person changed. So a
 * tab that got no message, in a browser without BroadcastChannel or while frozen, finds out the same
 * way when it is looked at again.
 */

const CHANNEL = 'arsel_person';

let channel: BroadcastChannel | null = null;
let seen: string | null = null;
let onChange: (() => Promise<void>) | null = null;

/** Call once the anonymous id exists, and before anything else listens for the page becoming visible. */
export async function watch(whenChanged: () => Promise<void>): Promise<void> {
  onChange = whenChanged;
  seen = await get<string>(KEYS.anonymousId);
  open();
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') look();
    });
  }
  if (typeof window !== 'undefined') {
    // An open channel can keep a page out of the back-forward cache.
    window.addEventListener('pagehide', () => {
      channel?.close();
      channel = null;
    });
    window.addEventListener('pageshow', (event) => {
      if (!(event as PageTransitionEvent).persisted) return;
      open();
      look();
    });
  }
}

/** This tab changed the person itself. */
export function announce(anonymousId: string): void {
  seen = anonymousId;
  channel?.postMessage(null);
}

function open(): void {
  if (channel || typeof BroadcastChannel === 'undefined') return;
  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = look;
    // Node keeps a process alive for an open channel; a browser has no such method.
    (channel as { unref?: () => void }).unref?.();
  } catch {
    /* A sandboxed page may refuse one. Looking again on return still works. */
  }
}

function look(): void {
  void get<string>(KEYS.anonymousId)
    .then((stored) => {
      if (stored === seen) return;
      seen = stored;
      return onChange?.();
    })
    .catch(() => {});
}
