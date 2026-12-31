import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Locks } from './locks';

/** Several open tabs over one storage. */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';
const ENDPOINT = 'https://push.test/1';

type Store = typeof import('../src/store');
type Sdk = typeof import('../src/index');
type Body = Record<string, unknown>;

let store: Store;
/** What the server answers; throw to be offline. */
let respond: (path: string, body: Body, method: string) => unknown;
let calls: { path: string; body: Body }[];

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const offline = () => {
  throw new TypeError('offline');
};
const message = (id: string, delaySeconds = 0) => ({
  campaignId: id,
  messageId: id,
  layout: 'MODAL',
  content: { headline: id },
  trigger: { type: 'CUSTOM_EVENT', eventName: 'go' },
  displayRules: { delaySeconds },
});
const bundle = (...ids: string[]) => ({
  bundleVersion: ids.join() || 'none',
  ttlSeconds: 900,
  messages: ids.map((id) => message(id)),
});
const wait = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const sentTo = (part: string) => calls.filter((c) => c.path.includes(part));

/** A page load: the modules start over, what is stored stays. */
async function page(config: Body = {}): Promise<Sdk> {
  vi.resetModules();
  store = await import('../src/store');
  const sdk = await import('../src/index');
  await sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false, ...config });
  return sdk;
}

beforeEach(async () => {
  vi.unstubAllGlobals();
  vi.resetModules();
  calls = [];
  respond = () => json(200);
  vi.stubGlobal('navigator', { language: 'en' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const path = url.slice(BASE_URL.length);
      const body = init.body ? (JSON.parse(String(init.body)) as Body) : {};
      calls.push({ path, body });
      return respond(path, body, init.method ?? 'GET');
    }),
  );
  store = await import('../src/store');
  for (const key of Object.values(store.KEYS)) await store.remove(key);
  for (const queue of Object.values(store.QUEUE)) {
    for (const row of await store.allEvents(queue)) await store.removeEvent(queue, row.id!);
  }
  await store.set(store.KEYS.identityRepaired, true);
  await store.set(store.KEYS.installationId, 'inst');
  await store.set(store.KEYS.deviceSecret, 'secret');
});

describe('another tab', () => {
  it('that logs out while this one is hidden: the next person gets their chat here, asked for once', async () => {
    const document = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', document);
    vi.stubGlobal('window', new EventTarget());
    const { state, other } = await twoTabs();
    document.visibilityState = 'hidden';
    await other.reset();
    await vi.waitFor(() => expect(state.current().messages).toHaveLength(0));
    await wait();
    calls = [];
    const look = async (visibilityState: string) => {
      document.visibilityState = visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
      await wait();
    };
    await look('visible');
    expect(sentTo('/chat/sessions')).toHaveLength(1);
    await look('hidden');
    await look('visible');
    expect(sentTo('/chat/sessions')).toHaveLength(1);
  });

  it('that logs out is noticed when this page comes back from the back-forward cache', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const window = new EventTarget();
    vi.stubGlobal('window', window);
    respond = forA;
    const { inapp, other } = await twoTabs();
    window.dispatchEvent(new Event('pagehide'));
    await other.reset();
    expect(inapp.snapshot().messages).toBe(1);

    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));

    await vi.waitFor(() => expect(inapp.snapshot().messages).toBe(0));
  });

  /** A second page over the same storage. The first keeps its own modules. */
  async function twoTabs(): Promise<{ inapp: typeof import('../src/inapp'); state: typeof import('../src/chat-state'); other: Sdk }> {
    await page({ inApp: true });
    const inapp = await import('../src/inapp');
    const state = await import('../src/chat-state');
    state.publish({ config: { online: true } as never, messages: [{ id: 'of-a' }] as never });
    return { inapp, state, other: await page({ inApp: true }) };
  }
  const forA = (path: string) => (path.includes('/in-app/bundle') ? json(200, bundle('for-a')) : json(200));

  it.each([
    ['logs out', (sdk: Sdk) => sdk.reset()],
    ['logs somebody else in', (sdk: Sdk) => sdk.identify({ externalId: 'B' })],
  ])('that %s takes the last person\'s messages and chat away here', async (_, change) => {
    respond = forA;
    await store.set(store.KEYS.externalId, 'A');
    const { inapp, state, other } = await twoTabs();
    expect(inapp.pick(Date.now(), 'CUSTOM_EVENT', 'go', {})?.messageId).toBe('for-a');
    expect(state.current().messages).toHaveLength(1);
    respond = offline;

    await change(other);

    await vi.waitFor(() => {
      expect(inapp.snapshot().messages).toBe(0);
      expect(state.current().messages).toHaveLength(0);
    });
  });

  it('that logs out while this one is fetching: the next person still gets their messages here', async () => {
    vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
    vi.stubGlobal('window', new EventTarget());
    respond = forA;
    const { inapp, other } = await twoTabs();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let gets = 0;
    respond = async (path) => {
      if (!path.includes('/in-app/bundle')) return json(200);
      gets += 1;
      if (gets > 1) return json(200, bundle('for-b'));
      await held;
      return json(200, bundle('for-a'));
    };
    void inapp.refresh(true);
    await vi.waitFor(() => expect(gets).toBe(1));

    await other.reset();
    await wait();
    release();

    await vi.waitFor(() => expect(inapp.pick(Date.now(), 'CUSTOM_EVENT', 'go', {})?.messageId).toBe('for-b'));
  });

  it('is noticed when this one is looked at again, where BroadcastChannel is missing', async () => {
    vi.stubGlobal('BroadcastChannel', undefined);
    const page = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('document', page);
    vi.stubGlobal('window', new EventTarget());
    respond = forA;
    const { inapp, state, other } = await twoTabs();
    respond = offline;
    await other.reset();
    expect(inapp.snapshot().messages).toBe(1);

    page.dispatchEvent(new Event('visibilitychange'));

    await vi.waitFor(() => {
      expect(inapp.snapshot().messages).toBe(0);
      expect(state.current().messages).toHaveLength(0);
    });
  });
});

