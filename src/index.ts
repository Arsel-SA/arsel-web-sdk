import {
  EVENT_IDENTIFY,
  RESERVED_PREFIX,
  SCREEN_EVENT,
  enqueue,
  flush,
  resetRetryPacing,
} from './events';
import * as chat from './chat';
import type { ChatState } from './chat-types';
import { mountChat } from './chat-view';
import * as inapp from './inapp';
import { render } from './inapp-view';
import type { ViewHandle } from './inapp-view';
import { hasDeviceIdentity, reportInstall } from './install';
import * as push from './push';
import * as session from './session';
import * as tabs from './tabs';
import {
  KEYS,
  QUEUE,
  anonymousId,
  countEvents,
  externalId as storedExternalId,
  get,
  given,
  noteLogin,
  repairIdentity,
  rotateAnonymousId,
  set,
} from './store';
import type {
  ArselConfig,
  ArselDiagnostics,
  ArselIdentity,
  ChatOptions,
  EventProperties,
  InAppOptions,
} from './types';
import { SDK_VERSION } from './version';

export type {
  ArselConfig,
  ArselDiagnostics,
  ArselIdentity,
  ChatOptions,
  EventProperties,
  InAppOptions,
} from './types';
export { SDK_VERSION } from './version';

let ready: Promise<void> | null = null;
let debug = false;
let configError: string | null = null;

/**
 * One call after the other: `identify()` then `track()`, neither awaited, must
 * record the event for the new person. Never wait for the network inside.
 */
let previousCall: Promise<unknown> = Promise.resolve();
function inOrder<T>(run: () => Promise<T>): Promise<T> {
  const call = previousCall.then(run);
  previousCall = call.catch(() => {});
  return call;
}

function log(message: string): void {
  if (debug) console.info(`[arsel] ${message}`);
}

const E164 = /^\+[1-9]\d{6,14}$/;
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Bounded, memory-only holding pen for `track()` calls made before `init()`.
 * Drained into the durable queue the moment init supplies config.
 */
const PRE_INIT_BUFFER_MAX = 100;
interface BufferedEvent {
  name: string;
  properties: EventProperties;
  timestampMs: number;
}
let preInitBuffer: BufferedEvent[] = [];
let preInitOverflowWarned = false;

function buffer(name: string, properties: EventProperties): void {
  if (preInitBuffer.length < PRE_INIT_BUFFER_MAX) {
    preInitBuffer.push({ name, properties, timestampMs: Date.now() });
  } else if (!preInitOverflowWarned) {
    preInitOverflowWarned = true;
    console.warn(
      `[arsel] more than ${PRE_INIT_BUFFER_MAX} events tracked before init() — dropping the rest. Call init() earlier.`,
    );
  }
}

function attachFlushTriggers(): void {
  // The service worker relays the reserved arsel_iam_sync push. Inert today —
  // nothing on the backend emits it — but wired so the day it does, an open tab
  // refreshes without waiting for its next visibility change.
  if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (event) => {
      const data = event.data as { type?: string } | undefined;
      if (data?.type === 'arsel_iam_sync') inapp.handleSyncPing();
    });
  }
  // Without these, events stranded by an offline spell or a backgrounded tab
  // wait for the next track() to happen to fire.
  if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
      void flush().catch(() => {});
      void inapp.flushBeacons().catch(() => {});
      void push.finishWhatIsLeft().catch(() => {});
      void push.reloadSoon().catch(() => {});
    });
    // visibilitychange does not fire on a real close, and unload is unreliable
    // on mobile. pagehide is the one the browser actually guarantees.
    window.addEventListener('pagehide', () => {
      inapp.cancelPending();
      void inapp.flushBeacons().catch(() => {});
    });
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        void flush().catch(() => {});
        void push.finishWhatIsLeft().catch(() => {});
        void push.reloadSoon().catch(() => {});
        // Refresh is driven by visibility and the bundle's own TTL — never a
        // timer. The endpoint is throttled per org but not per device.
        void inapp.refresh().catch(() => {});
        return;
      }
      inapp.cancelPending();
      void inapp.flushBeacons().catch(() => {});
    });
  }
}

/**
 * Start the SDK. Idempotent — a second call returns the first one's promise, so
 * a framework that mounts twice does not mint two identities.
 *
 * Deliberately does **not** request notification permission. A prompt on page
 * load is what gets an origin permanently blocked by Chrome's abusive-
 * notification heuristics; call {@link promptForPush} from a user gesture.
 */
