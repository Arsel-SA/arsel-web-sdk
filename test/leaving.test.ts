import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Locks } from './locks';

/** What is asked for just before a page goes away, and browsers whose locks do not work. */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';
const never = () => new Promise<Response>(() => {});
const json = (status: number, value: unknown = {}) => new Response(JSON.stringify(value), { status });

type Answer = (path: string, body: Record<string, unknown>) => Response | Promise<Response>;
let store: typeof import('../src/store');
let locks: Locks;
let calls: { path: string; body: Record<string, unknown> }[];
let respond: Answer;
let subscribed: boolean;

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
  locks = new Locks();
  respond = (path) => (path.endsWith('/config') ? json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 }) : json(200, { status: 'ACTIVE' }));
  const subscription = { toJSON: () => ({ endpoint: 'https://push.test/1', keys: {} }), unsubscribe: async () => true };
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
    await vi.waitFor(async () => expect((await store.get<{ state: string }>('opt_out'))?.state).toBe('sent'));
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
    await other.sdk.optOut();
    allow('granted');

    expect(await asking).toBe(false);
    expect(sentTo(REGISTER)).toHaveLength(0);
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
  await noteOptOut();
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
    await vi.waitFor(() => expect(sentTo('/unsubscribe').length).toBeGreaterThan(1));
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

describe('returns before the server answers', () => {
  it.each([
    ['reset()', (sdk: typeof import('../src/index')) => sdk.reset()],
    ["identify('B')", (sdk: typeof import('../src/index')) => sdk.identify({ externalId: 'B' })],
  ])('%s', async (_, act) => {
    await store.set(store.KEYS.externalId, 'A');
    const { sdk, ready } = await page({ inApp: true });
    await ready;
    respond = never;

    await act(sdk);

    expect(await store.get(store.KEYS.rebindPending)).toBe(await store.get(store.KEYS.anonymousId));
    expect(await store.get(store.KEYS.inAppBundle)).toBeNull();
  });

  it('and an event tracked right after identify() still shows its in-app message', async () => {
    const message = {
      campaignId: 'c', messageId: 'm', layout: 'MODAL', content: { headline: 'm' },
      trigger: { type: 'CUSTOM_EVENT', eventName: 'go' },
      displayRules: { delaySeconds: 0, minSecondsBetween: 0, maxPerSession: 9, maxLifetime: 9 },
    };
    respond = async (path) => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return json(200, path.includes('/in-app/bundle') ? { bundleVersion: 'b', ttlSeconds: 900, messages: [message] } : {});
    };
    const { sdk, ready } = await page({ inApp: true });
    await ready;
    const shown = vi.fn();
    (await import('../src/inapp')).setRenderer(shown);

    await sdk.identify({ externalId: 'B' });
    await sdk.track('go');

    await vi.waitFor(() => expect(shown).toHaveBeenCalledTimes(1));
  });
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
    expect(seconds).toBeLessThanOrEqual(mode === 'stuck' ? 25 : 5);
    expect(await store.get(store.KEYS.rebindPending)).toBeNull();
    const last = sentTo(REGISTER).at(-1)!;
    expect(last.body.anonymousId).toBe(await store.get(store.KEYS.anonymousId));
  });

  it('and an event goes out once, with two tabs sending', async () => {
    locks.mode = mode;
    const one = await page();
    const two = await page();
    await Promise.all([one.ready, two.ready]);
    await vi.waitFor(async () => expect(await store.countEvents(store.QUEUE.events)).toBe(0), { timeout: 15_000 });
    calls = [];
    let answer = (): void => {};
    respond = async (path) => {
      if (path === '/v1/events/send') await new Promise<void>((resolve) => (answer = resolve));
      return json(202);
    };
    await store.addEvent(store.QUEUE.events, '{"event":"a"}', 'k1');
    const flushing = [one.events.flush(), two.events.flush()];
    await vi.waitFor(() => expect(sentTo('/v1/events/send')).toHaveLength(1), { timeout: 15_000 });
    await store.addEvent(store.QUEUE.events, '{"event":"b"}', 'k2');
    await new Promise((resolve) => setTimeout(resolve, 1_500)); // past the wait for a lock that failed before
    expect(sentTo('/v1/events/send')).toHaveLength(1);
    answer();
    await vi.waitFor(() => expect(sentTo('/v1/events/send')).toHaveLength(2));
    answer();
    await Promise.all(flushing);

    expect(sentTo('/v1/events/send').map((c) => c.body.event)).toEqual(['a', 'b']);
  }, 40_000);
});

