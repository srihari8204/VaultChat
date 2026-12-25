// app/last-seen-privacy.tsx — Last Seen & Privacy.
//
// Wired to the REAL backend settings (/user/settings) that the server actually
// enforces: discoverable, last-seen visibility, read receipts, profile-photo
// visibility. Each toggle saves immediately and takes effect server-side. The
// earlier version stored richer-looking 3-way "everyone/contacts/nobody" radios
// in AsyncStorage that nothing read or enforced — those are gone.

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { StatusBar,
  View, Text, TouchableOpacity, StyleSheet, ScrollView,
  Platform, Alert, Switch, ActivityIndicator,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { getSettings, updateSettings, type UserSettings } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';

const TOP = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 44;

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

const ROWS: { key: keyof UserSettings; icon: any; title: string; info: string }[] = [
  { key: 'lastSeenVisible',     icon: 'time-outline',           title: 'Last Seen & Online', info: 'Let others see when you were last active and whether you are online.' },
  { key: 'readReceipts',        icon: 'checkmark-done-outline', title: 'Read Receipts',      info: 'Send read receipts. If off, you also stop seeing others’ read receipts.' },
  { key: 'profilePhotoVisible', icon: 'person-circle-outline',  title: 'Profile Photo',      info: 'Allow other people to see your profile photo.' },
  { key: 'discoverable',        icon: 'search-outline',         title: 'Discoverable',       info: 'Allow people to find you by your phone number or email.' },
];

export default function LastSeenPrivacyScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const [settings, setSettings] = useState<UserSettings | null>(null);
  const [busy, setBusy] = useState<keyof UserSettings | null>(null);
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
    if (!settings) return;
    const prev = settings;
    setSettings({ ...settings, [key]: value });   // optimistic
    setBusy(key);
    try {
      await updateSettings({ [key]: value } as Partial<UserSettings>);
    } catch (e: any) {
      setSettings(prev);                            // rollback on failure
      Alert.alert('Could not save', friendlyError(e, "Couldn't save that setting."));
    } finally {
      setBusy(null);
    }
  };

  return (
    <View style={s.root}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={s.header}>
        <View style={[s.headerRow, { marginTop: TOP }]}>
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
                  disabled={busy === row.key}
                  trackColor={{ false: colors.border, true: colors.primary }}
                  thumbColor={colors.card}
                />
              </View>
            </View>
          ))}

          <View style={{ height: 40 }} />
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
