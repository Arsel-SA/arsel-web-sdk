import { withLock } from './lock';
import { KEYS, anonymousId, get, remove, set, setInstallation, setSecret, setWithPerson, settleRebind, update } from './store';
import { backoffMs } from './retry';
import { RESULT, getJson, post } from './transport';
import type { Result } from './transport';
import type { WebPushConfig } from './types';

/** `contact_push_subscriptions.status` for a device the backend will not send to. */
const SUBSCRIPTION_REVOKED = 'REVOKED';

/**
 * Whatever tells the server who this browser belongs to, or whether it may be sent to, one after the
 * other and in one tab at a time. Two at once, and an answer for the last person can land after the
 * logout. Each reads the person when its turn comes, so the last one sent is the last one named.
 *
 * Everything awaited in a turn has a time limit, or one of them would stop the rest, and so has the
 * wait for the other tabs. When that runs out two tabs may send at once; {@link settled} then puts a
 * logout right that was overtaken. A turn must not wait for another.
 */
function inTurn<T>(run: () => Promise<T>): Promise<T> {
  const turn = lastTurn.then(() => withLock('arsel_device', run));
  lastTurn = turn.catch(() => {});
  return turn;
}

let lastTurn: Promise<unknown> = Promise.resolve();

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
/** What the browser itself may take to answer, its push service included. */
const BROWSER_TIMEOUT_MS = 30_000;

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
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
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
    const subscribing = registration.pushManager.subscribe({
      // Non-negotiable: the Push API only accepts a userVisibleOnly subscription
      // in Chrome, and silent push is what the restriction exists to prevent.
      userVisibleOnly: true,
      applicationServerKey: decodeBase64Url(vapidPublicKey),
    });
    return await withTimeout(subscribing, BROWSER_TIMEOUT_MS, 'the browser did not answer');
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
 * `asked`: {@link lastOptOut} when the user asked for it. An opt-out made since, in any tab, is the
 * later word. One from before that never reached the server is taken back.
 */
export async function subscribe(asked?: string | null): Promise<boolean> {
  const before = asked === undefined ? await lastOptOut() : asked;
  return inTurn(async () => {
    const wish = await update<OptOut>(KEYS.optOut, (last) =>
      last && last.id === before && last.state !== 'sent' ? { ...last, state: 'withdrawn' } : last);
    return (wish?.id ?? null) === before && runSubscribe();
  });
}

interface OptOut {
  id: string;
  /** Anonymous id of who asked. An opt-out changes the contact this browser is on when it arrives. */
  person: string;
  /**
   * - `pending`: the server still has to hear of it.
   * - `held`: nothing was registered, so there is nothing to tell it. Nothing may subscribe this
   *   browser on its own.
   * - `withdrawn`: the user asked for push afterwards.
   */
  state: 'pending' | 'held' | 'sent' | 'withdrawn';
}

/** The opt-out the server still has to hear of, and whether its person has left since. */
async function waitingOptOut(): Promise<(OptOut & { leftSince: boolean }) | null> {
  const wish = await get<OptOut>(KEYS.optOut);
  return wish?.state === 'pending' ? { ...wish, leftSince: wish.person !== (await anonymousId()) } : null;
}

export const lastOptOut = async (): Promise<string | null> => (await get<OptOut>(KEYS.optOut))?.id ?? null;

async function runSubscribe(): Promise<boolean> {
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

  return sendSubscription(subscription, config.keyVersion, await anonymousId());
}