/**
 * The same four rules the Android and iOS SDKs apply, in the same order, so a
 * misconfiguration reads identically on every platform.
 *
 * The `pub_` check is not cosmetic: it is the one that catches a secret API key
 * pasted into page-readable source, which is a credential leak rather than a
 * typo.
 */
/**
 * True once init() has been given a workable configuration. Every collecting
 * call checks it: a refused SDK that still queued events would grow IndexedDB
 * forever behind a flush that can never succeed.
 */
function started(): boolean {
  return configError === null;
}

function validateConfig(config: ArselConfig): string | null {
  if (!config.clientKey?.trim()) {
    return "clientKey is required (the org's publishable pub_… key)";
  }
  if (!config.clientKey.startsWith('pub_')) {
    return 'clientKey should be the publishable pub_… key — never a secret API key';
  }
  const localhostHttp = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/.test(
    config.baseUrl ?? '',
  );
  if (!config.baseUrl?.startsWith('https://') && !localhostHttp) {
    return 'baseUrl must be HTTPS (http is allowed for localhost only)';
  }
  try {
    new URL(config.baseUrl);
  } catch {
    return 'baseUrl is not a valid URL';
  }
  return null;
}

export function init(config: ArselConfig): Promise<void> {
  if (ready) return ready;
  ready = (async () => {
    debug = config.debug ?? false;
    // A re-init is a fresh start; a pacing gate left by the previous config
    // must not hold the new one back.
    resetRetryPacing();

    // Never throws. `init()` is routinely called un-awaited, so rejecting here
    // surfaced as an unhandled rejection the host could not catch, and an
    // analytics SDK must not take down a page over its own misconfiguration.
    // The reason is readable at any time via `diagnostics().configError`.
    configError = validateConfig(config);
    if (configError) {
      console.error(`[arsel] not started — ${configError}`);
      return;
    }

    const baseUrl = config.baseUrl.replace(/\/+$/, '');
    await Promise.all([
      set(KEYS.clientKey, config.clientKey),
      set(KEYS.baseUrl, baseUrl),
    ]);
    // Before anonymousId() mints one, or every returning browser looks new.
    const alreadyInstalled = await hasDeviceIdentity();
    // Before anything is recorded, so it all carries the same id.
    await repairIdentity();
    await anonymousId();
    await reportInstall(alreadyInstalled);

    // Anything tracked before init() moves into the durable queue, in order,
    // with its original timestamps.
    const buffered = preInitBuffer;
    preInitBuffer = [];
    for (const event of buffered) {
      await enqueue(event.name, event.properties, event.timestampMs);
    }

    await tabs.watch(personChangedElsewhere);
    push.onReload(async (settled) => {
      const [messages, thread] = await Promise.all([inapp.load(settled), chat.reload()]);
      if (openHeld && messages) await openSession(settled);
      return messages && thread;
    });
    void push.reloadSoon().catch(() => {});

    // Registration is opt-in: unconditionally registering would clobber a
    // PWA's own worker on the same scope and 404-spam events-only sites.
    if (config.serviceWorker === 'external') push.useExternal();
    else if (config.serviceWorkerPath) await push.register(config.serviceWorkerPath);

    const inAppOptions = resolveInAppOptions(config.inApp);
    session.attach(inAppOptions ? () => void openSession() : undefined);
    attachFlushTriggers();
    // A background or prerendered page has not been *seen* — the session opens
    // on the visibilitychange (or prerenderingchange → visible) that follows.
    const doc = typeof document !== 'undefined'
      ? (document as Document & { prerendering?: boolean })
      : undefined;
    const visibleNow =
      doc?.visibilityState === 'visible' && doc.prerendering !== true;
    if (visibleNow) await session.onVisible();

    // Registration is what mints the installationId and deviceSecret the bundle
    // fetch authenticates with. It shows NO permission prompt and creates no
    // push subscription — gating in-app behind promptForPush() would restrict
    // it to the minority who accept notifications.
    if (inAppOptions) {
      inapp.setRenderer(makeRenderer(inAppOptions));
      // Every call waits for init(), and a change can take long to be confirmed.
      const changing = await get<string>(KEYS.rebindPending);
      const starting = (async () => {
        if (!(await push.registerDevice())) return;
        await inapp.start(debug);
        // APP_OPEN must also fire for the direct onVisible() above, or it never
        // fires on the first page load of an already-visible page — which is
        // the majority of sessions.
        if (visibleNow) await openSession();
      })();
      if (changing) void starting.catch(() => {});
      else await starting;
    }

    // The chat widget: one small config fetch, and nothing drawn unless the
    // organization switched it on. It registers the browser only when the
    // visitor first writes, and only if in-app has not done so above.
    const chatOptions = resolveChatOptions(config.chat);
    if (chatOptions) {
      chat.setRenderer(makeChatRenderer(chatOptions));
      void chat.start(chatOptions, debug).catch((error) => {
        log(`chat failed to start: ${error instanceof Error ? error.message : ''}`);
      });
    }

    // Anything stranded by a previous page's close goes out now. Caught like
    // every other fire-and-forget call here: nothing awaits these, so a
    // rejection would reach the page as one the host cannot intercept.
    void flush().catch(() => {});
    // Silent: it only acts if the org rotated its keys, and permission is
    // already granted in that case.
    void push.finishWhatIsLeft().then(push.sendOwedIdentity).then(push.reconcile).catch(() => {});
    log(`initialized (sdk ${SDK_VERSION})`);
  })();
  return ready;
}

