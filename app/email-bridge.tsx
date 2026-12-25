// app/email-bridge.tsx
// Email Bridge — not built yet.
//
// This screen used to show four invented messages as an "Encrypted Inbox",
// "decrypt" them on a timer, and answer Send with "encrypted with AES-256-GCM
// and sent successfully" after throwing the typed message away. No mail was
// ever fetched or sent: the app has no mail account, server or key exchange
// for email. Until it does, the screen says so.

import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../lib/theme';

export default function EmailBridgeScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  // Nothing links here today, so there may be no screen to go back to.
  const leave = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)/chats' as any));

  return (
    <View style={[styles.container, { backgroundColor: colors.bg, paddingTop: insets.top, paddingBottom: insets.bottom }]}>
      <View style={[styles.header, { borderBottomColor: colors.border }]}>
        <TouchableOpacity onPress={leave} style={styles.backBtn} hitSlop={10} accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </TouchableOpacity>
        <Text style={[styles.headerTitle, { color: colors.text }]}>Email Bridge</Text>
        <View style={styles.backBtn} />
      </View>

      <View style={styles.body}>
        <Ionicons name="mail-outline" size={48} color={colors.textDim} />
        <Text style={[styles.title, { color: colors.text }]}>Email Bridge isn&apos;t available yet</Text>
        <Text style={[styles.sub, { color: colors.textDim }]}>
          VaultChat can&apos;t send or receive email. There is no inbox to show here and nothing can be sent from this screen.
        </Text>
        <TouchableOpacity
          style={[styles.btn, { backgroundColor: colors.primary }]}
          onPress={leave}
          activeOpacity={0.85}
        >
          <Text style={styles.btnText}>Go back</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container:   { flex: 1 },
  header:      { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  backBtn:     { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, fontWeight: '800', fontSize: 18, textAlign: 'center' },
  body:        { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 12 },
  title:       { fontSize: 18, fontWeight: '800', textAlign: 'center', marginTop: 4 },
  sub:         { fontSize: 14, lineHeight: 21, textAlign: 'center' },
  btn:         { marginTop: 12, paddingHorizontal: 24, paddingVertical: 13, borderRadius: 14 },
  btnText:     { color: '#FFFFFF', fontWeight: '800', fontSize: 15 },
});
