// app/d2de-status.tsx
// Encryption status. Every row is read from something this build or this phone
// really knows: a feature flag, the server address, whether an encryption
// identity exists in secure storage. Nothing is measured on the network, so the
// screen does not claim a TLS version or a "live" state of one conversation.

import { AppText as Text, AuroraBackground } from '../components/ui';
import React, { useEffect, useMemo, useState } from 'react';
import { View, ScrollView, StyleSheet } from 'react-native';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';
import { Stack } from 'expo-router';
import { SERVER_URL } from '../constants/server';
import { E2EE_ENABLED, E2EE_STRICT, GROUP_E2EE, MEDIA_E2EE, STORY_E2EE, VAULT_CACHE_ENCRYPTED } from '../constants/flags';

// active null = could not be read (or not read yet).
interface Row { layer: string; active: boolean | null; label: string; info: string }

function buildRows(hasIdentity: boolean | null): Row[] {
  const https = /^https:/i.test(SERVER_URL);
  const direct = E2EE_ENABLED ? hasIdentity : false;
  const group = E2EE_ENABLED && GROUP_E2EE;
  const media = E2EE_ENABLED && MEDIA_E2EE;
  const story = E2EE_ENABLED && STORY_E2EE;
  const off = 'Not end-to-end encrypted in this build';
  return [
    {
      layer: 'Connection to the server', active: https, label: https ? 'HTTPS' : 'Not encrypted',
      info: https
        ? 'This app reaches the crazzychat server over HTTPS, which encrypts traffic between your phone and the server.'
        : 'This build reaches the server over plain HTTP, so traffic between your phone and the server is not encrypted.',
    },
    {
      layer: 'Direct messages', active: direct,
      label: !E2EE_ENABLED ? off : direct ? 'End-to-end encrypted'
        : direct === false ? 'Waiting for your encryption keys' : 'Could not check your keys',
      info: !E2EE_ENABLED
        ? 'Messages are protected only on their way to the server.'
        : 'Messages in one-to-one chats are encrypted on your phone with keys the server does not have (X3DH key agreement, then a new key for each message).'
          + (E2EE_STRICT ? ' A message that cannot be encrypted is not sent.' : ' If the other person has no keys yet, a message can still go out unencrypted.'),
    },
    {
      layer: 'Group messages', active: group, label: group ? 'End-to-end encrypted' : off,
      info: group
        ? 'Group messages are encrypted with a key each member shares with the others over their one-to-one encrypted sessions.'
        : 'Group messages are protected on their way to the server, but the server can read them.',
    },
    {
      layer: 'Photos, voice notes and files', active: media, label: media ? 'Encrypted before upload' : off,
      info: media
        ? `In one-to-one chats${group ? ' and groups' : ''} an attachment is encrypted on your phone before it is uploaded.`
        : 'Attachments are stored on the server as they are sent.',
    },
    {
      layer: 'Stories', active: story, label: story ? 'Encrypted for the people you post to' : off,
      info: story
        ? 'A story is encrypted on your phone and its key is wrapped separately for each person allowed to view it.'
        : 'Stories are stored on the server as they are posted.',
    },
    {
      layer: 'Messages saved on this phone', active: VAULT_CACHE_ENCRYPTED,
      label: VAULT_CACHE_ENCRYPTED ? 'Encrypted under your unlock PIN' : 'Not separately encrypted',
      info: VAULT_CACHE_ENCRYPTED
        ? 'The copy of your messages kept on this phone is encrypted with a key that is unlocked by your PIN.'
        : "The copy of your messages kept on this phone relies on the phone's own storage protection and screen lock. crazzychat does not encrypt it again.",
    },
  ];
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function D2DEStatusScreen() {
  const { colors } = useTheme();
  const s = useS();
  // Whether an encryption identity exists in this phone's secure storage.
  const [hasIdentity, setHasIdentity] = useState<boolean | null>(null);
  useEffect(() => {
    let gone = false;
    import('../services/crypto/e2eeSession.rn')
      .then(m => m.exportE2EEKeys([]))
      .then(k => { if (!gone) setHasIdentity(!!k.identity); })
      .catch(() => { /* stays "could not check" */ });
    return () => { gone = true; };
  }, []);
  const layers = buildRows(hasIdentity);
  const active = layers.filter(l => l.active === true).length;

  return (
    <>
      <Stack.Screen options={{ headerShown: true, title: 'Encryption status', headerStyle: { backgroundColor: colors.glassSoft }, headerTintColor: colors.text }} />
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
      <AuroraBackground />
      <ScrollView style={s.screen}>

        {/* Score card */}
        <View style={s.scoreCard}>
          <Text style={s.scoreNum}>{active}/{layers.length}</Text>
          <Text style={s.scoreLabel}>protections on in this app</Text>
          <View style={s.scoreBar}>
            {layers.map((l, i) => (
              <View key={i} style={[s.scoreSeg, { backgroundColor: l.active ? '#00FF88' : '#F3F4F6' }]} />
            ))}
          </View>
          <Text style={s.scoreNote}>
            {active === layers.length
              ? 'Everything listed below is on.'
              : `${layers.length - active} of the protections below ${layers.length - active === 1 ? 'is' : 'are'} not on. See the list.`
            }
          </Text>
        </View>

        {/* Layer cards */}
        {layers.map((layer, i) => (
          <View key={i} style={[s.layerCard, { borderLeftColor: layer.active ? '#00FF88' : '#D1D5DB' }]}>
            <View style={s.layerHeader}>
              <View style={[s.layerDot, { backgroundColor: layer.active ? '#00FF88' : '#D1D5DB' }]} />
              <Text style={[s.layerName, { color: layer.active ? colors.text : colors.textDim }]}>{layer.layer}</Text>
              <View style={[s.layerBadge, { backgroundColor: colors.glassSoft }]}>
                <Text style={[s.layerBadgeTxt, { color: layer.active ? colors.accentOn : colors.textDim }]}>
                  {layer.active ? 'ON' : layer.active === null ? 'UNKNOWN' : 'OFF'}
                </Text>
              </View>
            </View>
            <Text style={s.layerLabel}>{layer.label}</Text>
            <Text style={s.layerInfo}>{layer.info}</Text>
          </View>
        ))}

        {/* What this screen is, and is not */}
        <View style={s.uniqueBox}>
          <Text style={s.uniqueTitle}>How to read this</Text>
          <Text style={s.uniqueBody}>
            Each row shows how this version of the app is set up and what is stored on this phone, read when you open the
            screen. It is not a live test of the connection, and it cannot see the other person&apos;s phone.
          </Text>
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>
      </View>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen:       { flex: 1, backgroundColor: c.glassSoft },
  scoreCard:    { backgroundColor: c.glass, margin: 16, borderRadius: 16, padding: 24, alignItems: 'center', borderWidth: 1, borderColor: c.glassStroke },
  scoreNum:     { fontSize: 56, fontWeight: 'bold', color: c.accentOn },
  scoreLabel:   { color: c.textDim, fontSize: 14, marginBottom: 16 },
  scoreBar:     { flexDirection: 'row', gap: 6, marginBottom: 12 },
  scoreSeg:     { flex: 1, height: 6, borderRadius: 3 },
  scoreNote:    { color: c.textDim, fontSize: 12, textAlign: 'center' },
  layerCard:    { backgroundColor: c.glassSoft, marginHorizontal: 16, marginBottom: 10, borderRadius: 12, padding: 16, borderLeftWidth: 3 },
  layerHeader:  { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginBottom: 6 },
  layerDot:     { width: 10, height: 10, borderRadius: 5 },
  layerName:    { fontSize: 16, fontWeight: '700', flex: 1, minWidth: 120 },
  layerBadge:   { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 },
  layerBadgeTxt:{ fontSize: 12, fontWeight: 'bold', letterSpacing: 0.5 },
  layerLabel:   { color: c.accentOn, fontSize: 12, marginBottom: 6 },
  layerInfo:    { color: c.textDim, fontSize: 12, lineHeight: 18 },
  uniqueBox:    { backgroundColor: c.glass, margin: 16, borderRadius: 12, padding: 18, borderWidth: 1, borderColor: '#FFD16633' },
  uniqueTitle:  { color: c.accentOn, fontSize: 15, fontWeight: 'bold', marginBottom: 8 },
  uniqueBody:   { color: c.textDim, fontSize: 13, lineHeight: 20 },
});
