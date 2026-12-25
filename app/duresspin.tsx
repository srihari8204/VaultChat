
// ================================================================
// app/duresspin.tsx — set, change or turn off the duress PIN.
//
// The duress PIN is asked for in ONE place: the app lock's MPIN pad
// (components/auth/AppLockGate). Typed there instead of the account MPIN, it
// opens the decoy account (/decoy-chats) and leaves the real one locked.
//
// Selection is cryptographic, not a flag: each PIN derives a key (scrypt) that
// authenticates exactly ONE AES-256-GCM-sealed vault header. Neither PIN is
// ever stored. See services/security/duressVault.ts + vaultKeys.ts.
//
// The "real" PIN of that pair is the account MPIN, and it is checked with the
// server before anything is changed. This screen used to ask for a separate
// "real PIN" that opened nothing, and accepted any duress PIN — including the
// account MPIN itself, after which the MPIN opened only the decoy.
// ================================================================
import { Ionicons } from '@expo/vector-icons';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { useRouter } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, Animated, Platform, StyleSheet,
  Text, TouchableOpacity, Vibration, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { getCachedUser } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { seedDecoyAccount } from '../lib/ghostProtocol';
import { isMfaEnabled } from '../lib/mfa';
import { verifyMpinRemote } from '../lib/onboarding';
import { clearVaults, isVaultSetup, setupVaults } from '../services/security/duressVault';

type Step = 'loading' | 'status' | 'mpin' | 'duress' | 'confirm';

const KEYS = ['1','2','3','4','5','6','7','8','9','','0','⌫'];

