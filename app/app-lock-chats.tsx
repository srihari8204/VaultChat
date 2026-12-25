/**
 * app/app-lock-chats.tsx
 * Per-Chat App Lock — lock individual chats with biometric/PIN.
 */

import KeyboardAvoid from '../components/ui/KeyboardAvoid';
import { LoadError } from '../components/ui/LoadError';
import { Ionicons } from '@expo/vector-icons';
import * as LocalAuthentication from 'expo-local-authentication';
import { LinearGradient } from 'expo-linear-gradient';
import { Stack, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useRef, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  FlatList,
  Platform,
  StatusBar,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getCachedUser } from '../lib/api';
import { listChats } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import { verifyMpinRemote } from '../lib/onboarding';
import {
  getAllLocks, getLock, setChatLock, removeChatLock, verifyBiometric, tryChatPin, clearChatPinFails, hasBiometric,
  type LockedChat, type LockMethod,
} from '../lib/chatLock';


const TOP = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 44;

interface ChatItem {
  id: string;
  name: string;
}

const LOCK_METHOD_OPTIONS: { label: string; value: LockMethod; icon: string }[] = [
  { label: 'Biometric', value: 'biometric', icon: 'finger-print' },
  { label: 'PIN', value: 'pin', icon: 'keypad' },
  { label: 'Both', value: 'both', icon: 'shield-checkmark' },
];

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function AppLockChatsScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();

  const [chats, setChats] = useState<ChatItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [lockedChats, setLockedChats] = useState<Record<string, LockedChat>>({});
  const [configChat, setConfigChat] = useState<string | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [bioAvailable, setBioAvailable] = useState(false);
  const [configMethod, setConfigMethod] = useState<LockMethod>('biometric');
  const [saving, setSaving] = useState(false);
  // Removing a lock asks for that chat's PIN — or, when it has been forgotten
  // or the phone's biometrics no longer work, the account MPIN (checked by the
  // server, which also limits the number of tries).
  const [unlockChat, setUnlockChat] = useState<string | null>(null);
  const [unlockMode, setUnlockMode] = useState<'pin' | 'mpin'>('pin');
  const [unlockPin, setUnlockPin] = useState('');
  const [unlockErr, setUnlockErr] = useState<string | null>(null);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const toggling = useRef(false);

  const fadeIn = useRef(new Animated.Value(0)).current;

  const load = useCallback(async () => {
    setLoading(true); setLoadError(null);
    try {
      setBioAvailable(await hasBiometric());
      setLockedChats(await getAllLocks());
      const list = await listChats();
      setChats(list.map(c => ({ id: c.id, name: c.name || c.peerName || 'Chat' })));
    } catch (e) {
      setLoadError(e);
    } finally { setLoading(false); }
  }, []);

  useEffect(() => {
    Animated.timing(fadeIn, { toValue: 1, duration: 400, useNativeDriver: true }).start();
    load();
  }, [fadeIn, load]);

  const reloadLocks = async () => setLockedChats(await getAllLocks());

  const openUnlock = (chatId: string, mode: 'pin' | 'mpin') => {
    setUnlockPin(''); setUnlockErr(null); setUnlockBusy(false); setUnlockMode(mode); setUnlockChat(chatId);
  };
  const closeUnlock = () => { setUnlockChat(null); setUnlockPin(''); setUnlockErr(null); setUnlockBusy(false); };

  const toggleLock = async (chat: ChatItem) => {
    if (toggling.current) return;
    toggling.current = true;
    try {
      // The lock as stored, not this screen's copy of it: a chat shown here as
      // unlocked must not get a new lock written over the one it really has.
      const existing = await getLock(chat.id);
      if (!existing) {
        setConfigMethod(bioAvailable ? 'biometric' : 'pin');
        setPinInput('');
        setConfigChat(chat.id);
        return;
      }
      // Removing a lock needs the same proof as opening the chat. It used to
      // need none at all on a phone without fingerprint/face, so anyone holding
      // the phone could strip a PIN lock from this screen.
      const wantsBio = existing.lockMethod === 'biometric' || existing.lockMethod === 'both';
      const hasPin = (existing.lockMethod === 'pin' || existing.lockMethod === 'both') && !!existing.pinHash;
      let ok = false;
      if (wantsBio && bioAvailable) {
        ok = await verifyBiometric('Verify to remove this lock');
      } else if (wantsBio && !hasPin) {
        // Fingerprint/face was removed from the phone since the lock was set:
        // fall back to the phone's own screen lock.
        try { ok = (await LocalAuthentication.authenticateAsync({ promptMessage: 'Verify to remove this lock' })).success; } catch {}
      }
      if (ok) {
        await removeChatLock(chat.id);
        await reloadLocks();
        return;
      }
      openUnlock(chat.id, hasPin ? 'pin' : 'mpin');
    } catch (e) {
      Alert.alert('Could not change the lock', friendlyError(e, 'Please try again.'));
    } finally { toggling.current = false; }
  };

  const confirmLockSetup = async () => {
    const chatId = configChat;
    if (!chatId || saving) return;
    const method = configMethod;
    const needsPin = method === 'pin' || method === 'both';
    if (needsPin && pinInput.length < 4) {
      Alert.alert('Invalid PIN', 'PIN must be at least 4 digits.');
      return;
    }
    if (method === 'biometric' && !bioAvailable) {
      // Saved anyway, this lock could never be opened: the chat screen has no
      // fingerprint to ask for.
      Alert.alert('No fingerprint or face unlock', 'Set one up in this phone’s settings first, or lock this chat with a PIN.');
      return;
    }
    setSaving(true);
    try {
      // Never over an existing lock — that would swap its PIN with no proof.
      if (!(await getLock(chatId))) {
        const chat = chats.find(c => c.id === chatId);
        await setChatLock(chatId, chat?.name || 'Chat', method, 0, needsPin ? pinInput : undefined);
      }
      await reloadLocks();
      setConfigChat(null);
      setPinInput('');
    } catch (e) {
      Alert.alert('Could not lock this chat', friendlyError(e, 'Please try again.'));
    } finally { setSaving(false); }
  };

  const submitUnlock = async () => {
    const chatId = unlockChat;
    if (!chatId || unlockBusy) return;
    setUnlockBusy(true);
    try {
      if (unlockMode === 'pin') {
        const lock = await getLock(chatId);
        const refused = lock ? await tryChatPin(lock, unlockPin) : null;
        if (refused) { setUnlockErr(refused); setUnlockPin(''); return; }
      } else {
        if (unlockPin.length !== 6) { setUnlockErr('Enter your 6-digit account MPIN.'); return; }
        try {
          const userId = (await getCachedUser())?.id;
          if (!userId) { setUnlockErr('Sign in again to do this.'); return; }
          await verifyMpinRemote(userId, unlockPin);
          await clearChatPinFails();
        } catch (e: any) {
          setUnlockPin('');
          setUnlockErr(e?.status === 401 ? 'Wrong MPIN. Try again.' : friendlyError(e, 'Could not check your MPIN. Please try again.'));
          return;
        }
      }
      await removeChatLock(chatId);
      await reloadLocks();
      closeUnlock();
    } catch (e) {
      setUnlockErr(friendlyError(e, 'Could not remove the lock. Please try again.'));
    } finally { setUnlockBusy(false); }
  };

  const renderUnlockPanel = () => {
    if (!unlockChat) return null;
    const chat = chats.find(c => c.id === unlockChat);
    const lock = lockedChats[unlockChat];
    const mpin = unlockMode === 'mpin';
    return (
      <KeyboardAvoid style={s.overlay}>
        <View style={s.configPanel}>
          <Text style={s.configTitle}>Remove lock from &quot;{chat?.name ?? lock?.chatName ?? 'Chat'}&quot;</Text>
          <Text style={s.configLabel}>
            {mpin ? 'Enter your account MPIN (the 6 digits you sign in with)' : 'Enter this chat’s PIN'}
          </Text>
          <TextInput
            key={unlockMode}
            style={s.pinInput}
            value={unlockPin}
            onChangeText={(t) => { setUnlockPin(t.replace(/\D/g, '')); setUnlockErr(null); }}
            keyboardType="number-pad"
            secureTextEntry
            autoFocus
            editable={!unlockBusy}
            maxLength={mpin ? 6 : 8}
            placeholderTextColor={colors.textFaint}
            placeholder={mpin ? 'MPIN' : 'PIN'}
            onSubmitEditing={submitUnlock}
          />
          {!!unlockErr && <Text style={{ color: colors.danger, fontSize: 13, marginTop: 8 }}>{unlockErr}</Text>}
          {!mpin && (
            <TouchableOpacity onPress={() => openUnlock(unlockChat, 'mpin')} style={{ marginTop: 14, alignSelf: 'center', padding: 4 }}>
              <Text style={{ color: colors.accent, fontSize: 13, fontWeight: '600' }}>Forgot this PIN? Use your account MPIN</Text>
            </TouchableOpacity>
          )}
          <View style={s.configActions}>
            <TouchableOpacity style={s.cancelBtn} onPress={closeUnlock}>
              <Text style={s.cancelBtnText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity style={[s.cancelBtn, { flex: 2, borderColor: colors.danger }]} onPress={submitUnlock} disabled={unlockBusy}>
              {unlockBusy
                ? <ActivityIndicator size="small" color={colors.danger} />
                : <Text style={[s.cancelBtnText, { color: colors.danger }]}>Remove lock</Text>}
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoid>
    );
  };

  // ── Config modal for a chat ──
  const renderConfigPanel = () => {
    if (!configChat) return null;
    const chat = chats.find(c => c.id === configChat);
    const method = configMethod;
    const setMethod = setConfigMethod;

    return (
      <KeyboardAvoid style={s.overlay}>
        <View style={s.configPanel}>
          <Text style={s.configTitle}>Lock &quot;{chat?.name}&quot;</Text>

          <Text style={s.configLabel}>Lock Method</Text>
          <View style={s.chipRow}>
            {LOCK_METHOD_OPTIONS.map(opt => (
              <TouchableOpacity
                key={opt.value}
                style={[s.chip, method === opt.value && s.chipActive]}
                onPress={() => setMethod(opt.value)}
              >
                <Ionicons name={opt.icon as any} size={16} color={method === opt.value ? colors.accent : colors.textDim} />
                <Text style={[s.chipText, method === opt.value && s.chipTextActive]}>{opt.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          {(method === 'pin' || method === 'both') && (
            <>
              <Text style={s.configLabel}>Set PIN (4+ digits)</Text>
              <TextInput
                style={s.pinInput}
                value={pinInput}
                onChangeText={(t) => setPinInput(t.replace(/\D/g, ''))}
                keyboardType="number-pad"
                secureTextEntry
                maxLength={8}
                placeholderTextColor={colors.textFaint}
                placeholder="Enter PIN"
              />
            </>
          )}

          {/* There was an "auto-lock after 1 / 5 min" choice here that nothing
              read: the chat has always locked again as soon as it is left. */}
          <Text style={[s.configLabel, { fontWeight: '400' }]}>
            The chat locks again every time you leave it. If you forget the PIN, you can remove the lock here with your account MPIN.
          </Text>

          <View style={s.configActions}>
            <TouchableOpacity
              style={s.cancelBtn}
              onPress={() => { setConfigChat(null); setPinInput(''); }}
            >
              <Text style={s.cancelBtnText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={s.confirmBtn}
              onPress={confirmLockSetup}
              disabled={saving}
            >
              <LinearGradient
                colors={[colors.accent, '#2B7FE0']}
                start={{ x: 0, y: 0 }}
                end={{ x: 1, y: 0 }}
                style={s.confirmBtnGrad}
              >
                <Ionicons name="lock-closed" size={16} color="#FFF" style={{ marginRight: 6 }} />
                <Text style={s.confirmBtnText}>Enable Lock</Text>
              </LinearGradient>
            </TouchableOpacity>
          </View>
        </View>
      </KeyboardAvoid>
    );
  };

  const renderChatItem = ({ item }: { item: ChatItem }) => {
    const config = lockedChats[item.id];
    const isLocked = !!config?.locked;

    return (
      <View style={s.chatRow}>
        <View style={s.chatAvatar}>
          <Text style={s.chatAvatarText}>{item.name.charAt(0)}</Text>
          {isLocked && (
            <View style={s.lockBadge}>
              <Ionicons name="lock-closed" size={10} color={'#F59E0B'} />
            </View>
          )}
        </View>

        <View style={s.chatInfo}>
          <Text style={s.chatName}>{item.name}</Text>
          <Text style={s.chatPreview}>
            {isLocked ? '\uD83D\uDD12 Chat locked' : 'Not locked'}
          </Text>
          {isLocked && config && (
            <View style={s.lockMeta}>
              <Ionicons
                name={config.lockMethod === 'biometric' ? 'finger-print' : config.lockMethod === 'pin' ? 'keypad' : 'shield-checkmark'}
                size={12}
                color={colors.accent}
              />
              <Text style={s.lockMetaText}>
                {LOCK_METHOD_OPTIONS.find(o => o.value === config.lockMethod)?.label}
              </Text>
            </View>
          )}
        </View>

        <Switch
          value={isLocked}
          onValueChange={() => toggleLock(item)}
          trackColor={{ false: '#D1D5DB', true: 'rgba(74,159,255,0.4)' }}
          thumbColor={isLocked ? colors.accent : '#9CA3AF'}
        />
      </View>
    );
  };

  const lockedCount = Object.values(lockedChats).filter(c => c.locked).length;

  return (
    <View style={s.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <LinearGradient colors={[colors.bg, colors.surfaceSolid, colors.bg]} style={StyleSheet.absoluteFill} />

      <Animated.View style={{ flex: 1, opacity: fadeIn }}>
        {/* Header */}
        <View style={s.header}>
          <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={s.headerTitle}>Per-Chat Lock</Text>
          <View style={{ width: 40 }} />
        </View>

        {/* Summary */}
        <View style={s.summary}>
          <View style={s.summaryIcon}>
            <Ionicons name="lock-closed" size={24} color={colors.accent} />
          </View>
          <View>
            <Text style={s.summaryTitle}>{lockedCount} Chat{lockedCount !== 1 ? 's' : ''} Locked</Text>
            <Text style={s.summaryHint}>Locked chats require verification to open</Text>
          </View>
        </View>

        {/* Chat list */}
        <FlatList
          data={chats}
          keyExtractor={c => c.id}
          renderItem={renderChatItem}
          contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 40 }}
          ItemSeparatorComponent={() => <View style={{ height: 2 }} />}
          ListEmptyComponent={
            loading ? <ActivityIndicator color={colors.accent} style={{ marginTop: 40 }} />
              : loadError ? <LoadError error={loadError} fallback="Couldn’t load your chats." onRetry={load} />
              : <Text style={{ color: colors.textDim, textAlign: 'center', marginTop: 40 }}>No chats yet</Text>
          }
        />
      </Animated.View>

      {configChat && renderConfigPanel()}
      {unlockChat && renderUnlockPanel()}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingTop: TOP + 8,
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { fontSize: 18, fontWeight: '700', color: c.text },

  summary: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 16,
    padding: 14,
    backgroundColor: c.card,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: c.border,
  },
  summaryIcon: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: 'rgba(74,159,255,0.12)',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 14,
  },
  summaryTitle: { fontSize: 16, fontWeight: '700', color: c.text },
  summaryHint: { fontSize: 12, color: c.textDim, marginTop: 2 },

  chatRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: c.card,
    padding: 14,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: c.border,
    marginBottom: 6,
  },
  chatAvatar: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: c.surfaceSolid,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  chatAvatarText: { fontSize: 18, fontWeight: '700', color: c.accent },
  lockBadge: {
    position: 'absolute',
    bottom: -2,
    right: -2,
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: c.card,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: c.border,
  },
  chatInfo: { flex: 1, marginRight: 8 },
  chatName: { fontSize: 15, fontWeight: '600', color: c.text },
  chatPreview: { fontSize: 12, color: c.textDim, marginTop: 2 },
  lockMeta: { flexDirection: 'row', alignItems: 'center', marginTop: 4 },
  lockMetaText: { fontSize: 10, color: c.accent, marginLeft: 4, fontWeight: '600' },

  // Config overlay
  overlay: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.7)',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  configPanel: {
    width: '100%',
    backgroundColor: c.card,
    borderRadius: 20,
    padding: 24,
    borderWidth: 1,
    borderColor: c.border,
  },
  configTitle: { fontSize: 18, fontWeight: '700', color: c.text, marginBottom: 20, textAlign: 'center' },
  configLabel: { fontSize: 13, color: c.textDim, marginTop: 16, marginBottom: 8, fontWeight: '600' },

  chipRow: { flexDirection: 'row', gap: 8, flexWrap: 'wrap' },
  chip: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: c.surfaceSolid,
    borderWidth: 1,
    borderColor: c.border,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  chipActive: { backgroundColor: 'rgba(74,159,255,0.15)', borderColor: c.accent },
  chipText: { fontSize: 13, color: c.textDim, fontWeight: '600' },
  chipTextActive: { color: c.accent },

  pinInput: {
    backgroundColor: c.surfaceSolid,
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 10,
    color: c.text,
    fontSize: 18,
    textAlign: 'center',
    letterSpacing: 8,
    borderWidth: 1,
    borderColor: c.border,
  },

  configActions: { flexDirection: 'row', marginTop: 24, gap: 12 },
  cancelBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: c.border,
    justifyContent: 'center',
    alignItems: 'center',
  },
  cancelBtnText: { fontSize: 14, color: c.textDim, fontWeight: '600' },
  confirmBtn: { flex: 2, borderRadius: 10, overflow: 'hidden' },
  confirmBtnGrad: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    paddingVertical: 12,
  },
  confirmBtnText: { fontSize: 14, fontWeight: '700', color: '#FFF' },
});
