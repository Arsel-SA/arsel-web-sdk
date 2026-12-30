import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Logout, a change of person, and a refused or lost device secret, through the public functions. */

const BASE_URL = 'https://api.test';
const REGISTER = '/push/subscriptions';
const EVENTS = '/v1/events/send';
const ENDPOINT = 'https://push.test/1';

type Store = typeof import('../src/store');
type Sdk = typeof import('../src/index');
type Body = Record<string, unknown>;
interface Call {
  path: string;
  body: Body;
  secret?: string;
}

let store: Store;
/** What the server answers; throw to be offline. */
let respond: (call: Call) => unknown;
let calls: Call[];
let testRun = 0;

const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const offline = () => {
  throw new TypeError('offline');
};
const bundle = (id: string, trigger: Body = { type: 'CUSTOM_EVENT', eventName: 'go' }) => ({
  bundleVersion: id,
  ttlSeconds: 900,
  messages: [
    {
      campaignId: id,
      messageId: id,
      layout: 'MODAL',
      content: { headline: id },
      trigger,
      displayRules: { delaySeconds: 0 },
    },
  ],
});
const wait = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const sentTo = (part: string) => calls.filter((c) => c.path.includes(part));
const eventsIn = (body: Body) => (body.events as Body[] | undefined) ?? [body];
const sentEvents = () => sentTo(EVENTS).flatMap((c) => eventsIn(c.body));
const identifies = () => sentEvents().filter((e) => e.event === 'arsel.identify');
const settled = () =>
  vi.waitFor(async () => expect(await store.get(store.KEYS.rebindPending)).toBeNull());

/** Enough of a server for these tests: who uses which browser, and its secret. */
class Server {
  /** By anonymous id. */
  people = new Map<string, string>();
  devices = new Map<string, { anonymousId: string; secret: string }>();
  conversations = new Map<string, string>();
  /** How long after its answer an event counts. */
  lagMs = 0;
  trigger: Body | undefined;

  personOn(installationId: string): string | undefined {
    return this.people.get(this.devices.get(installationId)?.anonymousId ?? '');
  }

  answer = ({ path, body, secret }: Call): unknown => {
    if (path === EVENTS) {
      const apply = () => {
        for (const e of eventsIn(body)) {
          if (e.external_id) this.people.set(String(e.anonymous_id), String(e.external_id));
        }
      };
      if (this.lagMs) setTimeout(apply, this.lagMs);
      else apply();
      return json(202);
    }
    const id = String(body.installationId ?? new URL(path, BASE_URL).searchParams.get('installationId'));
    const device = this.devices.get(id);
    if (path.endsWith(REGISTER)) {
      const anonymousId = String(body.anonymousId);
      if (device) {
        device.anonymousId = anonymousId;
        return json(200, { status: 'ACTIVE' });
      }
      this.devices.set(id, { anonymousId, secret: `secret-of-${id}` });
      return json(200, { status: 'ACTIVE', deviceSecret: `secret-of-${id}` });
    }
    if (path.endsWith('/chat/config')) return json(200, { online: true, texts: {}, language: 'en' });
    if (!device || device.secret !== secret) return json(404);
    const person = this.personOn(id) ?? 'nobody';
    if (path.includes('/in-app/bundle')) return json(200, bundle(`for-${person}`, this.trigger));
    if (path.includes('/chat/messages?')) return json(200, { data: [] });
    if (path.endsWith('/chat/messages')) {
      if (!this.conversations.has(person)) this.conversations.set(person, 'new-thread');
      return json(200, {
        sent: { id: 'm', direction: 'in', at: '2026-11-04', kind: 'text', text: body.text, sender: { kind: 'visitor', name: null } },
        conversation: { id: this.conversations.get(person), status: 'open' },
        online: true,
        reply: null,
      });
    }
    if (path.endsWith('/chat/sessions')) {
      const thread = this.conversations.get(person);
      return json(200, {
        online: true,
        conversation: thread ? { id: thread, status: 'open' } : null,
        messages: [],
      });
    }
    return json(200);
  };
}

/** The clock, and the SDK's waits of a second and more, pass fifty times as fast. */
function fast(): void {
  const real = setTimeout;
  const now = Date.now;
  const start = now();
  vi.spyOn(Date, 'now').mockImplementation(() => start + (now() - start) * 50);
  vi.stubGlobal('setTimeout', (run: () => void, ms = 0) => real(run, ms >= 1_000 ? ms / 50 : ms));
}

const shownMessages = async () =>
  (await store.get<{ messages: Body[] }>(store.KEYS.inAppBundle))?.messages.map((m) => m.messageId);

function later(ms: number): void {
  const now = Date.now;
  vi.spyOn(Date, 'now').mockImplementation(() => now() + ms);
}

/** A page somebody looks at. Returns what fires its events, and the messages drawn on it. */
function onScreen() {
  const target = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  vi.stubGlobal('window', target);
  vi.stubGlobal('document', target);
  const drawn: string[] = [];
  vi.doMock('../src/inapp-view', () => ({
    render: (message: { messageId: string }, _: unknown, on: { onImpression: () => void }) => {
      drawn.push(message.messageId);
      on.onImpression();
      return { close: () => {} };
    },
  }));
  return { drawn, fire: (event: string) => target.dispatchEvent(new Event(event)) };
}

const queueAnswer = () =>
  store.addEvent(store.QUEUE.inAppBeacons, JSON.stringify({ messageId: 'm', eventType: 'submitted' }));

/** A page load: the modules start over, what is stored stays. */
async function page(config: Body = {}): Promise<Sdk> {
  vi.resetModules();
  store = await import('../src/store');
  const sdk = await import('../src/index');
  await sdk.init({ clientKey: 'pub_x', baseUrl: BASE_URL, inApp: false, chat: false, ...config });
  return sdk;
}