export default function DuressPin() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const Ss = useMemo(() => makeSs(colors), [colors]);
  const [step, setStep]         = useState<Step>('loading');
  const [hasVault, setHasVault] = useState(false);
  const [lockOn, setLockOn]     = useState(true);
  // What the MPIN is being asked for: setting a duress PIN, or turning it off.
  const [intent, setIntent]     = useState<'set' | 'remove'>('set');
  const [entered, setEntered]   = useState('');
  const [mpin, setMpin]         = useState('');
  const [duress, setDuress]     = useState('');
  const [error, setError]       = useState<string | null>(null);
  const [busy, setBusy]         = useState(false);
  const shakeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    (async () => {
      const [ready, mfa] = await Promise.all([isVaultSetup().catch(() => false), isMfaEnabled()]);
      setHasVault(ready); setLockOn(mfa); setStep('status');
    })();
  }, []);

  const toStatus = () => { setEntered(''); setMpin(''); setDuress(''); setError(null); setStep('status'); };
  const begin = (what: 'set' | 'remove') => { setIntent(what); setEntered(''); setError(null); setStep('mpin'); };

  const fail = (msg: string) => {
    if (Platform.OS !== 'web') Vibration.vibrate(200);
    Animated.sequence([
      Animated.timing(shakeAnim,{toValue:12, duration:60,useNativeDriver:true}),
      Animated.timing(shakeAnim,{toValue:-12,duration:60,useNativeDriver:true}),
      Animated.timing(shakeAnim,{toValue:8,  duration:60,useNativeDriver:true}),
      Animated.timing(shakeAnim,{toValue:0,  duration:60,useNativeDriver:true}),
    ]).start();
    setError(msg);
    setEntered('');
  };

  const press = (k: string) => {
    if (busy || !k) return;
    if (k === '⌫') { setEntered(p => p.slice(0,-1)); return; }
    const next = entered + k;
    if (next.length > 6) return;
    setError(null);
    setEntered(next);
    if (next.length === 6) setTimeout(() => submit(next), 120);
  };

  const submit = async (pin: string) => {
    if (busy) return;
    if (step === 'mpin') {
      setBusy(true);
      try {
        const userId = (await getCachedUser())?.id;
        if (!userId) { fail('Sign in again to do this.'); return; }
        await verifyMpinRemote(userId, pin);
        if (intent === 'remove') {
          await clearVaults();
          setHasVault(false);
          toStatus();
          return;
        }
        setMpin(pin); setEntered(''); setStep('duress');
      } catch (e: any) {
        fail(e?.status === 401 ? 'Wrong MPIN. Try again.' : friendlyError(e, 'Could not check your MPIN. Please try again.'));
      } finally { setBusy(false); }
    } else if (step === 'duress') {
      if (pin === mpin) { fail('The duress PIN can’t be your MPIN. Choose another.'); return; }
      setDuress(pin); setEntered(''); setStep('confirm');
    } else if (step === 'confirm') {
      if (pin !== duress) { setDuress(''); setStep('duress'); fail('Those didn’t match. Choose the duress PIN again.'); return; }
      setBusy(true);
      try {
        // Two cryptographically separate vaults. Neither PIN is stored — each
        // derives a key that opens only its own AES-GCM-sealed header.
        await setupVaults(mpin, pin);
        await seedDecoyAccount().catch(() => {});
        setHasVault(true);
        toStatus();
      } catch (e) {
        setEntered('');
        Alert.alert('Could not save the duress PIN', friendlyError(e, 'Please try again.'));
      } finally { setBusy(false); }
    }
  };

  const label =
    step === 'mpin'    ? 'Enter your account MPIN' :
    step === 'duress'  ? 'Choose a duress PIN (6 digits)' :
    step === 'confirm' ? 'Enter the duress PIN again' : '';
  const hint =
    step === 'mpin'    ? 'To confirm it’s you' :
    step === 'duress'  ? 'It must be different from your MPIN' : '';

  const back = () => {
    if (busy) return;
    if (step === 'status' || step === 'loading') { if (router.canGoBack()) router.back(); else router.replace('/(tabs)/chats' as any); }
    else toStatus();
  };

  return (
    <View style={{flex:1,backgroundColor:colors.bg}}>
      <TouchableOpacity onPress={back} style={[Ss.back,{top:insets.top+8}]} hitSlop={10} accessibilityRole="button" accessibilityLabel="Back">
        <Ionicons name="arrow-back" size={24} color={colors.text} />
      </TouchableOpacity>

      {step === 'loading' && <View style={Ss.root}><ActivityIndicator color={colors.primary} /></View>}

      {step === 'status' && (
        <View style={[Ss.root,{paddingHorizontal:28}]}>
          <Text style={{fontSize:52,marginBottom:8}}>🎭</Text>
          <Text style={Ss.title}>{hasVault ? 'Duress PIN is on' : 'Duress PIN'}</Text>
          <Text style={Ss.body}>
            A second PIN for the VaultChat lock screen. Typed there instead of your MPIN, it opens a decoy account with made-up chats. Your real chats stay locked and nothing is deleted.
          </Text>
          {!lockOn && (
            <TouchableOpacity style={Ss.warn} activeOpacity={0.8} onPress={() => router.push('/settings' as any)}>
              <Text style={Ss.warnTxt}>
                The lock screen only appears when the app lock is on. Until you turn on Device MFA in Settings, the duress PIN is never asked for.
              </Text>
            </TouchableOpacity>
          )}
          <TouchableOpacity style={Ss.cta} activeOpacity={0.85} onPress={() => begin('set')}>
            <Text style={Ss.ctaTxt}>{hasVault ? 'Change duress PIN' : 'Set a duress PIN'}</Text>
          </TouchableOpacity>
          {hasVault && (
            <TouchableOpacity style={{padding:10}} onPress={() => begin('remove')}>
              <Text style={{color:colors.danger,fontSize:14,fontWeight:'600'}}>Turn off</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      {(step === 'mpin' || step === 'duress' || step === 'confirm') && (
        <View style={Ss.root}>
          <Text style={{fontSize:52,marginBottom:8}}>🔐</Text>
          <Text style={Ss.title}>{intent === 'remove' ? 'Turn off duress PIN' : 'Duress PIN'}</Text>
          <Text style={Ss.label}>{label}</Text>

          {/* PIN dots */}
          <Animated.View style={[Ss.dots,{transform:[{translateX:shakeAnim}]}]}>
            {Array.from({length:6},(_,i) => (
              <View key={i} style={[Ss.dot, i < entered.length && Ss.dotFilled]}/>
            ))}
          </Animated.View>
          {busy
            ? <ActivityIndicator color={colors.primary} style={{height:18}} />
            : <Text style={[Ss.hint, !!error && {color:colors.danger}]}>{error ?? hint}</Text>}

          {/* Keypad */}
          <View style={Ss.keypad}>
            {KEYS.map((k,i) => (
              <TouchableOpacity
                key={i}
                onPress={() => press(k)}
                style={[Ss.key, !k && {opacity:0}]}
                disabled={!k || busy}
                activeOpacity={0.6}>
                <Text style={Ss.keyTxt}>{k}</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>
      )}
    </View>
  );
}

// Themed: this screen drew white text and white keypad digits on a white
// background, so nothing but the padlock was visible.
const makeSs = (c: Palette) => StyleSheet.create({
  root:      {flex:1,justifyContent:'center',alignItems:'center',gap:14},
  back:      {position:'absolute',left:16,zIndex:1,width:40,height:40,justifyContent:'center',alignItems:'center'},
  title:     {color:c.text,fontSize:26,fontWeight:'900',textAlign:'center'},
  label:     {color:c.textDim,fontSize:13,textAlign:'center',paddingHorizontal:32},
  body:      {color:c.textDim,fontSize:14,lineHeight:21,textAlign:'center'},
  warn:      {backgroundColor:c.surfaceSolid,borderWidth:1,borderColor:c.danger,borderRadius:12,padding:12},
  warnTxt:   {color:c.text,fontSize:13,lineHeight:19},
  cta:       {backgroundColor:c.primary,borderRadius:14,paddingVertical:14,paddingHorizontal:28,marginTop:6},
  ctaTxt:    {color:'#FFFFFF',fontSize:15,fontWeight:'800'},
  dots:      {flexDirection:'row',gap:18,marginVertical:12},
  dot:       {width:14,height:14,borderRadius:7,borderWidth:2,
               borderColor:c.primary,backgroundColor:'transparent'},
  dotFilled: {backgroundColor:c.primary,borderColor:c.primary},
  keypad:    {flexDirection:'row',flexWrap:'wrap',width:252,marginTop:8},
  key:       {width:84,height:84,justifyContent:'center',alignItems:'center'},
  keyTxt:    {color:c.text,fontSize:26,fontWeight:'300'},
  hint:      {color:c.textDim,fontSize:12,minHeight:18,
               textAlign:'center',paddingHorizontal:40},
});
