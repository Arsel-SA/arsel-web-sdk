type Run = () => Promise<unknown>;

/** One browser's Web Locks, shared by all its tabs: one holder at a time, first come first served. */
export class Locks {
  /** `stuck`: every lock is held by a page that is gone. `refused`: the browser grants none. */
  mode: 'working' | 'stuck' | 'refused' = 'working';
  private tails = new Map<string, Promise<unknown>>();

  /** Every page that held or waited for one is gone. */
  letGo(): void {
    this.tails.clear();
  }

  tab() {
    return {
      request: (name: string, ...rest: [Run] | [{ signal?: AbortSignal }, Run]) => {
        const run = rest.at(-1) as Run;
        const options = rest.length === 2 ? rest[0] : {};
        if (this.mode === 'refused') return Promise.reject(new DOMException('refused', 'SecurityError'));
        const aborted = new Promise<never>((_, reject) => {
          options.signal?.addEventListener('abort', () => reject(new DOMException('gave up', 'AbortError')));
        });
        if (this.mode === 'stuck') return aborted;
        const before = this.tails.get(name) ?? Promise.resolve();
        let ran: Promise<unknown> | null = null;
        const granted = before.then(() => (options.signal?.aborted ? undefined : (ran = run())));
        const over = granted.then(() => {}, () => {});
        this.tails.set(name, over);
        // An abort after the grant changes nothing.
        return Promise.race([granted, aborted.catch((error) => ran ?? Promise.reject(error))]);
      },
    };
  }
}
