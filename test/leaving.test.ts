import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Locks } from './locks';

/** What is asked for just before a page goes away, and what never gets an answer. */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';
const never = () => new Promise<Response>(() => {});
const json = (status: number, value: unknown = {}) => new Response(JSON.stringify(value), { status });

type Sdk = typeof import('../src/index');
type Answer = (path: string, body: Record<string, unknown>) => Response | Promise<Response>;
let store: typeof import('../src/store');
let locks: Locks;
let calls: { path: string; body: Record<string, unknown> }[];
let respond: Answer;
let subscribed: boolean;
let unsubscribed: number;

const sentTo = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix));

/** A tab, or the same one after a reload. What an earlier one left running keeps its own answers. */
async function page(options: Record<string, unknown> = {}) {
  vi.resetModules();
  const sdk = await import('../src/index');
  const ready = sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false, serviceWorkerPath: '/sw.js', ...options });
  return { sdk, ready, push: await import('../src/push'), events: await import('../src/events') };
}

beforeEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
  calls = [];
  subscribed = true;
  unsubscribed = 0;
  locks = new Locks();
  respond = (path) => (path.endsWith('/config') ? json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 }) : json(200, { status: 'ACTIVE' }));
  const subscription = { toJSON: () => ({ endpoint: 'https://push.test/1', keys: {} }), unsubscribe: async () => Boolean((unsubscribed += 1)) };
  const pushManager = {
    getSubscription: async () => (subscribed ? subscription : null),
    subscribe: async () => ((subscribed = true), subscription),
  };
  vi.stubGlobal('navigator', {
    language: 'en',
    locks: locks.tab(),
    serviceWorker: { addEventListener: () => {}, register: async () => ({ active: {}, pushManager }) },
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted', requestPermission: async () => 'granted' });
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = url.slice(BASE_URL.length);
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ path, body });
    return respond(path, body);
  });
  store = await import('../src/store');
  for (const key of Object.values(store.KEYS)) await store.remove(key);
  for (const row of await store.allEvents(store.QUEUE.events)) await store.removeEvent(store.QUEUE.events, row.id!);
  await store.set(store.KEYS.identityRepaired, true);
  await store.set(store.KEYS.anonymousId, 'of-a');
  await store.set(store.KEYS.installationId, 'inst');
  await store.set(store.KEYS.deviceSecret, 'secret');
  await store.set(store.KEYS.endpoint, 'https://push.test/1');
  await store.set(store.KEYS.vapidKeyVersion, 1);
});

