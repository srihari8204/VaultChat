// crazzychat auth service — Phase 2.
//
// Backed by the custom Postgres + JWT backend (Phase 1).
// NO Firebase Auth — sign-in produces a JWT stored in SecureStore.
//
// Firestore-dependent screens elsewhere in the app will be dark until
// Phases 4-7 migrate them to Postgres-backed routes.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { GoogleSignin, statusCodes } from '@react-native-google-signin/google-signin';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';

import {
  api,
  clearTokens,
  getAccessToken,
  getCachedUser,
  getRefreshToken,
  setCachedUser,
  setTokens,
} from '../../lib/api';
import { holdAt, lockSession, markUnlocked } from '../../lib/sessionLock';
import { profileFromProtobuf } from '../../lib/userProfilePolicy';
import * as pinStore from '../../services/security/pinStore';

// Web Client ID from Firebase Console → Auth → Sign-in method → Google.
// (Google Sign-In SDK still talks to Google's OAuth — the resulting
//  idToken gets exchanged for OUR JWT via the backend /auth/google route.)
// Web OAuth client (type 3) from google-services.json of the FINAL project
// vaultchatprod01. It MUST match the project in google-services.json — a client
// id from a different project makes GoogleSignin.signIn() throw DEVELOPER_ERROR
// (the account picker "throws an error"). Was the old vaultchat-ce9e3 client.
const WEB_CLIENT_ID = '553821750020-2v6ul3cu0tr4o76uvtabjubgnbk2m40u.apps.googleusercontent.com';

// ─── Google Sign-In configuration ─────────────────────────────
//
// CALLED BY EVERY ENTRY POINT THAT TOUCHES THE SDK, not once at boot.
//
// app/_layout.tsx used to call this inside the root mount effect, which put
// @react-native-google-signin on the cold-start path for every user including
// the ones who never sign in with Google. Configure is a cheap synchronous
// native call, so each caller asserting it costs nothing and removes the
// ordering assumption entirely.
//
// Repeating it is also the CORRECT thing here: lib/googleDrive.ts configures
// the same global client with the Drive appdata scope, so after a Drive backup
// a single boot-time configuration had already been overwritten.
export function configureGoogleSignIn() {
  GoogleSignin.configure({
    webClientId: WEB_CLIENT_ID,
    offlineAccess: true,
  });
}

// ─── Sign in flows ────────────────────────────────────────────

/**
 * Sign in with Google. Hits /auth/google with the idToken from the
 * Google Sign-In SDK. Backend mints our JWT, we store it.
 */
export async function signInWithGoogle(): Promise<{
  isNewUser: boolean;
  user: any;
  displayName: string;
  email: string;
  photoURL: string | null;
}> {
  configureGoogleSignIn();
  await GoogleSignin.hasPlayServices({ showPlayServicesUpdateDialog: true });

  let signInResult: any;
  try {
    signInResult = await GoogleSignin.signIn();
  } catch (error: any) {
    if (error?.code === statusCodes.SIGN_IN_CANCELLED) throw new Error('Google sign-in was cancelled');
    if (error?.code === statusCodes.IN_PROGRESS) throw new Error('Google sign-in already in progress');
    if (error?.code === statusCodes.PLAY_SERVICES_NOT_AVAILABLE) throw new Error('Google Play Services not available');
    throw new Error(error?.message ?? 'Google sign-in failed');
  }
  const idToken = signInResult?.data?.idToken;
  if (!idToken) throw new Error('Failed to get Google ID token');

  const r = await api<{
    accessToken: string; refreshToken: string; user: any; isNewUser: boolean;
  }>('/auth/google', { method: 'POST', json: { idToken }, auth: false });

  // Asks first when the phone still holds another account's data.
  await require('../../lib/accountData').takeOverDevice(String(r.user?.id ?? ''), r.refreshToken);
  await setTokens(r.accessToken, r.refreshToken);
  await setCachedUser(r.user);
  markUnlocked();

  return {
    isNewUser: r.isNewUser,
    user: r.user,
    displayName: r.user?.name ?? '',
    email: r.user?.email ?? '',
    photoURL: r.user?.photoURL ?? null,
  };
}

export async function signOutGoogle(): Promise<void> {
  // signOut() needs a configured client too — on Android it resolves the
  // GoogleSignInClient that configure() built. This is reached from logoutUser,
  // which can run on a session that never opened a sign-in screen.
  try { configureGoogleSignIn(); } catch {}
  try { await GoogleSignin.signOut(); } catch {}
}

