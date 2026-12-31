import { EVENT_IDENTIFY, enqueue, flush } from './events';
import { withLock } from './lock';
import { backoffMs } from './retry';
import {
  KEYS,
  QUEUE,
  allEvents,
  anonymousId,
  claimRenewal,
  dropOptOut,
  saveOptOut,
  externalId,
  get,
  remove,
  set,
  setInstallation,
  setSecret,
  settleRebind,
  settleReload,
} from './store';
import type { OptOut } from './store';
import { RESULT, SERVER_ERROR_WAIT_MS, getJson, noResponse, post } from './transport';
import type { Response } from './transport';
import type { WebPushConfig } from './types';

/** `contact_push_subscriptions.status` for a device the backend will not send to. */
const SUBSCRIPTION_REVOKED = 'REVOKED';

/**
 * VAPID keys arrive base64url; `applicationServerKey` wants raw bytes.
 *
 * Returns the ArrayBuffer rather than the view: TS models `BufferSource` as
 * requiring a non-shared buffer, and a `Uint8Array` is only assignable when its
 * backing buffer is statically known not to be a `SharedArrayBuffer`.
 */
function decodeBase64Url(value: string): ArrayBuffer {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function isSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof PushManager !== 'undefined' &&
    typeof Notification !== 'undefined'
  );
}

function configPath(clientKey: string): string {
  return `/api/v1/orgs/${clientKey}/push/web/config`;
}

function subscriptionsPath(clientKey: string): string {
  return `/api/v1/orgs/${clientKey}/push/subscriptions`;
}

const ACTIVATION_TIMEOUT_MS = 10_000;

/**
 * How this page gets a service worker, decided once by `init()`:
 * - `none` — events-only integration; every push entry point fails fast.
 * - `managed` — the SDK registered `serviceWorkerPath` and holds the result.
 * - `external` — the customer's own worker `importScripts` arsel-sw.js; the SDK
 *   registers nothing and uses whatever controls the page.
 */
let mode: 'none' | 'managed' | 'external' = 'none';
let managedRegistration: ServiceWorkerRegistration | null = null;
let registrationError: string | null = null;

export function useExternal(): void {
  mode = 'external';
}

export async function register(path: string): Promise<void> {
  if (!isSupported()) return;
  mode = 'managed';
  try {
    // No explicit scope: the default is the path's directory, and forcing '/'
    // throws SecurityError for any worker served from a subpath.
    managedRegistration = await navigator.serviceWorker.register(path);
    registrationError = null;
  } catch (error) {
    managedRegistration = null;
    registrationError =
      `service worker registration failed for '${path}': ${String(error)}. ` +
      'Check that the file is deployed and served with a JavaScript content type.';
  }
}

/**
 * Resolve once the registration has an active worker, or fail with a reason —
 * never `navigator.serviceWorker.ready`, which hangs forever when registration
 * failed and turns every caller into a silent no-op.
 */
function waitForActive(
  registration: ServiceWorkerRegistration,
  timeoutMs: number,
): Promise<ServiceWorkerRegistration> {
  if (registration.active) return Promise.resolve(registration);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `service worker did not activate within ${timeoutMs}ms — ` +
            'check the worker script for load errors in DevTools → Application → Service Workers',
        ),
      );
    }, timeoutMs);
    const watch = (worker: ServiceWorker): void => {
      worker.addEventListener('statechange', () => {
        if (worker.state === 'activated') {
          clearTimeout(timer);
          resolve(registration);
        } else if (worker.state === 'redundant') {
          clearTimeout(timer);
          reject(
            new Error(
              'service worker became redundant before activating — its script likely failed to parse',
            ),
          );
        }
      });
    };
    const worker = registration.installing ?? registration.waiting;
    if (worker) watch(worker);
    else {
      registration.addEventListener('updatefound', () => {
        if (registration.installing) watch(registration.installing);
      });
    }
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]);
}