describe('optOut()', () => {
  it('goes out at once, while the page-load request is still waiting', async () => {
    respond = (path) => (path.endsWith('/config') ? never() : json(200));
    const { sdk } = await page();
    await vi.waitFor(() => expect(sentTo('/config')).toHaveLength(1));

    expect(await sdk.optOut()).toBe(true);
    expect(sentTo('/unsubscribe')).toHaveLength(1);
  });

  it('made on a page that closes first, is finished by the next one', async () => {
    respond = never;
    await store.remove(store.KEYS.deviceSecret); // so it has to wait for a registration
    const { sdk } = await page({ inApp: true });
    void sdk.optOut(); // init() itself still waits for the server
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    locks = new Locks();
    vi.stubGlobal('navigator', { ...navigator, locks: locks.tab() });
    calls = [];
    respond = (path) => json(200, path.endsWith(REGISTER) ? { status: 'ACTIVE', deviceSecret: 'new' } : {});

    await page();

    await vi.waitFor(() => expect(sentTo('/unsubscribe')).toHaveLength(1));
  });

  it('made offline, is sent when the network is back, once', async () => {
    const window = new EventTarget();
    vi.stubGlobal('window', window);
    const { sdk, ready } = await page();
    await ready;
    respond = () => Promise.reject(new TypeError('offline'));
    expect(await sdk.optOut()).toBe(false);
    calls = [];
    respond = () => json(200);

    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(sentTo('/unsubscribe')).toHaveLength(1));
    await vi.waitFor(async () => expect(await store.get(store.KEYS.optOut)).toBeNull());
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(sentTo('/unsubscribe')).toHaveLength(1);
  });

  it('made offline, then a yes to push: it is not sent any more', async () => {
    const { sdk, ready } = await page();
    await ready;
    const online = respond;
    respond = () => Promise.reject(new TypeError('offline'));
    await sdk.optOut();
    respond = online;

    expect(await sdk.promptForPush()).toBe(true);
    calls = [];
    const next = await page();
    await next.ready;
    await vi.waitFor(() => expect(sentTo('/config')).toHaveLength(1));

    expect(sentTo('/unsubscribe')).toHaveLength(0);
  });

  it('in another tab, while the permission prompt is open here, is the later word', async () => {
    const other = await page();
    await other.ready;
    const { sdk, ready } = await page();
    await ready;
    let allow = (_: string): void => {};
    Notification.requestPermission = () => new Promise<never>((resolve) => (allow = resolve as never));
    const asking = sdk.promptForPush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const online = respond;
    respond = (path, body) => (path.endsWith(REGISTER) ? json(200, { status: 'REVOKED' }) : online(path, body));
    expect(await other.sdk.optOut()).toBe(true);
    allow('granted');

    expect(await asking).toBe(false);
  });

  it('with the secret lost, on a page that cannot read the subscription, is not called done', async () => {
    await store.remove(store.KEYS.deviceSecret);
    respond = (path, body) => json(200, path.endsWith(REGISTER) && body.installationId !== 'inst' ? { deviceSecret: 'new' } : {});
    const { sdk, ready, push } = await page({ serviceWorkerPath: undefined });
    await ready;

    expect(await sdk.optOut()).toBe(false);
    // Nor may an in-app registration leave the subscribed installation behind.
    await push.registerDevice();
    expect(await store.get(store.KEYS.installationId)).toBe('inst');
    expect(sentTo('/unsubscribe')).toHaveLength(0);

    // A page with the worker finishes it, for the installation that holds the subscription.
    calls = [];
    await page();
    await vi.waitFor(() => expect(sentTo('/unsubscribe')).toHaveLength(1));
    const renewed = sentTo(REGISTER).at(-1)!.body;
    expect(renewed.endpoint).toBe('https://push.test/1');
    expect(sentTo('/unsubscribe')[0]!.body.installationId).toBe(renewed.installationId);
  });
});

it('a tab that stays open finishes what another one closed on, when it is looked at', async () => {
  const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('document', document);
  vi.stubGlobal('window', new EventTarget());
  const { ready } = await page();
  await ready;
  await vi.waitFor(async () => expect(await store.countEvents(store.QUEUE.events)).toBe(0));
  const { noteOptOut } = await import('../src/push');
  await noteOptOut('x');
  await store.rotateAnonymousId();

  document.dispatchEvent(new Event('visibilitychange'));

  await vi.waitFor(() => expect(sentTo('/unsubscribe')).toHaveLength(1));
  await vi.waitFor(async () => expect(await store.get(store.KEYS.rebindPending)).toBeNull());
});

it('loads in a browser without crypto.randomUUID', async () => {
  vi.stubGlobal('crypto', {});
  vi.resetModules();
  await expect(import('../src/index')).resolves.toBeDefined();
});

