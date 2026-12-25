// Single fetch wrapper for the VaultChat backend (Phase 1+).
// Handles JWT attachment, automatic refresh on 401, and JSON I/O.
//
// Tokens live in SecureStore (encrypted at rest by the OS keystore).
// The cached user profile lives there too so the app can render an
// authenticated shell on cold start before the first /user/profile call.

import { lockSession } from './sessionLock';
import * as Sentry from '@sentry/react-native';
import { router } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import { SERVER_URL } from '../constants/server';
import { VAULT_SESSION_SEALED } from '../constants/flags';

import { MSG_GENERIC, MSG_OFFLINE, MSG_TIMEOUT, messageForStatus } from './friendlyError';
const ACCESS_TOKEN_KEY  = 'vc_access_token';
const REFRESH_TOKEN_KEY = 'vc_refresh_token';
const USER_KEY          = 'vc_user';

// ─── Token storage ────────────────────────────────────────────
// #32 Phase A (behind VAULT_SESSION_SEALED): when ON, the real session tokens
// are sealed under the unlock PIN and held in memory after unlock, never in
// plaintext SecureStore. When OFF, every path below is byte-identical to before.
let _mem: { access: string; refresh: string } | null = null;  // in-memory session (sealed mode only)
let _sealKey: Uint8Array | null = null;                         // PIN-derived key, cached after unlock/setup
const sealMod  = () => import('../services/security/sessionSeal');
const cacheMod = () => import('./cacheCrypto');                 // #32 Phase B: at-rest cache DEK

export async function getAccessToken(): Promise<string | null> {
  if (VAULT_SESSION_SEALED && _mem) return _mem.access;
  return SecureStore.getItemAsync(ACCESS_TOKEN_KEY);
}

export async function getRefreshToken(): Promise<string | null> {
  if (VAULT_SESSION_SEALED && _mem) return _mem.refresh;
  return SecureStore.getItemAsync(REFRESH_TOKEN_KEY);
}

export async function setTokens(access: string, refresh: string): Promise<void> {
  if (VAULT_SESSION_SEALED) {
    _mem = { access, refresh };
    if (_sealKey) {
      // Post-setup/unlock: persist via the sealed blob only — no plaintext.
      try { await (await sealMod()).sealWithKey(_sealKey, _mem); return; }
      catch { /* fall through to plaintext so a session is never lost */ }
    }
    // Pre-PIN (login window): keep a temp plaintext copy so a mid-flow reload
    // doesn't lose the session; sealCurrentSession() seals + clears it at PIN setup.
  }
  await SecureStore.setItemAsync(ACCESS_TOKEN_KEY,  access);
  await SecureStore.setItemAsync(REFRESH_TOKEN_KEY, refresh);
}

export async function clearTokens(): Promise<void> {
  _mem = null;
  _sealKey = null;
  await SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY).catch(() => {});
  await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY).catch(() => {});
  if (VAULT_SESSION_SEALED) { try { await (await sealMod()).clearSealedSession(); } catch {} }
  // #32 Phase B: drop the in-memory cache DEK (the envelope on disk is cleared by
  // the account wipe in clearLocalDb, so a same-PIN re-unlock keeps cached rows readable).
  try { (await cacheMod()).clearCacheKey(); } catch {}
}

// ─── #32 session-seal seam (no-ops unless VAULT_SESSION_SEALED) ─────────────
/** Any usable session present? (in-memory, sealed-on-disk, or legacy plaintext.) */
export async function hasSession(): Promise<boolean> {
  if (VAULT_SESSION_SEALED && _mem) return true;
  if (VAULT_SESSION_SEALED) { try { if (await (await sealMod()).hasSealedSession()) return true; } catch {} }
  return !!(await SecureStore.getItemAsync(ACCESS_TOKEN_KEY));
}

/** True when a sealed session exists that must be unlocked with the PIN. */
export async function sealedSessionLocked(): Promise<boolean> {
  if (!VAULT_SESSION_SEALED || _mem) return false;
  try { return await (await sealMod()).hasSealedSession(); } catch { return false; }
}

