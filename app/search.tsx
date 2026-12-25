// app/search.tsx — global search (WhatsApp-style). Filters chats by name AND
// searches message CONTENT across all chats, entirely on-device against the
// local plaintext cache (zero-knowledge — the server never sees the query).

import { useAuthHeader } from '../hooks/useAuthHeader';
import { HEADER_TOP, SCREEN_BOTTOM } from '../constants/layout';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, SectionList, StyleSheet, TextInput, TouchableOpacity, View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { Avatar, AuroraBackground } from '../components/ui';
import { AppText as Text } from '../components/ui/Text';
import { attachmentUrl, listChats, looksEncrypted, chatTitle as chatDisplayName, type ChatSummary } from '../lib/chatService';
import { getCachedChat, getCachedMessagesByIds, searchAllMessages } from '../lib/localDb';
import { setPendingJump } from '../lib/chatJump';
import { api } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';
import { LoadError } from '../components/ui/LoadError';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

// Aliased: this screen already has a local `chatTitle` (a Map of id -> chat).
const titleOf = chatDisplayName;

type MsgHit = { chatId: string; id: number; content: string; senderId: string | null; createdAt: string };

// The on-device search matches the stored row as a string. That row can belong
// to a locked or hidden chat, be view-once or already expired, or be a media
// message whose stored content is JSON carrying the file's key next to its
// caption. Only text the chat itself would show may appear as a result.
//
// hiddenIds: the hidden chats according to the server, null when that could not
// be read. The local chat list drops hidden chats, so then a chat that is not in
// it counts as hidden.
async function visibleHits(rows: MsgHit[], q: string, hiddenIds: Set<string> | null): Promise<MsgHit[]> {
  const needle = q.toLowerCase();
  const byChat = new Map<string, number[]>();
  for (const r of rows) byChat.set(r.chatId, [...(byChat.get(r.chatId) ?? []), r.id]);
  const shown = new Map<number, string>();
  const now = Date.now();
  for (const [chatId, ids] of byChat) {
    const hidden = hiddenIds ? hiddenIds.has(chatId) : !(await getCachedChat(chatId).catch(() => null));
    if (hidden || await chatNeedsUnlock(chatId).catch(() => true)) continue;
    for (const m of await getCachedMessagesByIds(chatId, ids).catch(() => [])) {
      const c = m.content;
      if (!c || m.deletedAt || m.meta?.viewOnce || looksEncrypted(c)) continue;
      if (m.expiresAt && new Date(m.expiresAt).getTime() <= now) continue;
      let text = c;
      if (m.type !== 'text') {
        try {
          const j = JSON.parse(c);
          if (j && typeof j === 'object') text = typeof j.t === 'string' ? j.t : '';
        } catch { /* a plain caption */ }
      }
      if (text.toLowerCase().includes(needle)) shown.set(m.id, text);
    }
  }
  return rows.filter(r => shown.has(r.id)).map(r => ({ ...r, content: shown.get(r.id)! }));
}