function withPush(): void {
  const subscription = {
    toJSON: () => ({ endpoint: ENDPOINT, keys: { p256dh: 'p', auth: 'a' } }),
  };
  vi.stubGlobal('navigator', {
    language: 'en',
    serviceWorker: {
      addEventListener: () => {},
      register: async () => ({
        active: {},
        pushManager: { subscribe: async () => subscription, getSubscription: async () => subscription },
      }),
    },
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('Notification', { permission: 'granted' });
}

/** What version 1.3.1 leaves behind for somebody logged in as `externalId`. */
async function olderVersion(externalId: string | null, anonymousId = 'anon-old'): Promise<void> {
  await store.remove(store.KEYS.identityRepaired);
  await store.set(store.KEYS.anonymousId, anonymousId);
  if (externalId) await store.set(store.KEYS.externalId, externalId);
}

beforeEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.doUnmock('../src/inapp-view');
  vi.resetModules();
  calls = [];
  respond = () => json(200);
  // What a page of an earlier test still planned does not run in this one.
  const run = (testRun += 1);
  const real = setTimeout;
  vi.stubGlobal('setTimeout', (then: () => void, ms = 0) => real(() => run === testRun && then(), ms));
  vi.stubGlobal('navigator', { language: 'en' });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit = {}) => {
      const call: Call = {
        path: url.slice(BASE_URL.length),
        body: init.body ? (JSON.parse(String(init.body)) as Body) : {},
        secret: (init.headers as Record<string, string>)['X-Arsel-Device-Auth'],
      };
      calls.push(call);
      return respond(call);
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

describe('identify() as somebody else', () => {
  it('forgets the last person and changes the anonymous id, also offline', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.identify({ externalId: 'A', email: 'a@example.com' });
    const before = await sdk.getAnonymousId();

    await sdk.identify({ externalId: 'B' });

    const last = JSON.parse((await store.allEvents(store.QUEUE.events)).at(-1)!.body) as Body;
    expect(last).toMatchObject({ event: 'arsel.identify', external_id: 'B' });
    expect(last).not.toHaveProperty('email');
    expect(last.anonymous_id).not.toBe(before);
    expect(await store.get(store.KEYS.rebindPending)).toBe(last.anonymous_id);
  });

  it('keeps the anonymous id for a first login, the same person and a blank id', async () => {
    const sdk = await page();
    const before = await sdk.getAnonymousId();
    await sdk.identify({ externalId: 'A' });
    await sdk.identify({ externalId: 'A', email: 'a@example.com' });
    await sdk.identify({ externalId: '  ', email: 'a@example.com' });
    expect(await sdk.getAnonymousId()).toBe(before);
    expect(await store.get(store.KEYS.externalId)).toBe('A');
  });

  it('registers the browser again and shows the new person their own messages', async () => {
    const server = new Server();
    server.people.set('anon-old', 'A');
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    await store.set(store.KEYS.anonymousId, 'anon-old');
    await store.set(store.KEYS.externalId, 'A');
    const sdk = await page({ inApp: true });

    await sdk.identify({ externalId: 'B' });

    expect(server.personOn('inst')).toBe('B');
    const cached = await store.get<{ messages: Body[] }>(store.KEYS.inAppBundle);
    expect(cached!.messages.map((m) => m.messageId)).toEqual(['for-B']);
  });

  it('stores the new person in the step that forgets the last one', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.identify({ externalId: 'A' });
    // Seen from another tab, at every moment in between.
    const seen = new Set<unknown>();
    const change = sdk.identify({ externalId: 'B', email: 'b@example.com' });
    for (let i = 0; i < 30; i += 1) seen.add(await store.get(store.KEYS.externalId));
    await change;
    expect([...seen].filter((id) => id !== 'A' && id !== 'B')).toEqual([]);
  });

  it('loads messages and chat again once the server had time to apply the login', async () => {
    fast();
    const server = new Server();
    server.lagMs = 30;
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    server.conversations.set('B', 'thread-of-B');
    respond = server.answer;
    await store.set(store.KEYS.anonymousId, 'anon-old');
    const sdk = await page({ inApp: true, chat: true });
    const chat = await import('../src/chat');
    await sdk.identify({ externalId: 'B' });
    expect(await shownMessages()).toEqual(['for-nobody']);

    await vi.waitFor(async () => expect(await shownMessages()).toEqual(['for-B']));
    await vi.waitFor(() => expect(chat.snapshot().conversation?.id).toBe('thread-of-B'));
    await vi.waitFor(async () => expect(await store.get(store.KEYS.reloadAfter)).toBeNull());
    const fetches = sentTo('/in-app/bundle').length;
    await sdk.identify({ externalId: 'B' });
    await wait(150);
    // The same person again: one fetch, as for every identify().
    expect(sentTo('/in-app/bundle')).toHaveLength(fetches + 1);
    chat.stop();
  });

  it('leaves that second load to the next page when this one closes first', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    const sdk = await page({ inApp: true });
    await sdk.identify({ externalId: 'B' });
    await sdk.flushNow();
    expect(await store.get(store.KEYS.reloadAfter)).not.toBeNull();
    calls = [];
    fast();
    await page({ inApp: true });
    await vi.waitFor(() => expect(sentTo('/in-app/bundle')).toHaveLength(1));
    await vi.waitFor(async () => expect(await store.get(store.KEYS.reloadAfter)).toBeNull());
  });

  it.each(['online', 'visibilitychange'])('repeats that second load until it worked, on %s', async (event) => {
    fast();
    const { fire } = onScreen();
    const server = new Server();
    server.lagMs = 30;
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    await store.set(store.KEYS.anonymousId, 'anon-old');
    const sdk = await page({ inApp: true });
    await sdk.identify({ externalId: 'B' });
    respond = (call) => (call.path.includes('/in-app/bundle') ? json(500) : server.answer(call));
    const before = sentTo('/in-app/bundle').length;
    await vi.waitFor(() => expect(sentTo('/in-app/bundle')).toHaveLength(before + 1));
    await wait();
    expect(await store.get(store.KEYS.reloadAfter)).not.toBeNull();

    respond = server.answer;
    fire(event);
    await vi.waitFor(async () => expect(await shownMessages()).toEqual(['for-B']));
    await vi.waitFor(async () => expect(await store.get(store.KEYS.reloadAfter)).toBeNull());
  });

  it('repeats it also when only the chat did not answer', async () => {
    fast();
    const sdk = await page({ inApp: true, chat: true });
    const chat = await import('../src/chat');
    respond = ({ path }) => {
      if (path.endsWith('/chat/config')) return json(200, { online: true, texts: {}, language: 'en' });
      return path.endsWith('/chat/sessions') ? json(500) : json(200, bundle('x'));
    };
    await chat.start({ zIndex: 1 }, false);
    calls = [];
    await sdk.identify({ externalId: 'B' });
    await vi.waitFor(() => expect(sentTo('/chat/sessions')).toHaveLength(1));
    await wait();
    expect(await store.get(store.KEYS.reloadAfter)).not.toBeNull();
    chat.stop();
  });

  it('is still due when messages had not started by then', async () => {
    await store.remove(store.KEYS.deviceSecret);
    await store.set(store.KEYS.reloadAfter, 1);
    fast();
    respond = () => new Promise(() => {});
    void page({ inApp: true });
    await wait(300);
    expect(await store.get(store.KEYS.reloadAfter)).toBe(1);
  });

  it('a load for an older login leaves the one for a newer login due', async () => {
    fast();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const sdk = await page({ inApp: true });
    respond = async ({ path }) => {
      if (path.includes('/in-app/bundle')) await held;
      return json(200, bundle('x'));
    };
    calls = [];
    await store.set(store.KEYS.reloadAfter, 1);
    const push = await import('../src/push');
    await push.reloadSoon();
    await vi.waitFor(() => expect(sentTo('/in-app/bundle')).toHaveLength(1));
    await store.set(store.KEYS.reloadAfter, 2);
    release();
    await wait();
    expect(await store.get(store.KEYS.reloadAfter)).toBe(2);
    void sdk;
  });

  it('keeps the messages loaded before it for a minute only', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    const sdk = await page({ inApp: true });
    const inapp = await import('../src/inapp');
    const fetches = () => sentTo('/in-app/bundle').length;
    await sdk.identify({ externalId: 'B' });
    const first = fetches();
    await inapp.refresh();
    expect(fetches()).toBe(first);
    later(61_000);
    await inapp.refresh();
    expect(fetches()).toBe(first + 1);
    // The load that settles it is kept as long as the server says, also when nothing changed.
    respond = (call) =>
      call.path.includes('/in-app/bundle') ? new Response(null, { status: 304 }) : server.answer(call);
    await vi.waitFor(async () => expect(await store.get(store.KEYS.reloadAfter)).toBeNull(), 4_500);
    const settledAt = fetches();
    later(61_000);
    await inapp.refresh();
    expect(fetches()).toBe(settledAt);
  });

  it('applies before the calls made after it, awaited or not', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.identify({ externalId: 'A', email: 'a@example.com' });
    void sdk.track('before');
    void sdk.identify({ externalId: 'B' });
    void sdk.screen('home');
    await sdk.track('paid');
    const rows = (await store.allEvents(store.QUEUE.events)).map((r) => JSON.parse(r.body) as Body);
    expect(rows.find((e) => e.event === 'before')).toMatchObject({ external_id: 'A' });
    for (const name of ['arsel.screen_view', 'paid']) {
      const event = rows.find((e) => e.event === name)!;
      expect(event.external_id).toBe('B');
      expect(event).not.toHaveProperty('email');
    }
  });
});

