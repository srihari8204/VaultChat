// lib/ringTracker.ts — which caller we're currently showing the incoming-call
// screen for. Lets the root layout de-dupe the caller's repeated call_incoming
// "ring" packets (re-sent every few seconds so a woken/killed device can still
// catch the offer) instead of stacking a new screen each time.

let ringingPeer: string | null = null;
let ringingUntil = 0;
// Longer than any ring lasts (the ringing screen gives up after 45 s). A ring
// from this person is ignored while the marker is up, so one left behind — the
// app went away before anything could clear it — must run out by itself, or
// their calls would never ring again until the app restarted.
const RING_MAX_MS = 60_000;
// The caller re-rings every 3 s, so one more ring is often already on its way
// when Decline is pressed. It must not bring the ringing screen back.
const DECLINED_QUIET_MS = 2_500;

export function setRingingPeer(p: string | null): void { ringingPeer = p; ringingUntil = Date.now() + RING_MAX_MS; }
export function getRingingPeer(): string | null {
  if (ringingPeer !== null && Date.now() > ringingUntil) ringingPeer = null;
  return ringingPeer;
}

/** This person's ring is over. Leaves alone a ring that belongs to somebody
 *  else: a call screen closing must not clear the marker of a second caller. */
export function releaseRing(p: string, declined = false): void {
  if (ringScreenPeer === p) ringScreenPeer = null;
  if (ringingPeer !== p) return;
  if (declined) ringingUntil = Date.now() + DECLINED_QUIET_MS;
  else ringingPeer = null;
}

// WHICH PEER ACTUALLY HAS A RING SCREEN ON STACK — not the same thing as
// ringingPeer, and conflating the two removed the ring screen entirely.
//
// ringingPeer is set the moment a call_incoming arrives, BEFORE the branch that
// decides between the in-app screen and an OS notification. So on a backgrounded
// device it is set while only a notification exists. Guarding the router push on
// it therefore refused to open the screen when the user finally tapped that
// notification — the call rang, the tap did nothing.
//
// This one is set ONLY by the code that pushes /incoming-call, and cleared when
// that screen unmounts, so "is a ring screen already up?" has an honest answer.
let ringScreenPeer: string | null = null;

export function setRingScreenPeer(p: string | null): void { ringScreenPeer = p; }
export function getRingScreenPeer(): string | null { return ringScreenPeer; }

// The ring screen's own Accept, while it is up. Answer pressed on the
// notification goes through it, so there is one way to answer: opening a call
// screen beside it left the ring screen underneath, which then logged a missed
// call and closed the call in front of it.
let ringScreenAccept: { peer: string; accept: () => void } | null = null;
export function setRingScreenAccept(peer: string, accept: (() => void) | null): void {
  if (accept) ringScreenAccept = { peer, accept };
  else if (ringScreenAccept?.peer === peer) ringScreenAccept = null;
}
/** Whose ring screen is up right now, if any. */
export function ringOnScreen(): string | null { return ringScreenAccept?.peer ?? null; }
/** Accept this person's ring on the ring screen. False: no such screen is up. */
export function acceptOnRingScreen(peer: string): boolean {
  if (ringScreenAccept?.peer !== peer) return false;
  ringScreenAccept.accept();
  return true;
}

// A call action chosen from a notification while the app wasn't foregrounded —
// consumed once the app is up so it can route/act on it.
export type PendingCall = { action: 'answer' | 'decline'; data: any };
let pendingCall: PendingCall | null = null;
export function setPendingCall(p: PendingCall | null): void { pendingCall = p; }
export function consumePendingCall(): PendingCall | null { const p = pendingCall; pendingCall = null; return p; }

export default {};
