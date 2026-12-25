// lib/family/presence.ts — the Family Circle presence engine.
//
// REUSES the exact live-location relay the app already ships: a session key is
// delivered E2E once via a 'location' message (content.lk), then each position is
// sealed and relayed over the socket event 'live_location_update' as an OPAQUE
// blob — the server stamps the sender's userId and fans it out to the circle's
// group room, never seeing coordinates. Family pings carry a bit more (speed, ts)
// so they seal with sealJSON/openJSON instead of encryptPosition.
//
// One watcher: I always see MYSELF on the map; I only BROADCAST when sharing is on.
// On-device geofences post "X arrived at / left <place>" as E2EE system messages.

import * as Location from 'expo-location';
import { getPosition } from '../currentPosition';
import { emit, getSocket, joinChatRoom, leaveChatRoom } from '../socket';
import { newLiveKey, sealJSON, openJSON, putLiveKey, getLiveKey, clearLiveKey } from '../liveLocationCrypto';
import { sendMessage, getMessages, decryptFromChat, ensureChatKnown, type Message } from '../chatService';
import { type Geofence } from './geofence';
import { getPlaces, getSettings, getIngested, addIngested } from './store';
import { readBattery } from './battery';
import { processFix } from './fixPipeline';
import { recordSample } from './history';
import {
  startBackgroundPresence, stopBackgroundPresence, updateBackgroundKey,
  hasBackgroundPermission, isBackgroundRunning,
} from './background';
import { nextMotion, shouldPublish, type MotionState } from './cadence';
import { parseFamilyEvent, ingestAction } from './events';
import { recordAlert } from './alerts';
import { notifyFamilyAlert, notifyEmergencyConnect } from './notify';
import { ESCALATION_GLYPH } from './escalation';
import { onMemberConfirmedOk } from './escalationService';
import { DEFAULT_FAMILY_SETTINGS, type FamilyPing, type MemberPresence } from './types';
import { type LatLng } from '../nav/geo';

const LIVE_WINDOW_MS = 24 * 3600 * 1000;
/** Coalesce message-driven history refreshes (see scheduleRefresh). */
const REFRESH_DEBOUNCE_MS = 1_500;
const until = () => Date.now() + LIVE_WINDOW_MS;

// ── broadcast state (my location → my circles) ──
let watcher: Location.LocationSubscription | null = null;
let sharing = false;
let myKey: string | null = null;
let myId = '';
let myName = 'A member';
let circleIds: string[] = [];
const places = new Map<string, Geofence[]>();
// NOTE: the "inside" fence state used to live here and died with the screen, so
// every restart re-announced wherever you already were. It is now persisted by
// fixPipeline.ts, which is also what lets the background task continue the run.
let selfCb: ((p: MemberPresence) => void) | null = null;

// ── publish cadence (F1.4 / F2.3) ────────────────────────────────────────────
// The watcher still fires every 8 s / 15 m and every fix is still fed to the
// geofence engine and the history store — only the network emit is rate-limited,
// by motion state. `lastPublishAt = 0` means "publish the next fix immediately",
// which is what makes toggling sharing on (and an SOS) feel instant.
//
// The BACKGROUND publisher is deliberately left alone: it already runs at
// timeInterval 60 s / distanceInterval 75 m with pausesUpdatesAutomatically, so
// it is coarser than anything this throttle would impose.
let motion: MotionState = 'stationary';
let lastPublishAt = 0;
let baseIntervalMs = DEFAULT_FAMILY_SETTINGS.intervalMs;

async function deliverKeys() {
  if (!myKey) return;
  // The key is what matters: it must not wait for GPS without limit (nobody can
  // open a position until it arrives). With no fix the message carries no
  // position; it used to carry 0,0 and put the member in the Atlantic.
  const seed = await getPosition({ timeoutMs: 6000, maxAgeMs: 5 * 60_000 });
  const at = seed ? { lat: seed.location.coords.latitude, lng: seed.location.coords.longitude } : {};
  for (const cid of circleIds) {
    // key delivered E2E, exactly like the chat live-location key exchange
    sendMessage(cid, JSON.stringify({ ...at, live: true, lk: myKey, until: until(), family: true }), 'location').catch(() => {});
  }
}