describe('reset()', () => {
  it('made offline, is finished by the next page, once', async () => {
    const sdk = await page();
    respond = offline;
    await sdk.reset();
    respond = () => json(200);
    calls = [];
    await page();
    await settled();
    await page();
    await wait();
    expect(sentTo(REGISTER)).toHaveLength(1);
    expect(sentTo(REGISTER)[0]!.body.anonymousId).toBe(await store.get(store.KEYS.anonymousId));
  });

  it('asks for no messages and no chat until the server confirmed it', async () => {
    const sdk = await page({ inApp: true });
    respond = ({ path }) => json(path.endsWith(REGISTER) ? 500 : 200, bundle('for-a'));
    calls = [];
    await sdk.reset();
    const { readDevice } = await import('../src/chat-device');
    expect(await readDevice()).toBeNull();
    expect(sentTo('/in-app/bundle')).toHaveLength(0);

    respond = () => json(200, bundle('for-b'));
    later(5_000);
    expect(await readDevice()).toMatchObject({ installationId: 'inst' });
  });

  it.each(['online', 'visibilitychange'])('made offline, is finished on %s', async (event) => {
    const target = Object.assign(new EventTarget(), { visibilityState: 'visible' });
    vi.stubGlobal('window', target);
    vi.stubGlobal('document', target);
    const sdk = await page();
    respond = offline;
    await sdk.reset();
    respond = () => json(200);
    target.dispatchEvent(new Event(event));
    await settled();
  });

  it('gives up a registration without an answer, and tries again', async () => {
    const sdk = await page();
    fast();
    respond = ({ path }) =>
      path.endsWith(REGISTER) && sentTo(REGISTER).length === 1 ? new Promise(() => {}) : json(200);
    await sdk.reset();
    await settled();
    expect(sentTo(REGISTER)).toHaveLength(2);
  });

  it.each(['identify', 'reset'] as const)('a refused one does not hold back the next %s()', async (next) => {
    const sdk = await page();
    respond = ({ path }) => json(path.endsWith(REGISTER) ? 404 : 200);
    await sdk.reset();
    respond = () => json(200);
    await (next === 'identify' ? sdk.identify({ externalId: 'B' }) : sdk.reset());
    expect(await store.get(store.KEYS.rebindPending)).toBeNull();
  });

  it('waits as long as the server asks for, whatever tries again', async () => {
    const sdk = await page({ inApp: true });
    const inapp = await import('../src/inapp');
    const push = await import('../src/push');
    calls = [];
    respond = ({ path }) =>
      path.endsWith(REGISTER)
        ? new Response('{}', { status: 429, headers: { 'retry-after': '60' } })
        : json(200);
    await sdk.reset();
    await inapp.refresh(true);
    await sdk.reset();
    await sdk.identify({ externalId: 'B' });
    await push.rebind();
    expect(sentTo(REGISTER)).toHaveLength(1);
  });

  it('finished by another tab, brings the messages back here', async () => {
    fast();
    const sdk = await page({ inApp: true });
    respond = ({ path }) => (path.endsWith(REGISTER) ? json(500) : json(200, bundle('for-nobody')));
    await sdk.reset();
    expect(await shownMessages()).toBeUndefined();
    await store.remove(store.KEYS.rebindPending);
    await vi.waitFor(async () => expect(await shownMessages()).toEqual(['for-nobody']));
  });

  it('leaves one chat stream, and shows nothing it still brings', async () => {
    const streams: { closed: boolean; onmessage?: (e: { data: string }) => void }[] = [];
    vi.stubGlobal('EventSource', class {
      closed = false;
      constructor() {
        streams.push(this);
      }
      close(): void {
        this.closed = true;
      }
    });
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = async (call) => {
      await wait(5);
      return call.path.endsWith('/stream-ticket') ? json(200, { ticket: 't' }) : server.answer(call);
    };
    const sdk = await page({ chat: true });
    const chat = await import('../src/chat');
    await vi.waitFor(() => expect(sentTo('/chat/sessions')).toHaveLength(1));
    server.conversations.set('nobody', 'thread');
    await Promise.all([sdk.openChat(), sdk.openChat()]);
    await wait();
    expect(streams).toHaveLength(1);

    await sdk.reset();
    expect(streams.every((s) => s.closed)).toBe(true);
    const line = { id: 'late', direction: 'out', at: '2026-11-04', kind: 'text', text: 'x', sender: { kind: 'agent', name: null } };
    streams[0]!.onmessage!({ data: JSON.stringify({ event: 'message', data: line }) });
    expect(chat.snapshot().messages).toEqual([]);
    chat.stop();
  });

  it.each([
    ['a sent line', '/messages', (c: typeof import('../src/chat')) => c.send('hello')],
    ['the form', '/leads', (c: typeof import('../src/chat')) => c.submitLead({ email: 'a@example.com', consent: true })],
  ])('throws away the answer to %s of the last person', async (_what, path, act) => {
    await page();
    const chat = await import('../src/chat');
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const line = { id: 'm', direction: 'in', at: '2026-11-04', kind: 'text', text: 'hello', sender: { kind: 'visitor', name: null } };
    respond = async (call) => {
      if (call.path.endsWith('/chat/config')) return json(200, { online: true, texts: {}, language: 'en' });
      if (!call.path.endsWith(`/chat${path}`)) return json(404);
      await held;
      return json(200, { sent: line, conversation: { id: 'of-a', status: 'open' }, online: true, reply: null });
    };
    await store.set(store.KEYS.renewedAt, Date.now());
    await chat.start({ zIndex: 1 }, false);
    const acting = act(chat);
    await vi.waitFor(() => expect(sentTo(`/chat${path}`)).toHaveLength(1));
    await chat.onReset();
    release();
    expect(await acting).toBe(false);
    expect(chat.snapshot()).toMatchObject({ conversation: null, messages: [], identified: false });
    expect(await store.get(store.KEYS.email)).toBeNull();
    chat.stop();
  });

  it('throws away an in-app answer for the last person that lands afterwards', async () => {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async ({ path }) => {
      if (!path.includes('/in-app/bundle')) return json(200);
      if (sentTo('/in-app/bundle').length > 1) return json(500);
      await held;
      return json(200, bundle('for-a'));
    };
    void page({ inApp: true });
    await vi.waitFor(() => expect(sentTo('/in-app/bundle')).toHaveLength(1));
    const inapp = await import('../src/inapp');
    const cleared = inapp.clearAudience().then(() => inapp.load());
    await wait();
    release();
    await cleared;
    expect(sentTo('/in-app/bundle')).toHaveLength(2);
    expect(await store.get(store.KEYS.inAppBundle)).toBeNull();
  });

  it('throws away a chat answer for the last person that lands afterwards', async () => {
    await page();
    const chat = await import('../src/chat');
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async ({ path }) => {
      if (path.endsWith('/chat/config')) return json(200, { online: true, texts: {}, language: 'en' });
      await held;
      return json(200, { online: true, conversation: { id: 'of-a', status: 'open' }, messages: [] });
    };
    const starting = chat.start({ zIndex: 1 }, false);
    await vi.waitFor(() => expect(sentTo('/chat/sessions')).toHaveLength(1));
    await chat.onReset();
    release();
    await starting;
    expect(chat.snapshot().conversation).toBeNull();
    chat.stop();
  });

  it('does not send a chat line of the last person for the next one', async () => {
    await store.remove(store.KEYS.deviceSecret);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async ({ path }) => {
      if (path.endsWith('/chat/config')) return json(200, { online: true, texts: {}, language: 'en' });
      if (path.endsWith(REGISTER)) await held;
      return json(200, { deviceSecret: 's' });
    };
    await page();
    const chat = await import('../src/chat');
    await chat.start({ zIndex: 1 }, false);
    const sending = chat.send('hello');
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    await chat.onReset();
    release();
    expect(await sending).toBe(false);
    expect(sentTo('/chat/messages')).toHaveLength(0);
    chat.stop();
  });

  it('registers again when a registration for the last person was confirmed after it', async () => {
    await store.remove(store.KEYS.deviceSecret);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async ({ path }) => {
      if (path.endsWith(REGISTER) && sentTo(REGISTER).length === 1) await held;
      return json(200, { deviceSecret: 's' });
    };
    const sdk = await page();
    const push = await import('../src/push');
    const first = push.registerDevice();
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    const logout = sdk.reset();
    await wait();
    release();
    await Promise.all([first, logout]);
    await settled();
    expect(sentTo(REGISTER).at(-1)!.body.anonymousId).toBe(await store.get(store.KEYS.anonymousId));
  });

  it('drops the in-app answers of the last person that were not sent', async () => {
    const sdk = await page();
    const inapp = await import('../src/inapp');
    await queueAnswer();
    await sdk.reset();
    await inapp.flushBeacons();
    expect(sentTo('/in-app/events')).toHaveLength(0);
    expect(await inapp.pendingBeaconCount()).toBe(0);
  });

  it('drops those a delivery had already read', async () => {
    const sdk = await page();
    const inapp = await import('../src/inapp');
    for (let i = 0; i < 60; i += 1) await queueAnswer();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async ({ path }) => {
      if (path.endsWith('/in-app/events')) await held;
      return json(200);
    };
    const sending = inapp.flushBeacons();
    await vi.waitFor(() => expect(sentTo('/in-app/events')).toHaveLength(1));
    await sdk.reset();
    release();
    await sending;
    expect(sentTo('/in-app/events')).toHaveLength(1);
  });

  it('after a server error, nothing registers for five seconds', async () => {
    const sdk = await page({ inApp: true });
    const inapp = await import('../src/inapp');
    calls = [];
    respond = ({ path }) => json(path.endsWith(REGISTER) ? 500 : 200);
    await sdk.reset();
    await inapp.refresh(true);
    await sdk.reset();
    expect(sentTo(REGISTER)).toHaveLength(1);
    later(5_000);
    await inapp.refresh(true);
    expect(sentTo(REGISTER)).toHaveLength(2);
  });

  it('a chat line written in those five seconds is sent after them', async () => {
    fast();
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    const sdk = await page({ chat: true });
    const chat = await import('../src/chat');
    await vi.waitFor(() => expect(chat.snapshot().config).not.toBeNull());
    respond = (call) =>
      call.path.endsWith(REGISTER) && sentTo(REGISTER).length === 1 ? json(500) : server.answer(call);
    await sdk.reset();
    expect(await chat.send('hello')).toBe(true);
    const paths = calls.map((c) => c.path);
    expect(paths.findLastIndex((p) => p.endsWith(REGISTER)))
      .toBeLessThan(paths.findIndex((p) => p.endsWith('/chat/messages')));
    chat.stop();
  });

  it('a chat line does not wait for a longer time the server asked for', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    const sdk = await page({ chat: true });
    const chat = await import('../src/chat');
    await vi.waitFor(() => expect(chat.snapshot().config).not.toBeNull());
    respond = (call) =>
      call.path.endsWith(REGISTER)
        ? new Response('{}', { status: 429, headers: { 'retry-after': '60' } })
        : server.answer(call);
    await sdk.reset();
    expect(await chat.send('hello')).toBe(false);
    chat.stop();
  });

  it('promptForPush() waits those five seconds out', async () => {
    withPush();
    vi.stubGlobal('Notification', { permission: 'granted', requestPermission: async () => 'granted' });
    const sdk = await page({ serviceWorkerPath: '/sw.js' });
    fast();
    respond = ({ path }) => {
      if (path.endsWith(REGISTER) && sentTo(REGISTER).length === 1) return json(500);
      return json(200, path.endsWith('/push/web/config') ? { vapidPublicKey: 'AQIDBA', keyVersion: 1 } : {});
    };
    await sdk.reset();
    expect(await sdk.promptForPush()).toBe(true);
  });

  it('a refused secret met in those five seconds can still be replaced after them', async () => {
    const sdk = await page();
    const push = await import('../src/push');
    respond = ({ path }) => json(path.endsWith(REGISTER) ? 500 : 200);
    await sdk.reset();
    expect(await push.recoverSecret('secret')).toBe(false);
    expect(await store.get(store.KEYS.renewedAt)).toBeNull();
  });

  it('calls that wait for their turn share it', async () => {
    await page();
    const push = await import('../src/push');
    expect(push.rebind()).toBe(push.rebind(true));
    await push.rebind();
  });

  it('many calls share one registration while an earlier one has no answer', async () => {
    const sdk = await page({ inApp: true });
    fast();
    respond = ({ path }) => (path.endsWith(REGISTER) ? new Promise(() => {}) : json(200));
    const all = Promise.all([
      sdk.reset(),
      sdk.identify({ externalId: 'A' }),
      sdk.identify({ externalId: 'B' }),
      sdk.reset(),
      sdk.identify({ externalId: 'C' }),
    ]);
    await all;
    expect(sentTo(REGISTER).length).toBeLessThanOrEqual(2);
  });

  it('a call during a registration that is then refused is still asked for', async () => {
    const sdk = await page();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    respond = async ({ path }) => {
      if (!path.endsWith(REGISTER) || sentTo(REGISTER).length > 1) return json(200);
      await held;
      return json(404);
    };
    const first = sdk.reset();
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    const second = sdk.identify({ externalId: 'B' });
    await wait();
    release();
    await Promise.all([first, second]);
    expect(await store.get(store.KEYS.rebindPending)).toBeNull();
  });

  it('is finished where the organization switched web push off since', async () => {
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await store.set(store.KEYS.vapidKeyVersion, 1);
    withPush();
    const sdk = await page({ serviceWorkerPath: '/sw.js' });
    respond = ({ path, body }) => json(path.endsWith(REGISTER) && body.endpoint ? 404 : 200);
    await sdk.reset();
    await settled();
    expect(sentTo(REGISTER).at(-1)!.body).not.toHaveProperty('enablementStatus');
  });
});