async function activeRegistration(
  timeoutMs = ACTIVATION_TIMEOUT_MS,
): Promise<ServiceWorkerRegistration> {
  if (mode === 'none') {
    throw new Error(
      "push is not configured — pass serviceWorkerPath to init(), or serviceWorker: 'external' " +
        'if your own service worker imports arsel-sw.js',
    );
  }
  if (mode === 'external') {
    return withTimeout(
      navigator.serviceWorker.ready,
      timeoutMs,
      `no service worker became active within ${timeoutMs}ms — with serviceWorker: 'external', ` +
        'your own worker must be registered and must importScripts arsel-sw.js',
    );
  }
  if (registrationError) throw new Error(registrationError);
  if (!managedRegistration) {
    throw new Error('service worker registration has not completed');
  }
  return waitForActive(managedRegistration, timeoutMs);
}

/**
 * Everything that can be verified *before* the permission prompt, so a broken
 * worker setup fails with a reason instead of burning the origin's one real
 * prompt on a subscription that can never settle.
 *
 * Returns an error message, or null when push can proceed.
 */
export async function preflight(
  timeoutMs = ACTIVATION_TIMEOUT_MS,
): Promise<string | null> {
  try {
    await activeRegistration(timeoutMs);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * `pushManager.subscribe()` rejects whenever the browser cannot reach its push
 * service — a firewalled network, a captive portal, private browsing, or a
 * Chromium build without push support. None of those are the caller's mistake
 * and none are feature-detectable, so they resolve to `null` like every other
 * failure here rather than escaping as an exception.
 */
async function trySubscribe(
  registration: ServiceWorkerRegistration,
  vapidPublicKey: string,
): Promise<PushSubscription | null> {
  try {
    return await registration.pushManager.subscribe({
      // Non-negotiable: the Push API only accepts a userVisibleOnly subscription
      // in Chrome, and silent push is what the restriction exists to prevent.
      userVisibleOnly: true,
      applicationServerKey: decodeBase64Url(vapidPublicKey),
    });
  } catch (error) {
    console.error(
      `[arsel] push subscribe failed: ${error instanceof Error ? error.message : error}`,
    );
    return null;
  }
}

/**
 * Subscribe this browser and register it with Arsel.
 *
 * Only ever called from a user gesture path — `subscribe()` triggers the
 * permission prompt, and a prompt fired on page load is what gets an origin
 * permanently blocked in Chrome's abusive-notification heuristics.
 *
 * `asked`: the opt-out waiting when the user was asked, which their yes takes back. A newer one counts.
 */
export async function subscribe(asked: OptOut | null = null): Promise<boolean> {
  if (!(await dropOptOut(asked?.id))) return false;
  const [clientKey, baseUrl] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
  ]);
  if (!clientKey || !baseUrl || !isSupported()) return false;

  const { body: config } = await getJson<WebPushConfig>(
    baseUrl,
    configPath(clientKey),
  );
  if (!config?.vapidPublicKey) return false;

  let registration: ServiceWorkerRegistration;
  try {
    registration = await activeRegistration();
  } catch (error) {
    console.error(`[arsel] ${error instanceof Error ? error.message : error}`);
    return false;
  }
  const subscription = await trySubscribe(registration, config.vapidPublicKey);
  if (!subscription) return false;

  await serverWait();
  const { result, body } = await registerSubscription(subscription, config.keyVersion);
  // A durable opt-out answers 200 and leaves the row REVOKED — registering does
  // not undo one, by design. Reporting that as success is how an app ends up
  // showing "notifications on" to someone who will never receive another push.
  return result === RESULT.success && body?.status !== SUBSCRIPTION_REVOKED;
}

/** Not after an opt-out made while the browser was asked. */
function registerSubscription(subscription: PushSubscription, keyVersion: number): Promise<Response<Registered>> {
  return inTurn(async () =>
    (await waitingOptOut()) ? noResponse() : registerBrowser(subscription, keyVersion));
}

