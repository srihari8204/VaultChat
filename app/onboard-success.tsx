// app/onboard-success.tsx — account secured. Optional device-level MFA (PIN /
// fingerprint / face) via expo-local-authentication. "Continue to Chats" logs in
// (mpin/verify → JWT), optionally enrolls MFA, clears the onboarding store.

import { confirmAccountTakeover } from '../lib/accountData';
import { brandAlpha } from '../constants/theme';
import { Stack, useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { onboarding, verifyMpinRemote, uploadAndSetProfilePhoto, onboardingError } from '../lib/onboarding';
import { deviceSecurityAvailable, enableMfa } from '../lib/mfa';

export default function OnboardSuccess() {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();

  const [mfaOn, setMfaOn] = useState(false);
  const [hasDeviceSecurity, setHasDeviceSecurity] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => { deviceSecurityAvailable().then(setHasDeviceSecurity).catch(() => setHasDeviceSecurity(false)); }, []);

  const finish = async () => {
    if (busy) return;
    const { userId, mpin } = onboarding.get();
    if (!userId || !mpin) { Alert.alert('Session expired', 'Please sign in again.'); router.replace('/onboard' as any); return; }
    setBusy(true);
    try {
      if (!(await confirmAccountTakeover(userId))) { setBusy(false); return; }
      await verifyMpinRemote(userId, mpin);              // logs in → JWT stored

      // Upload the picked avatar now that we have a token (best-effort).
      const localPic = onboarding.get().profilePicLocalUri;
      if (localPic) { try { await uploadAndSetProfilePhoto(localPic); } catch { /* non-blocking */ } }

      if (mfaOn) {
        // enableMfa now throws when the server can't be told. The account is
        // already created and signed in — a failed optional step must not
        // strand the user on this screen.
        let enabled = false;
        try { enabled = await enableMfa(); }
        catch { Alert.alert("Couldn't turn on device lock", 'You can enable this later in Settings.'); enabled = true; }
        if (!enabled) {
          Alert.alert(
            hasDeviceSecurity ? 'Device lock is off' : 'No device security found',
            hasDeviceSecurity ? "It wasn't confirmed, so it was not turned on. You can do that later in Settings." : 'You can enable this later in Settings.',
          );
        }
      }
      onboarding.reset();                                // wipe plaintext MPIN/answers
      // Drop the sign-up screens first: replace() swaps only this one and left
      // the profile and security-question screens one Back press from Chats.
      try { if (router.canDismiss()) router.dismissAll(); } catch {}
      router.replace('/(tabs)/chats' as any);
    } catch (e: any) {
      setBusy(false);
      Alert.alert('Could not continue', onboardingError(e, 'Please try again'));
    }
  };

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={s.body}>
        <View style={s.tick}><Text style={{ fontSize: 48, color: colors.primary }}>✓</Text></View>
        <Text style={s.title}>Account secured</Text>
        <Text style={s.sub}>Your profile is encrypted and your MPIN is set.</Text>

        <View style={s.mfaCard}>
          <Text style={s.mfaTitle}>Add device-level protection (recommended)</Text>
          <TouchableOpacity style={s.radioRow} onPress={() => setMfaOn(v => !v)} activeOpacity={0.8}>
            <View style={[s.radio, mfaOn && s.radioOn]}>{mfaOn && <View style={s.radioDot} />}</View>
            <Text style={s.radioTxt}>Enable MFA using device security (PIN / fingerprint / face)</Text>
          </TouchableOpacity>
          {!hasDeviceSecurity && (
            <Text style={s.note}>No device security found on this phone. You can enable this later in Settings.</Text>
          )}
        </View>

        <TouchableOpacity style={s.cta} onPress={finish} disabled={busy} activeOpacity={0.85}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.ctaTxt}>Continue to Chats</Text>}
        </TouchableOpacity>
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  body: { flex: 1, paddingHorizontal: 24, paddingTop: 96, alignItems: 'center' },
  tick: { width: 96, height: 96, borderRadius: 48, backgroundColor: brandAlpha(0.15), borderWidth: 2, borderColor: c.primary, alignItems: 'center', justifyContent: 'center', marginBottom: 20 },
  title: { color: c.text, fontSize: 26, fontWeight: '900' },
  sub: { color: c.textDim, fontSize: 14, marginTop: 8, textAlign: 'center', lineHeight: 20 },
  mfaCard: { width: '100%', backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 16, marginTop: 36 },
  mfaTitle: { color: c.text, fontSize: 14, fontWeight: '800', marginBottom: 12 },
  radioRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  radio: { width: 24, height: 24, borderRadius: 12, borderWidth: 2, borderColor: c.border, alignItems: 'center', justifyContent: 'center' },
  radioOn: { borderColor: c.primary },
  radioDot: { width: 12, height: 12, borderRadius: 6, backgroundColor: c.primary },
  radioTxt: { color: c.text, fontSize: 14, flex: 1, lineHeight: 19 },
  note: { color: c.textFaint, fontSize: 12, marginTop: 10, lineHeight: 16 },
  cta: { width: '100%', marginTop: 'auto', marginBottom: 32, height: 56, borderRadius: 16, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  ctaTxt: { color: '#fff', fontSize: 16, fontWeight: '800' },
});
