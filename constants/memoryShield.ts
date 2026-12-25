import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';

export interface DestructionLog {
  timestamp: number;
  itemsDestroyed: number;
  certificate: string;
  reason: 'manual' | 'panic' | 'breach' | 'timeout' | 'failedlogin';
}

export interface ShieldStatus {
  isArmed: boolean;
  autoDestructEnabled: boolean;
  autoDestructMinutes: number;
  panicWordEnabled: boolean;
  panicWord: string;
  failedLoginLimit: number;
  lastActivity: number;
  destructionLog: DestructionLog[];
}

const SHIELD_KEY = 'vaultchat_shield_status';
const DESTRUCTION_LOG_KEY = 'vaultchat_destruction_log';
const SECURE_STORE_KEYS = ['vaultchat_private_key','vaultchat_face_key','vaultchat_session','vaultchat_master_key'];

/**
 * Erase this account from the phone.
 *
 * This used to delete four SecureStore keys the app never writes and clear
 * AsyncStorage — the user stayed signed in, and the message database, vault,
 * notes, ledgers and encryption keys were all still there behind a screen that
 * said they had been destroyed. It now does what it claims:
 *   1. signs out (revokes the session with the server when online, removes the
 *      tokens and this device's push registration);
 *   2. erases everything stored for the account — see lib/accountData.
 * The account itself, and messages already delivered to other people, are not
 * affected: this is about what is on THIS phone.
 */
export const executeMemoryShield = async (reason: 'manual' | 'panic' | 'breach' | 'timeout' | 'failedlogin'): Promise<DestructionLog> => {
  let before = 0;
  try { before = (await AsyncStorage.getAllKeys()).length; } catch (e) {}
  for (const key of SECURE_STORE_KEYS) { try { await SecureStore.deleteItemAsync(key); } catch (e) {} }

  // Purge first, then sign out: if the app is killed half-way, the data is
  // already gone and the next launch simply finds a signed-out phone.
  let purged = false;
  try { await require('../lib/accountData').purgeAccountData(); purged = true; } catch (e) {}
  try { await require('../app/(constants)/authService').logoutUser(); } catch (e) {}
  if (!purged) { try { await require('../lib/accountData').purgeAccountData(); purged = true; } catch (e) {} }
  if (!purged) throw new Error('Memory Shield could not erase this phone');

  let after = 0;
  try { after = (await AsyncStorage.getAllKeys()).length; } catch (e) {}
  const itemsDestroyed = Math.max(0, before - after);
  const hash = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, reason + Date.now().toString());
  const log: DestructionLog = { timestamp: Date.now(), itemsDestroyed, certificate: hash, reason };
  // Written AFTER the purge, so the record of the wipe is the one thing left.
  try {
    await AsyncStorage.setItem(DESTRUCTION_LOG_KEY, JSON.stringify([log]));
  } catch (e) {}
  return log;
};

export const loadShieldStatus = async (): Promise<ShieldStatus> => {
  try { const data = await AsyncStorage.getItem(SHIELD_KEY); if (data) return JSON.parse(data); } catch (e) {}
  return { isArmed: true, autoDestructEnabled: false, autoDestructMinutes: 60, panicWordEnabled: false, panicWord: '', failedLoginLimit: 3, lastActivity: Date.now(), destructionLog: [] };
};

export const saveShieldStatus = async (status: ShieldStatus): Promise<void> => {
  await AsyncStorage.setItem(SHIELD_KEY, JSON.stringify(status));
};

export const loadDestructionLogs = async (): Promise<DestructionLog[]> => {
  try { const data = await AsyncStorage.getItem(DESTRUCTION_LOG_KEY); return data ? JSON.parse(data) : []; } catch (e) { return []; }
};

export const updateActivity = async (): Promise<void> => {
  const status = await loadShieldStatus();
  status.lastActivity = Date.now();
  await saveShieldStatus(status);
};

export const reasonLabels: Record<string, string> = {
  manual: 'Manual Trigger',
  panic: 'Panic Word',
  breach: 'Breach Detected',
  timeout: 'Auto-Destruct Timeout',
  failedlogin: 'Failed Login Limit',
};
