// app/incoming-call.tsx — Day 6 incoming-call screen.
//
// Pushed by the root layout when a `call_incoming` socket event arrives.
// Shows caller info + Accept / Decline. On Accept, navigates to
// /videocall or /voicecall with isIncoming=true so the call screen
// answers the carried offer instead of creating a new one.

import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, BackHandler, StatusBar, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { CALL } from '../constants/callTheme';
import { getSocket } from '../lib/socket';
import { startRingtone, stopRingtone } from '../lib/sounds';
import { addCallLog } from '../lib/callLog';
import { holdActiveCall } from '../lib/callState';
import { releaseRing, setRingingPeer, setRingScreenAccept, setRingScreenPeer } from '../lib/ringTracker';
import { cancelIncomingCall } from '../lib/callNotification';
import { dismissIncomingNotification, quietIncomingNotification } from '../lib/CallService';
import { RING_TIMEOUT_MS } from '../lib/call/types';
import { useLeaveCallScreen } from '../lib/call/useLeaveCallScreen';
import { getHold } from '../lib/sessionLock';
import { callStage, offerTag } from '../lib/call/diag';
import { initialOf } from '../lib/format';

// Call chrome is always dark (independent of app theme).
const S = makeStyles();

// The caller gives up after RING_TIMEOUT_MS and says so. When that never arrives
// (their app died, the connection dropped) this screen rang for ever. A little
// longer than theirs, so an ordinary unanswered call still ends by their word.
const RING_SCREEN_MS = RING_TIMEOUT_MS + 10_000;

type Outcome = 'accepted' | 'declined' | 'ignored' | 'missed';

