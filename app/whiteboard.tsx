// app/whiteboard.tsx — Drawing Whiteboard
// Draw sketches, annotate, share in chat
// Touch-based drawing with color picker, brush sizes, undo, clear

import { BRAND_ACCENT, type Palette } from '../constants/theme';
import React, { useState, useRef , useMemo, useEffect} from 'react';
import { View, Text, TouchableOpacity, StyleSheet, PanResponder, Alert, ActivityIndicator } from 'react-native';
import { useTheme } from '../lib/theme';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { captureRef } from 'react-native-view-shot';
import * as Sharing from 'expo-sharing';
import * as FileSystem from 'expo-file-system/legacy';
import { AuroraBackground } from '../components/ui';
import { enqueueMedia } from '../lib/mediaOutbox';
import { friendlyError } from '../lib/friendlyError';
import { CANVAS_BG, DEFAULT_INK, commitWhiteboardPath, strokeSegment, type Tool } from '../lib/whiteboardStroke';


const COLORS = [DEFAULT_INK, '#FF3C6E', '#4A9FFF', BRAND_ACCENT, '#F59E0B', '#A78BFA', '#FFFFFF', '#EC4899', '#8B5CF6'];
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
  const { chatId } = useLocalSearchParams<{ chatId?: string }>();
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const canvasRef = useRef(null);
  const [paths, setPaths] = useState([]);
  const [currentPath, setCurrentPath] = useState([]);
  const [color, setColor] = useState(DEFAULT_INK);
  const [brushSize, setBrushSize] = useState(4);
  const [tool, setTool] = useState<Tool>('pen');
  const currentPathRef = useRef(currentPath);
  const colorRef = useRef(color);
  const brushSizeRef = useRef(brushSize);
  const toolRef = useRef(tool);

  useEffect(() => { colorRef.current = color; }, [color]);
  useEffect(() => { brushSizeRef.current = brushSize; }, [brushSize]);
  useEffect(() => { toolRef.current = tool; }, [tool]);

  const commitStroke = () => {
    const committed = commitWhiteboardPath(
      currentPathRef.current, toolRef.current, colorRef.current, brushSizeRef.current);
    if (committed) setPaths(prev => [...prev, committed]);
    currentPathRef.current = [];
    setCurrentPath([]);
  };

  const panResponder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: (e) => {
      const { locationX, locationY } = e.nativeEvent;
      const next = [{ x: locationX, y: locationY }];
      currentPathRef.current = next;
      setCurrentPath(next);
    },
    onPanResponderMove: (e) => {
      const { locationX, locationY } = e.nativeEvent;
      const next = [...currentPathRef.current, { x: locationX, y: locationY }];
      currentPathRef.current = next;
      setCurrentPath(next);
    },
    onPanResponderRelease: commitStroke,
    // The system can take the gesture over (a notification, the back swipe):
    // the stroke drawn so far was dropped.
    onPanResponderTerminate: commitStroke,
  })).current;

  const undo = () => setPaths(prev => prev.slice(0, -1));
  const clear = () => {
    Alert.alert('Clear Canvas?', 'This will erase everything.', [
      { text: 'Cancel' },
      { text: 'Clear', style: 'destructive', onPress: () => setPaths([]) },
    ]);
  };

  // Into the chat it was opened from, or out to the system share sheet.
  const exportDrawing = async (toChat: boolean) => {
    if (busyRef.current || !canvasRef.current) return;
    if (!paths.length) { Alert.alert('Nothing here yet', 'Draw something first.'); return; }
    busyRef.current = true;
    setBusy(true);
    try {
      const uri = await captureRef(canvasRef.current, { format: 'png', quality: 1 });
      if (toChat) {
        // The durable outbox: it copies the picture and keeps trying offline.
        const item = await enqueueMedia(String(chatId), 'image', { uri, filename: `whiteboard-${Date.now()}.png`, mime: 'image/png' });
        // If the copy failed the outbox sends from this very file: leave it.
        if (item.srcPath !== uri) FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
        router.back();
      } else if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, { mimeType: 'image/png' });
      } else {
        Alert.alert('Unavailable', 'Sharing is not available on this device.');
      }
    } catch (e) {
      Alert.alert(toChat ? "Couldn't send" : "Couldn't share", friendlyError(e, 'Something went wrong with this drawing. Please try again.'));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const renderPath = (pathData, idx) => {
    if (pathData.points.length < 2) return null;
    return (
      <View key={idx} style={StyleSheet.absoluteFill} pointerEvents="none">
        {pathData.points.map((point, i) => {
          if (i === 0) return null;
          return (
            <View key={i} style={{
              position: 'absolute',
              ...strokeSegment(pathData.points[i - 1], point, pathData.width),
              borderRadius: pathData.width / 2,
              backgroundColor: pathData.color,
            }} />
          );
        })}
      </View>
    );
  };

  return (
    <>
      <Stack.Screen options={{
        headerShown: true, /* the root Stack sets headerShown:false app-wide, so the options below were inert and this screen had no back control at all */  title: 'Whiteboard', headerStyle: { backgroundColor: colors.bg }, headerTintColor: colors.text,
        headerRight: () => (
          <View style={{ flexDirection: 'row', gap: 14, marginRight: 8 }}>
            <TouchableOpacity accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center' }} onPress={undo}><Text style={{ color: colors.accentOn, fontSize: 13, fontWeight: '700' }}>Undo</Text></TouchableOpacity>
            <TouchableOpacity accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center' }} disabled={busy} onPress={() => exportDrawing(false)}><Text style={{ color: colors.accentOn, fontSize: 13, fontWeight: '700' }}>Share</Text></TouchableOpacity>
            {/* Opened from a chat's attach menu, the drawing had no way into
                that chat: the chat id was passed here and ignored. */}
            {!!chatId && (
              <TouchableOpacity accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center' }} disabled={busy} onPress={() => exportDrawing(true)}>
                {busy ? <ActivityIndicator size="small" color={colors.accentOn} /> : <Text style={{ color: colors.accentOn, fontSize: 13, fontWeight: '700' }}>Send</Text>}
              </TouchableOpacity>
            )}
          </View>
        ),
      }} />
      <View style={s.container}>
      <AuroraBackground />

        {/* Canvas */}
        <View ref={canvasRef} style={s.canvas} {...panResponder.panHandlers}>
          {paths.map((p, i) => renderPath(p, i))}
          {currentPath.length > 0 && renderPath({ points: currentPath, color: tool === 'eraser' ? CANVAS_BG : color, width: tool === 'eraser' ? brushSize * 3 : brushSize }, 'current')}
        </View>

        {/* Toolbar */}
        <View style={[s.toolbar, { paddingBottom: Math.max(28, insets.bottom + 12) }]}>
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
              <TouchableOpacity hitSlop={8} key={c} style={[s.colorDot, { backgroundColor: c }, color === c && s.colorActive]}
                onPress={() => { setColor(c); setTool('pen'); }} />
            ))}
          </View>

          {/* Brush sizes */}
          <View style={s.brushRow}>
            {BRUSH_SIZES.map(sz => (
              <TouchableOpacity hitSlop={4} key={sz} style={[s.brushBtn, brushSize === sz && s.brushActive]} onPress={() => setBrushSize(sz)}>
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
  container: { flex: 1, backgroundColor: 'transparent' },
  canvas: { flex: 1, backgroundColor: CANVAS_BG },
  toolbar: { backgroundColor: c.glass, padding: 12, borderTopWidth: 1, borderTopColor: c.glassStroke },
  toolRow: { flexDirection: 'row', justifyContent: 'center', gap: 16, marginBottom: 12 },
  toolBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.glassSoft, justifyContent: 'center', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  toolActive: { backgroundColor: c.glass, borderWidth: 2, borderColor: c.primary },
  toolTxt: { fontSize: 18 },
  colorRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 10, marginBottom: 12 },
  colorDot: { width: 28, height: 28, borderRadius: 14 },
  colorActive: { borderWidth: 3, borderColor: c.primary, transform: [{ scale: 1.15 }] },
  brushRow: { flexDirection: 'row', justifyContent: 'center', gap: 16 },
  brushBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: c.glassSoft, justifyContent: 'center', alignItems: 'center', borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  brushActive: { backgroundColor: c.glass, borderWidth: 1, borderColor: c.primary },
  brushDot: { backgroundColor: c.text },
});