/**
 * Record something the user did.
 *
 * Needs no notification permission and no push subscription. An event tracked
 * before {@link identify} attaches to the anonymous identity and is merged
 * forward when the user is identified. Events tracked before {@link init} are
 * buffered (up to 100) and enqueued when init supplies the configuration.
 *
 * Names beginning `arsel.` are reserved for the SDK and ignored.
 */
export async function track(
  name: string,
  properties: EventProperties = {},
): Promise<void> {
  const trimmed = name?.trim();
  if (!trimmed) {
    log('track() called with a blank event name — ignoring');
    return;
  }
  if (trimmed.startsWith(RESERVED_PREFIX)) {
    log(`'${RESERVED_PREFIX}' is reserved for the SDK — ignoring '${trimmed}'`);
    return;
  }
  if (!ready) {
    buffer(trimmed, properties);
    return;
  }
  await ready;
  if (!started()) return;
  await inOrder(() => enqueue(trimmed, properties));
  // Post-init only. Replaying the pre-init buffer must not fire a burst of
  // in-app triggers at start-up; APP_OPEN already covers that moment.
  inapp.observe('CUSTOM_EVENT', trimmed, properties);
}

/**
 * Record a screen or page view.
 *
 * One POST, two consumers: the event reaches segments and automations exactly
 * as `track()` would, and it is the trigger source for SCREEN_VIEW in-app
 * messages. Deliberately does NOT call `track()` — that would enqueue a second
 * event and observe the trigger twice.
 */
export async function screen(
  name: string,
  properties: EventProperties = {},
): Promise<void> {
  const trimmed = name?.trim();
  if (!trimmed) {
    log('screen() called with a blank name — ignoring');
    return;
  }
  if (!ready) {
    buffer(SCREEN_EVENT, { ...properties, screen_name: trimmed });
    return;
  }
  await ready;
  if (!started()) return;
  await inOrder(() => enqueue(SCREEN_EVENT, { ...properties, screen_name: trimmed }));
  inapp.observe('SCREEN_VIEW', trimmed, properties);
}

/**
 * Hold in-app messages back, or let them through again.
 *
 * For the moments a host app knows are wrong — a checkout step, a video
 * playing full-screen. Not persisted: it describes the current page, not the
 * device.
 */
export function suppressInAppMessages(suppressed: boolean): void {
  inapp.setSuppressed(suppressed);
}

/**
 * The person using this browser, as an id you already have.
 *
 * Everything tracked beforehand under the anonymous identity is merged onto the
 * contact this resolves to. Prefer `externalId` alone: it binds a contact
 * without putting an email address into page script, and it survives the user
 * changing their address.
 */