describe('events', () => {
  /** A request with a key it has seen is answered and not counted again. */
  function counting() {
    const seen = new Set<string>();
    const counted: string[] = [];
    const accept = (init: RequestInit) => {
      const key = (init.headers as Record<string, string>)['Idempotency-Key']!;
      if (seen.has(key)) return;
      seen.add(key);
      const body = JSON.parse(String(init.body)) as { events?: Body[] };
      for (const item of body.events ?? [body as Body]) counted.push(String(item.event));
    };
    return { counted, accept };
  }
  const load = async () => {
    vi.resetModules();
    return import('../src/events');
  };

  beforeEach(async () => {
    await store.set(store.KEYS.clientKey, 'pub_x');
    await store.set(store.KEYS.baseUrl, BASE_URL);
  });

  it('sent by two tabs at once are counted once', async () => {
    const { counted, accept } = counting();
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      accept(init);
      await wait(20);
      return json(202);
    });
    const [one, two] = [await load(), await load()];
    await store.addEvent(store.QUEUE.events, '{"event":"a"}', 'k1');
    const first = one.flush();
    await vi.waitFor(() => expect(counted).toEqual(['a']));
    await store.addEvent(store.QUEUE.events, '{"event":"b"}', 'k2');
    await Promise.all([first, two.flush()]);
    expect(counted).toEqual(['a', 'b']);
    expect(await store.countEvents(store.QUEUE.events)).toBe(0);
  });

  it('cut off by a navigation are sent again as they were, and newer ones after them', async () => {
    const { counted, accept } = counting();
    vi.stubGlobal('fetch', (_: string, init: RequestInit) => (accept(init), new Promise(() => {})));
    const left = await load();
    await left.enqueue('a', {});
    await vi.waitFor(() => expect(counted).toEqual(['a']));
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => (accept(init), json(202)));
    const next = await load();
    await next.enqueue('b', {});
    await next.flush();
    expect(counted).toEqual(['a', 'b']);
    expect(await store.countEvents(store.QUEUE.events)).toBe(0);
  });

  it('saved while a send is finishing go out with it', async () => {
    const turns = async (n: number) => {
      for (let i = 0; i < n; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    vi.stubGlobal('fetch', async () => json(202));
    const events = await load();
    const stuck: number[] = [];
    for (let after = 0; after < 40; after += 1) {
      await events.enqueue('a', {});
      await turns(after);
      await events.enqueue('b', {});
      await turns(80); // no flush() here: it would send what was forgotten
      if (await store.countEvents(store.QUEUE.events)) stuck.push(after);
      await events.flush();
    }
    expect(stuck).toEqual([]);
  });
});

