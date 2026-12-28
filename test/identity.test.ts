import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Locks } from './locks';

/** Logout, a change of person, and a browser that lost its device secret, through the public functions. */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';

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
const cached = () => store.get<{ messages: { messageId: string }[] }>(store.KEYS.inAppBundle);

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
  await store.set(store.KEYS.installationId, 'inst');
  await store.set(store.KEYS.deviceSecret, 'secret');
});

describe('reset()', () => {
  it('drops the cached in-app messages before it waits for the network', async () => {
    respond = (path) => (path.includes('/in-app/bundle') ? json(200, bundle('for-a')) : json(200));
    const sdk = await page({ inApp: true });
    expect((await cached())?.messages).toHaveLength(1);

    respond = () => new Promise(() => {});
    void sdk.reset();
    await wait();

    expect(await cached()).toBeNull();
  });

  it('forgets the person and their messages in the same step as it changes the id', async () => {
    const { KEYS } = store;
    const theirs = [KEYS.externalId, KEYS.email, KEYS.phoneNumber, KEYS.sessionStartedAt, KEYS.inAppBundle];
    for (const key of theirs) await store.set(key, 'of A');

    await store.rotateAnonymousId();

    expect(await Promise.all(theirs.map((key) => store.get(key)))).toEqual(theirs.map(() => null));
  });

  it('throws away an in-app answer for the previous person that lands afterwards', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let gets = 0;
    respond = async (path) => {
      if (!path.includes('/in-app/bundle')) return json(200);
      gets += 1;
      if (gets > 1) return json(200, bundle('for-b'));
      await held;
      return json(200, bundle('for-a'));
    };
    void page({ inApp: true });
    await vi.waitFor(() => expect(gets).toBe(1));
    const sdk = await import('../src/index');
    void sdk.Arsel;
    const inapp = await import('../src/inapp');

    const cleared = inapp.clearAudience().then(() => inapp.load());
    await wait();
    release();
    await cleared;

    expect((await cached())?.messages.map((m) => m.messageId)).toEqual(['for-b']);
  });

  it('cancels a delayed in-app message of the previous person', async () => {
    respond = (path) =>
      path.includes('/in-app/bundle')
        ? json(200, { ...bundle(), messages: [message('for-a', 1)] })
        : json(200);
    const sdk = await page({ inApp: true });
    const inapp = await import('../src/inapp');
    const shown = vi.fn();
    inapp.setRenderer(shown);
    await sdk.track('go');

    await sdk.reset();
    await wait(1_200);

    expect(shown).not.toHaveBeenCalled();
  });

  it('asks for no in-app messages until the server knows about the logout, and loses no event', async () => {
    respond = (path) => (path.includes('/in-app/bundle') ? json(200, bundle('for-a')) : json(200));
    const sdk = await page({ inApp: true });
    // The registration alone fails: the server still has this browser as the previous person's.
    respond = (path) => {
      if (path.endsWith(REGISTER)) return json(500);
      return path.includes('/in-app/bundle') ? json(200, bundle('for-a')) : json(200);
    };
    calls = [];
    await sdk.reset();
    await sdk.track('browsed');
    await vi.waitFor(() => expect(sentTo('/v1/events/send')).not.toHaveLength(0));
    const inapp = await import('../src/inapp');
    await inapp.refresh();

    expect(sentTo('/in-app/bundle')).toHaveLength(0);
    expect(await cached()).toBeNull();

    respond = (path) => (path.includes('/in-app/bundle') ? json(200, bundle('for-b')) : json(200));
    await inapp.refresh();

    expect((await cached())?.messages.map((m) => m.messageId)).toEqual(['for-b']);
  });

  it('asks for no chat until the server knows about the logout', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.reset();
    const { readDevice } = await import('../src/chat-device');

    expect(await readDevice()).toBeNull();

    respond = () => json(200);
    expect(await readDevice()).toMatchObject({ installationId: 'inst' });
  });

  it('throws away a chat answer for the previous person that lands afterwards', async () => {
    await page();
    const chat = await import('../src/chat');
    const state = await import('../src/chat-state');
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const config = { online: true, texts: {}, language: 'en' };
    respond = async (path) => {
      if (path.endsWith('/chat/config')) return json(200, config);
      if (!path.endsWith('/chat/sessions')) return json(404);
      await held;
      return json(200, { online: true, conversation: { id: 'of-a', status: 'open' }, messages: [] });
    };
    const starting = chat.start({ zIndex: 1 } as never, false);
    await vi.waitFor(() => expect(sentTo('/chat/sessions')).toHaveLength(1));

    await chat.onReset();
    release();
    await starting;

    expect(state.current().conversation).toBeNull();
    chat.stop();
  });

  it('made offline, reaches the server on the next page load, once', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.reset();
    respond = () => json(200);
    calls = [];

    await page();
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    await wait();
    expect(sentTo(REGISTER)[0]!.body.anonymousId).toBe(await store.get(store.KEYS.anonymousId));

    await page();
    await wait();
    expect(sentTo(REGISTER)).toHaveLength(1);
  });

  it('reaches the server when the organization switched web push off since', async () => {
    await store.set(store.KEYS.endpoint, 'https://push.test/1');
    await store.set(store.KEYS.vapidKeyVersion, 1);
    const subscription = { toJSON: () => ({ endpoint: 'https://push.test/1', keys: {} }) };
    vi.stubGlobal('navigator', {
      language: 'en',
      serviceWorker: {
        addEventListener: () => {},
        register: async () => ({
          active: {},
          pushManager: { getSubscription: async () => subscription },
        }),
      },
    });
    vi.stubGlobal('PushManager', class {});
    vi.stubGlobal('Notification', { permission: 'granted' });
    const sdk = await page({ serviceWorkerPath: '/sw.js' });
    respond = (path, body) => json(path.endsWith(REGISTER) && body.endpoint ? 404 : 200);

    await sdk.reset();

    await vi.waitFor(async () => expect(await store.get(store.KEYS.rebindPending)).toBeNull());
    expect(sentTo(REGISTER).at(-1)!.body).not.toHaveProperty('enablementStatus');
  });

  it('twice in a row, still tells the server about the second one', async () => {
    const sdk = await page();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    respond = async (path) => {
      if (path.endsWith(REGISTER)) await held;
      return json(200);
    };
    const first = sdk.reset();
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    const second = sdk.reset();
    await wait();
    release();
    await Promise.all([first, second]);

    await vi.waitFor(async () => expect(await store.get(store.KEYS.rebindPending)).toBeNull());
    const last = sentTo(REGISTER).at(-1)!;
    expect(last.body.anonymousId).toBe(await store.get(store.KEYS.anonymousId));
  });
});