export async function identify(identity: ArselIdentity): Promise<void> {
  await ready;
  if (!started()) return;
  let { email, phoneNumber } = identity ?? {};
  const externalId = given(identity?.externalId);

  // Rejected here rather than stored: one malformed phone number would ride
  // every subsequent event, 400 each one, and silently drop them all.
  if (email && !EMAIL_SHAPE.test(email)) {
    console.error(`[arsel] identify(): '${email}' is not a valid email address — ignored`);
    email = undefined;
  }
  if (phoneNumber && !E164.test(phoneNumber)) {
    console.error(
      `[arsel] identify(): '${phoneNumber}' is not E.164 (e.g. +966501234567) — ignored`,
    );
    phoneNumber = undefined;
  }

  if (!externalId && !email && !phoneNumber) {
    log('identify() needs at least one of externalId, email or phoneNumber');
    return;
  }
  let changed = false;
  await inOrder(async () => {
    // Somebody else, without a logout in between: the same as a logout first.
    const previous = await storedExternalId();
    changed = Boolean(externalId && previous && previous !== externalId);
    if (changed) {
      await forgetPerson({
        [KEYS.externalId]: externalId,
        [KEYS.email]: email,
        [KEYS.phoneNumber]: phoneNumber,
      });
    } else {
      if (!previous) await noteLogin();
      if (externalId) await set(KEYS.externalId, externalId);
      if (email) await set(KEYS.email, email);
      if (phoneNumber) await set(KEYS.phoneNumber, phoneNumber);
    }

    // Sent immediately rather than waiting for the next track(): the merge is
    // what the caller asked for, and deferring it leaves the two contacts split
    // until something unrelated happens to fire.
    const event = await enqueue(EVENT_IDENTIFY, {});
    if (externalId && previous !== externalId) await set(KEYS.reloadAfter, event);
    // The cached bundle was resolved for whoever this browser was a moment ago.
    await inapp.clearAudience();
  });
  void push.reloadSoon().catch(() => {});
  await push.rebind(true).catch(() => {});
  if (changed) void chat.resume().catch(() => {});
  await inapp.load();
}

/**
 * Logout. Rotates the anonymous identity so the next person on this browser
 * does not inherit the previous one's history, and forgets the identifiers.
 *
 * Deliberately does **not** unsubscribe from push: the backend's opt-out is
 * durable and non-resurrectable, so a logout that called it would permanently
 * kill push on a shared machine for everyone who used it afterwards. That
 * opt-out exists as {@link optOut}, for the user who asks to stop receiving
 * notifications.
 */
export async function reset(): Promise<void> {
  await ready;
  if (!started()) return;
  await inOrder(() => forgetPerson());
  // Before the messages are fetched, so they are those of the new anonymous contact.
  await push.rebind(true).catch(() => {});
  await inapp.load();
  log('identity reset');
}

let openHeld = false;
/** How often this page changed the person. */
let changesHere = 0;

/** Shows an app-open message, once those of the person are here: `settled`, or nothing is left to wait for. */
async function openSession(settled = false): Promise<void> {
  const waits = settled ? [] : await Promise.all([get(KEYS.rebindPending), get(KEYS.reloadAfter)]);
  openHeld = !inapp.snapshot().bundleVersion || waits.some((due) => due !== null);
  if (!openHeld && document.visibilityState === 'visible') inapp.onSessionOpen();
}

/** Everything about the person that is stored or shown here, for `next`. No network, so nothing of it outlives this. */
async function forgetPerson(next?: Record<string, string | undefined>): Promise<void> {
  await inapp.dropBeacons();
  tabs.announce(await rotateAnonymousId(next));
  changesHere += 1;
  await clearShown();
}

/** Another tab logged out or signed somebody else in. */
async function personChangedElsewhere(): Promise<void> {
  await clearShown();
  if (typeof document === 'undefined') return;
  if (document.visibilityState !== 'visible') {
    // Asks when it is looked at. In-app messages do so anyway.
    document.addEventListener('visibilitychange', resumeChat, { once: true });
    return;
  }
  resumeChat();
  await inapp.load();
}

const resumeChat = (): void => void chat.resume().catch(() => {});

/** What this tab holds and shows of the last person. */
async function clearShown(): Promise<void> {
  inapp.cancelPending();
  shown?.close('expired');
  shown = null;
  inapp.releaseActive();
  await inapp.clearAudience();
  // The next person on this browser must not see the previous one's thread.
  await chat.onReset();
}

