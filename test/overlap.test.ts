import { describe, expect, it, vi } from 'vitest';
import { ACTIONS, everyPair, expectLastPerson, pageOfA, quiet, reachable, server } from './overlap-cases';

everyPair('in one tab');

describe('nothing waits forever', () => {
  it('when neither the server nor the browser ever answers', async () => {
    const tab = await pageOfA('registered with push');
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
        void act(tab).finally(() => (left -= 1));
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
    const tab = await pageOfA('registered with push');
    const online = globalThis.fetch;
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    await Promise.all(Object.values(ACTIONS).map((act) => act(tab)));
    vi.stubGlobal('fetch', online);
    await tab.push.finishRebind();
    await tab.push.finishOptOut();
    await expectLastPerson();
    expect(reachable()).toBe(false);
  });
});

it('a push registration whose answer was lost is still reached by optOut()', async () => {
  const { sdk } = await pageOfA('never registered');
  const online = globalThis.fetch;
  let lost = false;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const answer = await online(url, init);
    if (lost || !url.endsWith('/push/subscriptions')) return answer;
    lost = true;
    throw new TypeError('connection lost');
  });
  expect(await sdk.promptForPush()).toBe(false);
  await sdk.optOut();
  await quiet();

  expect(lost).toBe(true);
  expect(reachable()).toBe(false);
});

it('an opt-out after a logout the server failed to take is sent without a look at the tab', async () => {
  const { sdk } = await pageOfA('registered with push');
  const online = globalThis.fetch;
  let down = true;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) =>
    down ? new Response('{}', { status: 503 }) : online(url, init));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await sdk.reset();
  expect(await sdk.optOut()).toBe(false);
  down = false;
  for (let minutes = 0; minutes < 3; minutes += 1) {
    vi.advanceTimersByTime(60_000);
    await quiet();
  }
  await expectLastPerson();
  expect(reachable()).toBe(false);
});

it('an opt-out while the permission prompt is open is the later word', async () => {
  const { sdk } = await pageOfA('never registered');
  let allow = (_: string): void => {};
  Notification.requestPermission = () => new Promise<never>((resolve) => (allow = resolve as never));
  const asking = sdk.promptForPush();
  await quiet();
  await sdk.optOut();
  allow('granted');

  expect(await asking).toBe(false);
  expect(server.rows.size).toBe(0);
});