describe('identify() as somebody else', () => {
  it('without a logout first, forgets the previous person and rotates the anonymous id', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.identify({ externalId: 'A', email: 'a@example.com' });
    const anonymousOfA = await store.get(store.KEYS.anonymousId);

    await sdk.identify({ externalId: 'B' });

    const rows = await store.allEvents(store.QUEUE.events);
    const last = JSON.parse(rows.at(-1)!.body) as Body;
    expect(last).toMatchObject({ event: 'arsel.identify', external_id: 'B' });
    expect(last).not.toHaveProperty('email');
    expect(last.anonymous_id).not.toBe(anonymousOfA);
  });

  it('keeps the anonymous id for the first login and for the same person', async () => {
    const sdk = await page();
    const anonymous = await store.get(store.KEYS.anonymousId);

    await sdk.identify({ externalId: 'A' });
    await sdk.identify({ externalId: 'A', email: 'a@example.com' });

    expect(await store.get(store.KEYS.anonymousId)).toBe(anonymous);
  });
});

describe('a browser without its device secret', () => {
  /** As the backend: a secret only for an installation it has not seen. */
  function server(known: string[]) {
    respond = (path, body) => {
      if (!path.endsWith(REGISTER)) return json(200);
      const id = String(body.installationId);
      if (known.includes(id)) return json(200, { status: 'ACTIVE' });
      known.push(id);
      return json(200, { status: 'ACTIVE', deviceSecret: `secret-of-${id}` });
    };
  }

  it('comes back as a new installation, after the old one moved to the same person', async () => {
    await store.remove(store.KEYS.deviceSecret);
    server(['inst']);
    const push = await import('../src/push');
    await store.set(store.KEYS.clientKey, 'pub_x');
    await store.set(store.KEYS.baseUrl, BASE_URL);

    expect(await push.registerDevice()).toBe(true);

    const [old, renewed] = sentTo(REGISTER);
    expect(sentTo(REGISTER)).toHaveLength(2);
    expect(old!.body.installationId).toBe('inst');
    expect(renewed!.body.anonymousId).toBe(old!.body.anonymousId);
    const id = await store.get(store.KEYS.installationId);
    expect(id).toBe(renewed!.body.installationId);
    expect(await store.get(store.KEYS.deviceSecret)).toBe(`secret-of-${String(id)}`);
  });

  it('takes its push subscription along', async () => {
    await store.remove(store.KEYS.deviceSecret);
    server(['inst']);
    const subscription = {
      toJSON: () => ({ endpoint: 'https://push.test/1', keys: { p256dh: 'p', auth: 'a' } }),
    };
    vi.stubGlobal('navigator', {
      language: 'en',
      serviceWorker: {
        register: async () => ({
          active: {},
          pushManager: { subscribe: async () => subscription, getSubscription: async () => subscription },
        }),
      },
    });
    vi.stubGlobal('PushManager', class {});
    vi.stubGlobal('Notification', { permission: 'granted' });
    respond = ((inner) => (path: string, body: Body, method: string) =>
      path.endsWith('/push/web/config')
        ? json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 })
        : inner(path, body, method))(respond);
    const push = await import('../src/push');
    await store.set(store.KEYS.clientKey, 'pub_x');
    await store.set(store.KEYS.baseUrl, BASE_URL);
    await push.register('/sw.js');

    expect(await push.subscribe()).toBe(true);

    expect(sentTo(REGISTER).at(-1)!.body).toMatchObject({
      endpoint: 'https://push.test/1',
      enablementStatus: 'AUTHORIZED',
      installationId: await store.get(store.KEYS.installationId),
    });
    expect(await store.get(store.KEYS.deviceSecret)).not.toBeNull();
  });
});

