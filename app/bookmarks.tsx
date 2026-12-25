// app/bookmarks.tsx — Saved messages (Postgres).
//
// Lists every bookmark across all chats, newest first. Tap a row to jump
// to that chat (we don't auto-scroll to the bookmarked message yet — the
// chat thread loads from newest). Long-press to remove. Each row shows
// chat name + sender + the message preview + relative time.

import { HEADER_TOP, SCREEN_BOTTOM } from '../constants/layout';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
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
import {
  getBookmarkPlaintext,
  listBookmarks,
  looksEncrypted,
  removeBookmark,
  type BookmarkRow,
  type ChatSummary,
} from '../lib/chatService';
import { api } from '../lib/api';
import { getCachedChat, getCachedMessagesByIds } from '../lib/localDb';
import { readCache, writeCache } from '../lib/localCache';
import { unwrapEnvelope } from '../lib/msgEnvelope';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';
import { AuroraBackground } from '../components/ui';
import { LoadError } from '../components/ui/LoadError';
import { AppText as Text } from '../components/ui/Text';

// What a row may show. `locked`: the chat is locked or hidden and has not been
// unlocked this session, so neither its name nor the message is shown — this
// list is not behind the chat's PIN.
interface RowView { locked: boolean; text: string }

async function rowView(b: BookmarkRow, hiddenIds: Set<string> | null): Promise<RowView> {
  const m = b.message;
  if (!m) return { locked: false, text: '(message no longer available)' };
  // Hidden chats are dropped from the local chat list, so without the server's
  // answer a chat that is not in it counts as hidden.
  const hidden = hiddenIds ? hiddenIds.has(m.chatId) : !(await getCachedChat(m.chatId).catch(() => null));
  if (hidden || await chatNeedsUnlock(m.chatId).catch(() => true)) {
    return { locked: true, text: 'Open the chat and unlock it to see this message.' };
  }
  if (m.deletedAt) return { locked: false, text: '(message deleted by sender)' };
  // Only text-like types print their content: media content is the envelope that
  // carries the file's key, and a location's is raw JSON.
  if (m.type !== 'text' && m.type !== 'poll') return { locked: false, text: typeLabel(m.type) };
  // The server holds ciphertext, or nothing once the message was delivered —
  // bookmarks are deliberately NOT a server-side archive. The readable copies
  // are the snapshot taken at bookmark time and this device's message store.
  const id = Number(m.id);
  const text = (m.content && !looksEncrypted(m.content) ? m.content : null)
    ?? await getBookmarkPlaintext(id).catch(() => null)
    ?? (await getCachedMessagesByIds(m.chatId, [id]).catch(() => []))[0]?.content;
  if (text && !looksEncrypted(text)) return { locked: false, text: unwrapEnvelope(text).text };
  return { locked: false, text: m.type === 'poll' ? typeLabel(m.type) : 'Encrypted message' };
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function BookmarksScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const [rows,       setRows]       = useState<BookmarkRow[]>([]);
  const [loading,    setLoading]    = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error,      setError]      = useState<unknown>(null);
  const [views,      setViews]      = useState<Map<string, RowView>>(new Map());

  const load = useCallback(async () => {
    // Local-first: paint cached bookmarks instantly, then fetch fresh.
    const cached = await readCache<BookmarkRow[]>('bookmarks');
    if (cached) { setRows(cached); setLoading(false); }
    try {
      const fresh = await listBookmarks();
      setRows(fresh);
      // The server's rows, never the readable text: this cache is not encrypted.
      writeCache('bookmarks', fresh);
      setError(null);
    } catch (e) {
      setError(e);   // cached rows stay readable offline, under the error
    }
  }, []);

  // Resolve what each row may show. Re-run on focus: a chat may have been
  // unlocked, or locked again, since this list was opened.
  useFocusEffect(useCallback(() => {
    if (!rows.length) return;
    let live = true;
    (async () => {
      // Not listChats({ includeHidden }): that replaces the names notifications use.
      const hiddenIds = await api<ChatSummary[]>('/chats?includeHidden=1')
        .then(l => new Set(l.map(c => c.id))).catch(() => null);
      const next = new Map<string, RowView>();
      for (const b of rows) next.set(b.id, await rowView(b, hiddenIds));
      if (live) setViews(next);
    })();
    return () => { live = false; };
  }, [rows]));

  useEffect(() => {
    (async () => { setLoading(true); await load(); setLoading(false); })();
  }, [load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  }, [load]);

  const onRow = useCallback((b: BookmarkRow) => {
    if (!b.message) {
      Alert.alert('Unavailable', 'The original message is no longer available.');
      return;
    }
    router.push({ pathname: '/chat', params: { id: b.message.chatId } } as any);
  }, [router]);

  const onLongPress = useCallback((b: BookmarkRow) => {
    Alert.alert(
      'Remove bookmark?',
      'The saved message will be removed from your bookmarks. The original message is not affected.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: async () => {
            try {
              await removeBookmark(b.id);
              setRows(prev => {
                const next = prev.filter(r => r.id !== b.id);
                writeCache('bookmarks', next); // keep instant-paint cache consistent
                return next;
              });
            } catch (e: any) {
              Alert.alert('Failed', e?.message ?? 'Try again');
            }
          }
        },
      ],
    );
  }, []);

  if (loading) {
    return <View style={[S.screen, S.center]}>
      <AuroraBackground /><ActivityIndicator color={colors.primary} size="large" /></View>;
  }

  return (
    <View style={S.screen}>
      <AuroraBackground />
      <View style={S.header}>
        <TouchableOpacity accessibilityLabel="Go back" onPress={() => router.back()} hitSlop={10} style={S.backBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>Bookmarks</Text>
      </View>

      {rows.length > 0 && error != null && (
        <LoadError compact error={error} fallback="Couldn't refresh your bookmarks." onRetry={onRefresh} retrying={refreshing} />
      )}

      {rows.length === 0 && error != null ? (
        <LoadError style={{ flex: 1 }} error={error} fallback="Couldn't load your bookmarks." onRetry={onRefresh} retrying={refreshing} />
      ) : rows.length === 0 ? (
        <ScrollView contentContainerStyle={[S.center, { flexGrow: 1, padding: 32, gap: 12 }]}>
          <Ionicons name="bookmark-outline" size={48} color={colors.primary} />
          <Text style={S.emptyTitle}>No bookmarks yet</Text>
          <Text style={S.emptySub}>
            Long-press any message in a chat and choose Star to save it here.
          </Text>
        </ScrollView>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(b) => b.id}
          refreshControl={<RefreshControl tintColor={colors.primary} refreshing={refreshing} onRefresh={onRefresh} />}
          contentContainerStyle={{ paddingTop: 12, paddingBottom: SCREEN_BOTTOM + 16 }}
          renderItem={({ item: b }) => (
            <TouchableOpacity
              style={S.row}
              onPress={() => onRow(b)}
              onLongPress={() => onLongPress(b)}
              delayLongPress={300}
              activeOpacity={0.7}
            >
              <View style={S.iconBox}><Ionicons name="bookmark-outline" size={22} color={colors.primary} /></View>
              <View style={{ flex: 1 }}>
                <Text style={S.rowChat} numberOfLines={1}>
                  {!b.message ? '(deleted chat)'
                    : !views.has(b.id) ? ' '
                    : views.get(b.id)!.locked ? 'Locked chat'
                    : (b.message.chatName || (b.message.chatType === 'group' ? 'Group' : 'Direct chat'))}
                </Text>
                <Text style={S.rowContent} numberOfLines={2}>
                  {views.get(b.id)?.text ?? '…'}
                </Text>
                <Text style={S.rowWhen}>Saved {formatAgo(b.createdAt)}</Text>
              </View>
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}

function typeLabel(t: string): string {
  switch (t) {
    case 'image':   return '📷 Photo';
    case 'video':   return '🎥 Video';
    case 'audio':   return '🎙️ Voice message';
    case 'file':    return '📎 File';
    case 'sticker': return '🎨 Sticker';
    case 'location': return '📍 Location';
    case 'poll':    return '📊 Poll';
    case 'vaultbeam': return '📦 File';
    default:        return '(no text)';
  }
}

function formatAgo(iso: string): string {
  try {
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 60_000)    return 'just now';
    if (diff < 3600_000)  return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86400_000) return `${Math.floor(diff / 3600_000)}h ago`;
    if (diff < 7 * 86400_000) return `${Math.floor(diff / 86400_000)}d ago`;
    return new Date(iso).toLocaleDateString();
  } catch { return ''; }
}


const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  center:       { justifyContent: 'center', alignItems: 'center' },

  header:       { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: HEADER_TOP, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.glassStroke },
  backBtn:      { width: 44, height: 44, borderRadius: 16, backgroundColor: c.glassSoft, alignItems: 'center', justifyContent: 'center' },
  backTxt:      { color: c.text, fontSize: 26, fontWeight: '600' },
  title:        { color: c.text, fontSize: 22, fontWeight: '800' },

  emptyTitle:   { color: c.text, fontSize: 16, fontWeight: '700', marginBottom: 8, textAlign: 'center' },
  emptySub:     { color: c.textDim, fontSize: 13, lineHeight: 18, textAlign: 'center' },

  row:          { flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginHorizontal: 16, marginBottom: 10, padding: 16, borderRadius: 20, backgroundColor: c.glassSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  iconBox:      { width: 36, height: 36, borderRadius: 18, backgroundColor: c.glassSoft, alignItems: 'center', justifyContent: 'center' },
  rowChat:      { color: c.text, fontSize: 16, fontWeight: '700' },
  rowContent:   { color: c.text, fontSize: 14, lineHeight: 20, marginTop: 4 },
  rowWhen:      { color: c.textDim, fontSize: 12, marginTop: 6 },
});
