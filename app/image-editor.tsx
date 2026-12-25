// app/image-editor.tsx — Image Editor before sending
// Crop, Rotate, Draw, Text overlay, Filters, Brightness/Contrast
// Uses expo-image-manipulator for transforms, react-native-view-shot to capture

import { AuroraDark, BRAND_ACCENT } from '../constants/theme';
import { Ionicons } from '@expo/vector-icons';
import React, { useState, useRef, useMemo, useEffect } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Image, ScrollView,
  Dimensions, PanResponder, TextInput, Alert, ActivityIndicator,
  BackHandler,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useRouter, useLocalSearchParams, Stack } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as ImageManipulator from 'expo-image-manipulator';
import ViewShot from 'react-native-view-shot';
import { useKeyboardInset } from '../lib/useKeyboardInset';

const { width: SW, height: SH } = Dimensions.get('window');
// The most room the picture gets; the canvas shrinks inside it to the
// picture's own shape.
const CANVAS_MAX_H = SH * 0.55;

const DRAW_COLORS = ['#FFFFFF', '#FF3C3C', '#4A9FFF', BRAND_ACCENT, '#FBBF24'];
// Named for what they are: colour washes laid over the photo. ("B&W" was a
// grey wash and "Vivid" a pink one — neither did what its name said.)
const FILTER_LIST = ['Original', 'Fade', 'Warm', 'Cool', 'Rose'];
// No "Free": there is no drag-to-crop here, and Apply refused it anyway.
const CROP_RATIOS: { label: string; value: number }[] = [
  { label: '1:1', value: 1 },
  { label: '4:3', value: 4 / 3 },
  { label: '16:9', value: 16 / 9 },
];

type DrawLine = { points: { x: number; y: number }[]; color: string; width: number };
type TextOverlay = { id: string; text: string; x: number; y: number; color: string; fontSize: number };

type ToolMode = 'none' | 'crop' | 'rotate' | 'draw' | 'text' | 'filter' | 'adjust';

// A text overlay that can be dragged. Its own component so the PanResponder is
// created once: made afresh on every render, and adding the gesture's running
// total to the position on every move, the text shot off the canvas.
function DraggableText({ t, onMove }: { t: TextOverlay; onMove: (id: string, x: number, y: number) => void }) {
  const live = useRef({ t, onMove });
  live.current = { t, onMove };
  const start = useRef({ x: 0, y: 0 });
  const pan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: () => { start.current = { x: live.current.t.x, y: live.current.t.y }; },
      onPanResponderMove: (_, g) => live.current.onMove(live.current.t.id, start.current.x + g.dx, start.current.y + g.dy),
    })
  ).current;
  return (
    <View style={{ position: 'absolute', left: t.x, top: t.y }} {...pan.panHandlers}>
      <Text style={{ color: t.color, fontSize: t.fontSize, fontWeight: '700', textShadowColor: '#000', textShadowRadius: 3 }}>
        {t.text}
      </Text>
    </View>
  );
}

