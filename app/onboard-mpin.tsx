// app/onboard-mpin.tsx — set a 6-digit MPIN, then confirm it. On match, commit the
// whole onboarding chain server-side: profile/init (encrypted PII) → security
// questions (argon2) → mpin/set (argon2, marks onboarding_complete). Then → success.
// Weak MPINs are rejected client-side too (server re-checks).

import { Stack, useRouter } from 'expo-router';
import { useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, Animated, StyleSheet, Text, View } from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { MpinInput } from '../components/auth/MpinInput';
import { initProfile, lookupUser, onboarding, saveSecurityQuestions, sendEmailOtp, setMpinRemote } from '../lib/onboarding';
import { friendlyError } from '../lib/friendlyError';

// Same rule as the server (authIsWeakMpin / authWeakMpins in routes/auth.go) —
// keep the two in step, or the server rejects a PIN this screen accepted.
const WEAK_MPINS = ['123456', '654321', '123123', '121212', '112233', '098765', '012345'];

function isWeak(m: string, dobYear?: string): boolean {
  if (!/^\d{6}$/.test(m)) return true;
  if (/^(\d)\1{5}$/.test(m)) return true;
  if ('0123456789'.includes(m) || '9876543210'.includes(m)) return true;
  if (WEAK_MPINS.includes(m)) return true;
  if (dobYear && m.includes(dobYear)) return true;          // year-of-birth pattern
  return false;
}

// How far this app session has got with creating the account, per identity.
// A retry after a later step failed carries on from the first step that has not
// succeeded (an older server answers a second /auth/profile/init with 409
// "already exists"). Module-level so it also survives leaving this screen and
// coming back.
let progress: {
  key: string;
  userId: string | null;
  ticket: string | null;           // server's proof that this session created userId
  createUnconfirmed: boolean;      // a create request went out and its outcome is unknown
  profile: string | null;          // the name / birthday / status the account was created with
  savedAnswers: unknown;           // the answers array already saved for userId
} | null = null;

