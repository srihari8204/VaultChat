// app/_layout.tsx
// Root layout — runs on every app open
//
// Order of operations:
//   1. Buffer polyfill (crypto needs this)
//   2. Sentry init — must happen BEFORE any other code that might throw
//   3. Block screenshots app-wide (FLAG_SECURE)
//   4. Security scan — jailbreak / Frida / root
//      → if threat found → /blocked (keys already wiped)
//   5. Register push notifications (physical device only)
//   6. Wire notification tap listeners → navigate to correct chat
//   7. Handle notification that launched app from killed state

import { BRAND_ACCENT } from '../constants/theme';
import { Buffer } from 'buffer';

import { Stack, useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import * as ScreenCapture from 'expo-screen-capture';
import * as SplashScreen from 'expo-splash-screen';
import * as Sentry from '@sentry/react-native';
import { StatusBar } from 'expo-status-bar';
import { View, ActivityIndicator, StyleSheet, Platform, AppState, InteractionManager, DeviceEventEmitter } from 'react-native';
import notifee, { EventType } from '@notifee/react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { useFonts, Sora_700Bold, Sora_800ExtraBold } from '@expo-google-fonts/sora';
import { NunitoSans_400Regular, NunitoSans_600SemiBold, NunitoSans_700Bold } from '@expo-google-fonts/nunito-sans';
import { FontReadyContext } from '../components/ui/Text';
import { ThemeProvider, useTheme } from '../lib/theme';
import { AppLockGate } from '../components/auth/AppLockGate';
import { isDecoy, isUnlocked, onSessionLockChange } from '../lib/sessionLock';
import { isMfaEnabled } from '../lib/mfa';

import { runSecurityCheck } from '../services/securityService';
import { attachTapHandler } from '../lib/push';
import { notify as notifyMessage, setSelfId } from '../lib/messageNotifications';
import { addPersistentListener, getSocket } from '../lib/socket';
import {
  registerForCalls, getInitialCallIntent, drainDeclinedCall, dismissIncomingNotification, type InitialCallIntent,
} from '../lib/CallService';
import { addCallLog } from '../lib/callLog';
import { getActiveCall } from '../lib/callState';
import { getRingingPeer, setRingingPeer, consumePendingCall, onPendingCall } from '../lib/ringTracker';
import { displayIncomingCall, cancelIncomingCall, displayMissedCall } from '../lib/callNotification';
import '../lib/callBackground';   // registers notifee bg event + bg notification task
import '../lib/family/background'; // registers the bg-location task — a headless OS
                                   // wake runs ONLY this layout's imports, so without
                                   // this line killed-app Family sharing drops fixes
import '../lib/lock/background';   // registers the Location Lock geofence task — same
                                   // rule: headless wakes need it defined at load
import { getAccessToken } from '../lib/api';
import { E2EE_ENABLED, SCHEDULED_LOCAL } from '../constants/flags';
import { runDueScheduled, rearmAllTriggers } from '../lib/scheduledRunner';
import { getLocalDb } from '../lib/localDb';
import perf from '../lib/perf';
global.Buffer = Buffer;

// Keep the native splash up until the cold-start router (app/index.tsx) has made
// its auth decision and navigated. This is the WhatsApp trick: no intermediate
// spinner/white-flash between the splash and the chats list — index.tsx hides
// the splash once it has routed. preventAutoHide MUST run at module load, before
// the splash would auto-hide when the JS bundle finishes loading.
SplashScreen.preventAutoHideAsync().catch(() => {});

// ── Sentry frontend init (Day 16) ──────────────────────────────────
// Reads EXPO_PUBLIC_SENTRY_DSN from EAS env. If unset (dev), Sentry is
// a no-op — events are dropped, no errors. Wrap every screen via the
// HOC at module level so unhandled errors get captured.
const SENTRY_DSN = process.env.EXPO_PUBLIC_SENTRY_DSN;
if (SENTRY_DSN) {
  Sentry.init({
    dsn:                SENTRY_DSN,
    enableAutoSessionTracking: true,
    // Sample rate kept conservative for launch; ratchet down if quota tight.
    tracesSampleRate:   0.2,
    // Sentry captures Hermes JS errors; native crashes via React Native's
    // own native bridge — no extra config needed.
    environment:        process.env.EXPO_PUBLIC_ENV || 'production',
  });
}

// Status-bar icons and the surface behind every screen follow the theme. Both
// were fixed to the dark theme: white icons on a light background in light
// mode, and a black flash between screens.
function ThemedStatusBar() {
  const { scheme } = useTheme();
  return <StatusBar style={scheme === 'dark' ? 'light' : 'dark'} />;
}
function ThemedStack({ children }: { children: React.ReactNode }) {
  const { colors } = useTheme();
  return (
    <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
      {children}
    </Stack>
  );
}

function RootLayout() {
  const router = useRouter();
  const [securityChecked, setSecurityChecked] = useState(false);
  // U2: load brand fonts (non-blocking — render proceeds on system font, then
  // swaps to Sora/Nunito Sans when ready via FontReadyContext).
  const [fontsReady] = useFonts({
    Sora_700Bold, Sora_800ExtraBold,
    NunitoSans_400Regular, NunitoSans_600SemiBold, NunitoSans_700Bold,
  });

  useEffect(() => {
    // Boot timeline. These marks are what make a startup claim checkable
    // instead of asserted — read them on-device from app/perf-debug.tsx:
    //   boot_effect_start  → this effect begins
    //   db_ready           → op-sqlite open (marked in the promise below)
    //   boot_unblocked     → first render is no longer gated
    //   boot_deferred_start→ the first frame has settled; deferred work begins
    // The gap boot_effect_start → boot_unblocked is cold-start cost the user
    // actually feels; anything after boot_deferred_start is off that path.
    perf.mark('boot_effect_start');

    // ── 0. Warm up the op-sqlite local store (localDb, JSI engine) ──
    // The local-first source of truth for chats/messages. Guarded so a stale
    // binary without the native module can't crash launch.
    if (Platform.OS !== 'web') {
      getLocalDb()
        .then(() => perf.mark('db_ready'))
        .catch((e: any) => console.warn('[db] localDb init failed:', e?.message));
    }

    // ── 1. Block screenshots app-wide (native only) ──────────
    if (Platform.OS !== 'web') {
      ScreenCapture.preventScreenCaptureAsync().catch(() => {});
    }

    // ── 2. Configure Google Sign-In ────────────────────────────
    try {
      const { configureGoogleSignIn } = require('./(constants)/authService');
      configureGoogleSignIn();
    } catch {}

    // ── 3. Security scan runs in the BACKGROUND ─────────────────
    // It used to be awaited before the first paint — and its two localhost
    // Frida probes alone can stall ~1.4s — so cold start felt slow. The scan
    // wipes keys + redirects to /blocked ITSELF if the device is compromised,
    // so running it async (without gating the UI) is safe and WhatsApp-fast.
    if (Platform.OS !== 'web') {
      runSecurityCheck()
        .then(report => {
          if (!report.clean) {
            router.replace({ pathname: '/blocked', params: { threats: JSON.stringify(report.threats) } });
          }
        })
        .catch(() => { /* fail open */ });

      // Passive device-security monitoring (Security Hub). Separate, NON-
      // destructive path: it scores the device, records changes to the audit
      // chain and notifies on worsenings — it never wipes. Throttled by the
      // scan scheduler (a quick relaunch won't re-scan) and fully deferred, so
      // it never gates first paint. Distinct from runSecurityCheck above, which
      // is the boot self-destruct.
      import('../services/security/deviceSecurity/monitorService')
        .then(m => m.runMonitoringScan('launch'))
        .catch(() => { /* best-effort; dashboard still scans on demand */ });

      // Wire passive triggers: re-scan on foreground return (throttled) and on
      // network change (debounced). Covers the while-running case; a periodic
      // scan while KILLED still needs a native background job.
      import('../services/security/deviceSecurity/monitorTriggers')
        .then(m => m.startSecurityMonitoring())
        .catch(() => {});

      // Automatic cache cleanup, if the user enabled it (safe cache only, when
      // due). Deferred + best-effort; never gates the UI.
      import('../services/cache/cacheManager')
        .then(m => m.maybeAutoClean())
        .catch(() => {});
    }

    // Work that needs a signed-in session: publish this device's E2EE key
    // bundle and register the native FCM token so calls ring when the app is
    // killed (both fire-and-forget). This ran once, at launch — so after signing
    // in, or signing out and back in (which unregisters the token), calls did not
    // ring on a closed app until the next cold start. It now also runs when a
    // session appears; see the session-change listener below.
    let hadSession = false;
    const startSessionWork = () => {
      getAccessToken()
        .then(tok => {
          if (!tok) { hadSession = false; return; }
          if (hadSession) return;
          hadSession = true;
          if (E2EE_ENABLED) {
            import('../services/crypto/e2eeSession.rn').then(m => m.provisionE2EEIdentity()).catch(() => {});
          }
          registerForCalls();
        })
        .catch(() => {});
    };
    startSessionWork();

    // Unblock the UI immediately — nothing awaited gates the first render now.
    perf.mark('boot_unblocked');
    setSecurityChecked(true);

    // (attachTapHandler is wired below, after the call handlers are defined)
    let cleanupListeners = () => {};

    // A notification names a chat (or another screen) to open. It must not open
    // behind the app lock (the chat would load there, and could mark its messages
    // read, with the lock screen on top), in decoy mode, or on a signed-out
    // device. A tap that arrives while locked is kept and opened after the unlock.
    let pendingOpen: { pathname: string; params?: Record<string, string> } | null = null;
    const flushPendingOpen = async () => {
      if (!pendingOpen) return;
      // Not in front yet. The lock gate decides whether to re-lock when the app
      // becomes active, so wait for that; the 'active' handler calls this again.
      if (AppState.currentState === 'background' || AppState.currentState === 'inactive') return;
      let token: string | null = null;
      let mfaOn = true;
      try { [token, mfaOn] = await Promise.all([getAccessToken(), isMfaEnabled()]); } catch {}
      const target = pendingOpen;      // read the lock state only after the awaits
      if (!target) return;
      if (!token || isDecoy()) { pendingOpen = null; return; }
      if (mfaOn && !isUnlocked()) return;
      pendingOpen = null;
      // The Calls tab is a tab: pushing it would stack a second set of tabs.
      if (target.pathname === '/calls') router.navigate(target as any);
      else router.push(target as any);
    };
    const openWhenAllowed = (target: NonNullable<typeof pendingOpen>) => { pendingOpen = target; flushPendingOpen(); };
    const openChat = (chatId?: string | null) => {
      if (chatId) openWhenAllowed({ pathname: '/chat', params: { id: String(chatId) } });
    };
    const openPush = (type?: string) => {
      if (type === 'shopbook') openWhenAllowed({ pathname: '/shop-book' });
      else if (type === 'channel_post') openWhenAllowed({ pathname: '/creator-channels' });
    };

    // Open the in-app ringing screen for a call. `offer` may be empty (push /
    // backgrounded) — incoming-call captures the caller's re-sent offer live.
    let ringScreenFor: string | null = null;
    const routeToIncoming = (p: { chatId?: string; peerUid: string; peerName: string; type: string; offer?: string; group?: boolean; groupName?: string; waiting?: boolean }) => {
      cancelIncomingCall();             // clear any OS full-screen call once the in-app UI takes over
      // Already on screen for this person: a tap on the notification and the
      // caller's next ring can both arrive as the app comes forward.
      if (p.peerUid && ringScreenFor === p.peerUid && getRingingPeer() === p.peerUid) return;
      ringScreenFor = p.peerUid;
      setRingingPeer(p.peerUid);
      router.push({
        pathname: '/incoming-call' as any,
        params: {
          chatId: p.chatId || '', peerUid: p.peerUid, peerName: p.peerName,
          type: p.type === 'video' ? 'video' : 'audio',
          offer: p.offer || '',
          group: p.group ? '1' : '', groupName: p.groupName ?? '',
          waiting: p.waiting ? '1' : '',
        },
      });
    };

    // ── Incoming-call listener (Socket.IO) ──────────────────────────────
    const onIncoming = (data: any) => {
      if (!data?.from || !data?.chatId) return;
      const active = getActiveCall();
      if (active && active.peerUid === data.from && !data.group) return;   // call-waiting same peer
      // One ring at a time. This is either the same ring again (it is re-sent
      // every few seconds) or a second caller, who used to open a new ringing
      // screen on top every time the two took turns. Their next ring gets
      // through as soon as this one is answered, declined or over.
      if (getRingingPeer()) return;
      const name = data.group ? (data.groupName || 'Group call') : (data.callerName ?? data.fromName ?? 'VaultChat user');
      const type = (data.type === 'video' || data.video === '1') ? 'video' : 'audio';
      // App in the FOREGROUND (or a group call) → show the in-app screen.
      // App BACKGROUNDED with a live socket → raise the OS full-screen call UI
      // (lock screen). Answering it routes into the app via the notifee events.
      if (AppState.currentState === 'active' || data.group) {
        routeToIncoming({ chatId: data.chatId, peerUid: data.from, peerName: name, type, offer: data.offer ? JSON.stringify(data.offer) : '', group: !!data.group, groupName: data.groupName, waiting: !!active });
      } else {
        ringScreenFor = null;            // a notification, no screen
        setRingingPeer(data.from);
        displayIncomingCall({ fromUid: data.from, callerName: name, callType: type, chatId: data.chatId });
        bgRing = {
          from: data.from, name, type, chatId: String(data.chatId),
          // The caller vanished without hanging up: they ring for 45 s.
          timer: setTimeout(() => endBgRing(true), 46000),
        };
      }
    };
    // A ring shown only as a notification (app in the background, socket alive).
    // The in-app screen clears the ring tracker and logs the call when it closes;
    // here no screen does, so an unanswered one left this caller "already
    // ringing" — every later call from them was ignored until the app restarted —
    // and nothing recorded that they had called.
    let bgRing: { from: string; name: string; type: string; chatId: string; timer: ReturnType<typeof setTimeout> } | null = null;
    const endBgRing = (missed: boolean) => {
      const r = bgRing;
      if (!r) return;
      bgRing = null;
      clearTimeout(r.timer);
      if (getRingingPeer() === r.from) setRingingPeer(null);
      cancelIncomingCall();
      if (!missed) return;
      addCallLog({
        chatId: r.chatId, peerUid: r.from, peerName: r.name, kind: r.type === 'video' ? 'video' : 'audio',
        direction: 'missed', at: Date.now(), durationSec: 0,
      }).catch(() => {});
      displayMissedCall(r.name, r.type);
    };
    const cleanupCallListener = addPersistentListener('call_incoming', onIncoming);
    // The caller hung up before we answered. With the in-app screen open, that
    // screen handles it; this is for a ring shown only as a notification.
    const cleanupCallEnd = addPersistentListener('webrtc_end', (data: any) => {
      const from = data?.from ?? data?.fromUid;
      if (from && bgRing?.from === from) endBgRing(true);
    });

    // E2EE Stage-2 auto-recovery: a peer that couldn't decrypt us asks us to
    // reset our session so our next message re-runs X3DH (persistent so it
    // survives socket reconnects, like the call listener).
    const cleanupRekey = addPersistentListener('e2ee_rekey', (data: any) => {
      const from = data?.from ?? data?.fromUid;
      if (from) import('../lib/chatService').then(m => m.handleRekeyRequest(String(from))).catch(() => {});
    });

    // ── Boot work that the user is WAITING for ─────────────────────────
    // These three decide what the first screen shows, so they start now:
    // catch-up on messages missed while offline, re-flush dropped receipts, and
    // resume interrupted media sends.
    import('../lib/syncEngine').then(m => m.initSync()).catch(() => {});
    import('../lib/receipts').then(m => m.initReceipts()).catch(() => {});
    import('../lib/mediaOutbox').then(m => m.initMediaOutbox()).catch(() => {});
    // Text messages still waiting to send. This only ever started when a chat
    // was opened, so a message queued offline sat unsent until then.
    import('../lib/messageQueue').then(m => m.initQueue()).catch(() => {});
    // Scheduled messages delivered while the app was closed (so the chat list
    // preview of our own message is readable).
    import('../lib/scheduledLocalCopy').then(m => m.reconcileScheduledCopies()).catch(() => {});

    // ── Boot work that can wait for the first frame ────────────────────
    // Neither of these changes anything the user can see on the chat list, and
    // both are I/O heavy at exactly the wrong moment: resumePendingSends reads
    // transfer state and re-opens uploads, and sweepMediaCache walks the media
    // cache directory. Running them during the first render competes with the
    // JS thread for no visible benefit.
    //
    // runAfterInteractions defers to after the initial render/animation settles
    // — NOT a fixed timeout, so on a slow device it waits longer and on a fast
    // one it barely waits at all. Both remain fire-and-forget and keep their own
    // error handling, so a deferred failure is still contained.
    const deferred = InteractionManager.runAfterInteractions(() => {
      perf.mark('boot_deferred_start');
      // VaultBeam: resume any relay upload interrupted by an app kill (the
      // recipient resumes symmetrically via the server bitmask).
      import('../lib/vaultBeamController').then(m => m.resumePendingSends()).catch(() => {});
      // Bound the re-derivable media cache (safe: never touches the user's library).
      import('../lib/mediaCacheGC').then(m => m.sweepMediaCache()).catch(() => {});
      // One-time: drain the legacy external media tree
      // (/Android/media/<pkg>/VaultChat) into the private sandbox, then delete
      // it. That tree is the reason media used to survive uninstall. Self-gating
      // (no-ops once complete), resumable, and never fatal — see lib/mediaMigration.
      import('../lib/mediaMigration').then(m => m.migrateLegacyMedia()).catch(() => {});
    });

    // No-GMS background delivery (Phase 4): raise a local notification for each
    // inbound message. Global + persistent so it fires while the app is
    // backgrounded-but-alive (foreground-service connection). notify() self-gates
    // (skips push-capable devices, foregrounded app, own echo, duplicates).
    // Who am I — re-read on every sign-in / sign-out, not just once at mount
    // (after an account switch the own-message filter kept the old id).
    const refreshSelf = () => {
      import('./(constants)/authService').then(m => m.getCurrentUserAsync().then((u: any) => {
        setSelfId(u?.id ?? null);
        if (u?.id) import('../lib/accountData').then(a => a.adoptCurrentOwner(u.id)).catch(() => {});
        // Family alerts for the whole session, not only while Family Space is open.
        import('../lib/family/watch').then(w => u?.id ? w.startFamilyWatch(String(u.id)) : w.stopFamilyWatch()).catch(() => {});
      })).catch(() => {});
    };
    refreshSelf();
    const offSessionChange = onSessionLockChange(() => {
      refreshSelf();
      startSessionWork();     // a sign-in just happened, perhaps
      flushPendingOpen();     // an unlock just happened, perhaps
    });
    const cleanupMsgNotif = addPersistentListener('new_message', (m: any) => {
      notifyMessage(m).catch(() => {});
      // VaultBeam auto-download (flag-gated; no-op when off / not a vaultbeam msg).
      if (m?.meta?.vaultbeam) import('../lib/vaultBeamIngest').then(v => v.onIncomingVaultbeamMessage(m)).catch(() => {});
    });

    // ── Notifee full-screen call events (foreground) ────────────────────
    const onNotifeeAnswerOrDecline = (action: string, data: any) => {
      if (data?.type !== 'call' || !data?.fromUid) return;
      cancelIncomingCall();
      endBgRing(false);
      if (action === 'decline') {
        setRingingPeer(null);
        dismissIncomingNotification();   // handled: the caller's cancel must not post "Missed call"
        addCallLog({
          chatId: String(data.chatId ?? ''), peerUid: String(data.fromUid), peerName: data.callerName || 'VaultChat user',
          kind: data.callType === 'video' ? 'video' : 'audio', direction: 'declined', at: Date.now(), durationSec: 0,
        }).catch(() => {});
        getSocket().then(s => s.emit('webrtc_end', { to: data.fromUid, chatId: data.chatId })).catch(() => {});
        return;
      }
      routeToIncoming({ chatId: data.chatId, peerUid: data.fromUid, peerName: data.callerName || 'VaultChat user', type: data.callType, offer: '' });
    };
    const notifeeFg = notifee.onForegroundEvent(({ type, detail }) => {
      // Scheduled-message trigger fired (#73) → send any due items.
      if (detail?.notification?.data?.type === 'scheduled_fire') { runDueScheduled(); return; }
      if (type !== EventType.ACTION_PRESS && type !== EventType.PRESS) return;
      if (detail?.notification?.data?.type === 'missed_call') { openWhenAllowed({ pathname: '/calls' }); return; }
      onNotifeeAnswerOrDecline(detail?.pressAction?.id === 'decline' ? 'decline' : 'answer', detail?.notification?.data);
    });

    // A tap on a native (FCM) notification: a message, a ring or its Answer
    // button, a missed call, or a Shop Book / channel notice.
    const onTapIntent = (ci: InitialCallIntent | null) => {
      if (!ci) return;
      if (ci.action === 'open_chat') openChat(ci.chatId);
      else if (ci.action === 'open_calls') openWhenAllowed({ pathname: '/calls' });
      else if (ci.action === 'open_push') openPush(ci.pushType);
      else if (ci.callId) {
        // The caller re-emits the offer over the socket; incoming-call captures it live.
        routeToIncoming({
          chatId: ci.callId, peerUid: ci.callerId || '', peerName: ci.callerName || 'VaultChat user',
          type: ci.isVideo ? 'video' : 'audio', offer: '', waiting: !!getActiveCall(),
        });
      }
    };

    // Answer / Decline pressed on the call notification while the app was alive
    // in the background: the background handler can only record the choice. It
    // was read once at launch and never again, so the app came forward with no
    // call screen and the caller kept ringing. Act on it — Decline at once (the
    // socket is live), Answer as soon as the app is in front.
    const actOnPendingCall = () => {
      const p = consumePendingCall();
      if (!p) return;
      if (p.action === 'open_calls') openWhenAllowed({ pathname: '/calls' });
      else onNotifeeAnswerOrDecline(p.action, p.data);
    };

    // App launched/woken BY a call notification → act on it once up.
    (async () => {
      try {
        const initial = await notifee.getInitialNotification();
        if (initial?.notification?.data?.type === 'call') {
          onNotifeeAnswerOrDecline(initial.pressAction?.id === 'decline' ? 'decline' : 'answer', initial.notification.data);
        } else if (initial?.notification?.data?.type === 'missed_call') openWhenAllowed({ pathname: '/calls' });
      } catch {}
      actOnPendingCall();   // chosen from a bg notification action

      // Launched by one of the native (FCM) notifications.
      onTapIntent(await getInitialCallIntent());

      // A decline tapped on the killed lock-screen notification → stop the caller's
      // ring. It has to say who it is for: without `to` the server drops it.
      const declined = await drainDeclinedCall();
      if (declined) getSocket().then(s => s.emit('webrtc_end', { to: declined.callerId, chatId: declined.chatId })).catch(() => {});
    })();

    // Expo notification tap / actions (heads-up call push fallback).
    const onCallNotification = (data: any, action: string) =>
      onNotifeeAnswerOrDecline(action === 'decline' ? 'decline' : 'answer', { ...data, type: 'call' });

    const offPendingCall = onPendingCall((p) => { if (p.action === 'decline' || AppState.currentState === 'active') actOnPendingCall(); });

    // A notification tapped while the app was already running. The tap
    // intent was only ever read once, at launch, so the app came forward on
    // whatever screen it was on. Read it again when the native side says a tap
    // arrived, and on every return to the foreground as a fallback.
    const readTapIntent = () => { getInitialCallIntent().then(onTapIntent).catch(() => {}); };
    const tapSub = Platform.OS === 'android' ? DeviceEventEmitter.addListener('vc_notification_tap', readTapIntent) : null;
    const pendingCallSub = AppState.addEventListener('change', (st) => {
      if (st !== 'active') return;
      actOnPendingCall();
      flushPendingOpen();
      if (Platform.OS === 'android') readTapIntent();
      // Opened some other way while a call rings as a notification only: hand it
      // to the ringing screen. The pause lets a tap on that notification, which
      // arrives a moment after this, be handled first.
      const ring = bgRing;
      if (ring) {
        setTimeout(() => {
          // Released, the caller's next ring (every 3 s) opens the screen.
          if (bgRing === ring && AppState.currentState === 'active') endBgRing(false);
        }, 1500);
      }
    });

    if (Platform.OS !== 'web') {
      cleanupListeners = attachTapHandler(
        (chatId) => openChat(chatId),
        onCallNotification,
        openPush,
      );
    }

    return () => {
      if (Platform.OS !== 'web') {
        ScreenCapture.allowScreenCaptureAsync().catch(() => {});
      }
      deferred.cancel();   // don't run deferred boot work after unmount
      cleanupListeners();
      cleanupCallListener();
      cleanupCallEnd();
      offPendingCall();
      pendingCallSub.remove();
      tapSub?.remove();
      if (bgRing) clearTimeout(bgRing.timer);
      cleanupRekey();
      cleanupMsgNotif();
      offSessionChange();
      notifeeFg();
    };
  }, [router]);

  // Scheduled messages (#73): fire due items on start + every foreground, and
  // re-arm OS triggers (some OEMs clear alarms on force-stop). Sends fail-soft
  // if not signed in yet and retry on the next sweep.
  useEffect(() => {
    if (!SCHEDULED_LOCAL) return;
    runDueScheduled();
    rearmAllTriggers();
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') runDueScheduled(); });
    return () => sub.remove();
  }, []);

  // Show spinner while security check runs
  // Prevents any screen flashing before check completes
  if (!securityChecked) {
    return (
      <GestureHandlerRootView style={styles.loading}>
        <StatusBar style="light" />
        <ActivityIndicator size="large" color={BRAND_ACCENT} />
      </GestureHandlerRootView>
    );
  }

  return (
    <ThemeProvider>
    <FontReadyContext.Provider value={fontsReady}>
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ThemedStatusBar />
      <ThemedStack>

        {/* Security — gesture disabled so user can't swipe back */}
        <Stack.Screen name="blocked" options={{ gestureEnabled: false }} />

        {/* Auth flow */}
        <Stack.Screen name="index" />
        <Stack.Screen name="security-questions" />
        <Stack.Screen name="facescan" />
        <Stack.Screen name="biometric-setup" />
        {/* Main app — 6-tab navigation */}
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="chat" />
        <Stack.Screen name="join/[code]" options={{ headerShown: false }} />
        <Stack.Screen name="videocall" />
        <Stack.Screen name="voicecall" />
        <Stack.Screen name="qr-contact" />
        <Stack.Screen name="add/[...segments]" options={{ headerShown: false }} />
        <Stack.Screen name="file-preview" />
        <Stack.Screen name="voice-transcribe" />
        <Stack.Screen name="group-chat" />
        <Stack.Screen name="lock" />
        <Stack.Screen name="media-viewer" />
        <Stack.Screen name="whiteboard" />
        <Stack.Screen name="bookmarks" />
        <Stack.Screen name="receipt-control" />
        <Stack.Screen name="voice-effects" />
        <Stack.Screen name="chat-themes" />
        <Stack.Screen name="chat-wallpaper" />
        <Stack.Screen name="chat-export" />
        <Stack.Screen name="in-chat-search" />
        <Stack.Screen name="message-reminder" />
        <Stack.Screen name="contact-info" />
        <Stack.Screen name="stickers" />
        <Stack.Screen name="create-poll" />
        <Stack.Screen name="schedule-message" />
        <Stack.Screen name="broadcast" />
        <Stack.Screen name="media-gallery" />
        <Stack.Screen name="invite-link" />
        <Stack.Screen name="trusted-contacts" />
        <Stack.Screen name="login-history" />
        <Stack.Screen name="decoy-chats" />
        <Stack.Screen name="decoy-chat" />
        <Stack.Screen name="hidden-chats" />
        <Stack.Screen name="camera" options={{ headerShown: false }} />
        {/* status, calls now in (tabs) */}
        <Stack.Screen name="vault" />
        <Stack.Screen name="vaultdrop" />
        {/* alerts, profile now in (tabs) */}

        {/* Features */}
        <Stack.Screen name="d2de-status" />
        <Stack.Screen name="contacts" />
        <Stack.Screen name="location-sharing" />
        <Stack.Screen name="vault-features" />
        <Stack.Screen name="dashboard" />
        <Stack.Screen name="settings" />
        <Stack.Screen name="story-viewer" />
        <Stack.Screen name="meeting-scheduler" />
        <Stack.Screen name="decentralized-id" />
        <Stack.Screen name="finance" options={{ headerShown: false }} />
        <Stack.Screen name="email-bridge" />
        <Stack.Screen name="creator-channels" />
        <Stack.Screen name="group-admin" />
        <Stack.Screen name="call-recording" />
        <Stack.Screen name="app-lock-chats" />
        <Stack.Screen name="privacy-dashboard" />
        <Stack.Screen name="storage-manager" />
        <Stack.Screen name="vaultbeam-settings" />
        <Stack.Screen name="chat-backup" />
        <Stack.Screen name="last-seen-privacy" />
        <Stack.Screen name="offline-mode" />
        <Stack.Screen name="image-editor" />
        <Stack.Screen name="emergency-sos" />
        <Stack.Screen name="network-test" />
        <Stack.Screen name="file-viewer" />
        <Stack.Screen name="video-player" />
        <Stack.Screen name="voice-speed" />
        <Stack.Screen name="slideshow" />
        <Stack.Screen name="group-calls" />
        <Stack.Screen name="group-info" />

        {/* Auth extras */}
        <Stack.Screen name="setup-complete" />
        <Stack.Screen name="face-verify-new-device" />

        {/* Security & Privacy */}
        <Stack.Screen name="ghost-mode" />
        <Stack.Screen name="aiguardian" />
        <Stack.Screen name="backup-pin" />
        <Stack.Screen name="duresspin" />
        <Stack.Screen name="permissions" />
        <Stack.Screen name="memoryshield" />

        {/* Social & Contacts */}
        <Stack.Screen name="contact" />
        <Stack.Screen name="communities" />
        <Stack.Screen name="sync-contact" />
        <Stack.Screen name="msgrequests" />
        <Stack.Screen name="create-group" />

        {/* Utility */}
        <Stack.Screen name="search" />
        <Stack.Screen name="scheduled" />
        <Stack.Screen name="perf-debug" />
        <Stack.Screen name="scanner" />
        <Stack.Screen name="docscanner" />
        <Stack.Screen name="notifications" />
        <Stack.Screen name="location" />
        <Stack.Screen name="filevault" />
        <Stack.Screen name="vaultid" />

        {/* Mini Apps destinations */}
        <Stack.Screen name="encrypted-notes" />
        <Stack.Screen name="current-location" />
      </ThemedStack>
      {/* App lock + session guard. Rendered AFTER the Stack so it sits above every
          screen, however that screen was reached (launch, notification, link). */}
      <AppLockGate />
    </GestureHandlerRootView>
    </FontReadyContext.Provider>
    </ThemeProvider>
  );
}

const styles = StyleSheet.create({
  loading: {
    flex: 1,
    backgroundColor: '#0A0A0F',
    justifyContent: 'center',
    alignItems: 'center',
  },
});

// Sentry.wrap forwards refs + injects a top-level error boundary that
// reports to Sentry before re-throwing. No-op when Sentry isn't init'd.
export default SENTRY_DSN ? Sentry.wrap(RootLayout) : RootLayout;