async function sendSubscription(
  subscription: PushSubscription,
  keyVersion: number,
  anon: string | undefined,
): Promise<boolean> {
  const [clientKey, baseUrl] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
  ]);
  if (!clientKey || !baseUrl) return false;

  let installationId = await get<string>(KEYS.installationId);
  if (!installationId) {
    installationId = crypto.randomUUID();
    await set(KEYS.installationId, installationId);
  }

  // Before it is sent: when the answer is lost, this is what says that the server may be sending here.
  const json = subscription.toJSON();
  await set(KEYS.endpoint, json.endpoint ?? null);
  const statusBefore = await get<string>(KEYS.subscriptionStatus);

  // Posted VERBATIM. Reshaping this object is exactly where an SDK drops the
  // `auth` secret, and every send then fails encryption with no obvious cause.
  const response = await post<{ deviceSecret?: string; status?: string }>(
    baseUrl,
    subscriptionsPath(clientKey),
    {
      installationId,
      platform: 'web',
      endpoint: json.endpoint,
      keys: json.keys,
      // The same id the events API sends — it is what binds this subscription
      // to the contact the browser's events resolve to.
      anonymousId: anon,
      enablementStatus:
        Notification.permission === 'granted' ? 'AUTHORIZED' : 'DENIED',
      deviceTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      deviceLocale: navigator.language,
    },
  );

  if (!(await settled(anon, response.result))) return false;

  if (response.body?.deviceSecret) {
    await setSecret(installationId, response.body.deviceSecret);
  } else if (!(await get<string>(KEYS.deviceSecret))) {
    await renewInstallation(clientKey, baseUrl, anon, subscription);
  }
  await set(KEYS.vapidKeyVersion, keyVersion);

  // A durable opt-out answers 200 and leaves the row REVOKED — registering does
  // not undo one, by design. Reporting that as success is how an app ends up
  // showing "notifications on" to someone who will never receive another push.
  // An opt-out does not wait for this answer, and one made meanwhile is newer than it.
  const status = await update<string>(KEYS.subscriptionStatus, (now) =>
    now === SUBSCRIPTION_REVOKED && statusBefore !== SUBSCRIPTION_REVOKED ? now : (response.body?.status ?? null));
  return status !== SUBSCRIPTION_REVOKED;
}

/** The user said no. Written down before anything is waited for, so closing the page does not lose it. */
export function noteOptOut(): Promise<unknown> {
  return setWithPerson(KEYS.optOut, (person): OptOut => ({ id: crypto.randomUUID(), person, state: 'pending' }));
}

/**
 * Durable opt-out, mirroring the Android SDK: the backend revocation is
 * non-resurrectable — a later register for this installation will not undo it.
 * Distinct from `reset()`, which never touches push.
 */
export async function optOut(): Promise<boolean> {
  await noteOptOut();
  return finishOptOut();
}

/**
 * Tells the server about an opt-out it has not heard of. True once it knows.
 *
 * Without a logout to finish, it does not wait for what is on its way: a registration that lands later
 * does not undo a revocation, and the page may be about to close.
 */
export async function finishOptOut(): Promise<boolean> {
  const wish = await waitingOptOut();
  if (wish && (await get<string>(KEYS.deviceSecret)) && !(await get<string>(KEYS.rebindPending))) {
    const sending = sendOptOut(wish);
    // What is asked for next still comes after it.
    lastTurn = Promise.all([lastTurn, sending]).catch(() => {});
    return sending;
  }
  if (wish) await inTurn(optOutInTurn);
  return (await get<OptOut>(KEYS.optOut))?.state === 'sent';
}

/** Before a logout that came after it, and after one that came before it. */
async function optOutInTurn(): Promise<void> {
  const wish = await waitingOptOut();
  if (!wish) return;
  const ready = async () =>
    (await get<string>(KEYS.deviceSecret)) && (wish.leftSince || !(await get<string>(KEYS.rebindPending)));
  if (!(await ready())) {
    const [secret, endpoint] = await Promise.all([get<string>(KEYS.deviceSecret), get<string>(KEYS.endpoint)]);
    // Without a secret but subscribed, the server goes on sending until it hears this with a new one. A
    // page that cannot get one must not hold a logout back.
    if (!secret && (!endpoint || (wish.leftSince && (await currentSubscription()) === undefined))) {
      await settleOptOut(wish.id, 'held');
      return;
    }
    await registerAgain(wish.leftSince ? undefined : wish.person);
  }
  if (await ready()) await sendOptOut(wish);
}

async function sendOptOut({ id, leftSince }: { id: string; leftSince: boolean }): Promise<boolean> {
  const [clientKey, baseUrl, installationId, deviceSecret] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
    get<string>(KEYS.installationId),
    get<string>(KEYS.deviceSecret),
  ]);
  if (!clientKey || !baseUrl || !installationId || !deviceSecret) return false;

  const response = await post(
    baseUrl,
    `${subscriptionsPath(clientKey)}/unsubscribe`,
    { installationId },
    { 'X-Arsel-Device-Auth': deviceSecret },
    true,
  );
  if (response.result !== RESULT.success) {
    // Refused for good: tried again after the logout, it would count for the next person.
    if (leftSince && response.result !== RESULT.retryable) await settleOptOut(id, 'held');
    return false;
  }
  // The browser keeps its PushSubscription — the revocation is server-side, and
  // the endpoint is what a later re-subscribe reuses. Recording the status is
  // what stops `isSubscribed()` reporting this browser as reachable.
  await set(KEYS.subscriptionStatus, SUBSCRIPTION_REVOKED);
  await settleOptOut(id, 'sent');
  return true;
}

