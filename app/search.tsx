// app/search.tsx — global search (WhatsApp-style). Filters chats by name AND
// searches message CONTENT across all chats, entirely on-device against the
// local plaintext cache (zero-knowledge — the server never sees the query).

import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, SectionList, StyleSheet, Text, TextInput, TouchableOpacity, View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getAccessToken } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import { Avatar } from '../components/ui';
import { attachmentUrl, listChats, looksEncrypted, type ChatSummary, type Message } from '../lib/chatService';
import { getCachedMessagesByIds, searchAllMessages } from '../lib/localDb';
import { setPendingJump } from '../lib/chatJump';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

const titleOf = (c: ChatSummary) =>
  c.type === 'direct' ? (c.peerName || c.name || 'Direct chat') : (c.name || 'Group chat');

type MsgHit = { chatId: string; id: number; content: string; senderId: string | null; createdAt: string };

// The on-device search matches the stored row as a string. That row can belong
// to a locked or hidden chat, be view-once or already expired, or be a media
// message whose stored content is JSON carrying the file's key next to its
// caption. Only text the chat itself would show may appear as a result.
async function visibleHits(rows: MsgHit[], q: string): Promise<MsgHit[]> {
  const needle = q.toLowerCase();
  const byChat = new Map<string, number[]>();
  for (const r of rows) byChat.set(r.chatId, [...(byChat.get(r.chatId) ?? []), r.id]);
  const shown = new Map<number, string>();
  const now = Date.now();
  for (const [chatId, ids] of byChat) {
    if (await chatNeedsUnlock(chatId).catch(() => true)) continue;
    const full: Message[] = await getCachedMessagesByIds(chatId, ids).catch(() => []);
    for (const m of full) {
      const c = m.content;
      if (!c || m.deletedAt || m.meta?.viewOnce) continue;
      if (m.expiresAt && new Date(m.expiresAt).getTime() <= now) continue;
      if (looksEncrypted(c) || c.startsWith('🔒 unable to decrypt')) continue;
      let text = c;
      if (m.type !== 'text') {
        try {
          const j = JSON.parse(c);
          if (j && typeof j === 'object') text = typeof j.t === 'string' ? j.t : '';
        } catch { /* a plain caption */ }
      }
      if (text && text.toLowerCase().includes(needle)) shown.set(m.id, text);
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
  const [loadError, setLoadError] = useState<unknown>(null);       // the chat list
  const [searchError, setSearchError] = useState<unknown>(null);   // the message search
  const [searching, setSearching] = useState(false);
  const [authHeader, setAuthHeader] = useState<string | null>(null);
  const debounce = useRef<any>(null);
  const cancelled = useRef(false);
  const latestQuery = useRef('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [list, tok] = await Promise.all([listChats(), getAccessToken()]);
      if (cancelled.current) return;
      setChats(list);
      setAuthHeader(tok ? `Bearer ${tok}` : null);
      setLoadError(null);
    } catch (e) {
      if (!cancelled.current) setLoadError(e);
    }
    finally { if (!cancelled.current) setLoading(false); }
  }, []);

  useEffect(() => {
    cancelled.current = false;
    load();
    return () => { cancelled.current = true; };
  }, [load]);

  // A failure must not look like "no matches": keep it, so the screen can say
  // the search failed. Results for a query the user has since changed are dropped.
  const runSearch = useCallback((q: string) => {
    setSearching(true);
    searchAllMessages(q, 50)
      .then(rows => visibleHits(rows, q))
      .then(rows => { if (latestQuery.current === q) { setMsgs(rows); setSearchError(null); } })
      .catch(e => { if (latestQuery.current === q) { setMsgs([]); setSearchError(e); } })
      .finally(() => { if (latestQuery.current === q) setSearching(false); });
  }, []);

  // Debounced on-device message-content search.
  useEffect(() => {
    clearTimeout(debounce.current);
    const q = query.trim();
    latestQuery.current = q;
    if (q.length < 2) { setMsgs([]); setSearchError(null); setSearching(false); return; }
    debounce.current = setTimeout(() => runSearch(q), 220);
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

  // What went wrong, in words. The on-device search error is storage noise,
  // not something to show, so it gets a fixed sentence.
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
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={10} style={S.backBtn} activeOpacity={0.7}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <TextInput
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
        // With a query typed, a chat list that never loaded is a failed search
        // too (filtering an empty list finds nothing) — say so, not "Nothing found".
        <LoadError error={(query.trim() ? 'Search failed. ' : '') + failure} onRetry={retry} retrying={searching} />
      ) : sections.length === 0 ? (
        <View style={S.empty}>
          <Text style={S.emptyTitle}>{query.trim() ? 'Nothing found' : 'Search your chats'}</Text>
          {!!query.trim() && <Text style={S.emptySub}>Try a different name or word.</Text>}
        </View>
      ) : (
        <SectionList
          sections={sections}
          keyExtractor={(item, i) => (item.id ?? '') + ':' + i}
          contentContainerStyle={{ paddingBottom: 40 }}
          keyboardShouldPersistTaps="handled"
          ListHeaderComponent={failure ? <LoadError compact error={failure} onRetry={retry} retrying={searching} /> : null}
          renderSectionHeader={({ section }) => <Text style={S.sectionLabel}>{section.title.toUpperCase()}</Text>}
          renderItem={({ item, section }) => {
            if (section.kind === 'chat') {
              const c = item as ChatSummary;
              const photoId = c.type === 'direct' ? c.peerPhotoURL : c.photoURL;
              return (
                <TouchableOpacity style={S.row} onPress={() => openChat(c.id)} activeOpacity={0.7}>
                  <Avatar uri={photoId && authHeader ? attachmentUrl(photoId) : null} headers={authHeader ? { Authorization: authHeader } : undefined} name={titleOf(c)} size={44} presence={c.type === 'direct' && c.peerOnline ? 'online' : null} />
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
                <Avatar uri={photoId && authHeader ? attachmentUrl(photoId) : null} headers={authHeader ? { Authorization: authHeader } : undefined} name={c ? titleOf(c) : 'Chat'} size={44} />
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
  screen:     { flex: 1, backgroundColor: c.bg },
  header:     { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 56, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  backBtn:    { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  input:      { flex: 1, color: c.text, backgroundColor: c.card, borderRadius: 22, paddingHorizontal: 16, paddingVertical: 10, fontSize: 15 },
  empty:      { alignItems: 'center', paddingTop: 64, paddingHorizontal: 32 },
  emptyTitle: { color: c.text, fontSize: 16, fontWeight: '700' },
  emptySub:   { color: c.textDim, fontSize: 13, marginTop: 6, textAlign: 'center' },
  sectionLabel: { color: c.textDim, fontSize: 12, fontWeight: '700', letterSpacing: 1, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 4, backgroundColor: c.bg },
  row:        { flexDirection: 'row', gap: 12, alignItems: 'center', paddingVertical: 11, paddingHorizontal: 16 },
  rowTitle:   { color: c.text, fontSize: 15, fontWeight: '600' },
  rowSub:     { color: c.textDim, fontSize: 12, marginTop: 2 },
});