// ─── Email OTP — REMOVED 2026-09-21 ───────────────────────────
//
// sendOTP/verifyOTP/clearOTPState are gone, and so are the /auth/send-otp and
// /auth/verify-otp routes they called (both backends). Login is mobile-number
// only; verifyOTP called setTokens()+setCachedUser(), i.e. it was a complete
// second sign-in path that minted a session from an email address alone. It had
// no importer anywhere in app/ lib/ components/ services/ — a dead surface, but
// a working one, one import away from being live again.
// Email OTP still exists for the OPTIONAL recovery address: lib/onboarding.ts
// → /auth/onboard/{send,verify}-otp, which returns a ticket, never tokens.

// ─── Phone OTP (Day 17) ─────────────────────────────────────
// Same shape as email OTP. The backend either issues tokens (signup) or
// stamps the verified phone onto the currently-authenticated user (link).
export async function sendPhoneOTP(phone: string): Promise<{ dev?: boolean }> {
  const p = (phone ?? '').trim();
  if (!p) throw new Error('Enter a phone number');
  return api<{ ok: true; dev?: boolean }>('/auth/send-otp-phone', {
    method: 'POST',
    json: { phone: p },
    auth: false,
  });
}

export async function verifyPhoneOTP(
  phone: string,
  code: string,
  opts: { link?: boolean; name?: string } = {},
): Promise<{ isNewUser?: boolean; linked?: boolean; user?: any }> {
  const p = (phone ?? '').trim();
  if (!/^\d{6}$/.test(code ?? '')) throw new Error('OTP must be 6 digits');

  // When `link` is true, the call is authenticated so the backend stamps
  // the phone onto the existing user. Otherwise it's signup-by-phone.
  const r = await api<{
    accessToken?: string; refreshToken?: string;
    user?: any; isNewUser?: boolean; linked?: boolean;
  }>('/auth/verify-otp-phone', {
    method: 'POST',
    json: { phone: p, otp: code, name: opts.name?.trim() || undefined },
    auth: !!opts.link,
  });
  if (r.accessToken && r.refreshToken) {
    await require('../../lib/accountData').takeOverDevice(String(r.user?.id ?? ''), r.refreshToken);
    await setTokens(r.accessToken, r.refreshToken);
    markUnlocked();
  }
  if (r.user) await setCachedUser(r.user);
  return { isNewUser: r.isNewUser, linked: r.linked, user: r.user };
}

// ─── Legacy pending-signup record — CLEANUP ONLY ─────────────
//
// The 2-security-question signup model is gone (SignupData, savePendingSignup,
// getPendingSignup, clearPendingSignup, saveUserProfile — all removed 2026-09-21,
// zero importers; onboarding now writes 5 answers through lib/onboarding.ts and
// /auth/security-questions/save). What is NOT gone is the data it left behind.
//
// An install that started signup on an old build and abandoned it still holds
// this blob — name, dob, email, mobile AND two recovery answers — and on the
// oldest builds it is in AsyncStorage, an UNENCRYPTED SQLite file in the app
// sandbox. Those answers are an account-recovery credential: answering them is
// how someone proves they are you. Deleting the code that used to clear them
// would have stranded the plaintext on disk forever, so the delete survives the
// readers. Both stores, because the record migrated between them.
const PENDING_SIGNUP_KEY = 'vc_pending_signup';

/** One-shot, idempotent, never throws. Called once per boot from app/_layout. */
export async function purgeLegacyPendingSignup() {
  await SecureStore.deleteItemAsync(PENDING_SIGNUP_KEY).catch(() => {});
  await AsyncStorage.removeItem(PENDING_SIGNUP_KEY).catch(() => {});
}

// ─── PIN (one store: services/security/pinStore) ─────────────
// Was an unsalted SHA-256 under 'vc_pin_hash' — a 4-8 digit PIN is ~10^8
// candidates, so that hash was a formality. pinStore derives with scrypt over a
// per-install salt (the same KDF the vault headers use) and migrates the old
// value on the next successful unlock.

export async function savePIN(pin: string) {
  await pinStore.setPin(pin);              // validates 4-8 digits
  // Best-effort backend save so the user can verify their PIN from a new device
  // (POST /user/pin bcrypts it server-side). Note this is the one moment the PIN
  // leaves the device — drop this call if that trade isn't wanted.
  try { await api('/user/pin', { method: 'POST', json: { pin } }); } catch {}
}

export async function verifyPIN(pin: string): Promise<boolean> {
  return pinStore.verifyPin(pin);
}

export async function hasPIN(): Promise<boolean> {
  return pinStore.hasPin();
}