export const waitingOptOut = (): Promise<OptOut | null> => get<OptOut>(KEYS.optOut);

/** Written down before anything is waited for, so closing the page does not lose it. False: the storage is full. */
export function noteOptOut(id: string): Promise<boolean> {
  return saveOptOut(id).then(() => true, () => false);
}

/** The opt-outs this page told the server about. */
export const sentOptOuts = new Set<string>();

/**
 * Durable opt-out, mirroring the Android SDK: the backend revocation is
 * non-resurrectable — a later register for this installation will not undo it.
 * Distinct from `reset()`, which never touches push.
 *
 * Tells the server about the one it has not heard of, or about `unsaved`, which could not be stored.
 */
export async function finishOptOut(unsaved?: OptOut): Promise<void> {
  const waiting = async () => unsaved ?? (await waitingOptOut());
  // Never registered: nothing to tell it.
  if (!(await waiting()) || !(await get<string>(KEYS.installationId))) return;
  if (!(await finishRebind())) return;
  if (!(await get<string>(KEYS.deviceSecret)) && !((await maySecretCome()) && (await registerDevice()))) return;
  const secret = await get<string>(KEYS.deviceSecret);
  if (!secret || (await sendBeforeNextTurn(await waiting())) !== 404) return;
  // The person can have changed while the secret was replaced.
  if (await recoverSecret(secret)) await sendBeforeNextTurn(await waiting());
}

/**
 * Not in turn, since the page may be about to close. What is asked for next still comes after it.
 * One whose person has left goes with the registration of the next one.
 */
async function sendBeforeNextTurn(wish: OptOut | null): Promise<number | null> {
  if (!wish) return null;
  if (wish.left) {
    await finishRebind();
    return null;
  }
  const sending = sendOptOut(wish);
  lastTurn = Promise.all([lastTurn, sending]).catch(() => {});
  return (await sending).code;
}

/** Whether registering again can bring a secret now, or only after the hour a new installation waits for. */
async function maySecretCome(): Promise<boolean> {
  if (Date.now() < Math.max(refusedUntilMs, noSecretUntilMs)) return false;
  const [renewing, last] = await Promise.all([get(KEYS.renewing), get<number>(KEYS.renewedAt)]);
  const sinceMs = Date.now() - (last ?? 0);
  return renewing !== null || sinceMs < 0 || sinceMs >= RENEW_INTERVAL_MS;
}

/** An opt-out counts for who made it, so it goes before this browser moves to the next person. */
async function sendOptOutOfLast(): Promise<boolean> {
  const wish = await waitingOptOut();
  if (!wish?.left) return true;
  const { result } = await sendOptOut(wish);
  if (result === RESULT.retryable) return false;
  // Refused for good, or no secret to send it with. The browser leaves that person now anyway.
  await dropOptOut(wish.id);
  return true;
}

async function sendOptOut({ id }: OptOut): Promise<Response> {
  const [clientKey, baseUrl, installationId, deviceSecret] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
    get<string>(KEYS.installationId),
    get<string>(KEYS.deviceSecret),
  ]);
  if (!clientKey || !baseUrl) return noResponse();
  if (!installationId || !deviceSecret) return { ...noResponse(), result: RESULT.permanent };

  const response = await post(
    baseUrl,
    `${subscriptionsPath(clientKey)}/unsubscribe`,
    { installationId },
    { 'X-Arsel-Device-Auth': deviceSecret },
    true,
  );
  if (response.result !== RESULT.success) return response;
  // The browser keeps its PushSubscription — the revocation is server-side, and
  // the endpoint is what a later re-subscribe reuses. Recording the status is
  // what stops `isSubscribed()` reporting this browser as reachable.
  sentOptOuts.add(id);
  await dropOptOut(id);
  await set(KEYS.subscriptionStatus, SUBSCRIPTION_REVOKED).catch(() => {}); // full storage
  return response;
}

