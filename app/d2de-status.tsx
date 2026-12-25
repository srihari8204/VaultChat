// app/d2de-status.tsx
// Encryption status. Every row is read from something this build or this
// device really knows — a feature flag, the server address, whether an
// encryption identity exists in the device's secure storage. Nothing is
// measured on the network: the screen does not test the connection, does not
// know the TLS version and cannot see the other person's device, and it says so.

import React, { useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';
import { Stack } from 'expo-router';
import { SERVER_URL } from '../constants/server';
import {
  E2EE_ENABLED, E2EE_STRICT, GROUP_E2EE, MEDIA_E2EE, STORY_E2EE, VAULT_CACHE_ENCRYPTED,
} from '../constants/flags';

// null = could not be read (or not read yet).
type Known = boolean | null;
interface Row { name: string; on: Known; label: string; info: string }

function buildRows(hasIdentity: Known): Row[] {
  const https = /^https:\/\//i.test(SERVER_URL);
  const direct: Known = !E2EE_ENABLED ? false : hasIdentity;
  return [
    {
      name: 'Connection to the server', on: https,
      label: https ? 'HTTPS' : 'Not encrypted',
      info: https
        ? 'This app is set to reach the VaultChat server over HTTPS, which encrypts traffic between your phone and the server.'
        : 'This build reaches the server over plain HTTP, so traffic between your phone and the server is not encrypted.',
    },
    {
      name: 'Direct messages', on: direct,
      label: !E2EE_ENABLED ? 'Not end-to-end encrypted in this build'
        : direct ? 'End-to-end encrypted'
        : direct === false ? 'Waiting for your encryption keys' : 'Could not check your keys',
      info: !E2EE_ENABLED
        ? 'End-to-end encryption is switched off in this build. Messages are protected only on their way to the server.'
        : 'Messages in one-to-one chats are encrypted on your phone with keys the server does not have (X3DH key agreement, then a new key for each message).'
          + (E2EE_STRICT ? ' A message that cannot be encrypted is not sent.' : ' If the other person has no keys yet, a message can still go out unencrypted.')
          + (direct === false ? ' Your keys are created the first time the app starts while signed in; none were found on this phone yet.' : ''),
    },
    {
      name: 'Group messages', on: E2EE_ENABLED && GROUP_E2EE,
      label: E2EE_ENABLED && GROUP_E2EE ? 'End-to-end encrypted' : 'Not end-to-end encrypted in this build',
      info: E2EE_ENABLED && GROUP_E2EE
        ? 'Group messages are encrypted with a key each member shares with the others over their one-to-one encrypted sessions.'
        : 'Group messages are protected on their way to the server, but the server can read them.',
    },
    {
      name: 'Photos, voice notes and files', on: E2EE_ENABLED && MEDIA_E2EE,
      label: E2EE_ENABLED && MEDIA_E2EE ? 'Encrypted before upload in one-to-one chats' : 'Not end-to-end encrypted in this build',
      info: E2EE_ENABLED && MEDIA_E2EE
        ? 'In one-to-one chats an attachment is encrypted on your phone before it is uploaded. Attachments sent to groups are not covered by this.'
        : 'Attachments are stored on the server as they are sent.',
    },
    {
      name: 'Stories', on: E2EE_ENABLED && STORY_E2EE,
      label: E2EE_ENABLED && STORY_E2EE ? 'Encrypted for the people you post to' : 'Not end-to-end encrypted in this build',
      info: E2EE_ENABLED && STORY_E2EE
        ? 'A story is encrypted on your phone and its key is wrapped separately for each person allowed to view it.'
        : 'Stories are stored on the server as they are posted.',
    },
    {
      name: 'Messages saved on this phone', on: VAULT_CACHE_ENCRYPTED,
      label: VAULT_CACHE_ENCRYPTED ? 'Encrypted under your unlock PIN' : 'Not separately encrypted',
      info: VAULT_CACHE_ENCRYPTED
        ? 'The copy of your messages kept on this phone is encrypted with a key that is unlocked by your PIN.'
        : 'The copy of your messages kept on this phone relies on the phone’s own storage protection and screen lock. It is not encrypted again by VaultChat.',
    },
  ];
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function D2DEStatusScreen() {
  const { colors, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const s = useS();
  // Neon green is unreadable on a light surface; use a darker green there.
  const ok = scheme === 'light' ? '#15803D' : '#00FF88';
  const off = colors.textFaint;

  // Whether an encryption identity exists in this device's secure storage.
  const [hasIdentity, setHasIdentity] = useState<Known>(null);
  useEffect(() => {
    let gone = false;
    import('../services/crypto/e2eeSession.rn')
      .then(m => m.e2eeSecureKV.get('vc_e2ee_identity'))
      .then(v => { if (!gone) setHasIdentity(!!v); })
      .catch(() => { /* stays "could not check" */ });
    return () => { gone = true; };
  }, []);

  const layers = buildRows(hasIdentity);
  const active = layers.filter(l => l.on === true).length;
  const notOn = layers.length - active;

  return (
    <>
      <Stack.Screen options={{ headerShown: true, title: 'Encryption status', headerTitleAlign: 'center', headerStyle: { backgroundColor: colors.bg }, headerTintColor: colors.text, headerShadowVisible: false }} />
      <ScrollView style={s.screen} contentContainerStyle={{ paddingBottom: 40 + insets.bottom }}>

        {/* Score card */}
        <View style={s.scoreCard}>
          <Text style={[s.scoreNum, { color: notOn === 0 ? ok : colors.text }]}>{active}/{layers.length}</Text>
          <Text style={s.scoreLabel}>protections on in this app</Text>
          <View style={s.scoreBar}>
            {layers.map((l, i) => (
              <View key={i} style={[s.scoreSeg, { backgroundColor: l.on === true ? ok : colors.border }]} />
            ))}
          </View>
          <Text style={s.scoreNote}>
            {notOn === 0
              ? 'Everything listed below is on.'
              : `${notOn} of the protections below ${notOn === 1 ? 'is' : 'are'} not on — see the list.`}
          </Text>
        </View>

        {/* Layer cards */}
        {layers.map((layer, i) => {
          const on = layer.on === true;
          return (
            <View key={i} style={[s.layerCard, { borderLeftColor: on ? ok : off }]}>
              <View style={s.layerHeader}>
                <View style={[s.layerDot, { backgroundColor: on ? ok : off }]} />
                <Text style={[s.layerName, { color: on ? colors.text : colors.textDim }]}>{layer.name}</Text>
                <View style={[s.layerBadge, { backgroundColor: on ? ok + '22' : colors.surface }]}>
                  <Text style={[s.layerBadgeTxt, { color: on ? ok : colors.textDim }]}>
                    {on ? 'ON' : layer.on === null ? 'UNKNOWN' : 'OFF'}
                  </Text>
                </View>
              </View>
              <Text style={s.layerLabel}>{layer.label}</Text>
              <Text style={s.layerInfo}>{layer.info}</Text>
            </View>
          );
        })}

        {/* What this screen is, and is not */}
        <View style={s.uniqueBox}>
          <Text style={s.uniqueTitle}>How to read this</Text>
          <Text style={s.uniqueBody}>
            Each row shows how this version of the app is set up and what is stored on this phone, read when you open the screen.
            It is not a live test: it does not probe the network, does not check which TLS version the connection uses,
            and cannot see the other person’s device.
          </Text>
        </View>
      </ScrollView>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen:       { flex: 1, backgroundColor: c.bg },
  scoreCard:    { backgroundColor: c.card, margin: 16, borderRadius: 16, padding: 24, alignItems: 'center', borderWidth: 1, borderColor: c.border },
  scoreNum:     { fontSize: 56, fontWeight: 'bold' },
  scoreLabel:   { color: c.textDim, fontSize: 14, marginBottom: 16 },
  scoreBar:     { flexDirection: 'row', gap: 6, marginBottom: 12 },
  scoreSeg:     { flex: 1, height: 6, borderRadius: 3 },
  scoreNote:    { color: c.textDim, fontSize: 12, textAlign: 'center' },
  layerCard:    { backgroundColor: c.card, marginHorizontal: 16, marginBottom: 10, borderRadius: 12, padding: 16, borderLeftWidth: 3 },
  layerHeader:  { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6 },
  layerDot:     { width: 10, height: 10, borderRadius: 5 },
  layerName:    { fontSize: 16, fontWeight: '700', flex: 1 },
  layerBadge:   { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  layerBadgeTxt:{ fontSize: 10, fontWeight: 'bold', letterSpacing: 0.5 },
  layerLabel:   { color: c.accent, fontSize: 12, marginBottom: 6 },
  layerInfo:    { color: c.textDim, fontSize: 12, lineHeight: 18 },
  uniqueBox:    { backgroundColor: c.card, margin: 16, borderRadius: 12, padding: 18, borderWidth: 1, borderColor: c.border },
  uniqueTitle:  { color: c.text, fontSize: 15, fontWeight: 'bold', marginBottom: 8 },
  uniqueBody:   { color: c.textDim, fontSize: 13, lineHeight: 20 },
});