// ─── Face enrollment (local-only) ────────────────────────────
// The stored value is a path to a photo of the user's face, used as an
// authentication factor. A path is not the image, but it is a direct pointer to
// it, and in AsyncStorage it sat in the clear alongside everything else — so
// anything that could read the app's unencrypted store learned exactly where
// the biometric samples live. SecureStore is where the other authentication
// material (the PIN record, tokens) already is.
const faceKey = (i: number) => 'vc_face_' + i;

export async function enrollFace(uri: string, index: number) {
  if (index < 0 || index > 2) throw new Error('Face index must be 0-2');
  if (!uri) throw new Error('Face URI required');
  await SecureStore.setItemAsync(faceKey(index), uri);
  // Drop any cleartext copy this slot had from an older build.
  await AsyncStorage.removeItem(faceKey(index)).catch(() => {});
}

/** Sealed value, falling back to a legacy cleartext one and upgrading it. */
async function readFace(i: number): Promise<string | null> {
  try {
    const v = await SecureStore.getItemAsync(faceKey(i));
    if (v) return v;
  } catch {}
  try {
    const legacy = await AsyncStorage.getItem(faceKey(i));
    if (!legacy) return null;
    await SecureStore.setItemAsync(faceKey(i), legacy).catch(() => {});
    await AsyncStorage.removeItem(faceKey(i)).catch(() => {});
    return legacy;
  } catch { return null; }
}

export async function getEnrolledFaceCount(): Promise<number> {
  let c = 0;
  for (let i = 0; i < 3; i++) {
    if (await readFace(i)) c++;
  }
  return c;
}

export async function hasFaceEnrolled(): Promise<boolean> {
  try { return !!(await readFace(0)); } catch { return false; }
}

// ─── Current user / setup state ──────────────────────────────
// The JWT model is fundamentally async (SecureStore I/O), so the old
// synchronous `getCurrentUser()` callers will need to migrate to the
// async version when their screens get touched in later phases. For now
// the sync version returns null so the legacy callers don't crash.

export function getCurrentUser(): any | null {
  return null;
}

export async function getCurrentUserAsync(): Promise<any | null> {
  return getCachedUser();
}

/**
 * Listen to auth state changes. The JWT model doesn't have a real
 * subscription — emit the current cached user once and return a no-op
 * unsubscribe. Screens that need reactive updates should re-fetch on
 * focus or use a custom event bus.
 */
export async function onAuthChange(cb: (u: any) => void): Promise<() => void> {
  cb(await getCachedUser());
  return () => {};
}

export async function isSetupComplete(): Promise<boolean> {
  const t = await getAccessToken();
  if (!t) return false;
  try {
    // Passing a decoder only OFFERS protobuf. A server that answers JSON —
    // every deployment until the Go half ships — is parsed by the unchanged
    // path in api(), with no second request. A decode failure throws and
    // lands in the catch below, i.e. "setup not complete", exactly where a
    // failed fetch already landed.
    const u: any = await api('/user/profile', { proto: profileFromProtobuf });
    return !!u?.id;
  } catch {
    return false;
  }
}

// ─── Logout ─────────────────────────────────────────────────
//
// Signing out clears this account's DATA, not just its credentials. It used to
// drop only tokens, the PIN hash and face templates, which left the previous
// user's cached messages, photos, videos, documents and full encrypted chat
// backups on disk for whoever signed in next (audit F-6).
//
// Both confirmation dialogs (profile "Sign out", settings "Delete account") say
// that on-device chats and media are removed, so this is not a surprise.
export async function logoutUser() {
  lockSession();
  const { quiesceAccount, quietly } = require('../../lib/accountData');
  // While the session still works: tell the people we share a location with that
  // it stopped, and the server to stop ringing this phone.
  await Promise.all([
    quiesceAccount(),
    quietly(() => require('../../lib/CallService').unregisterForCalls()),
  ]);
  try { await signOutGoogle(); } catch {}
  // getRefreshToken, not SecureStore: with a device PIN set the token is sealed
  // and only in memory. Reading the store found nothing, so the server was never
  // told and the session stayed valid for its whole 30 days.
  await quietly(async () => {
    const refreshToken = await getRefreshToken();
    if (refreshToken) {
      await api('/auth/logout', { method: 'POST', json: { refreshToken }, auth: false });
    }
  }, 10_000);
  await purgeAccountData();
  holdAt('/onboard');   // signed out: no screen of the app opens from here on
}

