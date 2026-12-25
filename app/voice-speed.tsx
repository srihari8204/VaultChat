// app/voice-speed.tsx
// Voice Message Speed Controller component
// Provides 1x, 1.5x, 2x playback for voice messages

import { AppText as Text, AuroraBackground } from '../components/ui';
import { Audio } from 'expo-av';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { Stack, useLocalSearchParams } from 'expo-router';
import React, { useEffect, useRef, useState , useMemo} from 'react';
import {
  Animated, StyleSheet, ScrollView, TouchableOpacity, View,
} from 'react-native';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';

const SPEEDS = [0.5, 1, 1.25, 1.5, 2];

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function VoiceSpeedPlayer() {
  const { colors } = useTheme();
  const st = useS();
  const { uri, duration: durParam, senderName } = useLocalSearchParams<{
    uri: string; duration?: string; senderName?: string;
  }>();

  const [isPlaying, setIsPlaying] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [position, setPosition] = useState(0);
  const [duration, setDuration] = useState(parseInt(durParam || '0') || 0);
  const soundRef = useRef<Audio.Sound | null>(null);
  const [failed, setFailed] = useState(false);
  const speedRef = useRef(speed);
  speedRef.current = speed;
  const endedRef = useRef(false);
  const progressAnim = useRef(new Animated.Value(0)).current;

  // Waveform bars (simulated)
  const bars = useRef(Array.from({ length: 40 }, () => Math.random() * 0.7 + 0.3)).current;

  useEffect(() => {
    const onPlaybackUpdateInEffect = (status: any) => {
      if (!status.isLoaded) return;
      const pos = Math.floor((status.positionMillis || 0) / 1000);
      setPosition(pos);
      setIsPlaying(status.isPlaying);
      if (status.durationMillis) {
        const pct = status.positionMillis / status.durationMillis;
        progressAnim.setValue(pct);
      }
      if (status.didJustFinish) {
        endedRef.current = true;
        setIsPlaying(false);
        setPosition(0);
        progressAnim.setValue(0);
      }
    };
    // Loaded once per message. It used to be loaded again on every speed change
    // (speed was a dependency), which stopped playback and threw the position
    // away; the speed chips set the rate on the loaded sound instead.
    let cancel = false;
    let mine: Audio.Sound | null = null;
    const loadAudio = async () => {
      if (!uri) { setFailed(true); return; }
      try {
        const { sound, status } = await Audio.Sound.createAsync(
          { uri: uri as string },
          { shouldPlay: false, rate: speedRef.current, shouldCorrectPitch: true },
          onPlaybackUpdateInEffect
        );
        // Left the screen while it was loading: never handed to the cleanup below.
        if (cancel) { sound.unloadAsync().catch(() => {}); return; }
        mine = sound;
        setFailed(false);
        soundRef.current = sound;
        if (status.isLoaded && status.durationMillis) {
          setDuration(Math.floor(status.durationMillis / 1000));
        }
      } catch { if (!cancel) setFailed(true); }
    };
    loadAudio();
    return () => {
      cancel = true;
      mine?.unloadAsync().catch(() => {});
      if (soundRef.current === mine) soundRef.current = null;
    };
  }, [uri, progressAnim]);

  const togglePlay = async () => {
    if (!soundRef.current) return;
    try {
      if (isPlaying) {
        await soundRef.current.pauseAsync();
      } else if (endedRef.current) {
        // Finished: the position stays at the end, where Play does nothing.
        endedRef.current = false;
        await soundRef.current.replayAsync();
      } else {
        await soundRef.current.playAsync();
      }
    } catch { /* the sound was unloaded under us */ }
  };

  const skip = async (secs: number) => {
    if (!soundRef.current) return;
    try {
      const status = await soundRef.current.getStatusAsync();
      if (status.isLoaded) {
        const newPos = Math.max(0, Math.min((status.positionMillis || 0) + secs * 1000, status.durationMillis || 0));
        endedRef.current = false;
        await soundRef.current.setPositionAsync(newPos);
      }
    } catch { /* the sound was unloaded under us */ }
  };

  const fmt = (s: number) => `${Math.floor(s / 60)}:${(s % 60).toString().padStart(2, '0')}`;

  const progressWidth = progressAnim.interpolate({ inputRange: [0, 1], outputRange: ['0%', '100%'] });

  return (
    <>
      <Stack.Screen options={{
        headerShown: true, /* the root Stack sets headerShown:false app-wide, so the options below were inert and this screen had no back control at all */ 
        title: 'Voice Message',
        headerStyle: { backgroundColor: colors.glassSoft },
        headerTintColor: colors.text,
      }} />
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <AuroraBackground />
        <ScrollView contentContainerStyle={st.screen}>
        <View style={st.card}>
          {/* Sender */}
          <Text style={st.sender}>{senderName || 'Voice Message'}</Text>
          {/* A message that would not load left working-looking controls that
              did nothing. */}
          {failed && <Text style={st.failed}>This voice message couldn&apos;t be loaded.</Text>}

          {/* Waveform */}
          <View style={st.waveform}>
            {bars.map((h, i) => {
              const activeIdx = duration > 0 ? Math.floor((position / duration) * bars.length) : 0;
              return (
                <View
                  key={i}
                  style={[st.bar, {
                    height: h * 60,
                    backgroundColor: i <= activeIdx ? '#4A9FFF' : colors.glassStroke,
                  }]}
                />
              );
            })}
          </View>

          {/* Progress bar */}
          <View style={st.progressBg}>
            <Animated.View style={[st.progressFill, { width: progressWidth }]} />
          </View>

          {/* Time */}
          <View style={st.timeRow}>
            <Text style={st.time}>{fmt(position)}</Text>
            <Text style={st.time}>{fmt(duration)}</Text>
          </View>

          {/* Controls */}
          <View style={st.controls}>
            <TouchableOpacity onPress={() => skip(-10)} style={st.skipBtn}>
              <Text style={st.skipTxt}>-10s</Text>
            </TouchableOpacity>

            <TouchableOpacity accessibilityRole="button" accessibilityLabel={isPlaying ? 'Pause' : 'Play'} onPress={togglePlay} style={st.playBtn}>
              <LinearGradient colors={[colors.accentDeep, colors.accentDeep]} style={st.playGrad}>
                <Ionicons name={isPlaying ? 'pause' : 'play'} size={26} color="#fff" />
              </LinearGradient>
            </TouchableOpacity>

            <TouchableOpacity onPress={() => skip(10)} style={st.skipBtn}>
              <Text style={st.skipTxt}>+10s</Text>
            </TouchableOpacity>
          </View>

          {/* Speed selector */}
          <View style={st.speedRow}>
            {SPEEDS.map(s => (
              <TouchableOpacity
                key={s}
                style={[st.speedChip, speed === s && st.speedChipActive]}
                onPress={() => {
                  setSpeed(s);
                  soundRef.current?.setRateAsync(s, true).catch(() => {});
                }}
              >
                <Text style={[st.speedTxt, speed === s && st.speedTxtActive]}>{s}x</Text>
              </TouchableOpacity>
            ))}
          </View>
        </View>

        {/* Info */}
        <View style={st.infoCard}>
          <Text style={{ color: colors.textDim, fontSize: 12 }}>
            🔐 Voice messages are encrypted in transit — end-to-end coverage is rolling out
          </Text>
        </View>
        </ScrollView>
      </View>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flexGrow: 1, backgroundColor: 'transparent', justifyContent: 'center', padding: 20 },
  card: { backgroundColor: c.glass, borderRadius: 24, padding: 24, borderWidth: 1, borderColor: c.glassStroke },
  sender: { color: c.text, fontSize: 18, fontWeight: '800', textAlign: 'center', marginBottom: 20 },
  failed: { color: c.danger, fontSize: 13, textAlign: 'center', marginTop: -10, marginBottom: 16 },
  waveform: {
    // layout-exempt: draws fixed-width bars, no text — height is the drawing.
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', height: 60, gap: 2, marginBottom: 16,
  },
  bar: { width: 4, borderRadius: 2 },
  progressBg: { height: 4, backgroundColor: c.glassStroke, borderRadius: 2, overflow: 'hidden', marginBottom: 8 },
  progressFill: { height: 4, backgroundColor: '#4A9FFF', borderRadius: 2 },
  timeRow: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 20 },
  time: { color: c.textDim, fontSize: 12, fontFamily: 'monospace' },
  controls: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 24, marginBottom: 20 },
  skipBtn: { width: 50, height: 50, borderRadius: 25, backgroundColor: c.glassSoft, justifyContent: 'center', alignItems: 'center' },
  skipTxt: { color: c.textDim, fontSize: 12, fontWeight: '700' },
  playBtn: { width: 70, height: 70, borderRadius: 35, overflow: 'hidden' },
  playGrad: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  playIcon: { fontSize: 28, color: c.text },
  speedRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8 },
  speedChip: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16, paddingVertical: 8, borderRadius: 20, backgroundColor: c.glassSoft, borderWidth: 1, borderColor: c.glassStroke },
  speedChipActive: { backgroundColor: '#4A9FFF22', borderColor: '#4A9FFF' },
  speedTxt: { color: c.textDim, fontSize: 13, fontWeight: '700' },
  speedTxtActive: { color: c.accentOn },
  infoCard: { marginTop: 16, alignItems: 'center' },
});
