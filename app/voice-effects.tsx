// app/voice-effects.tsx — Voice Effects for Calls & Messages
// Change voice pitch, speed, reverb for privacy or fun
// Record preview with effect applied before sending

import { friendlyError } from '../lib/friendlyError';
import { BRAND_ACCENT, type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet,
  Animated, Dimensions, Alert, ScrollView, Platform,
} from 'react-native';
import { Stack } from 'expo-router';
import { Audio } from 'expo-av';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { width: SW } = Dimensions.get('window');

const EFFECTS = [
  { id: 'none', name: 'Normal', icon: '\uD83C\uDFA4', desc: 'Your natural voice', pitch: 1.0, rate: 1.0, color: '#6B7280' },
  { id: 'deep', name: 'Deep Voice', icon: '\uD83D\uDC3B', desc: 'Lower pitch for a deeper tone', pitch: 0.7, rate: 0.95, color: BRAND_ACCENT },
  { id: 'high', name: 'High Voice', icon: '\uD83D\uDC3F\uFE0F', desc: 'Higher pitch, chipmunk style', pitch: 1.5, rate: 1.05, color: '#F59E0B' },
  { id: 'robot', name: 'Robot', icon: '\uD83E\uDD16', desc: 'Robotic metallic voice', pitch: 0.85, rate: 0.8, color: '#4A9FFF' },
  { id: 'whisper', name: 'Whisper', icon: '\uD83E\uDD2B', desc: 'Quiet breathy whisper', pitch: 1.1, rate: 0.7, color: '#8B949E' },
  { id: 'fast', name: 'Speed Up', icon: '\u26A1', desc: 'Faster playback', pitch: 1.0, rate: 1.5, color: BRAND_ACCENT },
  { id: 'slow', name: 'Slow Mo', icon: '\uD83D\uDC22', desc: 'Dramatic slow motion', pitch: 1.0, rate: 0.5, color: '#EC4899' },
  { id: 'echo', name: 'Echo', icon: '\uD83C\uDF0A', desc: 'Echoing cave effect', pitch: 0.95, rate: 0.9, color: '#A78BFA' },
  { id: 'alien', name: 'Alien', icon: '\uD83D\uDC7D', desc: 'Extraterrestrial voice', pitch: 1.8, rate: 0.85, color: '#22D3EE' },
  { id: 'giant', name: 'Giant', icon: '\uD83E\uDDD4', desc: 'Booming giant voice', pitch: 0.5, rate: 0.8, color: '#EF4444' },
];

const SETTINGS_KEY = 'vc_voice_effect';

