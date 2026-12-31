import { KEYS, set } from './store';
import { parseRetryAfter } from './retry';
import { SDK_VERSION } from './version';

/** Identifies the SDK build on every request; the backend records it. */
const SDK_HEADER = { 'X-Arsel-SDK': `web/${SDK_VERSION}` };

export const RESULT = {
  success: 'success',
  retryable: 'retryable',
  permanent: 'permanent',
  reauth: 'reauth',
} as const;

export type Result = (typeof RESULT)[keyof typeof RESULT];

export interface Response<T = unknown> {
  result: Result;
  code: number;
  body: T | null;
  /** Parsed `Retry-After`, when the server sent one. Null otherwise. */
  retryAfterMs: number | null;
}

/**
 * Defensive: a mocked or opaque response may carry no `headers` at all, and a
 * missing header must never cost us the response itself.
 */
function readRetryAfter(response: globalThis.Response): number | null {
  try {
    return parseRetryAfter(response.headers?.get?.('retry-after'));
  } catch {
    return null;
  }
}

/** No status line at all — DNS failure, offline, TLS error. */
export const CODE_NO_RESPONSE = -1;

/**
 * Status → retry policy. Pure, and the same table the Android SDK uses: this is
 * the decision that separates a browser that eventually delivers from one that
 * gives up forever.
 */
export function classify(code: number, authenticated: boolean): Result {
  if (code >= 200 && code <= 299) return RESULT.success;
  if (code === 408 || code === 429 || (code >= 500 && code <= 599)) {
    return RESULT.retryable;
  }
  // On an authed route these all mean one thing behind the backend's
  // deliberately opaque 404: this secret is no longer accepted.
  if (authenticated && (code === 401 || code === 403 || code === 404)) {
    return RESULT.reauth;
  }
  // An unknown push key and an org whose channel is not switched on yet both
  // answer a bare 404. The second is ordinary onboarding, so giving up
  // permanently here would strand a browser that would have worked tomorrow.
  if (code === 404) return RESULT.retryable;
  return RESULT.permanent;
}

async function record(path: string, code: number): Promise<void> {
  // Diagnostics only; nothing branches on it. Failures here must never mask the
  // request's own outcome.
  try {
    await Promise.all([
      set(KEYS.lastResponseCode, code),
      set(KEYS.lastResponsePath, path),
      set(KEYS.lastResponseAtMs, Date.now()),
    ]);
  } catch {
    /* diagnostics are best-effort */
  }
}

const KEEPALIVE_MAX_BYTES = 60 * 1024;

export async function post<T = unknown>(
  baseUrl: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  authenticated = false,
): Promise<Response<T>> {
  const payload = JSON.stringify(body);
  return request<T>(baseUrl, path, authenticated, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...SDK_HEADER, ...headers },
    body: payload,
    // Browsers refuse a larger one, which would block the queue for good.
    keepalive: new TextEncoder().encode(payload).length <= KEEPALIVE_MAX_BYTES,
  });
}

/**
 * A multipart upload. Not `keepalive`, which caps a body at 64 KiB, and no
 * content type of its own: the browser sets it, with the form's boundary.
 */
export async function postForm<T = unknown>(
  baseUrl: string,
  path: string,
  form: FormData,
  headers: Record<string, string> = {},
  authenticated = false,
): Promise<Response<T>> {
  let response: globalThis.Response;
  try {
    response = await fetch(baseUrl + path, {
      method: 'POST',
      headers: { ...SDK_HEADER, ...headers },
      body: form,
      credentials: 'omit',
    });
  } catch {
    await record(path, CODE_NO_RESPONSE);
    return noResponse();
  }
  return settled<T>(path, response, authenticated);
}

export function noResponse<T>(): Response<T> {
  return {
    result: RESULT.retryable,
    code: CODE_NO_RESPONSE,
    body: null,
    retryAfterMs: null,
  };
}

async function settled<T>(
  path: string,
  response: globalThis.Response,
  authenticated: boolean,
): Promise<Response<T>> {
  await record(path, response.status);
  const result = classify(response.status, authenticated);
  let parsed: T | null = null;
  try {
    parsed = (await response.json()) as T;
  } catch {
    /* an empty or non-JSON body is fine — the status is what matters */
  }
  return {
    result,
    code: response.status,
    body: parsed,
    retryAfterMs: readRetryAfter(response),
  };
}

export async function getJson<T>(
  baseUrl: string,
  path: string,
  headers: Record<string, string> = {},
  authenticated = false,
  init: RequestInit = {},
): Promise<Response<T>> {
  return request<T>(baseUrl, path, authenticated, { ...init, headers: { ...SDK_HEADER, ...headers } });
}

/** The queue and the registrations wait for an answer, so a request without one is given up. */
const ANSWER_TIMEOUT_MS = 30_000;
/** What a server that errors or does not answer is left alone for. */
export const SERVER_ERROR_WAIT_MS = 5_000;

async function request<T>(
  baseUrl: string,
  path: string,
  authenticated: boolean,
  init: RequestInit,
): Promise<Response<T>> {
  const timeout = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Response<T>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ ...noResponse<T>(), retryAfterMs: SERVER_ERROR_WAIT_MS });
      timeout.abort();
    }, ANSWER_TIMEOUT_MS);
  });
  const answer = async (): Promise<Response<T>> => {
    try {
      const response = await fetch(baseUrl + path, {
        ...init,
        // The SDK never relies on cookies, and sending them would attach a
        // first-party session to a cross-origin call for no reason.
        credentials: 'omit',
        signal: timeout.signal,
      });
      // A 304 carries no body at all, and a non-JSON error page is not worth
      // throwing over — the status is what the caller branches on.
      return await settled<T>(path, response, authenticated);
    } catch {
      await record(path, CODE_NO_RESPONSE);
      return noResponse();
    }
  };
  return Promise.race([answer(), late]).finally(() => clearTimeout(timer));
}