export default function IncomingCallScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { chatId, peerUid, peerName, type, offer, group, groupName, waiting, rangAt } = useLocalSearchParams<{
    chatId: string;
    peerUid: string;
    peerName: string;
    type:    'audio' | 'video';
    offer:   string;          // JSON-stringified RTCSessionDescription
    group?:  string;          // '1' for a mesh group call
    groupName?: string;
    waiting?: string;         // '1' when a call arrives while already on a call
    rangAt?: string;          // epoch ms this ring began, when the screen was reopened
  }>();
  const isGroup = group === '1';
  const isWaiting = waiting === '1';

  // Who is calling.
  //
  // peerName rides on the call signal, and it arrives EMPTY often enough that
  // an incoming call routinely announced itself as "crazzychat user" — the one
  // thing the screen exists to tell you. The signal is not the only source of
  // truth though: to be called at all we must already share a chat, so the name
  // is sitting in our own chat store. Look it up rather than depending on what
  // the caller happened to send.
  //
  // The param still wins when present — it is the freshest — and the lookup is
  // best-effort, so a failure just leaves the existing fallback in place.
  const [lookedUpName, setLookedUpName] = useState<string | null>(null);
  useEffect(() => {
    if (peerName || isGroup || !chatId) return;
    let cancelled = false;
    (async () => {
      try {
        const { getChat } = await import('../lib/chatService');
        const c = await getChat(String(chatId));
        const n = (c?.peerName ?? '').trim();
        if (!cancelled && n) setLookedUpName(n);
      } catch { /* keep the fallback */ }
    })();
    return () => { cancelled = true; };
  }, [chatId, peerName, isGroup]);

  /** Best name we have, in order of freshness. */
  const displayName = (peerName || lookedUpName || 'crazzychat user');
  const nameRef = useRef(displayName);
  nameRef.current = displayName;
  // What we hand to the NEXT screen. Never displayName: that may already be the
  // placeholder, and the call screen's own getChat lookup is guarded on the name
  // being blank — so passing the placeholder forward would disable the one
  // mechanism that could still resolve it. Blank travels; the placeholder does
  // not leave this screen.
  const routableName = (peerName || lookedUpName || '');

  // What became of this ring — decided ONCE, whoever decides first: Accept,
  // Decline, Back, the caller hanging up, or time running out.
  const outcomeRef = useRef<Outcome | null>(null);
  const [over, setOver] = useState(false);
  useLeaveCallScreen(over, 0);

  /** The ring ended without a call. False when it was already decided. */
  const close = useCallback((outcome: Exclude<Outcome, 'accepted'>): boolean => {
    if (outcomeRef.current) return false;
    outcomeRef.current = outcome;
    stopRingtone();
    dismissIncomingNotification();   // recorded here, so the caller's cancel push must not add "Missed call"
    // A group ring belongs to the chat, not to whoever started it (lib/callLog).
    const who = isGroup
      ? { chatId, peerUid: '', peerName: groupName || peerName || 'Group call', group: true }
      : { chatId, peerUid, peerName: nameRef.current };
    const entry = { ...who, kind: type === 'video' ? 'video' as const : 'audio' as const, at: Date.now(), durationSec: 0 };
    void (outcome === 'declined'
      ? addCallLog({ ...entry, direction: 'declined' })
      : addCallLog({ ...entry, direction: 'missed' }));
    setOver(true);
    return true;
  }, [chatId, peerUid, peerName, groupName, isGroup, type]);

  // Ring (looping ringtone + vibration, per the user's sound prefs)
  const startedRef = useRef(Number(rangAt) || Date.now());
  useEffect(() => {
    startRingtone();
    cancelIncomingCall();          // dismiss the OS full-screen call notification — in-app UI now owns the ring
    quietIncomingNotification();   // …and the native one, or both ring at once
    return () => {
      stopRingtone();
      cancelIncomingCall();
      const outcome = outcomeRef.current;
      // Accepted: the call screen has the ring now and releases it when it
      // closes. Letting go here opened a gap — the caller re-rings every 3 s
      // until the call connects — in which this screen came back over the call.
      if (outcome === 'accepted') return;
      releaseRing(peerUid, outcome === 'declined');
      // Closed with Back: the caller goes on ringing, and the next repeat must
      // not bring the screen back. Their hang-up clears it (app/_layout.tsx).
      if (outcome === 'ignored') setRingingPeer(peerUid);
      // Closed by something else — unlocking the app clears every screen above
      // the lock. A 1:1 caller rings again in a moment; a group ring is sent
      // once, so it has to bring itself back.
      if (!outcome && isGroup && Date.now() - startedRef.current < RING_SCREEN_MS) {
        setTimeout(() => {
          if (getHold() === '/onboard') return;   // closed by signing out
          setRingingPeer(peerUid);
          setRingScreenPeer(peerUid);
          router.push({ pathname: '/incoming-call' as any, params: {
            chatId, peerUid, peerName, type, offer: '', group: '1', groupName: groupName ?? '',
            waiting: waiting ?? '', rangAt: String(startedRef.current),
          } });
        }, 400);
      }
    };
  // One ring per mount: the params are fixed for the life of this screen.
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const t = setTimeout(() => close('missed'), Math.max(0, startedRef.current + RING_SCREEN_MS - Date.now()));
    return () => clearTimeout(t);
  }, [close]);

  // Back = not now: stop ringing here, leave the caller to it.
  useFocusEffect(useCallback(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { close('ignored'); return true; });
    return () => sub.remove();
  }, [close]));

  // ALWAYS track the caller's latest offer — this screen answers the FRESHEST
  // envelope, never the first one it happened to be opened with.
  //
  // This effect used to bail out with `if (offer) return`, on the reasoning that
  // a route param already carried the offer so there was nothing left to listen
  // for. That was the bug that made encrypted calls unrecoverable.
  //
  // The offer is SEALED with the caller's ratchet session. When that session is
  // stale the callee cannot open it, resets, and asks the caller to re-key — and
  // the caller's ring loop then re-seals and re-sends a NEW, openable envelope
  // every 3 s for the rest of the ring (lib/call/signal.ts ringAndOffer, whose
  // `reseal` hook exists for exactly this). But this screen had already pinned
  // the stale envelope, and app/_layout.tsx de-dupes repeat `call_incoming`
  // events by peer, so the fresh one reached nothing. Accept therefore answered
  // the same dead envelope the callee had just proven it could not open, on
  // every attempt, forever. Observed as four consecutive "openCallOffer failed —
  // aes/gcm: invalid ghash tag" while the re-key itself worked perfectly.
  //
  // The ring loop emits `webrtc_offer` alongside every `call_incoming`, so
  // listening here — with no early return — is all it takes to see the re-sealed
  // envelope. The push path (offer param empty) is unchanged: it was always the
  // path that worked, because it was the only one that reached this listener.
  const liveOfferRef = useRef(offer || '');
  // Accept-before-offer: how long to wait for the caller's sealed offer before
  // telling the user it did not come through. The caller re-emits every 3s for
  // up to 9 rings, so this covers several attempts without stranding anyone.
  const ACCEPT_OFFER_WAIT_MS = 12_000;
  const [waitingForOffer, setWaitingForOffer] = useState(false);
  const acceptWaitRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => () => { if (acceptWaitRef.current) clearInterval(acceptWaitRef.current); }, []);
  useEffect(() => {
    let off: (() => void) | null = null;
    let dead = false;
    (async () => {
      const s = await getSocket();
      const onOffer = (d: any) => {
        const from = d?.from ?? d?.fromUid;
        if (from !== peerUid || !d?.offer) return;
        const next = JSON.stringify(d.offer);
        // The ring loop re-sends the IDENTICAL wire until the session changes,
        // so only an actual re-seal is worth a line in the log.
        if (next === liveOfferRef.current) return;
        const had = liveOfferRef.current;
        liveOfferRef.current = next;
        if (had) callStage(offerTag(next), 'offer_resealed', `superseding ${offerTag(had)}`);
      };
      // `dead` check before attaching (2026-09-17): the cleanup below runs
      // synchronously, so unmounting while getSocket() was still in flight left
      // `off` null and attached the listener afterwards, with nothing able to
      // remove it. See the webrtc_end effect below for why that mattered.
      if (dead) return;
      s.on('webrtc_offer', onOffer);
      off = () => s.off('webrtc_offer', onOffer);
    })();
    return () => { dead = true; if (off) off(); };
  }, [peerUid]);

  // Listen for caller-side hangup before answer
  useEffect(() => {
    let off: (() => void) | null = null;
    let dead = false;
    (async () => {
      const s = await getSocket();
      const onEnd = (data: any) => {
        if (data?.from === peerUid || data?.fromUid === peerUid) close('missed');
      };
      // Nobody hangs up a GROUP call: it ends when the last person has left, and
      // the server says so to the chat. Unheard, this screen went on ringing for
      // a call that no longer existed.
      const onSessionEnd = (data: any) => {
        if (isGroup && String(data?.chatId ?? '') === String(chatId)) close('missed');
      };
      // Same `dead` guard as the offer effect. This one is the reason it
      // matters: the leaked handler calls router.back(), so a hangup arriving
      // after this screen had gone POPPED WHATEVER SCREEN THE USER WAS ON.
      if (dead) return;
      s.on('webrtc_end', onEnd);
      s.on('call_session_ended', onSessionEnd);
      off = () => { s.off('webrtc_end', onEnd); s.off('call_session_ended', onSessionEnd); };
    })().catch(() => {});
    return () => { dead = true; if (off) off(); };
  }, [peerUid, chatId, isGroup, close]);

  const accept = () => {
    if (outcomeRef.current) return;
    outcomeRef.current = 'accepted';
    stopRingtone();
    dismissIncomingNotification();
    if (isWaiting) holdActiveCall();   // put the call we're on now on hold
    if (isGroup) {
      router.replace({ pathname: '/group-call-active' as any, params: { chatId, video: type === 'video' ? '1' : '0', name: groupName || peerName } });
      return;
    }
    const route = type === 'video' ? '/videocall' : '/voicecall';
    // The LIVE offer wins over the route param. They are the same envelope until
    // the caller re-seals, and after a re-seal the param is the one the callee
    // has already proven it cannot open — see the listener above.
    const answering = liveOfferRef.current || offer;

    // ANSWER IMMEDIATELY, offer or no offer.
    //
    // This used to block until the caller's sealed envelope arrived, showing a
    // "Connecting…" state and, when the answer came from a notification (which
    // carries no envelope), a second screen on top of the ring — reported on
    // device as "another overlay after accepting". The envelope carried the SDP
    // and later the media key, so waiting was genuinely required.
    //
    // It carries neither now. One live call per chat is a database constraint,
    // so the call screen joins the caller's room from the chat id alone, and an
    // answer that beats the ring is simply an answer.
    callStage(offerTag(answering), 'accepted', type === 'video' ? 'video' : 'audio');
    router.replace({
      pathname: route as any,
      params: { chatId, peerUid, peerName: routableName, isIncoming: 'true', initialOffer: answering },
    });
  };

  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  useEffect(() => {
    setRingScreenAccept(peerUid, () => acceptRef.current());
    return () => setRingScreenAccept(peerUid, null);
  }, [peerUid]);

  const decline = async () => {
    if (!close('declined')) return;   // logs direction: 'declined'
    // The screen is already closing: while the socket was reconnecting it used
    // to stay up, silent and with both buttons dead, until that finished.
    try {
      const s = await getSocket();
      s.emit('webrtc_end', { to: peerUid, chatId });
    } catch {}
  };

  const initial = initialOf(displayName);

  return (
    <View style={S.screen}>
      <StatusBar barStyle="light-content" />

      <View style={S.body}>
        <Text style={S.label}>{isWaiting ? 'On another call' : type === 'video' ? 'Incoming video call' : 'Incoming voice call'}</Text>
        <View style={S.avatar}><Text style={S.avatarTxt}>{initial}</Text></View>
        <Text numberOfLines={1} style={S.name}>{displayName}</Text>
        {isWaiting && <Text style={S.label}>{type === 'video' ? 'Video call' : 'Voice call'} waiting…</Text>}
      </View>

      <View style={[S.controls, { paddingBottom: insets.bottom + 32 }]}>
        <TouchableOpacity style={[S.btn, S.btnDecline]} onPress={decline} activeOpacity={0.85}>
          <Ionicons name="call" size={28} color="#fff" style={{ transform: [{ rotate: '135deg' }] }} />
          <Text style={S.btnLabel}>Decline</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[S.btn, S.btnAccept, waitingForOffer && { opacity: 0.6 }]}
          onPress={accept}
          disabled={waitingForOffer}
          activeOpacity={0.85}
        >
          <Ionicons name={type === 'video' ? 'videocam' : 'call'} size={28} color="#fff" />
          {/* Says what is actually happening while we wait for the caller's
              offer, rather than looking like a dead button. "End", not "Hold":
              the engine runs one call at a time, so accepting hangs up the
              first (bootstrap in lib/call/engine.ts). */}
          <Text style={S.btnLabel}>{waitingForOffer ? 'Connecting…' : isWaiting ? 'End & accept' : 'Accept'}</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function makeStyles() { return StyleSheet.create({
  screen:    { flex: 1, backgroundColor: CALL.bg },
  body:      { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 14 },
  label:     { color: CALL.textDim, fontSize: 14, letterSpacing: 1.5, textTransform: 'uppercase' },
  avatar:    { width: 160, height: 160, borderRadius: 80, backgroundColor: CALL.active, alignItems: 'center', justifyContent: 'center', marginTop: 12, shadowColor: CALL.active, shadowOpacity: 0.6, shadowRadius: 30 },
  avatarTxt: { color: '#fff', fontSize: 64, fontWeight: '800' },
  name:      { color: CALL.text, fontSize: 26, fontWeight: '700' },

  controls:  { flexDirection: 'row', justifyContent: 'space-around', paddingHorizontal: 32 },
  btn:       { width: 110, alignItems: 'center', justifyContent: 'center', paddingVertical: 18, borderRadius: 24, gap: 6 },
  btnAccept: { backgroundColor: CALL.active },
  btnDecline:{ backgroundColor: CALL.danger },
  btnIcon:   { fontSize: 28 },
  btnLabel:  { color: '#fff', fontSize: 13, fontWeight: '700' },
}); }