describe('state written by an older version', () => {
  /** `B` logged in after `A` without a logout: the browser is still registered as A's. */
  function stuck(): Server {
    const server = new Server();
    server.people.set('anon-old', 'A');
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    return server;
  }

  it('is repaired once, and keeps what belongs to the person', async () => {
    const server = stuck();
    await olderVersion('B');
    await store.set(store.KEYS.email, 'b@example.com');
    await store.set(store.KEYS.sessionStartedAt, 5);
    await store.set(store.KEYS.inAppState, { m: { shown: 1, lastShownAtMs: 1, lastSeenInBundleAtMs: Date.now() } });
    await store.set(store.KEYS.inAppBundle, bundle('for-A'));

    await page();
    await settled();

    const repaired = await store.get(store.KEYS.anonymousId);
    expect(repaired).not.toBe('anon-old');
    expect(server.personOn('inst')).toBe('B');
    expect(identifies()).toHaveLength(1);
    expect(identifies()[0]).toMatchObject({ external_id: 'B', email: 'b@example.com', anonymous_id: repaired });
    expect(await store.get(store.KEYS.sessionStartedAt)).toBe(5);
    expect(await store.get(store.KEYS.inAppState)).not.toBeNull();
    expect(await store.get(store.KEYS.inAppBundle)).toBeNull();

    calls = [];
    await page();
    await wait();
    expect(calls.map((c) => c.path)).toEqual([]);
    expect(await store.get(store.KEYS.anonymousId)).toBe(repaired);
  });

  it('is repaired by one of two pages that start together', async () => {
    await olderVersion('B');
    const ids = [store.repairIdentity(), store.repairIdentity()].map((repair) =>
      repair.then(() => store.get(store.KEYS.anonymousId)));
    const [one, two] = await Promise.all(ids);
    expect(one).not.toBe('anon-old');
    expect(two).toBe(one);
    expect(await store.get(store.KEYS.rebindPending)).toBe(one);
  });

  it.each([null, '  '])('is only marked when nobody is logged in (%j)', async (externalId) => {
    await olderVersion(externalId);
    // The chat form stores one without a login.
    await store.set(store.KEYS.email, 'visitor@example.com');
    await page();
    await wait();
    expect(await store.get(store.KEYS.anonymousId)).toBe('anon-old');
    expect(calls).toHaveLength(0);
  });

  it('registers again at the first login after the update, once', async () => {
    await olderVersion(null);
    const sdk = await page();
    await sdk.identify({ externalId: 'B' });
    await sdk.identify({ externalId: 'B' });
    expect(sentTo(REGISTER).map((c) => c.body.anonymousId)).toEqual(['anon-old']);
  });

  it('registers once also for logins with an email address only', async () => {
    await olderVersion(null);
    const sdk = await page();
    await sdk.identify({ email: 'b@example.com' });
    await sdk.identify({ email: 'b@example.com' });
    expect(sentTo(REGISTER)).toHaveLength(1);
  });

  it('a logout before that login leaves nothing to do at the login', async () => {
    await olderVersion(null);
    const sdk = await page();
    await sdk.reset();
    await sdk.identify({ externalId: 'B' });
    expect(sentTo(REGISTER)).toHaveLength(1);
  });

  it('sends nothing in a browser that never registered', async () => {
    await olderVersion('B');
    await store.remove(store.KEYS.installationId);
    await store.remove(store.KEYS.deviceSecret);
    await page();
    await settled();
    await wait();
    expect(await store.get(store.KEYS.anonymousId)).not.toBe('anon-old');
    expect(calls).toHaveLength(0);
  });

  it('does not hold back init() and track() while it waits for an answer', async () => {
    await olderVersion('B');
    respond = ({ path }) => (path === EVENTS ? json(202) : new Promise(() => {}));
    const sdk = await page({ inApp: true });
    await sdk.track('paid');
    await sdk.flushNow();
    expect(sentEvents().map((e) => e.event)).toContain('paid');
  });

  it('is repaired offline and finished later', async () => {
    const server = stuck();
    await olderVersion('B');
    respond = offline;
    await page();
    await wait();
    const repaired = await store.get(store.KEYS.anonymousId);
    expect(await store.get(store.KEYS.rebindPending)).toBe(repaired);
    respond = server.answer;
    await page();
    await settled();
    expect(await store.get(store.KEYS.anonymousId)).toBe(repaired);
    expect(server.personOn('inst')).toBe('B');
  });

  it('stays opted out', async () => {
    await olderVersion('B');
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await store.set(store.KEYS.vapidKeyVersion, 1);
    await store.set(store.KEYS.subscriptionStatus, 'REVOKED');
    withPush();
    respond = ({ path }) =>
      path.endsWith('/push/web/config')
        ? json(200, { vapidPublicKey: 'AQIDBA', keyVersion: 1 })
        : json(200, path.endsWith(REGISTER) ? { status: 'REVOKED' } : {});
    const sdk = await page({ serviceWorkerPath: '/sw.js' });
    await settled();
    expect(sentTo(REGISTER)).toHaveLength(1);
    expect((await sdk.diagnostics()).isSubscribed).toBe(false);
  });

  it('with a lost secret too, sends the identity before the new installation', async () => {
    const server = stuck();
    await olderVersion('B');
    await store.remove(store.KEYS.deviceSecret);
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await store.set(store.KEYS.vapidKeyVersion, 1);
    withPush();

    await page({ serviceWorkerPath: '/sw.js' });
    await settled();

    const order = calls
      .filter((c) => c.path === EVENTS || c.path.endsWith(REGISTER))
      .map((c) => (c.path === EVENTS ? 'identity' : c.body.installationId === 'inst' ? 'old' : 'new'));
    expect(order.slice(0, 3)).toEqual(['old', 'identity', 'new']);
    const id = (await store.get<string>(store.KEYS.installationId))!;
    expect(id).not.toBe('inst');
    expect(server.personOn(id)).toBe('B');
    expect(sentTo(REGISTER).at(-1)!.body).toMatchObject({ installationId: id, endpoint: ENDPOINT });
    expect(await store.get(store.KEYS.deviceSecret)).toBe(`secret-of-${id}`);
  });

  it('makes no new installation while the identity cannot be delivered', async () => {
    const server = stuck();
    await olderVersion('B');
    await store.remove(store.KEYS.deviceSecret);
    respond = (call) => (call.path === EVENTS ? json(503) : server.answer(call));
    await page();
    await vi.waitFor(() => expect(sentTo(EVENTS)).not.toHaveLength(0));
    await wait();
    expect(sentTo(REGISTER).map((c) => c.body.installationId)).toEqual(['inst']);
    expect(await store.get(store.KEYS.rebindPending)).not.toBeNull();
  });

  it.each([429, 503])('chat works, and the thread comes back, while events answer %i', async (code) => {
    fast();
    const server = new Server();
    server.lagMs = 30;
    server.people.set('anon-old', 'B');
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    server.conversations.set('B', 'thread-of-B');
    respond = (call) => (call.path === EVENTS ? json(code) : server.answer(call));
    await olderVersion('B');
    const sdk = await page({ chat: true });
    const chat = await import('../src/chat');
    await vi.waitFor(() => expect(sentTo('/chat/sessions')).toHaveLength(1));
    await chat.send('hello');
    expect(chat.snapshot().conversation?.id).toBe('new-thread');

    respond = server.answer;
    (await import('../src/events')).resetRetryPacing();
    await sdk.flushNow();

    await vi.waitFor(() => expect(chat.snapshot().conversation?.id).toBe('thread-of-B'));
    expect(server.personOn('inst')).toBe('B');
    chat.stop();
  });
});

