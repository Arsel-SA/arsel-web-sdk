import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Everything that tells the server about this browser, two at a time, with the first one's answer held
 * back. Whatever the order, the server must end up with the last person and the last opt-out.
 */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';
const ENDPOINT = 'https://push.test/1';

type Body = Record<string, unknown>;
type Sdk = typeof import('../src/index');
type Push = typeof import('../src/push');
type Store = typeof import('../src/store');
type Hold = 'config' | 'registration' | 'opt-out';

let store: Store;
let sdk: Sdk;
let push: Push;
let server: Server;

/** As the backend: one row per installation, a push endpoint on one row at a time, an opt-out that lasts. */
class Server {
  rows = new Map<string, { person: unknown; endpoint?: unknown; revoked: boolean; secret: string }>();
  requests = 0;
  hold: Hold | null = null;
  release = (): void => {};
  /** Whether a held request reaches the server late, or only its answer does. */
  arrivesLate = false;
  keyVersion = 2;

  async answer(path: string, body: Body, secret: string | null): Promise<Response> {
    this.requests += 1;
    const kind: Hold | null = path.endsWith('/push/web/config') ? 'config'
      : path.endsWith(REGISTER) ? 'registration'
      : path.endsWith('/unsubscribe') ? 'opt-out'
      : null;
    if (!kind || kind !== this.hold) return this.apply(path, body, secret);
    this.hold = null;
    const held = new Promise<void>((resolve) => {
      this.release = resolve;
    });
    if (this.arrivesLate) await held;
    const answer = this.apply(path, body, secret);
    await held;
    return answer;
  }

  private apply(path: string, body: Body, secret: string | null): Response {
    const json = (status: number, value: unknown = {}) => new Response(JSON.stringify(value), { status });
    if (path.endsWith('/push/web/config')) {
      return json(200, { vapidPublicKey: 'AQIDBA', keyVersion: this.keyVersion });
    }
    const id = String(body.installationId);
    const row = this.rows.get(id);
    if (path.endsWith('/unsubscribe')) {
      if (!row || row.secret !== secret) return json(404);
      row.revoked = true;
      return json(200);
    }
    if (!path.endsWith(REGISTER)) return json(202);
    const holder = [...this.rows].find(([other, r]) => other !== id && body.endpoint && r.endpoint === body.endpoint);
    if (holder) this.rows.delete(holder[0]);
    const next = {
      person: !row && holder ? holder[1].person : body.anonymousId,
      endpoint: body.endpoint ?? row?.endpoint,
      revoked: row?.revoked ?? holder?.[1].revoked ?? false,
      secret: row?.secret ?? `secret-of-${id}`,
    };
    this.rows.set(id, next);
    return json(200, { status: next.revoked ? 'REVOKED' : 'ACTIVE', ...(row ? {} : { deviceSecret: next.secret }) });
  }
}

const START = {
  'never registered': async () => {},
  'registered with push': async () => registered(true),
  'registered with push, its secret lost': async () => registered(false),
};

async function registered(withSecret: boolean): Promise<void> {
  server.rows.set('inst', { person: 'of-a', endpoint: ENDPOINT, revoked: false, secret: 'secret' });
  await store.set(store.KEYS.installationId, 'inst');
  if (withSecret) await store.set(store.KEYS.deviceSecret, 'secret');
  await store.set(store.KEYS.endpoint, ENDPOINT);
  await store.set(store.KEYS.vapidKeyVersion, 1);
  subscribed = true;
}

let subscribed = false;

/** A page of somebody signed in as A, with nothing on the way. */
async function pageOfA(start: keyof typeof START): Promise<void> {
  const notification = { permission: 'default', requestPermission: async () => 'granted' };
  vi.stubGlobal('Notification', notification);
  await store.set(store.KEYS.anonymousId, 'of-a');
  await store.set(store.KEYS.externalId, 'A');
  await START[start]();
  sdk = await import('../src/index');
  push = await import('../src/push');
  await sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false, serviceWorkerPath: '/sw.js' });
  await quiet();
  notification.permission = 'granted';
}

/**
 * Until nothing more is sent: what is left waits for the held answer, or for nothing. Counted in turns
 * of the event loop, which is what storage takes here, so a busy machine changes nothing.
 */
async function quiet(): Promise<void> {
  for (let still = 0, seen = server.requests; still < 150; still += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    if (server.requests !== seen) still = 0;
    seen = server.requests;
  }
}

beforeEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  server = new Server();
  subscribed = false;
  const subscription = {
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }),
    unsubscribe: async () => !(subscribed = false),
  };
  const pushManager = {
    subscribe: async () => {
      subscribed = true;
      return subscription;
    },
    getSubscription: async () => (subscribed ? subscription : null),
  };
  vi.stubGlobal('navigator', {
    language: 'en',
    serviceWorker: { addEventListener: () => {}, register: async () => ({ active: {}, pushManager }) },
  });
  vi.stubGlobal('PushManager', class {});
  // The pages of the cases before would answer each other.
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
    server.answer(
      url.slice(BASE_URL.length),
      init.body ? (JSON.parse(String(init.body)) as Body) : {},
      new Headers(init.headers).get('X-Arsel-Device-Auth'),
    ));
  store = await import('../src/store');
  for (const key of Object.values(store.KEYS)) await store.remove(key);
  for (const row of await store.allEvents(store.QUEUE.events)) await store.removeEvent(store.QUEUE.events, row.id!);
});

const ACTIONS: Record<string, () => Promise<unknown>> = {
  'identify(B)': () => sdk.identify({ externalId: 'B' }),
  'reset()': () => sdk.reset(),
  'promptForPush()': () => sdk.promptForPush(),
  'optOut()': () => sdk.optOut(),
  'an automatic push registration': () => push.reconcile(),
  'an automatic in-app registration': () => push.registerDevice(),
};

async function expectLastPersonAndOptOut(first: string, second: string, start: string): Promise<void> {
  const person = await store.get(store.KEYS.anonymousId);
  for (const row of server.rows.values()) expect(row.person).toBe(person);
  expect(await store.get(store.KEYS.rebindPending)).toBeNull();
  if (first !== 'optOut()' && second !== 'optOut()') return;
  // Asking for push after an opt-out that had nothing to take back is a new yes.
  if (start === 'never registered' && first === 'optOut()' && second === 'promptForPush()') return;
  for (const row of server.rows.values()) expect(row.revoked || !row.endpoint).toBe(true);
}

describe.each(Object.keys(START) as (keyof typeof START)[])('a browser %s', (start) => {
  describe.each(Object.keys(ACTIONS))('%s, unanswered, then', (first) => {
    it.each(Object.keys(ACTIONS))('%s', async (second) => {
      for (const hold of ['config', 'registration', 'opt-out'] as const) {
        for (const arrivesLate of [true, false]) {
          server = new Server();
          vi.resetModules();
          store = await import('../src/store');
          for (const key of Object.values(store.KEYS)) await store.remove(key);
          subscribed = false;
          await pageOfA(start);
          Object.assign(server, { hold, arrivesLate });
          const one = ACTIONS[first]!();
          await quiet();
          const reached = server.hold === null;
          const two = ACTIONS[second]!();
          await quiet();
          server.hold = null;
          server.release();
          await Promise.all([one, two]);
          await quiet();
          await expectLastPersonAndOptOut(first, second, start);
          if (!reached) break; // Nothing was held, so when it would arrive makes no difference.
        }
      }
    });
  });
});

describe('nothing waits forever', () => {
  it('when neither the server nor the browser ever answers', async () => {
    await pageOfA('registered with push');
    vi.stubGlobal('fetch', (_: string, init: RequestInit = {}) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('gone', 'AbortError')));
      }));
    navigator.serviceWorker.register('/sw.js').then(({ pushManager }) => {
      pushManager.getSubscription = () => new Promise(() => {});
      pushManager.subscribe = () => new Promise(() => {});
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let left = 0;
      for (const act of Object.values(ACTIONS)) {
        left += 1;
        void act().finally(() => (left -= 1));
      }
      let minutes = 0;
      for (; left > 0 && minutes < 20; minutes += 0.5) {
        await quiet();
        vi.advanceTimersByTime(30_000);
      }
      expect(left).toBe(0);
      expect(minutes).toBeLessThanOrEqual(6);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offline, and the logout reaches the server afterwards', async () => {
    await pageOfA('registered with push');
    const online = globalThis.fetch;
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    await Promise.all(Object.values(ACTIONS).map((act) => act()));
    vi.stubGlobal('fetch', online);
    await push.finishRebind();
    await expectLastPersonAndOptOut('', '', '');
  });
});

it('an opt-out while the permission prompt is open is the later word', async () => {
  await pageOfA('never registered');
  let allow = (_: string): void => {};
  Notification.requestPermission = () => new Promise<never>((resolve) => (allow = resolve as never));
  const asking = sdk.promptForPush();
  await quiet();
  await sdk.optOut();
  allow('granted');

  expect(await asking).toBe(false);
  expect(server.rows.size).toBe(0);
});
