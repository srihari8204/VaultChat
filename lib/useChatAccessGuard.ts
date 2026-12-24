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
import { getCachedChat } from './localDb';
import { hasChatAccess } from './sessionLock';

export async function chatNeedsUnlock(chatId: string): Promise<boolean> {
  if (!chatId || hasChatAccess(chatId)) return false;
  const [lock, cached] = await Promise.all([
    getLock(chatId).catch(() => null),
    getCachedChat(chatId).catch(() => null),
  ]);
  return !!lock || !!(cached as any)?.hidden;
}

export function useChatAccessGuard(chatId: string | undefined | null): boolean {
  const router = useRouter();
  const [blocked, setBlocked] = useState(true);
  useEffect(() => {
    let alive = true;
    if (!chatId) { setBlocked(false); return; }
    setBlocked(true);
    chatNeedsUnlock(chatId).then((needs) => {
      if (!alive) return;
      if (needs) router.replace({ pathname: '/chat', params: { id: chatId } } as any);
      else setBlocked(false);
    });
    return () => { alive = false; };
  }, [chatId, router]);
  return blocked;
}

export default {};
