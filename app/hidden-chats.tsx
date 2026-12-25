// app/hidden-chats.tsx — PIN-gated list of hidden chats (Postgres).
//
// Two-stage screen:
//   1. PIN gate — POST /user/pin/verify (accepts the profile PIN or the MPIN).
//      5 wrong attempts → kicked back and held off for a few minutes.
//   2. List — fetches GET /chats?includeHidden=1 (server returns hidden
//      rows ONLY when the flag is set). Tap a row to open the chat.
//      Long-press → unhide back into the regular list.
//
// PIN session is screen-scoped: leaving the screen requires re-entering.

import { grantChatAccess } from '../lib/sessionLock';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  Image,
  RefreshControl,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getAccessToken } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import KeyboardAvoid from '../components/ui/KeyboardAvoid';
import {
  attachmentUrl,
  listChats,
  setHidden,
  verifyPin,
  type ChatSummary,
} from '../lib/chatService';

const MAX_ATTEMPTS = 5;
const LOCK_MS = 5 * 60 * 1000;
// Kept outside the component: the count used to live in screen state, so
// leaving and reopening the screen handed out five fresh tries every time and
// "Try again later" meant nothing. (Held in memory only — the server is the
// place for a limit that survives a restart.)
let failedAttempts = 0;
let lockedUntil = 0;
const lockedMsg = () =>
  `Too many attempts. Try again in ${Math.max(1, Math.ceil((lockedUntil - Date.now()) / 60000))} min.`;

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function HiddenChatsScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const [stage, setStage] = useState<'pin' | 'list'>('pin');

  if (stage === 'pin') {
    return <PinGate router={router} onPass={() => setStage('list')} />;
  }
  return <HiddenList router={router} />;
}

function PinGate({
  router, onPass,
}: { router: any; onPass: () => void }) {
  const S = useS();
  const { colors } = useTheme();
  const [pin,       setPin]       = useState('');
  const [busy,      setBusy]      = useState(false);
  const [error,     setError]     = useState<string | null>(() => (Date.now() < lockedUntil ? lockedMsg() : null));
  const inputRef = useRef<TextInput | null>(null);

  useEffect(() => {
    const t = setTimeout(() => inputRef.current?.focus(), 200);
    return () => clearTimeout(t);
  }, []);

  const submit = useCallback(async () => {
    if (busy) return;
    if (Date.now() < lockedUntil) { setPin(''); setError(lockedMsg()); return; }
    if (!/^\d{4,8}$/.test(pin)) {
      setError('PIN must be 4–8 digits');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const ok = await verifyPin(pin);
      if (ok) {
        failedAttempts = 0;
        onPass();
        return;
      }
      const next = ++failedAttempts;
      setPin('');
      if (next >= MAX_ATTEMPTS) {
        failedAttempts = 0;
        lockedUntil = Date.now() + LOCK_MS;
        setError(lockedMsg());
        Alert.alert(
          'Too many attempts',
          'Returning to chats. Try again in a few minutes.',
          [{ text: 'OK', onPress: () => router.back() }],
        );
      } else {
        setError(`Incorrect PIN. ${MAX_ATTEMPTS - next} attempts left.`);
      }
    } catch (e: any) {
      setError(friendlyError(e, "Couldn't verify your PIN. Please try again."));
    } finally {
      setBusy(false);
    }
  }, [busy, pin, onPass, router]);

  return (
    <KeyboardAvoid style={[S.screen, S.center, { paddingHorizontal: 32 }]}>
      <Text style={S.gateIcon}>🔒</Text>
      <Text style={S.gateTitle}>Enter your PIN</Text>
      <Text style={S.gateSub}>Hidden chats are protected by your app PIN (the same MPIN you use to sign in).</Text>

      <TextInput
        ref={inputRef}
        style={S.pinInput}
        value={pin}
        onChangeText={(v) => setPin(v.replace(/\D/g, '').slice(0, 8))}
        placeholder="••••••"
        placeholderTextColor={colors.textDim}
        keyboardType="number-pad"
        secureTextEntry
        maxLength={8}
        onSubmitEditing={submit}
        editable={!busy}
      />

      {error && <Text style={S.errorTxt}>{error}</Text>}

      <View style={S.gateBtnRow}>
        <TouchableOpacity onPress={() => router.back()} style={S.gateCancel} activeOpacity={0.7}>
          <Text style={S.gateCancelTxt}>Cancel</Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={submit}
          disabled={busy || pin.length < 4}
          style={[S.gateUnlock, (busy || pin.length < 4) && S.gateUnlockOff]}
          activeOpacity={0.85}
        >
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={S.gateUnlockTxt}>Unlock</Text>}
        </TouchableOpacity>
      </View>
    </KeyboardAvoid>
  );
}

