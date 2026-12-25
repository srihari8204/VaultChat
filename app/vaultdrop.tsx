/**
 * app/vaultdrop.tsx
 * VaultDrop — not built yet.
 *
 * This screen used to let you pick files, wait two seconds on a timer and then
 * report "File sent with D2DE encryption". There was no recipient and nothing
 * left the device. Until there is a real transfer behind it, it says so and
 * points at the way that does work.
 */
import { Ionicons } from '@expo/vector-icons';
import React from 'react';
import { View, Text, TouchableOpacity, StyleSheet } from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../lib/theme';

export default function VaultDropScreen() {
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
        <Text style={[styles.headerTitle, { color: colors.text }]}>VaultDrop</Text>
        <View style={styles.backBtn} />
      </View>

      <View style={styles.body}>
        <Ionicons name="cloud-upload-outline" size={48} color={colors.textDim} />
        <Text style={[styles.title, { color: colors.text }]}>VaultDrop isn&apos;t available yet</Text>
        <Text style={[styles.sub, { color: colors.textDim }]}>
          Nothing can be sent from this screen. To send a file, open a chat and use the attach button. Files sent in a one-to-one chat are end-to-end encrypted.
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
