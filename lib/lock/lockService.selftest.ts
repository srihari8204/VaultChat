// lib/lock/lockService.selftest.ts — run: npx tsx lib/lock/lockService.selftest.ts
//
// Runs the REAL lockService.ts (with the real zone machine, engine and alarm
// controller) against stubbed GPS, storage and alarm channels:
//
//   - a lock is never armed without a position, and says why;
//   - the alarm sounds after an app restart during its grace time;
//   - Stop Alarm reaches the siren, from the app and from the notification;
//   - unlocking forgets the lock even when the history cannot be written.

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
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const noop = async () => {};

const S = {
  fix: null as any, watch: null as any, watchers: 0, siren: false, bgRunning: false,
  saved: null as any, events: [] as string[], historyBroken: false,
};
const loc = (lat: number, lng: number) => ({ coords: { latitude: lat, longitude: lng, accuracy: 5, speed: 0 }, timestamp: Date.now() });
const history = async () => { if (S.historyBroken) throw new Error('database is locked'); };

const STUBS: Record<string, any> = {
  'react-native': { AppState: { currentState: 'background', addEventListener: () => ({ remove() {} }) }, Platform: { OS: 'android' }, NativeModules: {} },
  'react': { useSyncExternalStore: () => null },
  '@notifee/react-native': { __esModule: true, default: { onForegroundEvent() {} }, EventType: {} },
  'expo-router': { router: { push() {} } },
  'expo-task-manager': { defineTask() {}, isTaskDefined: () => true },
  'expo-location': {
    Accuracy: { Balanced: 3, High: 4, BestForNavigation: 6 }, ActivityType: {},
    hasServicesEnabledAsync: async () => true,
    requestForegroundPermissionsAsync: async () => ({ status: 'granted' }),
    getForegroundPermissionsAsync: async () => ({ status: 'granted' }),
    getBackgroundPermissionsAsync: async () => ({ status: 'granted' }),
    watchPositionAsync: async (_o: any, cb: any) => { S.watch = cb; S.watchers++; return { remove() { S.watchers--; } }; },
    watchHeadingAsync: async () => ({ remove() {} }),
    hasStartedLocationUpdatesAsync: async () => S.bgRunning,
    startLocationUpdatesAsync: async () => { S.bgRunning = true; },
    stopLocationUpdatesAsync: async () => { S.bgRunning = false; },
  },
  '@react-native-async-storage/async-storage': { __esModule: true, default: { getItem: async () => null, setItem: noop, removeItem: noop } },
  '../currentPosition': { getPosition: async () => (S.fix ? { location: S.fix, ageMs: 0, stale: false } : null) },
  '../nav/navigationService': { startNavigation: noop, stopNavigation: noop },
  '../nav/navSettings': { getNavSettings: () => ({}) },
  '../family/battery': { readBattery: async () => ({}) },
  './alarmChannels': { realAlarmDrivers: (onPhase: any) => ({
    onPhase, startTone() { S.siren = true; }, stopTone() { S.siren = false; }, startVibe() {}, stopVibe() {}, speak() {},
  }) },
  './lockNotifications': { showLockStatus: noop, hideLockStatus: noop, showLockAlarm: noop, cancelLockAlarm: noop, showBackInside: noop },
  './lockStore': {
    createSession: async () => 1, endSession: history, bumpAggregates: history,
    addEvent: async (_s: number, e: string) => { await history(); S.events.push(e); },
    saveActiveLock: async (a: any) => { S.saved = JSON.parse(JSON.stringify(a)); },
    readActiveLock: async () => S.saved && JSON.parse(JSON.stringify(S.saved)),
    clearActiveLock: async () => { S.saved = null; },
  },
};
const Module = req('node:module') as any;
const realLoad = Module._load;
Module._load = function load(id: string, ...rest: any[]) {
  if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
  return realLoad.call(this, id, ...rest);
};

/** The service as a freshly started app has it: nothing in memory. */
function restartApp() {
  for (const k of Object.keys(req.cache)) if (k.startsWith(HERE)) delete req.cache[k];
  S.siren = false; S.watchers = 0;
  return { svc: req(join(HERE, 'lockService.ts')), bg: req(join(HERE, 'background.ts')) };
}

const HOME = { lat: 12.9, lng: 77.6 };
const away = () => loc(12.905, 77.6);   // about 550 m

async function main() {
  let { svc, bg } = restartApp();

  const refused = await svc.armLock(HOME, 50);
  check('no position: not armed, and says why', refused.ok === false && !!refused.reason && !svc.getLockView().active && S.saved === null);

  S.fix = loc(HOME.lat, HOME.lng);
  const armed = await svc.armLock(HOME, 50);
  check('with a position: armed and watching', armed.ok && svc.getLockView().active && S.watchers === 1);

  // Out of the zone; the app dies during the grace time.
  for (let i = 0; i < 6; i++) { S.watch({ ...away(), timestamp: Date.now() + i * 2000 }); await wait(5); }
  check('leaving is noticed', svc.getLockView().state === 'outside', svc.getLockView().state);
  check('…and the grace time is saved with the lock', S.saved?.graceUntil != null);
  const died = { ...S.saved, graceUntil: Date.now() + 150, alarmStartedAt: null };
  await svc.unlockLock();

  S.saved = died;
  ({ svc, bg } = restartApp());
  await Promise.all([svc.restoreLock(), svc.restoreLock()]);
  check('restored once', svc.getLockView().active && S.watchers === 1, S.watchers);
  await wait(400);
  check('the alarm sounds when the rest of the grace time is over', svc.getLockView().alarmPhase === 'alarming' && S.siren, svc.getLockView().alarmPhase);

  await svc.stopLockAlarm(); await wait(10);
  check('Stop Alarm stops the siren and keeps the lock', !S.siren && svc.getLockView().active && S.saved.alarmSilenced === true);

  // The same alarm, stopped from its notification.
  S.saved = { ...died, graceUntil: Date.now() };
  ({ svc, bg } = restartApp());
  await svc.restoreLock(); await wait(100);
  const sounding = S.siren;
  await bg.silenceAlarmFromNotification(); await wait(10);
  check('"Stop alarm" on the notification stops it too', sounding && !S.siren && S.saved.alarmSilenced === true);

  S.historyBroken = true;
  await svc.unlockLock().catch(() => {});
  check('unlocked although the history could not be written', !svc.getLockView().active && S.saved === null && S.watchers === 0);
}

main().catch((e) => { failures++; console.error(e); }).finally(() => {
  console.log(failures ? `\n${failures} FAILED` : '\nlockService: all checks passed');
  process.exit(failures ? 1 : 0);
});
