// app/receipt-control.tsx — Per-Contact Privacy (read receipts / typing / last seen).
//
// Postgres-backed via the Ghost Mode API (/user/ghost-mode). Each per-contact
// rule maps to a ghost_mode row:
//   show read receipts ↔ !hideRead
//   show typing         ↔ !hideTyping
//   show last seen      ↔ !hideLastSeen
// Contacts are the people you already have a direct chat with (GET /chats).
// Defaults to "everything visible" when no rule exists for a contact.

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, ActivityIndicator, TextInput,
} from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { type Palette, brandAlpha } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { listChats, listGhostMode, setGhostMode, type GhostMode } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';

interface Contact { userId: string; name: string }
type Field = 'read' | 'typing' | 'lastSeen';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function ReceiptControlScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [rules, setRules] = useState<Record<string, GhostMode>>({});
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loadErr, setLoadErr] = useState<unknown>(null);   // the list itself could not be loaded

  const active = useRef(true);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [chats, ghost] = await Promise.all([listChats(), listGhostMode()]);
      const seen = new Map<string, Contact>();
      for (const c of chats) {
        if (c.type === 'direct' && c.peerUserId && !seen.has(c.peerUserId)) {
          seen.set(c.peerUserId, { userId: c.peerUserId, name: c.peerName || c.name || 'User' });
        }
      }
      const rmap: Record<string, GhostMode> = {};
      for (const g of ghost) rmap[g.targetId] = g;
      if (active.current) {
        setContacts(Array.from(seen.values()).sort((a, b) => a.name.localeCompare(b.name)));
        setRules(rmap);
        setLoadErr(null);
      }
    } catch (e: any) {
      if (active.current) setLoadErr(e ?? true);
    } finally {
      if (active.current) setLoading(false);
    }
  }, []);
  useEffect(() => { load(); }, [load]);

  // "Shown" state for a contact (defaults to all visible when no rule exists).
  const shownFor = useCallback((userId: string) => {
    const g = rules[userId];
    return {
      read: !(g?.hideRead),
      typing: !(g?.hideTyping),
      lastSeen: !(g?.hideLastSeen),
    };
  }, [rules]);

  // Switches being saved right now, as "userId:field". A second tap on one of
  // them waits its turn instead of racing the first to the server.
  const inFlight = useRef(new Set<string>());
  const toggleRule = useCallback(async (userId: string, field: Field) => {
    const tag = `${userId}:${field}`;
    if (inFlight.current.has(tag)) return;
    inFlight.current.add(tag);
    const cur = shownFor(userId);
    const nextShown = !cur[field];           // user is toggling visibility
    const hideKey = field === 'read' ? 'hideRead' : field === 'typing' ? 'hideTyping' : 'hideLastSeen';
    const patch = (hide: boolean) => setRules(r => {
      const base = r[userId] ?? {
        targetId: userId, hideOnline: false, hideTyping: false, hideRead: false, hideLastSeen: false,
      };
      return { ...r, [userId]: { ...base, [hideKey]: hide } };
    });
    setError(null);
    patch(!nextShown);   // optimistic
    try {
      await setGhostMode(userId, { [hideKey]: !nextShown } as any);
    } catch (e: any) {
      // Put back this one switch only — not every change made since.
      if (active.current) { patch(nextShown); setError(friendlyError(e, "Couldn't save that change.")); }
    } finally {
      inFlight.current.delete(tag);
    }
  }, [shownFor]);

  const filtered = useMemo(
    () => contacts.filter(c => !search || c.name.toLowerCase().includes(search.toLowerCase())),
    [contacts, search],
  );

  const Toggle = ({ on, icon, label, onPress }: { on: boolean; icon: any; label: string; onPress: () => void }) => (
    <TouchableOpacity
      style={[s.toggleBtn, on && s.toggleBtnOn]}
      onPress={onPress}
      hitSlop={4}
      accessibilityRole="switch"
      accessibilityState={{ checked: on }}
      accessibilityLabel={label}
    >
      <Ionicons name={icon} size={16} color={on ? colors.primary : colors.textFaint} />
    </TouchableOpacity>
  );

  return (
    <View style={s.container}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={[s.header, { paddingTop: insets.top + 10 }]}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={10}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Privacy per Contact</Text>
        <View style={{ width: 40 }} />
      </View>

      <View style={s.body}>
        <View style={s.infoCard}>
          <Ionicons name="lock-closed" size={22} color={colors.primary} />
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={s.infoTitle}>Per-Contact Privacy</Text>
            <Text style={s.infoDesc}>Control who sees your read receipts, typing indicator, and last seen — individually per contact.</Text>
          </View>
        </View>

        <TextInput
          style={s.searchInput}
          value={search}
          onChangeText={setSearch}
          placeholder="Search contacts…"
          placeholderTextColor={colors.textFaint}
        />

        <View style={s.legendRow}>
          <View style={s.legendItem}><Ionicons name="checkmark-done" size={14} color={colors.textDim} /><Text style={s.legendTxt}>Read</Text></View>
          <View style={s.legendItem}><Ionicons name="create-outline" size={14} color={colors.textDim} /><Text style={s.legendTxt}>Typing</Text></View>
          <View style={s.legendItem}><Ionicons name="time-outline" size={14} color={colors.textDim} /><Text style={s.legendTxt}>Last Seen</Text></View>
        </View>

        {error && <View style={s.errorBar}><Text style={s.errorTxt}>{error}</Text></View>}

        {loadErr ? (
          // A failed load is not "No contacts yet" — say so and offer a retry.
          <LoadError error={loadErr} fallback="Couldn't load your contacts." onRetry={load} retrying={loading} />
        ) : loading ? (
          <ActivityIndicator color={colors.primary} style={{ marginTop: 30 }} />
        ) : (
          <FlatList
            data={filtered}
            keyExtractor={c => c.userId}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ paddingBottom: insets.bottom }}
            renderItem={({ item }) => {
              const r = shownFor(item.userId);
              return (
                <View style={s.contactRow}>
                  <View style={s.avatar}><Text style={s.avatarTxt}>{(item.name.trim()[0] ?? '#').toUpperCase()}</Text></View>
                  <Text style={s.contactName} numberOfLines={1}>{item.name}</Text>
                  <View style={s.toggleGroup}>
                    <Toggle on={r.read} icon="checkmark-done" label={`Read receipts to ${item.name}`} onPress={() => toggleRule(item.userId, 'read')} />
                    <Toggle on={r.typing} icon="create-outline" label={`Typing indicator to ${item.name}`} onPress={() => toggleRule(item.userId, 'typing')} />
                    <Toggle on={r.lastSeen} icon="time-outline" label={`Last seen to ${item.name}`} onPress={() => toggleRule(item.userId, 'lastSeen')} />
                  </View>
                </View>
              );
            }}
            ListEmptyComponent={
              <View style={{ alignItems: 'center', padding: 40 }}>
                <Text style={s.emptyTxt}>{contacts.length === 0 ? 'No contacts yet — start a direct chat first.' : 'No contacts found'}</Text>
              </View>
            }
          />
        )}
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 8 },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '700' },
  body: { flex: 1, padding: 16 },
  infoCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.card, borderRadius: 14, padding: 16, marginBottom: 12, borderWidth: 1, borderColor: c.border },
  infoTitle: { color: c.text, fontSize: 16, fontWeight: '800' },
  infoDesc: { color: c.textDim, fontSize: 12, marginTop: 2, lineHeight: 18 },
  searchInput: { backgroundColor: c.surface, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, color: c.text, fontSize: 14, marginBottom: 8, borderWidth: 1, borderColor: c.border },
  legendRow: { flexDirection: 'row', gap: 16, marginBottom: 10, paddingLeft: 4 },
  legendItem: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  legendTxt: { color: c.textDim, fontSize: 10 },
  errorBar: { backgroundColor: c.danger + '1F', borderColor: c.danger + '66', borderWidth: 1, padding: 10, borderRadius: 10, marginBottom: 8 },
  errorTxt: { color: c.danger, fontSize: 12 },
  contactRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.card, borderRadius: 12, padding: 12, marginBottom: 6, borderWidth: 1, borderColor: c.border, gap: 12 },
  avatar: { width: 40, height: 40, borderRadius: 20, backgroundColor: c.surfaceSolid, justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: c.border },
  avatarTxt: { color: c.textDim, fontSize: 16, fontWeight: '800' },
  contactName: { flex: 1, color: c.text, fontSize: 14, fontWeight: '700' },
  toggleGroup: { flexDirection: 'row', gap: 6 },
  toggleBtn: { width: 34, height: 34, borderRadius: 8, backgroundColor: c.surface, justifyContent: 'center', alignItems: 'center', borderWidth: 1, borderColor: c.border },
  toggleBtnOn: { backgroundColor: brandAlpha(0.2), borderColor: c.primary },
  emptyTxt: { color: c.textDim, fontSize: 13, textAlign: 'center' },
});
