// app/onboard.tsx — Landing: mobile + email → /auth/lookup → branch.
//   exists  → /mpin-entry (existing user enters MPIN)
//   new     → email OTP (/email-verify) → profile → security → mpin → success
//
// Email comes from the Google account picker but stays editable; ownership is
// proven by the email OTP before any account is created.

import { Stack, useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import {
  ActivityIndicator, Alert, Image,
  ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { EmailAccountPicker } from '../components/auth/EmailAccountPicker';
import { PhoneField, toE164 } from '../components/auth/PhoneField';
import { lookupUser, onboarding, sendEmailOtp } from '../lib/onboarding';
import { friendlyError } from '../lib/friendlyError';

import KeyboardAvoid from '../components/ui/KeyboardAvoid';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// The server honours a confirmed email for 15 minutes; reuse it for the first 10
// so there is still time to finish (the last step asks again if it runs out).
const CONFIRMATION_REUSE_MS = 10 * 60_000;

export default function OnboardLanding() {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();

  const [dialCode, setDialCode] = useState('+91');
  const [national, setNational] = useState('');
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);

  const e164 = toE164(dialCode, national);
  const emailOk = EMAIL_RE.test(email.trim());
  const valid = !!e164 && emailOk;

  const onContinue = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      const cleanEmail = email.trim().toLowerCase();
      // Came back here mid sign-up (to fix the mobile number, say) with this
      // email confirmed minutes ago: that confirmation still stands. Asking for
      // a new code every time ran into the server's three-codes-an-hour limit.
      const prev = onboarding.get();
      const confirmed = !!prev.emailTicket && prev.email === cleanEmail
        && Date.now() - prev.emailTicketAt < CONFIRMATION_REUSE_MS;
      onboarding.set({ email: cleanEmail, phone: e164, ...(confirmed ? {} : { emailTicket: '', emailTicketAt: 0 }) });
      const signUp = async () => {
        if (confirmed) { router.push('/onboard-profile' as any); return; }
        await sendEmailOtp(cleanEmail);
        router.push('/email-verify' as any);
      };
      const r = await lookupUser(cleanEmail, e164);
      // An account whose sign-up was never finished has no MPIN to enter:
      // it goes back through sign-up, which picks that account up again.
      if (r.exists && r.userId && r.onboardingComplete !== false) {
        router.push({ pathname: '/mpin-entry', params: { userId: r.userId } } as any);
      } else if (r.exists) {
        await signUp();
      } else if (r.conflict === 'phone') {
        Alert.alert('Mobile already registered', 'This mobile number is already registered with another email account. Use that email, or a different mobile number.');
      } else if (r.conflict === 'email') {
        Alert.alert('Email already registered', 'This email is already registered with another mobile number. Use that mobile number, or a different email.');
      } else {
        await signUp();
      }
    } catch (e: any) {
      Alert.alert('Could not continue', friendlyError(e, 'Please try again.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <KeyboardAvoid style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled">
          <View style={s.logoWrap}>
            <Image source={require('../assets/images/icon.png')} style={s.logo} />
            <Text style={s.brand}>VaultChat</Text>
            <Text style={s.tag}>Private by design</Text>
          </View>

          <Text style={s.label}>MOBILE NUMBER</Text>
          <PhoneField dialCode={dialCode} national={national} onChange={(d, n) => { setDialCode(d); setNational(n); }} />

          <Text style={[s.label, { marginTop: 20 }]}>EMAIL</Text>
          <EmailAccountPicker
            email={email}
            onEmailChange={setEmail}
            onAccountPicked={(a) => onboarding.set({ firstName: a.firstName, lastName: a.lastName })}
          />

          <TouchableOpacity
            style={[s.cta, !valid && s.ctaOff]}
            onPress={onContinue}
            disabled={!valid || busy}
            activeOpacity={0.85}
          >
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.ctaTxt}>Sign In / Continue</Text>}
          </TouchableOpacity>

          <Text style={s.note}>We’ll text nothing — a one-time code goes to your email to confirm it’s you.</Text>
        </ScrollView>
      </KeyboardAvoid>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  body: { flexGrow: 1, padding: 24, paddingTop: 72, justifyContent: 'center' },
  logoWrap: { alignItems: 'center', marginBottom: 40 },
  logo: { width: 72, height: 72, borderRadius: 18, marginBottom: 14 },
  brand: { color: c.text, fontSize: 28, fontWeight: '900', letterSpacing: 0.5 },
  tag: { color: c.textDim, fontSize: 13, marginTop: 4 },
  label: { color: c.textDim, fontSize: 11, fontWeight: '800', letterSpacing: 1.2, marginBottom: 8 },
  cta: { marginTop: 32, height: 56, borderRadius: 16, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  ctaOff: { opacity: 0.4 },
  ctaTxt: { color: '#fff', fontSize: 16, fontWeight: '800' },
  note: { color: c.textFaint, fontSize: 12, textAlign: 'center', marginTop: 18, lineHeight: 17 },
});