describe('an app-open message', () => {
  const repairing = async (): Promise<Server> => {
    fast();
    const server = new Server();
    server.lagMs = 30;
    server.trigger = { type: 'APP_OPEN' };
    server.people.set('anon-old', 'B');
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = server.answer;
    await olderVersion('B');
    return server;
  };

  it('waits after the update for the messages of the person', async () => {
    await repairing();
    const { drawn, fire } = onScreen();
    await page({ inApp: true });
    await settled();
    fire('visibilitychange');
    await vi.waitFor(() => expect(drawn).toEqual(['for-B']));
    await wait(150);
    expect(drawn).toEqual(['for-B']);
  });

  it('also when the registration is late', async () => {
    const server = await repairing();
    respond = (call) =>
      call.path.endsWith(REGISTER) && sentTo(REGISTER).length <= 4 ? json(500) : server.answer(call);
    const { drawn } = onScreen();
    await page({ inApp: true });
    await vi.waitFor(() => expect(drawn).toEqual(['for-B']), 4_000);
  });

  it('also on the next page, whatever the last one kept', async () => {
    const server = await repairing();
    await store.set(store.KEYS.identityRepaired, true);
    server.people.set('anon-old', 'B');
    await store.set(store.KEYS.inAppBundle, { ...bundle('for-nobody', server.trigger), fetchedAtMs: Date.now() });
    await store.set(store.KEYS.reloadAfter, 1);
    const { drawn } = onScreen();
    await page({ inApp: true });
    await vi.waitFor(() => expect(drawn).toEqual(['for-B']));
  });

  it('is not shown while the identity cannot be delivered', async () => {
    const server = await repairing();
    respond = (call) => (call.path === EVENTS ? json(400 + 29) : server.answer(call));
    const { drawn } = onScreen();
    await page({ inApp: true });
    await settled();
    await wait(200);
    expect(await shownMessages()).toEqual(['for-nobody']);
    expect(drawn).toEqual([]);
  });

  it('is not shown from the messages loaded before, when the load after it fails', async () => {
    const server = await repairing();
    respond = (call) =>
      call.path.includes('/in-app/bundle') && sentTo('/in-app/bundle').length > 1 ? json(500) : server.answer(call);
    const { drawn } = onScreen();
    await page({ inApp: true });
    await vi.waitFor(() => expect(sentTo('/in-app/bundle')).toHaveLength(2));
    await wait();
    expect(drawn).toEqual([]);
  });

  it('is not shown on a page out of sight by then', async () => {
    await repairing();
    const { drawn } = onScreen();
    await page({ inApp: true });
    Object.assign(document, { visibilityState: 'hidden' });
    await vi.waitFor(async () => expect(await store.get(store.KEYS.reloadAfter)).not.toBeNull());
    await vi.waitFor(async () => expect(await store.get(store.KEYS.reloadAfter)).toBeNull());
    await wait();
    expect(drawn).toEqual([]);
  });

  it('shows after a late logout, and where nothing changed', async () => {
    const server = await repairing();
    await store.set(store.KEYS.identityRepaired, true);
    await store.remove(store.KEYS.externalId);
    await store.set(store.KEYS.anonymousId, 'anon-new');
    await store.set(store.KEYS.rebindPending, 'anon-new');
    respond = (call) =>
      call.path.endsWith(REGISTER) && sentTo(REGISTER).length === 1 ? json(500) : server.answer(call);
    const { drawn } = onScreen();
    await page({ inApp: true });
    await vi.waitFor(() => expect(drawn).toEqual(['for-nobody']));
    await store.remove(store.KEYS.inAppState);
    await store.remove(store.KEYS.inAppSession);
    await page({ inApp: true });
    await vi.waitFor(() => expect(drawn).toHaveLength(2));
  });

  it('shows after a refused secret was replaced', async () => {
    const server = await repairing();
    await store.set(store.KEYS.identityRepaired, true);
    await store.set(store.KEYS.deviceSecret, 'refused');
    respond = server.answer;
    const { drawn } = onScreen();
    await page({ inApp: true });
    await vi.waitFor(() => expect(drawn).toEqual(['for-B']));
  });
});

