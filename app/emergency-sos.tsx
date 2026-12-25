// app/emergency-sos.tsx — Emergency SOS
// Big red SOS button, shake detection, GPS alert to trusted contacts
// Countdown before sending, test mode, history
// Uses expo-location, expo-sensors (Accelerometer)

import { Ionicons } from '@expo/vector-icons';
import { brandAlpha, type Palette } from '../constants/theme';
import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView,
  Alert, ActivityIndicator, Vibration, Platform, Linking,
  Animated, Easing,
} from 'react-native';
import { useTheme } from '../lib/theme';
import { useRouter, Stack, useFocusEffect } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import * as Location from 'expo-location';
import { Accelerometer } from 'expo-sensors';
import { listTrustedContacts, sendSOS, listSOSHistory } from '../lib/chatService';
import { sosPosition, sosLocationLine, type SosPosition } from '../lib/currentPosition';
import { friendlyError } from '../lib/friendlyError';
import { AuroraBackground } from '../components/ui';
import { LoadError } from '../components/ui/LoadError';

interface SOSContact { uid: string; name: string; vaultId: string }
/** What the last SOS really did, for the confirmation. `total` is how many it was meant for. */
interface SOSOutcome { notified: number; total: number; pos: SosPosition }

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

// TEMPORARY INSTRUMENTATION (2026-09-20). This route does not navigate: not
// from a deep link, not from the in-app SOS control, and JS logs nothing at
// all either way. The bundle contains this screen and its imports resolve
// everywhere else, so the remaining question is whether this module is ever
// EVALUATED. These two lines answer it and come straight back out.
console.warn('[sos-probe] module evaluated');

