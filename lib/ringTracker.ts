// lib/ringTracker.ts — which caller we're currently showing the incoming-call
// screen for. Lets the root layout de-dupe the caller's repeated call_incoming
// "ring" packets (re-sent every few seconds so a woken/killed device can still
// catch the offer) instead of stacking a new screen each time.

let ringingPeer: string | null = null;
let ringingSince = 0;
// Longer than any ring lasts (the ringing screen gives up after 50 s). While one
// person rings, everyone else waits, so a marker left behind must run out.
const RING_MAX_MS = 60_000;

export function setRingingPeer(p: string | null): void { ringingPeer = p; ringingSince = Date.now(); }
export function getRingingPeer(): string | null {
  if (ringingPeer !== null && Date.now() - ringingSince > RING_MAX_MS) ringingPeer = null;
  return ringingPeer;
}

// A call action chosen from a notification while the app wasn't foregrounded —
// consumed once the app is up so it can route/act on it.
export type PendingCall = { action: 'answer' | 'decline' | 'open_calls'; data: any };
let pendingCall: PendingCall | null = null;
const pendingListeners = new Set<(p: PendingCall) => void>();
export function setPendingCall(p: PendingCall | null): void {
  pendingCall = p;
  if (p) for (const l of [...pendingListeners]) { try { l(p); } catch {} }
}
/** Told when a notification action is recorded (same JS runtime as the app when
 *  it is alive in the background), so it can be acted on without a relaunch. */
export function onPendingCall(fn: (p: PendingCall) => void): () => void {
  pendingListeners.add(fn);
  return () => { pendingListeners.delete(fn); };
}
export function consumePendingCall(): PendingCall | null { const p = pendingCall; pendingCall = null; return p; }

export default {};
