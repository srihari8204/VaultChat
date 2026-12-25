// lib/chatLock.ts — real per-chat lock.
//
// Locked chats require biometric and/or a PIN before app/chat.tsx will render
// their messages. The PIN is not stored in clear, only as a SHA-256 hash; that
// keeps it off the screen, but a 4–8 digit PIN can be recovered from the hash
// by anyone able to read the app's storage. This lock stops someone holding the
// unlocked phone — it is not encryption. Config lives in AsyncStorage
// (device-local, like the rest of the app-lock settings).

import 'react-native-get-random-values';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as LocalAuthentication from 'expo-local-authentication';
import { Platform } from 'react-native';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { clearPinFails, tryPin } from './pinThrottle';

const KEY = 'vc_locked_chats';

export type LockMethod = 'biometric' | 'pin' | 'both';
export type AutoLockTimer = 0 | 60 | 300;

export interface LockedChat {
  chatId: string;
  chatName: string;
  locked: boolean;
  lockMethod: LockMethod;
  autoLockTimer: AutoLockTimer;
  pinHash?: string;       // SHA-256 of the PIN — never the raw PIN
}

function hashPin(pin: string): string {
  return bytesToHex(sha256(new TextEncoder().encode('vaultchat-chatlock-v1:' + pin)));
}

export async function getAllLocks(): Promise<Record<string, LockedChat>> {
  try { const raw = await AsyncStorage.getItem(KEY); return raw ? JSON.parse(raw) : {}; }
  catch { return {}; }
}
async function saveAll(d: Record<string, LockedChat>): Promise<void> {
  await AsyncStorage.setItem(KEY, JSON.stringify(d));
}
// For the two writers below. A read that FAILED must not be taken for "no
// locks": saving one lock would then write the list back without the others.
async function readForWrite(): Promise<Record<string, LockedChat>> {
  const raw = await AsyncStorage.getItem(KEY);
  if (!raw) return {};
  try { return JSON.parse(raw) || {}; } catch { return {}; }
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
  const all = await readForWrite();
  all[chatId] = {
    chatId, chatName, locked: true, lockMethod: method, autoLockTimer: timer,
    pinHash: pin ? hashPin(pin) : undefined,
  };
  await saveAll(all);
}

export async function removeChatLock(chatId: string): Promise<void> {
  const all = await readForWrite();
  delete all[chatId];
  await saveAll(all);
}

export function verifyPin(lock: LockedChat, pin: string): boolean {
  return !!lock.pinHash && lock.pinHash === hashPin(pin);
}

const FAILS_KEY = 'chat_pin_fails';
/** Check a chat PIN under the wrong-PIN limit. Null when right, otherwise what
 *  to tell the user. A 4-digit PIN could be guessed without any limit before. */
export function tryChatPin(lock: LockedChat, pin: string): Promise<string | null> {
  return tryPin(FAILS_KEY, () => verifyPin(lock, pin));
}

/** The account MPIN was accepted instead: the wait does not apply any more. */
export const clearChatPinFails = (): Promise<void> => clearPinFails(FAILS_KEY);

export async function verifyBiometric(reason = 'Unlock chat'): Promise<boolean> {
  if (Platform.OS === 'web') return true;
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