/** Seal the current session under the PIN and drop the plaintext copy. Call at PIN setup. */
export async function sealCurrentSession(pin: string): Promise<void> {
  if (!VAULT_SESSION_SEALED) return;
  try {
    const m = await sealMod();
    // Grab the current tokens (memory or the temp plaintext from the login window).
    const access  = _mem?.access  ?? (await SecureStore.getItemAsync(ACCESS_TOKEN_KEY));
    const refresh = _mem?.refresh ?? (await SecureStore.getItemAsync(REFRESH_TOKEN_KEY));
    if (!access || !refresh) return;
    _mem = { access, refresh };
    _sealKey = await m.deriveSessionKey(pin);
    await m.sealWithKey(_sealKey, _mem);
    // #32 Phase B: provision + load the at-rest cache DEK under the same PIN key.
    try { await (await cacheMod()).provisionCacheKey(_sealKey); } catch {}
    await SecureStore.deleteItemAsync(ACCESS_TOKEN_KEY).catch(() => {});
    await SecureStore.deleteItemAsync(REFRESH_TOKEN_KEY).catch(() => {});
  } catch { /* keep the plaintext fallback — never brick */ }
}

/** Unseal the session with the PIN into memory. Returns true on success. Call at unlock. */
export async function loadSealedSession(pin: string): Promise<boolean> {
  if (!VAULT_SESSION_SEALED) return false;
  try {
    const m = await sealMod();
    const key = await m.deriveSessionKey(pin);
    const tokens = await m.unsealWithKey(key);
    if (tokens) {
      _mem = tokens; _sealKey = key;
      // #32 Phase B: load the at-rest cache DEK with the same PIN key.
      try { await (await cacheMod()).unlockCacheKey(key); } catch {}
      return true;
    }
  } catch { /* fall through — legacy plaintext path still works */ }
  return false;
}

// ─── Cached user profile ──────────────────────────────────────
export async function setCachedUser(user: any | null): Promise<void> {
  if (!user) {
    await SecureStore.deleteItemAsync(USER_KEY).catch(() => {});
    try { Sentry.setUser(null); } catch {}
    return;
  }
  await SecureStore.setItemAsync(USER_KEY, JSON.stringify(user));
  // Tag every subsequent Sentry event with this user id so crashes are
  // attributable. No-op if Sentry isn't init'd.
  try {
    Sentry.setUser({
      id:       user.id    ?? undefined,
      email:    user.email ?? undefined,
      username: user.name  ?? undefined,
    });
  } catch {}
}

