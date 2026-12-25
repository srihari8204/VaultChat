// app/new-chat.tsx — WhatsApp-style "New chat": a search bar, action rows
// (New group / New community / New contact), then your contacts list inline
// (tap to open). Phone-number add lives under "New contact"; a group invite
// link or code is pasted under "Join a group with an invite link" (the https
// link itself opens a browser, so this is how it is redeemed in the app).
// Full address-book discovery stays on /contacts.

import { useAuthHeader } from '../hooks/useAuthHeader';
import { HEADER_TOP } from '../constants/layout';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, FlatList, Platform,
  StyleSheet, TextInput, TouchableOpacity, View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { AppText as Text, Avatar, AuroraBackground, KeyboardSafe } from '../components/ui';
import { PhoneField, toE164 } from '../components/auth/PhoneField';
import { createDirectChat, listChats, attachmentUrl, setDisappearing, type ChatSummary } from '../lib/chatService';
import { LoadError } from '../components/ui/LoadError';

type Contact = { chatId: string; userId: string; name: string; photoURL: string | null; online: boolean };

// The code from a pasted invite: a …/join/CODE link (https or vaultchat://),
// or the bare code. null when the text is neither.
function inviteCodeOf(text: string): string | null {
  const t = text.trim();
  const link = t.match(/\/join\/([A-Za-z0-9_-]{1,128})(?:[/?#\s]|$)/);
  if (link) return link[1];
  return /^[A-Za-z0-9_-]{4,128}$/.test(t) ? t : null;
}

export default function NewChatScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();

  // Temporary-chat mode, carried from the Chats header. When set, whichever
  // chat is opened from this screen gets its disappearing-messages timer set to
  // this many seconds first.
  //
  // Applied on the way OUT rather than at creation because both routes off this
  // screen matter — a brand-new chat started by phone number, and an existing
  // one picked from the list. Doing it only in createDirectChat would silently
  // make "start a temporary chat with someone you already talk to" a normal one.
  const { ttl } = useLocalSearchParams<{ ttl?: string }>();
  const ttlSeconds = Number(ttl) > 0 ? Number(ttl) : null;
  const ttlLabel = ttlSeconds === 3600 ? '1 hour' : ttlSeconds === 10800 ? '3 hours' : ttlSeconds ? `${Math.round(ttlSeconds / 60)} min` : '';

  // Set the timer, THEN open. If it fails the chat still opens — but as a
  // normal one, so say so rather than letting someone believe a conversation
  // disappears when it will not. That belief is the whole point of the feature.
  const openWithTtl = async (chatId: string, replace = false) => {
    if (ttlSeconds) {
      try {
        await setDisappearing(chatId, ttlSeconds);
      } catch (e: any) {
        Alert.alert(
          'Could not make this chat temporary',
          `Messages here will NOT disappear. ${e?.message ?? 'Try again from the chat’s settings.'}`,
        );
      }
    }
    const to = { pathname: '/chat', params: { id: chatId } } as any;
    if (replace) router.replace(to); else router.push(to);
  };

  const [query, setQuery] = useState('');
  const [contacts, setContacts] = useState<Contact[]>([]);
  const authHeader = useAuthHeader();
  const [loadingList, setLoadingList] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);

  // "New contact" inline add
  const [addOpen, setAddOpen] = useState(false);
  const [dialCode, setDialCode] = useState('+91');
  const [national, setNational] = useState('');
  const [adding, setAdding] = useState(false);
  const e164 = toE164(dialCode, national);

  // "Join a group with an invite link" inline paste box
  const [joinOpen, setJoinOpen] = useState(false);
  const [invite, setInvite] = useState('');
  const inviteCode = inviteCodeOf(invite);
  // The join screen asks before joining; this only takes the user there.
  const openInvite = () => {
    if (!inviteCode) return;
    setJoinOpen(false);
    setInvite('');
    router.push(`/join/${inviteCode}` as any);
  };

  const cancelled = useRef(false);
  const load = useCallback(async () => {
    setLoadingList(true);
    try {
      const list = await listChats();
      if (cancelled.current) return;
      const seen = new Set<string>();
      const out: Contact[] = [];
      for (const c of list as ChatSummary[]) {
        if (c.type === 'direct' && c.peerUserId && !seen.has(c.peerUserId)) {
          seen.add(c.peerUserId);
          out.push({ chatId: c.id, userId: c.peerUserId, name: c.peerName || 'crazzychat user', photoURL: c.peerPhotoURL ?? null, online: !!c.peerOnline });
        }
      }
      out.sort((a, b) => a.name.localeCompare(b.name));
      setContacts(out);
      setLoadError(null);
    } catch (e) {
      if (!cancelled.current) setLoadError(e ?? true);
    } finally { if (!cancelled.current) setLoadingList(false); }
  }, []);
  useEffect(() => {
    cancelled.current = false;
    load();
    return () => { cancelled.current = true; };
  }, [load]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? contacts.filter(c => c.name.toLowerCase().includes(q)) : contacts;
  }, [query, contacts]);

  const startByPhone = async () => {
    if (!e164 || adding) return;
    setAdding(true);
    try {
      const res = await createDirectChat({ phone: e164 });
      await openWithTtl(res.id, true);
    } catch (e: any) {
      Alert.alert('Could not start chat', e?.message ?? 'The number may not be on crazzychat yet.');
    } finally { setAdding(false); }
  };

  const ActionRow = ({ icon, title, onPress }: { icon: any; title: string; onPress: () => void }) => (
    <TouchableOpacity style={S.action} onPress={onPress} activeOpacity={0.7}>
      <View style={S.actionIcon}><Ionicons name={icon} size={22} color="#fff" /></View>
      <Text style={S.actionTitle}>{title}</Text>
    </TouchableOpacity>
  );

  const searching = query.trim().length > 0;

  return (
    <KeyboardSafe style={S.screen} >
      <AuroraBackground />
      <View style={S.header}>
        <TouchableOpacity accessibilityLabel="Go back" onPress={() => router.back()} style={S.backBtn} activeOpacity={0.7}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>{ttlSeconds ? 'Temporary chat' : 'New chat'}</Text>
      </View>

      {/* Say what is about to happen, on the screen where the person is chosen.
          Without this the only difference between a temporary chat and a normal
          one is a header word, and picking the wrong contact means messages you
          expected to vanish quietly do not. */}
      {ttlSeconds != null && (
        <View style={S.ttlBanner}>
          <Ionicons name="timer-outline" size={16} color={colors.accent} />
          <Text style={S.ttlBannerTxt}>
            Messages will disappear <Text style={S.ttlBannerStrong}>{ttlLabel}</Text> after they are sent. Pick who to chat with.
          </Text>
        </View>
      )}

      <View style={S.searchWrap}>
        <Ionicons name="search" size={18} color={colors.textDim} />
        <TextInput
          style={S.searchInput}
          value={query}
          onChangeText={setQuery}
          placeholder="Search name or number"
          placeholderTextColor={colors.textDim}
          autoCorrect={false}
        />
        {searching && <TouchableOpacity accessibilityLabel="Clear search" onPress={() => setQuery('')} hitSlop={8}><Ionicons name="close-circle" size={18} color={colors.textDim} /></TouchableOpacity>}
      </View>

      <FlatList
        data={filtered}
        keyExtractor={c => c.userId}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingBottom: 32 }}
        ListHeaderComponent={
          searching ? null : (
            <View>
              <ActionRow icon="people" title="New group" onPress={() => router.push('/create-group' as any)} />
              <ActionRow icon="people-circle" title="New community" onPress={() => router.push('/communities' as any)} />
              <ActionRow icon="person-add" title="New contact" onPress={() => setAddOpen(v => !v)} />

              {addOpen && (
                <View style={S.addBox}>
                  <PhoneField dialCode={dialCode} national={national} onChange={(d, n) => { setDialCode(d); setNational(n); }} />
                  <TouchableOpacity style={[S.cta, !e164 && S.ctaOff]} onPress={startByPhone} disabled={!e164 || adding} activeOpacity={0.85}>
                    {adding ? <ActivityIndicator color="#fff" /> : <Text style={S.ctaTxt}>Start chat</Text>}
                  </TouchableOpacity>
                  <Text style={S.hint}>The number must belong to someone on crazzychat.</Text>
                </View>
              )}

              {/* Not in temporary mode: the timer chosen there is not applied to a joined group. */}
              {ttlSeconds == null && (
                <ActionRow icon="link" title="Join a group with an invite link" onPress={() => setJoinOpen(v => !v)} />
              )}

              {joinOpen && ttlSeconds == null && (
                <View style={S.addBox}>
                  <TextInput
                    style={S.inviteInput}
                    value={invite}
                    onChangeText={setInvite}
                    placeholder="Paste the invite link or code"
                    placeholderTextColor={colors.textDim}
                    autoCapitalize="none"
                    autoCorrect={false}
                    returnKeyType="go"
                    onSubmitEditing={openInvite}
                  />
                  <TouchableOpacity style={[S.cta, !inviteCode && S.ctaOff]} onPress={openInvite} disabled={!inviteCode} activeOpacity={0.85}>
                    <Text style={S.ctaTxt}>Continue</Text>
                  </TouchableOpacity>
                  <Text style={S.hint}>You will be asked to confirm before joining.</Text>
                </View>
              )}

              <ActionRow icon="book" title="Find from address book" onPress={() => router.push('/contacts' as any)} />

              <Text style={S.sectionLabel}>CONTACTS ON CRAZZYCHAT</Text>
            </View>
          )
        }
        renderItem={({ item }) => (
          <TouchableOpacity style={S.row} activeOpacity={0.7} onPress={() => openWithTtl(item.chatId)}>
            <Avatar uri={item.photoURL && authHeader ? attachmentUrl(item.photoURL) : null} headers={authHeader ? { Authorization: authHeader } : undefined} name={item.name} size={46} presence={item.online ? 'online' : null} ring />
            <View style={{ flex: 1 }}>
              <Text style={S.rowName} numberOfLines={1}>{item.name}</Text>
              {item.online && <Text style={S.rowSub}>online</Text>}
            </View>
          </TouchableOpacity>
        )}
        ListEmptyComponent={
          loadError != null ? <LoadError error={loadError} fallback="Couldn't load your contacts." onRetry={load} retrying={loadingList} />
          : loadingList ? <ActivityIndicator color={colors.primary} style={{ marginTop: 24 }} />
          : <Text style={S.empty}>{searching ? 'No contacts found' : 'No contacts yet — add one above or find from your address book.'}</Text>
        }
      />
    </KeyboardSafe>
  );
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: HEADER_TOP, paddingBottom: 12, gap: 8 },
  backBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  title: { color: c.text, fontSize: 20, fontWeight: '800' },
  ttlBanner: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 16, marginBottom: 4,
               paddingHorizontal: 12, paddingVertical: 10, borderRadius: 12,
               backgroundColor: c.glass, borderWidth: 1, borderColor: c.accent },
  ttlBannerTxt: { flex: 1, color: c.textDim, fontSize: 12.5, lineHeight: 17 },
  ttlBannerStrong: { color: c.text, fontWeight: '800' },
  // 2026-09-17: same as create-group — the 15sp input grows past a pinned 42 at
  // font scale 1.5 and clipped. minHeight keeps the pill identical at scale 1.0.
  searchWrap: { flexDirection: 'row', alignItems: 'center', gap: 8, marginHorizontal: 14, marginBottom: 8, paddingHorizontal: 14, minHeight: 42, paddingVertical: 6, borderRadius: 21, backgroundColor: c.glass, borderWidth: 1, borderColor: c.glassStroke },
  searchInput: { flex: 1, color: c.text, fontSize: 15 },
  action: { flexDirection: 'row', alignItems: 'center', gap: 16, marginHorizontal: 14, marginBottom: 8, paddingVertical: 12, paddingHorizontal: 14, borderRadius: 16, backgroundColor: c.glass, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  actionIcon: { width: 46, height: 46, borderRadius: 23, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  actionTitle: { flex: 1, minWidth: 0, color: c.text, fontSize: 16, fontWeight: '600' },
  addBox: { paddingHorizontal: 18, paddingVertical: 8, gap: 4 },
  inviteInput: { minHeight: 50, paddingVertical: 10, borderRadius: 14, paddingHorizontal: 14, backgroundColor: c.glass, borderWidth: 1, borderColor: c.glassStroke, color: c.text, fontSize: 15 },
  cta: { marginTop: 12, minHeight: 50, paddingVertical: 10, borderRadius: 14, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  ctaOff: { opacity: 0.4 },
  ctaTxt: { color: '#fff', fontSize: 16, fontWeight: '800' },
  hint: { color: c.textFaint, fontSize: 12, marginTop: 8, lineHeight: 17 },
  sectionLabel: { color: c.textDim, fontSize: 12, fontWeight: '700', letterSpacing: 1, paddingHorizontal: 18, paddingTop: 14, paddingBottom: 4 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 14, marginHorizontal: 14, marginBottom: 8, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 16, backgroundColor: c.glass, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  rowName: { color: c.text, fontSize: 16, fontWeight: '500' },
  rowSub: { color: c.online ?? c.textDim, fontSize: 12, marginTop: 1 },
  empty: { color: c.textDim, fontSize: 14, textAlign: 'center', marginTop: 40, paddingHorizontal: 40, lineHeight: 20 },
});
