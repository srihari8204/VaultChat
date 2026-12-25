// app/offline-mode.tsx — Offline Mode
// Connection status and the real outbox: the messages and media that are
// waiting to be sent (lib/messageQueue, lib/mediaOutbox).

import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { StatusBar,
  View, Text, TouchableOpacity, StyleSheet, ScrollView,
  Platform, Alert, ActivityIndicator, Animated,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { Stack, useRouter } from 'expo-router';
import { LinearGradient } from 'expo-linear-gradient';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import NetInfo from '@react-native-community/netinfo';
import { flush as flushMessages, initQueue, on as onMessageQueue, retry as retryMessage, type QueuedMessage } from '../lib/messageQueue';
import { flush as flushMedia, on as onMediaOutbox, retryMedia, type MediaOutboxItem } from '../lib/mediaOutbox';
import { getCachedChats } from '../lib/localDb';

const TOP = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 44;

// Where the two outboxes keep their items. Neither module exports a "list
// everything" call (only per-chat), so the keys are repeated here — keep them
// in step with lib/messageQueue.ts and lib/mediaOutbox.ts.
const TEXT_QUEUE_KEY = 'vc_msg_queue_v1';
const MEDIA_QUEUE_KEY = 'vc_media_outbox_v1';

type OutboxRow = {
  id: string;
  chatName: string;
  // What is waiting. The message text itself is deliberately not shown: this
  // screen sits outside any chat lock.
  kind: string;
  createdAt: number;
  // The server refused it, so it is not retried until asked. Both kinds stay in
  // their outbox marked as failed (text: state 'FAILED', media: state 'failed').
  failed: boolean;
  media: boolean;
};

const MEDIA_KIND: Record<string, string> = { image: 'Photo', video: 'Video', audio: 'Voice message', file: 'File' };

function textKind(m: QueuedMessage): string {
  if (m.op === 'edit') return 'Edit to a message';
  if (m.op === 'delete') return 'Delete for everyone';
  if (m.type === 'reaction') return 'Reaction';
  return m.type === 'text' ? 'Text message' : 'Message';
}

async function readList(key: string): Promise<any[]> {
  try {
    const parsed = JSON.parse((await AsyncStorage.getItem(key)) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function OfflineModeScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const [isOnline, setIsOnline] = useState(true);
  const [connectionType, setConnectionType] = useState('wifi');
  const [queue, setQueue] = useState<OutboxRow[]>([]);
  const [retrying, setRetrying] = useState(false);

  const pulseAnim = useRef(new Animated.Value(1)).current;
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  const loadQueue = useCallback(async () => {
    const [texts, media, chats] = await Promise.all([
      readList(TEXT_QUEUE_KEY) as Promise<QueuedMessage[]>,
      readList(MEDIA_QUEUE_KEY) as Promise<MediaOutboxItem[]>,
      getCachedChats().catch(() => [] as any[]),
    ]);
    const names = new Map<string, string>(
      chats.map((c: any) => [c.id, c.type === 'direct' ? (c.peerName || 'Direct chat') : (c.name || 'Group')]),
    );
    const rows: OutboxRow[] = [
      ...texts.map(m => ({ id: m.tempId, chatName: names.get(m.chatId) || 'Chat', kind: textKind(m), createdAt: m.createdAt, failed: m.state === 'FAILED', media: false })),
      ...media.map(m => ({ id: m.tempId, chatName: names.get(m.chatId) || 'Chat', kind: MEDIA_KIND[m.type] || 'File', createdAt: m.createdAt, failed: m.state === 'failed', media: true })),
    ].sort((a, b) => a.createdAt - b.createdAt);
    if (mounted.current) setQueue(rows);
  }, []);

  useEffect(() => {
    // The text outbox only starts its reconnect/periodic retry once this has
    // run (a chat screen normally does it). Idempotent — and it makes the
    // "Auto-retry" line below true from here too.
    initQueue();
    // Left behind by the earlier version of this screen, which seeded a demo queue.
    AsyncStorage.multiRemove(['vc_offline_queue', 'vc_last_sync']).catch(() => {});

    loadQueue();
    const offs = [
      onMessageQueue('pending', loadQueue), onMessageQueue('sent', loadQueue), onMessageQueue('failed', loadQueue),
      onMediaOutbox('sent', loadQueue), onMediaOutbox('failed', loadQueue),
    ];

    // Monitor connection
    const unsub = NetInfo.addEventListener(state => {
      setIsOnline(!!state.isConnected);
      setConnectionType(state.type || 'unknown');
      loadQueue();
    });

    const pulse = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, { toValue: 0.4, duration: 1000, useNativeDriver: true }),
        Animated.timing(pulseAnim, { toValue: 1, duration: 1000, useNativeDriver: true }),
      ])
    );
    pulse.start();

    return () => { unsub(); offs.forEach(off => off()); pulse.stop(); };
  }, [loadQueue, pulseAnim]);

  const retryAll = async () => {
    if (!isOnline) {
      Alert.alert('Offline', 'You need an internet connection to send messages.');
      return;
    }
    if (queue.length === 0) return;

    setRetrying(true);
    try {
      // Anything the server refused is parked until asked for again.
      for (const m of queue) if (m.failed) await (m.media ? retryMedia(m.id) : retryMessage(m.id));
      // Each outbox reports through its events as items go out. A large upload
      // can take minutes, so the button is not held for the whole of it.
      await Promise.race([
        Promise.all([flushMessages(), flushMedia()]),
        new Promise(r => setTimeout(r, 15000)),
      ]);
    } catch {}
    await loadQueue();
    if (mounted.current) setRetrying(false);
  };

  const pendingCount = queue.filter(m => !m.failed).length;
  const failedCount = queue.filter(m => m.failed).length;

  return (
    <View style={s.root}>
      <Stack.Screen options={{ headerShown: false }} />

      {/* Every gradient here used to end in a fixed near-white (and start in a
          fixed navy), so in dark mode the cards faded to white under light text
          and in light mode they started dark under dark text. */}
      <LinearGradient colors={[colors.surfaceSolid, colors.bg]} style={s.header}>
        <View style={[s.headerRow, { marginTop: TOP }]}>
          <TouchableOpacity onPress={() => router.back()} hitSlop={16}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={s.headerTitle}>Offline Mode</Text>
          <View style={{ width: 24 }} />
        </View>
      </LinearGradient>

      <ScrollView style={s.scroll} contentContainerStyle={s.scrollContent} showsVerticalScrollIndicator={false}>

        {/* ── Connection Status ───────────────────────── */}
        <LinearGradient
          colors={[colors.card, colors.surfaceSolid]}
          style={[s.card, { borderColor: isOnline ? colors.success : colors.danger }]}
        >
          <View style={s.statusRow}>
            <Animated.View style={[
              s.statusDot,
              { backgroundColor: isOnline ? colors.success : colors.danger, opacity: pulseAnim },
            ]} />
            <View style={{ flex: 1, marginLeft: 14 }}>
              <Text style={[s.statusTitle, { color: isOnline ? colors.primary : colors.danger }]}>
                {isOnline ? 'Online' : 'Offline'}
              </Text>
              <Text style={s.statusSub}>
                {isOnline
                  ? `Connected via ${connectionType.toUpperCase()}`
                  : 'No internet connection'}
              </Text>
            </View>
            <Ionicons
              name={isOnline ? 'wifi' : 'wifi-outline'}
              size={28}
              color={isOnline ? colors.primary : colors.danger}
            />
          </View>
        </LinearGradient>

        {/* ── Message Queue ──────────────────────────── */}
        <LinearGradient colors={[colors.card, colors.surfaceSolid]} style={s.card}>
          <View style={s.sectionHeader}>
            <Ionicons name="mail-outline" size={20} color={colors.accent} />
            <Text style={s.cardTitle}>Message Queue</Text>
            <View style={s.badge}>
              <Text style={s.badgeText}>{queue.length}</Text>
            </View>
          </View>

          {queue.length > 0 && (
            <View style={s.queueSummary}>
              {pendingCount > 0 && <Text style={s.queueText}>{pendingCount} waiting to send</Text>}
              {failedCount > 0 && <Text style={[s.queueText, { color: colors.danger }]}>{failedCount} not sent</Text>}
            </View>
          )}

          {queue.length === 0 ? (
            <View style={s.emptyQueue}>
              <Ionicons name="checkmark-circle-outline" size={32} color={colors.primary} />
              <Text style={s.emptyText}>Nothing is waiting to be sent</Text>
            </View>
          ) : (
            queue.map((msg) => (
              <View key={msg.id} style={s.msgRow}>
                <View style={[
                  s.msgStatusDot,
                  { backgroundColor: msg.failed ? colors.danger : '#FF9F43' },
                ]} />
                <View style={{ flex: 1, marginLeft: 12 }}>
                  <Text style={s.msgChat} numberOfLines={1}>{msg.chatName}</Text>
                  <Text style={s.msgPreview} numberOfLines={1}>{msg.kind}</Text>
                </View>
                <View style={{ alignItems: 'flex-end' }}>
                  <Text style={s.msgTime}>{timeAgo(msg.createdAt)}</Text>
                  <Text style={[s.msgStatus, {
                    color: msg.failed ? colors.danger : colors.textDim,
                  }]}>
                    {msg.failed ? 'Not sent' : 'Waiting'}
                  </Text>
                </View>
              </View>
            ))
          )}

          {/* Auto-retry status */}
          <View style={s.autoRetryRow}>
            <Ionicons name="refresh-outline" size={16} color={colors.textDim} />
            <Text style={s.autoRetryText}>Auto-retry: {isOnline ? 'Active' : 'Waiting for connection'}</Text>
          </View>
        </LinearGradient>

        {/* ── Retry All Button ───────────────────────── */}
        {queue.length > 0 && (
          <TouchableOpacity
            style={[s.retryBtn, !isOnline && s.retryBtnDisabled]}
            onPress={retryAll}
            disabled={retrying || !isOnline}
            activeOpacity={0.7}
          >
            {retrying ? (
              <ActivityIndicator size="small" color="#FFFFFF" />
            ) : (
              <>
                <Ionicons name="refresh" size={20} color="#FFFFFF" />
                <Text style={s.retryBtnText}>Retry All ({queue.length})</Text>
              </>
            )}
          </TouchableOpacity>
        )}

        {/* ── Offline Features Available ──────────────── */}
        <LinearGradient colors={[colors.card, colors.surfaceSolid]} style={s.card}>
          <View style={s.sectionHeader}>
            <Ionicons name="apps-outline" size={20} color={colors.accent} />
            <Text style={s.cardTitle}>Available Offline</Text>
          </View>

          {[
            { icon: 'chatbubbles-outline', label: 'Read cached messages', available: true },
            { icon: 'create-outline', label: 'Write messages (sent when you reconnect)', available: true },
            { icon: 'images-outline', label: 'View saved media', available: true },
            { icon: 'search-outline', label: 'Search message history', available: true },
            { icon: 'cloud-upload-outline', label: 'Attach photos and files (sent when you reconnect)', available: true },
            { icon: 'call-outline', label: 'Voice / Video calls', available: false },
          ].map((feat, i) => (
            <View key={i} style={s.featureRow}>
              <Ionicons name={feat.icon as any} size={18} color={feat.available ? colors.primary : colors.danger} />
              <Text style={[s.featureLabel, { color: feat.available ? colors.text : colors.textDim }]}>
                {feat.label}
              </Text>
              <Ionicons
                name={feat.available ? 'checkmark-circle' : 'close-circle'}
                size={18}
                color={feat.available ? colors.primary : colors.danger}
              />
            </View>
          ))}
        </LinearGradient>

        {/* ── Storage ── The cache size that was shown here was made up, and its
            "Clear Cache" removed stored app settings rather than cached files.
            The real figures and clean-up are in Storage. */}
        <TouchableOpacity activeOpacity={0.7} onPress={() => router.push('/storage-manager' as any)}>
          <LinearGradient colors={[colors.card, colors.surfaceSolid]} style={s.card}>
            <View style={[s.sectionHeader, { marginBottom: 0 }]}>
              <Ionicons name="folder-outline" size={20} color={'#FF9F43'} />
              <Text style={[s.cardTitle, { flex: 1 }]}>Storage and cache</Text>
              <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
            </View>
          </LinearGradient>
        </TouchableOpacity>

        <View style={{ height: 40 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  header: { paddingBottom: 16, paddingHorizontal: 20 },
  headerRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  headerTitle: { color: c.text, fontSize: 20, fontWeight: '700' },
  scroll: { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 40 },

  card: { borderRadius: 16, padding: 20, marginBottom: 16, borderWidth: 1, borderColor: c.border },
  cardTitle: { color: c.text, fontSize: 17, fontWeight: '700', marginLeft: 10 },

  statusRow: { flexDirection: 'row', alignItems: 'center' },
  statusDot: { width: 16, height: 16, borderRadius: 8 },
  statusTitle: { fontSize: 20, fontWeight: '800' },
  statusSub: { color: c.textDim, fontSize: 13, marginTop: 2 },

  sectionHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  badge: { backgroundColor: c.accent, borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2, marginLeft: 8 },
  badgeText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },

  queueSummary: { flexDirection: 'row', gap: 14, marginBottom: 12 },
  queueText: { color: '#FF9F43', fontSize: 13, fontWeight: '600' },

  emptyQueue: { alignItems: 'center', paddingVertical: 20, gap: 8 },
  emptyText: { color: c.primary, fontSize: 14 },

  msgRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: c.border },
  msgStatusDot: { width: 10, height: 10, borderRadius: 5 },
  msgChat: { color: c.text, fontSize: 14, fontWeight: '600' },
  msgPreview: { color: c.textDim, fontSize: 13, marginTop: 2 },
  msgTime: { color: c.textDim, fontSize: 11 },
  msgStatus: { fontSize: 11, marginTop: 2, textTransform: 'capitalize' },

  autoRetryRow: { flexDirection: 'row', alignItems: 'center', marginTop: 14, paddingTop: 12, borderTopWidth: 1, borderTopColor: c.border, gap: 8 },
  autoRetryText: { color: c.textDim, fontSize: 12 },

  retryBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    backgroundColor: c.accent, borderRadius: 12, paddingVertical: 14, marginBottom: 16, gap: 8,
  },
  retryBtnDisabled: { opacity: 0.4 },
  retryBtnText: { color: '#FFFFFF', fontSize: 16, fontWeight: '700' },

  featureRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: c.border },
  featureLabel: { flex: 1, fontSize: 14, marginLeft: 10 },
});
