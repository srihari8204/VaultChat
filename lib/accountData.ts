// Account data lifecycle on this device.
//
// Three moments, three jobs:
//
//   quiesceAccount()        sign-out / session expiry
//       Stop everything that keeps ACTING for the account: background location
//       sharing, the location-lock task, scheduled and posted notifications, the
//       socket, push registrations, in-memory keys. None of this may outlive the
//       session.
//
//   claimDeviceFor(userId)  every successful sign-in, before tokens are stored
//       If the device still holds another account's data, erase it. This is what
//       stops the next account from reading the previous one's chats, notes,
//       vault and ledgers — or publishing its encryption identity as its own.
//
//   adoptCurrentOwner()     app start
//       Records who the data on this device belongs to, for installs that
//       predate the owner record.
//
// The same user signing back in keeps their data: an end-to-end encrypted
// history cannot be re-downloaded, so wiping it on every sign-out would make
// "sign out, sign in" destroy the user's own messages.
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import * as FileSystem from 'expo-file-system/legacy';

const OWNER_KEY = 'vc_owner_uid';

/** AsyncStorage keys that describe the DEVICE, not an account. Everything else
 *  is erased on an account switch — a new key is account data unless listed. */
const DEVICE_KEYS = new Set([
  'vc_theme_pref', 'shopbook.lang', 'vc_sound_prefs',
  'vc_media_migrated_v1', 'vc_netstate_v1', 'vc_call_reliability_done',
]);

/** SecureStore has no "list keys", so the fixed account keys are named here.
 *  (Per-peer / per-message E2EE keys are handled by the key namespace.) */
const SECURE_ACCOUNT_KEYS = [
  'vc_pin_hash', 'vc.mfa.token', 'vc_notes_dek_v1', 'vc_backup_dek', 'vc_audit_key',
  'vc_search_k_v1', 'vc_cache_dek', 'vc_session_salt', 'vc_session_sealed',
  'vc_did_ed25519_priv', 'vc_did_record', 'vaultchat_private_key', 'vaultchat_vault_id',
  'vc_secret_code_hash', 'vc_shadow_code_hash', 'vc_family_bg_key',
  'vault_pin', 'vault_fake_pin', 'vault_manifest', 'vault_salt', 'vault_last_backup', 'vault_pin_fails', 'chat_pin_fails',
  'vault_chat_code', 'vault_chat_code_expiry', 'vault_features_settings',
  'security_answers', 'user_profile', 'active_sessions', 'setup_complete',
  // The duress vault's wrapped keys, the wrong-PIN count that escalates towards
  // a wipe, and the "this device passed verification" flags.
  'vault_real_hdr', 'vault_decoy_hdr', 'vc_pin_fail_count', 'vc_known_devices', 'vc_session_active',
];

const quiet = async (fn: () => any) => { try { await fn(); } catch {} };

// Folders the capture / pick / edit / print libraries leave their output in,
// under the cache directory. All of it is the signed-in person's own media.
const CACHE_OUTPUT_DIRS = /^(ImagePicker|Camera|DocumentPicker|ImageManipulator|Print|AV|VideoThumbnails|Sharing|vault_open|finance-export|ReactNative-snapshot-image.*|vision-camera.*|mrousavy.*)$/i;

/**
 * Remove the account's readable media from the cache directory: decrypted
 * copies of received photos, videos and files (dec_*), viewer and share copies,
 * interrupted uploads, and camera / picker / editor output. Runs on sign-out
 * and on an account switch. Everything here is re-creatable. Never throws.
 * Library-owned folders we don't recognise are left alone (deleting a disk
 * cache out from under a running library is not safe); the image library's own
 * cache is emptied through its API instead.
 */