/**
 * Re-subscribe silently when the org has rotated its VAPID keypair.
 *
 * Rotation invalidates every live subscription: the browser's endpoint was
 * issued against the old application server key, and pushes to it are refused.
 * Nothing surfaces that to the user, so without this an entire cohort goes
 * quietly unreachable and the org's reach decays with no error anywhere.
 *
 * Safe to call on every init — it is a no-op unless the version actually moved,
 * and it never prompts: permission is already granted at this point, so
 * `subscribe()` resolves without user interaction.
 */
export async function reconcile(): Promise<void> {
  // With an opt-out waiting, only the user may subscribe this browser again.
  if (mode === 'none' || (await waitingOptOut())) return;
  if (!isSupported() || Notification.permission !== 'granted') return;

  const [clientKey, baseUrl] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
  ]);
  if (!clientKey || !baseUrl) return;

  const { body: config } = await getJson<WebPushConfig>(
    baseUrl,
    configPath(clientKey),
  );
  if (!config?.vapidPublicKey) return;

  let registration: ServiceWorkerRegistration;
  try {
    registration = await activeRegistration();
  } catch {
    // Opportunistic maintenance; a broken worker surfaces on promptForPush().
    return;
  }
  const existing = await registration.pushManager.getSubscription();
  const knownVersion = await get<number>(KEYS.vapidKeyVersion);

  if (existing && knownVersion === config.keyVersion) return;

  // The old subscription must go first: `subscribe()` with a different
  // applicationServerKey throws InvalidStateError while one is still live.
  if (existing) await existing.unsubscribe().catch(() => false);

  const fresh = await trySubscribe(registration, config.vapidPublicKey);
  if (!fresh) return;
  await registerSubscription(fresh, config.keyVersion);
}

export async function isSubscribed(): Promise<boolean> {
  if (!isSupported()) return false;
  // Server-side revocation outranks the browser: the PushSubscription object
  // survives an opt-out, so asking the browser alone always answers "yes".
  if ((await get<string>(KEYS.subscriptionStatus)) === SUBSCRIPTION_REVOKED) {
    return false;
  }
  try {
    // Never `.ready` — it hangs forever when nothing is registered.
    const registration =
      mode === 'managed'
        ? managedRegistration
        : await navigator.serviceWorker.getRegistration();
    if (!registration) return false;
    return (await registration.pushManager.getSubscription()) !== null;
  } catch {
    return false;
  }
}


/**
 * Register this browser WITHOUT a push subscription.
 *
 * In-app messaging needs an `installationId` and a `deviceSecret` to
 * authenticate its bundle fetch, and needs no notification permission at all.
 * Gating that behind `promptForPush()` would restrict the whole channel to the
 * minority who accept notifications — throwing away most of its reach.
 *
 * Deliberately does NOT prompt, subscribe, or touch the service worker. The
 * refusal to prompt on load is what keeps an origin out of Chrome's abusive-
 * notification heuristics, and this path must not become a back door to it.
 *
 * In turn: `promptForPush()` racing `init()` must not post twice, which
 * would mint a second `deviceSecret` and strand the first.
 */
export async function registerDevice(): Promise<boolean> {
  // Not in turn: another tab may hold it, and init() waits for this.
  if (await get<string>(KEYS.deviceSecret)) return true;
  return inTurn(async () => {
    // Already registered by a push subscription: that path mints the same
    // identifiers, and re-posting would be a pointless second write.
    if (await get<string>(KEYS.deviceSecret)) return true;
    const { code } = await registerAgain();
    if (code === 403) {
      // The one auth failure on this surface that is not the opaque 404, and the
      // likeliest misconfiguration: an org whose allowedOrigins was never set
      // rejects every visitor, because an empty allowlist matches nothing.
      console.error(
        `[arsel] this origin is not on the organization's allowed origins list — in-app messaging is disabled`,
      );
    }
    return Boolean(await get<string>(KEYS.deviceSecret));
  });
}

