// The user's own live-location share, as a session that outlives the screen.
//
// It used to live inside app/location.tsx: the GPS watcher and the countdown
// were screen state, so going back to the chat (the natural thing to do after
// pressing "Start") ended the share at once — while the peer's chat still
// showed the "sharing live" card. One session at a time, kept here; the screen
// only starts, stops and displays it.
//
// Runs while the app is in the foreground (and for as long as the OS keeps the
// foreground watcher alive in the background). It always ends at `until`.
import * as Location from 'expo-location';
import { emit } from './socket';
import { encryptPosition } from './liveLocationCrypto';

export interface LiveShare { chatId: string; until: number; address: string }

let session: (LiveShare & { key: string }) | null = null;
let watcher: Location.LocationSubscription | null = null;
let endTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const changed = () => { for (const l of [...listeners]) { try { l(); } catch {} } };

export function getLiveShare(): LiveShare | null {
  if (session && Date.now() >= session.until) stopLiveShare();
  return session ? { chatId: session.chatId, until: session.until, address: session.address } : null;
}
export function onLiveShareChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

function push(lat: number, lng: number): void {
  const s = session;
  if (!s) return;
  if (Date.now() >= s.until) { stopLiveShare(); return; }
  const blob = encryptPosition(s.key, { lat, lng, address: s.address });
  if (blob) emit('live_location_update', { chatId: s.chatId, blob, until: s.until }).catch(() => {});
}

/** Begin relaying positions for a share whose key the peer already holds. */
export async function startLiveShare(o: {
  chatId: string; key: string; until: number; address: string; first: { lat: number; lng: number };
  onPosition?: (p: Location.LocationObject) => void;
}): Promise<void> {
  stopLiveShare();                      // one share at a time
  session = { chatId: o.chatId, key: o.key, until: o.until, address: o.address };
  push(o.first.lat, o.first.lng);
  try {
    watcher = await Location.watchPositionAsync(
      { accuracy: Location.Accuracy.Balanced, timeInterval: 5000, distanceInterval: 10 },
      (p) => { push(p.coords.latitude, p.coords.longitude); try { o.onPosition?.(p); } catch {} },
    );
  } catch (e) {
    stopLiveShare();
    throw e;
  }
  if (!session) { try { watcher?.remove(); } catch {} watcher = null; return; }   // stopped meanwhile
  endTimer = setTimeout(stopLiveShare, Math.max(0, o.until - Date.now()));
  changed();
}

/** Stop the share and tell the peer, so their "live" card clears. */
export function stopLiveShare(): void {
  const s = session;
  session = null;
  try { watcher?.remove(); } catch {}
  watcher = null;
  if (endTimer) { clearTimeout(endTimer); endTimer = null; }
  if (s) { emit('live_location_stop', { chatId: s.chatId }).catch(() => {}); changed(); }
}

export default {};