/** Not when the user said something else since. */
function settleOptOut(id: string, state: OptOut['state']): Promise<unknown> {
  return update<OptOut>(KEYS.optOut, (last) => (last?.id === id ? { ...last, state } : last));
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
export function reconcile(): Promise<void> {
  return inTurn(runReconcile);
}

async function runReconcile(): Promise<void> {
  if (mode === 'none') return;
  if (!isSupported() || Notification.permission !== 'granted') return;

  const [clientKey, baseUrl] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
  ]);
  if (!clientKey || !baseUrl) return;
  // The server does not know of this opt-out, so nothing may subscribe this browser but the user.
  const optedOut = (await get<OptOut>(KEYS.optOut))?.state;
  if (optedOut === 'pending' || optedOut === 'held') return;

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
  const existing = await readSubscription(registration);
  const knownVersion = await get<number>(KEYS.vapidKeyVersion);

  if (existing && knownVersion === config.keyVersion) return;

  // The old subscription must go first: `subscribe()` with a different
  // applicationServerKey throws InvalidStateError while one is still live.
  if (existing) {
    await withTimeout(existing.unsubscribe(), BROWSER_TIMEOUT_MS, 'the browser did not answer').catch(() => false);
  }

  const fresh = await trySubscribe(registration, config.vapidPublicKey);
  if (!fresh) return;
  await sendSubscription(fresh, config.keyVersion, await anonymousId());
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
 * Asks for the secret again when its turn comes: `promptForPush()` racing `init()` must not post twice,
 * which would mint a second `deviceSecret` and strand the first.
 */
export async function registerDevice(): Promise<boolean> {
  const registered = async () => Boolean(await get<string>(KEYS.deviceSecret));
  if (await registered()) return true;
  // An opt-out from before a logout goes before this browser moves to the next person.
  if (!(await finishRebind())) return false;
  return inTurn(async () => (await registered()) || registerWithoutPush(await anonymousId()));
}

async function registerWithoutPush(anon: string | undefined): Promise<boolean> {
  const [clientKey, baseUrl, subscribed] = await Promise.all([
    get<string>(KEYS.clientKey),
    get<string>(KEYS.baseUrl),
    get<string>(KEYS.endpoint),
  ]);
  if (!clientKey || !baseUrl) return false;

  let installationId = await get<string>(KEYS.installationId);
  if (!installationId) {
    installationId = crypto.randomUUID();
    await set(KEYS.installationId, installationId);
  }

  // Subscribed, but this page has no worker to read it from, or the organization switched web push
  // off since: move the browser and say nothing about its permission.
  const response = await postInAppOnly(clientKey, baseUrl, installationId, anon,
    subscribed ? { enablementStatus: undefined } : {});

  if (response.code === 403) {
    // The one auth failure on this surface that is not the opaque 404, and the
    // likeliest misconfiguration: an org whose allowedOrigins was never set
    // rejects every visitor, because an empty allowlist matches nothing.
    console.error(
      `[arsel] this origin is not on the organization's allowed origins list — in-app messaging is disabled`,
    );
    return false;
  }
  if (!(await settled(anon, response.result))) return false;

  if (response.body?.deviceSecret) {
    await setSecret(installationId, response.body.deviceSecret);
    return true;
  }
  if (await get<string>(KEYS.deviceSecret)) return true;
  const subscription = subscribed ? await currentSubscription() : null;
  // A new installation would leave the one that gets the pushes behind, with no way to opt it out. A
  // page that can read the subscription moves it.
  if (subscription === undefined) return false;
  return renewInstallation(clientKey, baseUrl, anon, subscription);
}

/** After every registration. True when it reached the server. */
async function settled(anon: string | undefined, result: Result): Promise<boolean> {
  const reached = result === RESULT.success;
  // Without an id it moved nobody, so it neither finishes a logout nor was overtaken by one.
  if (anon === undefined) return reached;
  // Not awaited: a turn must not wait for another.
  if (await settleRebind(anon, reached)) void rebind().catch(() => {});
  return reached;
}

/**
 * The server issues the secret once, on the call that creates the installation. When that answer was
 * lost, only a new installation gets another one.
 *
 * Called after the old installation registered under the same `anon`, never instead of it:
 * the server puts a new installation on the contact that already holds its push endpoint, so without
 * that step a logged-out browser would return to the previous person.
 */
