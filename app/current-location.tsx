// app/current-location.tsx
// Current Location — share exact coordinates as a snapshot
// Uses expo-location for real GPS, sends as an ordinary 'location' chat message

import { Ionicons } from '@expo/vector-icons';
import React, { useEffect, useRef, useState, useMemo } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, Alert, Platform, ActivityIndicator, Linking,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { Stack, useRouter, useLocalSearchParams } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as Location from 'expo-location';
import { sendMessage } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import { getPosition, describeAge } from '../lib/currentPosition';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function CurrentLocationScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { chatId } = useLocalSearchParams<{ chatId?: string; peerUid?: string }>();

  const [location, setLocation] = useState<Location.LocationObject | null>(null);
  // Set when no current fix could be had and `location` is the device's last
  // known position: how old it was when read. null = `location` is current.
  const [staleAgeMs, setStaleAgeMs] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [sharing, setSharing] = useState(false);
  const sharingRef = useRef(false);
  const [address, setAddress] = useState('');
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  // Why the last attempt found nothing: permission refused, or no GPS fix.
  const [locError, setLocError] = useState<null | 'denied' | 'gps'>(null);

  const getLocation = async () => {
    setLoading(true);
    setLocError(null);
    try {
      const { status } = await Location.requestForegroundPermissionsAsync();
      if (!mounted.current) return;
      if (status !== 'granted') { setLocError('denied'); return; }

      const fix = await getPosition({ accuracy: Location.Accuracy.High });
      if (!mounted.current) return;
      if (!fix) { setLocError('gps'); return; }
      const loc = fix.location;
      setLocation(loc);
      setStaleAgeMs(fix.stale ? fix.ageMs : null);
      // The address shown must belong to the position shown.
      setAddress('');

      // Reverse geocode for address. Not awaited: the lookup can be slow and
      // the coordinates are already on screen.
      Location.reverseGeocodeAsync({
        latitude: loc.coords.latitude,
        longitude: loc.coords.longitude,
      }).then(([geo]) => {
        if (geo && mounted.current) {
          setAddress([geo.street, geo.city, geo.region, geo.country].filter(Boolean).join(', '));
        }
      }).catch(() => {});
    } catch {
      if (mounted.current) setLocError('gps');
    } finally {
      if (mounted.current) setLoading(false);
    }
  };

  // Shown under whichever button started the attempt; that button is the retry.
  const errorBox = locError ? (
    <View style={s.errBox}>
      <Text style={s.errTxt}>
        {locError === 'denied'
          ? 'Location permission is off. Allow location access for VaultChat, then try again.'
          : "Couldn't get your location. Check that GPS / Location is turned on, then try again."}
      </Text>
      {locError === 'denied' && (
        <TouchableOpacity onPress={() => Linking.openSettings()} hitSlop={8}>
          <Text style={s.errLink}>Open settings</Text>
        </TouchableOpacity>
      )}
    </View>
  ) : null;

  const send = async () => {
    if (!location || !chatId || sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    try {
      // An old position is labelled with the time it was taken, in the text the
      // other person sees on the pin, so it cannot read as "I am here now".
      const taken = new Date(location.timestamp || Date.now() - (staleAgeMs ?? 0)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const label = staleAgeMs != null ? [`Last known location at ${taken}`, address].filter(Boolean).join(' · ') : address;
      // Send as a location-type chat message. Coordinates ride in the CONTENT
      // (end-to-end encrypted in direct chats), NOT in plaintext meta.
      await sendMessage(chatId, JSON.stringify({
        lat: location.coords.latitude,
        lng: location.coords.longitude,
        accuracy: location.coords.accuracy,
        address: label,
        live: false,
      }), 'location');

      Alert.alert('Shared!', staleAgeMs != null ? 'Your last known location has been sent' : 'Your current location has been sent', [
        { text: 'OK', onPress: () => router.back() },
      ]);
    } catch (e: any) {
      Alert.alert('Could not share', friendlyError(e, "Couldn't send your location."));
    } finally {
      sharingRef.current = false;
      if (mounted.current) setSharing(false);
    }
  };

  const shareLocation = () => {
    if (!location || !chatId) {
      Alert.alert('Error', 'No location or chat to share to');
      return;
    }
    if (staleAgeMs == null) { send(); return; }
    Alert.alert(
      'Not your current location',
      `We couldn't get a GPS fix. This is where your phone last knew it was, ${describeAge(staleAgeMs)}. Send it anyway?`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Send last known', onPress: () => { send(); } },
      ],
    );
  };

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={[s.header, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={s.headerTitle}>{'\uD83D\uDCCC'} Current Location</Text>
          <Text style={s.headerSub}>Share your exact coordinates instantly</Text>
        </View>
      </View>

      <View style={[s.body, { paddingBottom: 24 + insets.bottom }]}>
        {!location ? (
          <>
            <Text style={s.bigIcon}>{'\uD83D\uDCCC'}</Text>
            <Text style={s.title}>Share Current Location</Text>
            <Text style={s.sub}>
              Get your precise GPS coordinates and share them as a snapshot. The location is a one-time pin — not live tracking.
            </Text>
            <TouchableOpacity style={s.getBtn} onPress={getLocation} disabled={loading} activeOpacity={0.8}>
              {loading ? (
                <ActivityIndicator color="#FFF" />
              ) : (
                <>
                  <Ionicons name="location" size={18} color="#FFF" />
                  <Text style={[s.getBtnTxt, { marginLeft: 8 }]}>{locError ? 'Try Again' : 'Get My Location'}</Text>
                </>
              )}
            </TouchableOpacity>
            {errorBox}
            <View style={s.infoCard}>
              <Text style={s.infoIcon}>{'\uD83D\uDD12'}</Text>
              <Text style={s.infoTxt}>A one-time pin — not live tracking. Only shared with this chat.</Text>
            </View>
          </>
        ) : (
          <>
            <View style={s.locCard}>
              <Text style={s.locIcon}>{'\uD83D\uDCCD'}</Text>
              <Text style={s.locTitle}>{staleAgeMs != null ? 'Last Known Location' : 'Location Found'}</Text>
              {staleAgeMs != null && (
                <Text style={s.staleNote}>
                  Not a current fix: this is where your phone last knew it was, {describeAge(staleAgeMs)}. Tap Refresh Location to try again.
                </Text>
              )}
              <View style={s.coordRow}>
                <View style={s.coordItem}>
                  <Text style={s.coordLabel}>Latitude</Text>
                  <Text style={s.coordVal}>{location.coords.latitude.toFixed(6)}</Text>
                </View>
                <View style={s.coordItem}>
                  <Text style={s.coordLabel}>Longitude</Text>
                  <Text style={s.coordVal}>{location.coords.longitude.toFixed(6)}</Text>
                </View>
              </View>
              {location.coords.altitude != null && (
                <View style={s.coordItem}>
                  <Text style={s.coordLabel}>Altitude</Text>
                  <Text style={s.coordVal}>{location.coords.altitude.toFixed(1)}m</Text>
                </View>
              )}
              {location.coords.accuracy != null && (
                <Text style={s.coordLabel}>Accuracy: {'\u00B1'}{location.coords.accuracy.toFixed(0)}m</Text>
              )}
              {address ? <Text style={s.addressTxt}>{'\uD83C\uDFE0'} {address}</Text> : null}
            </View>

            {chatId ? (
              <TouchableOpacity style={[s.shareBtn, sharing && { opacity: 0.6 }]} onPress={shareLocation} disabled={sharing || loading} activeOpacity={0.8}>
                {sharing ? <ActivityIndicator color="#FFF" /> : (
                  <>
                    <Ionicons name="share-outline" size={18} color="#FFF" />
                    <Text style={[s.shareBtnTxt, { marginLeft: 8 }]}>Share to Chat</Text>
                  </>
                )}
              </TouchableOpacity>
            ) : (
              <Text style={s.noChat}>Open from a chat to share location</Text>
            )}

            <TouchableOpacity style={s.refreshBtn} onPress={getLocation} disabled={loading || sharing}>
              {loading
                ? <ActivityIndicator size="small" color={colors.textDim} />
                : <Ionicons name="refresh" size={16} color={colors.textDim} />}
              <Text style={[s.refreshBtnTxt, { marginLeft: 6 }]}>Refresh Location</Text>
            </TouchableOpacity>
            {errorBox}
          </>
        )}
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingBottom: 14, paddingHorizontal: 16, backgroundColor: c.card, borderBottomWidth: 1, borderBottomColor: c.border },
  backBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: c.surface, alignItems: 'center', justifyContent: 'center' },
  backTxt: { fontSize: 18, color: c.text },
  headerTitle: { fontSize: 16, fontWeight: '700', color: c.text },
  headerSub: { fontSize: 11, color: c.textDim, marginTop: 1 },

  body: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  bigIcon: { fontSize: 56, marginBottom: 16 },
  title: { fontSize: 22, fontWeight: '700', color: c.text, marginBottom: 8 },
  sub: { fontSize: 14, color: c.textDim, textAlign: 'center', lineHeight: 20, marginBottom: 28 },

  getBtn: { backgroundColor: c.purple, borderRadius: 16, paddingVertical: 16, paddingHorizontal: 40, marginBottom: 24, width: '100%', flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  getBtnTxt: { color: '#FFF', fontSize: 17, fontWeight: '700' },

  errBox: { width: '100%', marginBottom: 16, marginTop: 12, padding: 12, borderRadius: 12, borderWidth: 1, borderColor: c.danger + '55', backgroundColor: c.danger + '14', gap: 8 },
  errTxt: { color: c.text, fontSize: 13, lineHeight: 18 },
  errLink: { color: c.primary, fontSize: 14, fontWeight: '700' },

  infoCard: { flexDirection: 'row', gap: 10, backgroundColor: c.primary + '10', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: c.primary + '30', width: '100%' },
  infoIcon: { fontSize: 18 },
  infoTxt: { flex: 1, color: c.textDim, fontSize: 12, lineHeight: 17 },

  locCard: { backgroundColor: c.card, borderRadius: 18, padding: 20, width: '100%', marginBottom: 20, borderWidth: 1, borderColor: c.primary + '40', alignItems: 'center' },
  locIcon: { fontSize: 36, marginBottom: 8 },
  locTitle: { color: c.primary, fontSize: 18, fontWeight: '700', marginBottom: 16 },
  staleNote: { color: c.text, fontSize: 12.5, lineHeight: 18, textAlign: 'center', marginBottom: 14, padding: 10, borderRadius: 10, backgroundColor: c.danger + '14', borderWidth: 1, borderColor: c.danger + '44', alignSelf: 'stretch' },
  coordRow: { flexDirection: 'row', gap: 20, marginBottom: 12 },
  coordItem: { alignItems: 'center' },
  coordLabel: { color: c.textDim, fontSize: 11, fontWeight: '600', marginBottom: 4 },
  coordVal: { color: c.text, fontSize: 16, fontWeight: '700', fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace' },
  addressTxt: { color: c.text, fontSize: 13, marginTop: 12, textAlign: 'center' },

  shareBtn: { backgroundColor: c.primary, borderRadius: 16, paddingVertical: 16, width: '100%', flexDirection: 'row', justifyContent: 'center', alignItems: 'center', marginBottom: 12 },
  shareBtnTxt: { color: '#FFF', fontSize: 17, fontWeight: '700' },
  noChat: { color: c.textDim, fontSize: 13, marginBottom: 12 },
  refreshBtn: { backgroundColor: c.card, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 24, borderWidth: 1, borderColor: c.border, flexDirection: 'row', justifyContent: 'center', alignItems: 'center' },
  refreshBtnTxt: { color: c.textDim, fontSize: 14, fontWeight: '600' },
});