describe('an opt-out made before a logout counts for the person who made it', () => {
  /** What the server did, in order, and for whom. */
  let done: string[];
  let optOutAnswer: number;
  const person = async () => String(await store.get(store.KEYS.anonymousId));
  const offline = () => Promise.reject(new TypeError('offline'));
  const online: Answer = (path, body) => {
    if (path.endsWith(REGISTER)) done.push(`moved to ${body.anonymousId ?? 'nobody else'}`);
    if (!path.endsWith('/unsubscribe')) return json(200, { status: 'ACTIVE', vapidPublicKey: 'AQIDBA', keyVersion: 1 });
    if (optOutAnswer === 200) done.push('opt-out');
    return json(optOutAnswer);
  };

  beforeEach(async () => {
    done = [];
    optOutAnswer = 200;
    const { sdk, ready } = await page();
    await ready;
    respond = offline;
    await sdk.optOut();
    await sdk.reset();
    await sdk.identify({ externalId: 'B' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    respond = online;
  });

  it('is sent before the browser moves to the next one', async () => {
    await (await page()).ready;
    await vi.waitFor(async () => expect(done).toContain(`moved to ${await person()}`));
    expect(done).toEqual(['opt-out', `moved to ${await person()}`]);
  });

  it('keeps the browser where it is while the server fails to take it', async () => {
    optOutAnswer = 500;
    await (await page()).ready;
    await vi.waitFor(() => expect(sentTo('/unsubscribe')).not.toHaveLength(0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).toEqual([]);

    optOutAnswer = 200;
    await (await page()).ready;
    await vi.waitFor(async () => expect(done).toContain(`moved to ${await person()}`));
    expect(done[0]).toBe('opt-out');
  });

  it('is not carried over when the server refuses it for good', async () => {
    optOutAnswer = 404;
    await (await page()).ready;
    await vi.waitFor(async () => expect(done).toContain(`moved to ${await person()}`));

    optOutAnswer = 200;
    await (await page()).ready;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(done).not.toContain('opt-out');
  });
});

it('optOut(), then reset(), with the secret lost and the server down: it stops asking', async () => {
  await store.remove(store.KEYS.deviceSecret);
  const { sdk, ready } = await page();
  await ready;
  calls = [];
  const online = respond;
  respond = (path, body) => (path.endsWith(REGISTER) ? json(503) : online(path, body));
  void sdk.optOut();
  void sdk.reset();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const asked = sentTo(REGISTER).length;
  await new Promise((resolve) => setTimeout(resolve, 300));

  expect(asked).toBeGreaterThan(0);
  expect(sentTo(REGISTER)).toHaveLength(asked);
});

it('optOut(), then promptForPush(), neither awaited: the later one counts', async () => {
  await store.remove(store.KEYS.deviceSecret);
  await store.remove(store.KEYS.endpoint);
  await store.remove(store.KEYS.installationId);
  respond = (path) => json(200, path.endsWith('/config') ? { vapidPublicKey: 'AQIDBA', keyVersion: 1 } : { status: 'ACTIVE', deviceSecret: 's' });
  Notification.requestPermission = async () => 'granted';
  const { sdk, ready } = await page({ serviceWorkerPath: '/sw.js' });
  await ready;
  void sdk.optOut();
  await expect(sdk.promptForPush()).resolves.toBe(true);
});

it('an opt-out made after a logout counts for the next person', async () => {
  const { sdk, ready } = await page();
  await ready;
  respond = () => Promise.reject(new TypeError('offline'));
  await sdk.reset();
  await new Promise((resolve) => setTimeout(resolve, 50));
  calls = [];
  respond = () => json(200, { status: 'ACTIVE' });

  expect(await sdk.optOut()).toBe(true);

  const order = calls.map((c) => c.path.split('/').at(-1)).filter((p) => p !== 'send');
  expect(order).toEqual(['subscriptions', 'unsubscribe']);
});

describe.each(['stuck', 'refused'] as const)('a browser whose locks are %s', (mode) => {
  it('still finishes every call, and the server hears of them', async () => {
    locks.mode = mode;
    await store.remove(store.KEYS.deviceSecret);
    respond = (path, body) =>
      json(200, path.endsWith(REGISTER) && body.installationId !== 'inst' ? { deviceSecret: 'new' } : {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const done: string[] = [];
    const { sdk, ready } = await page({ inApp: true });
    void ready.then(() => done.push('init'));
    void sdk.reset().then(() => done.push('reset'));
    void sdk.optOut().then((ok) => done.push(`optOut ${ok}`));
    void sdk.track('last').then(() => done.push('track'));
    let seconds = 0;
    for (; seconds < 60; seconds += 1) {
      for (let i = 0; i < 40; i += 1) await new Promise((resolve) => setImmediate(resolve));
      if (done.length === 4 && !(await store.get(store.KEYS.rebindPending)) && !(await store.countEvents(store.QUEUE.events))) break;
      vi.advanceTimersByTime(1_000);
    }

    expect(done.sort()).toEqual(['init', 'optOut true', 'reset', 'track']);
    expect(seconds).toBeLessThanOrEqual(mode === 'stuck' ? 18 : 5);
    expect(await store.get(store.KEYS.rebindPending)).toBeNull();
    const last = sentTo(REGISTER).at(-1)!;
    expect(last.body.anonymousId).toBe(await store.get(store.KEYS.anonymousId));
  });
});

it('an opt-out with a secret the server refuses is sent with the new one', async () => {
  respond = (path, body) => {
    if (path.endsWith(REGISTER)) return json(200, body.installationId === 'inst' ? {} : { deviceSecret: 'new' });
    if (path.endsWith('/config')) return json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 });
    return json(body.installationId === 'inst' || path.includes('/in-app/bundle') ? 404 : 200);
  };
  const { sdk, ready } = await page();
  await ready;

  expect(await sdk.optOut()).toBe(true);
  const last = sentTo('/unsubscribe').at(-1)!.body.installationId;
  expect(last).not.toBe('inst');
  expect(last).toBe(await store.get(store.KEYS.installationId));
});

it('an opt-out waiting to be sent keeps a new key from subscribing the browser again', async () => {
  await store.set(store.KEYS.vapidKeyVersion, 0);
  await store.set(store.KEYS.optOut, { id: 'x' });
  respond = (path) =>
    path.endsWith('/config') ? json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 }) : json(500);
  const { ready, push } = await page();
  await ready;
  await push.reconcile();
  expect(sentTo(REGISTER)).toHaveLength(0);
  expect(unsubscribed).toBe(0);
});

it('an opt-out sent while a registration is answered stays the last word here', async () => {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const online = respond;
  const { sdk, ready } = await page();
  await ready;
  respond = async (path, body) => {
    if (path.endsWith(REGISTER)) await held;
    return online(path, body);
  };
  const subscribing = sdk.promptForPush();
  await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
  expect(await sdk.optOut()).toBe(true);
  release();
  await subscribing;
  expect((await sdk.diagnostics()).isSubscribed).toBe(false);
});

it('a request without an answer does not hold the event queue', async () => {
  const { ready, events } = await page();
  await ready;
  await vi.waitFor(async () => expect(await store.countEvents(store.QUEUE.events)).toBe(0));
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const online = respond;
  respond = never;
  await events.enqueue('a', {});
  const flushing = events.flush();
  await vi.waitUntil(() => sentTo('/v1/events/send').length === 1);
  respond = online;
  vi.advanceTimersByTime(30_000);
  await flushing;
  vi.advanceTimersByTime(10_000);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
  await events.flush();
  vi.mocked(Date.now).mockRestore();
  expect(sentTo('/v1/events/send').map((c) => c.body.event)).toEqual(['a', 'a']);
  expect(await store.countEvents(store.QUEUE.events)).toBe(0);
});

/** Whom the server had this browser registered with when it took each opt-out. */
function countedFor(answer: Answer = () => json(200, { status: 'ACTIVE' })): unknown[] {
  let person: unknown = 'of-a';
  const counted: unknown[] = [];
  respond = async (path, body) => {
    const response = await answer(path, body);
    if (path.endsWith(REGISTER) && response.ok) person = body.anonymousId;
    if (path.endsWith('/unsubscribe') && response.ok) counted.push(person);
    return response;
  };
  return counted;
}

describe('optOut() and a change of person right after it', () => {
  it.each([
    ['reset()', 'during init()', (sdk: Sdk) => sdk.reset()],
    ['reset()', 'after init()', (sdk: Sdk) => sdk.reset()],
    ['identify()', 'during init()', (sdk: Sdk) => sdk.identify({ externalId: 'B' })],
    ['identify()', 'after init()', (sdk: Sdk) => sdk.identify({ externalId: 'B' })],
  ])('%s %s, neither awaited: it counts for the first one, and says so', async (_, when, change) => {
    await store.set(store.KEYS.externalId, 'A');
    const counted = countedFor();
    const { sdk, ready } = await page();
    if (when === 'after init()') await ready;
    const optedOut = sdk.optOut();
    await Promise.all([ready, change(sdk)]);

    expect(await optedOut).toBe(true);
    expect(new Set(counted)).toEqual(new Set(['of-a']));
    expect(await store.get(store.KEYS.rebindPending)).toBeNull();
  });

  it.each(['/unsubscribe', REGISTER])('while a refused secret is replaced, at %s: it is not sent for the next one', async (at) => {
    const { sdk, ready } = await page();
    await ready;
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached = false;
    let sent = 0;
    const counted = countedFor(async (path, body) => {
      if (path.endsWith(at) && !reached) {
        reached = true;
        await held;
      }
      // A second one would arrive after the registration of the next person.
      if (path.endsWith('/unsubscribe') && body.installationId !== 'inst' && (sent += 1) > 1) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      if (path.endsWith(REGISTER)) return json(200, body.installationId === 'inst' ? {} : { deviceSecret: 'new' });
      return json(path.includes('/in-app/bundle') || body.installationId === 'inst' ? 404 : 200);
    });
    const optedOut = sdk.optOut();
    await vi.waitFor(() => expect(reached).toBe(true));
    const left = sdk.reset();
    await new Promise((resolve) => setTimeout(resolve, 50));
    release();
    await Promise.all([optedOut, left]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(counted.filter((person) => person !== 'of-a')).toEqual([]);
  });

  it('in another tab, while this one registers: it still counts for the first one', async () => {
    const { ready, push } = await page();
    await ready;
    await new Promise((resolve) => setTimeout(resolve, 50)); // what init() left running reads it too
    await store.remove(store.KEYS.deviceSecret);
    await push.noteOptOut('x');
    const counted = countedFor((path) => json(200, path.endsWith(REGISTER) ? { deviceSecret: 'new' } : {}));
    const get = IDBObjectStore.prototype.get;
    let changed: Promise<unknown> | null = null;
    vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, key) {
      const request = get.call(this, key);
      if (key === store.KEYS.optOut) {
        request.addEventListener('success', () => (changed ??= store.rotateAnonymousId()));
      }
      return request;
    });
    try {
      await push.registerDevice();
      await changed;
    } finally {
      vi.restoreAllMocks();
    }
    await push.finishRebind();
    await push.finishOptOut();

    expect(changed).not.toBeNull();
    expect(counted).toEqual(['of-a']);
  });
});