let lastTurn: Promise<unknown> = Promise.resolve();

/** Registrations of this browser go out one after the other. Never call it from inside a turn. */
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(() => withLock('arsel_registration', run));
  lastTurn = turn.catch(() => {});
  return turn;
}

interface Registered {
  deviceSecret?: string;
  status?: string;
}

const BROWSER_TIMEOUT_MS = 10_000;
const IDENTITY_TIMEOUT_MS = 10_000;
const RENEW_INTERVAL_MS = 60 * 60_000;

/**
 * Registers this browser with the current anonymous id.
 *
 * `subscription`: null without one, `undefined` when there may be one that this page cannot read.
 * `refused`: a secret the server does not accept, to be replaced.
 */
async function registerBrowser(
  subscription: PushSubscription | null | undefined,
  keyVersion: number | null,
  refused?: string,
): Promise<Response<Registered>> {
  // In this order: another tab may change the person in between.
  const anon = await anonymousId();
  if (!(await sendOptOutOfLast())) return noResponse();
  let installationId = await get<string>(KEYS.installationId);
  if (!installationId) {
    installationId = crypto.randomUUID();
    await set(KEYS.installationId, installationId);
  }

  const renewing = await get<string>(KEYS.renewing);
  if (renewing) {
    // It may exist, with this browser's subscription, which the registration below takes back.
    const answer = await postRegistration(renewing, anon, null);
    // A refusal is an answer too, and must not keep this browser from registering for good.
    if (answer.result === RESULT.retryable && answer.code !== 404) return answer;
    // The first request never arrived. Used below, once the old installation has the same person.
    if (answer.body?.deviceSecret) await set(KEYS.renewingSecret, answer.body.deviceSecret);
  }
  const statusBefore = await get<string>(KEYS.subscriptionStatus);
  // Even without an answer the server may send pushes to it, and optOut() has to reach it.
  if (subscription) await set(KEYS.endpoint, subscription.toJSON().endpoint ?? null);
  const response = await postRegistration(installationId, anon, subscription);
  if (response.result !== RESULT.success) return response;

  // Issued exactly once, on the call that mints it.
  if (response.body?.deviceSecret) await setSecret(installationId, response.body.deviceSecret);
  if (subscription) {
    await set(KEYS.vapidKeyVersion, keyVersion);
    // An opt-out made meanwhile does not wait for this answer, and is newer.
    const optedOut = (await get<string>(KEYS.subscriptionStatus)) === SUBSCRIPTION_REVOKED &&
      statusBefore !== SUBSCRIPTION_REVOKED;
    if (!optedOut) await set(KEYS.subscriptionStatus, response.body?.status ?? null);
  }
  await finish(anon, subscription, refused);
  return response;
}

/** What has to follow a registration with `anon`. */
async function finish(
  anon: string,
  subscription: PushSubscription | null | undefined,
  refused?: string,
): Promise<void> {
  const changing = (await get<string>(KEYS.rebindPending)) === anon;
  const held = await get<string>(KEYS.deviceSecret);
  // A new installation has to wait for this.
  if (changing && !(await identityDelivered(anon)) && !held) return;

  // An unread subscription would stay behind on the old installation, where nobody can opt it out.
  // An opted-out browser without one keeps the installation that is opted out.
  const optedOut = !subscription && (await get<string>(KEYS.subscriptionStatus)) === SUBSCRIPTION_REVOKED;
  const renews = (!held || held === refused) && subscription !== undefined && !optedOut &&
    (refused ? !(await accepted(refused))
      : Boolean(await get(KEYS.renewingSecret)) || (await claimRenewal(RENEW_INTERVAL_MS)));
  if (renews) await renewInstallation(anon, subscription);
  else if (subscription !== undefined) await dropRenewing();
  // Only a new secret is worth waiting for the delivery.
  if (renews || !changing) await sendIdentity(renews || refused !== undefined);
  await settleRebind(anon);
}

