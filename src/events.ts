import {
  KEYS,
  QUEUE,
  addEvent,
  allEvents,
  anonymousId,
  externalId as storedExternalId,
  get,
  removeEvents,
  set,
  update,
} from './store';
import type { PendingEvent } from './store';
import { backoffMs } from './retry';
import { withLock } from './lock';
import { ANSWER_TIMEOUT_MS, RESULT, post } from './transport';
import type { EventProperties } from './types';

export const EVENTS_PATH = '/v1/events/send';

/** Reserved prefix, so an SDK event can never collide with a customer's. */
export const RESERVED_PREFIX = 'arsel.';
export const EVENT_SESSION_START = `${RESERVED_PREFIX}session_start`;
export const EVENT_SESSION_END = `${RESERVED_PREFIX}session_end`;
export const EVENT_IDENTIFY = `${RESERVED_PREFIX}identify`;
export const EVENT_APP_INSTALLED = `${RESERVED_PREFIX}app_installed`;
/**
 * Screen views share one reserved name; the screen itself is a property. Named
 * to match the Android and iOS SDKs — a segment or in-app rule keyed on it has
 * to mean the same thing on every platform.
 */
export const SCREEN_EVENT = `${RESERVED_PREFIX}screen_view`;

// Mirror `IngestEventDto`'s @Length caps, applied here so the 400 never happens.
const MAX_EVENT_NAME = 80;
const MAX_ANONYMOUS_ID = 128;
const MAX_EXTERNAL_ID = 255;

/** The batch ceiling `POST /v1/events/send` accepts in an `{ events: [...] }` body. */
export const MAX_BATCH = 50;

const MAX_DATA_DEPTH = 8;
const MAX_DATA_BYTES = 64 * 1024;

/**
 * The backend accepts arbitrary nested JSON, so JSON-safe values pass through
 * unchanged. Dates become ISO strings, non-finite numbers become strings (they
 * are not valid JSON), and functions/symbols/undefined are dropped. The depth
 * cap also terminates cycles.
 */
function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null) return null;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return value;
  if (type === 'number') return Number.isFinite(value) ? value : String(value);
  if (type === 'bigint') return String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  }
  if (type !== 'object' || depth >= MAX_DATA_DEPTH) return undefined;
  if (Array.isArray(value)) {
    // undefined has no JSON form inside an array; null keeps the indices stable.
    return value.map((item) => sanitizeValue(item, depth + 1) ?? null);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue;
    const clean = sanitizeValue(item, depth + 1);
    if (clean !== undefined) out[key] = clean;
  }
  return out;
}

/** `data` must be wire-safe JSON, bounded so one huge property cannot 413 the drain. */
function sanitize(properties: EventProperties): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  let bytes = 2;
  let dropped = false;
  for (const [key, raw] of Object.entries(properties ?? {})) {
    if (!key) continue;
    const value = sanitizeValue(raw, 0);
    if (value === undefined) continue;
    const cost = key.length + JSON.stringify(value).length + 6;
    if (bytes + cost > MAX_DATA_BYTES) {
      dropped = true;
      continue;
    }
    bytes += cost;
    out[key] = value;
  }
  if (dropped) {
    console.warn(
      `[arsel] event data exceeded ${MAX_DATA_BYTES} serialized bytes — oversized properties were dropped`,
    );
  }
  return out;
}

async function buildBody(
  name: string,
  properties: EventProperties,
  timestampMs: number,
): Promise<string> {
  const [anon, externalId, email, phoneNumber] = await Promise.all([
    anonymousId(),
    storedExternalId(),
    get<string>(KEYS.email),
    get<string>(KEYS.phoneNumber),
  ]);

  const body: Record<string, unknown> = {
    event: name.slice(0, MAX_EVENT_NAME),
    // Always sent, even once identified: it is what the backend merges FROM.
    anonymous_id: anon.slice(0, MAX_ANONYMOUS_ID),
    data: sanitize(properties),
    timestamp: new Date(timestampMs).toISOString(),
  };
  if (externalId) body.external_id = externalId.slice(0, MAX_EXTERNAL_ID);
  if (email) body.email = email;
  if (phoneNumber) body.phone_number = phoneNumber;
  return JSON.stringify(body);
}

/**
 * Persist first, then send. A tab closed mid-flight would otherwise lose the
 * event outright, and page-lifetime-only buffering is the single most common
 * way a web analytics SDK silently undercounts.
 */
export async function enqueue(
  name: string,
  properties: EventProperties,
  timestampMs = Date.now(),
): Promise<void> {
  await addEvent(QUEUE.events, await buildBody(name, properties, timestampMs), crypto.randomUUID());
  // Fire-and-forget: track() must not make the caller wait on the network.
  void flush().catch(() => {});
}

let inFlight: Promise<void> | null = null;

// Retry pacing. Before this the page had none at all: a drain that failed just
// returned, and the next track() re-fired it immediately — so a rate-limited
// or down backend was hammered at whatever rate the host app called track().
let attempt = 0;
let retryNotBeforeMs = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Clears the pacing gate. Called by `init()`, which an SPA may run again with a
 * different key, and by tests that need a known starting state.
 */