export async function purgeCacheFiles(): Promise<void> {
  const dir = (FileSystem as any).cacheDirectory as string | null;
  if (dir) {
    let names: string[] = [];
    try { names = await FileSystem.readDirectoryAsync(dir); } catch {}
    for (const name of names) {
      await quiet(async () => {
        const uri = dir + name;
        const info = await FileSystem.getInfoAsync(uri);
        if (!info.exists) return;
        if (info.isDirectory && !CACHE_OUTPUT_DIRS.test(name)) return;
        // The app's own bundled sounds and fonts, unpacked here on first use.
        // They are loaded once per run, so deleting them silenced message tones
        // and the location-lock siren until the app was restarted.
        if (name.startsWith('ExponentAsset-')) return;
        await FileSystem.deleteAsync(uri, { idempotent: true });
      });
    }
  }
  await quiet(async () => {
    const { Image } = require('expo-image');
    await Image.clearMemoryCache();
    await Image.clearDiskCache();
  });
}

/** Stop everything still acting for the signed-in account. Needs no network. */
export async function quiesceAccount(): Promise<void> {
  // Location: family sharing and the location lock run as OS background tasks
  // and kept publishing / alarming after sign-out.
  await quiet(() => require('./family/watch').stopFamilyWatch());
  await quiet(() => require('./liveShareSession').stopLiveShare());
  await quiet(() => require('./family/presence').setSharing(false));   // the background publisher too, and tells the circles
  await quiet(() => require('./family/presence').stopPresence());
  await quiet(() => require('./family/escalationService').stopEscalationTicker());
  await quiet(() => require('./lock/lockService').stopLockAlarm());
  await quiet(() => require('./lock/background').stopLockBackground());
  await quiet(() => require('./backgroundConnection').stopBackgroundConnection());

  // Notifications: reminders and scheduled sends carry message text, and posted
  // ones name chats — none may fire or linger for a signed-out account.
  await quiet(async () => {
    const notifee = require('@notifee/react-native').default;
    await notifee.cancelAllNotifications();
  });
  await quiet(async () => {
    const N = require('expo-notifications');
    await N.cancelAllScheduledNotificationsAsync();
    await N.dismissAllNotificationsAsync();
  });

  // Live connection + per-user in-memory state.
  await quiet(() => require('./socket').disconnectSocket());
  await quiet(() => require('./iceConfig').invalidateIceCache());
  await quiet(() => require('./messageNotifications').setSelfId(null));
  await quiet(() => require('./CallService').forgetCallContext());
  await quiet(() => require('../services/crypto/e2eeSession.rn').e2eeForgetMemory());
}

/** Tell the server to stop pushing to this device. Needs a valid session, so it
 *  runs BEFORE the tokens are cleared; best-effort. */
export async function unregisterDevicePush(): Promise<void> {
  await quiet(() => require('./push').unregisterPushToken());
  await quiet(() => require('./CallService').unregisterForCalls());
}

/** Erase every trace of the account that owns this device's data. */
export async function purgeAccountData(): Promise<void> {
  await quiesceAccount();

  // E2EE: new key generation (previous sessions + cached plaintext unreachable).
  await quiet(() => require('../services/crypto/e2eeSession.rn').e2eeAbandonAccount());

  // Message / chat cache, and the SQLite ledgers.
  await quiet(() => require('./localDb').clearLocalDb());
  for (const name of ['interest.db', 'shopbook_lists.db']) {
    // Emptied table by table rather than deleted: the finance modules keep the
    // database open for the life of the process, and a deleted-but-open file
    // would keep serving the old rows.
    await quiet(async () => {
      const SQLite = require('expo-sqlite');
      const db = await SQLite.openDatabaseAsync(name);
      const tables: { name: string }[] = await db.getAllAsync(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`);
      for (const t of tables) await db.execAsync(`DELETE FROM "${t.name.replace(/"/g, '""')}";`);
    });
  }

  // clearLocalDb empties the chat tables only. The same database also holds the
  // previous account's security log, location-lock history, VaultBeam transfer
  // list, generated-image history and search index.
  await quiet(() => require('../services/security/auditChain').clearAuditChain());
  await quiet(() => require('./lock/lockStore').clearAllHistory());
  await quiet(async () => {
    const db = await require('./localDb').getLocalDb();
    for (const t of ['vb_chunk_state', 'vb_transfers', 'vaultlens_history', 'msg_fts', 'fts_meta']) {
      await quiet(() => db.execAsync(`DELETE FROM ${t};`));
    }
  });

  // Files: chat media, backups, note attachments, VaultBeam, and the vault.
  await quiet(() => require('./storageRoots').purgeUserContent());
  const doc = (FileSystem as any).documentDirectory as string | null;
  if (doc) {
    for (const dir of ['vault/', 'outbox/', 'wallpapers/']) {
      await quiet(() => FileSystem.deleteAsync(doc + dir, { idempotent: true }));
    }
  }
  await purgeCacheFiles();

  // Key-value stores.
  await quiet(async () => {
    const keys = await AsyncStorage.getAllKeys();
    const gone = keys.filter((k) => !DEVICE_KEYS.has(k));
    if (gone.length) await AsyncStorage.multiRemove(gone);
  });
  for (const k of SECURE_ACCOUNT_KEYS) await quiet(() => SecureStore.deleteItemAsync(k));

  await quiet(() => SecureStore.deleteItemAsync(OWNER_KEY));
}