/** Anything but another refusal: an outage must not cost the browser its installation. */
async function accepted(secret: string): Promise<boolean> {
  const [clientKey, baseUrl, installationId] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
    get<string>(KEYS.installationId),
  ]);
  const { code } = await getJson(baseUrl!, bundlePath(clientKey!, installationId!),
    { 'X-Arsel-Device-Auth': secret }, true, { cache: 'no-store' });
  return code !== 404;
}

export function bundlePath(clientKey: string, installationId: string): string {
  const key = encodeURIComponent(clientKey);
  const id = encodeURIComponent(installationId);
  return `/api/v1/orgs/${key}/in-app/bundle?installationId=${id}`;
}

/** The server gives an installation its secret once. Only a new one gets another. */
async function renewInstallation(anon: string, subscription: PushSubscription | null): Promise<void> {
  const secret = await get<string>(KEYS.renewingSecret);
  const installationId = (secret && (await get<string>(KEYS.renewing))) || crypto.randomUUID();
  await set(KEYS.renewing, installationId);
  const { result, body, code } = await postRegistration(installationId, anon, subscription);
  const issued = body?.deviceSecret ?? secret;
  if (result === RESULT.success && issued) await setInstallation(installationId, issued);
  else if (isAnswer(code)) await dropRenewing();
}

const dropRenewing = () => Promise.all([remove(KEYS.renewing), remove(KEYS.renewingSecret)]);

/** Without one, the server may or may not have done what was asked. */
const isAnswer = (code: number): boolean => code > 0 && code < 500;

async function postRegistration(
  installationId: string,
  anon: string,
  subscription: PushSubscription | null | undefined,
): Promise<Response<Registered>> {
  const [clientKey, baseUrl, endpoint] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
    get<string>(KEYS.endpoint),
  ]);
  if (!clientKey || !baseUrl || Date.now() < waitUntilMs) return noResponse();
  await set(KEYS.identityOwed, true);

  // Posted VERBATIM. Reshaping this object is exactly where an SDK drops the
  // `auth` secret, and every send then fails encryption with no obvious cause.
  const json = subscription?.toJSON();
  const response = await post<Registered>(baseUrl, subscriptionsPath(clientKey), {
    installationId,
    platform: 'web',
    endpoint: json?.endpoint,
    keys: json?.keys,
    // The same id the events API sends.
    anonymousId: anon,
    enablementStatus: enablementStatus(Boolean(json), Boolean(endpoint)),
    deviceTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    deviceLocale: navigator.language,
  });
  const waitMs = Math.max(response.retryAfterMs ?? 0, response.code >= 500 ? SERVER_ERROR_WAIT_MS : 0);
  if (waitMs) waitUntilMs = Date.now() + waitMs;
  if (isAnswer(response.code) && response.result !== RESULT.success) await remove(KEYS.identityOwed);
  return response;
}

function enablementStatus(sendsSubscription: boolean, wasSubscribed: boolean): string | undefined {
  if (sendsSubscription) return Notification.permission === 'granted' ? 'AUTHORIZED' : 'DENIED';
  // Truthful: no prompt has been shown. Reporting DENIED would mark the
  // device unreachable for push it was never asked about. A subscribed
  // browser says nothing, so that it stays reachable.
  return wasSubscribed ? undefined : 'NOT_DETERMINED';
}

/** Queues what identify() stored, if anything, and sends it. The id of the event. */
async function sendIdentity(waits = true): Promise<number | null> {
  const known = await Promise.all([externalId(), get(KEYS.email), get(KEYS.phoneNumber)]);
  const event = known.some(Boolean) ? await enqueue(EVENT_IDENTIFY, {}) : null;
  if (event !== null) await set(KEYS.reloadAfter, event);
  await remove(KEYS.identityOwed);
  if (event === null) return null;
  if (waits) await flushBriefly();
  void reloadSoon().catch(() => {});
  return event;
}

