// app/mpin-recover.tsx — Forgot MPIN. Phase 1: answer your security questions
// (≥3 must match) → recovery ticket. Phase 2: set + confirm a new 6-digit MPIN
// (weak rejected) → logged in → Chats.

import { Ionicons } from '@expo/vector-icons';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, Animated,
  ScrollView, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { questionLabel } from '../constants/securityQuestionPool';
import { MpinInput } from '../components/auth/MpinInput';
import {
  getRecoveryQuestions, verifyRecoveryAnswers, recoverMpin, onboarding, onboardingError,
} from '../lib/onboarding';
import { confirmAccountTakeover, wouldEraseOtherAccount } from '../lib/accountData';
import { unlockWithPin } from '../services/security/duressVault';

import KeyboardAvoid from '../components/ui/KeyboardAvoid';
export default function MpinRecover() {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const { userId } = useLocalSearchParams<{ userId: string }>();

  const [phase, setPhase] = useState<'loading' | 'failed' | 'answer' | 'setmpin'>('loading');
  // Why the questions could not be shown, and whether trying again can help.
  const [failure, setFailure] = useState<{ text: string; retry: boolean } | null>(null);
  const [questions, setQuestions] = useState<string[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [ticket, setTicket] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // set-mpin phase
  const [mpinPhase, setMpinPhase] = useState<'set' | 'confirm'>('set');
  const [first, setFirst] = useState('');
  const [confirm, setConfirm] = useState('');
  const shake = useRef(new Animated.Value(0)).current;
  const doShake = () => {
    shake.setValue(0);
    Animated.sequence([12, -12, 8, -8, 0].map(t => Animated.timing(shake, { toValue: t, duration: 55, useNativeDriver: true }))).start();
  };

  const leave = () => { if (router.canGoBack()) router.back(); else router.replace('/onboard' as any); };

  // Each outcome ends in a state the user can act on. This used to alert and
  // call router.back(), which with nothing to go back to — or no account id at
  // all — left the spinner turning for ever.
  const load = useCallback(async () => {
    if (!userId) {
      setFailure({ text: 'We don’t know which account to reset. Go back and enter your mobile number and email again.', retry: false });
      setPhase('failed');
      return;
    }
    setPhase('loading'); setFailure(null);
    try {
      const qs = await getRecoveryQuestions(userId);
      if (!qs.length) {
        setFailure({ text: 'This account has no security questions, so its MPIN can’t be reset here.', retry: false });
        setPhase('failed');
        return;
      }
      setQuestions(qs); setPhase('answer');
    } catch (e: any) {
      setFailure({ text: onboardingError(e, 'Couldn’t load your security questions.'), retry: true });
      setPhase('failed');
    }
  }, [userId]);

  useEffect(() => { load(); }, [load]);

  const filled = questions.filter(q => (answers[q] ?? '').trim().length >= 2).length;

  const verify = async () => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const payload = questions
        .filter(q => (answers[q] ?? '').trim())
        .map(q => ({ questionCode: q, answer: answers[q] }));
      const t = await verifyRecoveryAnswers(userId, payload);
      setTicket(t); setPhase('setmpin');
    } catch (e: any) {
      setError(onboardingError(e, 'Answers don’t match'));
    } finally { setBusy(false); }
  };

  // Same rule as the server (authIsWeakMpin in routes/auth.go) and onboard-mpin.
  const isWeak = (m: string) => !/^\d{6}$/.test(m) || /^(\d)\1{5}$/.test(m) || '0123456789'.includes(m) || '9876543210'.includes(m) || ['123456', '654321', '123123', '121212', '112233', '098765', '012345'].includes(m);

  const onSet = (v: string) => { if (isWeak(v)) { setError('That MPIN is too easy to guess.'); setFirst(''); doShake(); return; } setError(null); setMpinPhase('confirm'); };
  const onConfirm = async (v: string) => {
    if (busy) return;
    if (v !== first) { setError('PINs don’t match.'); setConfirm(''); setFirst(''); setMpinPhase('set'); doShake(); return; }
    setBusy(true); setError(null);
    try {
      // A new MPIN equal to this account's duress PIN would open only the decoy
      // at the app lock from then on. (Checked on the device; skipped when the
      // phone holds a different account's data.)
      if (!(await wouldEraseOtherAccount(userId))) {
        const d = await unlockWithPin(v).catch(() => null);
        if (d?.kind === 'decoy') {
          setBusy(false); setMpinPhase('set'); setFirst(''); setConfirm(''); doShake();
          setError('That is already your duress PIN. Choose a different MPIN.');
          return;
        }
      }
      if (!(await confirmAccountTakeover(userId))) { setBusy(false); setMpinPhase('set'); setFirst(''); setConfirm(''); return; }
      await recoverMpin(userId, ticket, v);
      onboarding.reset();
      // Drop the screens underneath (sign-in landing, or the locked app) first.
      try { if (router.canDismiss()) router.dismissAll(); } catch {}
      router.replace('/(tabs)/chats' as any);
    } catch (e: any) {
      setBusy(false); setMpinPhase('set'); setFirst(''); setConfirm('');
      if (e?.status === 401) {
        // The answers are honoured for 15 minutes. After that every new PIN was
        // refused with no way on from this step — ask for the answers again.
        setTicket(''); setAnswers({}); setPhase('answer');
        setError('That took a little too long. Please answer your questions again.');
        return;
      }
      Alert.alert('Could not reset', onboardingError(e, 'Please try again.'));
    }
  };

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <KeyboardAvoid style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
          <TouchableOpacity onPress={leave} style={s.back} accessibilityRole="button" accessibilityLabel="Back"><Ionicons name="arrow-back" size={24} color={colors.text} /></TouchableOpacity>

          {phase === 'loading' && <ActivityIndicator color={colors.primary} style={{ marginTop: 80 }} />}

          {phase === 'failed' && (
            <View style={{ paddingTop: 48 }}>
              <Text style={s.title}>Can’t reset the MPIN right now</Text>
              <Text style={[s.sub, { textAlign: 'left' }]}>{failure?.text}</Text>
              {failure?.retry && (
                <TouchableOpacity style={[s.cta, { marginTop: 28 }]} onPress={load} activeOpacity={0.85}>
                  <Text style={s.ctaTxt}>Try again</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity style={{ marginTop: 20, alignSelf: 'center', padding: 8 }} onPress={leave}>
                <Text style={{ color: colors.primary, fontSize: 14, fontWeight: '700' }}>Go back</Text>
              </TouchableOpacity>
            </View>
          )}

          {phase === 'answer' && (
            <>
              <Text style={s.title}>Reset your MPIN</Text>
              <Text style={s.sub}>Answer at least 3 of your security questions.</Text>
              <View style={{ height: 12 }} />
              {questions.map((q, i) => (
                <View key={q} style={{ marginBottom: 16 }}>
                  <Text style={s.qLabel}>{i + 1}. {questionLabel(q)}</Text>
                  <TextInput
                    style={s.input}
                    value={answers[q] ?? ''}
                    onChangeText={(t) => { setAnswers(prev => ({ ...prev, [q]: t })); setError(null); }}
                    placeholder="Your answer"
                    placeholderTextColor={colors.textFaint}
                    autoCapitalize="none" autoCorrect={false} secureTextEntry
                  />
                </View>
              ))}
              {!!error && <Text style={s.error}>{error}</Text>}
              <TouchableOpacity style={[s.cta, filled < 3 && s.ctaOff]} onPress={verify} disabled={filled < 3 || busy} activeOpacity={0.85}>
                {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.ctaTxt}>Verify ({filled}/3+)</Text>}
              </TouchableOpacity>
            </>
          )}

          {phase === 'setmpin' && (
            <View style={{ alignItems: 'center', paddingTop: 20 }}>
              <Text style={s.title}>{mpinPhase === 'set' ? 'New MPIN' : 'Confirm MPIN'}</Text>
              <Text style={s.sub}>{mpinPhase === 'set' ? 'Choose a new 6-digit PIN' : 'Re-enter to confirm'}</Text>
              <View style={{ marginVertical: 28 }}>
                {busy ? <ActivityIndicator color={colors.primary} size="large" />
                  : mpinPhase === 'set'
                    ? <MpinInput key="set" value={first} onChange={setFirst} onComplete={onSet} autoFocus shakeAnim={shake} />
                    : <MpinInput key="confirm" value={confirm} onChange={setConfirm} onComplete={onConfirm} autoFocus shakeAnim={shake} />}
              </View>
              {!!error && <Text style={s.error}>{error}</Text>}
            </View>
          )}
        </ScrollView>
      </KeyboardAvoid>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  body: { padding: 24, paddingTop: 56, paddingBottom: 48 },
  back: { marginBottom: 8 },
  backTxt: { color: c.text, fontSize: 26 },
  title: { color: c.text, fontSize: 24, fontWeight: '900' },
  sub: { color: c.textDim, fontSize: 14, marginTop: 8, textAlign: 'center' },
  qLabel: { color: c.textDim, fontSize: 13, fontWeight: '600', marginBottom: 6, lineHeight: 18 },
  input: { minHeight: 50, borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.card, paddingHorizontal: 14, paddingVertical: 12, color: c.text, fontSize: 15 },
  error: { color: c.danger, fontSize: 13, marginTop: 6, textAlign: 'center', fontWeight: '600' },
  cta: { marginTop: 12, height: 56, borderRadius: 16, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  ctaOff: { opacity: 0.4 },
  ctaTxt: { color: '#fff', fontSize: 16, fontWeight: '800' },
});
