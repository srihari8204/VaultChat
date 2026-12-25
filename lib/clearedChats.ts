// lib/clearedChats.ts — chats emptied with "Clear chat" on this phone.
//
// Clearing also sets the server's `hidden` flag, the only way to keep the chat
// from coming straight back into the list. That is not the user hiding it: there
// is nothing left in it to protect, and opening the same person from Contacts
// must not ask for the Hidden Chats PIN. The vc_cache_ prefix ties the list to the
// signed-in account: a sign-out removes it.
import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'vc_cache_cleared_chats';

async function read(): Promise<string[]> {
  try { const v = JSON.parse((await AsyncStorage.getItem(KEY)) ?? '[]'); return Array.isArray(v) ? v : []; }
  catch { return []; }   // unknown = asks for the PIN
}

export async function isClearedChat(chatId: string): Promise<boolean> {
  return (await read()).includes(chatId);
}

export async function setClearedChat(chatId: string, cleared: boolean): Promise<void> {
  const ids = await read();
  if (ids.includes(chatId) === cleared) return;
  await AsyncStorage.setItem(KEY, JSON.stringify(cleared ? [...ids, chatId] : ids.filter((id) => id !== chatId)));
}
