// app/bookmarks.tsx — Saved messages (Postgres).
//
// Lists every bookmark across all chats, newest first. Tap a row to jump
// to that chat (we don't auto-scroll to the bookmarked message yet — the
// chat thread loads from newest). Long-press to remove. Each row shows
// chat name + sender + the message preview + relative time.

import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  RefreshControl,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type StyleProp,
  type TextStyle,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import {
  ensureChatKnown,
  hydrateMessages,
  listBookmarks,
  looksEncrypted,
  removeBookmark,
  type BookmarkRow,
} from '../lib/chatService';
import { readCache, writeCache } from '../lib/localCache';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';

type BookmarkedMessage = NonNullable<BookmarkRow['message']>;

// Types whose content is text meant to be read. (Media content is the envelope
// that carries the per-file key, so it is never printed — the type is shown.)
const TEXTUAL = new Set<string>(['text', 'sticker', 'poll']);

// The server only holds message text as an E2EE envelope, so each row opens its
// own text the way a chat bubble does: hydrateMessages, which reads this
// device's plaintext cache first. What can't be opened here is shown as
// "Encrypted message" — the envelope itself is never printed. The decrypted
// text stays in memory; the 'bookmarks' screen cache keeps the server rows
// because it is not encrypted at rest.
function BookmarkPreview({ m, style }: { m: BookmarkedMessage; style: StyleProp<TextStyle> }) {
  const sealed = TEXTUAL.has(m.type) && looksEncrypted(m.content);
  // undefined = still opening, null = can't be opened on this device.
  const [text, setText] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    if (!sealed) return;
    let cancel = false;
    (async () => {
      let out: string | null = null;
      try {
        // A group envelope only opens once the chat is known to be a group.
        if (m.chatType === 'group') await ensureChatKnown(m.chatId);
        const [h] = await hydrateMessages(m.chatId, [m as any]);
        if (h?.content && !looksEncrypted(h.content)) out = h.content;
      } catch { /* stays null */ }
      if (!cancel) setText(out);
    })();
    return () => { cancel = true; };
    // Keyed on the message, not the row object: a refresh hands every row a new
    // object, and the text only needs reopening when the message itself changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sealed, m.id, m.chatId, m.content]);

  let shown: string;
  if (sealed) shown = text === undefined ? '…' : (text ?? 'Encrypted message');
  // Only text-like types print their content: a location's is raw JSON, and
  // media content is never text.
  else shown = (TEXTUAL.has(m.type) && !looksEncrypted(m.content) && m.content) || typeLabel(m.type);
  return <Text style={style} numberOfLines={2}>{shown}</Text>;
}