/**
 * Durable push opt-out for this browser — "stop sending me notifications", not
 * logout. The revocation is server-side and non-resurrectable: a later
 * registration of the same installation does not undo it. Re-opt-in is an
 * explicit, separate act on the backend.
 *
 * Returns false when this browser is not registered yet or the request failed.
 * The opt-out is then kept and sent later, unless {@link promptForPush} is
 * accepted first. After a logout it is dropped if the server refuses it or the
 * device secret is lost.
 */
export async function optOut(): Promise<boolean> {
  const call = optOutOnce();
  newestOptOut = call;
  const { sent, person } = await call;
  if (sent || newestOptOut === call) return sent;
  // A newer call of the same person took its place.
  const newer = await newestOptOut;
  return newer.person === person && newer.sent;
}

let newestOptOut: ReturnType<typeof optOutOnce> | null = null;

async function optOutOnce(): Promise<{ sent: boolean; person: string | null }> {
  if (!started()) return { sent: false, person: null };
  // Before init() is waited for: the page may close first. Not awaited, so what is called next stays behind it.
  const id = crypto.randomUUID();
  const changesBefore = changesHere;
  const noted = push.noteOptOut(id);
  await ready;
  if (!started()) return { sent: false, person: null };
  const person = await inOrder(async () => {
    // Again only after a reset() called before it, when it is the next person's. Another tab may have sent it
    // or taken it back by now. One that cannot be stored has to go before the person can change.
    if (!(await noted) || changesBefore !== changesHere) {
      if (!(await push.noteOptOut(id))) await push.finishOptOut({ id });
    }
    return anonymousId();
  });
  await push.finishOptOut();
  const sent = push.sentOptOuts.has(id);
  log(sent ? 'push opt-out recorded' : 'push opt-out not sent yet');
  return { sent, person };
}

/**
 * Ask for notification permission and subscribe. **Call this from a click**, not
 * on page load.
 *
 * Returns false when the user declines, the browser has no support, or the org
 * does not have the web channel switched on, or while an {@link optOut} stands. Declining
 * is a normal outcome, not an error: the contact and its events exist either way.
 */
export async function promptForPush(): Promise<boolean> {
  const asked = await push.waitingOptOut();
  await ready;
  if (!started()) return false;
  if (!push.isSupported()) return false;
  // Verified BEFORE prompting: a broken worker setup would otherwise burn the
  // origin's one real permission prompt on a subscription that can never settle.
  const problem = await push.preflight();
  if (problem) {
    console.error(`[arsel] promptForPush(): ${problem}`);
    return false;
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    log(`notification permission: ${permission}`);
    return false;
  }
  return push.subscribe(asked);
}

/**
 * Opens the chat window, for a site's own "Contact us" button. Does nothing
 * when the organization shows no widget on this page.
 */
export async function openChat(): Promise<void> {
  await ready;
  if (!started()) return;
  await chat.open();
}

export async function closeChat(): Promise<void> {
  await ready;
  if (!started()) return;
  chat.close();
}

/** The identity events carry before login. Changed by {@link reset} and by a change of person. */
export async function getAnonymousId(): Promise<string> {
  await ready;
  return inOrder(anonymousId);
}

/** A snapshot safe to paste into a support ticket — no secrets in it. */
export async function diagnostics(): Promise<ArselDiagnostics> {
  const [
    anon,
    externalId,
    email,
    phoneNumber,
    installationId,
    deviceSecret,
    keyVersion,
    pendingEvents,
    subscribed,
    subscriptionStatus,
    lastResponseCode,
    lastResponsePath,
    lastResponseAtMs,
  ] = await Promise.all([
    get<string>(KEYS.anonymousId),
    storedExternalId(),
    get<string>(KEYS.email),
    get<string>(KEYS.phoneNumber),
    get<string>(KEYS.installationId),
    get<string>(KEYS.deviceSecret),
    get<number>(KEYS.vapidKeyVersion),
    countEvents(QUEUE.events),
    push.isSubscribed(),
    get<string>(KEYS.subscriptionStatus),
    get<number>(KEYS.lastResponseCode),
    get<string>(KEYS.lastResponsePath),
    get<number>(KEYS.lastResponseAtMs),
  ]);

  const inApp = inapp.snapshot();
  const pendingInAppBeacons = await inapp.pendingBeaconCount().catch(() => 0);

  return {
    sdkVersion: SDK_VERSION,
    initialized: ready !== null && configError === null,
    configError,
    inAppMessages: inApp.messages,
    inAppBundleVersion: inApp.bundleVersion,
    inAppFetchedAtMs: inApp.fetchedAtMs,
    pendingInAppBeacons,
    anonymousId: anon,
    hasAssertedIdentity: Boolean(externalId || email || phoneNumber),
    installationId,
    hasDeviceSecret: Boolean(deviceSecret),
    pendingEvents,
    permission: push.isSupported() ? Notification.permission : 'unsupported',
    isSubscribed: subscribed,
    subscriptionStatus,
    vapidKeyVersion: keyVersion,
    lastResponseCode,
    lastResponsePath,
    lastResponseAtMs,
  };
}

