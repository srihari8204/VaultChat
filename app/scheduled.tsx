// app/scheduled.tsx — Pending scheduled messages (Postgres).
//
// Lists all of my pending scheduled messages + recently-delivered ones
// (last 7 days). Tap a pending row to cancel it. Recently-sent rows are
// read-only confirmation that delivery fired.

import { HEADER_TOP, SCREEN_BOTTOM } from '../constants/layout';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  RefreshControl,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { readCache, writeCache } from '../lib/localCache';
import {
  cancelScheduledMessage,
  listScheduledMessages,
  type ScheduledMessageRow,
} from '../lib/chatService';
import { SCHEDULED_LOCAL } from '../constants/flags';
import { listScheduled, cancelScheduled } from '../lib/scheduledQueue';
import { cancelTrigger } from '../lib/scheduledRunner';
import { getScheduledCopy, deleteScheduledCopy } from '../lib/scheduledLocalCopy';
import { AuroraBackground } from '../components/ui';
import { AppText as Text } from '../components/ui/Text';
import { LoadError } from '../components/ui/LoadError';
import { getCachedChat } from '../lib/localDb';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';

// Holds the server's rows only (E2EE envelopes): this cache is not encrypted, so
// the sender's readable copies are merged in on the way to the screen instead.
const CACHE_KEY = 'scheduled';

