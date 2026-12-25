// lib/accountData.ts — what belongs to an ACCOUNT on this phone, beyond the
// chats: the things that keep acting for it, and the data that only exists here.
//
//   quiesceAccount()   every sign-out, chosen or forced: stop location sharing,
//                      alarms, scheduled notifications, the socket.
//   adoptCurrentOwner  app start: remember whose data this phone holds.
//   takeOverDevice()   every sign-in, before the session is stored: a DIFFERENT
//                      account asks first, then erases the previous one's data.
//   eraseDeviceOnlyData()  what a sign-out keeps: account switch, account
//                      deletion.
//
// A sign-out keeps the notes, the vault files and the finance records: they have
// no copy on the server, and the same person usually signs back in. They used to
// be handed to whoever signed in next instead; now that person has to agree to
// erase the notes and the vault first, and the owner can still get them back by
// signing in.
//
// Heavy modules are required where they are used: this file sits on the sign-in
// path. Every step is best-effort and bounded, so one that fails, or never
// answers, cannot hold up the rest of a sign-out.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import * as SecureStore from 'expo-secure-store';
import { DEVICE_KEYS, isChatLeftover, SECURE_ACCOUNT_KEYS, signInPlan } from './accountDataRules';

const OWNER_KEY = 'vc_owner_uid';

/** Run one step. Never throws, never waits longer than `ms`. */
export async function quietly(step: () => unknown, ms = 4000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(step),
      new Promise((r) => { timer = setTimeout(r, ms); }),
    ]);
  } catch {} finally { if (timer) clearTimeout(timer); }
}

/** Stop everything still acting for the account on this phone. */
export async function quiesceAccount(): Promise<void> {
  await Promise.all([
    // Location: these run as OS background tasks, with the app closed.
    quietly(() => require('./liveShareSession').stopLiveShare()),
    quietly(async () => {
      const presence = require('./family/presence');
      await presence.setSharing(false);      // tells the circles, when it was on
      await presence.stopPresence();
    }).then(() => quietly(async () => {
      const bg = require('./family/background');
      await bg.stopBackgroundPresence();     // also when the app restarted since
      await bg.setBackgroundRun(null);
    })),
    quietly(() => require('./family/escalationService').stopEscalationTicker()),
    quietly(() => require('./family/watch').stopFamilyWatch()),
    quietly(() => require('./family/alerts').resetAlerts()),
    quietly(async () => {
      await require('./lock/lockService').unlockLock();
      await require('./lock/lockStore').clearActiveLock();   // or it re-arms at the next start
    }),
    quietly(() => require('./backgroundConnection').stopBackgroundConnection()),
    // Everything scheduled on this phone is the account's: finance, note, task
    // and message reminders, "time to leave". They carry names, amounts and
    // message text, and kept alerting after the sign-out.
    quietly(() => require('@notifee/react-native').default.cancelAllNotifications()),
    quietly(async () => {
      const N = require('expo-notifications');
      await N.cancelAllScheduledNotificationsAsync();
      await N.dismissAllNotificationsAsync();
    }),
    quietly(() => require('./socket').disconnect()),
    quietly(() => require('./messageNotifications').setSelfId(null)),
    quietly(() => require('./chatsPrefetch').resetChatsPrefetch()),
    quietly(() => require('./CallService').forgetCallContext()),
  ]);
}

/** Readable copies in the cache folder: opened files, finance exports, printed
 *  bills, camera and picker output. All of it can be made again. */
export async function purgeCacheFiles(): Promise<void> {
  const dir = FileSystem.cacheDirectory;
  if (!dir) return;
  const { classifyCacheEntry } = require('../services/cache/cachePlan');
  // The photo picked during THIS sign-up is uploaded right after a takeover.
  const mine: string = require('./onboarding').onboarding.get().profilePicLocalUri ?? '';
  const names: string[] = await FileSystem.readDirectoryAsync(dir).catch(() => []);
  for (const name of names) {
    if (mine.includes('/' + name)) continue;
    await quietly(async () => {
      const info = await FileSystem.getInfoAsync(dir + name);
      if (!info.exists) return;
      const kind = classifyCacheEntry(name, info.isDirectory);
      if (kind !== 'file' && kind !== 'outputDir' && name !== 'finance-export') return;
      await FileSystem.deleteAsync(dir + name, { idempotent: true });
    });
  }
}

