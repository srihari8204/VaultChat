// lib/friendlyError.ts
// Turns whatever a failed call threw into a sentence a person can read.
//
// Screens used to show `e.message` straight to the user, which leaked transport
// text ("Network request failed"), bare server codes ("not_found", "timeout")
// and internal names. lib/api.ts now throws errors that already carry a
// readable message plus a machine `code`; this helper covers everything else
// (native modules, storage, crypto) and is safe to call on any value.

export type AppError = Error & {
  /** Machine-readable reason: 'timeout', 'network', or the server's error code. */
  code?: string;
  /** HTTP status, when the server answered. */
  status?: number;
};

export const MSG_OFFLINE = 'No internet connection. Check your network and try again.';
export const MSG_TIMEOUT = 'This is taking too long. Check your connection and try again.';
export const MSG_GENERIC = 'Something went wrong. Please try again.';

const OFFLINE_RE = /network request failed|failed to fetch|network error|networkerror|internet connection|offline|enotfound|econn|eai_again|unable to resolve host/i;
const TIMEOUT_RE = /time(d)?[\s-]?out|aborted|aborterror/i;

/** True when the failure is "could not reach the server" rather than a refusal. */
export function isOfflineError(e: unknown): boolean {
  const a = e as AppError | undefined;
  if (!a) return false;
  if (a.code === 'network' || a.code === 'timeout') return true;
  if (typeof a.status === 'number') return false;       // the server answered
  const m = String(a.message ?? '');
  return OFFLINE_RE.test(m) || TIMEOUT_RE.test(m);
}

/** A bare token such as `not_found` or `ERR_X` — a code, not a sentence. */
function looksLikeCode(m: string): boolean {
  return !/\s/.test(m) && /^[A-Za-z0-9_.:/-]+$/.test(m);
}

/** What to tell the user for an HTTP status when the server gave no sentence. */
export function messageForStatus(status: number): string | null {
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return "You don't have permission to do that.";
  if (status === 404) return "That isn't available right now.";
  if (status === 408 || status === 504) return MSG_TIMEOUT;
  if (status === 413) return 'That is too large to send.';
  if (status === 429) return 'Too many attempts. Please wait a moment and try again.';
  if (status >= 500) return 'VaultChat is having trouble right now. Please try again shortly.';
  return null;
}

/**
 * A readable message for any thrown value. `fallback` should say what failed in
 * the screen's own terms ("Couldn't load your notes.").
 */
export function friendlyError(e: unknown, fallback: string = MSG_GENERIC): string {
  if (e == null) return fallback;
  const a = e as AppError;
  const raw = typeof e === 'string' ? e : String(a.message ?? '');
  const m = raw.trim();

  if (a.code === 'network') return MSG_OFFLINE;
  if (a.code === 'timeout') return MSG_TIMEOUT;
  if (typeof a.status !== 'number') {
    if (OFFLINE_RE.test(m)) return MSG_OFFLINE;
    if (TIMEOUT_RE.test(m)) return MSG_TIMEOUT;
  }
  if (!m || looksLikeCode(m)) {
    return (typeof a.status === 'number' && messageForStatus(a.status)) || fallback;
  }
  // Stack-ish or module-ish noise is never for users.
  if (m.length > 220 || /\b(undefined is not|cannot read propert|is not a function|null is not an object|native module|nativemodule|json parse|unexpected token)\b/i.test(m)) {
    return fallback;
  }
  return m;
}

export default {};
