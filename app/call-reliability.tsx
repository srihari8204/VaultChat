// app/call-reliability.tsx — "Calls may not ring?" survival guide.
//
// Prompts for battery-optimization exemption and deep-links to the OEM auto-start
// page, with a per-manufacturer step list + an "I've done this" confirmation.

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { View, Text, ScrollView, TouchableOpacity, StyleSheet, Platform, AppState } from 'react-native';
import { useRouter, Stack } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';
import {
  requestIgnoreBatteryOptimizations, openAutoStartSettings, oemInstructions, type OemStep,
} from '../lib/batteryOptimization';

export default function CallReliabilityScreen() {
  const { colors } = useTheme();
  const S = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const isAndroid = Platform.OS === 'android';
  const [oem, setOem] = useState<OemStep | null>(null);
  const [battOk, setBattOk] = useState(false);
  const [autoOk, setAutoOk] = useState(false);

  useEffect(() => {
    let alive = true;
    oemInstructions().then(o => { if (alive) setOem(o); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  // Step 1 is ticked from what Android reports, not from the button having been
  // pressed: the system dialog returns nothing, so pressing "Allow" used to
  // tick it even when the user had just refused.
  const readBattery = useCallback(async () => {
    if (!isAndroid) return;
    try {
      const Battery = await import('expo-battery');
      setBattOk(!(await Battery.isBatteryOptimizationEnabledAsync()));
    } catch { /* not available in this build: the step stays unticked */ }
  }, [isAndroid]);

  useEffect(() => {
    readBattery();
    // Also on the way back from the system settings pages.
    const sub = AppState.addEventListener('change', st => { if (st === 'active') readBattery(); });
    return () => sub.remove();
  }, [readBattery]);

  return (
    <View style={S.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={8} style={S.hBtn}><Ionicons name="arrow-back" size={24} color={colors.text} /></TouchableOpacity>
        <Text style={S.title}>Call reliability</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 40 }}>
        <Text style={S.intro}>
          To make sure calls ring even when VaultChat is closed, allow it to run in the background. This is required on most
          Android phones.
        </Text>

        {/* These are Android system settings; elsewhere the buttons did nothing
            and "Allow" still ticked the step. */}
        {!isAndroid && (
          <View style={S.card}>
            <Text style={[S.cardBody, { marginBottom: 0 }]}>These settings only exist on Android phones. There is nothing to change on this device.</Text>
          </View>
        )}

        {/* Step 1 — battery optimization */}
        {isAndroid && <View style={S.card}>
          <View style={S.cardHead}>
            <Ionicons name={battOk ? 'checkmark-circle' : 'battery-charging-outline'} size={22} color={battOk ? colors.online : colors.text} />
            <Text style={S.cardTitle}>1. Ignore battery optimization</Text>
          </View>
          <Text style={S.cardBody}>Lets VaultChat receive a call while the app is closed or the screen is off.</Text>
          <TouchableOpacity style={[S.btn, battOk && { opacity: 0.5 }]} disabled={battOk} onPress={async () => { await requestIgnoreBatteryOptimizations(); readBattery(); }}>
            <Text style={S.btnTxt}>{battOk ? 'Allowed' : 'Allow'}</Text>
          </TouchableOpacity>
        </View>}

        {/* Step 2 — OEM auto-start */}
        {isAndroid && oem && (
          <View style={S.card}>
            <View style={S.cardHead}>
              <Ionicons name={autoOk ? 'checkmark-circle' : 'rocket-outline'} size={22} color={autoOk ? colors.online : colors.text} />
              <Text style={S.cardTitle}>2. {oem.title}</Text>
            </View>
            {oem.steps.map((s, i) => (
              <View key={i} style={S.stepRow}>
                <Text style={S.stepNum}>{i + 1}</Text>
                <Text style={S.stepTxt}>{s}</Text>
              </View>
            ))}
            <TouchableOpacity style={S.btn} onPress={async () => { await openAutoStartSettings(); }}>
              <Text style={S.btnTxt}>Open settings</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[S.btn, S.btnGhost]} onPress={() => setAutoOk(true)}>
              <Text style={[S.btnTxt, { color: colors.primary }]}>I&apos;ve done this</Text>
            </TouchableOpacity>
          </View>
        )}

        {isAndroid && battOk && autoOk && (
          <View style={S.okBar}>
            <Ionicons name="shield-checkmark" size={18} color={colors.online} />
            <Text style={S.okTxt}>You&apos;re set — calls should ring even when VaultChat is closed.</Text>
          </View>
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingTop: 54, paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  hBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  title: { color: c.text, fontSize: 18, fontWeight: '700' },
  intro: { color: c.textDim, fontSize: 14, lineHeight: 20, marginBottom: 16 },
  card: { backgroundColor: c.card, borderRadius: 14, padding: 14, marginBottom: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 6 },
  cardTitle: { color: c.text, fontSize: 16, fontWeight: '700', flex: 1 },
  cardBody: { color: c.textDim, fontSize: 13, lineHeight: 18, marginBottom: 10 },
  stepRow: { flexDirection: 'row', gap: 10, marginBottom: 8 },
  stepNum: { color: c.primary, fontSize: 13, fontWeight: '800', width: 16 },
  stepTxt: { color: c.text, fontSize: 13, lineHeight: 18, flex: 1 },
  btn: { marginTop: 6, backgroundColor: c.primary, borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
  btnGhost: { backgroundColor: 'transparent' },
  btnTxt: { color: '#fff', fontSize: 15, fontWeight: '800' },
  okBar: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderRadius: 12, backgroundColor: 'rgba(46,160,67,0.12)' },
  okTxt: { color: c.text, fontSize: 13, flex: 1 },
});