/** The parts of the chats that live outside the message database: drafts,
 *  previews of scheduled messages, files waiting to be sent. Plus the bookkeeping
 *  of the notifications and registrations quiesceAccount() has just cancelled. */
export async function purgeChatLeftovers(): Promise<void> {
  await quietly(async () => {
    const gone = (await AsyncStorage.getAllKeys()).filter(isChatLeftover);
    if (gone.length) await AsyncStorage.multiRemove(gone);
  });
  await quietly(() => FileSystem.deleteAsync(FileSystem.documentDirectory + 'outbox/', { idempotent: true }));
}

/** Erase what a sign-out keeps for its owner, after purgeAccountData(): another
 *  account takes the phone over, or the account was deleted.
 *  Asks nothing, needs no session, never throws. NOT the finance records and
 *  shopping lists (interest.db, shopbook_lists.db): their rows carry a user id,
 *  so the next account does not see them, and they may be the only copy. */
export async function eraseDeviceOnlyData(): Promise<void> {
  await quietly(() => require('./notesCrypto').clearNotesKeyCache());   // or the next notes are sealed under a key that is gone
  await quietly(() => require('../services/security/auditChain').clearAuditChain());
  await quietly(() => require('./lock/lockStore').clearAllHistory());
  for (const dir of ['vault/', 'VaultScans/', 'note_attachments/', 'wallpapers/']) {
    await quietly(() => FileSystem.deleteAsync(FileSystem.documentDirectory + dir, { idempotent: true }));
  }
  for (const k of SECURE_ACCOUNT_KEYS) await quietly(() => SecureStore.deleteItemAsync(k));
  await quietly(async () => {
    const gone = (await AsyncStorage.getAllKeys()).filter((k) => !DEVICE_KEYS.has(k));
    if (gone.length) await AsyncStorage.multiRemove(gone);
  });
  // Nobody's data is left here, so the next sign-in has nobody to ask about.
  await quietly(() => SecureStore.deleteItemAsync(OWNER_KEY));
}

async function owner(): Promise<string> {
  const saved = await SecureStore.getItemAsync(OWNER_KEY).catch(() => null);
  if (saved) return saved;
  // Not recorded yet, but somebody is still signed in here.
  return String((await require('./api').getCachedUser().catch(() => null))?.id ?? '');
}

/** App start and sign-in: record who the data on this phone belongs to. */
export async function adoptCurrentOwner(userId: string): Promise<void> {
  if (!userId || (await SecureStore.getItemAsync(OWNER_KEY).catch(() => null))) return;
  await SecureStore.setItemAsync(OWNER_KEY, userId).catch(() => {});
}

function askToErase(): Promise<boolean> {
  return new Promise((resolve) => {
    require('react-native').Alert.alert(
      "Erase the other account's data?",
      "This phone still holds another crazzychat account's data. Signing in here permanently erases its notes and vault files, which are saved only on this phone. To keep them, cancel and sign in with that account.",
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Erase and sign in', style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

// A forced sign-out erases in the background, behind the sign-in screen. A quick
// sign-in must wait for it, or the end of the purge erases the NEW session's keys.
let purging: Promise<unknown> = Promise.resolve();
export function signInAfter(purge: Promise<unknown>): void { purging = purge; }

/**
 * Call on every sign-in, after the server accepted it and BEFORE the session is
 * stored. The same account, or a phone with no recorded owner, goes straight
 * through. Throws when the user does not want the other account's data erased:
 * nothing has been erased then, and the new session is given back.
 */
export async function takeOverDevice(userId: string, refreshToken: string): Promise<void> {
  // Never go on while it still runs: its last steps would erase the new session's
  // keys and messages. Trying again just waits for it once more.
  let done = false;
  await quietly(() => Promise.resolve(purging).catch(() => {}).then(() => { done = true; }), 30_000);
  if (!done) throw new Error('Still clearing the previous session from this phone. Try again in a moment.');
  if (signInPlan(await owner(), userId) === 'ask') {
    if (!(await askToErase())) {
      await quietly(() => require('./api').api('/auth/logout', { method: 'POST', json: { refreshToken }, auth: false }));
      throw new Error('Sign-in cancelled. Nothing was erased.');
    }
    await require('../app/(constants)/authService').purgeAccountData();
    await eraseDeviceOnlyData();
  }
  await adoptCurrentOwner(userId);
}

export default {};
