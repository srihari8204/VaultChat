// app/decoy-chats.tsx — Ghost Protocol Decoy Chat List
// Looks IDENTICAL to real chats.tsx but shows fake data
// No visual indicator of duress mode — pixel-perfect clone

import { Ionicons } from '@expo/vector-icons';
import { BRAND_ACCENT } from '../constants/theme';
import React, { useCallback, useState , useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList,
  TextInput,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { useFocusEffect, useRouter } from 'expo-router';
import { getDecoyChats, type DecoyChat } from '../lib/ghostProtocol';


import { useSafeAreaInsets } from 'react-native-safe-area-context';
const GRADS = [
  '#1D4ED8', '#059669', '#DC2626', '#9333EA', '#0891B2', '#7C3AED', '#F59E0B', '#EC4899',
];

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function DecoyChatList() {
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const [search, setSearch] = useState('');
  // The header's search icon focuses this list's own search box. It used to open
  // the real search screen — real chats and contacts — from the decoy account.
  const searchRef = useRef<TextInput>(null);
  const [filter, setFilter] = useState('all');
  const [chats, setChats] = useState<DecoyChat[]>([]);

  // Reload from the persistent decoy store on focus so sent messages / preview
  // updates survive navigation and reload (a real account, not a reset clone).
  useFocusEffect(useCallback(() => {
    let alive = true;
    getDecoyChats().then((c) => { if (alive) setChats(c); }).catch(() => {});
    return () => { alive = false; };
  }, []));

  const filtered = chats.filter(c => {
    if (search && !c.name.toLowerCase().includes(search.toLowerCase())) return false;
    if (filter === 'unread' && c.unread === 0) return false;
    if (filter === 'groups') return false;   // the decoy account has no groups
    return true;
  });

  const renderChat = ({ item }: any) => {
    const color = GRADS[(item.name.charCodeAt(0) || 0) % GRADS.length];
    const initials = item.name.split(' ').map((w: string) => w[0]).join('').slice(0, 2).toUpperCase();

    return (
      <TouchableOpacity
        style={s.chatRow}
        onPress={() => router.push({ pathname: '/decoy-chat' as any, params: { chatId: item.id, name: item.name } })}
        activeOpacity={0.7}
      >
        <View style={[s.avatar, { backgroundColor: color }]}>
          <Text style={s.avatarTxt}>{initials}</Text>
        </View>
        <View style={s.chatInfo}>
          <View style={s.chatTop}>
            <Text style={s.chatName} numberOfLines={1}>{item.name}</Text>
            <Text style={[s.chatTime, item.unread > 0 && { color: BRAND_ACCENT }]}>{item.time}</Text>
          </View>
          <View style={s.chatBottom}>
            <Text style={s.chatMsg} numberOfLines={1}>{item.lastMsg}</Text>
            {item.unread > 0 && (
              <View style={s.badge}><Text style={s.badgeTxt}>{item.unread}</Text></View>
            )}
            {item.muted && <Text style={{ color: colors.textDim, fontSize: 12 }}>{"\uD83D\uDD15"}</Text>}
          </View>
        </View>
      </TouchableOpacity>
    );
  };

  return (
    // react-native's SafeAreaView does nothing on Android, where the app draws
    // edge-to-edge: the header sat underneath the status bar.
    <View style={[s.container, { paddingTop: insets.top }]}>

      {/* Header — identical to real chats */}
      <View style={s.header}>
        <Text style={s.title}>VaultChat</Text>
        <View style={s.headerRight}>
          <TouchableOpacity onPress={() => searchRef.current?.focus()}>
            <Ionicons name="search" size={20} color={colors.primary} />
          </TouchableOpacity>
          <TouchableOpacity style={{ marginLeft: 16 }}>
            <Ionicons name="ellipsis-vertical" size={20} color={colors.primary} />
          </TouchableOpacity>
        </View>
      </View>

      {/* Filter tabs */}
      <View style={s.filters}>
        {['all', 'unread', 'groups'].map(f => (
          <TouchableOpacity key={f} style={[s.filterBtn, filter === f && s.filterActive]}
            onPress={() => setFilter(f)}>
            <Text style={[s.filterTxt, filter === f && s.filterActiveTxt]}>
              {f.charAt(0).toUpperCase() + f.slice(1)}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* Search */}
      <View style={s.searchBar}>
        <TextInput
          ref={searchRef}
          style={s.searchInput}
          placeholder="Search chats..."
          placeholderTextColor={colors.textFaint}
          value={search}
          onChangeText={setSearch}
        />
      </View>

      {/* Chat list */}
      <FlatList
        data={filtered}
        keyExtractor={c => c.id}
        renderItem={renderChat}
        contentContainerStyle={{ paddingBottom: 100 }}
        keyboardShouldPersistTaps="handled"
        ListEmptyComponent={<Text style={s.empty}>{search ? 'No chats found' : filter === 'groups' ? 'No groups yet' : 'No chats'}</Text>}
      />

      {/* Bottom tabs — identical to real app */}
      <View style={[s.tabBar, { paddingBottom: Math.max(24, insets.bottom + 8) }]}>
        <TouchableOpacity style={s.tab}><Ionicons name="chatbubble" size={20} color={colors.primary} /><Text style={[s.tabLabel, { color: colors.primary }]}>Chats</Text></TouchableOpacity>
        <TouchableOpacity style={s.tab} onPress={() => {}}><Ionicons name="call" size={20} color={colors.textDim} /><Text style={s.tabLabel}>Calls</Text></TouchableOpacity>
        <TouchableOpacity style={s.tab} onPress={() => {}}><Ionicons name="people" size={20} color={colors.textDim} /><Text style={s.tabLabel}>Contacts</Text></TouchableOpacity>
        <TouchableOpacity style={s.tab} onPress={() => {}}><Ionicons name="lock-closed" size={20} color={colors.textDim} /><Text style={s.tabLabel}>Vault</Text></TouchableOpacity>
        <TouchableOpacity style={s.tab} onPress={() => {}}><Ionicons name="settings-outline" size={20} color={colors.textDim} /><Text style={s.tabLabel}>Settings</Text></TouchableOpacity>
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 },
  title: { color: c.text, fontSize: 24, fontWeight: '900', letterSpacing: -0.5 },
  headerRight: { flexDirection: 'row', alignItems: 'center' },
  filters: { flexDirection: 'row', paddingHorizontal: 16, gap: 8, marginBottom: 8 },
  filterBtn: { paddingHorizontal: 14, paddingVertical: 6, borderRadius: 16, backgroundColor: c.surfaceSolid },
  filterActive: { backgroundColor: c.primary },
  filterTxt: { color: c.textDim, fontSize: 13, fontWeight: '600' },
  filterActiveTxt: { color: '#fff' },
  searchBar: { paddingHorizontal: 16, marginBottom: 8 },
  searchInput: { backgroundColor: c.surfaceSolid, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, color: c.text, fontSize: 14, borderWidth: 1, borderColor: c.border },
  chatRow: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12 },
  avatar: { width: 50, height: 50, borderRadius: 25, justifyContent: 'center', alignItems: 'center' },
  avatarTxt: { color: '#fff', fontWeight: '900', fontSize: 17 },
  chatInfo: { flex: 1, marginLeft: 12 },
  chatTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  chatName: { color: c.text, fontSize: 15, fontWeight: '700', flex: 1 },
  chatTime: { color: c.textDim, fontSize: 11 },
  chatBottom: { flexDirection: 'row', alignItems: 'center', marginTop: 3 },
  chatMsg: { color: c.textDim, fontSize: 13, flex: 1 },
  badge: { backgroundColor: BRAND_ACCENT, borderRadius: 10, minWidth: 20, height: 20, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 6, marginLeft: 8 },
  badgeTxt: { color: '#fff', fontSize: 11, fontWeight: '800' },
  tabBar: { position: 'absolute', bottom: 0, left: 0, right: 0, flexDirection: 'row', backgroundColor: c.card, borderTopWidth: 1, borderTopColor: c.border, paddingVertical: 8, paddingBottom: 24 },
  tab: { flex: 1, alignItems: 'center', gap: 2 },
  tabIcon: { fontSize: 20, color: c.textDim },
  tabLabel: { fontSize: 10, color: c.textDim, fontWeight: '600' },
  empty: { color: c.textDim, fontSize: 14, textAlign: 'center', marginTop: 48 },
});
