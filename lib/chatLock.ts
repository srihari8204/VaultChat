// lib/chatLock.ts — real per-chat lock.
//
// Locked chats require biometric and/or a PIN before app/chat.tsx will render
// their messages. The PIN is never stored in clear — only a salted SHA-256
// hash. Config lives in AsyncStorage (device-local, like the rest of the
// app-lock settings).

import 'react-native-get-random-values';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { Platform } from 'react-native';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { backoffFor } from '../services/security/pinAttempts';

const KEY = 'vc_locked_chats';
const FAILS_KEY = 'vc_chat_pin_fails';

export type LockMethod = 'biometric' | 'pin' | 'both';
export type AutoLockTimer = 0 | 60 | 300;

export interface LockedChat {
  chatId: string;
  chatName: string;
  locked: boolean;
  lockMethod: LockMethod;
  autoLockTimer: AutoLockTimer;
  pinHash?: string;       // salted SHA-256 — never the raw PIN
}

function hashPin(pin: string): string {
  return bytesToHex(sha256(new TextEncoder().encode('vaultchat-chatlock-v1:' + pin)));
}

// ABSENT IS NOT THE SAME AS UNREADABLE.
//
// This used to be try { ... } catch { return {}; }, so a corrupt or unreadable
// lock table read as "no chat is locked anywhere". Every caller inherited that:
// app/chat.tsx has a deliberate fail-closed catch that this swallow turned into
// DEAD CODE, and chat-export.tsx opened its export gate the same way. Patching
// the callers could never work while the shared reader lied to all of them.
//
// Now a missing key returns {} (genuinely nothing locked) and a storage or
// parse failure THROWS, so each caller decides - and all three fail closed
// (2026-09-17).
export async function getAllLocks(): Promise<Record<string, LockedChat>> {
  await loadFails();   // so verifyPin, which cannot wait, already knows them
  const raw = await AsyncStorage.getItem(KEY);
  if (raw == null) return {};
  const parsed = JSON.parse(raw) as Record<string, LockedChat>;
  // Array.isArray as well as typeof: typeof [] is 'object', so a truncated or
  // rewritten blob that parses as an ARRAY sailed through this guard and then
  // read as "no chat is locked anywhere" - the exact fail-open this throw was
  // added to close, surviving in one shape (2026-09-17).
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('chatLock: lock table is not an object');
  }
  return parsed;
}
async function saveAll(d: Record<string, LockedChat>): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify(d));
}

export async function getLock(chatId: string): Promise<LockedChat | null> {
  const all = await getAllLocks();
  const e = all[chatId];
  return e && e.locked ? e : null;
}

export async function isChatLocked(chatId: string): Promise<boolean> {
  return !!(await getLock(chatId));
}

export async function setChatLock(
  chatId: string, chatName: string, method: LockMethod, timer: AutoLockTimer, pin?: string,
): Promise<void> {
  const all = await getAllLocks();
  all[chatId] = {
    chatId, chatName, locked: true, lockMethod: method, autoLockTimer: timer,
    pinHash: pin ? hashPin(pin) : undefined,
  };
  await saveAll(all);
}

export async function removeChatLock(chatId: string): Promise<void> {
  const all = await getAllLocks();
  delete all[chatId];
  await saveAll(all);
}

// ── Wrong-PIN limit ─────────────────────────────────────────────────────
//
// A chat PIN is 4 to 8 digits and could be guessed as fast as someone could
// type, on every screen that asks for it. The limit lives inside verifyPin so no
// caller can forget it, and uses the same waits as the app's own PIN
// (services/security/pinAttempts): from the second wrong PIN on, up to 60 s,
// forgotten after 15 quiet minutes. Kept in storage, so closing the app does not
// reset it. Counted per chat: opening a chat whose PIN you know must not clear
// the guesses made at another one.
const FAILS_DECAY_MS = 15 * 60_000;
let fails: Record<string, { n: number; at: number }> = {};
let failsLoaded: Promise<void> | null = null;

function loadFails(): Promise<void> {
  return (failsLoaded ??= AsyncStorage.getItem(FAILS_KEY).then((raw) => {
    const v = raw ? JSON.parse(raw) : null;
    if (v && typeof v === 'object' && !Array.isArray(v)) fails = { ...v, ...fails };
  }).catch(() => {}));
}

/** How long this chat's PIN is refused without being looked at. 0 = not at all. */
export function chatPinWaitMs(chatId: string, now: number = Date.now()): number {
  const f = fails[chatId];
  if (!f || !(f.n > 0) || now - f.at > FAILS_DECAY_MS) return 0;
  // Never more than one full wait, even when the clock was set back.
  return Math.max(0, Math.min(backoffFor(f.n), backoffFor(f.n) - (now - f.at)));
}

/** What to say while the PIN is being refused; null when it is not. */
export function chatPinWaitText(chatId: string): string | null {
  const s = Math.ceil(chatPinWaitMs(chatId) / 1000);
  return s > 0 ? `Too many wrong PINs. Try again in ${s} second${s === 1 ? '' : 's'}.` : null;
}

export function verifyPin(lock: LockedChat, pin: string): boolean {
  const { chatId } = lock;
  if (!pin || !lock.pinHash || chatPinWaitMs(chatId) > 0) return false;
  const ok = lock.pinHash === hashPin(pin);
  const f = fails[chatId];
  if (ok && !f) return true;
  if (ok) delete fails[chatId];
  else fails[chatId] = { n: (f && Date.now() - f.at <= FAILS_DECAY_MS ? f.n : 0) + 1, at: Date.now() };
  AsyncStorage.setItem(FAILS_KEY, JSON.stringify(fails)).catch(() => {});
  return ok;
}

// FAIL CLOSED ON WEB.
//
// This used to `return true` on web, and web is a configured platform (app.json)
// — so in a browser build every biometric-locked chat opened with no check at
// all, the export gate included. expo-local-authentication has no real web
// implementation, so "no answer" was being read as "yes".
//
// The rest of the app already treats web as "biometrics do not exist here":
// app/lock.tsx sends web straight to the secret-code stage, and hasBiometric()
// below already returns false. This now agrees with both. Callers that also
// hold a PIN fall through to it, so a web user with a PIN is not stranded —
// only a biometric-only chat is, and that is the correct answer (2026-09-17).
export async function verifyBiometric(reason = 'Unlock chat'): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try {
    const hw = await LocalAuthentication.hasHardwareAsync();
    const enrolled = await LocalAuthentication.isEnrolledAsync();
    if (!hw || !enrolled) return false;
    const r = await LocalAuthentication.authenticateAsync({ promptMessage: reason, fallbackLabel: 'Use PIN' });
    return r.success;
  } catch { return false; }
}

export async function hasBiometric(): Promise<boolean> {
  if (Platform.OS === 'web') return false;
  try { return (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync()); }
  catch { return false; }
}

export default {};
