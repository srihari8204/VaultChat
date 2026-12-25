// app/last-seen-privacy.tsx — Last Seen & Privacy.
//
// Wired to the REAL backend settings (/user/settings) that the server actually
// enforces: discoverable, last-seen visibility, read receipts. Each toggle
// saves immediately and takes effect server-side. The earlier version stored
// richer-looking 3-way "everyone/contacts/nobody" radios in AsyncStorage that
// nothing read or enforced — those are gone. So is "Profile Photo": the server
// stores profilePhotoVisible but nothing reads it when photos are served.

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView,
  Alert, Switch, ActivityIndicator,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getSettings, updateSettings, type UserSettings } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

const ROWS: { key: keyof UserSettings; icon: any; title: string; info: string }[] = [
  // Only the last-seen time is hidden by this one; "online" is still shown
  // while the app is open (per-contact Ghost Mode is what hides that).
  { key: 'lastSeenVisible',     icon: 'time-outline',           title: 'Last Seen',          info: 'Let others see when you were last active. While you are using the app you still show as online; to hide that from someone, use Ghost Mode in their chat.' },
  { key: 'readReceipts',        icon: 'checkmark-done-outline', title: 'Read Receipts',      info: 'Send read receipts. If off, you also stop seeing others’ read receipts.' },
  { key: 'discoverable',        icon: 'search-outline',         title: 'Discoverable',       info: 'Allow people who have your phone number to find you on VaultChat.' },
];

export default function LastSeenPrivacyScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [busy, setBusy] = useState<keyof UserSettings | null>(null);
  const busyRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState<unknown>(null);

  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const fresh = await getSettings();
      if (alive.current) { setSettings(fresh); setLoadErr(null); }
    } catch (e) {
      if (alive.current) setLoadErr(e ?? true);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  const toggle = async (key: keyof UserSettings, value: boolean) => {
    // One save at a time: a failed save rolls its own switch back, and must not
    // take a second, successful change made meanwhile back with it.
    if (!settings || busyRef.current) return;
    busyRef.current = true;
    const was = settings[key];
    setSettings(cur => (cur ? { ...cur, [key]: value } : cur));   // optimistic
    setBusy(key);
    try {
      await updateSettings({ [key]: value } as Partial<UserSettings>);
    } catch (e: any) {
      if (alive.current) setSettings(cur => (cur ? { ...cur, [key]: was } : cur));   // rollback on failure
      Alert.alert('Could not save', friendlyError(e, "Couldn't save that setting."));
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(null);
    }
  };

  return (
    <View style={s.root}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={s.header}>
        <View style={[s.headerRow, { marginTop: insets.top + 8 }]}>
          <TouchableOpacity onPress={() => router.back()} hitSlop={16}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={s.headerTitle}>Last Seen & Privacy</Text>
          <View style={{ width: 24 }} />
        </View>
      </View>

      {!settings ? (
        // Still loading the first time → spinner; the load failed → say so, with a retry.
        loading && !loadErr ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color={colors.primary} size="large" />
          </View>
        ) : (
          <LoadError style={{ flex: 1 }} error={loadErr} fallback="Couldn't load your privacy settings." onRetry={load} retrying={loading} />
        )
      ) : (
        <ScrollView style={s.scroll} contentContainerStyle={s.scrollContent} showsVerticalScrollIndicator={false}>
          <View style={s.infoCard}>
            <Ionicons name="shield-checkmark-outline" size={16} color={colors.textDim} />
            <Text style={s.infoText}>These settings are enforced on the server and apply across all your devices.</Text>
          </View>

          {ROWS.map(row => (
            <View key={row.key} style={s.card}>
              <View style={s.sectionHeader}>
                <Ionicons name={row.icon} size={20} color={colors.textDim} />
                <Text style={s.cardTitle}>{row.title}</Text>
                {busy === row.key && <ActivityIndicator color={colors.primary} style={{ marginLeft: 'auto' }} />}
              </View>
              <Text style={s.cardInfo}>{row.info}</Text>
              <View style={s.toggleRow}>
                <Text style={s.toggleLabel}>{settings[row.key] ? 'On' : 'Off'}</Text>
                <Switch
                  value={!!settings[row.key]}
                  onValueChange={(v) => toggle(row.key, v)}
                  disabled={busy !== null}
                  trackColor={{ false: colors.border, true: colors.primary }}
                  thumbColor={colors.card}
                />
              </View>
            </View>
          ))}

          <View style={{ height: 40 + insets.bottom }} />
        </ScrollView>
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  header: { paddingBottom: 16, paddingHorizontal: 20 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerTitle: { color: c.text, fontSize: 20, fontWeight: '700' },
  scroll: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },

  infoCard: { flexDirection: 'row', alignItems: 'flex-start', backgroundColor: c.surface, borderRadius: 10, padding: 12, marginBottom: 16, gap: 8 },
  infoText: { color: c.textDim, fontSize: 13, flex: 1, lineHeight: 18 },

  card: { backgroundColor: c.card, borderRadius: 16, padding: 20, marginBottom: 16, borderWidth: 1, borderColor: c.border },
  cardTitle: { color: c.text, fontSize: 17, fontWeight: '700', marginLeft: 10 },
  cardInfo: { color: c.textDim, fontSize: 13, lineHeight: 18, marginBottom: 12 },
  sectionHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 4 },
  toggleLabel: { color: c.text, fontSize: 14, fontWeight: '600' },
});
