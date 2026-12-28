import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { Locks } from './locks';

/**
 * Everything that tells the server about this browser, two at a time, with the first one's answer held
 * back. Whatever the order, the server must end up with the last person and the last opt-out. In one
 * tab and in two, with a reload in between, and in browsers whose locks do not work.
 */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';
const ENDPOINT = 'https://push.test/1';

type Body = Record<string, unknown>;
type Sdk = typeof import('../src/index');
type Push = typeof import('../src/push');
type Store = typeof import('../src/store');
type Hold = 'config' | 'registration' | 'opt-out';

export interface Tab {
  sdk: Sdk;
  push: Push;
}

let store: Store;
export let server: Server;
let locks: Locks;
/** Goes up when the page is reloaded: what an older one still waits for never comes. */
let load = 0;

/** As the backend: one row per installation, a push endpoint on one row at a time, an opt-out that lasts. */
class Server {
  rows = new Map<string, { person: unknown; endpoint?: unknown; revoked: boolean; secret: string }>();
  requests = 0;
  /** Whose consent an opt-out changed. */
  optedOut = new Set<unknown>();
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
      if (!row.revoked && row.endpoint) this.optedOut.add(row.person);
      row.revoked = true;
      return json(200);
    }
    if (!path.endsWith(REGISTER)) return json(202);
    const holder = [...this.rows].find(([other, r]) => other !== id && body.endpoint && r.endpoint === body.endpoint);
    if (holder) this.rows.delete(holder[0]);
    const next = {
      person: !row && holder ? holder[1].person : (body.anonymousId ?? row?.person),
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

async function open(): Promise<Tab> {
  vi.resetModules();
  const tab = { sdk: await import('../src/index'), push: await import('../src/push') };
  const ready = tab.sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false, serviceWorkerPath: '/sw.js' });
  await quiet();
  await ready;
  return tab;
}

/** A page of somebody signed in as A, with nothing on the way. */
export async function pageOfA(start: keyof typeof START): Promise<Tab> {
  const notification = { permission: 'default', requestPermission: async () => 'granted' };
  vi.stubGlobal('Notification', notification);
  await store.set(store.KEYS.anonymousId, 'of-a');
  await store.set(store.KEYS.externalId, 'A');
  await START[start]();
  const tab = await open();
  notification.permission = 'granted';
  return tab;
}

/**
 * Until nothing more is sent: what is left waits for the held answer, or for nothing. Counted in turns
 * of the event loop, which is what storage takes here, so a busy machine changes nothing. Where a lock
 * is stuck, the wait for it runs out as well: 10 s the first time, then 1 s.
 */
export async function quiet(): Promise<void> {
  const settle = async () => {
    for (let still = 0, seen = server.requests; still < QUIET_TURNS; still += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (server.requests !== seen) still = 0;
      seen = server.requests;
    }
  };
  await settle();
  for (let waits = 0; vi.isFakeTimers() && locks.mode === 'stuck' && waits < 3; waits += 1) {
    vi.advanceTimersByTime(waits === 0 && firstWait ? 10_000 : 1_000);
    await settle();
  }
  firstWait = false;
}
const QUIET_TURNS = 60;
let firstWait = true;

beforeEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  server = new Server();
  subscribed = false;
  locks = new Locks();
  firstWait = true;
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
    locks: { request: (...asked: Parameters<ReturnType<Locks['tab']>['request']>) => locks.tab().request(...asked) },
    serviceWorker: { addEventListener: () => {}, register: async () => ({ active: {}, pushManager }) },
  });
  vi.stubGlobal('PushManager', class {});
  // The pages of the cases before would answer each other.
  vi.stubGlobal('BroadcastChannel', undefined);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const asked = load;
    const answer = await server.answer(
      url.slice(BASE_URL.length),
      init.body ? (JSON.parse(String(init.body)) as Body) : {},
      new Headers(init.headers).get('X-Arsel-Device-Auth'),
    );
    return asked === load ? answer : new Promise(() => {});
  });
  store = await import('../src/store');
  for (const key of Object.values(store.KEYS)) await store.remove(key);
  for (const row of await store.allEvents(store.QUEUE.events)) await store.removeEvent(store.QUEUE.events, row.id!);
});

