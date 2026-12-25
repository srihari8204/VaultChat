// app/navigate.tsx — the navigation screen. Pick a destination + a Direction-Lock
// profile, hit Start; the haptic engine guides you via vibration + the mini
// banner, and once active the live map (NavMap) becomes the hero with the route,
// destination, and a moving "you" dot. Real flow against self-hosted Valhalla.

import React, { useState, useEffect, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, StyleSheet, Alert, ActivityIndicator, Platform, Linking } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { geocodeSearch, type GeoHit } from '../lib/nav/geocode';
import { Ionicons } from '@expo/vector-icons';
import * as Location from 'expo-location';
import { useTheme } from '../lib/theme';
import { LOCATION_LOCK } from '../constants/flags';
import { useLockView } from '../lib/lock/lockService';
import { useNavSettings, setNavSettings, loadNavSettings } from '../lib/nav/navSettings';
import { startNavigation, stopNavigation, useNavBanner, type NavGeo } from '../lib/nav/navigationService';
import { fetchRoute } from '../lib/nav/routing';
import NavBanner from '../components/nav/NavBanner';
import NavMap from '../components/nav/NavMap';
import { type NavProfile } from '../lib/nav/hapticLanguage';
import { type DisplayMode } from '../lib/nav/hapticPlayer';
import { type LatLng } from '../lib/nav/geo';
import { friendlyError } from '../lib/friendlyError';
import { getPosition } from '../lib/currentPosition';

// A whole "lat, lng" entry — not any text that happens to contain "5, 12".
const COORDS = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;
const validCoords = (lat: number, lng: number) => Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;

const PROFILES: { key: NavProfile; label: string }[] = [
  { key: 'standard', label: 'Standard' }, { key: 'strong', label: 'Strong' },
  { key: 'minimal', label: 'Minimal' }, { key: 'rider', label: 'Rider' }, { key: 'custom', label: 'Custom' },
];
// Voice modes are omitted until a TTS engine ships — these three are real today.
const MODES: { key: DisplayMode; label: string }[] = [
  { key: 'vibrationOnly', label: 'Vibration only' },
  { key: 'everything', label: 'Banner + vibration' },
  { key: 'bannerOnly', label: 'Banner only' },
];