describe('with the storage full', () => {
  /** Every write is undone, as a browser does when it finds out at the end. */
  function fill(): () => void {
    const spies = (['put', 'add'] as const).map((method) => {
      const write = IDBObjectStore.prototype[method];
      return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args) {
        const request = write.apply(this, args);
        const { transaction } = this;
        request.addEventListener('success', () => transaction.abort());
        return request;
      });
    });
    return () => spies.forEach((spy) => spy.mockRestore());
  }

  it('optOut() is sent all the same', async () => {
    const { sdk, ready } = await page();
    await ready;
    const free = fill();
    try {
      expect(await sdk.optOut()).toBe(true);
    } finally {
      free();
    }
    expect(sentTo('/unsubscribe')).toHaveLength(1);
  });

  it('events are sent, and repeated as they were', async () => {
    const { ready, events } = await page();
    await ready;
    await events.flush();
    const online = respond;
    const offline = () => Promise.reject(new TypeError('offline'));
    respond = offline;
    await store.addEvent(store.QUEUE.events, '{"event":"a"}', 'k1');
    calls = [];
    const free = fill();
    try {
      await events.flush();
    } finally {
      free();
    }
    await store.addEvent(store.QUEUE.events, '{"event":"b"}', 'k2');
    events.resetRetryPacing();
    respond = online;
    await events.flush();

    expect(sentTo('/v1/events/send').map((c) => c.body.event)).toEqual(['a', 'a', 'b']);
    expect(await store.countEvents(store.QUEUE.events)).toBe(0);
  });
});

