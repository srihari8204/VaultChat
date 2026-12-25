// "Delete for me" — a local-only hide list, per chat.
//
// The message cache can't hold this: the next server sync upserts the row and
// resets deleted_at, so the message came back on reopen. This list is consulted
// at render time instead, so a re-sync can't undo it.
//
// Key is under the vc_cache_ prefix so logout clears it with the rest.
import AsyncStorage from '@react-native-async-storage/async-storage';

const key = (chatId: string) => `vc_cache_hidden_${chatId}`;
const MAX = 5000;   // newest kept; far beyond what anyone hides by hand

export async function getHiddenMessageIds(chatId: string): Promise<Set<number>> {
  try {
    const raw = await AsyncStorage.getItem(key(chatId));
    const arr = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(arr) ? arr.map(Number).filter(Number.isFinite) : []);
  } catch { return new Set(); }
}

export async function hideMessageLocally(chatId: string, id: number): Promise<void> {
  if (!Number.isFinite(id) || id <= 0) return;
  const set = await getHiddenMessageIds(chatId);
  set.add(id);
  const arr = [...set].slice(-MAX);
  try { await AsyncStorage.setItem(key(chatId), JSON.stringify(arr)); } catch {}
}

export default {};