/** For a page that closed between a registration and the identity after it. */
export function sendOwedIdentity(): Promise<void> {
  return inTurn(async () => {
    // An unfinished change sends its own.
    if (!(await get(KEYS.identityOwed)) || (await get(KEYS.rebindPending))) return;
    const last = await get<number>(KEYS.reloadAfter);
    // One that still waits for the network will do.
    if (last !== null && (await isQueued(last))) await remove(KEYS.identityOwed);
    else await sendIdentity(false);
  });
}

const isQueued = async (event: number) => (await allEvents(QUEUE.events)).some((row) => row.id === event);

/** The server applies an event a moment after it accepted it. */
const RELOAD_DELAY_MS = 3_000;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let reload = (_settled: boolean): Promise<boolean> => Promise.resolve(true);

/**
 * Loads what depends on the person, true when that worked: after a late change, and, `settled`, once their
 * identity had time to arrive.
 */
export function onReload(run: (settled: boolean) => Promise<boolean>): void {
  reload = run;
}

/** Finishes a reload that is due, also one an earlier page left. */
export async function reloadSoon(): Promise<void> {
  const event = await get<number>(KEYS.reloadAfter);
  if (event === null) return;
  const delivered = !(await isQueued(event));
  reloadTimer ??= setTimeout(() => {
    reloadTimer = null;
    void (async () => {
      if (!delivered || (await get<number>(KEYS.reloadAfter)) !== event) return reloadSoon();
      if (await reload(true)) await settleReload(event);
    })().catch(() => {});
  }, RELOAD_DELAY_MS);
}

function flushBriefly(): Promise<void> {
  return withTimeout(flush(), IDENTITY_TIMEOUT_MS, 'no answer').catch(() => {});
}

/** One event per change of `anon`, however often its delivery has to be tried. */
async function identityDelivered(anon: string): Promise<boolean> {
  const sent = await get<{ anonymousId: string; event: number | null }>(KEYS.rebindIdentity);
  let event = sent?.event ?? null;
  if (sent?.anonymousId === anon) await flushBriefly();
  else {
    event = await sendIdentity();
    await set(KEYS.rebindIdentity, { anonymousId: anon, event });
  }
  return event === null || !(await isQueued(event));
}

/** `undefined` when this page cannot tell: no worker, no support, or no answer. */
async function currentSubscription(): Promise<PushSubscription | null | undefined> {
  if (!isSupported()) return undefined;
  try {
    const registration = await activeRegistration();
    return await withTimeout(
      registration.pushManager.getSubscription(),
      BROWSER_TIMEOUT_MS,
      'the browser did not answer',
    );
  } catch {
    return undefined;
  }
}

/** With the push subscription this browser already has, if any. Never prompts. */
async function registerAgain(refused?: string): Promise<Response<Registered>> {
  const [endpoint, keyVersion] = await Promise.all([
    get<string>(KEYS.endpoint),
    get<number>(KEYS.vapidKeyVersion),
  ]);
  const subscription = endpoint ? await currentSubscription() : null;
  let response = await registerBrowser(subscription, keyVersion, refused);
  // The organization may have switched web push off since.
  if (subscription && response.code === 404) response = await registerBrowser(undefined, null, refused);
  // An answer that will not change soon. The next page load asks again.
  if (response.result === RESULT.permanent || response.code === 404) {
    refusedUntilMs = Date.now() + RENEW_INTERVAL_MS;
  }
  if (response.result === RESULT.success && !(await get(KEYS.deviceSecret)) && !(await get(KEYS.renewing))) {
    noSecretUntilMs = Date.now() + RENEW_INTERVAL_MS;
  }
  return response;
}

/**
 * Registers this browser with the anonymous id it changed to, if the server has not confirmed that yet.
 * Without this, a logged-out browser keeps receiving the previous person's
 * pushes and in-app messages.
 *
 * `anew`: after a call of the site's own, which an earlier refusal does not hold back.
 * Calls made while another registration is under way share the next one.
 */
