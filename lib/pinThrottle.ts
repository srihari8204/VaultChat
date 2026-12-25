// lib/pinThrottle.ts — wrong-PIN limit for PINs that are checked on the phone
// (the Vault's and the per-chat ones; the account PIN is limited by the server).
//
// Five free tries, then a wait that doubles up to an hour. Kept in SecureStore,
// so closing the app does not reset it.
import * as SecureStore from 'expo-secure-store';

const FREE_TRIES = 5;
const waitAfter = (n: number) => (n < FREE_TRIES ? 0 : Math.min(60_000 * 2 ** (n - FREE_TRIES), 3_600_000));

async function read(key: string): Promise<{ n: number; until: number }> {
  try {
    const v = JSON.parse((await SecureStore.getItemAsync(key)) || '{}');
    return { n: Number(v.n) || 0, until: Number(v.until) || 0 };
  } catch { return { n: 0, until: 0 }; }
}

function inWords(ms: number): string {
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? 'a minute' : `${min} minutes`;
}

/** Check a PIN under the limit kept at `key`. Null when it is right, otherwise
 *  what to tell the user. A try made while waiting is not looked at at all. */
export async function tryPin(key: string, isRight: () => boolean): Promise<string | null> {
  const fails = await read(key);
  const wait = fails.until - Date.now();
  if (wait > 0) return `Too many wrong PINs. Try again in ${inWords(wait)}.`;
  if (isRight()) {
    if (fails.n) await clearPinFails(key);
    return null;
  }
  const n = fails.n + 1;
  const pause = waitAfter(n);
  await SecureStore.setItemAsync(key, JSON.stringify({ n, until: Date.now() + pause })).catch(() => {});
  return pause ? `Incorrect PIN. Try again in ${inWords(pause)}.` : 'Incorrect PIN. Try again.';
}

export async function clearPinFails(key: string): Promise<void> {
  await SecureStore.deleteItemAsync(key).catch(() => {});
}