describe('a new installation', () => {
  /** Which installation the server sends pushes to. */
  let pushesTo: unknown;
  let secrets: Map<unknown, string>;

  async function lostSecret(): Promise<void> {
    pushesTo = 'inst';
    secrets = new Map([['inst', 'lost']]);
    const subscription = { toJSON: () => ({ endpoint: ENDPOINT, keys: {} }) };
    const pushManager = { subscribe: async () => subscription, getSubscription: async () => subscription };
    vi.stubGlobal('navigator', {
      language: 'en',
      locks: new Locks().tab(),
      serviceWorker: { addEventListener: () => {}, register: async () => ({ active: {}, pushManager }) },
    });
    vi.stubGlobal('PushManager', class {});
    vi.stubGlobal('Notification', { permission: 'granted' });
    await store.remove(store.KEYS.deviceSecret);
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await store.set(store.KEYS.vapidKeyVersion, 1);
    respond = server;
  }

  const server = (path: string, body: Body): Response => {
    if (path.endsWith('/config')) return json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 });
    if (!path.endsWith(REGISTER)) return json(200);
    if (body.endpoint) pushesTo = body.installationId;
    if (secrets.has(body.installationId)) return json(200, { status: 'ACTIVE' });
    secrets.set(body.installationId, `secret-of-${String(body.installationId)}`);
    return json(200, { status: 'ACTIVE', deviceSecret: secrets.get(body.installationId) });
  };

  const expectOne = async () => {
    const id = await store.get(store.KEYS.installationId);
    expect(id).not.toBe('inst');
    expect(await store.get(store.KEYS.deviceSecret)).toBe(secrets.get(id));
    expect(pushesTo).toBe(id);
    expect(await store.get(store.KEYS.renewing)).toBeNull();
    expect(await store.get(store.KEYS.renewingSecret)).toBeNull();
  };

  it('made by one of two tabs that recover together gets the pushes', async () => {
    await lostSecret();
    // The old installation's registration from the second tab arrives last.
    let old = 0;
    respond = async (path, body) => {
      if (path.endsWith(REGISTER) && body.installationId === 'inst' && (old += 1) === 2) await wait(60);
      return server(path, body);
    };
    const load = async () => {
      await page({ serviceWorkerPath: '/sw.js' });
      return import('../src/push');
    };
    const [one, two] = [await load(), await load()];
    await Promise.all([one.registerDevice(), two.registerDevice()]);
    await wait(80);
    await expectOne();
  });

  it('whose first request never arrived is used as soon as the repeat brings its secret', async () => {
    await lostSecret();
    respond = (path, body) =>
      path.endsWith(REGISTER) && body.installationId !== 'inst' ? offline() : server(path, body);
    await page({ serviceWorkerPath: '/sw.js', inApp: true });
    const id = await store.get(store.KEYS.renewing);
    expect(id).not.toBeNull();
    respond = server;
    calls = [];
    await page({ serviceWorkerPath: '/sw.js', inApp: true });
    await expectOne();
    expect(await store.get(store.KEYS.installationId)).toBe(id);
    expect(sentTo(REGISTER).map((c) => [c.body.installationId, c.body.endpoint])).toEqual([
      [id, undefined], ['inst', ENDPOINT], [id, ENDPOINT],
    ]);
  });

  it('whose secret was lost on the way is replaced an hour later, and an opt-out made meanwhile is sent then', async () => {
    await lostSecret();
    respond = (path, body) => {
      const answer = server(path, body);
      return path.endsWith(REGISTER) && body.installationId !== 'inst' ? offline() : answer;
    };
    const sdk = await page({ serviceWorkerPath: '/sw.js', inApp: true });
    respond = server;
    expect(await sdk.optOut()).toBe(false);
    expect(sentTo('/unsubscribe')).toHaveLength(0);

    await store.set(store.KEYS.renewedAt, Date.now() - 61 * 60_000);
    await page({ serviceWorkerPath: '/sw.js', inApp: true });
    await vi.waitFor(() => expect(sentTo('/unsubscribe')).toHaveLength(1));
    await expectOne();
    expect(sentTo('/unsubscribe')[0]!.body.installationId).toBe(pushesTo);
  });
});