describe('calls made without waiting for each other', () => {
  const sent = async () => {
    const rows = await store.allEvents(store.QUEUE.events);
    return rows.map((r) => JSON.parse(r.body) as Body);
  };
  const of = async (event: string) => (await sent()).find((e) => e.event === event)!;

  async function signedIn(): Promise<Sdk> {
    const sdk = await page();
    respond = offline;
    await sdk.identify({ externalId: 'A', email: 'a@example.com' });
    return sdk;
  }

  it('identify(B), then track() and screen(): both are B\'s', async () => {
    const sdk = await signedIn();
    const anonymousOfA = await sdk.getAnonymousId();

    void sdk.track('before');
    void sdk.identify({ externalId: 'B' });
    void sdk.track('paid');
    await sdk.screen('home');

    expect(await of('before')).toMatchObject({ external_id: 'A', anonymous_id: anonymousOfA });
    for (const name of ['paid', 'arsel.screen_view']) {
      const event = await of(name);
      expect(event.external_id).toBe('B');
      expect(event).not.toHaveProperty('email');
      expect(event.anonymous_id).not.toBe(anonymousOfA);
    }
    expect((await sent()).map((e) => e.event).slice(-4)).toEqual([
      'before', 'arsel.identify', 'paid', 'arsel.screen_view',
    ]);
  });

  it('reset(), then track(): the event is nobody\'s', async () => {
    const sdk = await signedIn();
    const anonymousOfA = await sdk.getAnonymousId();

    void sdk.reset();
    const anonymous = await sdk.getAnonymousId();
    await sdk.track('browsed');

    expect(anonymous).not.toBe(anonymousOfA);
    expect(await of('browsed')).toMatchObject({ anonymous_id: anonymous });
    expect(await of('browsed')).not.toHaveProperty('external_id');
  });

  it('reset(), then identify(B): stays B', async () => {
    const sdk = await signedIn();
    void sdk.reset();
    await sdk.identify({ externalId: 'B' });
    await sdk.track('paid');
    expect(await of('paid')).toMatchObject({ external_id: 'B' });
  });

  it('do not wait for a logout that is still on the network', async () => {
    const sdk = await signedIn();
    respond = () => new Promise(() => {});
    void sdk.reset();
    await sdk.track('browsed');
    expect(await of('browsed')).toBeDefined();
  });
});

