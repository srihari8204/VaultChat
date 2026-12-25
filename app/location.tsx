import { HEADER_TOP } from '../constants/layout';
import { Ionicons } from '@expo/vector-icons';
// app/location.tsx — Location sharing (real, full-stack).
//
// Replaces the old screen that claimed "🔐 D2DE · AES-256-GCM · zero plaintext
// coordinates" while sending and encrypting nothing. Real behaviour now:
//   • Send current location → a real 'location' message through the normal
//     message pipeline (content = {lat,lng,address}); in direct chats it is
//     end-to-end encrypted exactly like a text message.
//   • Share live location → emits `live_location_update` over the socket, which
//     the server RELAYS to the chat with NO storage (server.js), and the peer's
//     open chat shows a live banner. Stops automatically after the chosen time.
// Honest copy only — no fabricated guarantees.

import { brandAlpha, type Palette } from '../constants/theme';
import { navigateTo } from '../lib/nav/openNavigation';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Location from 'expo-location';
import React, { useCallback, useEffect, useRef, useState , useMemo} from 'react';
import {
  ActivityIndicator, Alert, Linking, Platform, ScrollView,
  StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import { useTheme } from '../lib/theme';
import { sendMessage } from '../lib/chatService';
import { newLiveKey } from '../lib/liveLocationCrypto';
import { getLiveShare, onLiveShareChange, startLiveShare, stopLiveShare } from '../lib/liveShareSession';
import { getPosition, describeAge } from '../lib/currentPosition';
import { friendlyError } from '../lib/friendlyError';
import { AuroraBackground } from '../components/ui';
import LocationMap, { type MapPoint } from '../components/LocationMap';
import { readCache, writeCache } from '../lib/localCache';

// Last fix we actually got, so a re-open paints the right part of the world
// while the GPS warms up instead of a map of the whole subcontinent.
const LAST_FIX = 'location:lastFix';

const DURATIONS = [
  { label: '15 minutes', seconds: 900 },
  { label: '1 hour', seconds: 3600 },
  { label: '8 hours', seconds: 28800 },
];

function fmtClock(s: number): string {
  const m = Math.floor(s / 60), sec = s % 60;
  if (m >= 60) { const h = Math.floor(m / 60); return `${h}h ${m % 60}m`; }
  return `${m}:${String(sec).padStart(2, '0')}`;
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function LocationScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const params = useLocalSearchParams();
  const chatId = (params.chatId as string) || '';
  const chatName = (params.name as string) || 'this chat';

  const [loc, setLoc] = useState<Location.LocationObject | null>(null);
  // Set when no current fix could be had and `loc` is the device's last known
  // position: how old it was when read. null = `loc` is current.
  const [staleAgeMs, setStaleAgeMs] = useState<number | null>(null);
  const [address, setAddress] = useState('Getting your location…');
  const [loading, setLoading] = useState(true);
  const [permDenied, setPermDenied] = useState(false);
  const [locFailed, setLocFailed] = useState(false);
  const [sending, setSending] = useState(false);
  const [starting, setStarting] = useState(false);
  const busyRef = useRef(false);      // a send or a live start is in flight
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);

  const [selDuration, setSelDuration] = useState(0);
  const [live, setLive] = useState(false);
  const [timeLeft, setTimeLeft] = useState(0);
  // Render-only: the path drawn on the map while live sharing is running. It is
  // built from the fixes the watcher already delivers — nothing extra is
  // collected, stored or sent.
  const [trail, setTrail] = useState<MapPoint[]>([]);
  // Shown ONLY until the real fix lands, and only on the map — the address card
  // keeps saying "Getting your location…", so nothing stale is presented as now.
  const [lastFix, setLastFix] = useState<MapPoint | null>(null);

  const reverseGeocode = useCallback(async (latitude: number, longitude: number) => {
    try {
      const g = await Location.reverseGeocodeAsync({ latitude, longitude });
      const a = g[0];
      setAddress(a ? [a.name, a.street, a.city, a.region].filter(Boolean).join(', ') || `${latitude.toFixed(5)}, ${longitude.toFixed(5)}` : `${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
    } catch {
      setAddress(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);
    }
  }, []);

  // Also the Try again action.
  const locate = useCallback(async () => {
    setLoading(true);
    setLocFailed(false);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (!mountedRef.current) return;
      setPermDenied(status !== 'granted');
      if (status !== 'granted') return;
      const fix = await getPosition();
      if (!mountedRef.current) return;
      if (!fix) { setLocFailed(true); return; }
      const { latitude, longitude } = fix.location.coords;
      setLoc(fix.location);
      setStaleAgeMs(fix.stale ? fix.ageMs : null);
      writeCache(LAST_FIX, { lat: latitude, lng: longitude });
      setAddress(`${latitude.toFixed(5)}, ${longitude.toFixed(5)}`);   // what a pin sent before the lookup answers says
      reverseGeocode(latitude, longitude);
    } catch {
      if (mountedRef.current) setLocFailed(true);
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [reverseGeocode]);

  useEffect(() => {
    readCache<MapPoint>(LAST_FIX).then((c) => { if (c) setLastFix(c); });
    locate();
    // Leaving this screen does NOT stop a live share: it runs in
    // lib/liveShareSession until its time is up or the user presses Stop.
  }, [locate]);

  // Mirror the running share, if it is this chat's: state, path and countdown.
  useEffect(() => {
    const sync = () => {
      const cur = getLiveShare();
      const mine = cur?.chatId === chatId ? cur : null;
      setLive(!!mine);
      setTimeLeft(mine ? Math.max(0, Math.round((mine.until - Date.now()) / 1000)) : 0);
      setTrail(mine?.trail ?? []);
    };
    sync();
    const off = onLiveShareChange(sync);
    const t = setInterval(sync, 1000);
    return () => { off(); clearInterval(t); };
  }, [chatId]);

  const doSend = useCallback(async (label: string) => {
    if (!loc || busyRef.current) return;
    busyRef.current = true;
    setSending(true);
    try {
      const payload = JSON.stringify({
        lat: loc.coords.latitude, lng: loc.coords.longitude, address: label, live: false,
      });
      await sendMessage(chatId, payload, 'location');
      router.back();
    } catch (e: any) {
      Alert.alert('Could not send', friendlyError(e, "Couldn't send your location."));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setSending(false);
    }
  }, [loc, chatId, router]);

  const sendCurrent = useCallback(() => {
    if (!loc) { Alert.alert('Location unavailable', "We couldn't get your location. Tap Try again above."); return; }
    if (!chatId) { Alert.alert('No chat', 'Open this from a chat to share your location.'); return; }
    if (staleAgeMs == null) { doSend(address); return; }
    // An old position must not arrive looking like "I am here": ask first, and
    // put the time it was taken in the text the other person sees on the pin.
    const taken = new Date(loc.timestamp || Date.now() - staleAgeMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    Alert.alert(
      'Not your current location',
      `We couldn't get a GPS fix. This is where your phone last knew it was, ${describeAge(staleAgeMs)}. Send it anyway?`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Try again', onPress: () => { locate(); } },
        { text: 'Send last known', onPress: () => { doSend(`Last known location at ${taken} · ${address}`); } },
      ],
    );
  }, [loc, chatId, address, staleAgeMs, doSend, locate]);

  const startLive = useCallback(async () => {
    if (busyRef.current) return;
    if (!loc) { Alert.alert('Location unavailable', "We couldn't get your location. Tap Try again above."); return; }
    if (!chatId) { Alert.alert('No chat', 'Open this from a chat to share live location.'); return; }
    if (staleAgeMs != null) {
      // Live means "where I am now"; an old position would be shown as that.
      Alert.alert('No current location', `We only have where your phone was ${describeAge(staleAgeMs)}. Check that GPS is enabled, tap Try again, then start live location.`);
      return;
    }
    const other = getLiveShare();
    if (other && other.chatId !== chatId) {
      Alert.alert('Already sharing', 'You are sharing your live location in another chat. Stop that share first.');
      return;
    }
    const dur = DURATIONS[selDuration];
    const until = Date.now() + dur.seconds * 1000;

    // Per-session key. Delivered to the peer ONCE inside the initial E2E
    // 'location' message (content.lk), then used to encrypt every relayed update
    // so the server only ever sees opaque blobs.
    const liveKey = newLiveKey();
    busyRef.current = true;             // a second tap started a second, unstoppable watcher
    setStarting(true);
    try {
      const first = { lat: loc.coords.latitude, lng: loc.coords.longitude };
      await sendMessage(chatId, JSON.stringify({ ...first, address, live: true, lk: liveKey, until }), 'location');
      await startLiveShare({ chatId, key: liveKey, until, address, first });
    } catch (e: any) {
      Alert.alert('Could not start', friendlyError(e, "Couldn't start live location."));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setStarting(false);
    }
  }, [loc, chatId, selDuration, address, staleAgeMs]);

  if (permDenied) {
    return (
      <View style={[S.container, S.center]}>
      <AuroraBackground />
        <Text style={S.permTitle}>Location permission needed</Text>
        <Text style={S.permSub}>Allow location access to share your position.</Text>
        <TouchableOpacity style={S.primaryBtn} onPress={() => Linking.openSettings()}>
          <Text style={S.primaryBtnText}>Open settings</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={locate} disabled={loading} style={{ marginTop: 14 }}>
          <Text style={S.link}>Try again</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => router.back()} style={{ marginTop: 14 }}>
          <Text style={S.link}>Back</Text>
        </TouchableOpacity>
      </View>
    );
  }

  // While sharing, the newest position sent is where the user is.
  const here = live && trail.length ? trail[trail.length - 1] : null;
  const lat = here?.lat ?? loc?.coords.latitude;
  const lng = here?.lng ?? loc?.coords.longitude;

  return (
    <View style={S.container}>
      <View style={S.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} hitSlop={10}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>Share location</Text>
        <View style={{ width: 24 }} />
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        {/* The real map. While live sharing runs it also draws the path
            travelled so far, from the fixes the watcher already delivers. */}
        <LocationMap
          coord={lat != null && lng != null ? { lat, lng } : lastFix}
          status={lat != null && lng != null ? 'ok' : 'locating'}
          trail={live ? trail : null}
          height={220}
          style={{ marginBottom: 12 }}
        />

        {/* Address / coordinates */}
        <View style={S.mapCard}>
          {loading ? (
            <ActivityIndicator color={colors.primary} style={{ marginTop: 8 }} />
          ) : locFailed && lat == null ? (
            <>
              <Text style={S.address}>Couldn’t get your location</Text>
              <Text style={[S.coords, { textAlign: 'center' }]}>Check that GPS is enabled, then try again.</Text>
              <TouchableOpacity style={S.mapsBtn} onPress={locate}>
                <Ionicons name="refresh" size={15} color={colors.primary} />
                <Text style={S.mapsBtnText}>Try again</Text>
              </TouchableOpacity>
            </>
          ) : (
            <>
              <Text style={S.address} numberOfLines={2}>{address}</Text>
              {staleAgeMs != null && !live && (
                <>
                  <Text style={[S.coords, { textAlign: 'center' }]}>
                    Not a current fix: this is where your phone last knew it was, {describeAge(staleAgeMs)}.
                  </Text>
                  <TouchableOpacity style={S.mapsBtn} onPress={locate}>
                    <Ionicons name="refresh" size={15} color={colors.primary} />
                    <Text style={S.mapsBtnText}>Try again</Text>
                  </TouchableOpacity>
                </>
              )}
              {lat != null && lng != null && (
                <Text style={S.coords}>{lat.toFixed(5)}, {lng.toFixed(5)}</Text>
              )}
              {lat != null && lng != null && (
                <TouchableOpacity style={S.mapsBtn} onPress={() => navigateTo(lat, lng, address || 'Location')}>
                  <Ionicons name="navigate" size={15} color={colors.primary} />
                  <Text style={S.mapsBtnText}>Navigate here</Text>
                </TouchableOpacity>
              )}
            </>
          )}
        </View>

        {live ? (
          <View style={S.liveCard}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
              <View style={S.liveDot} />
              <Text style={S.liveTitle}>Sharing live with {chatName}</Text>
            </View>
            <Text style={S.liveSub}>{fmtClock(timeLeft)} remaining · updates as you move, and keeps sharing after you leave this screen</Text>
            <TouchableOpacity style={[S.primaryBtn, { backgroundColor: colors.danger, marginTop: 12 }]} onPress={() => stopLiveShare()}>
              <Text style={S.primaryBtnText}>Stop sharing</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            {/* Send current location */}
            <TouchableOpacity style={[S.primaryBtn, (sending || starting) && { opacity: 0.5 }]} onPress={sendCurrent} disabled={sending || starting || loading}>
              {sending ? <ActivityIndicator size="small" color="#fff" /> : <Text style={S.primaryBtnText}>{staleAgeMs != null ? 'Send last known location' : 'Send current location'}</Text>}
            </TouchableOpacity>
            <Text style={S.note}>
              Sends a pin to {chatName}. In direct chats it’s end-to-end encrypted, just like your messages.
            </Text>

            {/* Live location */}
            <Text style={S.sectionTitle}>SHARE LIVE FOR</Text>
            <View style={S.durRow}>
              {DURATIONS.map((d, i) => (
                <TouchableOpacity
                  key={d.label}
                  style={[S.durBtn, selDuration === i && S.durBtnActive]}
                  onPress={() => setSelDuration(i)}
                >
                  <Text style={[S.durText, selDuration === i && S.durTextActive]}>{d.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity style={[S.primaryBtn, { backgroundColor: colors.surfaceSolid, borderWidth: 1, borderColor: colors.glassStroke }]} onPress={startLive} disabled={loading || sending || starting}>
              {starting ? <ActivityIndicator size="small" color={colors.primary} /> : <Text style={[S.primaryBtnText, { color: colors.primary }]}>Start live location</Text>}
            </TouchableOpacity>
            <Text style={S.note}>
              Streams your position in real time. It’s relayed through the server and never stored,
              stops automatically after the time you pick, and updates while crazzychat is open.
            </Text>
          </>
        )}
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  center: { justifyContent: 'center', alignItems: 'center', padding: 32 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: HEADER_TOP, paddingBottom: 12, paddingHorizontal: 16, borderBottomWidth: 1, borderBottomColor: c.glassStroke },
  back: { color: c.text, fontSize: 32, fontWeight: '300', marginTop: -4 },
  title: { color: c.text, fontSize: 17, fontWeight: '800' },

  mapCard: { backgroundColor: c.glassSoft, borderRadius: 18, borderWidth: 1, borderColor: c.glassStroke, alignItems: 'center', padding: 22, gap: 6 },
  address: { color: c.text, fontSize: 15, fontWeight: '700', textAlign: 'center', marginTop: 6 },
  coords: { color: c.textDim, fontSize: 12.5 },
  mapsBtn: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 10, paddingHorizontal: 16, paddingVertical: 9, borderRadius: 10, backgroundColor: brandAlpha(0.12) },
  mapsBtnText: { color: c.primary, fontSize: 13, fontWeight: '700' },

  primaryBtn: { marginTop: 16, backgroundColor: c.primary, paddingVertical: 15, borderRadius: 14, alignItems: 'center' },
  primaryBtnText: { color: '#fff', fontSize: 15, fontWeight: '800' },
  note: { color: c.textDim, fontSize: 12.5, lineHeight: 18, marginTop: 8, paddingHorizontal: 4 },

  sectionTitle: { color: c.textFaint, fontSize: 11, fontWeight: '800', letterSpacing: 1, marginTop: 26, marginBottom: 10, marginLeft: 4 },
  durRow: { flexDirection: 'row', gap: 8 },
  durBtn: { flex: 1, paddingVertical: 11, borderRadius: 12, backgroundColor: c.glassSoft, borderWidth: 1, borderColor: c.glassStroke, alignItems: 'center' },
  durBtnActive: { backgroundColor: brandAlpha(0.15), borderColor: c.primary },
  durText: { color: c.textDim, fontSize: 13, fontWeight: '600' },
  durTextActive: { color: c.primary, fontWeight: '800' },

  liveCard: { marginTop: 16, backgroundColor: 'rgba(239,68,68,0.07)', borderRadius: 16, borderWidth: 1, borderColor: 'rgba(239,68,68,0.3)', padding: 16 },
  liveDot: { width: 9, height: 9, borderRadius: 5, backgroundColor: c.danger },
  liveTitle: { color: c.text, fontSize: 15, fontWeight: '800' },
  liveSub: { color: c.textDim, fontSize: 12.5, marginTop: 4 },

  permTitle: { color: c.text, fontSize: 18, fontWeight: '800', textAlign: 'center' },
  permSub: { color: c.textDim, fontSize: 14, textAlign: 'center', marginTop: 8, marginBottom: 18 },
  link: { color: c.primary, fontSize: 14, fontWeight: '700' },
});
