// The user's own live-location share, as a session that outlives the screen.
//
// It used to live inside app/location.tsx: the GPS watcher and the countdown
// were screen state, so going back to the chat (the natural thing to do after
// pressing "Start") ended the share at once. One session at a time, kept here;
// the screen only starts, stops and displays it.
//
// Runs while the app is in the foreground (and for as long as the OS keeps the
// foreground watcher alive in the background). It always ends at `until`, and
// belongs to the account that started it: no position leaves after a sign-out.
import * as Location from 'expo-location';
import { getAccessToken } from './api';
import { tokenSubject } from './tokenIdentity';
import { emit } from './socket';
import { encryptPosition } from './liveLocationCrypto';

export interface LiveShare {
  chatId: string; until: number; address: string;
  /** Positions sent so far, oldest first. Drawn on the map, never stored. */
  trail: { lat: number; lng: number }[];
}

let session: (LiveShare & { key: string; owner: string }) | null = null;
let watcher: Location.LocationSubscription | null = null;
let endTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const l of [...listeners]) { try { l(); } catch {} } };

export function getLiveShare(): LiveShare | null {
  if (session && Date.now() >= session.until) stopLiveShare();
  return session;
}
export function onLiveShareChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

/** The signed-in account, or '' when there is none (signed out, or sealed). */
const signedInAs = async () => tokenSubject(await getAccessToken().catch(() => null));

async function push(lat: number, lng: number): Promise<void> {
  const me = await signedInAs();
  if (!me || !getLiveShare() || !session) return;
  if (me !== session.owner) { stopLiveShare(false); return; }
  // A device with no fix can report 0,0. That is not a place to send anyone.
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return;
  session = { ...session, trail: [...session.trail, { lat, lng }] };
  const { key, chatId, address, until } = session;
  const blob = encryptPosition(key, { lat, lng, address });
  if (blob) emit('live_location_update', { chatId, blob, until }).catch(() => {});
  changed();
}

/** Begin relaying positions for a share whose key the peer already holds. */
export async function startLiveShare(o: {
  chatId: string; key: string; until: number; address: string; first: { lat: number; lng: number };
}): Promise<void> {
  stopLiveShare();                      // one share at a time
  const owner = await signedInAs();
  session = { chatId: o.chatId, key: o.key, owner, until: o.until, address: o.address, trail: [] };
  await push(o.first.lat, o.first.lng);
  try {
    const sub = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.Balanced, timeInterval: 5000, distanceInterval: 10 },
      (p) => { void push(p.coords.latitude, p.coords.longitude); },
    );
    // Stopped, or replaced by another share, while the watcher was starting.
    if (session?.key !== o.key) { sub.remove(); return; }
    watcher = sub;
  } catch (e) {
    if (session?.key === o.key) stopLiveShare();   // tells the peer the share is over
    throw e;
  }
  endTimer = setTimeout(() => stopLiveShare(), Math.max(0, o.until - Date.now()));
  changed();
}

/** Stop the share and tell the peer, so their "live" card clears. */
export function stopLiveShare(tellPeer = true): void {
  const s = session;
  session = null;
  try { watcher?.remove(); } catch {}
  watcher = null;
  if (endTimer) { clearTimeout(endTimer); endTimer = null; }
  if (s && tellPeer) emit('live_location_stop', { chatId: s.chatId }).catch(() => {});
  if (s) changed();
}

export default {};
