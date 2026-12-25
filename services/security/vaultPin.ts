// services/security/vaultPin.ts — the file Vault's own PIN.
//
// The Vault encrypts its files WITH the PIN (lib/vaultCrypto), so it cannot
// borrow the device PIN in pinStore: that one can be replaced from Settings at
// any time without the old one, and every Vault file would be unreadable from
// then on. It could not be opened with it either — the gate asked for 8 digits
// and the device PIN is 6, so nobody ever got in.
//
// Same scrypt record and same wrong-PIN tracker as pinStore, under their own
// keys: guesses at the Vault must not lock the app's own PIN, or the reverse.

import * as SecureStore from 'expo-secure-store';
import { makePinRecordAsync, checkPinRecordAsync, type PinRecord } from './vaultKeys';
import { createPinAttemptTracker } from './pinAttempts';
import * as pinStore from './pinStore';

export const VAULT_PIN_KEY = 'vc_vault_pin_v1';
export const VAULT_MANIFEST_KEY = 'vault_manifest';   // the list of files
const FAIL_PREFIX = 'vault_';                         // 'vault_vc_pin_fail_state'

export const NEW_PIN_LENGTH = 6;
const OLD_PIN_LENGTH = 8;

/** The record plus how many digits it takes, so the gate knows when to check. */
type VaultPinRecord = PinRecord & { len: number };

const attempts = createPinAttemptTracker({
  get: (k) => SecureStore.getItemAsync(FAIL_PREFIX + k),
  set: (k, v) => SecureStore.setItemAsync(FAIL_PREFIX + k, v),
  del: (k) => SecureStore.deleteItemAsync(FAIL_PREFIX + k),
});

async function read(): Promise<VaultPinRecord | null> {
  const raw = await SecureStore.getItemAsync(VAULT_PIN_KEY);
  return raw ? JSON.parse(raw) : null;
}

/**
 * How the Vault opens on this phone:
 *   enter  — it has a PIN;
 *   old    — it holds files but no PIN of its own: they are encrypted with the
 *            8-digit PIN an old build kept in pinStore, and offering to create a
 *            new PIN would strand them;
 *   create — nothing there yet.
 * Throws when storage cannot be read; that must not be mistaken for `create`.
 */
export async function vaultPinState(): Promise<{ mode: 'enter' | 'old' | 'create'; length: number }> {
  const rec = await read();
  if (rec) return { mode: 'enter', length: rec.len };
  const manifest = await SecureStore.getItemAsync(VAULT_MANIFEST_KEY);
  if (manifest && manifest !== '[]') return { mode: 'old', length: OLD_PIN_LENGTH };
  return { mode: 'create', length: NEW_PIN_LENGTH };
}

export async function createVaultPin(pin: string): Promise<void> {
  const rec: VaultPinRecord = { ...(await makePinRecordAsync(pin)), len: pin.length };
  await SecureStore.setItemAsync(VAULT_PIN_KEY, JSON.stringify(rec));
}

/** Null when the PIN is right, otherwise what to tell the user. */
export async function tryVaultPin(pin: string): Promise<string | null> {
  const wait = await attempts.getBackoffMs().catch(() => 0);
  if (wait > 0) return `Too many wrong PINs. Try again in ${Math.ceil(wait / 1000)} seconds.`;

  const rec = await read();
  if (rec ? await checkPinRecordAsync(rec, pin) : await pinStore.verifyPin(pin)) {
    if (!rec) await createVaultPin(pin);
    await attempts.recordSuccess().catch(() => {});
    return null;
  }
  await attempts.recordFailure().catch(() => {});
  return 'Incorrect PIN. Try again.';
}

/** Forget the PIN. Only ever together with the files it encrypts. */
export async function clearVaultPin(): Promise<void> {
  await SecureStore.deleteItemAsync(VAULT_PIN_KEY);
  await attempts.recordSuccess().catch(() => {});
}