function HiddenList({ router }: { router: any }) {
  const S = useS();
  const { colors } = useTheme();
  const [rows,       setRows]       = useState<ChatSummary[]>([]);
  const [loading,    setLoading]    = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [authHeader, setAuthHeader] = useState<string | null>(null);
  const [loadError,  setLoadError]  = useState<unknown>(null);

  const load = useCallback(async () => {
    try {
      const [list, tok] = await Promise.all([
        listChats({ includeHidden: true }),
        getAccessToken(),
      ]);
      setRows(list);
      setAuthHeader(tok ? `Bearer ${tok}` : null);
      setLoadError(null);
    } catch (e) {
      // Rows from an earlier load stay on screen; only the error is recorded.
      setLoadError(e);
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

  const onOpen = useCallback((id: string) => {
    grantChatAccess(id);   // PIN already passed on this screen — don't ask again in the chat
    router.push({ pathname: '/chat', params: { id } } as any);
  }, [router]);

  const onUnhide = useCallback((c: ChatSummary) => {
    Alert.alert(
      'Unhide this chat?',
      'It will appear in your main chats list again.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Unhide', onPress: async () => {
            try {
              await setHidden(c.id, false);
              setRows(prev => prev.filter(r => r.id !== c.id));
            } catch (e: any) {
              Alert.alert('Failed', friendlyError(e, "Couldn't unhide this chat. Please try again."));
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
        <Text style={S.title}>Hidden chats</Text>
      </View>

      {loadError != null && rows.length > 0 && (
        <LoadError compact error={loadError} fallback="Couldn't refresh your hidden chats." onRetry={onRefresh} retrying={refreshing} />
      )}

      {rows.length === 0 && loadError != null ? (
        <LoadError style={{ flex: 1 }} error={loadError} fallback="Couldn't load your hidden chats." onRetry={onRefresh} retrying={refreshing} />
      ) : rows.length === 0 ? (
        <View style={[S.center, { flex: 1, paddingHorizontal: 32 }]}>
          <Text style={S.emptyTitle}>Nothing hidden</Text>
          <Text style={S.emptySub}>
            Open any chat → ⋮ menu → 🕶️ Hide chat to move it here.
          </Text>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(c) => c.id}
          refreshControl={<RefreshControl tintColor={colors.primary} refreshing={refreshing} onRefresh={onRefresh} />}
          contentContainerStyle={{ paddingBottom: 32 }}
          renderItem={({ item: c }) => {
            const title = c.type === 'direct'
              ? (c.peerName || c.name || 'Direct chat')
              : (c.name || 'Group chat');
            const photoId = c.type === 'direct' ? c.peerPhotoURL : c.photoURL;
            return (
              <TouchableOpacity
                style={S.row}
                onPress={() => onOpen(c.id)}
                onLongPress={() => onUnhide(c)}
                delayLongPress={300}
                activeOpacity={0.7}
              >
                <View style={[S.avatar, c.type === 'group' && S.avatarGroup]}>
                  {photoId && authHeader ? (
                    <Image
                      source={{ uri: attachmentUrl(photoId), headers: { Authorization: authHeader } }}
                      style={S.avatarImg}
                    />
                  ) : (
                    <Text style={S.avatarTxt}>{(title.trim()[0] ?? '#').toUpperCase()}</Text>
                  )}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={S.rowName} numberOfLines={1}>{title}</Text>
                  <Text style={S.rowSub} numberOfLines={1}>
                    {c.unreadCount > 0 ? `${c.unreadCount} unread · ` : ''}
                    long-press to unhide
                  </Text>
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
  screen:       { flex: 1, backgroundColor: c.bg },
  center:       { justifyContent: 'center', alignItems: 'center' },

  // PIN gate
  gateIcon:     { fontSize: 48, marginBottom: 16 },
  gateTitle:    { color: c.text, fontSize: 22, fontWeight: '800', marginBottom: 6 },
  gateSub:      { color: c.textDim, fontSize: 13, textAlign: 'center', marginBottom: 24 },
  pinInput:     { color: c.text, fontSize: 28, letterSpacing: 10, textAlign: 'center', backgroundColor: c.card, borderColor: c.border, borderWidth: 1, borderRadius: 12, paddingHorizontal: 20, paddingVertical: 14, width: '100%', maxWidth: 280 },
  errorTxt:     { color: c.danger, paddingHorizontal: 16, paddingTop: 12, fontSize: 12, textAlign: 'center' },
  gateBtnRow:   { flexDirection: 'row', gap: 12, marginTop: 24, width: '100%', maxWidth: 280 },
  gateCancel:   { flex: 1, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: c.border, alignItems: 'center' },
  gateCancelTxt: { color: c.text, fontWeight: '700' },
  gateUnlock:    { flex: 1, padding: 14, borderRadius: 12, backgroundColor: c.primary, alignItems: 'center' },
  gateUnlockOff: { backgroundColor: '#374151' },
  gateUnlockTxt: { color: '#fff', fontWeight: '700' },

  // List
  header:       { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 56, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  backBtn:      { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  backTxt:      { color: c.text, fontSize: 26, fontWeight: '600' },
  title:        { color: c.text, fontSize: 22, fontWeight: '800' },
  emptyTitle:   { color: c.text, fontSize: 16, fontWeight: '700', marginBottom: 8, textAlign: 'center' },
  emptySub:     { color: c.textDim, fontSize: 13, lineHeight: 18, textAlign: 'center' },

  row:          { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 20, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  avatar:       { width: 52, height: 52, borderRadius: 26, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarGroup:  { backgroundColor: '#22C55E' },
  avatarImg:    { width: '100%', height: '100%' },
  avatarTxt:    { color: '#fff', fontSize: 20, fontWeight: '700' },
  rowName:      { color: c.text, fontSize: 16, fontWeight: '600' },
  rowSub:       { color: c.textDim, fontSize: 12, marginTop: 4 },
});
