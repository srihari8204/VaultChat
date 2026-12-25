// lib/family/sharingSafety.selftest.ts — run: npx tsx lib/family/sharingSafety.selftest.ts
//
// Runs the REAL presence.ts, background.ts, circle.ts, watch.ts and
// currentPosition.ts with their native and network modules replaced, for the
// promises a family relies on:
//
//   OFF IS OFF       turning sharing off stops the background publisher and tells
//                    every circle, also right after an app restart, when this
//                    module still believes it was never sharing.
//   LEFT MEANS LEFT  a circle is forgotten only when the server let us go.
//   GPS CANNOT BLOCK a phone with no fix still sends its key, without a made-up
//                    0,0 position, and an SOS never waits for one for long.
//   AN SOS IS SEEN   also when its key arrives after the message did, and once.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const req = createRequire(import.meta.url);
(globalThis as any).__DEV__ = false;

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`);
}

// ── what the stubs record and return ──
const S = {
  store: new Map<string, string>(), secure: new Map<string, string>(),
  bgRunning: false, bgStarting: null as null | (() => void), emitted: [] as string[], sent: [] as { cid: string; body: any }[],
  gps: null as any, lastKnown: null as any, asked: 0, permission: 'granted',
  messages: [] as any[], plain: 'x', alerts: [] as any[], notified: 0,
  removeFails: null as any, groups: [{ id: 'A' }, { id: 'B' }] as any[], handlers: [] as any[],
};
const never = new Promise<never>(() => {});
const noop = async () => {};

const STUBS: Record<string, any> = {
  'expo-location': {
    Accuracy: { Balanced: 3, High: 4, Low: 2, Lowest: 1, Highest: 5, BestForNavigation: 6 }, ActivityType: {},
    getForegroundPermissionsAsync: async () => ({ status: S.permission }),
    requestForegroundPermissionsAsync: async () => { S.asked++; return { status: S.permission }; },
    getBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    getCurrentPositionAsync: () => S.gps ?? never,
    getLastKnownPositionAsync: async () => S.lastKnown,
    hasServicesEnabledAsync: async () => true,
    watchPositionAsync: async () => ({ remove() {} }),
    hasStartedLocationUpdatesAsync: async () => S.bgRunning,
    startLocationUpdatesAsync: async () => {
      S.bgStarting?.();
      await new Promise((r) => setTimeout(r, 40));
      S.bgRunning = true;
    },
    stopLocationUpdatesAsync: async () => { S.bgRunning = false; },
  },
  'expo-task-manager': { defineTask() {}, isTaskDefined: () => true },
  'expo-secure-store': {
    getItemAsync: async (k: string) => S.secure.get(k) ?? null,
    setItemAsync: async (k: string, v: string) => { S.secure.set(k, v); },
    deleteItemAsync: async (k: string) => { S.secure.delete(k); },
  },
  '@react-native-async-storage/async-storage': { __esModule: true, default: {
    getItem: async (k: string) => S.store.get(k) ?? null,
    setItem: async (k: string, v: string) => { S.store.set(k, v); },
    removeItem: async (k: string) => { S.store.delete(k); },
    multiRemove: async (ks: string[]) => { ks.forEach((k) => S.store.delete(k)); },
  } },
  '../socket': {
    emit: async (e: string, p: any) => { S.emitted.push(`${e}:${p?.chatId}`); },
    getSocket: async () => ({ on() {}, off() {} }), joinChatRoom: noop, leaveChatRoom: noop,
    addPersistentListener: (_e: string, h: any) => { S.handlers.push(h); return () => {}; },
  },
  '../liveLocationCrypto': {
    newLiveKey: () => 'K1', sealJSON: () => 'blob', openJSON: () => null,
    putLiveKey() {}, getLiveKey: () => null, clearLiveKey() {},
  },
  '../chatService': {
    sendMessage: async (cid: string, body: string) => { S.sent.push({ cid, body: JSON.parse(body) }); return {}; },
    getMessages: async () => S.messages,
    decryptFromChat: async () => S.plain,
    removeChatMember: async () => { if (S.removeFails) throw S.removeFails; },
  },
  './battery': { readBattery: async () => ({}) },
  './fixPipeline': { processFix: noop },
  './history': { recordSample: noop },
  './alerts': { buildFamEvent: () => '', recordAlert: async (a: any) => { S.alerts.push(a); return a; } },
  './notify': { notifyFamilyAlert: async () => { S.notified++; }, notifyEmergencyConnect: noop },
  './escalationService': { onMemberConfirmedOk: noop },
  '../location/publisher': { publishPoint: noop, publishStart: noop, publishStop: noop, stopPublisher() {}, flushAll: noop },
  '../groups/tripSession': { currentTrip: () => null, publishTripState: noop },
  '../spaces/api': { pingRun: noop },
  '../groups/store': {
    getGroupPrivacy: async () => ({ level: 'precise', visibility: 'visible', mode: 'precise' }),
    listGroups: async () => S.groups,
    removeGroup: async (id: string) => { S.groups = S.groups.filter((g) => g.id !== id); return S.groups; },
  },
};
const Module = req('node:module') as any;
const realLoad = Module._load;
Module._load = function load(id: string, ...rest: any[]) {
  if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
  if (id === 'react-native') return { Platform: { OS: 'android', Version: 34 }, AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) }, NativeModules: {} };
  return realLoad.call(this, id, ...rest);
};
// Privacy has its own self-check; here every circle is one the user shows up in.
const privacy = req(join(HERE, '../groups/privacy.ts'));
STUBS['../groups/privacy'] = { ...privacy, isPublishing: () => true, applyPrivacy: (r: any) => r };

const position = req(join(HERE, '../currentPosition.ts'));
STUBS['../currentPosition'] = { ...position, getPosition: (o: any) => position.getPosition({ ...o, timeoutMs: Math.min(o.timeoutMs, 30) }) };
const at = (lat: number, lng: number, ageMs = 0) => ({ coords: { latitude: lat, longitude: lng, speed: 0, accuracy: 5 }, timestamp: Date.now() - ageMs });

async function main() {
  // ── currentPosition ──
  const t0 = Date.now();
  check('no GPS and nothing known: null, not a wait without end',
    await position.getPosition({ timeoutMs: 40 }) === null && Date.now() - t0 < 2000);
  S.lastKnown = at(12, 77, 3 * 3600_000);
  const old = await position.getPosition({ timeoutMs: 40 });
  check('a last known position hours old is marked stale', old?.stale === true && old.ageMs > 3_500_000);
  check('…and refused when the caller needs a recent one', await position.getPosition({ timeoutMs: 40, maxAgeMs: 60_000 }) === null);
  S.gps = Promise.resolve(at(0, 0)); S.lastKnown = null;
  check('0,0 is "no fix", not a place', await position.getPosition({ timeoutMs: 40 }) === null);
  S.permission = 'denied';
  const p = await position.sosPosition();
  check('an SOS never raises a permission dialog', S.asked === 0 && p.where === 'none' && p.noPermission && p.lat === null);
  S.permission = 'granted'; S.gps = null;

  const presence = req(join(HERE, 'presence.ts'));
  const circle = req(join(HERE, 'circle.ts'));

  // ── off is off, straight after a restart ──
  S.bgRunning = true;
  S.store.set('vc_family_bg_ctx', JSON.stringify({ circleIds: ['A', 'B'], myId: 'me', myName: 'Me' }));
  S.secure.set('vc_family_bg_key', 'K0');
  check('(this module has never been told about the sharing)', presence.isSharing() === false);
  await presence.setSharing(false);
  check('the background publisher is stopped', !S.bgRunning && !S.store.has('vc_family_bg_ctx') && !S.secure.has('vc_family_bg_key'));
  check('every circle it was publishing to is told', S.emitted.includes('live_location_stop:A') && S.emitted.includes('live_location_stop:B'), S.emitted);

  // ── no fix: the key still goes out, without a position ──
  await presence.startPresence({ circleIds: ['A'], myId: 'me', share: true, requestPermission: false, onSelf() {} });
  await new Promise((r) => setTimeout(r, 20));
  const key = S.sent.find((m) => m.cid === 'A');
  check('the key is delivered with no GPS fix', key?.body.lk === 'K1', S.sent);
  check('…and carries no invented position', !!key && !('lat' in key.body) && !('lng' in key.body), key?.body);

  // ── off while the background task is being started ──
  await presence.setSharing(false);
  const handoff = new Promise<void>((r) => { S.bgStarting = r; });
  const starting = presence.startPresence({ circleIds: ['A'], myId: 'me', share: true, requestPermission: false, onSelf() {} });
  await handoff;                       // the OS is starting the task right now…
  await presence.setSharing(false);    // …and the user switches sharing off
  await starting; await new Promise((r) => setTimeout(r, 60));
  check('a handoff in flight cannot restart it after OFF', !S.bgRunning && presence.isSharing() === false);

  // ── leaving ──
  S.store.set('vc_family_circles', JSON.stringify([{ id: 'A', name: 'A' }]));
  S.removeFails = Object.assign(new Error('Network request failed'), { status: 0 });
  const failed = await circle.leaveCircle('A', 'me').then(() => false, () => true);
  check('a leave the server did not confirm is reported and forgets nothing', failed && S.groups.some((g) => g.id === 'A'));
  S.removeFails = Object.assign(new Error('Not a member'), { status: 403 });
  await circle.leaveCircle('A', 'me');
  check('already out: forgotten without an error', !S.groups.some((g) => g.id === 'A'));

  // ── an SOS whose key arrives late ──
  S.messages = [
    { id: 7, type: 'system', senderId: 'mum', content: 'c', createdAt: new Date().toISOString() },
    { id: 8, type: 'text', senderId: 'mum', content: 'c', createdAt: new Date().toISOString() },
  ];
  S.plain = '🔒 unable to decrypt';
  await presence.ingestCircle('B', 'me');
  check('unreadable for now: no alert', S.alerts.length === 0);
  S.plain = `🆘 Mum triggered an SOS — please respond${position.sosWhere({ lat: 12.34567, lng: 77.12345, ageMs: 5 * 60_000, where: 'old', noPermission: false })}`;
  await Promise.all([presence.ingestCircle('B', 'me'), presence.ingestCircle('B', 'me')]);
  check('readable: alerted once, though two passes were asked for', S.alerts.length === 1 && S.notified === 1, S.alerts.map((a) => a.text));
  check('it is an SOS, from the right person', S.alerts[0]?.kind === 'sos' && S.alerts[0]?.actorId === 'mum' && S.alerts[0]?.actorName === 'Mum', S.alerts[0]);

  // ── the app-wide listener ──
  const watch = req(join(HERE, 'watch.ts'));
  S.messages = [{ ...S.messages[0], id: 9 }]; S.groups = [];
  await watch.startFamilyWatch('me');
  S.groups = [{ id: 'B' }];
  await S.handlers[0]({ type: 'text', chatId: 'B', senderId: 'mum' });
  await S.handlers[0]({ type: 'system', chatId: 'other-chat', senderId: 'mum' });
  await new Promise((r) => setTimeout(r, 1700));
  check('a text, or another chat, raises nothing', S.alerts.length === 1);
  await S.handlers[0]({ type: 'system', chatId: 'B', senderId: 'mum' });
  await new Promise((r) => setTimeout(r, 1700));
  check('an SOS is alerted with the Family screen closed', S.alerts.length === 2);
  watch.stopFamilyWatch();
}

main().catch((e) => { failures++; console.error(e); }).finally(() => {
  console.log(failures ? `\n${failures} FAILED` : '\nsharingSafety: all checks passed');
  process.exit(failures ? 1 : 0);
});