export default function EmergencySOSScreen() {
  console.warn('[sos-probe] component rendering');
  const { colors } = useTheme();
  const styles = useS();
  const router = useRouter();

  // State
  const [trustedContacts, setTrustedContacts] = useState<SOSContact[]>([]);
  const [selectedContacts, setSelectedContacts] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [contactsErr, setContactsErr] = useState<unknown>(null);
  const [countdown, setCountdown] = useState<number | null>(null);
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState(false);
  // Who was reached and what they were told about the location. The sender has
  // to know both, because the whole point of the alert is "come find me".
  const [outcome, setOutcome] = useState<SOSOutcome | null>(null);
  const [testMode, setTestMode] = useState(false);
  const [history, setHistory] = useState<any[]>([]);
  const [historyErr, setHistoryErr] = useState(false);
  const [shakeEnabled, setShakeEnabled] = useState(true);
  const [focused, setFocused] = useState(true);

  // Animations
  const pulseAnim = useRef(new Animated.Value(1)).current;
  const countdownTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const shakeRef = useRef({ count: 0, lastShake: 0 });

  // Read by the countdown and the shake listener, which outlive a render: the
  // list sent must be the one on screen when the SOS goes, not the one from
  // when the countdown started.
  const alive = useRef(true);
  const sendingRef = useRef(false);
  const sentRef = useRef(false);
  sentRef.current = sent;
  const contactsRef = useRef<SOSContact[]>([]);
  contactsRef.current = trustedContacts;
  const selectedRef = useRef<string[]>([]);
  selectedRef.current = selectedContacts;
  // False while the contact list is still loading or could not be loaded.
  const listKnownRef = useRef(false);
  listKnownRef.current = !loading && !contactsErr;

  // P1.4 (leak fix): the countdown interval was only cleared on natural
  // completion or explicit cancel. Unmounting mid-countdown left it firing
  // setCountdown() on an unmounted screen. Clear it on unmount unconditionally.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (countdownTimer.current) { clearInterval(countdownTimer.current); countdownTimer.current = null; }
    };
  }, []);

  // Pulse animation for SOS button
  useEffect(() => {
    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 1.08, duration: 800, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 800, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      ])
    );
    pulse.start();
    return () => pulse.stop();
  }, [pulseAnim]);

  // Ask for location when the screen opens, not when the SOS fires: a system
  // permission dialog in the middle of sending would hold the alert back until
  // someone answered it.
  useEffect(() => {
    Location.requestForegroundPermissionsAsync().catch(() => {});
  }, []);

  const loadTrustedContacts = useCallback(async () => {
    if (contactsRef.current.length === 0) setLoading(true);
    try {
      const tc = await listTrustedContacts();
      if (!alive.current) return;
      const contacts: SOSContact[] = tc.map(c => ({ uid: c.userId, name: c.name || 'Unknown', vaultId: c.vaultId || c.userId.slice(0, 8) }));
      // Keep what was unticked across a reload; a contact added meanwhile starts ticked.
      const known = new Set(contactsRef.current.map(c => c.uid));
      const picked = new Set(selectedRef.current);
      setSelectedContacts(contacts.filter(c => !known.has(c.uid) || picked.has(c.uid)).map(c => c.uid));
      setTrustedContacts(contacts);
      setContactsErr(null);
    } catch (e) {
      // A failed refresh keeps the list already on screen.
      if (alive.current && contactsRef.current.length === 0) setContactsErr(e ?? true);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  const loadHistory = useCallback(async () => {
    try {
      const h = await listSOSHistory();
      if (!alive.current) return;
      setHistory(h);
      setHistoryErr(false);
    } catch { if (alive.current) setHistoryErr(true); }
  }, []);

  // On open and again on return: contacts are added on another screen.
  useFocusEffect(useCallback(() => {
    setFocused(true);
    loadTrustedContacts();
    loadHistory();
    return () => setFocused(false);
  }, [loadTrustedContacts, loadHistory]));

  const toggleContact = (uid: string) => {
    setSelectedContacts(prev =>
      prev.includes(uid) ? prev.filter(u => u !== uid) : [...prev, uid]
    );
  };

  const triggerSOS = async (isTest: boolean) => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const pos = await sosPosition();   // never throws, bounded

      // Dispatch via backend — pushes to the selected trusted contacts. With no
      // list (it is still loading, or failed to load) the server alerts every
      // trusted contact, which beats refusing to send.
      const res = await sendSOS(pos.lat, pos.lng, isTest, listKnownRef.current ? selectedRef.current : undefined, pos.ageMs);
      if (!alive.current) return;

      const notified = Number(res?.contactsNotified) || 0;
      setOutcome({ notified, total: Math.max(notified, Number(res?.contactsTotal) || 0), pos });
      setSent(true);
      Vibration.vibrate([0, 500, 200, 500]);
      loadHistory();
    } catch (e) {
      if (!alive.current) return;
      Alert.alert(
        isTest ? 'Test SOS not sent' : 'SOS not sent',
        `${friendlyError(e, "The alert couldn't be sent.")}${isTest ? '' : '\n\nWe could not confirm that anyone was alerted. If you are in danger, call your local emergency number.'}`,
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Try again', onPress: () => { triggerSOS(isTest); } },
        ],
      );
    } finally {
      sendingRef.current = false;
      if (alive.current) setSending(false);
    }
  };

  const startCountdown = (isTest: boolean) => {
    // One countdown at a time: a second one replaced the first one's handle, so
    // CANCEL stopped only one of them and the SOS went out anyway.
    if (countdownTimer.current || sendingRef.current) return;
    if (listKnownRef.current && selectedRef.current.length === 0) {
      Alert.alert('No Contacts', contactsRef.current.length === 0
        ? 'There is nobody to alert yet. Set up a trusted contact first.'
        : 'Select at least one trusted contact to send SOS to.');
      return;
    }
    setTestMode(isTest);
    setCountdown(5);
    setSent(false);

    let count = 5;
    countdownTimer.current = setInterval(() => {
      count -= 1;
      if (count <= 0) {
        if (countdownTimer.current) { clearInterval(countdownTimer.current); countdownTimer.current = null; }
        setCountdown(null);
        triggerSOS(isTest);
      } else {
        setCountdown(count);
        if (Platform.OS !== 'web') Vibration.vibrate(100);
      }
    }, 1000);
  };
  const startCountdownRef = useRef(startCountdown);
  startCountdownRef.current = startCountdown;

  const cancelCountdown = () => {
    if (countdownTimer.current) {
      clearInterval(countdownTimer.current);
      countdownTimer.current = null;
    }
    setCountdown(null);
  };

  // Shake detection — only while this screen is the one in front. It stays
  // mounted under anything opened from it, and a shake there would run the
  // countdown where nobody can see or cancel it.
  useEffect(() => {
    if (!shakeEnabled || !focused || Platform.OS === 'web') return;
    const SHAKE_THRESHOLD = 1.8;
    // One swing of the phone spans several samples; count it once.
    const MIN_GAP_MS = 250;
    shakeRef.current = { count: 0, lastShake: 0 };
    Accelerometer.setUpdateInterval(100);
    const subscription = Accelerometer.addListener(({ x, y, z }) => {
      if (Math.sqrt(x * x + y * y + z * z) <= SHAKE_THRESHOLD) return;
      const now = Date.now();
      const gap = now - shakeRef.current.lastShake;
      if (gap < MIN_GAP_MS) return;
      shakeRef.current.count = gap < 1000 ? shakeRef.current.count + 1 : 1;
      shakeRef.current.lastShake = now;

      if (shakeRef.current.count >= 3) {
        shakeRef.current.count = 0;
        if (countdownTimer.current || sendingRef.current || sentRef.current) return;
        Vibration.vibrate([0, 200, 100, 200]);
        startCountdownRef.current(false);
      }
    });
    return () => subscription.remove();
  }, [shakeEnabled, focused]);

  const formatTime = (ts: any) => {
    if (!ts) return 'Unknown';
    try {
      const d = new Date(ts.toDate ? ts.toDate() : ts);
      return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch { return 'Unknown'; }
  };

  return (
    <View style={styles.container}>
      <AuroraBackground />
      <Stack.Screen options={{ headerShown: false }} />

      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} style={styles.backBtn}>
          <Ionicons name="arrow-back" size={20} color={colors.accent} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Emergency SOS</Text>
        <View style={{ width: 40 }} />
      </View>

      <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>

        {/* SOS Button */}
        <View style={styles.sosSection}>
          {countdown !== null ? (
            // Countdown state
            <View style={styles.countdownContainer}>
              <Text style={styles.countdownLabel}>{testMode ? 'TEST ' : ''}SOS in</Text>
              <Text style={styles.countdownNumber}>{countdown}</Text>
              <TouchableOpacity onPress={cancelCountdown} style={styles.cancelBtn}>
                <Text style={styles.cancelBtnText}>CANCEL</Text>
              </TouchableOpacity>
            </View>
          ) : sending ? (
            // Sending state
            <View style={styles.sendingContainer}>
              <ActivityIndicator size="large" color={colors.danger} />
              <Text style={styles.sendingText}>Sending SOS...</Text>
            </View>
          ) : sent ? (
            // Sent state
            <View style={styles.sentContainer}>
              {outcome && outcome.notified > 0 ? (
                <>
                  <Text style={styles.sentCheck}>✓</Text>
                  <Text style={styles.sentText}>{testMode ? 'Test SOS Sent' : 'SOS Sent!'}</Text>
                  <Text style={styles.sentSub}>
                    {outcome.total > outcome.notified
                      ? `Sent to ${outcome.notified} of ${outcome.total} contacts. The others have no phone that can receive alerts right now.`
                      : `Sent to ${outcome.notified} contact${outcome.notified === 1 ? '' : 's'}`}
                  </Text>
                  <Text style={outcome.pos.where === 'current' ? styles.sentSub : styles.sentWarn}>{sosLocationLine(outcome.pos)}</Text>
                  {outcome.pos.noPermission && (
                    <TouchableOpacity onPress={() => Linking.openSettings()} hitSlop={8} accessibilityRole="button">
                      <Text style={styles.sentLink}>Open settings</Text>
                    </TouchableOpacity>
                  )}
                </>
              ) : (
                // The server took the request but could not reach anybody.
                <>
                  <Ionicons name="warning" size={44} color={colors.danger} />
                  <Text style={styles.sentText}>Nobody was alerted</Text>
                  <Text style={styles.sentWarn}>
                    {outcome && outcome.total > 0
                      ? `None of your contacts has a phone that can receive alerts right now. ${testMode ? 'Ask them to open crazzychat and allow notifications.' : 'Call them, or your local emergency number.'}`
                      : `You have no trusted contacts to alert. Add one${testMode ? '.' : ', or call your local emergency number.'}`}
                  </Text>
                </>
              )}
              <TouchableOpacity onPress={() => setSent(false)} style={styles.resetBtn}>
                <Text style={styles.resetBtnText}>OK</Text>
              </TouchableOpacity>
            </View>
          ) : (
            // Default state — big SOS button
            <>
              <Text style={styles.sosHint}>Press and hold or shake 3 times</Text>
              <Animated.View style={{ transform: [{ scale: pulseAnim }] }}>
                <TouchableOpacity
                  onLongPress={() => startCountdown(false)}
                  delayLongPress={500}
                  style={styles.sosButton}
                  activeOpacity={0.8}
                >
                  <LinearGradient colors={['#FF2D2D', '#CC0000']} style={styles.sosGradient}>
                    <Text style={styles.sosText}>SOS</Text>
                  </LinearGradient>
                </TouchableOpacity>
              </Animated.View>
              <TouchableOpacity onPress={() => startCountdown(true)} style={styles.testBtn}>
                <Text style={styles.testBtnText}>Send Test SOS</Text>
              </TouchableOpacity>
            </>
          )}
        </View>

        {/* Shake detection toggle */}
        <View style={styles.shakeRow}>
          <View>
            <Text style={styles.shakeTitle}>Shake Detection</Text>
            <Text style={styles.shakeSub}>Shake 3 times to trigger SOS</Text>
          </View>
          <TouchableOpacity
            style={[styles.toggleBtn, shakeEnabled && styles.toggleBtnActive]}
            onPress={() => setShakeEnabled(!shakeEnabled)}
          >
            <Text style={[styles.toggleText, shakeEnabled && styles.toggleTextActive]}>
              {shakeEnabled ? 'ON' : 'OFF'}
            </Text>
          </TouchableOpacity>
        </View>

        {/* Trusted Contacts for SOS */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>SOS Contacts</Text>
          {loading ? (
            <ActivityIndicator color={colors.accent} style={{ marginTop: 16 }} />
          ) : contactsErr ? (
            <View style={styles.emptyCard}>
              <LoadError compact style={{ alignSelf: 'stretch' }} error={contactsErr} fallback="Couldn't load your trusted contacts." onRetry={loadTrustedContacts} />
              <Text style={styles.contactId}>An SOS sent now goes to all of your trusted contacts.</Text>
            </View>
          ) : trustedContacts.length === 0 ? (
            <View style={styles.emptyCard}>
              <Text style={styles.emptyText}>No trusted contacts set up</Text>
              <TouchableOpacity onPress={() => router.push('/trusted-contacts')} style={styles.setupBtn}>
                <Text style={styles.setupBtnText}>Set Up Trusted Contacts</Text>
              </TouchableOpacity>
            </View>
          ) : (
            trustedContacts.map(contact => (
              <TouchableOpacity
                key={contact.uid}
                style={[styles.contactRow, selectedContacts.includes(contact.uid) && styles.contactSelected]}
                onPress={() => toggleContact(contact.uid)}
              >
                <View style={[styles.contactCheck, selectedContacts.includes(contact.uid) && styles.contactCheckActive]}>
                  {selectedContacts.includes(contact.uid) && <Ionicons name="checkmark" size={14} color={colors.accent} />}
                </View>
                <View style={styles.contactInfo}>
                  <Text numberOfLines={1} style={styles.contactName}>{contact.name}</Text>
                  <Text style={styles.contactId}>@{contact.vaultId}</Text>
                </View>
              </TouchableOpacity>
            ))
          )}
        </View>

        {/* SOS History */}
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>History</Text>
          {history.length === 0 && historyErr ? (
            <LoadError compact fallback="Couldn't load your SOS history." onRetry={loadHistory} />
          ) : history.length === 0 ? (
            <Text style={styles.noHistory}>No SOS activations yet</Text>
          ) : (
            history.map(item => (
              <View key={item.id} style={styles.historyRow}>
                <View style={[styles.historyDot, { backgroundColor: item.type === 'test' ? colors.primary : colors.danger }]} />
                <View style={styles.historyInfo}>
                  <Text style={styles.historyType}>
                    {item.type === 'test' ? 'Test SOS' : 'Emergency SOS'}
                  </Text>
                  <Text style={styles.historyTime}>{formatTime(item.createdAt)}</Text>
                </View>
                <Text style={styles.historyContacts}>{item.contactsNotified} notified</Text>
              </View>
            ))
          )}
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>
    </View>
  );
}

