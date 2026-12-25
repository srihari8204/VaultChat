// lib/CallService.ts — JS orchestration for the native call subsystem.
//
// Bridges to the native VaultCalls module (plugins/android/CallModule.kt):
//   • registerForCalls()      — push the FCM token to /call/token + give native
//                               the API base + JWT so it can fetch the caller DP.
//   • startCallForeground()   — promote to mic/camera foreground service so audio
//                               survives backgrounding.
//   • stopCallForeground()    — end the service + release the wake lock.
//   • initiateCall/cancelCall — ring/dismiss the callee via the backend FCM push.
//   • drainDeclinedCall()     — pick up a decline made from the lock-screen
//                               notification while the app was killed.
//   • drainNativeCallLog()    — move rings that ended while the app was not
//                               running (missed / declined) into the call log.
//
// Graceful: every native call is guarded so the app still runs in Expo Go / web
// (where the native module is absent).

import { NativeModules, Platform } from 'react-native';
import { api, getAccessToken } from './api';
import { importNativeCalls } from './callLog';
import { SERVER_URL } from '../constants/server';

const VaultCalls: any = NativeModules.VaultCalls ?? null;
const has = () => Platform.OS === 'android' && !!VaultCalls;

/** Stop call wake-ups for this device (sign-out). Needs a valid session. */
export async function unregisterForCalls(): Promise<void> {
  if (!has()) return;
  try {
    const token = await VaultCalls.getFcmToken();
    // The server stores the call token as a device row keyed "fcm:<first 40>".
    if (token) await api('/user/devices', { method: 'DELETE', json: { pushToken: 'fcm:' + String(token).slice(0, 40) } });
  } catch {}
}

/** Drop what the native call service holds for the account (sign-out / expiry):
 *  its access token, and — these outlived the sign-out in the native store — the
 *  chat names used to title notifications, the last caller, and rings not yet
 *  moved into the call log, which the next account would otherwise inherit. */
export function forgetCallContext(): void {
  if (!has()) return;
  try { VaultCalls.setApiContext(SERVER_URL, ''); } catch {}
  try { VaultCalls.setChatDirectory?.('{}'); } catch {}
  try { VaultCalls.forgetAccount?.(); } catch {}
}

/** Register this device for call wake-ups. Call after sign-in + on app start. */
export async function registerForCalls(): Promise<void> {
  if (!has()) return;
  try {
    const token = await VaultCalls.getFcmToken();
    if (!token) return;
    const access = await getAccessToken();
    // Let the native FCM service fetch the caller DP for the ring notification.
    try { VaultCalls.setApiContext(SERVER_URL, access || ''); } catch {}
    await api('/call/token', { method: 'POST', json: { fcmToken: token, platform: 'android' } });
  } catch (e) {
    if (__DEV__) console.warn('[CallService] register failed:', (e as any)?.message);
  }
}

/** Keep audio alive while a call is connected. */
export function startCallForeground(callId: string, otherName: string, otherDpUrl: string, isVideo: boolean): void {
  if (!has()) return;
  try { VaultCalls.startCallService(callId, otherName || 'VaultChat call', otherDpUrl || '', !!isVideo); } catch {}
}

export function stopCallForeground(): void {
  if (!has()) return;
  try { VaultCalls.stopCallService(); } catch {}
}

/** Cancel the native incoming-call notification (when answered/handled in-app). */
export function dismissIncomingNotification(): void {
  if (!has()) return;
  try { VaultCalls.dismissIncoming(); } catch {}
}

/** Tell the native push service that the in-app ringing screen is (or is no
 *  longer) up, so it does not ring a second time on top of it. A no-op on
 *  builds whose native module predates the method. */
export function setInAppRinging(active: boolean): void {
  if (!has()) return;
  try { VaultCalls.setInAppRinging?.(active); } catch {}
}

/** Show the ringing screen on top of the phone's lock screen, or stop doing so
 *  (before leaving that screen, so nothing else shows there). `unlock` asks for
 *  the phone's PIN / fingerprint: the call was answered. A no-op on builds whose
 *  native module predates the method. */
export function setRingOverLockScreen(active: boolean, unlock = false): void {
  if (!has()) return;
  try { VaultCalls.setRingOverLockScreen?.(active, unlock); } catch {}
}

/** Ring the callee (sends the high-priority data push from the backend).
 *  Doorbell only (F6): the SDP never rides in the push — it carries the
 *  DTLS-SRTP fingerprint and the callee gets it over the socket anyway. */
export async function initiateCall(p: { calleeId: string; callId: string; isVideo: boolean }): Promise<boolean> {
  try {
    const r = await api<{ ok: boolean; delivered?: boolean }>('/call/initiate', {
      method: 'POST',
      json: { calleeId: p.calleeId, callId: p.callId, isVideo: p.isVideo },
    });
    return !!r?.delivered;
  } catch { return false; }
}

export async function cancelCall(calleeId: string, callId: string): Promise<void> {
  try { await api('/call/cancel', { method: 'POST', json: { calleeId, callId } }); } catch {}
}

/** A decline tapped on the lock-screen notification while the app was killed,
 *  so the caller can be told over the socket on launch. Null once the ring it
 *  answered must be over: an end signal sent then could only cut off a newer
 *  call with the same person. */
export async function drainDeclinedCall(): Promise<{ chatId: string; callerId: string } | null> {
  if (!has()) return null;
  try {
    // "callId|callerId|epochMs" (older native builds: the callId alone).
    const [chatId, callerId, at] = String((await VaultCalls.consumeDeclinedCall()) || '').split('|');
    if (!chatId || !callerId || !(Date.now() - Number(at) < 60_000)) return null;
    return { chatId, callerId };
  } catch { return null; }
}

/** Calls that rang and ended while the app was not running — missed, or
 *  declined from the notification — are held by the native side. Move them into
 *  the call log; resolves to how many were added. A no-op on builds whose
 *  native module predates the method. */
export async function drainNativeCallLog(): Promise<number> {
  if (!has()) return 0;
  try {
    const raw = await VaultCalls.consumePendingCallLog?.();
    return raw ? await importNativeCalls(JSON.parse(raw)) : 0;
  } catch { return 0; }
}

export type InitialCallIntent = {
  action: 'incoming_call' | 'answer' | 'open_chat' | 'open_calls' | 'open_push' | string;
  callId?: string; callerId?: string; callerName?: string; isVideo?: boolean;
  chatId?: string;   // set for action 'open_chat' (message-notification tap, F2)
  pushType?: string; // set for action 'open_push' ('shopbook' | 'channel_post')
};

/** If the app was opened by tapping the full-screen call notification, returns
 *  the call to route to (once). Null otherwise. */
export async function getInitialCallIntent(): Promise<InitialCallIntent | null> {
  if (!has()) return null;
  try { return (await VaultCalls.getInitialCallIntent()) || null; } catch { return null; }
}

export default {
  registerForCalls, startCallForeground, stopCallForeground,
  dismissIncomingNotification, initiateCall, cancelCall, drainDeclinedCall, drainNativeCallLog, getInitialCallIntent,
};