/** Deliver anything queued now, rather than on the next natural drain. */
export async function flushNow(): Promise<void> {
  await ready;
  if (!started()) return;
  await flush();
}

export const Arsel = {
  init,
  track,
  screen,
  suppressInAppMessages,
  identify,
  reset,
  optOut,
  promptForPush,
  openChat,
  closeChat,
  getAnonymousId,
  diagnostics,
  flushNow,
  SDK_VERSION,
};

export default Arsel;


/** `undefined` when in-app is switched off; a fully-resolved config otherwise. */
function resolveInAppOptions(
  value: ArselConfig['inApp'],
): Required<InAppOptions> | undefined {
  if (value === false) return undefined;
  const provided = typeof value === 'object' && value !== null ? value : {};
  return {
    zIndex: provided.zIndex ?? DEFAULT_IN_APP_Z_INDEX,
    closeLabel: provided.closeLabel ?? 'Close',
  };
}

/** The message on screen, or the last one that was. */
let shown: ViewHandle | null = null;

/**
 * Bridges the rule engine to the DOM layer.
 *
 * The engine holds the `active` slot from schedule time and only releases it
 * here, on close — so a second trigger during a delay window, or while a
 * message is on screen, can never start a competing one.
 */
function makeRenderer(
  options: Required<InAppOptions>,
): (message: inapp.InAppMessage) => void {
  return (message) => {
    const eventName = inapp.triggerEventName();
    try {
      shown = render(message, options, {
        onImpression: () => void inapp.recordImpression(message, eventName),
        onButton: (button) => {
          void inapp.recordClick(message, button.buttonId);
          if (button.action === 'CUSTOM_EVENT' && button.value) {
            void track(button.value);
          }
        },
        onSubmit: (submission) => {
          void inapp.recordSubmit(message, submission);
        },
        // A custom-HTML message asking to record an event of its own. It goes
        // through the same `track()` the host page uses, so it is subject to
        // the same opt-out and the same queue — a sandboxed frame gets no
        // shortcut into the pipeline.
        onCustomEvent: (name, properties) => {
          void track(name, properties);
        },
        onDismiss: (visibleSeconds) => {
          void inapp.recordDismiss(message, visibleSeconds);
          inapp.releaseActive();
        },
      });
    } catch (error) {
      log(`in-app render failed: ${error instanceof Error ? error.message : ''}`);
      inapp.releaseActive();
    }
  };
}

/** Below the maximum, so a host site's own top-most modal still wins. */
const DEFAULT_IN_APP_Z_INDEX = 2_147_483_000;
/** Below the in-app layer, so a campaign's message still shows over an open chat. */
const DEFAULT_CHAT_Z_INDEX = 2_147_482_000;

/** `undefined` when the chat is switched off for this page; a fully-resolved config otherwise. */
function resolveChatOptions(
  value: ArselConfig['chat'],
): Required<ChatOptions> | undefined {
  if (value === false) return undefined;
  const provided = typeof value === 'object' && value !== null ? value : {};
  return { zIndex: provided.zIndex ?? DEFAULT_CHAT_Z_INDEX };
}

/**
 * Mounts the widget the first time the engine has a config, on a page with
 * a body to mount into; later states reach the view through its own
 * subscription.
 */
function makeChatRenderer(
  options: Required<ChatOptions>,
): (state: ChatState) => void {
  let mounted = false;
  return (state) => {
    if (mounted || !state.config) return;
    if (typeof document === 'undefined' || !document.body) return;
    mounted = true;
    try {
      mountChat(state, options.zIndex);
    } catch (error) {
      mounted = false;
      log(`chat render failed: ${error instanceof Error ? error.message : ''}`);
    }
  };
}
