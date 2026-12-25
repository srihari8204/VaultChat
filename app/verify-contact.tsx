// app/verify-contact.tsx — Verify safety number (#101).
//
// Shows the 60-digit safety number derived from both parties' public identity
// keys, to be compared with what the contact sees on their device (read aloud
// or side by side). The "verified" decision is the user's own and is persisted
// (synced across their devices).
//
// What a match proves is limited by where the keys come from: both are fetched
// from the server (lib/verification.ts), not read from this device's key store
// or from the session it is actually encrypting with, and the saved "verified"
// mark is stored per contact, not per key. The copy below therefore claims
// only "you both see the same keys" and tells the user the mark does not clear
// itself.

import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useState , useMemo} from 'react';
import {
  ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getCachedUser } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import { computeSafetyNumber, formatSafetyNumber } from '../services/security/safetyNumber';
import { fetchIdentityKey, getVerifiedContacts, setContactVerified } from '../lib/verification';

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
      const [myKey, peerKey, verifiedList] = await Promise.all([
        fetchIdentityKey(myId),
        fetchIdentityKey(peerId),
        getVerifiedContacts().catch((e) => { verifiedFailure = e; return [] as string[]; }),
      ]);

      if (!myKey) { setState({ kind: 'unavailable', reason: 'Your encryption keys aren’t published yet. Open a chat once to set up E2EE, then try again.' }); return; }
      if (!peerKey) { setState({ kind: 'unavailable', reason: `${peerName} hasn’t set up end-to-end encryption yet, so there’s no safety number to compare.` }); return; }

      setVerified(verifiedList.includes(peerId));
      setVerifiedError(verifiedFailure);
      setState({ kind: 'ready', number: computeSafetyNumber(myId, myKey, peerId, peerKey) });
    } catch (e) {
      setState({ kind: 'error', error: e });
    }
  }, [peerId, peerName]);

  useEffect(() => { load(); }, [load]);

  const toggleVerified = useCallback(async () => {
    if (saving) return;
    const next = !verified;
    setSaving(true);
    setVerified(next);
    try {
      await setContactVerified(peerId, next);
    } catch (e: any) {
      setVerified(!next); // revert on failure
      Alert.alert('Could not save', friendlyError(e, 'Please try again.'));
    } finally {
      setSaving(false);
    }
  }, [saving, verified, peerId]);

  return (
    <View style={S.container}>
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={10}>
          <Ionicons name="chevron-back" size={26} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title} numberOfLines={1}>Verify {peerName}</Text>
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
              (read it aloud or screen-share). If it matches on both devices, you are both seeing
              the same encryption keys for each other. If the numbers ever differ, the keys
              changed — do not trust the chat until you re-verify.
            </Text>
            <Text style={[S.explain, { marginTop: -10 }]}>
              Marking as verified is your own note. It is not cleared automatically if the keys
              change, so compare again whenever either of you reinstalls VaultChat or changes phone.
            </Text>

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
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 54, paddingBottom: 12, paddingHorizontal: 14, borderBottomWidth: 1, borderBottomColor: c.border },
  title: { flex: 1, textAlign: 'center', marginHorizontal: 8, color: c.text, fontSize: 17, fontWeight: '800' },
  center: { paddingVertical: 60, alignItems: 'center' },

  card: { backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, padding: 20, alignItems: 'center', gap: 10 },
  numberLabel: { color: c.textFaint, fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  number: { color: c.text, fontSize: 22, fontWeight: '700', letterSpacing: 2, textAlign: 'center', lineHeight: 34, fontVariant: ['tabular-nums'] },

  explain: { color: c.textDim, fontSize: 13.5, lineHeight: 20, marginTop: 18, marginBottom: 22 },

  verifyBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, paddingVertical: 15, borderRadius: 14, borderWidth: 1 },
  verifyBtnOn: { backgroundColor: c.primary, borderColor: c.primary },
  verifyBtnOff: { backgroundColor: 'transparent', borderColor: c.primary },
  verifyBtnText: { fontSize: 15, fontWeight: '800' },

  unavailable: { color: c.textDim, fontSize: 14, lineHeight: 20, textAlign: 'center' },
});
