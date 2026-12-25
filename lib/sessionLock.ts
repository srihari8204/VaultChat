// In-memory lock state. Nothing here is persisted: every cold start begins
// LOCKED, and the app re-locks after time in the background.
//
//  • App lock  — one flag for the whole app (device MFA on). The gate that
//    enforces it is components/auth/AppLockGate, mounted once in the root layout
//    so no route, notification tap or deep link can sit on top of it.
//  • Chat access grants — a locked or hidden chat that the user has just
//    authenticated for. Screens that show a chat's content (search, media,
//    export, contact info) require a grant; the chat screen issues it on unlock
//    and withdraws it when it closes.
type Listener = () => void;

let unlocked = false;
const listeners = new Set<Listener>();
const emit = () => { for (const l of [...listeners]) { try { l(); } catch {} } };

// Decoy mode: the duress PIN was entered at the lock. The session is NOT
// unlocked — the gate shows only the decoy account and keeps every real screen
// out of reach until a real unlock.
let decoy = false;

export function markUnlocked(): void { if (!unlocked || decoy) { unlocked = true; decoy = false; emit(); } }
export function lockSession(): void {
  chatGrants.clear();
  if (unlocked) { unlocked = false; }
  decoy = false;
  emit();
}
export function enterDecoy(): void { chatGrants.clear(); unlocked = false; decoy = true; emit(); }
export function isDecoy(): boolean { return decoy; }
export function isUnlocked(): boolean { return unlocked; }
/** Notified on lock, unlock and sign-in/out (so the gate re-reads the session). */
export function onSessionLockChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
/** Call after anything that creates or ends a session (tokens set / cleared). */
export function notifySessionChanged(): void { emit(); }

const chatGrants = new Set<string>();
export function grantChatAccess(chatId: string): void { if (chatId) chatGrants.add(chatId); }
export function revokeChatAccess(chatId: string): void { chatGrants.delete(chatId); }
export function hasChatAccess(chatId: string): boolean { return chatGrants.has(chatId); }

export default { markUnlocked, lockSession, isUnlocked };
