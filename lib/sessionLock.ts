// In-memory app-unlock flag for the MPIN gate.
//
// Resets to false on every cold start (full JS reload), so a signed-in user
// with an MPIN is asked to unlock each launch. Stays true while the app is
// warm, so navigating around doesn't re-prompt. enter-mpin / set-mpin call
// markUnlocked() on success; logout calls lockSession().
let unlocked = false;

// Locked or hidden chats the user has authenticated for. The chat screen grants
// access when its lock passes and withdraws it when it closes; every other
// screen that shows a chat's content asks for it (lib/useChatAccessGuard.ts).
const chatGrants = new Set<string>();
export function grantChatAccess(chatId: string): void { if (chatId) chatGrants.add(chatId); }
export function revokeChatAccess(chatId: string): void { chatGrants.delete(chatId); }
export function hasChatAccess(chatId: string): boolean { return chatGrants.has(chatId); }

// ── the screen the app is held at ───────────────────────────────────────────
//
// '/app-lock' until this launch is unlocked, '/onboard' while nobody is signed
// in, null once inside. The lock used to be only a route picked once at launch,
// so a notification tap or a link opened a chat on top of it. app/_layout.tsx
// now covers and sends back every other screen while this is set.
export type Hold = '/app-lock' | '/onboard';
let hold: Hold | null = null;
const holdListeners = new Set<() => void>();
function setHold(next: Hold | null): void {
  if (hold === next) return;
  hold = next;
  holdListeners.forEach((l) => l());
}
export function holdAt(at: Hold): void { lockSession(); setHold(at); }
export function getHold(): Hold | null { return hold; }
export function onHoldChange(cb: () => void): () => void {
  holdListeners.add(cb);
  return () => { holdListeners.delete(cb); };
}

/** Screens that work without being inside: signing in, unlocking, recovery, the
 *  "device blocked" notice, and a ringing or live call (as on a phone's own lock
 *  screen; a link cannot open those, see app/+native-intent.ts). */
export function openWhileHeld(pathname: string): boolean {
  return pathname === '/app-lock' || pathname === '/onboard' || pathname.startsWith('/onboard-')
    || pathname === '/email-verify' || pathname === '/mpin-entry' || pathname === '/mpin-recover'
    || pathname === '/blocked' || pathname === '/incoming-call' || pathname === '/voicecall'
    || pathname === '/videocall' || pathname === '/group-call-active';
}

export function markUnlocked(): void { unlocked = true; setHold(null); }
export function lockSession(): void { unlocked = false; chatGrants.clear(); }
export function isUnlocked(): boolean { return unlocked; }

export default { markUnlocked, lockSession, isUnlocked };