// The server holds ciphertext the sender cannot decrypt; show this device's own
// plaintext copy, saved when the message was scheduled. Not for a chat that is
// locked or hidden (no cached row = possibly hidden): this list is behind no PIN.
async function withLocalCopies(list: ScheduledMessageRow[]): Promise<ScheduledMessageRow[]> {
  return Promise.all(list.map(async r => {
    if (await chatNeedsUnlock(r.chatId).catch(() => true) || !(await getCachedChat(r.chatId).catch(() => null))) {
      return { ...r, chatName: 'Locked chat', content: r.type === 'text' ? 'Message in a locked chat' : null };
    }
    if (r.type === 'text') {
      const plain = await getScheduledCopy(String(r.id));
      if (plain != null) return { ...r, content: plain };
      if (!r.sentAt) return { ...r, content: '🔒 Encrypted scheduled message' };
    }
    return r;
  }));
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function ScheduledScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const [rows,       setRows]       = useState<ScheduledMessageRow[]>([]);
  const [loading,    setLoading]    = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error,      setError]      = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      let list: ScheduledMessageRow[];
      if (SCHEDULED_LOCAL) {
        // On-device queue (#73): map to the shared row shape the UI renders.
        list = (await listScheduled()).map(it => ({
          id: it.id, chatId: it.chatId, chatName: it.peerName || 'Chat', chatType: 'direct',
          content: it.content, type: it.type as any,
          sendAt: new Date(it.sendAt).toISOString(), sentAt: null,
        } as any));
      } else {
        const server = await listScheduledMessages();
        writeCache(CACHE_KEY, server);
        list = await withLocalCopies(server);
      }
      setRows(list);
      setError(null);
    } catch (e) {
      // Cached rows stay on screen, marked as possibly stale (see render).
      setError(e);
    }
  }, []);

  useEffect(() => {
    (async () => {
      const cached = SCHEDULED_LOCAL ? null : await readCache<ScheduledMessageRow[]>(CACHE_KEY);
      if (cached) { setRows(await withLocalCopies(cached)); setLoading(false); }
      await load();
      setLoading(false);
    })();
  }, [load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const removeRow = useCallback(async (row: ScheduledMessageRow) => {
    if (SCHEDULED_LOCAL) { await cancelScheduled(row.id); await cancelTrigger(row.id); }
    else {
      await cancelScheduledMessage(row.id);
      await deleteScheduledCopy(String(row.id));
      // Or the cancelled row is back as "pending" the next time this opens offline.
      const cached = await readCache<ScheduledMessageRow[]>(CACHE_KEY);
      if (cached) await writeCache(CACHE_KEY, cached.filter(r => String(r.id) !== String(row.id)));
    }
    setRows(prev => prev.filter(r => r.id !== row.id));
  }, []);

  const onCancel = useCallback((row: ScheduledMessageRow) => {
    const buttons: any[] = [];
    if (SCHEDULED_LOCAL) {
      // Edit = drop the queued item and reopen the composer prefilled to reschedule.
      buttons.push({ text: 'Edit', onPress: async () => {
        try {
          await removeRow(row);
          router.push({ pathname: '/schedule-message', params: { chatId: (row as any).chatId, peerName: row.chatName, initial: row.content || '' } } as any);
        } catch (e: any) { Alert.alert('Could not edit', e?.message ?? 'Try again'); }
      }});
    }
    buttons.push({ text: 'Cancel message', style: 'destructive', onPress: async () => {
      try { await removeRow(row); } catch (e: any) { Alert.alert('Could not cancel', e?.message ?? 'Try again'); }
    }});
    buttons.push({ text: 'Keep', style: 'cancel' });
    Alert.alert(
      SCHEDULED_LOCAL ? 'Scheduled message' : 'Cancel scheduled message?',
      `"${(row.content || '').slice(0, 80) || row.type}" — scheduled for ${new Date(row.sendAt).toLocaleString()}.`,
      buttons,
    );
  }, [removeRow, router]);

  if (loading) {
    return <View style={[S.screen, S.center]}>
      <AuroraBackground /><ActivityIndicator color={colors.primary} size="large" /></View>;
  }

  const pending = rows.filter(r => !r.sentAt);
  const sent    = rows.filter(r =>  r.sentAt);

  return (
    <View style={S.screen}>
      <AuroraBackground />
      <View style={S.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} hitSlop={10} style={S.backBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>Scheduled</Text>
      </View>

      {error != null && rows.length > 0 && (
        <LoadError compact error={error} fallback="Couldn't refresh your scheduled messages." onRetry={onRefresh} retrying={refreshing} />
      )}

      {rows.length === 0 && error != null ? (
        <LoadError style={{ flex: 1 }} error={error} fallback="Couldn't load your scheduled messages." onRetry={onRefresh} retrying={refreshing} />
      ) : rows.length === 0 ? (
        <ScrollView contentContainerStyle={[S.center, { flexGrow: 1, padding: 32, gap: 12 }]}>
          <Ionicons name="time-outline" size={48} color={colors.primary} />
          <Text style={S.emptyTitle}>No scheduled messages</Text>
          <Text style={S.emptySub}>
            Open any chat → ⋮ menu → Schedule a message, and pick a future time.
          </Text>
        </ScrollView>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(r) => r.id}
          refreshControl={<RefreshControl tintColor={colors.primary} refreshing={refreshing} onRefresh={onRefresh} />}
          contentContainerStyle={{ paddingBottom: SCREEN_BOTTOM + 16 }}
          ListHeaderComponent={
            <View style={S.intro}>
              <Text style={S.introTxt}>
                {pending.length} pending · {sent.length} delivered in the last 7 days
              </Text>
            </View>
          }
          renderItem={({ item: r }) => (
            <TouchableOpacity
              style={[S.row, r.sentAt && S.rowSent]}
              onPress={() => r.sentAt ? null : onCancel(r)}
              disabled={!!r.sentAt}
              activeOpacity={0.7}
            >
              <View style={{ flex: 1 }}>
                <Text style={S.rowChatName} numberOfLines={1}>
                  {r.chatName || (r.chatType === 'group' ? 'Group' : 'Direct chat')}
                  {r.sentAt && <Text style={S.deliveredTag}>  · ✓ delivered</Text>}
                </Text>
                <Text style={S.rowContent} numberOfLines={2}>
                  {r.type === 'text' ? (r.content || '(empty)') : `${typeLabel(r.type)}${r.content ? ' · ' + r.content : ''}`}
                </Text>
                <Text style={S.rowWhen}>
                  {r.sentAt
                    ? `Sent ${new Date(r.sentAt).toLocaleString()}`
                    : `Sends ${formatFuture(r.sendAt)}`}
                </Text>
              </View>
              {!r.sentAt && <Text style={S.cancelTxt}>Cancel</Text>}
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

function typeLabel(t: ScheduledMessageRow['type']): string {
  switch (t) {
    case 'image': return '📷 Photo';
    case 'video': return '🎥 Video';
    case 'audio': return '🎙️ Voice';
    case 'file':  return '📎 File';
    case 'system': return 'System';
    default:      return 'Text';
  }
}

function formatFuture(iso: string): string {
  try {
    const t = new Date(iso).getTime();
    const ms = t - Date.now();
    if (ms <= 0)             return 'any moment';
    if (ms < 60_000)         return `in ${Math.max(1, Math.floor(ms / 1000))}s`;
    if (ms < 3600_000)       return `in ${Math.floor(ms / 60_000)}m`;
    if (ms < 86400_000)      return `in ${Math.floor(ms / 3600_000)}h`;
    if (ms < 7 * 86400_000)  return `in ${Math.floor(ms / 86400_000)}d`;
    return `at ${new Date(iso).toLocaleString()}`;
  } catch { return ''; }
}


const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  center:        { justifyContent: 'center', alignItems: 'center' },

  header:        { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: HEADER_TOP, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.glassStroke },
  backBtn:       { width: 44, height: 44, borderRadius: 16, backgroundColor: c.glassSoft, alignItems: 'center', justifyContent: 'center' },
  backTxt:       { color: c.text, fontSize: 26, fontWeight: '600' },
  title:         { color: c.text, fontSize: 22, fontWeight: '800' },

  emptyTitle:    { color: c.text, fontSize: 16, fontWeight: '700', marginBottom: 8, textAlign: 'center' },
  emptySub:      { color: c.textDim, fontSize: 13, lineHeight: 18, textAlign: 'center' },

  intro:         { paddingHorizontal: 20, paddingTop: 16, paddingBottom: 12 },
  introTxt:      { color: c.textDim, fontSize: 12 },

  row:           { flexDirection: 'row', alignItems: 'center', gap: 10, marginHorizontal: 16, marginBottom: 10, padding: 16, borderRadius: 20, backgroundColor: c.glassSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  rowSent:       { backgroundColor: c.glass },
  rowChatName:   { color: c.text, fontSize: 15, fontWeight: '600' },
  rowContent:    { color: c.text, fontSize: 14, lineHeight: 20, marginTop: 4 },
  rowWhen:       { color: c.textDim, fontSize: 12, marginTop: 6 },
  deliveredTag:  { color: c.success, fontSize: 12, fontWeight: '700' },
  cancelTxt:     { color: c.danger, fontSize: 12, fontWeight: '700' },
});
