// app/group-info.tsx — Day 14 group info screen.
//
// Shows:
//   * group photo + name (editable by admin/owner; tap → image picker / rename)
//   * member list with name + email + presence dot
//   * "Add member" button (admins, or everyone when the group allows it) — picks
//     from the people you already have a chat with
//   * Per-row "Remove" (admin/owner only; owner can't be removed)
//   * "Leave group" (any member)
//
// Backend: GET /chats/:id, PATCH /chats/:id, POST /chats/:id/members,
// DELETE /chats/:id/members/:userId

import * as ImagePicker from 'expo-image-picker';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { getShareViewing, setShareViewing } from '../lib/viewerPrefs';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import KeyboardAvoid from '../components/ui/KeyboardAvoid';
import { Ionicons } from '@expo/vector-icons';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getCurrentUserAsync } from './(constants)/authService';
import { getAccessToken } from '../lib/api';
import { readCache, writeCache } from '../lib/localCache';
import {
  addChatMembers,
  attachmentUrl,
  getChat,
  listChats,
  removeChatMember,
  updateChat,
  uploadAttachment,
  type ChatDetail,
  type ChatMember,
} from '../lib/chatService';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function GroupInfoScreen() {
  const { colors } = useTheme();
  const S = useS();
  // Callers pass the group as `id`; some older links used `chatId`. Take either.
  const params = useLocalSearchParams<{ id?: string; chatId?: string }>();
  const router = useRouter();
  const chatId = (params.id ?? params.chatId ?? '').toString();

  const [chat, setChat]   = useState<ChatDetail | null>(null);
  const [meId, setMeId]   = useState<string | null>(null);
  const [authHeader, setAuthHeader] = useState<string | null>(null);

  const [loading,   setLoading]   = useState(true);
  const [loadErr,   setLoadErr]   = useState<unknown>(null);   // set only when there is nothing (not even cache) to show
  const [staleErr,  setStaleErr]  = useState<unknown>(null);   // the refresh failed; what is shown is the saved copy
  const [refreshing, setRefreshing] = useState(false);
  const [addOpen,   setAddOpen]   = useState(false);
  const [addQuery,  setAddQuery]  = useState('');
  const [addingId,  setAddingId]  = useState<string | null>(null);
  const [candidates, setCandidates] = useState<{ userId: string; name: string }[] | null>(null);   // null = loading
  const [candErr,   setCandErr]   = useState<unknown>(null);
  const [renaming,  setRenaming]  = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const [memberQuery, setMemberQuery] = useState('');
  const [editingDesc, setEditingDesc] = useState(false);
  const [descDraft, setDescDraft] = useState('');
  const [shareViewing, setShareViewingState] = useState(true);   // Live Chat Viewers (#58) — group default ON
  useEffect(() => { if (chatId) getShareViewing(chatId, true).then(setShareViewingState).catch(() => {}); }, [chatId]);
  const toggleShareViewing = useCallback((on: boolean) => {
    setShareViewingState(on);
    setShareViewing(chatId, on).catch(() => {});
  }, [chatId]);

  const load = useCallback(async () => {
    // Cache key includes the chat id so different groups don't collide.
    const cacheKey = 'group-info:' + chatId;
    let painted = false;
    try {
      if (!chatId) throw new Error("This group couldn't be opened.");
      // Local-first: paint the last-known group detail instantly, then refresh.
      const cached = chatId ? await readCache<ChatDetail>(cacheKey) : null;
      if (cached && Array.isArray(cached.members)) {
        setChat(cached);
        setNameDraft(cached.name ?? '');
        setLoading(false);
        painted = true;
      } else {
        setLoading(true);
      }
      // Who "me" is does not need the network. Without it a saved copy showed no
      // admin controls and "Leave group" did nothing.
      getCurrentUserAsync().then(me => { if (me?.id) setMeId(me.id); }).catch(() => {});

      const [c, me, tok] = await Promise.all([
        getChat(chatId), getCurrentUserAsync(), getAccessToken(),
      ]);
      setChat(c);
      setMeId(me?.id ?? null);
      setAuthHeader(tok ? `Bearer ${tok}` : null);
      setNameDraft(c.name ?? '');
      setLoadErr(null);
      setStaleErr(null);
      if (chatId) writeCache<ChatDetail>(cacheKey, c);
    } catch (e: any) {
      // Keep the painted copy on error, but say that it is not current.
      if (painted) setStaleErr(e ?? true);
      else setLoadErr(e ?? true);
    } finally {
      if (!painted) setLoading(false);
    }
  }, [chatId]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try { await load(); } finally { setRefreshing(false); }
  }, [load]);

  // On focus, not only on mount: coming back from Group settings (rename, roles,
  // removed members) used to show the details from before the change.
  useFocusEffect(useCallback(() => { load(); }, [load]));

  // Apply an optimistic update to `chat` AND persist it so re-opens stay accurate.
  const patchChat = useCallback((fn: (prev: ChatDetail) => ChatDetail) => {
    setChat(prev => {
      if (!prev) return prev;
      const next = fn(prev);
      if (chatId) writeCache<ChatDetail>('group-info:' + chatId, next);
      return next;
    });
  }, [chatId]);

  const myRole = chat?.members.find(m => m.userId === meId)?.role;
  const isAdmin = myRole === 'admin' || myRole === 'owner';
  // The server also lets members add when the group is set to "everyone".
  const canAdd = isAdmin || (!!myRole && chat?.addMembersPolicy === 'everyone');

  const onRename = useCallback(async () => {
    if (!chat || !isAdmin) return;
    const n = nameDraft.trim();
    if (!n || n === chat.name) { setRenaming(false); return; }
    try {
      await updateChat(chat.id, { name: n });
      patchChat(prev => ({ ...prev, name: n }));
    } catch (e: any) {
      Alert.alert('Rename failed', friendlyError(e, "Couldn't rename the group."));
    } finally {
      setRenaming(false);
    }
  }, [chat, isAdmin, nameDraft]);

  const onSaveDesc = useCallback(async () => {
    if (!chat || !isAdmin) { setEditingDesc(false); return; }
    const d = descDraft.trim();
    try {
      await updateChat(chat.id, { description: d });
      patchChat(prev => ({ ...prev, description: d || null }));
    } catch (e: any) { Alert.alert('Could not save', friendlyError(e, "Couldn't save the description.")); }
    finally { setEditingDesc(false); }
  }, [chat, isAdmin, descDraft]);

  const onChangePhoto = useCallback(async () => {
    if (!chat || !isAdmin || photoBusy) return;
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission needed', 'Allow photo library access to set the group photo.');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'], quality: 0.7, allowsEditing: true, aspect: [1, 1],
    });
    if (result.canceled || !result.assets?.[0]) return;
    const asset = result.assets[0];
    setPhotoBusy(true);
    try {
      const up = await uploadAttachment(
        asset.uri,
        asset.fileName || `group-${Date.now()}.jpg`,
        asset.mimeType || 'image/jpeg',
      );
      await updateChat(chat.id, { photoURL: up.id });
      patchChat(prev => ({ ...prev, photoURL: up.id }));
    } catch (e: any) {
      Alert.alert('Photo upload failed', friendlyError(e, "Couldn't update the group photo."));
    } finally {
      setPhotoBusy(false);
    }
  }, [chat, isAdmin, photoBusy]);

  const onRemoveMember = useCallback((m: ChatMember) => {
    if (!chat || !isAdmin) return;
    Alert.alert(
      'Remove from group?',
      `${m.name || m.email || 'This user'} will no longer be a member.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: async () => {
            try {
              await removeChatMember(chat.id, m.userId);
              patchChat(prev => ({
                ...prev,
                members: prev.members.map(x => x.userId === m.userId ? { ...x, leftAt: new Date().toISOString() } : x),
              }));
            } catch (e: any) {
              Alert.alert('Remove failed', friendlyError(e, "Couldn't remove this member."));
            }
          }
        },
      ],
    );
  }, [chat, isAdmin]);

  const onLeave = useCallback(() => {
    if (!chat || !meId) return;
    Alert.alert('Leave group?', 'You will lose access to future messages.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: async () => {
          try {
            await removeChatMember(chat.id, meId);
            router.replace('/(tabs)/chats' as any);
          } catch (e: any) {
            Alert.alert('Leave failed', friendlyError(e, "Couldn't leave the group."));
          }
        }
      },
    ]);
  }, [chat, meId, router]);

  // Members are picked from the people you already have a chat with, as when
  // creating a group. (This dialog used to ask for a pasted user id, which no
  // screen shows, and before that used Alert.prompt, which is iOS-only.)
  const loadCandidates = useCallback(async () => {
    setCandidates(null);
    setCandErr(null);
    try {
      const seen = new Map<string, string>();
      for (const c of await listChats()) {
        if (c.type === 'direct' && c.peerUserId && !seen.has(c.peerUserId)) seen.set(c.peerUserId, c.peerName || 'VaultChat user');
      }
      setCandidates(Array.from(seen, ([userId, name]) => ({ userId, name })).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (e) {
      setCandErr(e ?? true);
      setCandidates([]);
    }
  }, []);

  const onAddMember = useCallback(() => {
    if (!chat || !canAdd) return;
    setAddQuery('');
    setAddOpen(true);
    loadCandidates();
  }, [chat, canAdd, loadCandidates]);

  const onPickMember = useCallback(async (uid: string) => {
    if (!chat || addingId) return;
    setAddingId(uid);
    try {
      await addChatMembers(chat.id, [uid]);
      setAddOpen(false);
      await load();
    } catch (e: any) {
      Alert.alert('Add failed', friendlyError(e, "Couldn't add this person. They may not allow being added to groups."));
    } finally {
      setAddingId(null);
    }
  }, [chat, addingId, load]);

  if (loading) {
    return <View style={[S.screen, S.center]}><ActivityIndicator color={colors.primary} size="large" /></View>;
  }
  if (!chat) {
    // The load failed and nothing is cached — say so instead of spinning forever.
    return (
      <View style={S.screen}>
        <View style={S.header}>
          <TouchableOpacity onPress={() => router.back()} hitSlop={10} style={S.backBtn}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={S.titleBar}>Group info</Text>
        </View>
        <LoadError style={{ flex: 1 }} error={loadErr} fallback="Couldn't load this group." onRetry={load} />
      </View>
    );
  }

  const activeMembers = chat.members.filter(m => !m.leftAt);
  const memberIds = new Set(activeMembers.map(m => m.userId));
  const aq = addQuery.trim().toLowerCase();
  const pickable = (candidates ?? []).filter(c => !memberIds.has(c.userId) && (!aq || c.name.toLowerCase().includes(aq)));
  const mq = memberQuery.trim().toLowerCase();
  const shownMembers = mq
    ? activeMembers.filter(m => (m.name || m.email || m.userId).toLowerCase().includes(mq))
    : activeMembers;

  return (
    <KeyboardAvoid style={S.screen}>
    <ScrollView style={S.screen} contentContainerStyle={{ paddingBottom: 64 }} keyboardShouldPersistTaps="handled">
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={10} style={S.backBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.titleBar}>Group info</Text>
      </View>

      {staleErr != null && (
        <LoadError compact error={staleErr} fallback="Couldn't refresh this group. Showing the last saved details." onRetry={refresh} retrying={refreshing} />
      )}

      <View style={S.heroWrap}>
        <TouchableOpacity onPress={onChangePhoto} disabled={!isAdmin || photoBusy} activeOpacity={0.85}>
          {/* The badge sits outside the circle that clips the photo. */}
          <View style={S.heroBox}>
            <View style={S.hero}>
              {chat.photoURL && authHeader ? (
                <Image
                  source={{ uri: attachmentUrl(chat.photoURL), headers: { Authorization: authHeader } }}
                  style={S.heroImg}
                />
              ) : (
                <Text style={S.heroTxt}>{(chat.name?.trim()[0] ?? '#').toUpperCase()}</Text>
              )}
              {photoBusy && (
                <View style={S.heroBusy}><ActivityIndicator color="#fff" /></View>
              )}
            </View>
            {isAdmin && <View style={S.heroEditPill}><Ionicons name="camera" size={15} color="#fff" /></View>}
          </View>
        </TouchableOpacity>

        {renaming ? (
          <View style={S.renameRow}>
            <TextInput
              style={S.renameInput}
              value={nameDraft}
              onChangeText={setNameDraft}
              placeholder="Group name"
              placeholderTextColor={colors.textDim}
              autoFocus
              maxLength={100}
              onSubmitEditing={onRename}
            />
            <TouchableOpacity onPress={onRename} style={S.saveBtn}>
              <Text style={S.saveBtnTxt}>Save</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <TouchableOpacity disabled={!isAdmin} onPress={() => setRenaming(true)} activeOpacity={isAdmin ? 0.7 : 1}>
            <Text style={S.groupName}>{chat.name || 'Untitled group'}</Text>
          </TouchableOpacity>
        )}
        <Text style={S.subInfo}>{activeMembers.length} {activeMembers.length === 1 ? 'member' : 'members'}</Text>
      </View>

      {/* Group description (WhatsApp) */}
      <View style={S.section}>
        {editingDesc ? (
          <View style={S.descEditRow}>
            <TextInput
              style={S.descInput}
              value={descDraft}
              onChangeText={setDescDraft}
              placeholder="Add a group description"
              placeholderTextColor={colors.textDim}
              multiline
              maxLength={512}
              autoFocus
            />
            <TouchableOpacity onPress={onSaveDesc} style={S.saveBtn}><Text style={S.saveBtnTxt}>Save</Text></TouchableOpacity>
          </View>
        ) : (
          <TouchableOpacity
            disabled={!isAdmin}
            activeOpacity={isAdmin ? 0.7 : 1}
            onPress={() => { setDescDraft(chat.description ?? ''); setEditingDesc(true); }}
          >
            <Text style={S.label}>DESCRIPTION</Text>
            <Text style={chat.description ? S.descText : S.descPlaceholder}>
              {chat.description || (isAdmin ? 'Add a group description' : 'No description')}
            </Text>
          </TouchableOpacity>
        )}
      </View>

      {canAdd && (
        <TouchableOpacity style={S.addBtn} onPress={onAddMember} activeOpacity={0.85}>
          <Ionicons name="person-add-outline" size={18} color={colors.primary} />
          <Text style={S.addBtnTxt}>Add member</Text>
        </TouchableOpacity>
      )}

      {/* Group call — rings every member, then joins the mesh call room. */}
      <View style={S.section}>
        <TouchableOpacity
          style={S.navRow}
          activeOpacity={0.7}
          onPress={() => router.push({ pathname: '/group-calls', params: { chatId: chat.id, groupName: chat.name ?? 'Group' } } as any)}
        >
          <Ionicons name="call-outline" size={22} color={colors.text} style={S.navIcon} />
          <View style={{ flex: 1 }}>
            <Text style={S.navTitle}>Group call</Text>
            <Text style={S.navSub}>Voice or video with this group</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
        </TouchableOpacity>
      </View>

      {/* Media, links and docs — WhatsApp-style row → shared media gallery */}
      <View style={S.section}>
        <TouchableOpacity
          style={S.navRow}
          activeOpacity={0.7}
          onPress={() => router.push({ pathname: '/media-gallery', params: { chatId: chat.id } } as any)}
        >
          <Ionicons name="images-outline" size={22} color={colors.text} style={S.navIcon} />
          <View style={{ flex: 1 }}>
            <Text style={S.navTitle}>Media, links and docs</Text>
            <Text style={S.navSub}>Everything shared in this group</Text>
          </View>
          <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
        </TouchableOpacity>
      </View>

      {/* Live Chat Viewers (#58) — share whether you're currently viewing this chat */}
      <View style={S.section}>
        <Text style={S.label}>PRIVACY</Text>
        <View style={S.navRow}>
          <Ionicons name="eye-outline" size={22} color={colors.text} style={S.navIcon} />
          <View style={{ flex: 1 }}>
            <Text style={S.navTitle}>Share my viewing status</Text>
            <Text style={S.navSub}>Let members see when you&apos;re viewing this chat now</Text>
          </View>
          <Switch
            value={shareViewing}
            onValueChange={toggleShareViewing}
            trackColor={{ true: colors.primary, false: colors.border }}
            thumbColor="#fff"
          />
        </View>
      </View>

      {isAdmin && (
        <View style={S.section}>
          <Text style={S.label}>ADMIN</Text>
          <TouchableOpacity
            style={S.navRow}
            activeOpacity={0.7}
            onPress={() => router.push({ pathname: '/group-admin', params: { chatId: chat.id, groupName: chat.name ?? '' } } as any)}
          >
            <Ionicons name="shield-checkmark-outline" size={22} color={colors.text} style={S.navIcon} />
            <View style={{ flex: 1 }}>
              <Text style={S.navTitle}>Group settings & permissions</Text>
              <Text style={S.navSub}>Roles, slow mode, who can send, join requests</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
          </TouchableOpacity>
          <TouchableOpacity
            style={S.navRow}
            activeOpacity={0.7}
            onPress={() => router.push({ pathname: '/invite-link', params: { chatId: chat.id, groupName: chat.name ?? '' } } as any)}
          >
            <Ionicons name="link-outline" size={22} color={colors.text} style={S.navIcon} />
            <View style={{ flex: 1 }}>
              <Text style={S.navTitle}>Invite links</Text>
              <Text style={S.navSub}>Create & share links to invite people</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textDim} />
          </TouchableOpacity>
        </View>
      )}

      <View style={S.section}>
        <Text style={S.label}>{activeMembers.length} {activeMembers.length === 1 ? 'MEMBER' : 'MEMBERS'}</Text>
        {activeMembers.length > 8 && (
          <View style={S.memberSearch}>
            <Ionicons name="search" size={16} color={colors.textDim} />
            <TextInput
              style={S.memberSearchInput}
              value={memberQuery}
              onChangeText={setMemberQuery}
              placeholder="Search members"
              placeholderTextColor={colors.textDim}
            />
            {memberQuery.length > 0 && (
              <TouchableOpacity onPress={() => setMemberQuery('')} hitSlop={8}>
                <Ionicons name="close-circle" size={16} color={colors.textDim} />
              </TouchableOpacity>
            )}
          </View>
        )}
        <FlatList
          data={shownMembers}
          scrollEnabled={false}
          keyExtractor={m => m.userId}
          renderItem={({ item: m }) => (
            <MemberRow
              member={m}
              meId={meId}
              isAdmin={isAdmin}
              authHeader={authHeader}
              onRemove={() => onRemoveMember(m)}
            />
          )}
        />
      </View>

      <TouchableOpacity style={S.leaveBtn} onPress={onLeave} activeOpacity={0.85}>
        <Text style={S.leaveTxt}>Leave group</Text>
      </TouchableOpacity>

      {/* Add member — works on both platforms; Back / backdrop closes it. */}
      <Modal visible={addOpen} transparent animationType="fade" statusBarTranslucent onRequestClose={() => { if (!addingId) setAddOpen(false); }}>
        <KeyboardAvoid style={S.addBackdrop}>
          <Pressable style={StyleSheet.absoluteFill} onPress={() => { if (!addingId) setAddOpen(false); }} accessibilityLabel="Close" />
          <View style={S.addCard}>
            <Text style={S.addTitle}>Add member</Text>
            <Text style={S.addSub}>Choose from the people you have a chat with.</Text>
            <TextInput
              style={S.addInput}
              value={addQuery}
              onChangeText={setAddQuery}
              placeholder="Search by name"
              placeholderTextColor={colors.textDim}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {candidates === null ? (
              <ActivityIndicator color={colors.primary} style={{ marginVertical: 20 }} />
            ) : candErr != null ? (
              <LoadError compact error={candErr} fallback="Couldn't load your contacts." onRetry={loadCandidates} />
            ) : (
              <FlatList
                style={S.addList}
                data={pickable}
                keyExtractor={c => c.userId}
                keyboardShouldPersistTaps="handled"
                renderItem={({ item }) => (
                  <TouchableOpacity style={S.addRow} onPress={() => onPickMember(item.userId)} disabled={addingId != null} activeOpacity={0.7}>
                    <Text style={S.addRowName} numberOfLines={1}>{item.name}</Text>
                    {addingId === item.userId
                      ? <ActivityIndicator size="small" color={colors.primary} />
                      : <Text style={S.addBtnLink}>Add</Text>}
                  </TouchableOpacity>
                )}
                ListEmptyComponent={
                  <Text style={S.addSub}>
                    {aq ? 'No one matches that name.'
                      : 'Everyone you have a chat with is already in this group. Start a chat with someone first, then add them here.'}
                  </Text>
                }
              />
            )}
            <View style={S.addBtns}>
              <TouchableOpacity onPress={() => setAddOpen(false)} hitSlop={8} disabled={addingId != null}>
                <Text style={[S.addBtnLink, { color: colors.textDim }]}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoid>
      </Modal>
    </ScrollView>
    </KeyboardAvoid>
  );
}

function MemberRow({
  member, meId, isAdmin, authHeader, onRemove,
}: {
  member:     ChatMember;
  meId:       string | null;
  isAdmin:    boolean;
  authHeader: string | null;
  onRemove:   () => void;
}) {
  const S = useS();
  const { colors } = useTheme();
  const isMe = member.userId === meId;
  const showRemove = isAdmin && !isMe && member.role !== 'owner';
  const letter = (member.name?.trim()[0] || member.email?.trim()[0] || '?').toUpperCase();
  return (
    <View style={S.memberRow}>
      <View style={S.memberAvatarWrap}>
        <View style={S.memberAvatar}>
          {member.photoURL && authHeader ? (
            <Image
              source={{ uri: attachmentUrl(member.photoURL), headers: { Authorization: authHeader } }}
              style={S.memberAvatarImg}
            />
          ) : (
            <Text style={S.memberAvatarTxt}>{letter}</Text>
          )}
        </View>
        {member.online && <View style={S.memberPresenceDot} />}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={S.memberName} numberOfLines={1}>
          {member.name || member.email || member.userId.slice(0, 8)}
          {isMe && <Text style={S.memberMeTag}> (you)</Text>}
        </Text>
        <Text style={S.memberSub} numberOfLines={1}>
          {member.role !== 'member' && `${member.role} · `}
          {member.email || member.userId.slice(0, 12)}
        </Text>
      </View>
      {showRemove && (
        <TouchableOpacity onPress={onRemove} style={S.removeBtn} activeOpacity={0.7}>
          <Text style={S.removeBtnTxt}>Remove</Text>
        </TouchableOpacity>
      )}
    </View>
  );
}


const makeStyles = (c: Palette) => StyleSheet.create({
  screen:        { flex: 1, backgroundColor: c.bg },
  center:        { justifyContent: 'center', alignItems: 'center' },

  header:        { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 56, paddingBottom: 8, gap: 8 },
  backBtn:       { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  backTxt:       { color: c.text, fontSize: 26, fontWeight: '600' },
  titleBar:      { color: c.text, fontSize: 22, fontWeight: '800' },

  heroWrap:      { alignItems: 'center', paddingVertical: 20, gap: 8 },
  heroBox:       { width: 112, height: 112 },
  hero:          { width: 112, height: 112, borderRadius: 56, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  heroImg:       { width: '100%', height: '100%' },
  heroTxt:       { color: '#fff', fontSize: 48, fontWeight: '800' },
  heroBusy:      { ...StyleSheet.absoluteFillObject, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.4)' },
  heroEditPill:  { position: 'absolute', right: 0, bottom: 0, backgroundColor: c.primary, borderRadius: 16, padding: 6, borderWidth: 2, borderColor: c.bg },
  groupName:     { color: c.text, fontSize: 22, fontWeight: '700', textAlign: 'center', paddingHorizontal: 24 },
  subInfo:       { color: c.textDim, fontSize: 12 },

  renameRow:     { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 20, width: '100%' },
  renameInput:   { flex: 1, color: c.text, backgroundColor: c.card, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  saveBtn:       { backgroundColor: c.primary, paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10 },
  saveBtnTxt:    { color: '#fff', fontWeight: '700' },

  addBtn:        { flexDirection: 'row', gap: 8, marginHorizontal: 16, marginTop: 8, padding: 12, borderRadius: 12, backgroundColor: c.card, borderWidth: 1, borderColor: c.border, alignItems: 'center', justifyContent: 'center' },
  addBtnTxt:     { color: c.primary, fontWeight: '700' },

  // Add-member dialog
  addBackdrop:   { flex: 1, justifyContent: 'center', padding: 24, backgroundColor: 'rgba(0,0,0,0.55)' },
  addCard:       { backgroundColor: c.surfaceSolid, borderRadius: 16, padding: 18, gap: 10, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border },
  addTitle:      { color: c.text, fontSize: 17, fontWeight: '700' },
  addSub:        { color: c.textDim, fontSize: 13, lineHeight: 18 },
  addInput:      { color: c.text, backgroundColor: c.surface, borderRadius: 10, borderWidth: 1, borderColor: c.border, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 },
  addBtns:       { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 18, marginTop: 6 },
  addBtnLink:    { color: c.primary, fontWeight: '700', fontSize: 14 },
  addList:       { maxHeight: 280 },
  addRow:        { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  addRowName:    { flex: 1, color: c.text, fontSize: 15, fontWeight: '600' },

  section:       { paddingHorizontal: 16, marginTop: 16 },
  label:         { color: c.textDim, fontSize: 11, fontWeight: '700', letterSpacing: 1.2, marginBottom: 8 },

  navRow:        { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  navIcon:       { width: 28, textAlign: 'center' },
  navTitle:      { color: c.text, fontSize: 15, fontWeight: '600' },
  navSub:        { color: c.textDim, fontSize: 12, marginTop: 2 },
  navChevron:    { color: c.textDim, fontSize: 22, fontWeight: '300' },

  descText:      { color: c.text, fontSize: 15, lineHeight: 21, marginTop: 4 },
  descPlaceholder: { color: c.textDim, fontSize: 15, marginTop: 4 },
  descEditRow:   { gap: 8 },
  descInput:     { color: c.text, backgroundColor: c.surface, borderRadius: 12, padding: 12, fontSize: 15, minHeight: 70, textAlignVertical: 'top' },
  memberSearch:  { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: c.surface, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 8, marginBottom: 6 },
  memberSearchInput: { flex: 1, color: c.text, fontSize: 14, padding: 0 },
  memberRow:     { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  memberAvatarWrap: { width: 44, height: 44 },
  memberAvatar:  { width: 44, height: 44, borderRadius: 22, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  memberAvatarImg: { width: '100%', height: '100%' },
  memberAvatarTxt: { color: '#fff', fontWeight: '700', fontSize: 17 },
  memberPresenceDot: { position: 'absolute', right: 0, bottom: 0, width: 12, height: 12, borderRadius: 6, backgroundColor: '#22C55E', borderWidth: 2, borderColor: c.bg },
  memberName:    { color: c.text, fontSize: 15, fontWeight: '600' },
  memberMeTag:   { color: c.textDim, fontSize: 12, fontWeight: '400' },
  memberSub:     { color: c.textDim, fontSize: 12, marginTop: 2 },
  removeBtn:     { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 12, borderWidth: 1, borderColor: c.danger },
  removeBtnTxt:  { color: c.danger, fontSize: 11, fontWeight: '700' },

  leaveBtn:      { marginHorizontal: 16, marginTop: 32, padding: 14, borderRadius: 24, borderWidth: 1, borderColor: c.danger, alignItems: 'center' },
  leaveTxt:      { color: c.danger, fontWeight: '700' },
});