it('with not even room to delete, sent events are repeated only after a pause', async () => {
  const { ready, events } = await page();
  await ready;
  await events.flush();
  await store.addEvent(store.QUEUE.events, '{"event":"a"}', 'k1');
  calls = [];
  const remove = IDBObjectStore.prototype.delete;
  const spy = vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(function (this: IDBObjectStore, key) {
    const request = remove.call(this, key);
    const { transaction } = this;
    request.addEventListener('success', () => transaction.abort());
    return request;
  });
  try {
    void events.flush().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    await events.flush();
  } finally {
    spy.mockRestore();
  }
  expect(sentTo('/v1/events/send')).toHaveLength(1);

  events.resetRetryPacing();
  await events.flush();
  expect(sentTo('/v1/events/send')).toHaveLength(2);
  expect(await store.countEvents(store.QUEUE.events)).toBe(0);
});

describe('optOut() on a page that is still starting', () => {
  /** Called there, and written down, before `elsewhere` happens in another tab. */
  async function slowly(elsewhere: (sdk: Sdk) => Promise<unknown>): Promise<unknown[]> {
    const counted = countedFor((path) =>
      json(200, path.endsWith('/config') ? { vapidPublicKey: 'AQIDBA', keyVersion: 1 } : { status: 'ACTIVE' }));
    const { register } = navigator.serviceWorker;
    let go = (): void => {};
    const held = new Promise<void>((resolve) => (go = resolve));
    Object.assign(navigator.serviceWorker, { register: () => held.then(() => register('/sw.js')) });
    const { sdk } = await page();
    const optedOut = sdk.optOut();
    await vi.waitFor(async () => expect(await store.get(store.KEYS.optOut)).not.toBeNull());
    Object.assign(navigator.serviceWorker, { register });
    const other = await page();
    await other.ready;
    await elsewhere(other.sdk);
    go();
    await optedOut;
    await new Promise((resolve) => setTimeout(resolve, 50));
    return counted;
  }

  it('counts for the first person only, when another tab logs out meanwhile', async () => {
    expect(new Set(await slowly((sdk) => sdk.reset()))).toEqual(new Set(['of-a']));
  });

  it('is taken back by a yes in another tab meanwhile', async () => {
    let sentBefore = 0;
    await slowly(async (sdk) => {
      expect(await sdk.promptForPush()).toBe(true);
      sentBefore = sentTo('/unsubscribe').length;
    });
    expect(sentTo('/unsubscribe')).toHaveLength(sentBefore);
  });
});

