/**
 * Shared durable state, in IndexedDB.
 *
 * IndexedDB rather than `localStorage` for one reason that decides it: the
 * service worker has to read the device secret and the client key to report a
 * `delivered` engagement when **no tab is open at all**, and `localStorage` is
 * unreachable from a worker. Splitting state across both stores would put the
 * two halves of one fact in two places.
 */

const DB_NAME = 'arsel';
const DB_VERSION = 2;
const KV_STORE = 'kv';

/**
 * The two durable queues.
 *
 * In-app beacons live in their OWN store, not alongside events. The events
 * drain stops at the first retryable failure to preserve a user's history
 * order — so a single stuck beacon sharing that queue would wedge the entire
 * analytics pipeline behind it.
 */
export const QUEUE = {
  events: 'events',
  inAppBeacons: 'inapp_beacons',
} as const;

export type QueueStore = (typeof QUEUE)[keyof typeof QUEUE];

export interface PendingEvent {
  /** Monotonic within a tab; the auto-increment key doubles as delivery order. */
  id?: number;
  body: string;
  /**
   * Minted once at enqueue and persisted, so a retry of the same event carries
   * the same key and the backend's 24h idempotency window can dedupe it.
   */
  idempotencyKey: string;
  createdAtMs: number;
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(KV_STORE)) db.createObjectStore(KV_STORE);
      // Guarded by name rather than by version, so a browser installed at v1
      // gains only the store it is missing.
      for (const name of Object.values(QUEUE)) {
        if (!db.objectStoreNames.contains(name)) {
          db.createObjectStore(name, { keyPath: 'id', autoIncrement: true });
        }
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function tx<T>(
  store: string,
  mode: IDBTransactionMode,
  run: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = run(db.transaction(store, mode).objectStore(store));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

/** For a write that must not only seem to work: a full disk can undo it at the end. */
async function toTheEnd(store: string, run: (s: IDBObjectStore) => unknown): Promise<void> {
  const writing = (await openDb()).transaction(store, 'readwrite');
  return new Promise((resolve, reject) => {
    writing.oncomplete = () => resolve();
    writing.onabort = () => reject(writing.error);
    run(writing.objectStore(store));
  });
}

export function get<T>(key: string): Promise<T | null> {
  return tx<T | undefined>(KV_STORE, 'readonly', (s) => s.get(key)).then(
    (v) => v ?? null,
  );
}

export function set(key: string, value: unknown): Promise<unknown> {
  return tx(KV_STORE, 'readwrite', (s) => s.put(value, key));
}

export function remove(key: string): Promise<unknown> {
  return tx(KV_STORE, 'readwrite', (s) => s.delete(key));
}

/** Read and write in one transaction, so no other tab gets in between. */
function change<T>(key: string, write: (stored: T | undefined, s: IDBObjectStore) => void): Promise<unknown> {
  return tx(KV_STORE, 'readwrite', (s) => {
    const stored = s.get(key) as IDBRequest<T | undefined>;
    stored.addEventListener('success', () => write(stored.result, s));
    return stored;
  });
}

/** The server's secret for `installationId`, unless this browser became another installation meanwhile. */
export function setSecret(installationId: string, deviceSecret: string): Promise<unknown> {
  return change<string>(KEYS.installationId, (current, s) => {
    if (current === installationId) s.put(deviceSecret, KEYS.deviceSecret);
  });
}

/** Both in one step: a reader must never see a new id with an old secret. */
export function setInstallation(installationId: string, deviceSecret: string): Promise<unknown> {
  return tx(KV_STORE, 'readwrite', (s) => {
    s.delete(KEYS.renewing);
    s.delete(KEYS.renewingSecret);
    s.put(installationId, KEYS.installationId);
    return s.put(deviceSecret, KEYS.deviceSecret);
  });
}

/** True for one caller per `intervalMs`, whichever tab or page it is in. */
export async function claimRenewal(intervalMs: number): Promise<boolean> {
  let mine = false;
  await change<number>(KEYS.renewedAt, (last, s) => {
    const sinceMs = Date.now() - (last ?? 0);
    // Negative: the clock was set back.
    mine = sinceMs < 0 || sinceMs >= intervalMs;
    if (mine) s.put(Date.now(), KEYS.renewedAt);
  });
  return mine;
}

/** The id of the new row. */
export function addEvent(
  store: QueueStore,
  body: string,
  idempotencyKey = '',
): Promise<number> {
  return tx(store, 'readwrite', (s) =>
    s.add({ body, idempotencyKey, createdAtMs: Date.now() }) as IDBRequest<number>,
  );
}

export function allEvents(store: QueueStore): Promise<PendingEvent[]> {
  return tx<PendingEvent[]>(store, 'readonly', (s) => s.getAll());
}

/** Id of the last event in a batch that could not be stored. */
let unsavedEnd = 0;

/**
 * The next events to send, at most `max`. After a request without an answer the same ones again, in
 * whichever tab, so that it carries the same key and the server knows it.
 */
export async function nextBatch(max: number): Promise<PendingEvent[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const both = db.transaction([KV_STORE, QUEUE.events], 'readwrite');
    const kv = both.objectStore(KV_STORE);
    const last = kv.get(KEYS.eventBatch) as IDBRequest<number | undefined>;
    const queued = both.objectStore(QUEUE.events).getAll(null, max) as IDBRequest<PendingEvent[]>;
    let batch: PendingEvent[] = [];
    queued.onsuccess = () => {
      const unanswered = queued.result.filter((event) => event.id! <= Math.max(last.result ?? 0, unsavedEnd));
      batch = unanswered.length ? unanswered : queued.result;
      if (batch.length) kv.put(batch[batch.length - 1]!.id, KEYS.eventBatch);
    };
    both.oncomplete = () => resolve(batch);
    both.onabort = () => {
      if (!batch.length) return reject(both.error);
      // Full storage. Sending is what frees some, so this page remembers the batch.
      unsavedEnd = batch[batch.length - 1]!.id!;
      resolve(batch);
    };
  });
}