export default function OnboardMpin() {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();

  const [phase, setPhase] = useState<'set' | 'confirm'>('set');
  const [first, setFirst] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const shake = useRef(new Animated.Value(0)).current;

  const dobYear = onboarding.get().dob ? onboarding.get().dob.slice(0, 4) : undefined;

  const doShake = () => {
    shake.setValue(0);
    Animated.sequence([12, -12, 8, -8, 0].map(t =>
      Animated.timing(shake, { toValue: t, duration: 55, useNativeDriver: true }))).start();
  };

  const onSet = (v: string) => {
    if (isWeak(v, dobYear)) { setMsg('That MPIN is too easy to guess. Pick another.'); setFirst(''); doShake(); return; }
    setMsg(null); setPhase('confirm');
  };

  // The three server steps, from the first one that has not succeeded yet.
  const commit = async (v: string): Promise<string> => {
    const st = onboarding.get();
    const key = `${st.email}|${st.phone}`;
    if (progress?.key !== key) progress = { key, userId: null, ticket: null, createUnconfirmed: false, profile: null, savedAnswers: null };
    const p = progress;

    // Went back and changed the name, birthday or status after the account was
    // created: send them again (the server updates an unfinished account).
    // Only a server that issues tickets can do that; an older one answers 409.
    const profile = [st.firstName, st.lastName, st.dob, st.status].join('\u0001');
    if (p.userId && p.ticket && p.profile !== profile) p.userId = null;

    // 1. Create the account — once.
    if (!p.userId) {
      try {
        // Also resumes an account this person created earlier but never
        // finished (app closed before the MPIN was saved).
        const made = await initProfile({
          email: st.email, phone: st.phone, emailTicket: st.emailTicket,
          firstName: st.firstName, lastName: st.lastName, dob: st.dob, status: st.status,
          profilePicUrl: st.profilePicUrl,
        });
        p.userId = made.userId; p.ticket = made.onboardTicket; p.profile = profile;
      } catch (e: any) {
        const refused = typeof e?.status === 'number' && e.status >= 400 && e.status < 500;
        // "Already exists" right after a create of ours whose reply never
        // arrived: that account is the one this session made, so pick up its id.
        // Never a FINISHED account — that one belongs to whoever set its MPIN.
        if (e?.status === 409 && p.createUnconfirmed) {
          const r = await lookupUser(st.email, st.phone);
          if (r.exists && r.userId && r.onboardingComplete !== true) p.userId = r.userId;
        }
        if (!p.userId) {
          if (!refused) p.createUnconfirmed = true;
          throw e;
        }
      }
    }
    const userId = p.userId;

    // 2. Security answers (the server replaces the set, so a repeat is harmless).
    if (p.savedAnswers !== st.securityAnswers) {
      await saveSecurityQuestions(userId, st.securityAnswers, p.ticket);
      p.savedAnswers = st.securityAnswers;
    }

    // 3. MPIN — this is what marks onboarding complete.
    await setMpinRemote(userId, v, p.ticket);
    progress = null;
    return userId;
  };

  // The server gives a confirmed email 15 minutes and a started sign-up an hour.
  // Past that every retry here failed with the same message and no way on.
  const signupSessionExpired = (e: any) =>
    e?.code === 'onboard_ticket_invalid' || e?.code === 'onboard_ticket_required';

  const askToReverify = () => {
    const email = onboarding.get().email;
    Alert.alert(
      'Confirm your email again',
      `It has been a while since you confirmed ${email}. We’ll send a new code — after that you can finish here.`,
      [
        { text: 'Not now', style: 'cancel' },
        {
          text: 'Send code',
          onPress: async () => {
            try {
              await sendEmailOtp(email);
              router.push({ pathname: '/email-verify', params: { resume: '1' } } as any);
            } catch (e: any) {
              Alert.alert('Could not send the code', friendlyError(e, 'Please try again.'));
            }
          },
        },
      ],
    );
  };

  const onConfirm = async (v: string) => {
    if (busy) return;
    if (v !== first) { setMsg('PINs don’t match. Start again.'); setConfirm(''); setFirst(''); setPhase('set'); doShake(); return; }
    const st = onboarding.get();
    if (!st.email || !st.phone || st.securityAnswers.length === 0) {
      // Opened without the earlier steps (the in-memory sign-up data is gone).
      Alert.alert('Session expired', 'Please start again.');
      router.replace('/onboard' as any);
      return;
    }
    setBusy(true); setMsg(null);
    try {
      let userId: string;
      try {
        userId = await commit(v);
      } catch (e: any) {
        if (!signupSessionExpired(e)) throw e;
        // Start again from the account step; with an email confirmation that is
        // still good, the server picks the same account up and this just works.
        progress = null;
        userId = await commit(v);
      }
      onboarding.set({ userId, mpin: v });                  // mpin kept (RAM) for the success login
      router.replace({ pathname: '/onboard-success', params: { userId } } as any);
    } catch (e: any) {
      setBusy(false);
      setPhase('set'); setFirst(''); setConfirm('');
      if (e?.code === 'email_unverified' || signupSessionExpired(e)) { askToReverify(); return; }
      Alert.alert('Could not finish setup', friendlyError(e, 'Please try again.'));
    }
  };

  const setting = phase === 'set';
  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={s.body}>
        <Text style={s.lock}>🔐</Text>
        <Text style={s.title}>{setting ? 'Create your MPIN' : 'Confirm your MPIN'}</Text>
        <Text style={s.sub}>{setting ? 'A 6-digit PIN unlocks VaultChat' : 'Re-enter the same 6 digits'}</Text>

        <View style={{ marginVertical: 28 }}>
          {busy
            ? <ActivityIndicator color={colors.primary} size="large" />
            : setting
              ? <MpinInput key="set" value={first} onChange={setFirst} onComplete={onSet} autoFocus shakeAnim={shake} />
              : <MpinInput key="confirm" value={confirm} onChange={setConfirm} onComplete={onConfirm} autoFocus shakeAnim={shake} />}
        </View>

        {!!msg && <Text style={s.msg}>{msg}</Text>}
        {busy && <Text style={s.sub}>Securing your account…</Text>}
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  body: { flex: 1, paddingHorizontal: 24, paddingTop: 96, alignItems: 'center' },
  lock: { fontSize: 44, marginBottom: 12 },
  title: { color: c.text, fontSize: 24, fontWeight: '900' },
  sub: { color: c.textDim, fontSize: 14, marginTop: 8, textAlign: 'center' },
  msg: { color: c.danger, fontSize: 13, marginTop: 8, textAlign: 'center', fontWeight: '600' },
});