export default function ImageEditorScreen() {
  // Always dark, like the camera: a photo is edited against black in both
  // themes. (The background used to be white whatever the theme, under white
  // labels and a dark header.)
  const colors = AuroraDark;
  const styles = STYLES;
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { pad: bottomPad } = useKeyboardInset();
  const { uri, chatId, returnTo } = useLocalSearchParams<{ uri: string; chatId?: string; returnTo?: string }>();
  const viewShotRef = useRef<any>(null);

  // Image state
  const [imageUri, setImageUri] = useState(uri || '');
  const [rotation, setRotation] = useState(0);
  const [processing, setProcessing] = useState(false);

  // Tool mode
  const [activeMode, setActiveMode] = useState<ToolMode>('none');

  // The picture's own size, so the canvas can match its shape. A fixed-shape
  // canvas letterboxed the photo, and the bars (tinted by any filter) were
  // captured into the image that got sent.
  const [imgSize, setImgSize] = useState<{ w: number; h: number } | null>(null);
  const canvasSize = useMemo(() => {
    if (!imgSize) return { width: SW, height: CANVAS_MAX_H };
    const k = Math.min(SW / imgSize.w, CANVAS_MAX_H / imgSize.h);
    return { width: Math.max(1, Math.round(imgSize.w * k)), height: Math.max(1, Math.round(imgSize.h * k)) };
  }, [imgSize]);

  // Crop
  const [cropRatio, setCropRatio] = useState<number | null>(null);

  // Draw
  const [lines, setLines] = useState<DrawLine[]>([]);
  const [currentLine, setCurrentLine] = useState<DrawLine | null>(null);
  const [drawColor, setDrawColor] = useState('#FFFFFF');
  const [brushSize, setBrushSize] = useState(3);

  // Text overlays
  const [textOverlays, setTextOverlays] = useState<TextOverlay[]>([]);
  const [editingText, setEditingText] = useState('');
  const [textColor, setTextColor] = useState('#FFFFFF');
  const [textFontSize, setTextFontSize] = useState(24);

  // Filters
  const [activeFilter, setActiveFilter] = useState('Original');

  // Adjustments
  const [brightness, setBrightness] = useState(0);
  const [contrast, setContrast] = useState(0);

  // ── Drawing PanResponder ──
  // Created once, so it reads the pen through a ref: read from state, every
  // stroke stayed white at size 3 whatever the colour and size pickers showed.
  const penRef = useRef({ color: drawColor, width: brushSize });
  penRef.current = { color: drawColor, width: brushSize };
  const drawPan = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => true,
      onMoveShouldSetPanResponder: () => true,
      onPanResponderGrant: (e) => {
        const { locationX, locationY } = e.nativeEvent;
        setCurrentLine({ points: [{ x: locationX, y: locationY }], ...penRef.current });
      },
      onPanResponderMove: (e) => {
        const { locationX, locationY } = e.nativeEvent;
        setCurrentLine(prev => prev ? { ...prev, points: [...prev.points, { x: locationX, y: locationY }] } : prev);
      },
      onPanResponderRelease: () => {
        setCurrentLine(prev => {
          if (prev) setLines(l => [...l, prev]);
          return null;
        });
      },
    })
  ).current;

  // Lines, text, the filter tint and the brightness/contrast washes exist only
  // in the view, not in the image file.
  const hasOverlays = lines.length > 0 || textOverlays.length > 0 || activeFilter !== 'Original' || brightness !== 0 || contrast !== 0;
  const dirty = hasOverlays || imageUri !== (uri || '');

  // Rotate and crop work on the image file, so the overlays are first flattened
  // into it — otherwise a drawing stayed where it was on screen while the
  // picture turned or shrank underneath it.
  const flatten = async (): Promise<string> => {
    if (!hasOverlays || !viewShotRef.current) return imageUri;
    const shot: string = await viewShotRef.current.capture();
    setImageUri(shot);
    setLines([]); setTextOverlays([]); setActiveFilter('Original'); setBrightness(0); setContrast(0);
    return shot;
  };

  // ── Rotate ──
  const handleRotate = async () => {
    if (processing) return;
    setProcessing(true);
    try {
      const result = await ImageManipulator.manipulateAsync(
        await flatten(),
        [{ rotate: 90 }],
        { compress: 0.9, format: ImageManipulator.SaveFormat.JPEG }
      );
      setImageUri(result.uri);
      setRotation((rotation + 90) % 360);
    } catch {
      Alert.alert('Error', 'Failed to rotate image');
    }
    setProcessing(false);
  };

  // ── Crop ──
  const handleCrop = async () => {
    if (!cropRatio) {
      Alert.alert('Select Ratio', 'Choose a crop ratio first');
      return;
    }
    if (processing) return;
    setProcessing(true);
    try {
      const src = await flatten();
      // Get image dimensions. A failure is reported; it used to crop as if the
      // picture were a screen-width square.
      const { width: iw, height: ih } = await new Promise<{ width: number; height: number }>((res, rej) => {
        Image.getSize(src, (w, h) => res({ width: w, height: h }), rej);
      });
      let cropW = iw, cropH = ih;
      if (cropRatio >= 1) {
        cropH = Math.min(ih, iw / cropRatio);
        cropW = cropH * cropRatio;
      } else {
        cropW = Math.min(iw, ih * cropRatio);
        cropH = cropW / cropRatio;
      }
      const originX = Math.max(0, (iw - cropW) / 2);
      const originY = Math.max(0, (ih - cropH) / 2);
      const result = await ImageManipulator.manipulateAsync(
        src,
        [{ crop: { originX, originY, width: cropW, height: cropH } }],
        { compress: 0.9, format: ImageManipulator.SaveFormat.JPEG }
      );
      setImageUri(result.uri);
    } catch {
      Alert.alert('Error', 'Failed to crop image');
    }
    setProcessing(false);
  };

  // ── Apply Filter ──
  const applyFilter = async (filter: string) => {
    setActiveFilter(filter);
    if (filter === 'Original') return;
    // Filters are applied at capture time via overlay tint
  };

  // ── Get filter overlay style ──
  const getFilterOverlay = () => {
    switch (activeFilter) {
      case 'Fade': return { backgroundColor: 'rgba(128,128,128,0.5)' };
      case 'Warm': return { backgroundColor: 'rgba(255,140,50,0.15)' };
      case 'Cool': return { backgroundColor: 'rgba(50,100,255,0.15)' };
      case 'Rose': return { backgroundColor: 'rgba(255,50,200,0.08)' };
      default: return {};
    }
  };

  // ── Add text overlay ──
  const addTextOverlay = () => {
    if (!editingText.trim()) return;
    const id = Date.now().toString();
    // Placed near the middle of the canvas, whatever its shape (a fixed
    // screen position fell outside a wide picture's canvas).
    setTextOverlays(prev => [...prev, {
      id, text: editingText.trim(), x: Math.max(0, canvasSize.width / 2 - 50), y: Math.max(0, canvasSize.height / 2 - textFontSize / 2),
      color: textColor, fontSize: textFontSize,
    }]);
    setEditingText('');
  };

  // ── Remove text overlay ──
  const removeTextOverlay = (id: string) => {
    setTextOverlays(prev => prev.filter(t => t.id !== id));
  };

  // ── Text drag handler ──
  const moveText = (id: string, x: number, y: number) => {
    setTextOverlays(prev => prev.map(t => (t.id === id ? { ...t, x, y } : t)));
  };

  // ── Done — capture final image ──
  const doneRef = useRef(false);
  const handleDone = async () => {
    if (doneRef.current || processing) return;   // a second tap sent it twice
    doneRef.current = true;
    setProcessing(true);
    try {
      // With nothing layered over it, the file goes out as it is (the original,
      // or the full-resolution rotate/crop result). Otherwise the overlays have
      // to be captured from the view, at screen resolution. Brightness and
      // contrast were missing from this test, so the preview showed them and
      // the image that was sent did not.
      const finalUri = hasOverlays && viewShotRef.current ? await viewShotRef.current.capture() : imageUri;

      // Opened without a chat to send to (nothing does this today): just leave.
      if (!chatId) { router.back(); return; }

      // Hand the edited image back to the chat via the shared capturedUri
      // contract so it's actually sent (a prior router.back()+setParams lost it).
      // dismissTo pops back to the chat that opened the editor and gives it
      // these params; router.replace put a second chat on top of that one, so
      // Back led to a duplicate.
      router.dismissTo({
        pathname: (returnTo || '/chat') as any,
        params: { chatId, capturedUri: finalUri, capturedType: 'image' },
      });
    } catch {
      doneRef.current = false;
      setProcessing(false);
      Alert.alert('Error', 'Failed to save edited image');
    }
  };

  // ── Cancel ──
  const handleCancel = () => {
    if (!dirty) { router.back(); return; }
    Alert.alert('Discard Changes?', 'All edits will be lost.', [
      { text: 'Keep Editing', style: 'cancel' },
      { text: 'Discard', style: 'destructive', onPress: () => router.back() },
    ]);
  };
  // The hardware Back button asks the same question instead of silently
  // dropping the edits.
  const cancelRef = useRef(handleCancel);
  cancelRef.current = handleCancel;
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => { cancelRef.current(); return true; });
    return () => sub.remove();
  }, []);

  // ── Undo last draw line ──
  const undoLastLine = () => {
    setLines(prev => prev.slice(0, -1));
  };

  // ── Render SVG-like lines ──
  const renderDrawLines = (linesToRender: DrawLine[]) => {
    return linesToRender.map((line, li) => (
      <View key={li} style={StyleSheet.absoluteFill} pointerEvents="none">
        {line.points.map((pt, pi) => {
          if (pi === 0) return null;
          const prev = line.points[pi - 1];
          const dx = pt.x - prev.x;
          const dy = pt.y - prev.y;
          const len = Math.sqrt(dx * dx + dy * dy);
          const angle = Math.atan2(dy, dx) * (180 / Math.PI);
          return (
            <View
              key={pi}
              style={{
                position: 'absolute',
                left: prev.x,
                top: prev.y,
                width: len,
                height: line.width,
                backgroundColor: line.color,
                borderRadius: line.width / 2,
                transform: [{ rotate: angle + 'deg' }],
                transformOrigin: 'left center',
              }}
            />
          );
        })}
      </View>
    ));
  };

  const toolButtons: { mode: ToolMode; icon: string; label: string }[] = [
    { mode: 'crop', icon: '⬜', label: 'Crop' },
    { mode: 'rotate', icon: '↻', label: 'Rotate' },
    { mode: 'draw', icon: '✏️', label: 'Draw' },
    { mode: 'text', icon: 'T', label: 'Text' },
    { mode: 'filter', icon: '◑', label: 'Filter' },
    { mode: 'adjust', icon: '☀', label: 'Adjust' },
  ];

  return (
    // bottomPad lifts the tool panels over the keyboard (the text box sits at the
    // very bottom) and otherwise clears the system navigation bar.
    <View style={[styles.container, { paddingBottom: bottomPad }]}>
      <Stack.Screen options={{ headerShown: false }} />

      {/* Top bar */}
      <View style={[styles.topBar, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity onPress={handleCancel} style={styles.topBtn}>
          <Text style={styles.topBtnText}>Cancel</Text>
        </TouchableOpacity>
        <Text style={styles.topTitle}>Edit Image</Text>
        <TouchableOpacity onPress={handleDone} disabled={processing} style={[styles.topBtn, styles.doneBtn]}>
          {processing ? <ActivityIndicator size="small" color="#FFF" /> : <Text style={styles.doneBtnText}>Done</Text>}
        </TouchableOpacity>
      </View>

      {/* Image canvas */}
      <View style={styles.canvasWrapper}>
        {/* Only what is inside this ViewShot is captured: the photo and what was
            put on it. Every control lives outside it. */}
        <ViewShot ref={viewShotRef} style={[styles.canvas, canvasSize]} options={{ format: 'jpg', quality: 0.9 }}>
          <Image
            source={{ uri: imageUri }}
            style={styles.image}
            resizeMode="contain"
            onLoad={(e) => {
              const src = e.nativeEvent?.source;
              if (src?.width > 0 && src?.height > 0) setImgSize({ w: src.width, h: src.height });
            }}
          />

          {/* Filter overlay */}
          {activeFilter !== 'Original' && <View style={[StyleSheet.absoluteFill, getFilterOverlay()]} pointerEvents="none" />}

          {/* Brightness overlay */}
          {brightness !== 0 && (
            <View style={[StyleSheet.absoluteFill, {
              backgroundColor: brightness > 0 ? `rgba(255,255,255,${brightness / 200})` : `rgba(0,0,0,${Math.abs(brightness) / 200})`,
            }]} pointerEvents="none" />
          )}

          {/* Contrast overlay — a mid-grey wash flattens it for the negative steps,
              which used to change nothing on screen or in the result */}
          {contrast !== 0 && (
            <View style={[StyleSheet.absoluteFill, {
              backgroundColor: contrast > 0 ? `rgba(0,0,0,${contrast / 400})` : `rgba(128,128,128,${Math.abs(contrast) / 200})`,
              opacity: 0.5,
            }]} pointerEvents="none" />
          )}

          {/* Draw lines */}
          {renderDrawLines(lines)}
          {currentLine && renderDrawLines([currentLine])}

          {/* Text overlays */}
          {textOverlays.map(t => <DraggableText key={t.id} t={t} onMove={moveText} />)}

          {/* Drawing touch area */}
          {activeMode === 'draw' && (
            <View style={StyleSheet.absoluteFill} {...drawPan.panHandlers} />
          )}
        </ViewShot>
      </View>

      {/* Tool bar */}
      <View style={styles.toolbar}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.toolRow}>
          {toolButtons.map(tb => (
            <TouchableOpacity
              key={tb.mode}
              style={[styles.toolBtn, activeMode === tb.mode && styles.toolBtnActive]}
              onPress={() => {
                if (tb.mode === 'rotate') {
                  handleRotate();
                } else {
                  setActiveMode(activeMode === tb.mode ? 'none' : tb.mode);
                }
              }}
            >
              <Text style={[styles.toolIcon, activeMode === tb.mode && styles.toolIconActive]}>{tb.icon}</Text>
              <Text style={[styles.toolLabel, activeMode === tb.mode && styles.toolLabelActive]}>{tb.label}</Text>
            </TouchableOpacity>
          ))}
        </ScrollView>
      </View>

      {/* Sub-panels */}
      {activeMode === 'crop' && (
        <View style={styles.subPanel}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.subRow}>
            {CROP_RATIOS.map(r => (
              <TouchableOpacity
                key={r.label}
                style={[styles.chipBtn, cropRatio === r.value && styles.chipActive]}
                onPress={() => setCropRatio(r.value)}
              >
                <Text style={[styles.chipText, cropRatio === r.value && styles.chipTextActive]}>{r.label}</Text>
              </TouchableOpacity>
            ))}
            <TouchableOpacity style={[styles.chipBtn, { backgroundColor: colors.accent }]} onPress={handleCrop}>
              <Text style={[styles.chipText, { color: '#FFF' }]}>Apply Crop</Text>
            </TouchableOpacity>
          </ScrollView>
        </View>
      )}

      {activeMode === 'draw' && (
        <View style={styles.subPanel}>
          <View style={styles.subRow}>
            {DRAW_COLORS.map(c => (
              <TouchableOpacity
                key={c}
                style={[styles.colorDot, { backgroundColor: c }, drawColor === c && styles.colorDotActive]}
                onPress={() => setDrawColor(c)}
              />
            ))}
            <View style={styles.sliderRow}>
              <Text style={styles.sliderLabel}>Size</Text>
              {[2, 4, 6, 8].map(s => (
                <TouchableOpacity
                  key={s}
                  style={[styles.sizeBtn, brushSize === s && styles.sizeBtnActive]}
                  onPress={() => setBrushSize(s)}
                >
                  <View style={{ width: s * 2, height: s * 2, borderRadius: s, backgroundColor: drawColor }} />
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity onPress={undoLastLine} style={styles.undoBtn}>
              <Text style={styles.undoBtnText}>Undo</Text>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {activeMode === 'text' && (
        <View style={styles.subPanel}>
          <View style={styles.textInputRow}>
            <TextInput
              style={styles.textInput}
              placeholder="Enter text..."
              placeholderTextColor={colors.textDim}
              value={editingText}
              onChangeText={setEditingText}
              onSubmitEditing={addTextOverlay}
            />
            <TouchableOpacity onPress={addTextOverlay} style={styles.addTextBtn}>
              <Text style={styles.addTextBtnText}>Add</Text>
            </TouchableOpacity>
          </View>
          <View style={styles.subRow}>
            {DRAW_COLORS.map(c => (
              <TouchableOpacity
                key={c}
                style={[styles.colorDot, { backgroundColor: c }, textColor === c && styles.colorDotActive]}
                onPress={() => setTextColor(c)}
              />
            ))}
            <View style={styles.sliderRow}>
              <Text style={styles.sliderLabel}>Size</Text>
              {[18, 24, 32, 42].map(s => (
                <TouchableOpacity
                  key={s}
                  style={[styles.sizeBtn, textFontSize === s && styles.sizeBtnActive]}
                  onPress={() => setTextFontSize(s)}
                >
                  <Text style={{ color: '#FFF', fontSize: 11 }}>{s}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
          {textOverlays.length > 0 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 6 }}>
              {textOverlays.map(t => (
                <TouchableOpacity key={t.id} onPress={() => removeTextOverlay(t.id)} style={styles.textTag}>
                  <Text style={{ color: t.color, fontSize: 12 }}>{t.text}</Text>
                  <Ionicons name="close" size={12} color={colors.danger} style={{ marginLeft: 4 }} />
                </TouchableOpacity>
              ))}
            </ScrollView>
          )}
        </View>
      )}

      {activeMode === 'filter' && (
        <View style={styles.subPanel}>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.subRow}>
            {FILTER_LIST.map(f => (
              <TouchableOpacity
                key={f}
                style={[styles.filterBtn, activeFilter === f && styles.filterBtnActive]}
                onPress={() => applyFilter(f)}
              >
                <View style={[styles.filterPreview, f === 'Fade' && { backgroundColor: '#6B7280' }, f === 'Warm' && { backgroundColor: '#FF8C32' }, f === 'Cool' && { backgroundColor: '#3264FF' }, f === 'Rose' && { backgroundColor: '#FF32C8' }, activeFilter === f && { borderColor: colors.accent }]} />
                <Text style={[styles.filterLabel, activeFilter === f && { color: colors.accent }]}>{f}</Text>
              </TouchableOpacity>
            ))}
          </ScrollView>
        </View>
      )}

      {activeMode === 'adjust' && (
        <View style={styles.subPanel}>
          <View style={styles.adjustRow}>
            <Text style={styles.adjustLabel}>Brightness</Text>
            <View style={styles.adjustSlider}>
              {[-50, -25, 0, 25, 50].map(v => (
                <TouchableOpacity
                  key={v}
                  style={[styles.adjustStep, brightness === v && styles.adjustStepActive]}
                  onPress={() => setBrightness(v)}
                >
                  <Text style={[styles.adjustStepText, brightness === v && { color: colors.accent }]}>{v > 0 ? '+' + v : v}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
          <View style={styles.adjustRow}>
            <Text style={styles.adjustLabel}>Contrast</Text>
            <View style={styles.adjustSlider}>
              {[-50, -25, 0, 25, 50].map(v => (
                <TouchableOpacity
                  key={v}
                  style={[styles.adjustStep, contrast === v && styles.adjustStepActive]}
                  onPress={() => setContrast(v)}
                >
                  <Text style={[styles.adjustStepText, contrast === v && { color: colors.accent }]}>{v > 0 ? '+' + v : v}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>
        </View>
      )}

      {processing && (
        <View style={styles.processingOverlay}>
          <ActivityIndicator size="large" color={colors.accent} />
          <Text style={styles.processingText}>Processing...</Text>
        </View>
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  topBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 12, backgroundColor: 'rgba(2,11,24,0.95)' },
  topBtn: { paddingVertical: 6, paddingHorizontal: 14 },
  topBtnText: { color: c.textDim, fontSize: 16, fontWeight: '600' },
  topTitle: { color: '#FFF', fontSize: 17, fontWeight: '700' },
  doneBtn: { backgroundColor: c.accent, borderRadius: 8 },
  doneBtnText: { color: '#FFF', fontSize: 16, fontWeight: '700' },
  // overflow hidden: with the keyboard up this area is shorter than the canvas.
  canvasWrapper: { flex: 1, justifyContent: 'center', alignItems: 'center', overflow: 'hidden' },
  // Black behind the photo, so a transparent PNG flattens to JPEG predictably.
  canvas: { justifyContent: 'center', alignItems: 'center', overflow: 'hidden', backgroundColor: '#000' },
  image: { width: '100%', height: '100%' },
  toolbar: { backgroundColor: c.card, borderTopWidth: 1, borderTopColor: 'rgba(74,159,255,0.1)', paddingVertical: 10 },
  toolRow: { flexDirection: 'row', paddingHorizontal: 12, gap: 6 },
  toolBtn: { alignItems: 'center', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  toolBtnActive: { backgroundColor: 'rgba(0,229,255,0.15)' },
  toolIcon: { fontSize: 20, color: c.textDim },
  toolIconActive: { color: c.accent },
  toolLabel: { fontSize: 11, color: c.textDim, marginTop: 3 },
  toolLabelActive: { color: c.accent },
  subPanel: { backgroundColor: c.card, paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: 1, borderTopColor: 'rgba(74,159,255,0.08)' },
  subRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  chipBtn: { paddingHorizontal: 14, paddingVertical: 7, borderRadius: 8, borderWidth: 1, borderColor: 'rgba(74,159,255,0.2)' },
  chipActive: { borderColor: c.accent, backgroundColor: 'rgba(0,229,255,0.1)' },
  chipText: { color: c.textDim, fontSize: 13, fontWeight: '600' },
  chipTextActive: { color: c.accent },
  colorDot: { width: 28, height: 28, borderRadius: 14, borderWidth: 2, borderColor: 'transparent' },
  colorDotActive: { borderColor: c.accent, borderWidth: 3 },
  sliderRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginLeft: 10 },
  sliderLabel: { color: c.textDim, fontSize: 11, marginRight: 4 },
  sizeBtn: { width: 30, height: 30, borderRadius: 15, justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)' },
  sizeBtnActive: { borderColor: c.accent, backgroundColor: 'rgba(0,229,255,0.15)' },
  undoBtn: { marginLeft: 'auto', paddingHorizontal: 12, paddingVertical: 6, backgroundColor: 'rgba(255,60,110,0.15)', borderRadius: 6 },
  undoBtnText: { color: c.danger, fontSize: 12, fontWeight: '600' },
  textInputRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  textInput: { flex: 1, backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, color: '#FFF', fontSize: 14, borderWidth: 1, borderColor: 'rgba(74,159,255,0.15)' },
  addTextBtn: { marginLeft: 8, backgroundColor: c.accent, paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8 },
  addTextBtnText: { color: '#FFF', fontSize: 13, fontWeight: '700' },
  textTag: { flexDirection: 'row', alignItems: 'center', backgroundColor: 'rgba(255,255,255,0.06)', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, marginRight: 6 },
  filterBtn: { alignItems: 'center', marginRight: 14 },
  filterBtnActive: {},
  filterPreview: { width: 48, height: 48, borderRadius: 8, backgroundColor: 'rgba(255,255,255,0.1)', marginBottom: 4, borderWidth: 2, borderColor: 'transparent' },
  filterLabel: { fontSize: 11, color: c.textDim },
  adjustRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  adjustLabel: { color: c.textDim, fontSize: 13, width: 80 },
  adjustSlider: { flex: 1, flexDirection: 'row', justifyContent: 'space-around' },
  adjustStep: { paddingHorizontal: 10, paddingVertical: 5, borderRadius: 6, borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)' },
  adjustStepActive: { borderColor: c.accent, backgroundColor: 'rgba(0,229,255,0.1)' },
  adjustStepText: { color: c.textDim, fontSize: 12 },
  processingOverlay: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(2,11,24,0.85)', justifyContent: 'center', alignItems: 'center' },
  processingText: { color: c.accent, fontSize: 15, marginTop: 12, fontWeight: '600' },
});

const STYLES = makeStyles(AuroraDark);