export default function VoiceEffectsScreen() {
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);
  const [selected, setSelected] = useState('none');
  const [recording, setRecording] = useState(null);
  const [recordedUri, setRecordedUri] = useState(null);
  const [playing, setPlaying] = useState(false);
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const soundRef = useRef(null);
  const recordingRef = useRef(null);
  const startingRef = useRef(false);

  useEffect(() => {
    (async () => {
      const saved = await AsyncStorage.getItem(SETTINGS_KEY).catch(() => null);
      if (saved && EFFECTS.some(e => e.id === saved)) setSelected(saved);
    })();
  }, []);

  // Leaving the screen mid-recording left the microphone recording, and a
  // preview kept playing, with nothing on screen to stop either.
  useEffect(() => () => {
    recordingRef.current?.stopAndUnloadAsync().catch(() => {});
    recordingRef.current = null;
    soundRef.current?.unloadAsync().catch(() => {});
    Audio.setAudioModeAsync({ allowsRecordingIOS: false }).catch(() => {});
  }, []);

  useEffect(() => {
    if (recording) {
      const pulse = Animated.loop(Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 1.3, duration: 500, useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 500, useNativeDriver: true }),
      ]));
      pulse.start();
      return () => pulse.stop();
    }
  }, [recording, pulseAnim]);

  const startRecord = async () => {
    if (Platform.OS === 'web') { Alert.alert('Not supported', 'Recording is not available on web'); return; }
    // A second tap while the first is still asking for permission would try to
    // prepare a second recorder, which throws.
    if (startingRef.current || recordingRef.current) return;
    startingRef.current = true;
    try {
      const { granted } = await Audio.requestPermissionsAsync();
      if (!granted) { Alert.alert('Permission needed', 'Allow microphone access to record a preview.'); return; }
      if (soundRef.current) { await soundRef.current.unloadAsync().catch(() => {}); soundRef.current = null; setPlaying(false); }
      await Audio.setAudioModeAsync({ allowsRecordingIOS: true, playsInSilentModeIOS: true });
      const { recording: rec } = await Audio.Recording.createAsync(Audio.RecordingOptionsPresets.HIGH_QUALITY);
      recordingRef.current = rec;
      setRecording(rec);
    } catch (e) { Alert.alert('Error', friendlyError(e, "Couldn't start recording.")); }
    finally { startingRef.current = false; }
  };

  const stopRecord = async () => {
    const rec = recordingRef.current;
    if (!rec) return;
    recordingRef.current = null;
    setRecording(null);
    try {
      await rec.stopAndUnloadAsync();
      setRecordedUri(rec.getURI());
    } catch (e) {
      Alert.alert('Error', friendlyError(e, "Couldn't save that recording. Try again."));
    } finally {
      // Back to playback routing: on iOS the preview otherwise plays through
      // the earpiece.
      Audio.setAudioModeAsync({ allowsRecordingIOS: false, playsInSilentModeIOS: true }).catch(() => {});
    }
  };

  const playPreview = async () => {
    if (!recordedUri) return;
    try {
      if (soundRef.current) await soundRef.current.unloadAsync();
      const effect = EFFECTS.find(e => e.id === selected);
      const { sound } = await Audio.Sound.createAsync(
        { uri: recordedUri },
        { shouldPlay: true, rate: effect?.rate || 1.0, pitchCorrectionQuality: Audio.PitchCorrectionQuality.High },
        // isLoaded narrows the AVPlaybackStatus union — the error variant has no
        // didJustFinish, so reading it unguarded was undefined at runtime.
        (st) => { if (st.isLoaded && st.didJustFinish) setPlaying(false); }
      );
      soundRef.current = sound;
      setPlaying(true);
    } catch (e) { setPlaying(false); Alert.alert('Error', friendlyError(e, "Couldn't play the preview.")); }
  };

  const pick = (effectId) => {
    setSelected(effectId);
    AsyncStorage.setItem(SETTINGS_KEY, effectId).catch(() => {});
  };

  const currentEffect = EFFECTS.find(e => e.id === selected);

  return (
    <>
      <Stack.Screen options={{ headerShown: true, title: 'Voice Effects', headerTitleAlign: 'center', headerStyle: { backgroundColor: colors.bg }, headerTintColor: colors.text, headerShadowVisible: false }} />
      <ScrollView style={s.container}>

        {/* Preview area */}
        <View style={s.previewCard}>
          <Text style={{ fontSize: 40 }}>{currentEffect?.icon}</Text>
          <Text style={[s.effectName, { color: currentEffect?.color }]}>{currentEffect?.name}</Text>
          <Text style={s.effectDesc}>{currentEffect?.desc}</Text>

          {/* Record button */}
          <View style={s.recordRow}>
            {!recording ? (
              <TouchableOpacity style={s.recordBtn} onPress={startRecord}>
                <Text style={s.recordTxt}>{"\uD83C\uDF99\uFE0F Record a preview"}</Text>
              </TouchableOpacity>
            ) : (
              <Animated.View style={{ transform: [{ scale: pulseAnim }] }}>
                <TouchableOpacity style={[s.recordBtn, { backgroundColor: '#FF3C6E' }]} onPress={stopRecord}>
                  <Text style={s.recordTxt}>{"\u23F9 Stop Recording"}</Text>
                </TouchableOpacity>
              </Animated.View>
            )}
          </View>

          {recordedUri && (
            <View style={s.playRow}>
              <TouchableOpacity style={s.playBtn} onPress={playPreview} disabled={playing}>
                <Text style={s.playTxt}>{playing ? '\uD83D\uDD0A Playing...' : '\u25B6\uFE0F Play with Effect'}</Text>
              </TouchableOpacity>
            </View>
          )}
          {/* "Use in Calls" was here. It saved a setting and said the effect
              "will be used during calls", but nothing in the call path reads
              it: calls always carry your own voice. */}
          <Text style={s.previewNote}>Preview only. Effects change playback speed and are not applied to calls or sent messages.</Text>
        </View>

        {/* Effect grid */}
        <Text style={s.sectionTitle}>CHOOSE EFFECT</Text>
        <View style={s.grid}>
          {EFFECTS.map(e => (
            <TouchableOpacity key={e.id}
              style={[s.effectCard, selected === e.id && { borderColor: e.color, backgroundColor: e.color + '15' }]}
              onPress={() => pick(e.id)}>
              <Text style={{ fontSize: 28 }}>{e.icon}</Text>
              <Text style={[s.gridName, selected === e.id && { color: e.color }]}>{e.name}</Text>
              <Text style={s.gridDesc}>{e.desc}</Text>
              {e.id !== 'none' && (
                <View style={s.paramRow}>
                  <Text style={s.paramTxt}>P:{e.pitch}x</Text>
                  <Text style={s.paramTxt}>S:{e.rate}x</Text>
                </View>
              )}
            </TouchableOpacity>
          ))}
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg, padding: 16 },
  previewCard: { backgroundColor: c.card, borderRadius: 20, padding: 24, alignItems: 'center', marginBottom: 16, borderWidth: 1, borderColor: c.border },
  effectName: { fontSize: 22, fontWeight: '900', marginTop: 8 },
  effectDesc: { color: c.textDim, fontSize: 13, marginTop: 4 },
  recordRow: { marginTop: 20 },
  recordBtn: { backgroundColor: '#A78BFA', borderRadius: 30, paddingVertical: 14, paddingHorizontal: 32 },
  recordTxt: { color: '#000', fontSize: 14, fontWeight: '800' },
  playRow: { flexDirection: 'row', gap: 10, marginTop: 12 },
  playBtn: { backgroundColor: BRAND_ACCENT, borderRadius: 12, paddingVertical: 10, paddingHorizontal: 16 },
  playTxt: { color: '#000', fontSize: 12, fontWeight: '700' },
  previewNote: { color: c.textDim, fontSize: 11, textAlign: 'center', marginTop: 14, lineHeight: 16 },
  sectionTitle: { color: c.textDim, fontSize: 11, fontWeight: '800', letterSpacing: 1, marginBottom: 8 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  effectCard: { width: (SW - 48) / 2, backgroundColor: c.card, borderRadius: 14, padding: 14, borderWidth: 1, borderColor: c.border, alignItems: 'center' },
  gridName: { color: c.text, fontSize: 13, fontWeight: '700', marginTop: 6 },
  gridDesc: { color: c.textDim, fontSize: 10, marginTop: 2, textAlign: 'center' },
  paramRow: { flexDirection: 'row', gap: 8, marginTop: 6 },
  paramTxt: { color: c.textDim, fontSize: 9, fontWeight: '700' },
});