async function renewInstallation(
  clientKey: string,
  baseUrl: string,
  anon: string | undefined,
  subscription: PushSubscription | null,
): Promise<boolean> {
  const installationId = crypto.randomUUID();
  const json = subscription?.toJSON();
  const response = await postInAppOnly(clientKey, baseUrl, installationId, anon, json && {
    endpoint: json.endpoint,
    keys: json.keys,
    enablementStatus: Notification.permission === 'granted' ? 'AUTHORIZED' : 'DENIED',
  });
  await settled(anon, response.result);
  if (response.result !== RESULT.success || !response.body?.deviceSecret) return false;
  await setInstallation(installationId, response.body.deviceSecret);
  return true;
}

function postInAppOnly(
  clientKey: string,
  baseUrl: string,
  installationId: string,
  anon: string | undefined,
  overrides: Record<string, unknown> = {},
) {
  return post<{ deviceSecret?: string }>(baseUrl, subscriptionsPath(clientKey), {
    installationId,
    platform: 'web',
    anonymousId: anon,
    // Truthful: no prompt has been shown. Reporting DENIED would mark the
    // device unreachable for push it was never asked about.
    enablementStatus: 'NOT_DETERMINED',
    deviceTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    deviceLocale: navigator.language,
    ...overrides,
  });
}

/** `undefined` when this page cannot tell: no worker, no support, or no answer. */
async function currentSubscription(): Promise<PushSubscription | null | undefined> {
  if (!isSupported()) return undefined;
  try {
    const registration = await activeRegistration();
    return await readSubscription(registration);
  } catch {
    return undefined;
  }
}

function readSubscription(registration: ServiceWorkerRegistration): Promise<PushSubscription | null> {
  return withTimeout(
    registration.pushManager.getSubscription(),
    BROWSER_TIMEOUT_MS,
    'the browser did not answer',
  );
}

/**
 * Re-register under the anonymous id `reset()` just rotated. Registration is the
 * only call that carries it, and it is what binds this browser to a contact —
 * without this, a logged-out browser keeps receiving the previous person's
 * pushes and in-app messages.
 */
export function rebind(): Promise<void> {
  return inTurn(async () => {
    // Never registered: nothing is bound to anyone yet.
    if (!(await get<string>(KEYS.installationId))) await remove(KEYS.rebindPending);
    // One turn covers every logout made before it.
    if (!(await get<string>(KEYS.rebindPending))) return;
    // An opt-out from before the logout goes first, and the logout waits for it.
    if ((await waitingOptOut())?.leftSince) await optOutInTurn();
    if (!(await waitingOptOut())?.leftSince) await registerAgain(await anonymousId());
    if (await get<string>(KEYS.rebindPending)) retryRebind();
    else failedRebinds = 0;
  });
}

let failedRebinds = 0;
let rebindTimer: ReturnType<typeof setTimeout> | null = null;
let whenMoved = (): void => {};

/** Called when a logout got through that had to be sent again. */
export function onLateRebind(run: () => void): void {
  whenMoved = run;
}

/** A tab that stays in view gets no other sign that the server is back. One timer, however many fail. */
function retryRebind(): void {
  rebindTimer ??= setTimeout(() => {
    rebindTimer = null;
    void finishRebind().then((moved) => moved && whenMoved()).catch(() => {});
  }, backoffMs((failedRebinds += 1), null));
}

/**
 * For `anon`, and with a new secret when this browser has none. Without an id the server leaves the
 * browser on the contact it is on.
 */
async function registerAgain(anon: string | undefined): Promise<void> {
  const [endpoint, keyVersion] = await Promise.all([
    get<string>(KEYS.endpoint),
    get<number>(KEYS.vapidKeyVersion),
  ]);
  // A push-subscribed browser re-sends its real subscription: the in-app-only
  // body reports NOT_DETERMINED, which would mark a granted device unreachable.
  const subscription = endpoint ? await currentSubscription() : null;
  if (subscription && keyVersion != null) {
    await sendSubscription(subscription, keyVersion, anon);
    if ((await get<string>(KEYS.rebindPending)) !== anon && (await get<string>(KEYS.deviceSecret))) return;
  }
  await registerWithoutPush(anon);
}

/**
 * True once the server knows about the last logout, finishing it now when it does not. Until then it
 * still answers this browser with the previous person's messages, so nothing may be asked for.
 */
export async function finishRebind(): Promise<boolean> {
  if (!(await get<string>(KEYS.rebindPending))) return true;
  await rebind();
  return !(await get<string>(KEYS.rebindPending));
}
