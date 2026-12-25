// AppLockGate — the app lock, enforced in ONE place above every screen.
//
// Before this, the lock was just a route (/app-lock) chosen once at launch: a
// notification tap or a link pushed a screen on top of it, and it never came
// back after the app had been in the background. Mounted in the root layout,
// this covers whatever screen is showing, so there is nothing to navigate past.
//
// It also owns two things that used to depend on which screen opened first:
//   • signed-out users are sent to onboarding from any non-public screen;
//   • the native splash is hidden once the session state is known (a launch
//     from a link never mounted app/index, so the splash stayed up forever).

import { usePathname, useRouter } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Animated, AppState, BackHandler, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { type Palette } from '../../constants/theme';
import { useTheme } from '../../lib/theme';
import { getAccessToken, getCachedUser } from '../../lib/api';
import { getActiveCall } from '../../lib/callState';
import { isMfaEnabled, promptBiometricUnlock } from '../../lib/mfa';
import { verifyMpinRemote, onboardingError } from '../../lib/onboarding';
import { enterDecoy, isDecoy, isUnlocked, lockSession, markUnlocked, onSessionLockChange } from '../../lib/sessionLock';
import { MpinInput } from './MpinInput';

/** Re-lock after this long in the background. */
const RELOCK_AFTER_MS = 60_000;

/** Screens a signed-out user may be on. */
const isPublicRoute = (p: string) =>
  p === '/' || p === '/onboard' || p.startsWith('/onboard-') ||
  p === '/email-verify' || p === '/mpin-entry' || p === '/mpin-recover' || p === '/blocked';

/** A ringing or live call stays usable over the lock, like a phone's lock screen.
 *  These routes can't be opened from a link (see app/+native-intent.ts). */
const isCallRoute = (p: string) =>
  p === '/incoming-call' || p === '/voicecall' || p === '/videocall' || p === '/group-call-active';

/** The only screens reachable after the duress PIN. */
const isDecoyRoute = (p: string) => p === '/decoy-chats' || p === '/decoy-chat';

type Session = 'checking' | 'out' | 'locked' | 'decoy' | 'open';

export function AppLockGate() {
  const pathname = usePathname() || '/';
  const router = useRouter();
  const [session, setSession] = useState<Session>('checking');
  const pathRef = useRef(pathname);
  pathRef.current = pathname;

  const evaluate = useCallback(async () => {
    let next: Session = 'out';
    try {
      const [token, mfaOn] = await Promise.all([getAccessToken(), isMfaEnabled()]);
      next = !token ? 'out' : isDecoy() ? 'decoy' : (mfaOn && !isUnlocked()) ? 'locked' : 'open';
    } catch { next = 'out'; }
    setSession(next);
  }, []);

  // Re-read on every navigation (sign-in / sign-out happen through navigation)
  // and whenever the lock state changes.
  useEffect(() => { evaluate(); }, [pathname, evaluate]);
  useEffect(() => onSessionLockChange(() => { evaluate(); }), [evaluate]);

  // Re-lock after time in the background. Never during a call.
  useEffect(() => {
    let leftAt: number | null = null;
    const sub = AppState.addEventListener('change', (s) => {
      if (s === 'background') { if (leftAt == null) leftAt = Date.now(); return; }
      if (s !== 'active') return;
      const away = leftAt == null ? 0 : Date.now() - leftAt;
      leftAt = null;
      // Decoy mode ends the moment the app is left: coming back asks for a real
      // unlock. It has no other exit, by design.
      if (isDecoy()) { lockSession(); return; }
      if (away < RELOCK_AFTER_MS || !isUnlocked() || getActiveCall() || isCallRoute(pathRef.current)) return;
      lockSession();
      // Drop the stack: screens (and any dialogs they had open) must not stay
      // alive behind the lock.
      try { if (router.canDismiss()) router.dismissAll(); } catch {}
    });
    return () => sub.remove();
  }, [router]);

  // Signed out on a screen that needs a session → onboarding, with nothing left
  // underneath to go Back to.
  useEffect(() => {
    if (session !== 'out' || isPublicRoute(pathname)) return;
    try { if (router.canDismiss()) router.dismissAll(); } catch {}
    router.replace('/onboard' as any);
  }, [session, pathname, router]);

  useEffect(() => {
    if (session !== 'checking') SplashScreen.hideAsync().catch(() => {});
  }, [session]);

  // Duress PIN: only the decoy account is reachable. Any other screen — whatever
  // was open underneath, or anything navigated to — is replaced by it.
  const wasDecoy = useRef(false);
  useEffect(() => {
    if (session === 'decoy') {
      wasDecoy.current = true;
      if (isDecoyRoute(pathname) || isCallRoute(pathname)) return;
      try { if (router.canDismiss()) router.dismissAll(); } catch {}
      router.replace('/decoy-chats' as any);
    } else if (session === 'open' && wasDecoy.current) {
      // A real unlock after decoy mode: leave the decoy screens behind.
      wasDecoy.current = false;
      try { if (router.canDismiss()) router.dismissAll(); } catch {}
      router.replace('/(tabs)/chats' as any);
    } else if (session === 'out') {
      wasDecoy.current = false;
    }
  }, [session, pathname, router]);

  const showLock = session === 'locked' && !isPublicRoute(pathname) && !isCallRoute(pathname);

  // Android Back must not navigate the screens underneath the lock.
  useEffect(() => {
    if (!showLock) return;
    const sub = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => sub.remove();
  }, [showLock]);

  // Session not read yet (first moments after launch): keep protected screens
  // covered rather than let them paint before the lock decision is made.
  if (session === 'checking' && !isPublicRoute(pathname) && !isCallRoute(pathname)) {
    return <View style={[StyleSheet.absoluteFill, { backgroundColor: '#0A0A0F' }]} />;
  }
  // Decoy mode on a real screen (the instant before the redirect lands): cover it.
  if (session === 'decoy' && !isDecoyRoute(pathname) && !isCallRoute(pathname)) {
    return <View style={[StyleSheet.absoluteFill, { backgroundColor: '#0A0A0F' }]} />;
  }
  if (!showLock) return null;
  return (
    <View style={StyleSheet.absoluteFill} accessibilityViewIsModal importantForAccessibility="yes">
      <AppLockView onUnlock={markUnlocked} />
    </View>
  );
}