export async function getCachedUser(): Promise<any | null> {
  const raw = await SecureStore.getItemAsync(USER_KEY);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

// ─── fetch wrapper ────────────────────────────────────────────
type ApiOptions = Omit<RequestInit, 'body'> & {
  auth?: boolean;     // default true — attach Bearer token if available
  json?: any;         // sets body to JSON + Content-Type
  body?: BodyInit;    // raw body, mutually exclusive with json
  /**
   * Give up after this long. Default 20 s for ordinary calls and 2 min when a
   * raw body (an upload) is being sent. 0 disables the timeout.
   */
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 20_000;
const UPLOAD_TIMEOUT_MS  = 120_000;

// Stable per-install id, cached in memory after the first read. Sent as
// X-Device-Id so the server can tell a resumed client from a cold start — see
// the cold-sync guard in internal/routes/chats.go. It lives in the OS keystore,
// so uninstall destroys it and a reinstall correctly presents as a NEW device.
// Best-effort: a device that can't produce one still syncs (uncapped), which is
// also how older clients behave.
let _deviceIdPromise: Promise<string | null> | null = null;
function deviceId(): Promise<string | null> {
  if (!_deviceIdPromise) {
    _deviceIdPromise = import('../services/deviceService')
      .then(m => m.getDeviceId())
      .catch(() => null);
  }
  return _deviceIdPromise;
}

/**
 * fetch() that gives up after `limitMs` (0 = never) and fails the way the rest
 * of the app expects: `code` 'timeout' or 'network' with a readable message.
 * A caller's own abort signal still wins and is rethrown untouched.
 * Exported for requests that do not go to our API (presigned transfers, Drive).
 */
export async function timedFetch(url: string, init: RequestInit = {}, limitMs: number = DEFAULT_TIMEOUT_MS): Promise<Response> {
  // No request used to have a timeout: a stalled connection left every spinner
  // and disabled button waiting forever.
  const callerSignal = init.signal as AbortSignal | null | undefined;
  const ctrl = limitMs > 0 && typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = ctrl ? setTimeout(() => { timedOut = true; ctrl.abort(); }, limitMs) : null;
  const onCallerAbort = () => ctrl?.abort();
  if (ctrl && callerSignal) {
    if (callerSignal.aborted) ctrl.abort();
    else callerSignal.addEventListener?.('abort', onCallerAbort);
  }

  try {
    return await fetch(url, { ...init, signal: ctrl ? ctrl.signal : callerSignal ?? undefined });
  } catch (cause: any) {
    // The caller cancelled on purpose — let that through untouched.
    if (!timedOut && callerSignal?.aborted) throw cause;
    const err: any = new Error(timedOut ? MSG_TIMEOUT : MSG_OFFLINE);
    err.code = timedOut ? 'timeout' : 'network';
    err.cause = cause;
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
    if (ctrl && callerSignal) callerSignal.removeEventListener?.('abort', onCallerAbort);
  }
}

async function rawFetch(path: string, opts: ApiOptions): Promise<Response> {
  // Strip our internal keys so they don't leak into fetch init.
  const { json, auth, headers: optHeaders, body: optBody, timeoutMs, ...init } = opts;

  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(optHeaders as Record<string, string> | undefined),
  };

  const did = await deviceId();
  if (did) headers['X-Device-Id'] = did;

  let body: BodyInit | undefined = optBody;
  if (json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(json);
  }

  if (auth !== false) {
    const token = await getAccessToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }

  const url = `${SERVER_URL}${path}`;
  if (__DEV__) console.log(`[api] ${init.method || 'GET'} ${url}`);

  const limit = timeoutMs ?? (optBody !== undefined ? UPLOAD_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
  return timedFetch(url, { ...init, headers, body }, limit);
}

// Refresh tokens ROTATE (single-use): the server revokes the presented token and
// issues a new pair. So when a dozen requests 401 at once on app resume (access
// token expired), they must NOT each fire their own /auth/refresh — the first
// rotates the token and the rest would present the now-revoked one and get logged
// out. All concurrent callers therefore share ONE in-flight refresh.
// 'ok'   → new tokens stored, retry the request.
// 'dead' → the server refused the refresh token: the session is over.
// 'none' → there was no session to refresh (signed out).
// Error  → could not find out (offline, timed out, server trouble). The session
//          is kept: a dropped connection must never sign the user out.
type RefreshOutcome = 'ok' | 'dead' | 'none' | Error;
let refreshInFlight: Promise<RefreshOutcome> | null = null;
function tryRefresh(): Promise<RefreshOutcome> {
  if (!refreshInFlight) {
    refreshInFlight = doRefresh().finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

async function doRefresh(): Promise<RefreshOutcome> {
  const refresh = await getRefreshToken();
  if (!refresh) return (await getAccessToken()) ? 'dead' : 'none';
  try {
    const res = await rawFetch('/auth/refresh', { method: 'POST', auth: false, json: { refreshToken: refresh } });
    // Only the route's own refusal ends the session; a 403/5xx can come from a
    // proxy in between and says nothing about the token.
    if (res.status === 400 || res.status === 401) return 'dead';
    const data: any = res.ok ? await res.json().catch(() => null) : null;
    if (!data?.accessToken || !data?.refreshToken) {
      const status = res.ok ? 502 : res.status;
      const err: any = new Error(messageForStatus(status) || MSG_GENERIC);
      err.status = status;
      return err;
    }
    await setTokens(data.accessToken, data.refreshToken);
    return 'ok';
  } catch (e: any) {
    return e instanceof Error ? e : new Error(MSG_GENERIC);
  }
}

// Guard so we don't navigate to /welcome from a hundred concurrent failing requests.
let sessionEndingPromise: Promise<void> | null = null;
async function endSessionAndBounce(): Promise<void> {
  if (sessionEndingPromise) return sessionEndingPromise;
  sessionEndingPromise = (async () => {
    await clearTokens();
    await setCachedUser(null);
    lockSession();   // drop unlock + chat grants; the root gate re-reads the session
    // The session died on its own (refresh failed): nothing may keep acting for
    // it — background location, alarms, scheduled notifications, the socket.
    try { await require('./accountData').quiesceAccount(); } catch {}
    try {
      // expo-router's imperative router is safe outside React components.
      // Drop the whole stack first: replace() alone swaps only the top screen
      // and left the signed-in tabs underneath, one Back press away.
      try { if (router.canDismiss()) router.dismissAll(); } catch {}
      router.replace('/onboard' as any);
    } catch (err) {
      console.warn('[api] could not redirect after session end:', (err as any)?.message);
    }
  })();
  try { await sessionEndingPromise; } finally {
    // Reset after a beat so a future fresh sign-in starts clean.
    setTimeout(() => { sessionEndingPromise = null; }, 5000);
  }
}

export async function api<T = any>(path: string, opts: ApiOptions = {}): Promise<T> {
  let res = await rawFetch(path, opts);

  // Auto-refresh once on 401. A 401 comes from the auth check, before the
  // route ran, so sending the request a second time cannot repeat an action.
  if (res.status === 401 && opts.auth !== false) {
    const outcome = await tryRefresh();
    if (outcome === 'ok') res = await rawFetch(path, opts);
    else if (outcome === 'dead') {
      // Refresh refused → session is dead. Clear tokens and bounce to /onboard
      // so the user can sign in again instead of staring at a "token_expired"
      // alert with no way forward.
      await endSessionAndBounce();
    } else if (outcome !== 'none') {
      throw outcome;
    }
    // 'none': nobody is signed in (a queued retry after sign-out, say). There is
    // no session to end and the user may be mid sign-in: just report the 401.
  }

  if (!res.ok) {
    let body: any = null;
    try { body = await res.json(); } catch {}
    throw errorFromResponse(res.status, body);
  }

  // 204 / empty body
  const text = await res.text();
  if (!text) return undefined as any;
  try { return JSON.parse(text) as T; } catch { return text as any; }
}

// Codes that say nothing beyond their HTTP status.
const GENERIC_CODES = new Set([
  'not_found', 'forbidden', 'unauthorized', 'bad_request', 'server_error', 'internal',
  'internal_error', 'internal_server_error', 'error', 'failed', 'db_error', 'rate_limited',
  'too_many_requests', 'timeout', 'stale_session', 'invalid_token', 'token_expired',
  'missing_bearer_token',
]);

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * The error `api()` throws for a non-2xx answer: `status`, a machine `code`
 * when the server gave one, and a `message` that is safe to show.
 */
function errorFromResponse(status: number, j: any): Error {
  // Old routes: { error: "msg" }, some with a top-level `code`.
  // New onboarding routes: { error: { code, message } }.
  const e = j?.error;
  let code = str(e?.code) || str(j?.code);
  const msg = str(e) || str(e?.message) || str(j?.message) || code;

  // Many routes answer with a bare code ("not_found", "rate_limited") or a
  // terse internal phrase ("db error"). Keep a code on `err.code` for logic,
  // and give `err.message` — which screens show to the user — a real sentence.
  const bare = /^[A-Za-z0-9_.:-]+$/.test(msg);
  const terse = bare || (/^[a-z0-9]/.test(msg) && msg === msg.toLowerCase() && msg.split(/\s+/).length <= 3);
  const norm = msg.toLowerCase().replace(/[\s_.:-]+/g, '_');
  const generic = GENERIC_CODES.has(norm);
  if (!code && (terse || generic)) code = bare ? msg : norm;

  let readable = msg;
  if (!msg || generic || (terse && status >= 500)) {
    readable = messageForStatus(status) || MSG_GENERIC;
  } else if (terse) {
    readable = humanizeCode(msg, bare);
  } else if (/^[a-z]+\s/.test(msg)) {
    // A server sentence written in lower case ("name cannot be empty").
    readable = msg.charAt(0).toUpperCase() + msg.slice(1);
  }
  const err: any = new Error(readable);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/** "invalid_invite_code" → "Invalid invite code." — for a specific 4xx code. */
function humanizeCode(code: string, bare: boolean): string {
  // Only a bare token uses _ . : - as word separators; in a phrase they are
  // punctuation ("6-digit code required") and stay.
  const words = (bare ? code.replace(/[_.:-]+/g, ' ') : code).trim().toLowerCase();
  if (!words) return MSG_GENERIC;
  return words.charAt(0).toUpperCase() + words.slice(1) + (/[.!?…)]$/.test(words) ? '' : '.');
}

// ✅ Required by expo-router to suppress "no default export" route warning
export default {};
