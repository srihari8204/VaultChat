// app/incoming-call.tsx — Day 6 incoming-call screen.
//
// Pushed by the root layout when a `call_incoming` socket event arrives.
// Shows caller info + Accept / Decline. On Accept, navigates to
// /videocall or /voicecall with isIncoming=true so the call screen
// answers the carried offer instead of creating a new one.

import { dismissIncomingNotification, setInAppRinging, setRingOverLockScreen } from '../lib/CallService';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, StatusBar, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { CALL } from '../constants/callTheme';
import { getSocket } from '../lib/socket';
import { startRingtone, stopRingtone } from '../lib/sounds';
import { addCallLog } from '../lib/callLog';
import { getActiveCall, holdActiveCall } from '../lib/callState';
import { getRingingPeer, setRingingPeer } from '../lib/ringTracker';
import { cancelIncomingCall } from '../lib/callNotification';

// Call chrome is always dark (independent of app theme).
const S = makeStyles();

// The caller rings for about 45 s and then says so. If that never arrives (their
// app died, the connection dropped) this screen would ring for ever.
const RING_TIMEOUT_MS = 50000;

export default function IncomingCallScreen() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { chatId, peerUid, peerName, type, offer, group, groupName, waiting } = useLocalSearchParams<{
    chatId: string;
    peerUid: string;
    peerName: string;
    type:    'audio' | 'video';
    offer:   string;          // JSON-stringified RTCSessionDescription
    group?:  string;          // '1' for a mesh group call
    groupName?: string;
    waiting?: string;         // '1' when a call arrives while already on a call
  }>();
  const isGroup = group === '1';
  const isWaiting = waiting === '1';

  // Ring (looping ringtone + vibration, per the user's sound prefs)
  useEffect(() => {
    startRingtone();
    cancelIncomingCall();   // dismiss the OS full-screen call notification — in-app UI now owns the ring
    setRingOverLockScreen(true);
    setInAppRinging(true);  // …and the native push ring, which otherwise rings on top of this screen
    // Clear the ring-tracker when this screen goes away (so a fresh call from
    // the same person isn't de-duped away) — unless it has moved on to another
    // caller, whose ring is not ours to release.
    return () => {
      stopRingtone();
      if (getRingingPeer() === peerUid) setRingingPeer(null);
      cancelIncomingCall();
      setRingOverLockScreen(false);
      setInAppRinging(false);
    };
  }, [peerUid]);

  // Leave this screen, once. back() closes whatever is on top; when the ring
  // ends by itself (caller gave up, timeout) another screen may be in front —
  // a second call ringing in — so wait until this one is.
  const focusedRef = useRef(true);
  const leavePendingRef = useRef(false);
  const leftRef = useRef(false);
  const leave = useCallback(() => {
    if (leftRef.current) return;
    if (!focusedRef.current) { leavePendingRef.current = true; return; }
    leftRef.current = true;
    setRingOverLockScreen(false);   // before the screen underneath comes into view
    router.back();
  }, [router]);
  useFocusEffect(useCallback(() => {
    focusedRef.current = true;
    if (leavePendingRef.current) { leavePendingRef.current = false; leave(); }
    return () => { focusedRef.current = false; };
  }, [leave]));

  // A group ring has no single peer: it belongs to the chat (see lib/callLog).
  const logAs = useCallback((direction: 'missed' | 'declined') => {
    addCallLog({
      chatId, peerUid: isGroup ? '' : peerUid, peerName: (isGroup ? groupName || peerName : peerName) || 'VaultChat user',
      kind: type === 'video' ? 'video' : 'audio', direction, at: Date.now(), durationSec: 0,
      ...(isGroup ? { group: true } : null),
    }).catch(() => {});
  }, [chatId, peerUid, peerName, groupName, isGroup, type]);

  // If opened from a push (offer empty), capture the WebRTC offer the caller
  // re-sends every few seconds, so Accept can still answer the original call.
  const liveOfferRef = useRef(offer || '');
  useEffect(() => {
    if (offer) return;
    let gone = false;
    let off: (() => void) | null = null;
    (async () => {
      const s = await getSocket();
      if (gone) return;   // never attach after the screen has closed
      const onOffer = (d: any) => {
        const from = d?.from ?? d?.fromUid;
        if (from === peerUid && d?.offer) liveOfferRef.current = JSON.stringify(d.offer);
      };
      s.on('webrtc_offer', onOffer);
      off = () => s.off('webrtc_offer', onOffer);
    })().catch(() => {});
    return () => { gone = true; if (off) off(); };
  }, [offer, peerUid]);

  // The ring ends without the user choosing: the caller hung up, or nothing was
  // heard from them for longer than they ring.
  const decidedRef = useRef(false);
  useEffect(() => {
    let gone = false;
    let off: (() => void) | null = null;
    const missed = () => {
      if (decidedRef.current) return;
      decidedRef.current = true;
      stopRingtone();
      logAs('missed');
      leave();
    };
    (async () => {
      const s = await getSocket();
      if (gone) return;   // a late listener would close whatever screen is open then
      const onEnd = (data: any) => {
        if (data?.from === peerUid || data?.fromUid === peerUid) missed();
      };
      s.on('webrtc_end', onEnd);
      off = () => s.off('webrtc_end', onEnd);
    })().catch(() => {});
    const timeout = setTimeout(missed, RING_TIMEOUT_MS);
    return () => { gone = true; clearTimeout(timeout); if (off) off(); };
  }, [peerUid, leave, logAs]);

  const [answering, setAnswering] = useState(false);
  const answeringRef = useRef(false);
  const accept = async () => {
    if (decidedRef.current || answeringRef.current) return;
    stopRingtone();
    if (isGroup) {
      decidedRef.current = true;
      // Rung for the group call this phone is already in: go back to it rather
      // than joining the same call a second time.
      const cur = getActiveCall();
      if (cur && !cur.peerUid && cur.chatId === chatId) { leave(); return; }
      if (isWaiting) holdActiveCall();
      setRingOverLockScreen(false, true);
      router.replace({ pathname: '/group-call-active' as any, params: { chatId, video: type === 'video' ? '1' : '0', name: groupName || peerName } });
      return;
    }
    // Opened from a notification, the offer may not have arrived yet (the caller
    // re-sends it every 3 s). Answering without it made this phone place a call
    // of its own back to the caller, and neither side connected — so wait for it.
    let wire = offer || liveOfferRef.current;
    if (!wire) {
      answeringRef.current = true;
      setAnswering(true);
      const until = Date.now() + 10000;
      while (!wire && Date.now() < until && !decidedRef.current) {
        await new Promise(r => setTimeout(r, 250));
        wire = liveOfferRef.current;
      }
      answeringRef.current = false;
      setAnswering(false);
      if (decidedRef.current) return;            // caller hung up while we waited
      if (!wire) {
        decidedRef.current = true;
        logAs('missed');
        Alert.alert('Call ended', 'The call could not be connected. The caller may have hung up.');
        leave();
        return;
      }
    }
    decidedRef.current = true;
    if (isWaiting) holdActiveCall();   // put the call we're on now on hold
    setRingOverLockScreen(false, true);
    const route = type === 'video' ? '/videocall' : '/voicecall';
    router.replace({
      pathname: route as any,
      params: { chatId, peerUid, peerName, isIncoming: 'true', initialOffer: wire },
    });
  };

  const decline = () => {
    if (decidedRef.current) return;   // a second tap closed a second screen
    decidedRef.current = true;
    stopRingtone();
    dismissIncomingNotification();   // handled: the caller's cancel must not post "Missed call"
    logAs('declined');
    // Not awaited: while the socket is reconnecting the screen stayed up, silent
    // and with both buttons dead, until the connection came back or timed out.
    getSocket().then(s => s.emit('webrtc_end', { to: peerUid, chatId })).catch(() => {});
    leave();
  };

  const initial = (peerName?.trim()[0] ?? '?').toUpperCase();

  return (
    <View style={S.screen}>
      <StatusBar barStyle="light-content" />

      <View style={S.body}>
        <Text style={S.label}>{answering ? 'Connecting…' : isWaiting ? 'On another call' : type === 'video' ? 'Incoming video call' : 'Incoming voice call'}</Text>
        <View style={S.avatar}><Text style={S.avatarTxt}>{initial}</Text></View>
        <Text style={S.name}>{peerName || 'VaultChat user'}</Text>
        {isWaiting && <Text style={S.label}>{type === 'video' ? 'Video call' : 'Voice call'} waiting…</Text>}
      </View>

      <View style={[S.controls, { paddingBottom: insets.bottom + 32 }]}>
        <TouchableOpacity style={[S.btn, S.btnDecline]} onPress={decline} activeOpacity={0.85}>
          <Ionicons name="call" size={28} color="#fff" style={{ transform: [{ rotate: '135deg' }] }} />
          <Text style={S.btnLabel}>Decline</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[S.btn, S.btnAccept]} onPress={accept} activeOpacity={0.85}>
          <Ionicons name={type === 'video' ? 'videocam' : 'call'} size={28} color="#fff" />
          <Text style={S.btnLabel}>{isWaiting ? 'Hold & accept' : 'Accept'}</Text>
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
