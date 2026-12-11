import type { AuthTokens } from './types';

/**
 * Small fetch wrapper for the .NET API.
 * - Unwraps the API's `{ result, error }` envelope.
 * - Sends the access token; on 401 it refreshes once (a single refresh shared by all callers) and retries.
 * - If the refresh token is expired or rejected, the session is cleared, which sends the app back to login.
 */

const TOKENS_KEY = 'webrtc.tokens';
const REFRESH_MARGIN_MS = 60_000;

type Listener = (tokens: AuthTokens | null) => void;

let tokens: AuthTokens | null = loadTokens();
const listeners = new Set<Listener>();
let refreshing: Promise<AuthTokens | null> | null = null;

function loadTokens(): AuthTokens | null {
  try {
    const raw = localStorage.getItem(TOKENS_KEY);
    return raw ? (JSON.parse(raw) as AuthTokens) : null;
  } catch {
    return null;
  }
}

export function getTokens() {
  return tokens;
}

export function setTokens(next: AuthTokens | null) {
  tokens = next;
  if (next) localStorage.setItem(TOKENS_KEY, JSON.stringify(next));
  else localStorage.removeItem(TOKENS_KEY);
  listeners.forEach((l) => l(next));
}

export function onTokensChange(listener: Listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
  ) {
    super(message);
  }
}

const expiresSoon = (iso: string, marginMs = 0) => Date.parse(iso) - marginMs <= Date.now();

/** Gets new tokens with the refresh token. Concurrent callers share one request. */
export function refreshTokens(): Promise<AuthTokens | null> {
  refreshing ??= (async () => {
    const current = tokens;
    if (!current || expiresSoon(current.refreshTokenExpiresAt)) {
      setTokens(null);
      return null;
    }
    try {
      const res = await fetch('/api/v1/Auth/refresh', {
        method: 'POST',
        headers: { Authorization: `Bearer ${current.refreshToken}` },
      });
      if (!res.ok) {
        setTokens(null);
        return null;
      }
      const body = await res.json();
      setTokens(body.result as AuthTokens);
      return tokens;
    } catch {
      // Network problem: keep the session, the next call will try again.
      return null;
    }
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/** A valid access token, refreshed first if it is about to expire. Used by HTTP calls and the SignalR connection. */
export async function getAccessToken(): Promise<string | null> {
  if (!tokens) return null;
  if (expiresSoon(tokens.accessTokenExpiresAt, REFRESH_MARGIN_MS)) {
    const next = await refreshTokens();
    return next?.accessToken ?? tokens?.accessToken ?? null;
  }
  return tokens.accessToken;
}

async function errorFrom(res: Response): Promise<ApiError> {
  try {
    const body = await res.json();
    const err = body?.error;
    const details = err?.details ? Object.values(err.details as Record<string, string[]>).flat() : [];
    const message = [err?.message, ...details].filter(Boolean).join(' ');
    return new ApiError(message || res.statusText || 'Request failed', res.status, err?.code);
  } catch {
    return new ApiError(res.statusText || 'Request failed', res.status);
  }
}

interface RequestOptions {
  method?: string;
  body?: unknown;
  auth?: boolean;
}

export async function api<T>(path: string, { method = 'GET', body, auth = true }: RequestOptions = {}): Promise<T> {
  const send = async (token: string | null) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    return fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  };

  let res = await send(auth ? await getAccessToken() : null);

  if (res.status === 401 && auth) {
    const next = await refreshTokens();
    if (!next) throw new ApiError('Your session has expired. Please sign in again.', 401);
    res = await send(next.accessToken);
  }

  if (!res.ok) throw await errorFrom(res);
  if (res.status === 204) return undefined as T;

  const json = await res.json();
  return (json && typeof json === 'object' && 'result' in json ? json.result : json) as T;
}

export const errorMessage = (e: unknown) =>
  e instanceof Error ? e.message.replace(/^.*HubException: /, '') : 'Something went wrong.';