export function resetRetryPacing(): void {
  attempt = 0;
  retryNotBeforeMs = 0;
  if (retryTimer !== null) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function noteDelivered(): void {
  attempt = 0;
  retryNotBeforeMs = 0;
}

/**
 * The queue is durable, so a timer lost to a closed tab strands nothing — the
 * next `online`, visibilitychange or track() picks the queue up, and finds the
 * gate already expired.
 */
function scheduleRetry(retryAfterMs: number | null): void {
  attempt += 1;
  const waitMs = backoffMs(attempt, retryAfterMs);
  retryNotBeforeMs = Date.now() + waitMs;
  flushIn(waitMs);
}

function flushIn(waitMs: number): void {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void flush().catch(() => {});
  }, waitMs);
}

/**
 * Deliver everything queued, oldest first.
 *
 * Serialised, because two concurrent drains would both read the same rows and
 * send each event twice. A caller arriving mid-drain gets the in-flight promise,
 * which then looks at the queue once more: its event may have been saved after
 * the last look.
 */
export function flush(): Promise<void> {
  again = true;
  inFlight ??= (async () => {
    try {
      while (again) {
        again = false;
        await withLock('arsel_events', drain);
      }
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

let again = false;

interface Sender {
  id: string;
  untilMs: number;
  /** Held the lock. Whoever is granted it next knows that this one is gone. */
  locked: boolean;
}

/** Set on first use: loading the SDK must not fail where there is no `randomUUID`. */
let me = '';
/** One request, and time to write down that it arrived. */
const CLAIM_MS = ANSWER_TIMEOUT_MS + 5_000;

/**
 * The queue is shared by every tab, and two that read the same rows would both send them. The lock
 * alone does not prevent it, since the wait for one has a limit. So a page also writes down that it is
 * sending, before it reads the rows for each request.
 *
 * 0 when this page may send, otherwise for how long another one may still be at it.
 */
async function claim(locked: boolean): Promise<number> {
  me ||= crypto.randomUUID();
  const now = Date.now();
  let waitMs = 0;
  await update<Sender>(KEYS.eventSender, (sender) => {
    const left = sender && sender.id !== me && !(locked && sender.locked) ? sender.untilMs - now : 0;
    // More than a whole claim: the clock was set back.
    waitMs = left > 0 && left <= CLAIM_MS ? left : 0;
    return waitMs ? sender : { id: me, untilMs: now + CLAIM_MS, locked };
  });
  return waitMs;
}

/**
 * Deterministic per batch: an identical batch resent after a timeout carries
 * the same key and dedupes inside the backend's 24h window.
 */
function batchKey(batch: PendingEvent[]): string {
  const first = batch[0]!.idempotencyKey;
  if (batch.length === 1) return first;
  return `${first}:${batch[batch.length - 1]!.idempotencyKey}:${batch.length}`;
}

/**
 * A permanent rejection is dropped, but a drop that takes identifiers with it
 * must not be silent — one bad identifier would otherwise 400 every subsequent
 * event with no visible cause.
 */
function reportPermanentDrop(
  items: Record<string, unknown>[],
  code: number,
  body: unknown,
): void {
  const carried = items.some(
    (item) => item.external_id || item.email || item.phone_number,
  );
  if (!carried) return;
  console.error(
    `[arsel] ${items.length} event(s) carrying identifiers were rejected permanently ` +
      `(HTTP ${code}) and dropped. Response: ${JSON.stringify(body)}`,
  );
}

async function drain(locked: boolean): Promise<void> {
  // Every trigger routes through here, so one gate covers track(), `online`,
  // visibilitychange and the retry timer alike.
  if (Date.now() < retryNotBeforeMs) return;

  const [clientKey, baseUrl] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
  ]);
  if (!clientKey || !baseUrl) return;

  try {
    await deliver(clientKey, baseUrl, locked);
  } finally {
    await update<Sender>(KEYS.eventSender, (sender) => (sender?.id === me ? null : sender));
  }
}

async function deliver(clientKey: string, baseUrl: string, locked: boolean): Promise<void> {
  // Re-reads until the queue is empty: anything enqueued while we were on the
  // network would otherwise sit there until the next unrelated trigger.
  for (;;) {
    const waitMs = await claim(locked);
    if (waitMs) return flushIn(waitMs);
    const queued = await allEvents(QUEUE.events, MAX_BATCH);
    if (queued.length === 0) return;

    // A request without an answer may have arrived, also one from a page that is gone. It is repeated
    // with the same events, or the server could not tell by the key that it has them.
    const last = await get<number>(KEYS.eventBatch);
    const unanswered = queued.filter((event) => event.id! <= (last ?? 0));
    const batch = unanswered.length ? unanswered : queued;
    await set(KEYS.eventBatch, batch[batch.length - 1]!.id);

    const items = batch.map((event) => JSON.parse(event.body) as Record<string, unknown>);
    const response = await post(
      baseUrl,
      EVENTS_PATH,
      batch.length === 1 ? items[0] : { events: items },
      {
        Authorization: `Bearer ${clientKey}`,
        'Idempotency-Key': batchKey(batch),
      },
    );
    // Stop at the first retryable failure rather than skipping past it — a
    // later batch overtaking an earlier one would reorder a user's history.
    if (response.result === RESULT.retryable) {
      scheduleRetry(response.retryAfterMs);
      return;
    }
    // Success or permanent: either way it is settled. A 4xx will never
    // succeed on a retry, and holding it would wedge everything behind it.
    if (response.result === RESULT.success) {
      // A batch landed, so the backend is taking traffic again.
      noteDelivered();
    } else {
      reportPermanentDrop(items, response.code, response.body);
    }
    // All at once: a page that closes halfway would leave a batch with another key.
    await removeEvents(QUEUE.events, batch[batch.length - 1]!.id!);
  }
}
