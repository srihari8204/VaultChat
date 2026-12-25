// Guard for screens that show a chat's content outside the chat screen itself
// (in-chat search, media gallery, export, contact info).
//
// A chat can be protected two ways: a per-chat lock (lib/chatLock) or "hidden"
// (opened only through the PIN-gated Hidden Chats screen). Both were enforced
// only inside app/chat.tsx, so any other screen that took a chatId showed the
// content with no PIN. This hook sends such a visit to the chat screen, which
// owns the unlock UI, unless the user has already unlocked that chat this
// session.
//
// Returns true while access is undecided or denied — render a blank screen then.
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { getLock } from './chatLock';
import { getChat } from './chatService';
import { isClearedChat } from './clearedChats';
import { getCachedChat } from './localDb';
import { hasChatAccess } from './sessionLock';

// FAIL CLOSED: a lock table or chat row that cannot be read counts as locked.
// Reading "no answer" as "not locked" opened every locked chat on this path.
export async function chatNeedsUnlock(chatId: string): Promise<boolean> {
  if (!chatId || hasChatAccess(chatId)) return false;
  const [locked, hidden] = await Promise.all([
    getLock(chatId).then((l) => !!l, () => true),
    getCachedChat(chatId).then(async (c) => !!c?.hidden && !(await isClearedChat(chatId)), () => true),
  ]);
  return locked || hidden;
}

/** For a screen opened on one chat: when this device cannot say whether the chat
 *  is hidden (no row, or it cannot be read), ask the server. Unreachable means the
 *  chat screen decides, by the same rule it applies to itself — so an ordinary
 *  chat that opens offline is not trapped here. */
async function visitNeedsUnlock(chatId: string): Promise<boolean> {
  if (hasChatAccess(chatId)) return false;
  if (await getLock(chatId).then((l) => !!l, () => true)) return true;
  if (await isClearedChat(chatId)) return false;
  const row = await getCachedChat(chatId).catch(() => null);
  if (row) return !!row.hidden;
  return getChat(chatId).then((c) => !!c.hidden, () => true);
}

export function useChatAccessGuard(chatId: string | undefined | null): boolean {
  const router = useRouter();
  const [blocked, setBlocked] = useState(true);
  useEffect(() => {
    let alive = true;
    if (!chatId) { setBlocked(false); return; }
    setBlocked(true);
    visitNeedsUnlock(chatId).then((needs) => {
      if (!alive) return;
      if (needs) router.replace({ pathname: '/chat', params: { id: chatId } } as any);
      else setBlocked(false);
    });
    return () => { alive = false; };
  }, [chatId, router]);
  return blocked;
}

export default {};