const SOS_SIZE = 160;
const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: Platform.OS === 'ios' ? 56 : 40, paddingHorizontal: 16, paddingBottom: 14 },
  backBtn: { width: 40, height: 40, borderRadius: 12, backgroundColor: 'rgba(74,159,255,0.08)', justifyContent: 'center', alignItems: 'center' },
  backArrow: { color: c.accent, fontSize: 20 },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '700' },
  scroll: { flex: 1 },
  scrollContent: { paddingHorizontal: 16 },

  // SOS Button
  sosSection: { alignItems: 'center', marginVertical: 30 },
  sosHint: { color: c.textDim, fontSize: 14, marginBottom: 20, textAlign: 'center' },
  sosButton: { width: SOS_SIZE, height: SOS_SIZE, borderRadius: SOS_SIZE / 2, overflow: 'hidden', elevation: 10, shadowColor: c.danger, shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.5, shadowRadius: 20 },
  sosGradient: { flex: 1, justifyContent: 'center', alignItems: 'center', borderRadius: SOS_SIZE / 2, borderWidth: 4, borderColor: 'rgba(255,45,45,0.5)' },
  sosText: { color: '#FFF', fontSize: 48, fontWeight: '900', letterSpacing: 6 },
  testBtn: { marginTop: 20, paddingHorizontal: 24, paddingVertical: 10, borderRadius: 8, borderWidth: 1, borderColor: 'rgba(251,191,36,0.3)', backgroundColor: 'rgba(251,191,36,0.08)' },
  testBtnText: { color: c.text, fontSize: 14, fontWeight: '600' },

  // Countdown
  countdownContainer: { alignItems: 'center' },
  countdownLabel: { color: c.danger, fontSize: 18, fontWeight: '600', marginBottom: 10 },
  countdownNumber: { color: c.text, fontSize: 72, fontWeight: '900' },
  cancelBtn: { marginTop: 20, backgroundColor: 'rgba(255,60,110,0.15)', paddingHorizontal: 40, paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: c.danger },
  cancelBtnText: { color: c.danger, fontSize: 18, fontWeight: '800', letterSpacing: 2 },

  // Sending/Sent
  sendingContainer: { alignItems: 'center', marginVertical: 30 },
  sendingText: { color: c.danger, fontSize: 16, fontWeight: '600', marginTop: 12 },
  sentContainer: { alignItems: 'center', marginVertical: 20 },
  sentCheck: { fontSize: 48, color: c.primary },
  sentText: { color: c.text, fontSize: 22, fontWeight: '700', marginTop: 8 },
  sentSub: { color: c.textDim, fontSize: 14, marginTop: 4, textAlign: 'center', paddingHorizontal: 20 },
  // Wraps and grows: this line is longer than the others and must stay
  // readable at any width or OS font scale.
  sentWarn: { color: c.text, fontSize: 13, marginTop: 8, textAlign: 'center', paddingHorizontal: 20 },
  sentLink: { color: c.accent, fontSize: 14, fontWeight: '700', marginTop: 10 },
  resetBtn: { marginTop: 20, backgroundColor: c.accent, paddingHorizontal: 40, paddingVertical: 10, borderRadius: 8 },
  resetBtnText: { color: '#FFF', fontSize: 15, fontWeight: '700' },

  // Shake
  shakeRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', backgroundColor: c.glassSoft, borderRadius: 14, padding: 16, marginBottom: 16, borderWidth: 1, borderColor: 'rgba(74,159,255,0.08)' },
  shakeTitle: { color: c.text, fontSize: 15, fontWeight: '600' },
  shakeSub: { color: c.textDim, fontSize: 12, marginTop: 2 },
  toggleBtn: { paddingHorizontal: 18, paddingVertical: 8, borderRadius: 8, borderWidth: 1, borderColor: c.glassStroke },
  toggleBtnActive: { borderColor: c.primary, backgroundColor: brandAlpha(0.15) },
  toggleText: { color: c.textDim, fontSize: 13, fontWeight: '700' },
  toggleTextActive: { color: c.primary },

  // Contacts
  section: { marginTop: 20 },
  sectionTitle: { color: c.text, fontSize: 16, fontWeight: '700', marginBottom: 12 },
  contactRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.glassSoft, borderRadius: 12, padding: 14, marginBottom: 8, borderWidth: 1, borderColor: 'rgba(74,159,255,0.06)' },
  contactSelected: { borderColor: 'rgba(0,229,255,0.3)', backgroundColor: 'rgba(0,229,255,0.04)' },
  contactCheck: { width: 24, height: 24, borderRadius: 12, borderWidth: 2, borderColor: c.glassStroke, justifyContent: 'center', alignItems: 'center', marginRight: 12 },
  contactCheckActive: { borderColor: c.accent, backgroundColor: 'rgba(0,229,255,0.2)' },
  checkMark: { color: c.accent, fontSize: 14, fontWeight: '700' },
  contactInfo: { flex: 1 },
  contactName: { color: c.text, fontSize: 15, fontWeight: '600' },
  contactId: { color: c.textDim, fontSize: 12, marginTop: 2 },
  emptyCard: { alignItems: 'center', backgroundColor: c.glassSoft, borderRadius: 14, padding: 24, borderWidth: 1, borderColor: 'rgba(74,159,255,0.08)' },
  emptyText: { color: c.textDim, fontSize: 14, marginBottom: 14 },
  setupBtn: { backgroundColor: c.accent, paddingHorizontal: 20, paddingVertical: 10, borderRadius: 8 },
  setupBtnText: { color: '#FFF', fontSize: 14, fontWeight: '700' },

  // History
  noHistory: { color: c.textDim, fontSize: 13, textAlign: 'center', marginTop: 8 },
  historyRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.glassSoft, borderRadius: 12, padding: 14, marginBottom: 8, borderWidth: 1, borderColor: 'rgba(74,159,255,0.06)' },
  historyDot: { width: 10, height: 10, borderRadius: 5, marginRight: 12 },
  historyInfo: { flex: 1 },
  historyType: { color: c.text, fontSize: 14, fontWeight: '600' },
  historyTime: { color: c.textDim, fontSize: 12, marginTop: 2 },
  historyContacts: { color: c.textDim, fontSize: 12 },
});
