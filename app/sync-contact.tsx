// app/sync-contact.tsx — Mutual-consent contact sync (Postgres-backed).
//
// One person generates a 6-digit code (5-min, single-use); the other enters
// it. What that does, exactly: the person who ENTERS the code is given the code
// owner's name, email and phone number and can open a direct chat. The code
// owner is only told that the code was used — not by whom — and nothing is
// stored as a "contact" on either side. The copy below says that and no more.
// The server keeps the expiry and does not send it, so the countdown is this
// device's own estimate; the 410 from the status poll is what really ends it.
// Backed by /contacts/sync/{create,:code,verify}. No Firebase.

import React, { useState, useEffect, useRef , useMemo} from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, TextInput, Alert,
  ScrollView, Share, Platform, ActivityIndicator,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import KeyboardAvoid from '../components/ui/KeyboardAvoid';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { copyAndAutoClear } from '../lib/clipboardSafe';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { friendlyError } from '../lib/friendlyError';
import {
  createSyncCode, getSyncStatus, verifySyncCode, createDirectChat,
  type SyncInitiator,
} from '../lib/chatService';

type Tab = 'my-code' | 'enter-code';
type Phase = 'idle' | 'generating' | 'waiting' | 'verifying' | 'done' | 'error';
const CODE_TTL_MS = 5 * 60 * 1000;   // what the server gives a new code

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function SyncContactScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<Tab>('my-code');
  const [phase, setPhase] = useState<Phase>('idle');
  const [myCode, setMyCode] = useState('');
  const [enterCode, setEnterCode] = useState('');
  const [timeLeft, setTimeLeft] = useState(0);
  const [synced, setSynced] = useState<SyncInitiator | null>(null);
  const [errMsg, setErrMsg] = useState('');
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Countdown, measured against the clock: counting ticks ran slow whenever the
  // app was in the background and then showed more time than the code had left.
  const deadline = useRef(0);
  useEffect(() => {
    if (phase !== 'waiting') return;
    const tick = () => {
      const left = Math.max(0, Math.ceil((deadline.current - Date.now()) / 1000));
      setTimeLeft(left);
      if (left <= 0) { setPhase('idle'); setMyCode(''); }
    };
    tick();
    const t = setInterval(tick, 1000);
    return () => clearInterval(t);
  }, [phase]);

  // Poll for the other party's consent
  useEffect(() => {
    if (phase !== 'waiting' || !myCode) return;
    pollRef.current = setInterval(async () => {
      try {
        const { verified } = await getSyncStatus(myCode);
        if (verified) {
          if (pollRef.current) clearInterval(pollRef.current);
          setPhase('done');
          // The server says only that the code was used, not who used it.
          setSynced({ userId: '', displayName: null, email: null, phoneNumber: null });
        }
      } catch (e: any) {
        // Only 404/410 mean the code is gone/expired. Anything else (offline,
        // timeout, 5xx) says nothing about the code, which is still valid on
        // the server — keep showing it and try again on the next tick.
        if (e?.status !== 404 && e?.status !== 410) return;
        if (pollRef.current) clearInterval(pollRef.current);
        setPhase('idle'); setMyCode('');
      }
    }, 3000);
    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [phase, myCode]);

  const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

  const generateCode = async () => {
    setPhase('generating');
    try {
      const { code } = await createSyncCode();
      deadline.current = Date.now() + CODE_TTL_MS;
      setMyCode(code); setTimeLeft(CODE_TTL_MS / 1000); setPhase('waiting');
    } catch (e: any) { setErrMsg(friendlyError(e, "Couldn't generate a code. Please try again.")); setPhase('error'); }
  };

  const verify = async () => {
    if (enterCode.length !== 6) { Alert.alert('Invalid', 'Enter a 6-digit code'); return; }
    setPhase('verifying');
    try {
      const { initiator } = await verifySyncCode(enterCode);
      setSynced(initiator); setPhase('done');
    } catch (e: any) { setErrMsg(friendlyError(e, "Couldn't verify that code. Please try again.")); setPhase('error'); }
  };

  const copyCode = async () => {
    try {
      await copyAndAutoClear(myCode);
      Alert.alert('Copied', 'Code copied. It is cleared from the clipboard after 30 seconds.');
    } catch { Alert.alert('Could not copy', 'Please type the code instead.'); }
  };
  const shareCode = () => {
    Share.share({ message: `My VaultChat Sync Code: ${myCode} (expires 5 minutes after it was created)` }).catch(() => {});
  };

  const reset = () => {
    setPhase('idle'); setMyCode(''); setEnterCode(''); setSynced(null); setErrMsg('');
    if (pollRef.current) clearInterval(pollRef.current);
  };

  const messageContact = async () => {
    if (!synced?.userId) { router.back(); return; }
    try {
      const { id } = await createDirectChat({ userId: synced.userId });
      router.replace({ pathname: '/chat', params: { id, peerName: synced.displayName ?? '' } } as any);
    } catch (e: any) { Alert.alert('Error', friendlyError(e, 'Could not start the chat.')); }
  };

  // Done screen
  if (phase === 'done' && synced) {
    // No userId = this device showed the code; the server did not say who used it.
    const mine = !synced.userId;
    return (
      <View style={[s.root, { paddingTop: insets.top, paddingBottom: insets.bottom }]}>
        <View style={{ flex: 1, padding: 24, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ fontSize: 56, marginBottom: 16 }}>✅</Text>
          <Text style={[s.heading, { color: colors.purple, textAlign: 'center', marginBottom: 8 }]}>{mine ? 'Your code was used' : 'Contact found'}</Text>
          <Text style={[s.sub, { textAlign: 'center', marginBottom: 24 }]}>
            {mine
              ? 'The person who entered it can now see your name, email and phone number, and can start a chat with you. Their chat appears in your Chats list when they message you.'
              : 'You can now message this person. They were told their code was used, not who used it.'}
          </Text>

          {!mine && (
          <View style={[s.card, { width: '100%', marginBottom: 20 }]}>
            <Text style={[s.label, { marginBottom: 10 }]}>CONTACT</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <View style={s.avatar}><Text style={{ fontSize: 22 }}>👤</Text></View>
              <View style={{ flex: 1 }}>
                <Text style={s.heading}>{synced.displayName || 'Contact'}</Text>
                {!!synced.email && <Text style={s.sub}>{synced.email}</Text>}
                {!!synced.phoneNumber && <Text style={s.sub}>{synced.phoneNumber}</Text>}
              </View>
            </View>
          </View>
          )}

          {!!synced.userId && (
            <TouchableOpacity style={[s.btn, { backgroundColor: colors.primary, width: '100%', marginBottom: 10 }]} onPress={messageContact}>
              <Text style={[s.btnTxt, { color: '#FFFFFF' }]}>Message</Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={[s.btn, { backgroundColor: colors.purple, width: '100%', marginBottom: 10 }]} onPress={() => router.back()}>
            <Text style={s.btnTxt}>Done</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.btn, { backgroundColor: colors.surface, width: '100%' }]} onPress={reset}>
            <Text style={[s.btnTxt, { color: colors.textDim }]}>Sync Another</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  return (
    <KeyboardAvoid style={s.root}>
      <ScrollView contentContainerStyle={{ padding: 20, paddingTop: 20 + insets.top, paddingBottom: 20 + insets.bottom }} keyboardShouldPersistTaps="handled">
        <TouchableOpacity onPress={() => router.back()} style={{ flexDirection: 'row', alignItems: 'center', gap: 4, marginBottom: 16 }}>
          <Ionicons name="arrow-back" size={18} color={colors.purple} />
          <Text style={{ color: colors.purple, fontSize: 15 }}>Back</Text>
        </TouchableOpacity>

        <Text style={s.label}>SYNC CONTACT</Text>
        <Text style={s.heading}>Add Contact Securely</Text>
        <Text style={[s.sub, { marginBottom: 24 }]}>One person generates a code, the other enters it. Only give your code to someone you want to hear from.</Text>

        <View style={[s.card, { marginBottom: 20, borderColor: 'rgba(139,92,246,0.2)' }]}>
          {[
            ['1', 'Person A taps "Show My Code" and shares the 6-digit code'],
            ['2', 'Person B taps "Enter Their Code" and types it in'],
            ['3', 'Person B sees Person A’s name, email and phone number and can start a chat'],
          ].map(([n, text]) => (
            <View key={n} style={{ flexDirection: 'row', gap: 10, marginBottom: 8 }}>
              <Text style={s.stepNum}>{n}</Text>
              <Text style={[s.sub, { flex: 1 }]}>{text}</Text>
            </View>
          ))}
        </View>

        <View style={s.tabRow}>
          <TouchableOpacity style={[s.tabBtn, tab === 'my-code' && s.tabActive]} onPress={() => { setTab('my-code'); reset(); }}>
            <Text style={[s.tabTxt, { color: tab === 'my-code' ? colors.purple : colors.textDim }]}>Show My Code</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[s.tabBtn, tab === 'enter-code' && s.tabActive]} onPress={() => { setTab('enter-code'); reset(); }}>
            <Text style={[s.tabTxt, { color: tab === 'enter-code' ? colors.purple : colors.textDim }]}>Enter Their Code</Text>
          </TouchableOpacity>
        </View>

        {tab === 'my-code' && (
          <View style={s.card}>
            {phase === 'idle' && (
              <>
                <Text style={[s.sub, { marginBottom: 16, textAlign: 'center' }]}>Generate a 6-digit code valid for <Text style={{ color: colors.purple }}>5 minutes</Text>. Whoever enters it will see your name, email and phone number.</Text>
                <TouchableOpacity style={[s.btn, { backgroundColor: colors.purple }]} onPress={generateCode}><Text style={s.btnTxt}>Generate My Code</Text></TouchableOpacity>
              </>
            )}
            {phase === 'generating' && <View style={{ alignItems: 'center', padding: 20 }}><ActivityIndicator color={colors.purple} size="large" /><Text style={[s.sub, { marginTop: 12 }]}>Generating secure code…</Text></View>}
            {phase === 'error' && tab === 'my-code' && (
              <>
                <Text style={[s.sub, { color: colors.danger, textAlign: 'center', marginBottom: 12 }]}>{errMsg}</Text>
                <TouchableOpacity style={[s.btn, { backgroundColor: colors.purple }]} onPress={generateCode}><Text style={s.btnTxt}>Try Again</Text></TouchableOpacity>
              </>
            )}
            {phase === 'waiting' && myCode.length > 0 && (
              <>
                <Text style={[s.label, { textAlign: 'center', marginBottom: 12 }]}>YOUR CODE — SHARE IT</Text>
                <View style={s.codeBox}><Text style={s.codeText}>{myCode.slice(0, 3)}  {myCode.slice(3)}</Text></View>
                <Text style={[s.sub, { textAlign: 'center', marginBottom: 16 }]}>Expires in about <Text style={{ color: colors.purple, fontWeight: '700' }}>{fmt(timeLeft)}</Text></Text>
                <View style={{ flexDirection: 'row', gap: 10, marginBottom: 14 }}>
                  <TouchableOpacity style={s.smallBtn} onPress={copyCode}><Text style={s.smallBtnTxt}>Copy</Text></TouchableOpacity>
                  <TouchableOpacity style={s.smallBtn} onPress={shareCode}><Text style={s.smallBtnTxt}>Share</Text></TouchableOpacity>
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <ActivityIndicator color={colors.purple} size="small" />
                  <Text style={[s.sub, { flex: 1 }]}>Waiting for the other person to enter this code…</Text>
                </View>
              </>
            )}
          </View>
        )}

        {tab === 'enter-code' && (
          <View style={s.card}>
            {(phase === 'idle' || phase === 'error') && (
              <>
                <Text style={[s.sub, { marginBottom: 16 }]}>Ask the other person to generate their code, then type it here.</Text>
                <TextInput
                  style={[s.codeInput, { borderColor: enterCode.length === 6 ? colors.purple : colors.border }]}
                  value={enterCode}
                  onChangeText={t => setEnterCode(t.replace(/\D/g, '').slice(0, 6))}
                  placeholder="------"
                  placeholderTextColor={colors.textFaint}
                  keyboardType="number-pad"
                  maxLength={6}
                  textAlign="center"
                />
                <View style={s.dotRow}>
                  {Array.from({ length: 6 }).map((_, i) => (
                    <View key={i} style={[s.dotIndicator, { backgroundColor: i < enterCode.length ? colors.purple : colors.border }]} />
                  ))}
                </View>
                {phase === 'error' && <Text style={[s.sub, { color: colors.danger, textAlign: 'center', marginBottom: 12 }]}>{errMsg}</Text>}
                <TouchableOpacity
                  style={[s.btn, { backgroundColor: enterCode.length === 6 ? colors.purple : colors.surface }]}
                  onPress={verify}
                  disabled={enterCode.length !== 6}
                >
                  <Text style={[s.btnTxt, { color: enterCode.length === 6 ? '#fff' : colors.textDim }]}>Verify & Sync Contact</Text>
                </TouchableOpacity>
              </>
            )}
            {phase === 'verifying' && <View style={{ alignItems: 'center', padding: 20 }}><ActivityIndicator color={colors.purple} size="large" /><Text style={[s.sub, { marginTop: 12 }]}>Verifying code…</Text></View>}
          </View>
        )}

        <View style={[s.card, { marginTop: 8, borderColor: colors.separator }]}>
          <Text style={[s.sub, { lineHeight: 20 }]}>
            <Text style={{ color: colors.textDim, fontWeight: '700' }}>How it works:</Text> A code expires 5 minutes after it is created and works once. It cannot be cancelled early, so only show it to the person you mean to add.
          </Text>
        </View>
      </ScrollView>
    </KeyboardAvoid>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  heading: { fontSize: 20, fontWeight: '900', color: c.text, marginBottom: 4 },
  sub: { fontSize: 12, color: c.textDim, lineHeight: 18 },
  label: { fontSize: 9, fontWeight: '700', color: c.textFaint, letterSpacing: 2, marginBottom: 4 },
  card: { backgroundColor: c.card, borderRadius: 16, padding: 16, borderWidth: 1, borderColor: c.border, marginBottom: 12 },
  avatar: { width: 48, height: 48, borderRadius: 24, backgroundColor: 'rgba(139,92,246,0.13)', alignItems: 'center', justifyContent: 'center' },
  stepNum: { width: 20, height: 20, borderRadius: 10, backgroundColor: 'rgba(139,92,246,0.2)', color: c.purple, textAlign: 'center', fontSize: 12, fontWeight: '800', overflow: 'hidden' },
  tabRow: { flexDirection: 'row', gap: 8, marginBottom: 16 },
  tabBtn: { flex: 1, padding: 11, borderRadius: 12, alignItems: 'center', backgroundColor: c.surface, borderWidth: 1, borderColor: c.border },
  tabActive: { backgroundColor: 'rgba(139,92,246,0.13)', borderColor: 'rgba(139,92,246,0.4)' },
  tabTxt: { fontSize: 12, fontWeight: '700' },
  btn: { borderRadius: 14, padding: 14, alignItems: 'center', marginBottom: 8 },
  btnTxt: { fontSize: 14, fontWeight: '800', color: '#fff' },
  smallBtn: { flex: 1, padding: 10, borderRadius: 10, alignItems: 'center', backgroundColor: c.surface, borderWidth: 1, borderColor: 'rgba(139,92,246,0.3)' },
  smallBtnTxt: { fontSize: 12, fontWeight: '700', color: c.purple },
  codeBox: { backgroundColor: 'rgba(139,92,246,0.08)', borderRadius: 16, borderWidth: 1.5, borderColor: 'rgba(139,92,246,0.35)', padding: 20, alignItems: 'center', marginBottom: 12 },
  codeText: { fontSize: 38, fontWeight: '900', letterSpacing: 14, color: c.purple, fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace' },
  codeInput: { backgroundColor: c.surface, borderRadius: 14, borderWidth: 1.5, color: c.text, fontSize: 32, fontWeight: '900', padding: 16, letterSpacing: 12, fontFamily: Platform.OS === 'ios' ? 'Courier New' : 'monospace', marginBottom: 12 },
  dotRow: { flexDirection: 'row', justifyContent: 'center', gap: 8, marginBottom: 16 },
  dotIndicator: { width: 10, height: 10, borderRadius: 5 },
});