/** Up to and including `lastId`, in one step: half a batch would get another key. */
export function removeEvents(store: QueueStore, lastId: number): Promise<void> {
  return toTheEnd(store, (s) => s.delete(IDBKeyRange.upperBound(lastId)));
}

export function removeEvent(store: QueueStore, id: number): Promise<unknown> {
  return tx(store, 'readwrite', (s) => s.delete(id));
}

export function clearEvents(store: QueueStore): Promise<unknown> {
  return tx(store, 'readwrite', (s) => s.clear());
}

export function countEvents(store: QueueStore): Promise<number> {
  return tx<number>(store, 'readonly', (s) => s.count());
}

/** Oldest-first trim, so an offline spell cannot grow the queue without bound. */
export async function trimQueue(
  store: QueueStore,
  max: number,
): Promise<void> {
  const rows = await allEvents(store);
  if (rows.length <= max) return;
  for (const row of rows.slice(0, rows.length - max)) {
    if (row.id !== undefined) await removeEvent(store, row.id);
  }
}

export const KEYS = {
  clientKey: 'client_key',
  baseUrl: 'base_url',
  anonymousId: 'anonymous_id',
  externalId: 'external_id',
  email: 'email',
  phoneNumber: 'phone_number',
  installationId: 'installation_id',
  deviceSecret: 'device_secret',
  /** When this browser last tried to become a new installation. */
  renewedAt: 'renewed_at',
  /** Id of a new installation the server has not answered for yet, and its secret if a repeat brought it. */
  renewing: 'renewing',
  renewingSecret: 'renewing_secret',
  /** The anonymous id this browser still has to be registered with. */
  rebindPending: 'rebind_pending',
  /** `{ anonymousId, event }`: registered with that id, and the queued event that has to follow. */
  rebindIdentity: 'rebind_identity',
  /** The anonymous id to register again with at the next login. */
  rebindAtLogin: 'rebind_at_login',
  /** That a registration went out and the identity event has to follow. */
  identityOwed: 'identity_owed',
  /** Id of the queued identity event after which messages and chat are loaded again. */
  reloadAfter: 'reload_after',
  /** That {@link repairIdentity} ran. */
  identityRepaired: 'identity_repaired',
  vapidKeyVersion: 'vapid_key_version',
  endpoint: 'endpoint',
  subscriptionStatus: 'subscription_status',
  /** `{ id, left }`: an opt-out the server has not heard of, and whether its person has left since. */
  optOut: 'opt_out',
  /** Id of the last event in the request that was sent last. */
  eventBatch: 'event_batch',
  installReported: 'install_reported',
  sessionStartedAt: 'session_started_at',
  backgroundedAt: 'backgrounded_at',
  lastResponseCode: 'last_response_code',
  lastResponsePath: 'last_response_path',
  lastResponseAtMs: 'last_response_at',
  /** `{ bundleVersion, ttlSeconds, fetchedAtMs, messages }` — the cached bundle. */
  inAppBundle: 'inapp_bundle',
  /** messageId -> lifetime counters. Survives `reset()`: it describes the device. */
  inAppState: 'inapp_state',
  /**
   * `{ startedAt, counts }`. Persisted rather than held in memory so
   * `maxPerSession` survives a navigation — on a multi-page site an in-memory
   * counter makes the cap per-page, which is not a cap at all.
   */
  inAppSession: 'inapp_session',
  /** `{ fetchedAtMs, config }` — the chat widget as last fetched; `config: null` means none. */
  chatConfig: 'chat_config',
  /**
   * Proactive message key → when this browser last showed it, in ms. Survives
   * `reset()`: how often a message shows is about the browser, not the person.
   */
  chatProactive: 'chat_proactive',
} as const;