it('a lock whose holder is slow, not gone: the logout made meanwhile still wins', async () => {
  const other = await page();
  await other.ready;
  let answer = (): void => {};
  let late = true;
  const people: unknown[] = [];
  respond = async (path, body) => {
    if (!path.endsWith(REGISTER)) return json(200);
    if (late) {
      late = false;
      await new Promise<void>((resolve) => (answer = resolve)); // reaches the server only then
    }
    people.push(body.anonymousId);
    return json(200);
  };
  void other.sdk.identify({ externalId: 'A' });
  await other.sdk.identify({ externalId: 'B' });
  await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
  const { sdk, ready } = await page();
  await ready;
  await sdk.reset();
  await vi.waitFor(() => expect(people).toHaveLength(1), { timeout: 15_000 }); // gave up waiting for the lock
  answer();

  await vi.waitFor(() => expect(people.length).toBeGreaterThanOrEqual(3));
  expect(people.at(-1)).toBe(await store.get(store.KEYS.anonymousId));
  await vi.waitFor(async () => expect(await store.get(store.KEYS.rebindPending)).toBeNull());
}, 30_000);

describe('a logout the server did not take', () => {
  afterEach(() => vi.useRealTimers());
  const settle = async () => {
    for (let turn = 0; turn < 60; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  /** Only the SDK's own waits: storage goes on by itself. */
  const pass = async (ms: number) => {
    vi.advanceTimersByTime(ms);
    await settle();
  };

  it('is told again by a tab that stays open, and the next messages come then', async () => {
    const { sdk, ready } = await page({ inApp: true });
    await ready;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const online = respond;
    respond = (path, body) => (path.endsWith(REGISTER) ? json(503) : online(path, body));
    calls = [];
    await sdk.reset();
    await settle();
    respond = online;
    expect(await store.get(store.KEYS.rebindPending)).not.toBeNull();
    expect(calls.filter((c) => c.path.includes('/in-app/bundle'))).toHaveLength(0);

    await pass(7_500);

    expect(await store.get(store.KEYS.rebindPending)).toBeNull();
    expect(calls.filter((c) => c.path.includes('/in-app/bundle'))).toHaveLength(1);
    const sent = calls.length;
    await pass(3_600_000);
    expect(calls).toHaveLength(sent);
  });

  it('is told ever more slowly during a long outage', async () => {
    const { sdk, ready } = await page();
    await ready;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    respond = () => json(503);
    calls = [];
    await sdk.reset();
    await settle();
    const perHour: number[] = [];
    for (let hour = 0; hour < 3; hour += 1) {
      const before = sentTo(REGISTER).length;
      for (let second = 0; second < 3600; second += 10) {
        vi.advanceTimersByTime(10_000);
        if (vi.getTimerCount() === 0 || second % 60 === 0) await settle();
      }
      perHour.push(sentTo(REGISTER).length - before);
    }

    expect(perHour[0]).toBeGreaterThan(5);
    expect(perHour[2]).toBeLessThanOrEqual(24);
  });
});

it('registerDevice() does not move the browser before an opt-out from before the logout', async () => {
  const { push, ready } = await page();
  await ready;
  await store.remove(store.KEYS.deviceSecret);
  await push.noteOptOut();
  await store.rotateAnonymousId();
  const next = await store.get(store.KEYS.anonymousId);
  calls = [];
  respond = (path, body) => json(200, path.endsWith(REGISTER) && body.installationId !== 'inst' ? { deviceSecret: 'new' } : {});

  await push.registerDevice();

  const order = calls.map((c) => (c.path.endsWith('/unsubscribe') ? 'opt-out' : c.body.anonymousId === next ? 'moved' : 'stayed'));
  expect(order).toContain('opt-out');
  expect(order.indexOf('opt-out')).toBeLessThan(order.indexOf('moved'));
});
