// lib/friendlyError.ts
// Turns whatever a failed call threw into a sentence a person can read.
//
// Screens used to show `e.message` straight to the user, which leaked transport
// text ("Network request failed"), bare server codes ("not_found", "timeout")
// and internal names. lib/api.ts now throws errors that already carry a
// readable message plus a machine `code`; this helper covers everything else
// (native modules, storage, crypto) and is safe to call on any value.
//
// The rule it applies: a message is shown only if it reads like something
// written FOR the user. Anything that looks written for a developer — a code,
// a stack, a URL, a file path, a query, an engine error — is replaced by the
// screen's own fallback. It never returns an empty string.

export type AppError = Error & {
  /** Machine-readable reason: 'timeout', 'network', or the server's error code. */
  code?: string;
  /** HTTP status, when the server answered. */
  status?: number;
};

export const MSG_OFFLINE = 'No internet connection. Check your network and try again.';
export const MSG_TIMEOUT = 'This is taking too long. Check your connection and try again.';
export const MSG_GENERIC = 'Something went wrong. Please try again.';

// Transport failures, as the platforms and the socket word them. These are
// technical phrases only: a sentence that merely mentions being offline ("The
// shop is offline right now.") must not be rewritten into a connection error.
const OFFLINE_RE = new RegExp([
  'network request failed', 'failed to fetch', '^load failed$', 'network ?error', 'net::err',
  'internet connection appears to be offline', 'no internet', 'not connected to the internet',
  'network connection was lost', 'data connection is not currently allowed',
  'enotfound', 'econn(refused|reset|aborted)', 'ehostunreach', 'enetunreach', 'eai_again',
  'unable to resolve host', 'no address associated', 'hostname could not be found',
  'could not connect to the server', 'cannot connect to host', 'failed to connect to',
  'connection (refused|reset|closed|lost|abort)', 'socket hang up',
  'xhr poll error', 'websocket error', 'transport (error|close)', '^offline$',
].join('|'), 'i');
const TIMEOUT_RE = new RegExp([
  '^time(d)?[\\s-]?out$',
  '\\b(request|connection|operation|socket|signal|connect|read|ping|poll|gateway|network|server|queue item)\\b[^.]{0,20}\\btime(d)?[\\s-]?out\\b',
  '\\btimeout\\b[^.]{0,14}\\b(exceeded|expired|reached|error)\\b',
  'timeoutexception', 'etimedout', 'esockettimedout',
].join('|'), 'i');

function messageOf(e: unknown): string {
  if (typeof e === 'string') return e.trim();
  if (e && typeof e === 'object') {
    const m = (e as { message?: unknown }).message;
    if (typeof m === 'string') return m.trim();
  }
  return '';
}

function statusOf(e: unknown): number | undefined {
  const s = e && typeof e === 'object' ? (e as { status?: unknown }).status : undefined;
  return typeof s === 'number' && isFinite(s) ? s : undefined;
}

function codeOf(e: unknown): string | undefined {
  const c = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return typeof c === 'string' ? c : undefined;
}

/** 'network' | 'timeout' when this one value is a transport failure. */
function transportKind(e: unknown): 'network' | 'timeout' | null {
  const code = codeOf(e);
  if (code === 'network') return 'network';
  if (code === 'timeout') return 'timeout';
  if (statusOf(e) !== undefined) return null;          // the server answered
  if (e && typeof e === 'object' && (e as { name?: unknown }).name === 'TimeoutError') return 'timeout';
  const m = messageOf(e);
  if (!m) return null;
  if (OFFLINE_RE.test(m)) return 'network';
  if (TIMEOUT_RE.test(m)) return 'timeout';
  return null;
}

/** The value itself, then whatever it wraps (`cause`), nearest first. */
function chain(e: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 4 && cur != null && !out.includes(cur); i++) {
    out.push(cur);
    cur = typeof cur === 'object' ? (cur as { cause?: unknown }).cause : undefined;
  }
  return out;
}

/** True when the failure is "could not reach the server" rather than a refusal. */
export function isOfflineError(e: unknown): boolean {
  return chain(e).some((x) => transportKind(x) !== null);
}

/** A bare token such as `not_found` or `ERR_X` — a code, not a sentence. */
function looksLikeCode(m: string): boolean {
  return !/\s/.test(m) && /^[A-Za-z0-9_.:/-]+$/.test(m);
}

