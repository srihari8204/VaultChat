// app/whiteboard.tsx — Drawing Whiteboard
// Draw a sketch, then send it into the chat it was opened from or share it.
// Touch-based drawing with color picker, brush sizes, undo, clear

import { BRAND_ACCENT } from '../constants/theme';
import React, { useState, useRef , useMemo} from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, PanResponder,
  Alert, ActivityIndicator,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { captureRef } from 'react-native-view-shot';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';
import { sendMediaMessage } from '../lib/sendMedia';
import { friendlyError } from '../lib/friendlyError';


// The board is a fixed dark surface in both themes: the pens (white first) are
// chosen for it, and the eraser works by painting this same colour. It had
// become theme-coloured with a white eraser, so on a light theme the default
// pen was invisible and on a dark one the eraser drew white lines.
const CANVAS = '#0D1117';
// Each colour once: they are used as list keys, and a repeated one put the
// "selected" ring on two swatches.
const COLORS = ['#FFFFFF', '#FF3C6E', '#4A9FFF', BRAND_ACCENT, '#F59E0B', '#10B981', '#EC4899', '#22D3EE'];
const BRUSH_SIZES = [2, 4, 8, 14, 22];

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function WhiteboardScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ chatId?: string }>();
  const chatId = params.chatId ? String(params.chatId) : '';
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const canvasRef = useRef(null);
  const [paths, setPaths] = useState([]);
  const [currentPath, setCurrentPath] = useState([]);
  const [color, setColor] = useState('#FFFFFF');
  const [brushSize, setBrushSize] = useState(4);
  const [tool, setTool] = useState('pen');

  const pen = { color: tool === 'eraser' ? CANVAS : color, width: tool === 'eraser' ? brushSize * 3 : brushSize };

  // The PanResponder is created once, so its handlers only ever see the first
  // render's state. They read the stroke in progress and the current pen
  // through these refs instead — with the stale state the finished stroke was
  // never added to `paths`, which left Undo and Clear with nothing to remove.
  const currentPathRef = useRef([]);
  const penRef = useRef(pen);
  penRef.current = pen;

  const commitStroke = () => {
    const points = currentPathRef.current;
    currentPathRef.current = [];
    setCurrentPath([]);
    // A tap leaves one point, which draws nothing; storing it would make the
    // next Undo appear to do nothing.
    if (points.length > 1) setPaths(prev => [...prev, { points, ...penRef.current }]);
  };

  const panResponder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const { locationX, locationY } = e.nativeEvent;
      currentPathRef.current = [{ x: locationX, y: locationY }];
      setCurrentPath(currentPathRef.current);
    },
    onPanResponderMove: (e) => {
      const { locationX, locationY } = e.nativeEvent;
      currentPathRef.current = [...currentPathRef.current, { x: locationX, y: locationY }];
      setCurrentPath(currentPathRef.current);
    },
    onPanResponderRelease: commitStroke,
    onPanResponderTerminate: commitStroke,
  })).current;

  const undo = () => setPaths(prev => prev.slice(0, -1));
  const clear = () => {
    Alert.alert('Clear Canvas?', 'This will erase everything.', [
      { text: 'Cancel' },
      { text: 'Clear', style: 'destructive', onPress: () => setPaths([]) },
    ]);
  };

  // The header buttons are rendered by the navigator and keep the closure they
  // were given, so they read the stroke count from a ref.
  const pathCountRef = useRef(0);
  pathCountRef.current = paths.length;

  // Send into the chat (opened from its attach menu) or hand to the share sheet.
  // The picture is the user's own drawing, but it is headed for an encrypted
  // chat, so the rendered copy is not left behind in the cache.
  const exportDrawing = async (toChat) => {
    if (busyRef.current) return;
    if (!canvasRef.current || pathCountRef.current === 0) {
      Alert.alert('Nothing to send yet', 'Draw something first.');
      return;
    }
    busyRef.current = true;
    setBusy(true);
    let uri = null;
    try {
      uri = await captureRef(canvasRef.current, { format: 'png', quality: 1 });
      if (toChat) {
        await sendMediaMessage(chatId, 'image', { uri, filename: `whiteboard-${Date.now()}.png`, mime: 'image/png' });
        router.back();
      } else if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'image/png' });
      } else {
        Alert.alert('Sharing unavailable', "This device can't share files.");
      }
    } catch (e) {
      Alert.alert(toChat ? "Couldn't send" : "Couldn't share", friendlyError(e, 'Something went wrong with this drawing. Please try again.'));
    } finally {
      if (uri) FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
      busyRef.current = false;
      setBusy(false);
    }
  };

  // A stroke is drawn as joined segments. As one dot per touch sample, a quick
  // line came out as a row of separate dots.
  const renderPath = (pathData, idx) => {
    if (pathData.points.length < 2) return null;
    const w = pathData.width;
    return (
      <View key={idx} style={StyleSheet.absoluteFill} pointerEvents="none">
        {pathData.points.map((point, i) => {
          if (i === 0) return null;
          const prev = pathData.points[i - 1];
          const dx = point.x - prev.x;
          const dy = point.y - prev.y;
          const len = Math.sqrt(dx * dx + dy * dy);
          return (
            <View key={i} style={{
              position: 'absolute',
              left: (prev.x + point.x) / 2 - (len + w) / 2,
              top: (prev.y + point.y) / 2 - w / 2,
              width: len + w,
              height: w,
              borderRadius: w / 2,
              backgroundColor: pathData.color,
              transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
            }} />
          );
        })}
      </View>
    );
  };

  return (
    <>
      <Stack.Screen options={{ headerShown: true, headerStyle: { backgroundColor: colors.bg }, headerTintColor: colors.text, headerShadowVisible: false, title: 'Whiteboard', headerTitleAlign: 'center',
        headerRight: () => (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 16, marginRight: 8 }}>
            <TouchableOpacity onPress={undo} hitSlop={10} disabled={busy}><Text style={{ color: colors.primary, fontSize: 13, fontWeight: '700' }}>Undo</Text></TouchableOpacity>
            <TouchableOpacity onPress={() => exportDrawing(false)} hitSlop={10} disabled={busy}><Text style={{ color: colors.primary, fontSize: 13, fontWeight: '700' }}>Share</Text></TouchableOpacity>
            {/* Opened from a chat's attach menu: the drawing can go straight
                into that chat. It could only reach the system share sheet. */}
            {!!chatId && (busy
              ? <ActivityIndicator size="small" color={BRAND_ACCENT} />
              : <TouchableOpacity onPress={() => exportDrawing(true)} hitSlop={10}><Text style={{ color: BRAND_ACCENT, fontSize: 13, fontWeight: '800' }}>Send</Text></TouchableOpacity>)}
          </View>
        ),
      }} />
      <View style={s.container}>

        {/* Canvas */}
        <View ref={canvasRef} collapsable={false} style={s.canvas} {...panResponder.panHandlers}>
          {paths.map((p, i) => renderPath(p, i))}
          {currentPath.length > 0 && renderPath({ points: currentPath, ...pen }, 'current')}
        </View>

        {/* Toolbar */}
        <View style={[s.toolbar, { paddingBottom: 12 + insets.bottom }]}>
          {/* Tools */}
          <View style={s.toolRow}>
            <TouchableOpacity style={[s.toolBtn, tool === 'pen' && s.toolActive]} onPress={() => setTool('pen')}>
              <Text style={s.toolTxt}>{"\u270F\uFE0F"}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[s.toolBtn, tool === 'eraser' && s.toolActive]} onPress={() => setTool('eraser')}>
              <Text style={s.toolTxt}>{"\uD83E\uDDF9"}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={s.toolBtn} onPress={clear}>
              <Text style={s.toolTxt}>{"\uD83D\uDDD1\uFE0F"}</Text>
            </TouchableOpacity>
          </View>

          {/* Colors */}
          <View style={s.colorRow}>
            {COLORS.map(c => (
              <TouchableOpacity key={c} style={[s.colorDot, { backgroundColor: c }, color === c && s.colorActive]}
                onPress={() => { setColor(c); setTool('pen'); }} />
            ))}
          </View>

          {/* Brush sizes */}
          <View style={s.brushRow}>
            {BRUSH_SIZES.map(sz => (
              <TouchableOpacity key={sz} style={[s.brushBtn, brushSize === sz && s.brushActive]} onPress={() => setBrushSize(sz)}>
                <View style={[s.brushDot, { width: sz, height: sz, borderRadius: sz / 2 }]} />
              </TouchableOpacity>
            ))}
          </View>
        </View>
      </View>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  canvas: { flex: 1, backgroundColor: CANVAS, overflow: 'hidden' },
  toolbar: { backgroundColor: '#161B22', padding: 12, borderTopWidth: 1, borderTopColor: '#21262D' },
  toolRow: { flexDirection: 'row', justifyContent: 'center', gap: 16, marginBottom: 12 },
  toolBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: '#21262D', justifyContent: 'center', alignItems: 'center' },
  toolActive: { backgroundColor: '#4A9FFF33', borderWidth: 2, borderColor: '#4A9FFF' },
  toolTxt: { fontSize: 18 },
  colorRow: { flexDirection: 'row', justifyContent: 'center', gap: 10, marginBottom: 12 },
  colorDot: { width: 28, height: 28, borderRadius: 14 },
  colorActive: { borderWidth: 3, borderColor: '#fff', transform: [{ scale: 1.15 }] },
  brushRow: { flexDirection: 'row', justifyContent: 'center', gap: 16 },
  brushBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#21262D', justifyContent: 'center', alignItems: 'center' },
  brushActive: { backgroundColor: '#4A9FFF33', borderWidth: 1, borderColor: '#4A9FFF' },
  brushDot: { backgroundColor: '#fff' },
});
