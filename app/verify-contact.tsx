// app/verify-contact.tsx — Verify safety number (#101).
//
// Shows the 60-digit safety number derived from both parties' public identity
// keys. If it matches what the contact sees on their device (read aloud or
// compared), there is no man-in-the-middle. The "verified" decision is the
// user's own and is persisted (synced across their devices).
//
// Your half comes from this device's own key store; the contact's half is the
// key the server hands out for them. When the number differs from the one this
// device verified, the mark is dropped and the screen says so.

import { HEADER_TOP } from '../constants/layout';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState , useMemo} from 'react';
import {
  ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getCachedUser } from '../lib/api';
import { computeSafetyNumber, formatSafetyNumber } from '../services/security/safetyNumber';
import {
  fetchIdentityKey, getVerifiedContacts, getVerifiedNumber, ownIdentityKey,
  rememberVerifiedNumber, sessionUsesAnotherKey, setContactVerified,
} from '../lib/verification';
import { LoadError } from '../components/ui/LoadError';
import { AuroraBackground } from '../components/ui';

type State =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'error'; error: unknown }
  | { kind: 'ready'; number: string };

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function VerifyContactScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const params = useLocalSearchParams();
  const peerId = (params.peerId as string) || '';
  const peerName = (params.peerName as string) || 'this contact';

  const [state, setState] = useState<State>({ kind: 'loading' });
  const [verified, setVerified] = useState(false);
  const [verifiedError, setVerifiedError] = useState<unknown>(null);
  const [changed, setChanged] = useState(false);       // the keys are not the ones that were verified
  const [otherKey, setOtherKey] = useState(false);     // the open session uses another key than the one shown
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const me = await getCachedUser();
      const myId = me?.id;
      if (!myId || !peerId) { setState({ kind: 'unavailable', reason: 'Missing account or contact.' }); return; }

      // The safety number is still worth showing if only the "verified" flag
      // failed to load — but say so, rather than presenting it as unverified.
      let verifiedFailure: unknown = null;
      const [myKey, peerKey, seenNumber, verifiedList] = await Promise.all([
        ownIdentityKey(),
        fetchIdentityKey(peerId),
        getVerifiedNumber(myId, peerId),
        getVerifiedContacts().catch((e) => { verifiedFailure = e ?? true; return [] as string[]; }),
      ]);

      if (!myKey) { setState({ kind: 'unavailable', reason: 'This device doesn’t have its encryption keys yet. Open a chat once to set up E2EE, then try again.' }); return; }
      if (!peerKey) { setState({ kind: 'unavailable', reason: `${peerName} hasn’t set up end-to-end encryption yet, so there’s no safety number to compare.` }); return; }

      const number = computeSafetyNumber(myId, myKey, peerId, peerKey);
      const marked = verifiedList.includes(peerId);
      const differs = seenNumber !== null && seenNumber !== number;
      setChanged(differs);
      setOtherKey(await sessionUsesAnotherKey(peerId, peerKey));
      setVerified(marked && !differs);
      setVerifiedError(verifiedFailure);
      setState({ kind: 'ready', number });
      if (marked && differs) {
        // Your other devices read the mark from the server: take it down there too.
        setContactVerified(peerId, false).catch(() => {});
      } else if (marked && seenNumber === null) {
        // Marked before this device kept the number, or on another device:
        // remember today's, so the next key change is noticed.
        rememberVerifiedNumber(myId, peerId, number).catch(() => {});
      }
    } catch (e) {
      setState({ kind: 'error', error: e });
    }
  }, [peerId, peerName]);

  useEffect(() => { load(); }, [load]);

  const toggleVerified = useCallback(async () => {
    if (saving || state.kind !== 'ready') return;
    const next = !verified;
    setSaving(true);
    setVerified(next);
    try {
      await setContactVerified(peerId, next);
      const me = await getCachedUser();
      if (me?.id) await rememberVerifiedNumber(me.id, peerId, next ? state.number : null).catch(() => {});
      setChanged(false);
    } catch (e: any) {
      setVerified(!next); // revert on failure
      Alert.alert('Could not save', e?.message ?? 'Try again');
    } finally {
      setSaving(false);
    }
  }, [saving, verified, peerId, state]);

  return (
    <View style={S.container}>
      <AuroraBackground />
      <View style={S.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} hitSlop={10}>
          <Ionicons name="chevron-back" size={26} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>Verify {peerName}</Text>
        <View style={{ width: 26 }} />
      </View>

      <ScrollView contentContainerStyle={{ padding: 20, paddingBottom: 40 }}>
        {state.kind === 'loading' && (
          <View style={S.center}><ActivityIndicator color={colors.primary} /></View>
        )}

        {state.kind === 'unavailable' && (
          <View style={S.card}>
            <Ionicons name="information-circle" size={28} color={colors.textDim} />
            <Text style={S.unavailable}>{state.reason}</Text>
          </View>
        )}

        {state.kind === 'error' && (
          <LoadError error={state.error} fallback="Couldn't load the safety number." onRetry={load} />
        )}

        {state.kind === 'ready' && (
          <>
            <View style={S.card}>
              <Text style={S.numberLabel}>Safety number</Text>
              <Text style={S.number}>{formatSafetyNumber(state.number)}</Text>
            </View>

            <Text style={S.explain}>
              Compare this 60-digit number with {peerName} in person or over a trusted channel
              (read it aloud or screen-share). If it matches on both devices, your conversation is
              not being intercepted. If the numbers ever differ, the keys changed — do not trust
              the chat until you re-verify.
            </Text>

            {(changed || otherKey) && (
              <View style={S.changed}>
                <Ionicons name="warning" size={20} color={colors.danger} />
                <Text style={S.changedText}>
                  {changed
                    ? `This number is different from the one you verified. ${peerName} or you may have reinstalled crazzychat or changed phone. Compare it again before you trust this chat.`
                    : `Your open chat with ${peerName} still uses a different key than the one shown here. Exchange a new message and open this screen again before you mark them as verified.`}
                </Text>
              </View>
            )}

            {verifiedError != null && (
              <LoadError compact error={verifiedError} fallback="Couldn't check whether you've already verified this contact." onRetry={load} style={{ paddingHorizontal: 0, marginBottom: 12 }} />
            )}

            <TouchableOpacity
              style={[S.verifyBtn, verified ? S.verifyBtnOn : S.verifyBtnOff]}
              onPress={toggleVerified}
              disabled={saving}
              activeOpacity={0.85}
            >
              {saving ? (
                <ActivityIndicator size="small" color={verified ? '#fff' : colors.primary} />
              ) : (
                <>
                  <Ionicons
                    name={verified ? 'shield-checkmark' : 'shield-outline'}
                    size={18}
                    color={verified ? '#fff' : colors.primary}
                  />
                  <Text style={[S.verifyBtnText, { color: verified ? '#fff' : colors.primary }]}>
                    {verified ? 'Verified — tap to clear' : 'Mark as verified'}
                  </Text>
                </>
              )}
            </TouchableOpacity>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: HEADER_TOP, paddingBottom: 12, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: c.glassStroke },
  title: { color: c.text, fontSize: 17, fontWeight: '800' },
  center: { paddingVertical: 60, alignItems: 'center' },

  card: { backgroundColor: c.glassSoft, borderRadius: 16, borderWidth: 1, borderColor: c.glassStroke, padding: 20, alignItems: 'center', gap: 10 },
  numberLabel: { color: c.textFaint, fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  number: { color: c.text, fontSize: 22, fontWeight: '700', letterSpacing: 2, textAlign: 'center', lineHeight: 34, fontVariant: ['tabular-nums'] },

  explain: { color: c.textDim, fontSize: 13.5, lineHeight: 20, marginTop: 18, marginBottom: 22 },

  changed: { flexDirection: 'row', gap: 10, alignItems: 'flex-start', borderWidth: 1, borderColor: c.danger, borderRadius: 14, padding: 14, marginBottom: 16 },
  changedText: { flex: 1, color: c.text, fontSize: 13.5, lineHeight: 20 },

  verifyBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 15, borderRadius: 14, borderWidth: 1 },
  verifyBtnOn: { backgroundColor: c.primary, borderColor: c.primary },
  verifyBtnOff: { backgroundColor: 'transparent', borderColor: c.primary },
  verifyBtnText: { fontSize: 15, fontWeight: '800' },

  unavailable: { color: c.textDim, fontSize: 14, lineHeight: 20, textAlign: 'center' },
});