// The watcher only fires on movement (distanceInterval), so someone sitting
// still stopped publishing and was shown as "stale" to the family after 90 s
// while sharing was on. Re-publish the last fix on a timer when nothing moved.
let lastLoc: Location.LocationObject | null = null;
let heartbeat: ReturnType<typeof setInterval> | null = null;
function startHeartbeat(): void {
  stopHeartbeat();
  heartbeat = setInterval(() => {
    if (!watcher || !sharing || !lastLoc) return;
    if (Date.now() - lastPublishAt < 60_000) return;   // the parked publish interval; stale is 90 s
    onFix({ ...lastLoc, coords: { ...lastLoc.coords, speed: 0 }, timestamp: Date.now() }).catch(() => {});
  }, 20_000);
}
function stopHeartbeat(): void { if (heartbeat) { clearInterval(heartbeat); heartbeat = null; } }

async function onFix(loc: Location.LocationObject) {
  lastLoc = loc;
  const pos: LatLng = { lat: loc.coords.latitude, lng: loc.coords.longitude };
  const spd = loc.coords.speed != null && loc.coords.speed >= 0 ? loc.coords.speed : undefined;
  const ts = loc.timestamp || Date.now();
  const bat = await readBattery();

  // always show myself, now with the battery the roster chip was already drawing
  selfCb?.({ userId: myId, pos, speed: spd, ts, battery: bat.level, charging: bat.charging });

  motion = nextMotion(motion, spd);
  const now = Date.now();
  const due = shouldPublish(lastPublishAt, now, motion, baseIntervalMs);

  const blob = sharing && myKey && due
    ? sealJSON(myKey, { lat: pos.lat, lng: pos.lng, spd, ts, bat: bat.level, chg: bat.charging } as FamilyPing)
    : null;
  if (blob) lastPublishAt = now;   // stamped once per fix, not once per circle
  const u = until();

  for (const cid of circleIds) {
    if (blob) emit('live_location_update', { chatId: cid, blob, until: u }).catch(() => {});
    // History and geofence alerts are LOCAL, so they run whether or not I am
    // broadcasting — but the circle is only told about a crossing when I am.
    await processFix(cid, {
      userId: myId, name: myName, pos, ts, speed: spd,
      battery: bat.level, charging: bat.charging,
    }, {
      self: true,
      fences: places.get(cid) ?? [],
      announce: sharing ? (text) => { sendMessage(cid, text, 'system').catch(() => {}); } : undefined,
    });
  }
}

export interface StartPresenceOpts { circleIds: string[]; myId: string; myName?: string; share: boolean; onSelf: (p: MemberPresence) => void; }

/** Start watching my location for the family map. Broadcasts to circles only if `share`. */
export async function startPresence(o: StartPresenceOpts): Promise<void> {
  // Coming back to the screen while still sharing to the same circles keeps the
  // key they already hold — a new key each time posted a fresh location message
  // into the circle chat on every visit.
  const keep = o.share && sharing && myKey && o.circleIds.length === circleIds.length && o.circleIds.every(c => circleIds.includes(c))
    ? myKey : null;
  // Sharing is off now, or goes to other circles: end what was running for the
  // old ones, background publisher included, and tell them so.
  if (!keep) await setSharing(false);
  await stopPresence();
  const perm = await Location.requestForegroundPermissionsAsync();
  if (perm.status !== 'granted') throw new Error('Location permission is required for Family Circle.');
  circleIds = o.circleIds; myId = o.myId; myName = o.myName || 'A member'; selfCb = o.onSelf; sharing = o.share;
  // Fresh session: publish the very first fix, and honour the user's configured
  // moving cadence as the floor. A bad/missing setting falls back in cadence.ts.
  motion = 'stationary';
  lastPublishAt = 0;
  baseIntervalMs = (await getSettings().catch(() => DEFAULT_FAMILY_SETTINGS)).intervalMs;
  for (const cid of circleIds) places.set(cid, await getPlaces(cid));
  if (sharing && keep && myKey === keep) { await handOffToBackground(); }
  else if (sharing) { myKey = newLiveKey(); await deliverKeys(); await handOffToBackground(); }
  watcher = await Location.watchPositionAsync(
    { accuracy: Location.Accuracy.Balanced, timeInterval: 8000, distanceInterval: 15 },
    onFix,
  );
  startHeartbeat();
}