export default function SearchScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const [query, setQuery] = useState('');
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [msgs, setMsgs] = useState<MsgHit[]>([]);
  const [loading, setLoading] = useState(true);
  const authHeader = useAuthHeader();
  const debounce = useRef<any>(null);
  const [loadError, setLoadError] = useState<unknown>(null);       // the chat list
  const [searchError, setSearchError] = useState<unknown>(null);   // the message search
  const [searching, setSearching] = useState(false);
  const cancelled = useRef(false);
  const latestQuery = useRef('');
  const hiddenIds = useRef<Promise<Set<string> | null> | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const list = await listChats();
      if (cancelled.current) return;
      setChats(list);
      setLoadError(null);
    } catch (e) { if (!cancelled.current) setLoadError(e); }
    finally { if (!cancelled.current) setLoading(false); }
  }, []);
  useEffect(() => {
    cancelled.current = false;
    load();
    return () => { cancelled.current = true; };
  }, [load]);

  // A failure must not look like "no matches", so it is kept. Results for a
  // query the user has since changed are dropped.
  const runSearch = useCallback(async (q: string) => {
    setSearching(true);
    try {
      // Not listChats({ includeHidden }): that replaces the names notifications use.
      hiddenIds.current ??= api<ChatSummary[]>('/chats?includeHidden=1')
        .then(l => new Set(l.map(c => c.id)))
        .catch(() => { hiddenIds.current = null; return null; });
      const rows = await visibleHits(await searchAllMessages(q, 50), q, await hiddenIds.current);
      if (latestQuery.current === q) { setMsgs(rows); setSearchError(null); }
    } catch (e) {
      if (latestQuery.current === q) { setMsgs([]); setSearchError(e); }
    } finally { if (latestQuery.current === q) setSearching(false); }
  }, []);

  // Debounced on-device message-content search.
  useEffect(() => {
    clearTimeout(debounce.current);
    const q = query.trim();
    latestQuery.current = q;
    if (q.length < 2) { setMsgs([]); setSearchError(null); setSearching(false); return; }
    debounce.current = setTimeout(() => { runSearch(q); }, 220);
    return () => clearTimeout(debounce.current);
  }, [query, runSearch]);

  const chatTitle = useMemo(() => {
    const m = new Map<string, ChatSummary>();
    for (const c of chats) m.set(c.id, c);
    return m;
  }, [chats]);

  const filteredChats = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return chats;
    return chats.filter(c => titleOf(c).toLowerCase().includes(q));
  }, [query, chats]);

  const sections = useMemo(() => {
    const out: { title: string; kind: 'chat' | 'msg'; data: any[] }[] = [];
    if (filteredChats.length) out.push({ title: 'Chats', kind: 'chat', data: filteredChats });
    if (msgs.length) out.push({ title: 'Messages', kind: 'msg', data: msgs });
    return out;
  }, [filteredChats, msgs]);

  // The on-device search error is storage noise, so it gets a fixed sentence.
  const failure: string | null = loadError != null
    ? friendlyError(loadError, "Couldn't load your chats.")
    : searchError != null ? "Couldn't search your messages. Please try again."
    : null;
  const retry = () => {
    if (loadError != null) load();
    const q = query.trim();
    if (searchError != null && q.length >= 2) runSearch(q);
  };

  const openChat = (id: string, jumpTo?: number) => {
    if (jumpTo) setPendingJump(id, jumpTo);   // chat.tsx consumes this on focus → scrolls to the message
    router.push({ pathname: '/chat', params: { id } } as any);
  };

  return (
    <View style={S.screen}>
      <AuroraBackground />
      <View style={S.header}>
        <TouchableOpacity accessibilityLabel="Go back" onPress={() => router.back()} hitSlop={10} style={S.backBtn} activeOpacity={0.7}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <TextInput
          accessibilityLabel="Search chats and messages"
          style={S.input}
          placeholder="Search chats and messages…"
          placeholderTextColor={colors.textDim}
          value={query}
          onChangeText={setQuery}
          autoFocus
          returnKeyType="search"
          maxLength={120}
        />
      </View>

      {loading ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />
      ) : sections.length === 0 && failure ? (
        <LoadError error={failure} onRetry={retry} retrying={searching} />
      ) : sections.length === 0 ? (
        <View style={S.empty}>
          <Text style={S.emptyTitle}>{query.trim() ? 'Nothing found' : 'Search your chats'}</Text>
          {!!query.trim() && <Text style={S.emptySub}>Try a different name or word.</Text>}
        </View>
      ) : (
        <SectionList
          sections={sections}
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="on-drag"
          keyExtractor={(item, i) => (item.id ?? '') + ':' + i}
          contentContainerStyle={{ paddingBottom: SCREEN_BOTTOM + 16 }}
          ListHeaderComponent={failure ? <LoadError compact error={failure} onRetry={retry} retrying={searching} /> : null}
          renderSectionHeader={({ section }) => <Text numberOfLines={1} style={S.sectionLabel}>{section.title.toUpperCase()}</Text>}
          renderItem={({ item, section }) => {
            if (section.kind === 'chat') {
              const c = item as ChatSummary;
              const photoId = c.type === 'direct' ? c.peerPhotoURL : c.photoURL;
              return (
                <TouchableOpacity style={S.row} onPress={() => openChat(c.id)} activeOpacity={0.7}>
                  <Avatar uri={photoId && authHeader ? attachmentUrl(photoId) : null} headers={authHeader ? { Authorization: authHeader } : undefined} name={titleOf(c)} size={44} presence={c.type === 'direct' && c.peerOnline ? 'online' : null} ring />
                  <View style={{ flex: 1 }}>
                    <Text style={S.rowTitle} numberOfLines={1}>{titleOf(c)}</Text>
                    <Text style={S.rowSub}>{c.type === 'group' ? 'Group' : 'Direct'}{c.unreadCount > 0 ? ` · ${c.unreadCount} unread` : ''}</Text>
                  </View>
                </TouchableOpacity>
              );
            }
            const h = item as MsgHit;
            const c = chatTitle.get(h.chatId);
            const photoId = c?.type === 'direct' ? c?.peerPhotoURL : c?.photoURL;
            return (
              <TouchableOpacity style={S.row} onPress={() => openChat(h.chatId, h.id)} activeOpacity={0.7}>
                <Avatar uri={photoId && authHeader ? attachmentUrl(photoId) : null} headers={authHeader ? { Authorization: authHeader } : undefined} name={c ? titleOf(c) : 'Chat'} size={44} ring />
                <View style={{ flex: 1 }}>
                  <Text style={S.rowTitle} numberOfLines={1}>{c ? titleOf(c) : 'Chat'}</Text>
                  <Text style={S.rowSub} numberOfLines={1}>{h.content}</Text>
                </View>
              </TouchableOpacity>
            );
          }}
        />
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  header:     { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: HEADER_TOP, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.glassStroke },
  backBtn:    { width: 44, height: 44, borderRadius: 16, backgroundColor: c.glassSoft, alignItems: 'center', justifyContent: 'center' },
  input:      { flex: 1, minWidth: 0, minHeight: 48, color: c.text, backgroundColor: c.glassSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke, borderRadius: 20, paddingHorizontal: 16, paddingVertical: 12, fontSize: 16 },
  empty:      { alignItems: 'center', paddingTop: 64, paddingHorizontal: 32 },
  emptyTitle: { color: c.text, fontSize: 16, fontWeight: '700' },
  emptySub:   { color: c.textDim, fontSize: 13, marginTop: 6, textAlign: 'center' },
  sectionLabel: { color: c.textDim, fontSize: 12, fontWeight: '700', letterSpacing: 1, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 4, backgroundColor: c.bg },
  row:        { flexDirection: 'row', gap: 12, alignItems: 'center', marginHorizontal: 16, marginBottom: 8, padding: 14, borderRadius: 20, backgroundColor: c.glassSoft, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  rowTitle:   { color: c.text, fontSize: 16, fontWeight: '600' },
  rowSub:     { color: c.textDim, fontSize: 13, lineHeight: 19, marginTop: 4 },
});