// Text written for a developer, a log or a machine. Each line is one family.
const NOISE: RegExp[] = [
  /\n\s*at\s/,                                                     // stack frames
  /^\s*[<{[]/,                                                     // HTML / JSON / "[object Object]"
  /\b[a-z][a-z0-9+.-]*:\/\/\S/i,                                   // any URL (may carry a token)
  /(^|[\s'"(=:,])\/[\w.@-]+\/[\w.@-]+/,                            // file paths and route names
  /\beyJ[\w-]{8,}/,                                                // JWT
  /\b(bearer|authorization|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token)\b/i,
  /[A-Za-z0-9+/_-]{32,}/,                                          // keys, hashes, ids
  /\b\d{1,3}(\.\d{1,3}){3}\b/,                                     // IP address
  /\b(SELECT|INSERT INTO|UPDATE|DELETE FROM|CREATE TABLE|ALTER TABLE|DROP TABLE|PRAGMA)\b/,
  /\b(sqlite|sqlstate|postgres|psql|mysql|pgx)\b|\bpq:|\bsql:|\bconstraint\b|no such (table|column)|syntax error|duplicate key|violates (unique|foreign|check|not-null|row-level)|\bdeadlock\b/i,
  /\b(undefined|null|NaN)\b/,                                      // engine values that reached a message
  /is not (a function|an object|iterable|defined|a constructor|callable)|cannot (read|set) propert|cannot convert \w+ (or \w+ )?to\b|cannot assign to|before initialization|maximum call stack|unexpected (token|end|identifier|eof|character)|json parse|^property '.*' doesn't exist|invalid (regular expression|array length)/i,
  /\b\w*(Error|Exception)\b\s*[:(]|\b(exception|invariant|unhandled|assertion)\b/i,
  /native ?module|turbomodule|requireNativeComponent/i,
  /\b(java|javax|kotlin|kotlinx|android|androidx|com|org|expo|okhttp3)\.[a-z]\w*\.\w/,   // package names
  /NS\w*ErrorDomain|Error Domain=|\bCode=-?\d+|^Error code:? \d+|\berrno\b/,
  /\bE(ACCES|AGAIN|BADF|BUSY|EXIST|INVAL|IO|ISDIR|MFILE|NOENT|NOMEM|NOSPC|NOTDIR|NOTEMPTY|PERM|PIPE|ROFS)\b|\b[A-Z][A-Z0-9]+_[A-Z0-9_]+\b/,   // ENOENT, SQLITE_BUSY, ERR_X
  /\bhttp\s*\d{3}\b|\bstatus( code)?:? ?\d{3}\b|^[45]\d\d\b[\s:–-]*(page|not found|bad|internal|forbidden|unauthori|service|gateway|error|$)/i,
  /^(internal server error|bad gateway|service unavailable|gateway time-?out|bad request|not found|forbidden|unauthori[sz]ed|too many requests|conflict|unprocessable entity)\.?$/i,
];
// Words that legitimately start lower-case or carry an inner capital.
const BRAND = '(?:iPhone|iPad|iOS|iCloud|iMessage|macOS|eSIM)\\b';
// A lower-case start is a library or internal phrase ("offer failed",
// "e2ee: no session…", "drive upload 403"): our own copy and the server's
// sentences start with a capital, a digit, or are not in Latin script.
const LOWER_START_RE = new RegExp(`^(?!${BRAND})[a-z]`);
// camelCase identifiers are field names ("otherUserId required").
const CAMEL_RE = new RegExp(`\\b(?!${BRAND})[a-z]+[A-Z][A-Za-z]*\\b`);

/** `m` when it reads like copy written for the user, otherwise null. */
function readable(m: string): string | null {
  if (!m || m.length > 220) return null;
  if (looksLikeCode(m)) return null;
  if (LOWER_START_RE.test(m) || CAMEL_RE.test(m)) return null;
  for (const re of NOISE) if (re.test(m)) return null;
  return m;
}

/** What to tell the user for an HTTP status when the server gave no sentence. */
export function messageForStatus(status: number): string | null {
  if (status === 401) return 'Your session has expired. Please sign in again.';
  if (status === 403) return "You don't have permission to do that.";
  if (status === 404) return "That isn't available right now.";
  if (status === 408 || status === 504) return MSG_TIMEOUT;
  if (status === 410) return "That isn't available any more.";
  if (status === 413) return 'That is too large to send.';
  if (status === 429) return 'Too many attempts. Please wait a moment and try again.';
  if (status >= 500) return 'crazzychat is having trouble right now. Please try again shortly.';
  return null;
}

/**
 * A readable message for any thrown value. `fallback` should say what failed in
 * the screen's own terms ("Couldn't load your notes.").
 */
export function friendlyError(e: unknown, fallback: string = MSG_GENERIC): string {
  const fb = typeof fallback === 'string' && fallback.trim() ? fallback : MSG_GENERIC;
  if (e == null) return fb;
  const links = chain(e);

  // 1. Could not reach the server at all — the same answer whoever wrapped it.
  for (const x of links) {
    const kind = transportKind(x);
    if (kind === 'network') return MSG_OFFLINE;
    if (kind === 'timeout') return MSG_TIMEOUT;
  }
  // 2. A sentence meant for the user: the error's own, else one it wraps.
  //    The catch-all sentence says less than the screen's own fallback.
  for (const x of links) {
    const said = readable(messageOf(x));
    if (said && said !== MSG_GENERIC) return said;
  }
  // 3. Nothing readable: speak for the HTTP status if there was one.
  for (const x of links) {
    const status = statusOf(x);
    const byStatus = status !== undefined ? messageForStatus(status) : null;
    if (byStatus) return byStatus;
  }
  return fb;
}

export default {};