/**
 * Mirror the current publishing context into the background task so sharing
 * survives leaving the screen. A refused always-on permission is not an error:
 * we simply stay foreground-only, which is the old behaviour.
 */
async function handOffToBackground(): Promise<boolean> {
  if (!sharing || !circleIds.length) return false;
  try { return await startBackgroundPresence({ circleIds, myId, myName, key: myKey }); }
  catch { return false; }
}

/** Is the always-on background publisher currently running? */
export async function isBackgroundSharing(): Promise<boolean> { return isBackgroundRunning(); }
export async function canShareInBackground(): Promise<boolean> { return hasBackgroundPermission(); }

/** Toggle broadcast without tearing down the watcher/map. */
export async function setSharing(share: boolean): Promise<void> {
  if (share && sharing) return;
  sharing = share;
  if (share) {
    myKey = newLiveKey();
    lastPublishAt = 0;   // turning sharing on (incl. via SOS) publishes the next fix at once
    await deliverKeys();
    await handOffToBackground();
  } else {
    // Off means off, whatever this module remembers: after a restart it starts
    // with "not sharing" while the background publisher is still running.
    const told = myKey ? circleIds : [];
    myKey = null;
    const bg = await stopBackgroundPresence();
    for (const cid of new Set([...told, ...bg])) emit('live_location_stop', { chatId: cid }).catch(() => {});
  }
}

/**
 * Tear down the FOREGROUND watcher only.
 *
 * This deliberately no longer stops sharing: app/family.tsx calls it whenever the
 * screen loses focus, and stopping there was exactly the bug — location sharing
 * died the moment you looked at anything else. When the background publisher is
 * running, sharing continues; only setSharing(false) is a real "stop".
 */
export async function stopPresence(): Promise<void> {
  try { watcher?.remove(); } catch {}
  watcher = null;
  selfCb = null;
  stopHeartbeat();
  lastLoc = null;

  if (sharing && await isBackgroundRunning()) {
    await updateBackgroundKey(myKey);   // hand the live key over and let it run
    return;
  }
  if (sharing) for (const cid of circleIds) emit('live_location_stop', { chatId: cid }).catch(() => {});
  sharing = false; myKey = null; circleIds = []; places.clear();
}

export function isSharing(): boolean { return sharing; }

/** Refresh a circle's geofences into the live broadcaster (call after editing Places). */
export async function reloadPlaces(circleId: string): Promise<void> {
  if (circleIds.includes(circleId)) places.set(circleId, await getPlaces(circleId));
}

// ── receive others' positions for one circle ──
export interface PresenceEvent { userId: string; presence: MemberPresence | null } // null = stopped

function lkFromText(text: string): string | null {
  try { const c = JSON.parse(text); return (c.live && typeof c.lk === 'string') ? c.lk : null; } catch { return null; }
}
/**
 * The live key rides inside an END-TO-END ENCRYPTED 'location' message. This
 * used to JSON.parse the ciphertext itself, which never yields a key — so no
 * other member's position could ever be opened and the map stayed empty.
 * Decrypt first; plain (pre-E2EE) content still parses directly.
 */
async function lkFromMessage(circleId: string, m: Message): Promise<string | null> {
  if (m?.type !== 'location' || !m.content || m.deletedAt) return null;
  const direct = lkFromText(m.content);
  if (direct) return direct;
  try { return lkFromText(await decryptFromChat(circleId, m.senderId, m.content, m.id)); } catch { return null; }
}

// One ingestion pass per circle at a time: the Family screen and the app-wide
// watcher can both be asked to ingest the same messages, and two passes reading
// the "already ingested" list before either wrote it raised every alert twice.
const ingestChains = new Map<string, Promise<void>>();
/** Fetch a circle's recent messages and turn other members' events into alerts. */
export function ingestCircle(circleId: string, meId: string, msgs?: Message[]): Promise<void> {
  const run = async () => {
    await ensureChatKnown(circleId);
    const list = msgs ?? await getMessages(circleId, { limit: 60 });
    await ingestFamilyEvents(circleId, meId, list);
  };
  const next = (ingestChains.get(circleId) ?? Promise.resolve()).then(run, run);
  ingestChains.set(circleId, next.catch(() => {}));
  return next;
}