/**
 * Erase everything on this device that belongs to the signed-in account.
 * 2026-09-17.
 *
 * Extracted out of logoutUser() because it had exactly ONE caller and there are
 * two ways a session ends. The other one — lib/api endSessionAndBounce(), the
 * forced sign-out on a revoked token — dropped the tokens and bounced to
 * /onboard, which is a screen where a DIFFERENT account signs in. Everything
 * below stayed on disk: the message database, media, the document cache, the
 * PIN record, the face templates and the E2EE identity. The deliberate purge
 * lived on the voluntary path only, which is the path least likely to be a
 * stolen or handed-over phone.
 *
 * EVERY STEP IS BEST-EFFORT AND THIS FUNCTION DOES NOT THROW. It runs on the
 * forced path, where the caller is mid-bounce and has nothing to catch with —
 * one failing SecureStore delete must not abandon the remaining twenty.
 */
export async function purgeAccountData() {
  // READ THE PEER LIST FIRST — before clearTokens(). 2026-09-17.
  //
  // SecureStore cannot be enumerated, so the E2EE purge can only delete session
  // keys it can NAME. Its own index covers everything written by this build;
  // this covers the rest: an install that predates the index still holds
  // `vc_e2ee_session_<peer>` blobs for peers nobody wrote down, and those are
  // live symmetric ratchets (see PEER_INDEX in services/crypto/e2eeSession.ts)
  // that the next account would silently keep using — sending as the previous
  // user, on the previous user's chain.
  //
  // Before clearTokens() and not next to the clearE2EEIdentity() call below,
  // because clearTokens() drops the in-memory cache DEK: with #32 Phase B on,
  // the chat rows come back as ciphertext the instant it does and this
  // enumeration would silently find nothing at all.
  let knownPeers: string[] = [];
  let knownGroups: { chatId: string; memberIds: string[] }[] = [];
  try {
    // includeHidden: a hidden chat's keys must not outlive the account either.
    const chats: any[] = await require('../../lib/localDb').getCachedChats({ includeHidden: true });
    const ids = new Set<string>();
    for (const c of chats ?? []) {
      if (typeof c?.peerUserId === 'string' && c.peerUserId) ids.add(c.peerUserId);
      // A direct chat cached as full detail may carry members but no
      // peerUserId.
      if (c?.type === 'direct' && Array.isArray(c?.members)) {
        for (const m of c.members) if (typeof m?.userId === 'string' && m.userId) ids.add(m.userId);
      }
      // Groups need the OTHER list. They hold sender keys (vc_gsk_*), never a
      // vc_e2ee_session_, so clearIdentity()'s peer list cannot reach them —
      // this comment used to say group members were "wasted deletes", which
      // was true of the pairwise purge and false of the group one. The keys
      // survived every sign-out (2026-09-18).
      if (c?.type === 'group' && typeof c?.id === 'string' && c.id) {
        const memberIds = Array.isArray(c?.members)
          ? c.members.map((m: any) => m?.userId).filter((x: any): x is string => typeof x === 'string' && !!x)
          : [];
        knownGroups.push({ chatId: c.id, memberIds });
      }
    }
    knownPeers = [...ids];
  } catch {}

  try { await clearTokens(); } catch {}
  try { await setCachedUser(null); } catch {}
  // Whatever still acts for the account: background location, alarms, reminders
  // and other scheduled notifications (names, amounts, message text), the socket.
  // Then the readable files in the cache folder and the chat text kept outside
  // the message database. (lib/accountData.ts; none of these throws.)
  try {
    const acct = require('../../lib/accountData');
    await acct.quiesceAccount();
    await acct.purgeCacheFiles();
    await acct.purgeChatLeftovers();
  } catch {}
  // The in-RAM onboarding store, which nothing outside the signup screens ever
  // cleared. It holds the PREVIOUS signup's userId and setupTicket, and both
  // outlive a sign-out because this process does not restart. Sign out, sign up
  // on a DIFFERENT number, and /auth/mpin/set was called with the stale userId:
  // the new number's MPIN was written onto the old account, and the account
  // just created stayed MPIN-less — i.e. bricked, the same way the resumable
  // half-signup in authLookup was. It also still holds a plaintext MPIN and the
  // plaintext security answers, which is reason enough on its own.
  try { require('../../lib/onboarding').onboarding.reset(); } catch {}
  // Clear cache on logout when the user enabled that setting (cache only — the
  // user-content purge below handles saved data). Read before the vc_cache_*
  // keys are removed further down. Best-effort.
  try { await require('../../services/cache/cacheManager').clearCacheOnLogout(); } catch {}
  // TURN credentials are minted per user id ("<expiry>:<uid>"), so they must not
  // survive into the next account signed in on this device.
  try { require('../../lib/iceConfig').invalidateIceCache(); } catch {}
  for (let i = 0; i < 3; i++) {
    // Both stores: the sealed value and any legacy cleartext copy.
    await SecureStore.deleteItemAsync(faceKey(i)).catch(() => {});
    await AsyncStorage.removeItem(faceKey(i)).catch(() => {});
  }
  await pinStore.clearPin().catch(() => {});   // v1 record + both legacy keys
  await purgeLegacyPendingSignup();             // sealed record + legacy plaintext

  // The profile + recovery answers securityService writes. 'security_answers'
  // is an account-recovery credential — answering it is how someone proves they
  // are the previous user — and it survived every sign-out.
  // vc_pin_fail_state is the brute-force streak. Left behind it does two bad
  // things: a wipe triggered BY that streak leaves it intact, so the next
  // launch inside the decay window scores the same and wipes again; and the
  // next account to sign in on this device starts inside the previous
  // user's backoff (2026-09-17).
  await SecureStore.deleteItemAsync('vc_pin_fail_state').catch(() => {});
  // The tab badge is module-scope state, not storage, so nothing above clears
  // it - the next account would see the previous one's unread count until a
  // fresh list loaded (2026-09-18).
  try { (await import('../../lib/unreadStore')).resetUnreadTotal(); } catch {}
  // vc_secret_code_hash is the 8-digit backdoor code app/lock.tsx accepts
  // INSTEAD of the PIN. pinStore.clearPin() above never touched it, so it
  // outlived every sign-out: the previous user's code still unlocked the next
  // user's app. It is a lock credential, so it dies with the account (2026-09-17).
  await SecureStore.deleteItemAsync('vc_secret_code_hash').catch(() => {});
  for (const k of ['user_profile', 'setup_complete', 'security_answers']) {
    await SecureStore.deleteItemAsync(k).catch(() => {});
  }

  // The E2EE identity keypair and every per-peer ratchet. Without this the next
  // account on the device inherits the previous user's identity: their safety
  // numbers, and their ability to decrypt that user's future messages.
  // knownPeers (read at the top, before the cache DEK went) covers ratchets
  // written before the peer index existed.
  try { await require('../../services/crypto/e2eeSession.rn').clearE2EEIdentity(knownPeers); } catch {}

  // Group sender keys, which clearE2EEIdentity does not reach (see
  // clearGroupSessions). Must run BEFORE clearLocalDb() destroys nothing it
  // needs — knownGroups was already read at the top — but it is placed here so
  // the two E2EE purges sit together.
  try {
    await require('../../services/crypto/groupSession.rn').clearGroupSessions(knownGroups);
  } catch {}

  // Cached chats/messages + the sealed cache DEK.
  try { await require('../../lib/localDb').clearLocalDb(); } catch {}

  // Every on-disk user-content root: media, thumbnails, local .vcbak backups,
  // note attachments, completed VaultBeam transfers. Enumerated from the single
  // storage-roots authority so a newly added root can't be missed here.
  try { await require('../../lib/storageRoots').purgeUserContent(); } catch {}
  // S2: purgeUserContent deliberately skips the CACHE dir (storageRoots.ts says
  // so in its own comment), and document plaintext staged for a viewer or an
  // external hand-off lives exactly there. So signing out left every document
  // this account had opened readable on disk for whoever signs in next.
  // Sweeps only dc_ document staging plus the vo_/vv_ protected-media temps —
  // never the cache at large, which is not ours to clear.
  try {
    const gc = require('../../lib/mediaCacheGC');
    await gc.purgeDocumentCache();
    await gc.purgeEphemeralMedia();
  } catch {}

  // Per-attachment media keys and the local revoke list are scoped to the
  // account that received them; the files they unlock are gone above.
  try {
    const keys = await AsyncStorage.getAllKeys();
    // vc_restore_prompted is the ONE-SHOT gate on the "Restore your chats?"
    // offer. Logout wipes the local message cache, and E2EE means the server's
    // ciphertext cannot be re-decrypted afterwards — the ratchet has already
    // destroyed those message keys. So the backup restore is the only route
    // back to that history, and leaving this flag set suppressed the offer at
    // exactly the moment it mattered: the user logged in again to an empty app
    // and was never asked.
    const scoped = keys.filter(k => k.startsWith('vc_mk_') || k.startsWith('vc_cache_')
      || k === 'vc_revoked_media' || k === 'vc_restore_prompted');
    if (scoped.length) await AsyncStorage.multiRemove(scoped);
  } catch {}
}

// ✅ Required by expo-router to suppress "no default export" route warning
export default {};