export function rebind(anew = false): Promise<void> {
  askedAnew ||= anew;
  nextRebind ??= inTurn(async () => {
    nextRebind = null;
    if (askedAnew) refusedUntilMs = 0;
    askedAnew = false;
    const anon = await get<string>(KEYS.rebindPending);
    if (!anon) {
      // Another tab finished it.
      if (failedRebinds > 0) reloadLate();
      return;
    }
    // Never registered: there is nothing to change.
    if (!(await get<string>(KEYS.installationId))) {
      await remove(KEYS.rebindPending);
      return;
    }
    if (Date.now() < refusedUntilMs) return;
    if (Date.now() < waitUntilMs) {
      if (!rebindTimer) retryRebind();
      return;
    }

    const registered = (await get<{ anonymousId: string }>(KEYS.rebindIdentity))?.anonymousId === anon;
    if (registered) {
      await finish(anon, (await get<string>(KEYS.endpoint)) ? await currentSubscription() : null);
    } else await registerAgain();

    if (!(await get<string>(KEYS.rebindPending))) {
      if (failedRebinds > 0) reloadLate();
    } else if (Date.now() >= refusedUntilMs) retryRebind();
  });
  return nextRebind;
}

let nextRebind: Promise<void> | null = null;
let askedAnew = false;

let refusedUntilMs = 0;
/** This browser is registered, and registering it again brings no secret. */
let noSecretUntilMs = 0;
/** As the server asked for, or after an error of its own, whatever sets off the next registration. */
let waitUntilMs = 0;

/** For what somebody just clicked: waits out such an error, but not a longer time the server asked for. */
export async function serverWait(): Promise<void> {
  const waitMs = waitUntilMs - Date.now();
  if (waitMs > 0 && waitMs <= SERVER_ERROR_WAIT_MS) {
    await new Promise((resolve) => setTimeout(resolve, waitMs));
  }
}
let failedRebinds = 0;
let rebindTimer: ReturnType<typeof setTimeout> | null = null;

function reloadLate(): void {
  failedRebinds = 0;
  void reload(false).catch(() => {});
}

/** A tab that stays in view gets no other sign that the server is back. */
function retryRebind(): void {
  failedRebinds += 1;
  rebindTimer ??= setTimeout(() => {
    rebindTimer = null;
    void rebind().then(finishIfRebound).catch(() => {});
  }, backoffMs(failedRebinds, Math.max(0, waitUntilMs - Date.now())));
}

/** A waiting opt-out, but not before the change of person: asking for that twice in a row helps nobody. */
async function finishIfRebound(): Promise<void> {
  if (!(await get<string>(KEYS.rebindPending))) await finishOptOut();
}

/** A change of person and an opt-out the server has not heard of. */
export const finishWhatIsLeft = (): Promise<void> => finishRebind().then(finishIfRebound);

/**
 * True once the server confirmed the last change of person, asking it now when it has not. Until then it
 * may answer with the previous person's messages.
 */
export async function finishRebind(): Promise<boolean> {
  if (!(await get<string>(KEYS.rebindPending))) return true;
  await rebind();
  return !(await get<string>(KEYS.rebindPending));
}

/** The server refused `secret`: registers again, at most once an hour. True when it is worth another try. */
export function recoverSecret(secret: string): Promise<boolean> {
  return inTurn(async () => {
    if ((await get<string>(KEYS.deviceSecret)) === secret) {
      if (Date.now() < waitUntilMs || !(await claimRenewal(RENEW_INTERVAL_MS))) return false;
      return (await registerAgain(secret)).result === RESULT.success;
    }
    const held = await get<string>(KEYS.deviceSecret);
    return held !== null;
  });
}

/** The same for a caller that does not wait: what depends on the person is loaded again when it worked. */
export function recoverLater(secret: string): void {
  void recoverSecret(secret).then((recovered) => recovered && reload(false)).catch(() => {});
}