/**
 * Turn OTHER members' announcements — crossings, SOS, check-ins — into local
 * alerts + notifications.
 *
 * These are all evaluated or composed on the sender's phone; every other
 * device only ever saw them as messages in the thread, so the guardian's inbox
 * stayed empty (F4.2 for crossings, F5.1 for SOS/check-ins). This closes that
 * half, reusing the message list the key-capture pass already fetched — no
 * extra round trip.
 *
 * Both `system` (crossings, SOS) and `text` (check-ins) are examined, because
 * app/family.tsx sends check-ins as ordinary text. Every message looked at is
 * marked ingested — INCLUDING ones that turn out not to be family events — so a
 * chatty circle is decrypted at most once per message, not on every refresh.
 */
async function ingestFamilyEvents(circleId: string, meId: string, msgs: Message[]): Promise<void> {
  const already = new Set(await getIngested(circleId));
  const seen: string[] = [];
  const now = Date.now();

  for (const m of msgs) {
    const id = String(m?.id ?? '');
    if (!id || already.has(id)) continue;
    seen.push(id);

    if ((m.type !== 'system' && m.type !== 'text') || !m.content || m.deletedAt) continue;
    // My own events are already in my inbox (fixPipeline for a crossing, the
    // SOS/check-in handlers for the rest), and notifying someone about their
    // own walk to the shops is noise.
    if (!m.senderId || String(m.senderId) === String(meId)) continue;

    let text = '';
    try { text = await decryptFromChat(circleId, m.senderId, m.content, m.id); } catch { continue; }
    const ev = parseFamilyEvent(text);
    if (!ev) continue;

    // A member's "I'm OK" cancels the ladder this device is running for them.
    // The ladder lives only on the requesting guardian's device, so ingesting
    // the confirmation IS the cancel path (see escalationService OWNERSHIP).
    // Done before the age gate: a stale confirmation should still stop a
    // ladder, even when it is too old to be worth announcing.
    if (ev.text.startsWith(ESCALATION_GLYPH.ok)) {
      await onMemberConfirmedOk(circleId, String(m.senderId)).catch(() => {});
    }

    const at = new Date(m.createdAt).getTime();
    const action = ingestAction(now - at);
    if (action === 'skip') continue;               // stale backlog — marked seen, dropped

    const alert = await recordAlert({
      circleId, kind: ev.kind, actorId: String(m.senderId), actorName: ev.actorName,
      text: ev.text, at: Number.isFinite(at) ? at : now,
    });
    // recordAlert returns null when deduped — don't notify for a duplicate.
    if (!alert || action !== 'notify') continue;

    if (ev.text.startsWith(ESCALATION_GLYPH.emergency)) {
      // Emergency Connect gets the full-screen alarm, not the ordinary tray
      // notification. The age gate above already kept a stale backlog from
      // sounding a siren on first open.
      await notifyEmergencyConnect(ev.text, circleId);
    } else {
      await notifyFamilyAlert(alert, meId);
    }
  }

  await addIngested(circleId, seen);
}