// A bookmark from a locked or hidden chat that has not been unlocked this
// session shows neither the chat's name nor the message: this list is not
// behind the chat's PIN. Tapping the row opens the chat, which asks for it.
function BookmarkBody({ m, nameStyle, textStyle }: {
  m: BookmarkedMessage; nameStyle: StyleProp<TextStyle>; textStyle: StyleProp<TextStyle>;
}) {
  // undefined = still checking; nothing readable is shown until it is known.
  const [locked, setLocked] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let cancel = false;
    chatNeedsUnlock(m.chatId).then(v => { if (!cancel) setLocked(v); }).catch(() => { if (!cancel) setLocked(true); });
    return () => { cancel = true; };
  }, [m.chatId]);

  if (locked !== false) {
    return (
      <>
        <Text style={nameStyle} numberOfLines={1}>{locked ? 'Locked chat' : ' '}</Text>
        <Text style={textStyle} numberOfLines={2}>{locked ? 'Open the chat and unlock it to see this message.' : '…'}</Text>
      </>
    );
  }
  return (
    <>
      <Text style={nameStyle} numberOfLines={1}>
        {m.chatName || (m.chatType === 'group' ? 'Group' : 'Direct chat')}
      </Text>
      {m.deletedAt
        ? <Text style={textStyle} numberOfLines={2}>(message deleted by sender)</Text>
        : <BookmarkPreview m={m} style={textStyle} />}
    </>
  );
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

  const load = useCallback(async () => {
    // Local-first: paint cached bookmarks instantly, then fetch fresh.
    const cached = await readCache<BookmarkRow[]>('bookmarks');
    if (cached) { setRows(cached); setLoading(false); }
    try {
      const fresh = await listBookmarks();
      setRows(fresh);
      writeCache('bookmarks', fresh);
      setError(null);
    } catch (e: any) {
      // Cached rows stay readable offline; the error is shown only when the
      // list is empty (see render), where it replaces "No bookmarks yet".
      setError(e);
    }
  }, []);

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
              Alert.alert('Failed', friendlyError(e, 'Couldn’t remove this bookmark.'));
            }
          }
        },
      ],
    );
  }, []);

  if (loading) {
    return <View style={[S.screen, S.center]}><ActivityIndicator color={colors.primary} size="large" /></View>;
  }

  return (
    <View style={S.screen}>
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={10} style={S.backBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>Bookmarks</Text>
      </View>

      {rows.length > 0 && error != null && (
        // The rows below are the saved copy, not a fresh list.
        <LoadError compact error={error} fallback="Couldn't refresh your bookmarks." onRetry={onRefresh} retrying={refreshing} />
      )}

      {rows.length === 0 && error != null ? (
        <LoadError
          error={error}
          fallback="Couldn't load your bookmarks."
          onRetry={onRefresh}
          retrying={refreshing}
          style={{ flex: 1 }}
        />
      ) : rows.length === 0 ? (
        <View style={[S.center, { flex: 1, paddingHorizontal: 32 }]}>
          <Text style={S.emptyTitle}>No bookmarks yet</Text>
          <Text style={S.emptySub}>
            Long-press any message in a chat and choose Star to save it here.
          </Text>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(b) => String(b.id)}
          refreshControl={<RefreshControl tintColor={colors.primary} refreshing={refreshing} onRefresh={onRefresh} />}
          contentContainerStyle={{ paddingBottom: 32 }}
          renderItem={({ item: b }) => (
            <TouchableOpacity
              style={S.row}
              onPress={() => onRow(b)}
              onLongPress={() => onLongPress(b)}
              delayLongPress={300}
              activeOpacity={0.7}
            >
              <View style={S.iconBox}><Text style={S.iconTxt}>🔖</Text></View>
              <View style={{ flex: 1 }}>
                {b.message ? (
                  <BookmarkBody m={b.message} nameStyle={S.rowChat} textStyle={S.rowContent} />
                ) : (
                  <>
                    <Text style={S.rowChat} numberOfLines={1}>(deleted chat)</Text>
                    <Text style={S.rowContent} numberOfLines={2}>(message no longer available)</Text>
                  </>
                )}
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
  screen:       { flex: 1, backgroundColor: c.bg },
  center:       { justifyContent: 'center', alignItems: 'center' },

  header:       { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 56, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  backBtn:      { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  backTxt:      { color: c.text, fontSize: 26, fontWeight: '600' },
  title:        { color: c.text, fontSize: 22, fontWeight: '800' },

  emptyTitle:   { color: c.text, fontSize: 16, fontWeight: '700', marginBottom: 8, textAlign: 'center' },
  emptySub:     { color: c.textDim, fontSize: 13, lineHeight: 18, textAlign: 'center' },

  row:          { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 20, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  iconBox:      { width: 36, height: 36, borderRadius: 18, backgroundColor: c.card, alignItems: 'center', justifyContent: 'center' },
  iconTxt:      { fontSize: 18 },
  rowChat:      { color: c.text, fontSize: 14, fontWeight: '700' },
  rowContent:   { color: c.text, fontSize: 13, marginTop: 4 },
  rowWhen:      { color: c.textDim, fontSize: 11, marginTop: 4 },
});