/**
 * Person-shaped identity, minted on first use. Distinct from the installation
 * id, which names the browser profile: this one names whoever is using it and
 * is rotated by `reset()`, so a shared computer does not hand the next person
 * the previous one's history.
 */
export async function anonymousId(): Promise<string> {
  const existing = await get<string>(KEYS.anonymousId);
  if (existing) return existing;
  const minted = crypto.randomUUID();
  await set(KEYS.anonymousId, minted);
  return minted;
}

export const given = (value?: string | null): string | undefined => (value?.trim() ? value : undefined);

/** Who identify() named. An earlier version could store a blank one, which is nobody. */
export async function externalId(): Promise<string | undefined> {
  return given(await get<string>(KEYS.externalId));
}

const OF_THE_PERSON = [
  KEYS.externalId,
  KEYS.email,
  KEYS.phoneNumber,
  KEYS.sessionStartedAt,
  KEYS.inAppBundle,
  KEYS.rebindAtLogin,
];

/** One step, so a page that closes halfway leaves neither the last person's data nor `next` half stored. */
export async function rotateAnonymousId(next: Record<string, string | undefined> = {}): Promise<string> {
  const minted = crypto.randomUUID();
  await tx(KV_STORE, 'readwrite', (s) => {
    for (const key of OF_THE_PERSON) s.delete(key);
    const optOut = s.get(KEYS.optOut) as IDBRequest<OptOut | undefined>;
    optOut.onsuccess = () => {
      if (optOut.result) s.put({ ...optOut.result, left: true }, KEYS.optOut);
    };
    for (const [key, value] of Object.entries(next)) if (value) s.put(value, key);
    s.put(minted, KEYS.rebindPending);
    return s.put(minted, KEYS.anonymousId);
  });
  return minted;
}

/**
 * Once per browser, for what an earlier version stored: it registers again with a new anonymous id. The
 * person stays the same, so what identify() stored stays too. With nobody logged in, that waits for a login.
 */
export async function repairIdentity(): Promise<void> {
  const minted = crypto.randomUUID();
  await change<boolean>(KEYS.identityRepaired, (done, s) => {
    if (done) return;
    s.put(true, KEYS.identityRepaired);
    const person = s.get(KEYS.externalId) as IDBRequest<string | undefined>;
    const anonymous = s.get(KEYS.anonymousId) as IDBRequest<string | undefined>;
    anonymous.onsuccess = () => {
      if (!given(person.result)) {
        if (anonymous.result) s.put(anonymous.result, KEYS.rebindAtLogin);
        return;
      }
      s.put(minted, KEYS.anonymousId);
      s.put(minted, KEYS.rebindPending);
      s.delete(KEYS.inAppBundle);
    };
  });
}

/** The first login after the update. */
export function noteLogin(): Promise<unknown> {
  return change<string>(KEYS.rebindAtLogin, (id, s) => {
    if (!id) return;
    s.delete(KEYS.rebindAtLogin);
    s.put(id, KEYS.rebindPending);
  });
}

/** The load due after `event` is done, unless a newer one is due by now. */
export function settleReload(event: number): Promise<unknown> {
  return change<number>(KEYS.reloadAfter, (due, s) => {
    if (due === event) s.delete(KEYS.reloadAfter);
  });
}

export interface OptOut {
  id: string;
  left?: boolean;
}

/** Rejects when it could not be stored. */
export const saveOptOut = (id: string): Promise<void> => toTheEnd(KV_STORE, (s) => s.put({ id }, KEYS.optOut));

/** Not when the user said something else since. True when it was this one. */
export async function dropOptOut(id: string | undefined): Promise<boolean> {
  let same = false;
  await change<OptOut>(KEYS.optOut, (stored, s) => {
    same = stored?.id === id;
    if (same) s.delete(KEYS.optOut);
  });
  return same;
}

/** The server confirmed a registration with `sent`. If the id changed meanwhile, it needs another one. */
export function settleRebind(sent: string): Promise<unknown> {
  return change<string>(KEYS.anonymousId, (current, s) => {
    if (current === sent) {
      s.delete(KEYS.rebindPending);
      s.delete(KEYS.rebindIdentity);
    } else s.put(current, KEYS.rebindPending);
  });
}
