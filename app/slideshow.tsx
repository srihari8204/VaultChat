// app/slideshow.tsx
// Slideshow viewer for multiple images — swipe through with transitions

import { Ionicons } from '@expo/vector-icons';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useEffect, useRef, useState , useMemo} from 'react';
import {
  Alert, Dimensions, FlatList, Image, StyleSheet,
  Text, TouchableOpacity, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AuroraDark, type Palette } from '../constants/theme';

const { width: SW, height: SH } = Dimensions.get('window');

export default function SlideshowScreen() {
  // Always dark, like the other media viewers: the bars are black overlays, so
  // with the light palette their icons and counter were dark on dark.
  const colors = AuroraDark;
  const st = STYLES;
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const { images: imagesParam, startIndex: startParam } = useLocalSearchParams<{
    images: string; startIndex?: string;
  }>();

  // A malformed `images` param threw during render and took the screen down.
  const imageList: string[] = useMemo(() => {
    try {
      const v = imagesParam ? JSON.parse(imagesParam) : [];
      return Array.isArray(v) ? v.filter((u) => typeof u === 'string' && !!u) : [];
    } catch { return []; }
  }, [imagesParam]);
  // Out of range (or not a number) is a crash in FlatList's initialScrollIndex.
  const startIdx = Math.min(Math.max(parseInt(startParam || '0', 10) || 0, 0), Math.max(imageList.length - 1, 0));

  const [currentIndex, setCurrentIndex] = useState(startIdx);
  const [showControls, setShowControls] = useState(true);
  const [autoplay, setAutoplay] = useState(false);
  const flatRef = useRef<FlatList>(null);
  const autoplayTimer = useRef<any>(null);

  // Back gesture / hardware Back while the slideshow is running: only the
  // close button stopped the timer.
  useEffect(() => () => clearInterval(autoplayTimer.current), []);

  const goTo = (idx: number) => {
    if (idx >= 0 && idx < imageList.length) {
      flatRef.current?.scrollToIndex({ index: idx, animated: true });
      setCurrentIndex(idx);
    }
  };

  const toggleAutoplay = () => {
    if (autoplay) {
      clearInterval(autoplayTimer.current);
      setAutoplay(false);
    } else {
      setAutoplay(true);
      autoplayTimer.current = setInterval(() => {
        setCurrentIndex(prev => {
          const next = (prev + 1) % imageList.length;
          flatRef.current?.scrollToIndex({ index: next, animated: true });
          return next;
        });
      }, 3000);
    }
  };

  const saveToGallery = async () => {
    try {
      const { status } = await MediaLibrary.requestPermissionsAsync();
      if (status !== 'granted') { Alert.alert('Permission needed', 'Allow access to your photos to save this image.'); return; }
      await MediaLibrary.saveToLibraryAsync(imageList[currentIndex]);
      Alert.alert('Saved!', 'Image saved to your gallery');
    } catch { Alert.alert('Error', 'Could not save image'); }
  };

  const shareImage = async () => {
    try {
      await Sharing.shareAsync(imageList[currentIndex]);
    } catch {}
  };

  const renderImage = ({ item }: { item: string }) => (
    <TouchableOpacity
      activeOpacity={1}
      onPress={() => setShowControls(p => !p)}
      style={{ width: SW, height: SH, justifyContent: 'center', alignItems: 'center' }}
    >
      <Image
        source={{ uri: item }}
        style={{ width: SW, height: SW * 1.2 }}
        resizeMode="contain"
      />
    </TouchableOpacity>
  );

  if (imageList.length === 0) {
    return (
      <View style={[st.screen, { justifyContent: 'center', alignItems: 'center' }]}>
        <Stack.Screen options={{ headerShown: false }} />
        <Text style={{ color: colors.text, fontSize: 18 }}>No images</Text>
        <TouchableOpacity onPress={() => router.back()} style={{ marginTop: 20 }}>
          <Text style={{ color: colors.primary }}>Go Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  return (
    <View style={st.screen}>
      <Stack.Screen options={{ headerShown: false }} />

      <FlatList
        ref={flatRef}
        data={imageList}
        keyExtractor={(_, i) => i.toString()}
        renderItem={renderImage}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        initialScrollIndex={startIdx}
        getItemLayout={(_, i) => ({ length: SW, offset: SW * i, index: i })}
        onMomentumScrollEnd={e => {
          const idx = Math.round(e.nativeEvent.contentOffset.x / SW);
          setCurrentIndex(idx);
        }}
      />

      {/* Top bar */}
      {showControls && (
        <View style={[st.topBar, { paddingTop: insets.top + 8 }]}>
          <TouchableOpacity onPress={() => { clearInterval(autoplayTimer.current); router.back(); }} style={st.topBtn}>
            <Ionicons name="close" size={22} color={colors.text} />
          </TouchableOpacity>
          <Text style={st.counter}>{currentIndex + 1} / {imageList.length}</Text>
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <TouchableOpacity onPress={shareImage} style={st.topBtn}>
              <Ionicons name="share-outline" size={20} color={colors.text} />
            </TouchableOpacity>
            <TouchableOpacity onPress={saveToGallery} style={st.topBtn}>
              <Ionicons name="download-outline" size={20} color={colors.text} />
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Bottom controls */}
      {showControls && (
        <View style={[st.bottomBar, { paddingBottom: 16 + insets.bottom }]}>
          {/* Thumbnail strip */}
          <FlatList
            data={imageList}
            keyExtractor={(_, i) => 'thumb' + i}
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: 16, gap: 8, marginBottom: 12 }}
            renderItem={({ item, index }) => (
              <TouchableOpacity onPress={() => goTo(index)}>
                <Image
                  source={{ uri: item }}
                  style={[st.thumb, currentIndex === index && st.thumbActive]}
                />
              </TouchableOpacity>
            )}
          />

          {/* Controls row */}
          <View style={st.controlRow}>
            <TouchableOpacity onPress={() => goTo(currentIndex - 1)} disabled={currentIndex === 0} style={st.navBtn}>
              <Text style={[st.navTxt, currentIndex === 0 && { opacity: 0.3 }]}>◀ Prev</Text>
            </TouchableOpacity>

            <TouchableOpacity onPress={toggleAutoplay} style={[st.autoBtn, autoplay && st.autoBtnActive]}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                <Ionicons name={autoplay ? 'pause' : 'play'} size={13} color={autoplay ? '#000' : '#4A9FFF'} />
                <Text style={{ color: autoplay ? '#000' : '#4A9FFF', fontWeight: '800', fontSize: 13 }}>{autoplay ? 'Stop' : 'Slideshow'}</Text>
              </View>
            </TouchableOpacity>

            <TouchableOpacity onPress={() => goTo(currentIndex + 1)} disabled={currentIndex === imageList.length - 1} style={st.navBtn}>
              <View style={[{ flexDirection: 'row', alignItems: 'center', gap: 3 }, currentIndex === imageList.length - 1 && { opacity: 0.3 }]}>
                <Text style={st.navTxt}>Next</Text>
                <Ionicons name="chevron-forward" size={15} color={colors.text} />
              </View>
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Dots indicator */}
      {showControls && imageList.length <= 20 && (
        <View style={[st.dots, { bottom: 114 + insets.bottom }]}>
          {imageList.map((_, i) => (
            <View key={i} style={[st.dot, currentIndex === i && st.dotActive]} />
          ))}
        </View>
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#000' },
  topBar: { position: 'absolute', top: 0, left: 0, right: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 12, backgroundColor: 'rgba(0,0,0,0.6)' },
  topBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: 'rgba(255,255,255,0.1)', justifyContent: 'center', alignItems: 'center' },
  counter: { color: c.text, fontSize: 16, fontWeight: '700' },
  bottomBar: { position: 'absolute', bottom: 0, left: 0, right: 0, paddingTop: 10, backgroundColor: 'rgba(0,0,0,0.7)' },
  thumb: { width: 50, height: 50, borderRadius: 8, borderWidth: 2, borderColor: 'transparent' },
  thumbActive: { borderColor: '#4A9FFF' },
  controlRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 20 },
  navBtn: { paddingHorizontal: 16, paddingVertical: 10 },
  navTxt: { color: c.text, fontSize: 14, fontWeight: '600' },
  autoBtn: { paddingHorizontal: 20, paddingVertical: 10, borderRadius: 20, borderWidth: 1, borderColor: '#4A9FFF', backgroundColor: 'rgba(0,229,255,0.1)' },
  autoBtnActive: { backgroundColor: '#4A9FFF', borderColor: '#4A9FFF' },
  dots: { position: 'absolute', left: 0, right: 0, flexDirection: 'row', justifyContent: 'center', gap: 6 },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: 'rgba(255,255,255,0.3)' },
  dotActive: { backgroundColor: '#4A9FFF', width: 18, borderRadius: 3 },
});

const STYLES = makeStyles(AuroraDark);