afterEach(() => vi.useRealTimers());

export const ACTIONS: Record<string, (tab: Tab) => Promise<unknown>> = {
  'identify(B)': ({ sdk }) => sdk.identify({ externalId: 'B' }),
  'reset()': ({ sdk }) => sdk.reset(),
  'promptForPush()': ({ sdk }) => sdk.promptForPush(),
  'optOut()': ({ sdk }) => sdk.optOut(),
  'an automatic push registration': ({ push }) => push.reconcile(),
  'an automatic in-app registration': ({ push }) => push.registerDevice(),
};

export async function expectLastPerson(): Promise<void> {
  const person = await store.get(store.KEYS.anonymousId);
  for (const row of server.rows.values()) expect(row.person).toBe(person);
  expect(await store.get(store.KEYS.rebindPending)).toBeNull();
}

export const reachable = () => [...server.rows.values()].some((row) => row.endpoint && !row.revoked);

/** What happens between the two, and in what browser. */
const SETTINGS = {
  'in one tab': {},
  'in two tabs': { second: 'tab' },
  'with a reload in between': { second: 'reload' },
  'in one tab, its lock stuck': { locks: 'stuck' },
  'in two tabs, the lock stuck': { second: 'tab', locks: 'stuck' },
  'in one tab, locks refused': { locks: 'refused' },
  'in two tabs, locks refused': { second: 'tab', locks: 'refused' },
} satisfies Record<string, { second?: 'tab' | 'reload'; locks?: Locks['mode'] }>;

const setting = (name: keyof typeof SETTINGS): { second?: 'tab' | 'reload'; locks?: Locks['mode'] } => SETTINGS[name];

/** Every pair of actions, from every starting state. One setting per file, so they run side by side. */
export const everyPair = (where: keyof typeof SETTINGS) => describe(where, () => {
  describe.each(Object.keys(START) as (keyof typeof START)[])('a browser %s', (start) => {
    describe.each(Object.keys(ACTIONS))('%s, unanswered, then', (first) => {
      it.each(Object.keys(ACTIONS))('%s', async (second) => {
        const { second: next, locks: mode } = setting(where);
        if (mode === 'stuck') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        for (const hold of ['config', 'registration', 'opt-out'] as const) {
          for (const arrivesLate of [true, false]) {
            server = new Server();
            locks = new Locks();
            locks.mode = mode ?? 'working';
            firstWait = true;
            // Its own storage: what the case before left running must not get into this one.
            vi.stubGlobal('indexedDB', new IDBFactory());
            vi.resetModules();
            store = await import('../src/store');
            subscribed = false;
            let tab = await pageOfA(start);
            const other = next === 'tab' ? await open() : tab;
            Object.assign(server, { hold, arrivesLate });
            const one = ACTIONS[first]!(tab);
            await quiet();
            const reached = server.hold === null;
            if (next === 'reload') {
              load += 1;
              locks.letGo();
              // What the closed page had sent arrives now, and nobody gets the answer. Later than what the
              // next page sends, it would count as the last word: no page can know of it.
              server.hold = null;
              server.release();
              tab = await open();
            } else tab = other;
            const two = ACTIONS[second]!(tab);
            await quiet();
            server.hold = null;
            server.release();
            await quiet();
            const answers = await Promise.all([next === 'reload' ? null : one, two]);
            await quiet();
            await expectLastPerson();
            if (first === 'optOut()' && (second === 'reset()' || second === 'identify(B)')) {
              expect([...server.optedOut].filter((who) => who !== 'of-a')).toEqual([]);
            }
            // Asked for push after the opt-out: whichever counted, the browser knows. The answer in the
            // other tab can be older than the opt-out, which waits for nobody.
            if (first === 'optOut()' && second === 'promptForPush()') {
              expect(await tab.push.isSubscribed()).toBe(reachable());
              if (next !== 'tab') expect(answers[1]).toBe(reachable());
            } else if (first === 'optOut()' || second === 'optOut()') expect(reachable()).toBe(false);
            if (!reached) break; // Nothing was held, so when it would arrive makes no difference.
          }
        }
      });
    });
  });
});