async function hasUnownedData(): Promise<boolean> {
  // An encryption identity with no recorded owner: data from before the owner
  // record existed, whose account we can't know.
  try { return !!(await SecureStore.getItemAsync('vc_e2ee_identity')); } catch { return false; }
}

/** True when signing in as `userId` would erase another account's data. */
export async function wouldEraseOtherAccount(userId: string): Promise<boolean> {
  if (!userId) return false;
  let owner: string | null = null;
  try { owner = await SecureStore.getItemAsync(OWNER_KEY); } catch {}
  if (owner) return owner !== userId;
  let cachedId: string | null = null;
  try { cachedId = (await require('./api').getCachedUser())?.id ?? null; } catch {}
  if (cachedId === userId) return false;
  return hasUnownedData();
}

/**
 * Ask before a sign-in that will erase another account's data from this
 * device. Notes, vault files and ledgers exist only here, so the erase is
 * permanent — the person signing in must agree first. Resolves true when there
 * is nothing to erase or the user agreed.
 */
export async function confirmAccountTakeover(userId: string): Promise<boolean> {
  if (!(await wouldEraseOtherAccount(userId))) return true;
  const { Alert } = require('react-native');
  return new Promise<boolean>((resolve) => {
    Alert.alert(
      'Erase the other account from this phone?',
      'This phone still holds another VaultChat account\'s data. Signing in here permanently erases that account\'s chats, notes, vault files and finance records from this phone. They cannot be recovered.',
      [
        { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
        { text: 'Erase and sign in', style: 'destructive', onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/**
 * Call on every successful sign-in, BEFORE storing the new session. Erases the
 * previous account's data when a different user is taking over the device.
 */
export async function claimDeviceFor(userId: string): Promise<void> {
  if (!userId) return;
  let owner: string | null = null;
  try { owner = await SecureStore.getItemAsync(OWNER_KEY); } catch {}
  if (owner === userId) return;
  if (!owner) {
    // No owner recorded yet, but this same user is already signed in here (an
    // install from before the owner record, unlocking with the MPIN): the data
    // is theirs. Sign-out clears the cached user, so this can't match a stranger.
    let cachedId: string | null = null;
    try { cachedId = (await require('./api').getCachedUser())?.id ?? null; } catch {}
    if (cachedId === userId) { await quiet(() => SecureStore.setItemAsync(OWNER_KEY, userId)); return; }
  }
  if (owner || (await hasUnownedData())) await purgeAccountData();
  await quiet(() => SecureStore.setItemAsync(OWNER_KEY, userId));
}

/** App start: record the signed-in user as the owner if none is recorded yet. */
export async function adoptCurrentOwner(userId: string | null | undefined): Promise<void> {
  if (!userId) return;
  try {
    if (!(await SecureStore.getItemAsync(OWNER_KEY))) await SecureStore.setItemAsync(OWNER_KEY, userId);
  } catch {}
}

export default {};