it('two quick optOut() calls both say that it worked, but not for another person', async () => {
  const { sdk, ready } = await page();
  await ready;
  expect(await Promise.all([sdk.optOut(), sdk.optOut()])).toEqual([true, true]);

  let person: unknown = 'of-a';
  respond = (path, body) => {
    if (path.endsWith(REGISTER)) person = body.anonymousId;
    return json(path.endsWith('/unsubscribe') && person === 'of-a' ? 400 : 200);
  };
  expect(await Promise.all([sdk.optOut(), sdk.reset(), sdk.optOut()])).toEqual([false, undefined, true]);
});

it('a late logout with an opt-out waiting is tried once at a time', async () => {
  const window = new EventTarget();
  vi.stubGlobal('window', window);
  const { sdk, ready } = await page();
  await ready;
  await new Promise((resolve) => setTimeout(resolve, 50));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  respond = () => Promise.reject(new TypeError('offline'));
  await sdk.reset();
  await sdk.optOut();
  const turns = async () => {
    for (let i = 0; i < 200; i += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  await turns();
  for (const again of [() => vi.advanceTimersByTime(8 * 60_000), () => window.dispatchEvent(new Event('online'))]) {
    calls = [];
    again();
    await turns();
    expect(sentTo(REGISTER)).toHaveLength(1);
  }
});

it('init() of a registered browser does not wait for a tab that holds the lock', async () => {
  locks.mode = 'stuck';
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { ready } = await page({ inApp: true });
  const turns = async () => {
    for (let i = 0; i < 300; i += 1) await new Promise((resolve) => setImmediate(resolve));
    return 'waits';
  };
  expect(await Promise.race([ready.then(() => 'done'), turns()])).toBe('done');
});

it.each(['/sw.js', undefined])('while no new secret is to be had, looking again asks for none (worker: %s)', async (serviceWorkerPath) => {
  const window = new EventTarget();
  vi.stubGlobal('window', window);
  await store.remove(store.KEYS.deviceSecret);
  await store.set(store.KEYS.externalId, 'A');
  if (serviceWorkerPath) await store.set(store.KEYS.renewedAt, Date.now());
  const { sdk, ready } = await page({ serviceWorkerPath });
  await ready;
  expect(await sdk.optOut()).toBe(false);
  await new Promise((resolve) => setTimeout(resolve, 50));
  // A page that cannot read the subscription has to ask to find out.
  if (serviceWorkerPath) expect(sentTo(REGISTER)).toHaveLength(0);
  calls = [];
  for (let i = 0; i < 3; i += 1) {
    window.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  expect(calls.map((c) => c.path)).toEqual([]);
});

it('an opt-out does not wait for the hour when a new installation has no answer yet', async () => {
  await store.remove(store.KEYS.deviceSecret);
  await store.set(store.KEYS.renewing, 'next');
  await store.set(store.KEYS.renewedAt, Date.now());
  respond = (path, body) =>
    json(200, path.endsWith(REGISTER) && body.installationId === 'next' ? { deviceSecret: 'of-next' } : {});
  const { sdk } = await page();
  expect(await sdk.optOut()).toBe(true);
  expect(sentTo('/unsubscribe')[0]!.body.installationId).toBe('next');
});

it('a new installation the server refuses leaves no secret behind for the next one', async () => {
  await store.remove(store.KEYS.deviceSecret);
  await store.set(store.KEYS.renewing, 'next');
  await store.set(store.KEYS.renewingSecret, 'of-next');
  const online = respond;
  respond = (path, body) =>
    path.endsWith(REGISTER) && body.installationId === 'next' && body.endpoint ? json(400) : online(path, body);
  const { ready, push } = await page();
  await ready;
  await push.registerDevice();

  expect(sentTo(REGISTER).at(-1)!.body.installationId).toBe('next');
  expect(await store.get(store.KEYS.renewing)).toBeNull();
  expect(await store.get(store.KEYS.renewingSecret)).toBeNull();
});

describe('screen()', () => {
  it('collects nothing after a refused init(), as track()', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { sdk, ready } = await page({ clientKey: 'be_secret' });
    await ready;
    await sdk.screen('home');
    expect(await store.countEvents(store.QUEUE.events)).toBe(0);
  });

  it('before init() waits its turn, so the install event still leads', async () => {
    for (const key of ['installationId', 'deviceSecret', 'anonymousId'] as const) await store.remove(store.KEYS[key]);
    respond = () => Promise.reject(new TypeError('offline'));
    const sdk = await import('../src/index');
    await sdk.screen('home');
    await sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false });
    const names = (await store.allEvents(store.QUEUE.events)).map((r) => JSON.parse(r.body).event);
    expect(names).toEqual(['arsel.app_installed', 'arsel.screen_view']);
  });
});