function AppLockView({ onUnlock }: { onUnlock: () => void }) {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const [mode, setMode] = useState<'bio' | 'mpin'>('bio');
  const [mpin, setMpin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const shake = useRef(new Animated.Value(0)).current;
  const doShake = () => {
    shake.setValue(0);
    Animated.sequence([12, -12, 8, -8, 0].map(t =>
      Animated.timing(shake, { toValue: t, duration: 55, useNativeDriver: true }))).start();
  };

  const prompting = useRef(false);
  const tryBiometric = useCallback(async () => {
    if (prompting.current) return;
    prompting.current = true;
    try {
      const ok = await promptBiometricUnlock();
      if (ok) onUnlock(); else setMode('mpin');
    } finally { prompting.current = false; }
  }, [onUnlock]);

  useEffect(() => { tryBiometric(); }, [tryBiometric]);

  const submitMpin = async (value: string) => {
    if (busy) return;
    setBusy(true); setError(null);
    try {
      const userId = (await getCachedUser().catch(() => null))?.id;
      if (!userId) { setError('Session error — sign in again.'); return; }
      // Duress PIN (set up under Duress PIN in settings): open the decoy account
      // and leave the real one locked. Checked on the device, before the server
      // is asked, so it neither counts as a wrong MPIN nor depends on a network.
      try {
        const duress = await require('../../services/security/duressVault').unlockWithPin(value);
        if (duress?.kind === 'decoy') {
          try { await require('../../lib/ghostProtocol').seedDecoyAccount(); } catch {}
          enterDecoy();
          return;
        }
      } catch {}
      await verifyMpinRemote(userId, value);
      onUnlock();
    } catch (e: any) {
      setMpin(''); doShake(); setError(onboardingError(e, 'Incorrect MPIN'));
    } finally { setBusy(false); }
  };

  // Without this a forgotten MPIN on a phone whose biometrics fail (or were
  // removed) left no way past the lock short of clearing the app's data. The
  // recovery screen is the same one sign-in uses: three security answers,
  // checked by the server, then a new MPIN.
  const forgot = async () => {
    const userId = (await getCachedUser().catch(() => null))?.id;
    if (!userId) { setError('Session error — sign in again.'); return; }
    router.push({ pathname: '/mpin-recover', params: { userId } } as any);
  };

  return (
    <View style={s.screen}>
      <View style={s.body}>
        <Text style={s.lock}>🔐</Text>
        <Text style={s.title}>VaultChat is locked</Text>
        {mode === 'bio' ? (
          <>
            <Text style={s.sub}>Unlock with biometrics</Text>
            <TouchableOpacity style={s.bioBtn} onPress={tryBiometric} activeOpacity={0.85}>
              <Text style={s.bioTxt}>Use biometrics</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setMode('mpin')} style={{ marginTop: 18 }}>
              <Text style={s.alt}>Use MPIN instead</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <Text style={s.sub}>Enter your 6-digit MPIN</Text>
            <View style={{ marginVertical: 24 }}>
              <MpinInput value={mpin} onChange={setMpin} onComplete={submitMpin} autoFocus shakeAnim={shake} />
            </View>
            {busy && <ActivityIndicator color={colors.primary} />}
            {!!error && <Text style={s.error}>{error}</Text>}
            <TouchableOpacity onPress={tryBiometric} style={{ marginTop: 16 }}>
              <Text style={s.alt}>Use biometrics</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={forgot} style={{ marginTop: 18 }}>
              <Text style={s.alt}>Forgot MPIN?</Text>
            </TouchableOpacity>
          </>
        )}
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  body: { flex: 1, paddingHorizontal: 24, paddingTop: 120, alignItems: 'center' },
  lock: { fontSize: 48, marginBottom: 16 },
  title: { color: c.text, fontSize: 24, fontWeight: '900' },
  sub: { color: c.textDim, fontSize: 14, marginTop: 8, textAlign: 'center' },
  bioBtn: { marginTop: 28, height: 54, paddingHorizontal: 40, borderRadius: 16, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  bioTxt: { color: '#fff', fontSize: 16, fontWeight: '800' },
  alt: { color: c.primary, fontSize: 14, fontWeight: '700' },
  error: { color: c.danger, fontSize: 13, marginTop: 12, fontWeight: '600' },
});

export default AppLockGate;