/** Subscribe to a circle's live member positions. Captures E2E keys from history + live 'location' messages. */
export async function subscribeCircle(circleId: string, meId: string, onEvent: (e: PresenceEvent) => void): Promise<() => void> {
  await joinChatRoom(circleId);
  let disposed = false, refreshing = false;
  let refreshT: ReturnType<typeof setTimeout> | null = null;

  const captureFromHistory = async () => {
    if (refreshing) return; refreshing = true;
    try {
      await ensureChatKnown(circleId);
      const msgs = await getMessages(circleId, { limit: 60 });
      // History is newest-first or oldest-first depending on the caller; a
      // member's NEWEST key must win, so apply them in time order.
      const locs = msgs.filter(m => m?.type === 'location' && m.senderId && String(m.senderId) !== String(meId))
        .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      for (const m of locs) {
        const lk = await lkFromMessage(circleId, m);
        if (lk) putLiveKey(circleId, String(m.senderId), lk);
      }
      // Same fetch feeds the family-alert ingestion — never fail key capture over it.
      await ingestCircle(circleId, meId, msgs).catch(() => {});
    } catch {} finally { refreshing = false; }
  };
  await captureFromHistory();

  /**
   * Trailing-debounced refresh for message-driven triggers.
   *
   * Ingestion widened the trigger from 'location' (rare) to every 'system' and
   * 'text' message, and each refresh is a 60-message fetch. The `refreshing`
   * flag only stops CONCURRENT runs, not repeated ones, so an active circle
   * chat would otherwise fire one fetch per message. Coalescing a burst into a
   * single pass costs at most a second and a half of latency on an event the
   * user is about to be notified of anyway.
   *
   * The key-miss path in onUpd stays IMMEDIATE — a live position is waiting on
   * that key.
   */
  const scheduleRefresh = () => {
    if (disposed || refreshT) return;
    refreshT = setTimeout(() => { refreshT = null; if (!disposed) captureFromHistory(); }, REFRESH_DEBOUNCE_MS);
  };

  const s = await getSocket();
  const onUpd = (e: any) => {
    if (disposed || !e?.userId || !e.blob || String(e.userId) === String(meId)) return;
    if (e.chatId != null && String(e.chatId) !== String(circleId)) return;
    const key = getLiveKey(circleId, String(e.userId));
    if (!key) { captureFromHistory(); return; }         // key not captured yet → refetch; next blob decrypts
    const ping = openJSON<FamilyPing>(key, e.blob);
    if (ping && typeof ping.lat === 'number' && typeof ping.lng === 'number') {
      const uid = String(e.userId);
      const ts = ping.ts || Date.now();
      onEvent({ userId: uid, presence: {
        userId: uid, pos: { lat: ping.lat, lng: ping.lng }, speed: ping.spd,
        battery: ping.bat, charging: ping.chg, ts,
      } });
      // Keep this member's local history. Their geofences are evaluated on THEIR
      // device, so this records the track only — see fixPipeline.processFix.
      recordSample(circleId, { u: uid, lat: ping.lat, lng: ping.lng, ts, bat: ping.bat, spd: ping.spd })
        .catch(() => {});
    }
  };
  const onStop = (e: any) => {
    if (disposed || !e?.userId) return;
    clearLiveKey(circleId, String(e.userId));
    onEvent({ userId: String(e.userId), presence: null });
  };
  // 'location' re-captures a rotated live key; a crossing/SOS arrives as
  // 'system' and a check-in as 'text' (see ingestFamilyEvents).
  const onNewMsg = (e: any) => {
    if (disposed || !e || String(e.chatId) !== String(circleId)) return;
    if (e.type === 'location' || e.type === 'system' || e.type === 'text') scheduleRefresh();
  };

  // Emergency Connect relayed while the app is up. Faster than waiting for the
  // audit message to be fetched and decrypted, and notifyEmergencyConnect uses
  // a fixed id, so if ingestion also fires it refreshes the same alert rather
  // than stacking a second siren.
  const onEmergency = (e: any) => {
    if (disposed || !e || String(e.chatId) !== String(circleId)) return;
    if (String(e.userId ?? '') === String(meId)) return;   // our own escalation
    notifyEmergencyConnect('Emergency alert in this circle - open to see details', circleId)
      .catch(() => {});
    scheduleRefresh();   // pull the audit line in for the inbox
  };

  s.on('live_location_update', onUpd);
  s.on('live_location_stop', onStop);
  s.on('new_message', onNewMsg);
  s.on('family_emergency', onEmergency);
  return () => {
    disposed = true;
    if (refreshT) { clearTimeout(refreshT); refreshT = null; }
    s.off('family_emergency', onEmergency);
    s.off('live_location_update', onUpd);
    s.off('live_location_stop', onStop);
    s.off('new_message', onNewMsg);
    leaveChatRoom(circleId).catch(() => {});
  };
}
