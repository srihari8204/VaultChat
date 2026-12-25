// app/notification-sounds.tsx — Notifications & Sounds settings.
//
// Controls in-app message tones, call ringtone (with preview) and call
// vibration. Theme-aware (light + dark). Prefs persist via lib/sounds.
//
// Only what the platform really honours is offered: on Android a call rings
// with the phone's own ringtone (natively, so it also works when the app is
// closed), and the vibration switch only has an effect on Android.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, Switch, Platform } from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';
import {
  getSoundPrefs, setSoundPrefs, previewRingtone, stopRingtone, usesSystemRingtone, RINGTONES, type SoundPrefs,
} from '../lib/sounds';

export default function NotificationSoundsScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const [prefs, setPrefs] = useState<SoundPrefs | null>(null);
  const open = useRef(true);

  useEffect(() => {
    open.current = true;
    getSoundPrefs().then((p) => { if (open.current) setPrefs(p); });
    // Leaving the screen ends a preview, including one that is still loading.
    return () => { open.current = false; stopRingtone(); };
  }, []);

  const patch = async (p: Partial<SoundPrefs>) => {
    const next = await setSoundPrefs(p);
    if (open.current) setPrefs(next);
  };

  const pickRingtone = async (id: string) => {
    await patch({ ringtone: id });
    if (open.current) previewRingtone(id);   // play it once so they hear the choice
  };

  // The bundled tones are only what rings on platforms without the native
  // system-ringtone player; the vibration switch only does anything on Android.
  const systemRing = usesSystemRingtone();
  const showVibrate = Platform.OS === 'android';

  if (!prefs) return <View style={s.root} />;

  return (
    <View style={s.root}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={[s.header, { paddingTop: insets.top + 10 }]}>
        <TouchableOpacity onPress={() => router.back()} style={s.iconBtn} hitSlop={8}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Notifications & Sounds</Text>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 40 + insets.bottom }}>
        {/* Message tones */}
        <Text style={s.section}>MESSAGES</Text>
        <View style={s.row}>
          <Ionicons name="musical-notes-outline" size={22} color={colors.text} />
          <View style={s.rowBody}>
            <Text style={s.rowTitle}>In-app message sounds</Text>
            <Text style={s.rowSub}>Play a tone when you send or receive a message while the app is open</Text>
          </View>
          <Switch
            value={prefs.messageSounds}
            onValueChange={(v) => patch({ messageSounds: v })}
            trackColor={{ true: colors.primary, false: colors.border }}
            thumbColor="#fff"
          />
        </View>

        {/* Calls. One heading for the whole group, and every platform has at
            least the ringtone row under it — a heading is never left empty. */}
        <Text style={s.section}>CALLS</Text>
        {showVibrate && (
          <View style={s.row}>
            <Ionicons name="phone-portrait-outline" size={22} color={colors.text} />
            <View style={s.rowBody}>
              <Text style={s.rowTitle}>Vibrate on incoming call</Text>
              <Text style={s.rowSub}>For calls that arrive while VaultChat is open. When it is closed, your phone’s own settings decide.</Text>
            </View>
            <Switch
              value={prefs.vibrate}
              onValueChange={(v) => patch({ vibrate: v })}
              trackColor={{ true: colors.primary, false: colors.border }}
              thumbColor="#fff"
            />
          </View>
        )}

        {!systemRing && <Text style={s.subhead}>Ringtone for calls that arrive while VaultChat is open</Text>}
        {systemRing ? (
          <View style={s.row}>
            <Ionicons name="musical-note-outline" size={22} color={colors.text} />
            <View style={s.rowBody}>
              <Text style={s.rowTitle}>Your phone’s ringtone</Text>
              <Text style={s.rowSub}>Incoming calls ring with the ringtone set on this phone. To change it, use your phone’s sound settings.</Text>
            </View>
          </View>
        ) : RINGTONES.map(rt => {
          const on = prefs.ringtone === rt.id;
          return (
            <TouchableOpacity key={rt.id} style={s.row} onPress={() => pickRingtone(rt.id)} activeOpacity={0.7}
              accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={`${rt.name} ringtone`}>
              <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={22} color={on ? colors.primary : colors.textDim} />
              <View style={s.rowBody}>
                <Text style={s.rowTitle}>{rt.name}</Text>
              </View>
              <Ionicons name="play-circle-outline" size={24} color={colors.textDim} />
            </TouchableOpacity>
          );
        })}

        <Text style={s.note}>
          Notifications when the app is closed use your phone’s system notification sound.
          {Platform.OS === 'android' ? ' To give one chat a different sound, open that chat’s menu and choose “Notification sound”.' : ''}
        </Text>
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingBottom: 12, backgroundColor: c.bg, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border, gap: 8 },
  iconBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '700' },

  section: { color: c.textDim, fontSize: 11, fontWeight: '800', letterSpacing: 1, paddingHorizontal: 18, paddingTop: 18, paddingBottom: 8 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 18, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.separator },
  rowBody: { flex: 1 },
  rowTitle: { color: c.text, fontSize: 15, fontWeight: '600' },
  rowSub: { color: c.textDim, fontSize: 12, marginTop: 2, lineHeight: 16 },
  subhead: { color: c.textDim, fontSize: 12, lineHeight: 16, paddingHorizontal: 18, paddingTop: 12, paddingBottom: 4 },

  note: { color: c.textFaint, fontSize: 12, lineHeight: 17, paddingHorizontal: 18, paddingTop: 20 },
});