export default function NavigateScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const s = useNavSettings();
  const banner = useNavBanner();
  const lock = useLockView();
  const params = useLocalSearchParams<{ lat?: string; lng?: string; name?: string }>();

  const [query, setQuery] = useState('');
  const [dest, setDest] = useState<{ name: string; coords: LatLng } | null>(null);
  const [searching, setSearching] = useState(false);
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const [preview, setPreview] = useState<NavGeo | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => { loadNavSettings(); }, []);

  // Setup preview: as soon as a destination is chosen, show it on the map with
  // your current position and a preview of the route (best-effort; the pin shows
  // instantly even before location/route resolve).
  useEffect(() => {
    if (!dest) { setPreview(null); return; }
    let cancel = false;
    (async () => {
      let pos: LatLng | null = null;
      // No permission/fix yet (null) — still show the destination pin.
      const fix = await getPosition({ accuracy: Location.Accuracy.Balanced });
      // Only a current fix is drawn as "you"; an old one would put the dot, and
      // the previewed route, somewhere you no longer are.
      if (fix && !fix.stale) pos = { lat: fix.location.coords.latitude, lng: fix.location.coords.longitude };
      let shape: LatLng[] = [];
      if (pos) { try { shape = (await fetchRoute(pos, dest.coords, s.costing)).shape; } catch { /* route preview optional */ } }
      if (!cancel) setPreview({ shape, pos, dest: dest.coords, heading: 0 });
    })();
    return () => { cancel = true; };
  }, [dest, s.costing]);
  useEffect(() => {
    if (params.lat && params.lng) {
      const c = { lat: Number(params.lat), lng: Number(params.lng) };
      if (validCoords(c.lat, c.lng)) setDest({ name: params.name || 'Destination', coords: c });
    }
  }, [params.lat, params.lng, params.name]);

  // Type-ahead: debounced /nav/geocode suggestions (server-proxied Photon/OSM —
  // works on no-GMS where Location.geocodeAsync is dead). Coordinates still parse
  // instantly without any geocoder.
  const [sugs, setSugs] = useState<GeoHit[]>([]);
  // The text a picked suggestion put in the box: not something to look up again.
  const pickedRef = useRef('');
  useEffect(() => {
    const q = query.trim();
    // Coordinates being typed ("12.9, 77") need no suggestions.
    if (q.length < 3 || q === pickedRef.current || /^-?\d+(\.\d*)?\s*(,\s*-?\d*(\.\d*)?)?$/.test(q)) { setSugs([]); return; }
    let stale = false;   // a slower answer for older text must not replace a newer one
    const t = setTimeout(async () => {
      try {
        const near = await Location.getLastKnownPositionAsync().catch(() => null);
        const hits = await geocodeSearch(q, near ? { lat: near.coords.latitude, lng: near.coords.longitude } : null);
        if (!stale) setSugs(hits);
      } catch { if (!stale) setSugs([]); }
    }, 350);
    return () => { stale = true; clearTimeout(t); };
  }, [query]);
  const pickSug = (h: GeoHit) => { pickedRef.current = h.label.trim(); setSugs([]); setQuery(h.label); setDest({ name: h.name || h.label, coords: { lat: h.lat, lng: h.lng } }); };

  const search = async () => {
    const q = query.trim();
    if (!q || searching) return;
    // "lat, lng" works everywhere (no geocoder needed) — try it first.
    const m = q.match(COORDS);
    if (m) {
      if (!validCoords(+m[1], +m[2])) {
        Alert.alert('Not a valid position', 'Latitude is between -90 and 90, longitude between -180 and 180.');
        return;
      }
      setSugs([]); setDest({ name: q, coords: { lat: +m[1], lng: +m[2] } }); return;
    }
    setSearching(true);
    try {
      const hits = await geocodeSearch(q).catch(() => [] as GeoHit[]);
      if (!mounted.current) return;
      if (hits[0]) { pickSug(hits[0]); return; }
      const res = await Location.geocodeAsync(q);   // platform fallback (GMS devices)
      if (!mounted.current) return;
      if (res[0]) setDest({ name: q, coords: { lat: res[0].latitude, lng: res[0].longitude } });
      else Alert.alert('Not found', 'No match — try a nearby landmark, or enter coordinates as "lat, lng".');
    } catch {
      Alert.alert('Search failed', 'Check your connection, or enter coordinates as "lat, lng".');
    } finally { if (mounted.current) setSearching(false); }
  };

  const start = async () => {
    if (!dest || startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    try {
      // startNavigation() waits for a GPS fix with no time limit, which left this
      // button spinning for good. Get the starting point here, bounded, and hand it over.
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') {
        Alert.alert('Location permission needed', 'Allow location access for VaultChat to start navigation, then try again.', [
          { text: 'Not now', style: 'cancel' },
          { text: 'Open settings', onPress: () => { Linking.openSettings(); } },
        ]);
        return;
      }
      // The last known position is accepted as a starting point (the route is
      // re-planned from the first live fix if you are not on it), but not one
      // from long ago: that would plan a trip from somewhere else entirely.
      const fix = await getPosition({ accuracy: Location.Accuracy.High, maxAgeMs: 10 * 60_000 });
      if (!fix) {
        Alert.alert("Couldn't get your location", 'Check that GPS / Location is turned on, then try again.', [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Try again', onPress: () => { start(); } },
        ]);
        return;
      }
      await startNavigation({
        to: dest.coords, from: { lat: fix.location.coords.latitude, lng: fix.location.coords.longitude },
        profile: s.profile, mode: s.mode, timing: s.timing, costing: s.costing, custom: s.custom,
      });
    } catch (e: any) {
      Alert.alert('Could not start', friendlyError(e, "Couldn't start navigation. Check your connection and try again."));
    } finally {
      startingRef.current = false;
      if (mounted.current) setStarting(false);
    }
  };

  const Chip = ({ active, label, onPress }: { active: boolean; label: string; onPress: () => void }) => (
    <TouchableOpacity onPress={onPress}
      style={[st.chip, { borderColor: active ? colors.primary : colors.border, backgroundColor: active ? colors.primary + '1a' : 'transparent' }]}>
      <Text style={{ color: active ? colors.primary : colors.text, fontWeight: active ? '700' : '500', fontSize: 13.5 }}>{label}</Text>
    </TouchableOpacity>
  );

  return (
    <View style={[st.screen, { backgroundColor: colors.bg }]}>
      <Stack.Screen options={{ headerShown: true, headerStyle: { backgroundColor: colors.bg }, headerTintColor: colors.text, headerShadowVisible: false, title: 'Navigate', headerTitleAlign: 'center' }} />

      {/* Live banner while navigating */}
      <NavBanner />

      {banner.active ? (
        <View style={{ flex: 1 }}>
          <NavMap style={{ flex: 1 }} />
          <View style={[st.sheet, { backgroundColor: colors.card, borderTopColor: colors.border, paddingBottom: 22 + insets.bottom }]}>
            <View style={{ flex: 1 }}>
              <Text numberOfLines={1} style={[st.sheetInstr, { color: colors.text }]}>
                {banner.rerouting ? 'Rerouting…' : (banner.instruction || 'Continue')}
              </Text>
              <Text numberOfLines={1} style={{ color: colors.text + '88', fontSize: 12.5, marginTop: 2 }}>
                {banner.roadName ? banner.roadName + ' · ' : ''}{Math.round(banner.remainingM)} m to go · {s.profile}
              </Text>
            </View>
            <TouchableOpacity onPress={() => stopNavigation()} style={[st.endBtn, { backgroundColor: colors.danger }]}>
              <Ionicons name="stop" size={16} color="#fff" />
              <Text style={st.endTxt}>End</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : (
        <ScrollView contentContainerStyle={[st.setup, { paddingBottom: 48 + insets.bottom }]} keyboardShouldPersistTaps="handled">
          {/* Location Lock — geofence utility (openspec: location-lock) */}
          {LOCATION_LOCK && (
            <TouchableOpacity onPress={() => router.push('/location-lock')}
              style={[st.lockEntry, { borderColor: lock.active ? '#22C55E' : colors.border, backgroundColor: colors.card }]}>
              <View style={[st.lockEntryIcon, { backgroundColor: (lock.active ? '#22C55E' : colors.primary) + '1a' }]}>
                <Ionicons name={lock.active ? 'lock-closed' : 'radio-button-on'} size={20}
                  color={lock.active ? '#22C55E' : colors.primary} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.text, fontWeight: '800', fontSize: 14.5 }}>
                  {lock.active ? 'Location Locked' : 'Location Lock'}
                </Text>
                <Text style={{ color: colors.text + '88', fontSize: 12.5, marginTop: 1 }}>
                  {lock.active
                    ? `${Math.round(lock.distance)} m of ${Math.round(lock.radius)} m · ${(lock.state ?? 'safe').toUpperCase()}`
                    : 'Lock a spot, get alarmed if you leave it'}
                </Text>
              </View>
              <Ionicons name="chevron-forward" size={18} color={colors.text + '66'} />
            </TouchableOpacity>
          )}

          {/* destination */}
          <Text style={[st.h, { color: colors.text }]}>Destination</Text>
          <View style={[st.searchRow, { borderColor: colors.border, backgroundColor: colors.surface }]}>
            <Ionicons name="search" size={18} color={colors.text + '99'} />
            <TextInput
              value={query} onChangeText={setQuery} onSubmitEditing={search} returnKeyType="search"
              placeholder='Address or "lat, lng"' placeholderTextColor={colors.text + '66'}
              style={[st.input, { color: colors.text }]}
            />
            {searching ? <ActivityIndicator size="small" color={colors.primary} />
              : <TouchableOpacity onPress={search}><Text style={{ color: colors.primary, fontWeight: '700' }}>Find</Text></TouchableOpacity>}
          </View>
          {sugs.length > 0 && (
            <View style={[st.sugBox, { borderColor: colors.border, backgroundColor: colors.card }]}>
              {sugs.map((h, i) => (
                <TouchableOpacity key={i} onPress={() => pickSug(h)}
                  style={[st.sugRow, i > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderColor: colors.border }]}>
                  <Ionicons name="location-outline" size={16} color={colors.primary} />
                  <Text numberOfLines={1} style={{ color: colors.text, flex: 1, fontSize: 14 }}>{h.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
          )}
          {dest && (
            <View style={[st.destPill, { backgroundColor: colors.primary + '14' }]}>
              <Ionicons name="flag" size={16} color={colors.primary} />
              <Text numberOfLines={1} style={{ color: colors.text, flex: 1 }}>{dest.name}</Text>
              <Text style={{ color: colors.text + '77', fontSize: 12 }}>{dest.coords.lat.toFixed(4)}, {dest.coords.lng.toFixed(4)}</Text>
            </View>
          )}
          {dest && (
            <NavMap
              data={preview ?? { shape: [], pos: null, dest: dest.coords, heading: 0 }}
              follow={false}
              style={[st.previewMap, { borderColor: colors.border }]}
            />
          )}

          {/* Direction Lock — locked for the trip once you start */}
          <Text style={[st.h, { color: colors.text, marginTop: 22 }]}>Direction Lock (vibration profile)</Text>
          <View style={st.chips}>
            {PROFILES.map((p) => <Chip key={p.key} active={s.profile === p.key} label={p.label} onPress={() => setNavSettings({ profile: p.key })} />)}
          </View>

          {/* guidance mode */}
          <Text style={[st.h, { color: colors.text, marginTop: 22 }]}>Guidance</Text>
          <View style={st.chips}>
            {MODES.map((m) => <Chip key={m.key} active={s.mode === m.key} label={m.label} onPress={() => setNavSettings({ mode: m.key })} />)}
          </View>

          {/* timing + travel mode */}
          <Text style={[st.h, { color: colors.text, marginTop: 22 }]}>Alert timing</Text>
          <View style={st.chips}>
            {(['early', 'normal', 'late'] as const).map((t) => <Chip key={t} active={s.timing === t} label={t[0].toUpperCase() + t.slice(1)} onPress={() => setNavSettings({ timing: t })} />)}
          </View>
          <Text style={[st.h, { color: colors.text, marginTop: 22 }]}>Travel mode</Text>
          <View style={st.chips}>
            {(['auto', 'motorcycle', 'bicycle', 'pedestrian', 'truck'] as const).map((c) => <Chip key={c} active={s.costing === c} label={c === 'auto' ? 'Car' : c[0].toUpperCase() + c.slice(1)} onPress={() => setNavSettings({ costing: c })} />)}
          </View>

          <TouchableOpacity disabled={!dest || starting} onPress={start}
            style={[st.startBtn, { backgroundColor: dest ? colors.primary : colors.border }]}>
            {starting ? <ActivityIndicator color="#fff" />
              : <><Ionicons name="navigate" size={18} color={dest ? '#fff' : colors.textDim} /><Text style={[st.startTxt, !dest && { color: colors.textDim }]}>Start navigation</Text></>}
          </TouchableOpacity>
          {Platform.OS === 'ios' && <Text style={{ color: colors.text + '77', fontSize: 12, textAlign: 'center', marginTop: 10 }}>iOS plays intensity accents; Android plays the full vibration patterns.</Text>}
        </ScrollView>
      )}
    </View>
  );
}

const st = StyleSheet.create({
  screen: { flex: 1 },
  setup: { padding: 16, paddingBottom: 48 },
  lockEntry: { flexDirection: 'row', alignItems: 'center', gap: 12, borderWidth: 1.5, borderRadius: 14, padding: 12, marginBottom: 20 },
  lockEntryIcon: { width: 40, height: 40, borderRadius: 20, alignItems: 'center', justifyContent: 'center' },
  h: { fontSize: 13, fontWeight: '700', letterSpacing: 0.3, textTransform: 'uppercase', marginBottom: 10, opacity: 0.9 },
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 10, borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, height: 48 },
  sugBox: { borderWidth: 1, borderRadius: 12, marginTop: 6, overflow: 'hidden' },
  sugRow: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 11 },
  input: { flex: 1, fontSize: 15 },
  destPill: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12, padding: 12, borderRadius: 10 },
  previewMap: { height: 210, borderRadius: 14, borderWidth: 1, marginTop: 14 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 8 },
  startBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 52, borderRadius: 14, marginTop: 30 },
  startTxt: { color: '#fff', fontSize: 16, fontWeight: '800' },
  sheet: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 14, paddingBottom: 22, borderTopWidth: StyleSheet.hairlineWidth },
  sheetInstr: { fontSize: 17, fontWeight: '800' },
  endBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, height: 44, paddingHorizontal: 18, borderRadius: 12 },
  endTxt: { color: '#fff', fontSize: 14, fontWeight: '800' },
});