describe('another tab', () => {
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

describe('a request that never gets an answer', () => {
  it('is given up, so it does not hold the queue for every tab', async () => {
    vi.stubGlobal('navigator', { language: 'en', locks: new Locks().tab() });
    await store.set(store.KEYS.clientKey, 'pub_x');
    await store.set(store.KEYS.baseUrl, BASE_URL);
    let hangs = true;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      calls.push({ path: url.slice(BASE_URL.length), body: {} });
      if (!hangs) return json(202);
      return new Promise((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(new DOMException('gone', 'AbortError')));
      });
    });
    const one = await import('../src/events');
    vi.resetModules();
    const two = await import('../src/events');
    await store.addEvent(store.QUEUE.events, '{"event":"a"}', 'k1');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const first = one.flush();
      const second = two.flush();
      await vi.waitUntil(async () => calls.length === 1);
      hangs = false;
      vi.advanceTimersByTime(30_000);
      await Promise.all([first, second]);
    } finally {
      vi.useRealTimers();
    }
    expect(await store.countEvents(store.QUEUE.events)).toBe(0);
  });
});

describe('optOut()', () => {
  it('while the first registration is on its way, waits for it and takes effect', async () => {
    await store.remove(store.KEYS.installationId);
    await store.remove(store.KEYS.deviceSecret);
    await store.set(store.KEYS.clientKey, 'pub_x');
    await store.set(store.KEYS.baseUrl, BASE_URL);
    let answer = (): void => {};
    const held = new Promise<void>((resolve) => {
      answer = resolve;
    });
    respond = async (path) => {
      if (!path.endsWith(REGISTER)) return json(200);
      await held;
      return json(200, { deviceSecret: 's', status: 'ACTIVE' });
    };
    const push = await import('../src/push');

    const registering = push.registerDevice();
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    const optingOut = push.optOut();
    // Long enough for an optOut() that does not wait to find no secret and give up.
    await wait();
    answer();

    expect(await optingOut).toBe(true);
    await registering;
    expect(sentTo('/unsubscribe')).toHaveLength(1);
  });
});

describe('a blank externalId', () => {
  it('stored by a released version is nobody: the first login keeps the anonymous history', async () => {
    await store.set(store.KEYS.anonymousId, 'before');
    await store.set(store.KEYS.externalId, '  ');
    const sdk = await page();
    await sdk.track('browsed');
    await sdk.identify({ externalId: 'A' });

    expect(await sdk.getAnonymousId()).toBe('before');
    expect((await sdk.diagnostics()).hasAssertedIdentity).toBe(true);
    const bodies = (await store.allEvents(store.QUEUE.events)).map((row) => JSON.stringify(row));
    const sent = [...bodies, ...sentTo('/v1/events/send').map((c) => JSON.stringify(c.body))].join();
    expect(sent).not.toContain('  ');
  });

  it('counts as not given', async () => {
    const sdk = await page();
    await sdk.identify({ externalId: 'A' });
    const anonymous = await sdk.getAnonymousId();
    await sdk.identify({ externalId: '  ' });

    expect(await sdk.getAnonymousId()).toBe(anonymous);
    expect(await store.get(store.KEYS.externalId)).toBe('A');
  });
});

describe('screen()', () => {
  it('collects nothing after a refused init(), as track()', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sdk = await page({ clientKey: 'be_secret' });
    await sdk.screen('home');
    expect(await store.countEvents(store.QUEUE.events)).toBe(0);
  });

  it('before init() waits its turn, so the install event still leads', async () => {
    await store.remove(store.KEYS.installationId);
    respond = offline;
    const sdk = await import('../src/index');
    await sdk.screen('home');
    await sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false });
    const names = (await store.allEvents(store.QUEUE.events)).map((r) => JSON.parse(r.body).event);
    expect(names).toEqual(['arsel.app_installed', 'arsel.screen_view']);
  });
});

describe('two tabs', () => {
  it('send a queued event once', async () => {
    vi.stubGlobal('navigator', { language: 'en', locks: new Locks().tab() });
    await store.set(store.KEYS.clientKey, 'pub_x');
    await store.set(store.KEYS.baseUrl, BASE_URL);
    respond = async () => {
      await wait(20);
      return json(202);
    };
    const one = await import('../src/events');
    vi.resetModules();
    const two = await import('../src/events');
    await store.addEvent(store.QUEUE.events, '{"event":"a"}', 'k1');

    await Promise.all([one.flush(), two.flush()]);

    expect(sentTo('/v1/events/send').filter((c) => c.body.event === 'a')).toHaveLength(1);
  });
});