describe('a device secret that is lost or refused', () => {
  it('does not hold back init() while it is replaced', async () => {
    respond = ({ path }) =>
      path.endsWith(REGISTER) ? new Promise(() => {}) : json(path === EVENTS ? 202 : 404);
    const started = await Promise.race([page({ inApp: true }).then(() => true), wait(500)]);
    expect(started).toBe(true);
  });

  /** The server made the new installation, and its answer never arrived. */
  async function lostAnswer(): Promise<{ server: Server; sdk: Sdk; id: string }> {
    const server = new Server();
    server.people.set('anon-old', 'A');
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    await store.set(store.KEYS.anonymousId, 'anon-old');
    await store.set(store.KEYS.externalId, 'A');
    await store.remove(store.KEYS.deviceSecret);
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await store.set(store.KEYS.vapidKeyVersion, 1);
    withPush();
    let lost = false;
    respond = (call) => {
      const answer = server.answer(call);
      if (!call.path.endsWith(REGISTER) || call.body.installationId === 'inst' || lost) return answer;
      lost = true;
      return offline();
    };
    const sdk = await page({ serviceWorkerPath: '/sw.js' });
    await (await import('../src/push')).registerDevice();
    const id = [...server.devices.keys()].find((key) => key !== 'inst')!;
    calls = [];
    return { server, sdk, id };
  }

  it.each(['identify', 'reset'] as const)('a new installation whose answer was lost follows the next %s()', async (next) => {
    const { server, sdk, id } = await lostAnswer();
    await (next === 'identify' ? sdk.identify({ externalId: 'B' }) : sdk.reset());
    await settled();
    expect(server.personOn(id)).toBe(next === 'identify' ? 'B' : undefined);
    const registered = sentTo(REGISTER).map((c) => [c.body.installationId, c.body.endpoint]);
    expect(registered).toEqual([[id, undefined], ['inst', ENDPOINT]]);

    calls = [];
    await sdk.reset();
    expect(sentTo(REGISTER).map((c) => c.body.installationId)).toEqual(['inst']);
  });

  it.each([400, 403, 404, 410])('a %d for it does not keep this browser from registering', async (code) => {
    const { server, sdk, id } = await lostAnswer();
    respond = (call) => (call.body.installationId === id ? json(code) : server.answer(call));
    await sdk.identify({ externalId: 'B' });
    await settled();
    expect(server.personOn('inst')).toBe('B');
    expect(await store.get(store.KEYS.renewing)).toBeNull();
  });

  it('that new installation is asked for again after a 429', async () => {
    const { server, sdk, id } = await lostAnswer();
    respond = (call) => (call.body.installationId === id ? json(429) : server.answer(call));
    await sdk.reset();
    expect(await store.get(store.KEYS.renewing)).toBe(id);
    expect(await store.get(store.KEYS.rebindPending)).not.toBeNull();
    respond = server.answer;
    await sdk.reset();
    expect(await store.get(store.KEYS.renewing)).toBeNull();
  });

  it('and as long as the page cannot read the push subscription', async () => {
    const { server, id } = await lostAnswer();
    vi.stubGlobal('navigator', { language: 'en' });
    respond = server.answer;
    const sdk = await page();
    await sdk.reset();
    await settled();
    expect(await store.get(store.KEYS.renewing)).toBe(id);
  });

  it('is replaced in an opted-out browser that has its subscription', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'another' });
    respond = (call) => {
      const answer = server.answer(call) as Response;
      if (!call.path.endsWith(REGISTER)) return answer;
      return answer.json().then((body: Body) => json(200, { ...body, status: 'REVOKED' }));
    };
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await store.set(store.KEYS.subscriptionStatus, 'REVOKED');
    withPush();
    await page({ inApp: true, serviceWorkerPath: '/sw.js' });
    await vi.waitFor(() => expect(server.devices.size).toBe(2));
    await vi.waitFor(async () => expect(await store.get(store.KEYS.deviceSecret)).not.toBe('secret'));
    expect(await store.get(store.KEYS.renewing)).toBeNull();
  });

  it('is not replaced in an opted-out browser without a subscription', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'another' });
    respond = server.answer;
    await store.set(store.KEYS.subscriptionStatus, 'REVOKED');
    await page({ inApp: true });
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    await wait();
    expect([...server.devices.keys()]).toEqual(['inst']);
  });

  it('no identity is owed after a refused registration, or where one is still queued', async () => {
    await store.set(store.KEYS.externalId, 'B');
    await store.remove(store.KEYS.deviceSecret);
    respond = ({ path }) => json(path.endsWith(REGISTER) ? 403 : 200);
    await page({ inApp: true });
    await page();
    await wait();
    expect(identifies()).toHaveLength(0);

    respond = offline;
    const sdk = await page();
    await sdk.identify({ externalId: 'C' });
    await store.remove(store.KEYS.rebindPending);
    await store.set(store.KEYS.identityOwed, true);
    await page();
    await wait();
    const queued = (await store.allEvents(store.QUEUE.events)).map((r) => (JSON.parse(r.body) as Body).event);
    expect(queued.filter((e) => e === 'arsel.identify')).toHaveLength(1);
  });

  it('an unfinished change sends the identity after its registration only', async () => {
    fast();
    await olderVersion('B');
    respond = ({ path }) => json(path.endsWith(REGISTER) && sentTo(REGISTER).length === 1 ? 500 : 200);
    await page();
    await settled();
    await wait();
    expect(identifies()).toHaveLength(1);
  });

  it('a page that closes before the answer leaves the identity to the next one, once', async () => {
    await store.set(store.KEYS.externalId, 'B');
    await store.remove(store.KEYS.deviceSecret);
    await page();
    respond = () => new Promise(() => {});
    void (await import('../src/push')).registerDevice();
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    respond = () => json(200);
    await page();
    await vi.waitFor(() => expect(identifies()).toHaveLength(1));
    await page();
    await wait();
    expect(identifies()).toHaveLength(1);
  });

  it('lost: becomes a new installation, at most once an hour', async () => {
    await store.remove(store.KEYS.deviceSecret);
    respond = () => json(200);
    await page({ inApp: true });
    await page({ inApp: true });
    const others = sentTo(REGISTER).filter((c) => c.body.installationId !== 'inst');
    expect(others).toHaveLength(1);

    await store.set(store.KEYS.renewedAt, Date.now() - 61 * 60_000);
    respond = new Server().answer;
    await page({ inApp: true });
    expect(await store.get(store.KEYS.deviceSecret)).not.toBeNull();
  });

  it('lost: stays the same installation where the page cannot read its push subscription', async () => {
    await store.remove(store.KEYS.deviceSecret);
    await store.set(store.KEYS.endpoint, ENDPOINT);
    await page({ inApp: true });
    expect(sentTo(REGISTER).map((c) => c.body.installationId)).toEqual(['inst']);
  });

  it('refused by the in-app fetch: gets a new one and the messages', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'another' });
    respond = server.answer;
    await store.set(store.KEYS.externalId, 'B');

    await page({ inApp: true });

    await vi.waitFor(async () => expect(await shownMessages()).toEqual(['for-B']));
    const id = (await store.get<string>(store.KEYS.installationId))!;
    expect(id).not.toBe('inst');
    expect(server.personOn(id)).toBe('B');
  });

  it('refused for a moment only: stays the same installation', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = (call) =>
      call.path.includes('/in-app/bundle') && sentTo('/in-app/bundle').length === 1
        ? json(404)
        : server.answer(call);
    await page({ inApp: true });
    await vi.waitFor(async () => expect(await shownMessages()).toEqual(['for-nobody']));
    expect([...server.devices.keys()]).toEqual(['inst']);
  });

  it('stays the same installation where the chat widget was switched off', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'secret' });
    respond = (call) => (call.path.endsWith('/chat/sessions') ? json(404) : server.answer(call));
    await page({ chat: true });
    await vi.waitFor(() => expect(sentTo('/in-app/bundle')).toHaveLength(1));
    await wait();
    expect([...server.devices.keys()]).toEqual(['inst']);
    (await import('../src/chat')).stop();
  });

  it('a late one of another installation is not stored', async () => {
    await store.setSecret('gone', 'late');
    expect(await store.get(store.KEYS.deviceSecret)).toBe('secret');
  });

  it('every registration of a known person is followed by their identity', async () => {
    await store.remove(store.KEYS.installationId);
    await store.remove(store.KEYS.deviceSecret);
    respond = new Server().answer;
    const sdk = await page();
    await sdk.identify({ externalId: 'B' });
    await sdk.flushNow();
    calls = [];
    const push = await import('../src/push');
    await push.registerDevice();
    await vi.waitFor(() => expect(identifies()).toHaveLength(1));
    expect(calls.map((c) => c.path === EVENTS)).toEqual([false, true]);
  });

  it('refused on a page with the chat only: gets a new one and the conversation', async () => {
    const server = new Server();
    server.devices.set('inst', { anonymousId: 'anon-old', secret: 'another' });
    server.conversations.set('nobody', 'thread');
    respond = server.answer;
    await store.set(store.KEYS.anonymousId, 'anon-old');
    await page({ chat: true });
    const chat = await import('../src/chat');
    await vi.waitFor(() => expect(chat.snapshot().conversation?.id).toBe('thread'));
    expect(await store.get(store.KEYS.deviceSecret)).not.toBe('secret');
    chat.stop();
  });

  it.each([false, true])('everything answers 404: capped, keeps the secret, events go out (repair: %s)', async (repair) => {
    if (repair) await olderVersion('B');
    respond = ({ path }) => json(path === EVENTS ? 202 : 404);
    const sdk = await page({ inApp: true });
    const inapp = await import('../src/inapp');
    for (let i = 0; i < 5; i += 1) await inapp.refresh(true);
    await wait();
    await sdk.track('browsed');
    await sdk.flushNow();

    expect(sentTo(REGISTER)).toHaveLength(1);
    expect(await store.get(store.KEYS.deviceSecret)).toBe('secret');
    expect(await store.get(store.KEYS.installationId)).toBe('inst');
    expect(sentEvents().map((e) => e.event)).toContain('browsed');
  });

  it('events do not wait for a recovery that gets no answer', async () => {
    respond = ({ path }) => {
      if (path.endsWith(REGISTER)) return new Promise(() => {});
      return json(path === EVENTS ? 202 : 404);
    };
    void page({ inApp: true });
    await vi.waitFor(() => expect(sentTo(REGISTER)).toHaveLength(1));
    const { enqueue, flush } = await import('../src/events');
    await enqueue('browsed', {});
    await flush();
    expect(sentEvents().map((e) => e.event)).toContain('browsed');
  });
});
