// app/message-reminder.tsx — Per-message reminders (client-only).
//
// Two modes:
//   With ?chatId + ?messageId + ?preview   → composer: pick a time, save.
//   Without params                         → list: pending reminders + cancel.
//
// Storage: AsyncStorage list of { id, chatId, messageId, when } — ids only.
// The message text is never stored here (AsyncStorage is not encrypted) nor put
// in the notification; the list reads it from the local message store.
// Schedule: expo-notifications scheduleNotificationAsync with
//   data: { chatId, messageId } so the existing root tap handler routes
//   back into the chat when the user taps the notification.

import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Notifications from 'expo-notifications';
import { useCallback, useEffect, useRef, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  FlatList,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { friendlyError } from '../lib/friendlyError';
import { looksEncrypted } from '../lib/chatService';
import { getCachedMessagesByIds } from '../lib/localDb';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';

const STORAGE_KEY = 'vc_message_reminders_v1';

interface ReminderRow {
  id:        string;     // expo-notifications identifier
  chatId:    string;
  messageId: string;
  when:      string;     // ISO timestamp
  createdAt: string;
}

const PRESETS: { label: string; mins: number }[] = [
  { label: 'In 30 minutes', mins: 30 },
  { label: 'In 1 hour',     mins: 60 },
  { label: 'In 3 hours',    mins: 180 },
  { label: 'Tonight at 8 PM',  mins: -1 },
  { label: 'Tomorrow 9 AM',    mins: -2 },
];

function whenFor(mins: number): Date {
  const now = new Date();
  if (mins === -1) {
    const t = new Date(now); t.setHours(20, 0, 0, 0);
    if (t.getTime() <= now.getTime() + 60_000) t.setDate(t.getDate() + 1);
    return t;
  }
  if (mins === -2) {
    const t = new Date(now); t.setDate(t.getDate() + 1); t.setHours(9, 0, 0, 0);
    return t;
  }
  return new Date(now.getTime() + mins * 60_000);
}

async function loadReminders(): Promise<ReminderRow[]> {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const stored = JSON.parse(raw);
    if (!Array.isArray(stored)) return [];
    // Drop any rows whose scheduled time has already passed (the notification
    // either fired or was cancelled; we don't need to keep them around).
    const now = Date.now();
    const list: ReminderRow[] = stored
      .filter((r: any) => r && r.id && new Date(r.when).getTime() > now - 60_000)
      .map((r: any) => ({ id: r.id, chatId: r.chatId, messageId: r.messageId, when: r.when, createdAt: r.createdAt }));
    // Rows used to carry the decrypted message text, and passed ones were never
    // removed from storage. Rewrite it without either.
    if (list.length !== stored.length || stored.some((r: any) => r && 'preview' in r)) {
      await saveReminders(list).catch(() => {});
    }
    return list;
  } catch { return []; }
}

async function saveReminders(list: ReminderRow[]): Promise<void> {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(list));
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function MessageReminderScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const { chatId, messageId, preview } = useLocalSearchParams<{
    chatId?: string; messageId?: string; preview?: string;
  }>();

  const composeMode = !!(chatId && messageId);

  if (composeMode) return <Composer chatId={chatId!} messageId={messageId!} preview={preview ?? ''} router={router} />;
  return <RemindersList router={router} />;
}

function Composer({
  chatId, messageId, preview, router,
}: {
  chatId: string; messageId: string; preview: string; router: any;
}) {
  const S = useS();
  const { colors } = useTheme();
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);   // a second tap during the permission prompt must not set two reminders

  const schedule = useCallback(async (mins: number) => {
    if (inFlight.current) return;
    const when = whenFor(mins);
    if (when.getTime() <= Date.now()) {
      Alert.alert('Pick a future time', 'That preset has already passed today.');
      return;
    }
    inFlight.current = true;
    setBusy(true);
    let id: string | null = null;
    try {
      const perm = await Notifications.getPermissionsAsync();
      if (!perm.granted) {
        const req = await Notifications.requestPermissionsAsync();
        if (!req.granted) {
          Alert.alert('Permission needed', 'Allow notifications so we can remind you on time.');
          return;
        }
      }

      id = await Notifications.scheduleNotificationAsync({
        content: {
          title: '🔖 Message reminder',
          // Generic on purpose: a notification is readable on the lock screen,
          // so the decrypted message text stays inside the app (Reminders list).
          body:  'You asked to be reminded about a message.',
          // Root layout's attachTapHandler reads data.chatId and routes
          // to /chat?id=<chatId> when the user taps the notification.
          data:  { chatId, messageId },
        },
        trigger: { type: Notifications.SchedulableTriggerInputTypes.DATE, date: when } as any,
      });

      const list = await loadReminders();
      list.push({
        id, chatId, messageId, when: when.toISOString(),
        createdAt: new Date().toISOString(),
      });
      await saveReminders(list);

      Alert.alert('Reminder set', `We'll notify you ${when.toLocaleString()}.`, [
        { text: 'OK', onPress: () => router.back() },
      ]);
    } catch (e: any) {
      // Scheduled but not recorded: it could never be cancelled from the list.
      if (id) Notifications.cancelScheduledNotificationAsync(id).catch(() => {});
      Alert.alert('Could not schedule', friendlyError(e, 'Couldn’t set this reminder.'));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, [chatId, messageId, router]);

  return (
    <View style={S.screen}>
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={10} style={S.backBtn}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={S.title}>Remind me about</Text>
      </View>

      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 60 }}>
        <View style={S.previewCard}>
          <Text style={S.previewLabel}>MESSAGE</Text>
          <Text style={S.previewBody} numberOfLines={4}>{preview || '(no preview)'}</Text>
        </View>

        <Text style={[S.previewLabel, { marginTop: 20 }]}>WHEN</Text>
        <View style={S.gridCol}>
          {PRESETS.map(p => {
            const when = whenFor(p.mins);
            return (
              <TouchableOpacity
                key={p.label}
                style={[S.preset, busy && S.presetOff]}
                onPress={() => schedule(p.mins)}
                disabled={busy}
                activeOpacity={0.85}
              >
                <Text style={S.presetLabel}>{p.label}</Text>
                <Text style={S.presetSub}>{when.toLocaleString([], { weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</Text>
              </TouchableOpacity>
            );
          })}
        </View>

        {busy && (
          <View style={S.busy}>
            <ActivityIndicator color={colors.primary} />
            <Text style={S.busyTxt}>Scheduling…</Text>
          </View>
        )}

        <Text style={S.note}>
          Reminders are device-only — they fire as a local notification at the
          chosen time and tap-open the chat. The notification does not show the
          message. See all pending in <Text style={{ color: colors.primary }}>Settings → Message reminders</Text>.
        </Text>
      </ScrollView>
    </View>
  );
}

const TYPE_LABEL: Record<string, string> = {
  image: 'Photo', video: 'Video', audio: 'Voice message', file: 'File', vaultbeam: 'File',
  location: 'Location', poll: 'Poll', sticker: 'Sticker',
};

// What a reminder is about, read from this device's message store when the row
// is shown. Nothing readable is kept in the reminder itself, and a locked or
// hidden chat's message stays hidden until that chat is unlocked.
function ReminderPreview({ chatId, messageId, style }: { chatId: string; messageId: string; style: any }) {
  const [text, setText] = useState('…');
  useEffect(() => {
    let cancel = false;
    (async () => {
      let out = 'Message';
      try {
        if (await chatNeedsUnlock(chatId)) out = 'Message in a locked chat';
        else {
          const [m] = await getCachedMessagesByIds(chatId, [Number(messageId)]);
          const gone = !m || !!m.deletedAt || (!!m.expiresAt && Date.parse(m.expiresAt) <= Date.now());
          if (gone) out = 'Message no longer on this device';
          else if (m.type !== 'text' || m.meta?.viewOnce) out = TYPE_LABEL[m.type] || 'Message';
          else if (m.content && !looksEncrypted(m.content)) out = m.content.slice(0, 200);
        }
      } catch { /* keep the neutral label */ }
      if (!cancel) setText(out);
    })();
    return () => { cancel = true; };
  }, [chatId, messageId]);
  return <Text style={style} numberOfLines={2}>{text}</Text>;
}

function RemindersList({ router }: { router: any }) {
  const S = useS();
  const { colors } = useTheme();
  const [rows,    setRows]    = useState<ReminderRow[]>([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    let list = await loadReminders();
    // Signing out cancels every scheduled notification, so a saved row may no
    // longer have one behind it. Only list reminders that will really fire.
    try {
      const pending = new Set((await Notifications.getAllScheduledNotificationsAsync()).map(n => n.identifier));
      list = list.filter(r => pending.has(r.id));
    } catch { /* can't tell — show what was saved */ }
    setRows(list.sort((a, b) => new Date(a.when).getTime() - new Date(b.when).getTime()));
  }, []);

  useEffect(() => {
    (async () => { setLoading(true); await load(); setLoading(false); })();
  }, [load]);

  const cancel = useCallback((r: ReminderRow) => {
    Alert.alert('Cancel reminder?', `You won't be notified ${new Date(r.when).toLocaleString()}.`, [
      { text: 'Keep', style: 'cancel' },
      { text: 'Cancel reminder', style: 'destructive', onPress: async () => {
          try { await Notifications.cancelScheduledNotificationAsync(r.id); } catch {}
          setRows(prev => prev.filter(x => x.id !== r.id));
          try { await saveReminders((await loadReminders()).filter(x => x.id !== r.id)); } catch {}
        }
      },
    ]);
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
        <Text style={S.title}>Reminders</Text>
      </View>

      {rows.length === 0 ? (
        <View style={[S.center, { flex: 1, paddingHorizontal: 32 }]}>
          <Text style={S.emptyTitle}>No reminders set</Text>
          <Text style={S.emptySub}>
            Long-press any message in a chat and choose Remind, then pick a time.
          </Text>
        </View>
      ) : (
        <FlatList
          data={rows}
          keyExtractor={(r) => r.id}
          contentContainerStyle={{ paddingBottom: 32 }}
          renderItem={({ item: r }) => (
            <TouchableOpacity style={S.row} onPress={() => cancel(r)} activeOpacity={0.7}>
              <View style={S.iconBox}><Text style={S.iconTxt}>⏰</Text></View>
              <View style={{ flex: 1 }}>
                <Text style={S.rowWhen} numberOfLines={1}>
                  Fires {new Date(r.when).toLocaleString()}
                </Text>
                <ReminderPreview chatId={r.chatId} messageId={r.messageId} style={S.rowPreview} />
                <Text style={S.rowSub}>Tap to cancel</Text>
              </View>
            </TouchableOpacity>
          )}
        />
      )}
    </View>
  );
}


const makeStyles = (c: Palette) => StyleSheet.create({
  screen:       { flex: 1, backgroundColor: c.bg },
  center:       { justifyContent: 'center', alignItems: 'center' },

  header:       { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingTop: 56, paddingBottom: 12, gap: 8, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  backBtn:      { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  backTxt:      { color: c.text, fontSize: 26, fontWeight: '600' },
  title:        { color: c.text, fontSize: 22, fontWeight: '800' },

  previewCard:  { backgroundColor: c.card, borderColor: c.border, borderWidth: 1, borderRadius: 12, padding: 12 },
  previewLabel: { color: c.textDim, fontSize: 11, fontWeight: '700', letterSpacing: 1.2, marginBottom: 6 },
  previewBody:  { color: c.text, fontSize: 14, lineHeight: 20 },

  gridCol:      { gap: 8 },
  preset:       { backgroundColor: c.card, borderColor: c.border, borderWidth: 1, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 16 },
  presetOff:    { opacity: 0.5 },
  presetLabel:  { color: c.text, fontSize: 15, fontWeight: '700' },
  presetSub:    { color: c.textDim, fontSize: 12, marginTop: 2 },

  busy:         { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 16, justifyContent: 'center' },
  busyTxt:      { color: c.textDim, fontSize: 12 },
  note:         { color: c.textDim, fontSize: 12, lineHeight: 16, marginTop: 24 },

  emptyTitle:   { color: c.text, fontSize: 16, fontWeight: '700', marginBottom: 8, textAlign: 'center' },
  emptySub:     { color: c.textDim, fontSize: 13, lineHeight: 18, textAlign: 'center' },

  row:          { flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 20, paddingVertical: 14, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border },
  iconBox:      { width: 36, height: 36, borderRadius: 18, backgroundColor: c.card, alignItems: 'center', justifyContent: 'center' },
  iconTxt:      { fontSize: 18 },
  rowWhen:      { color: c.text, fontSize: 14, fontWeight: '700' },
  rowPreview:   { color: c.text, fontSize: 13, marginTop: 4 },
  rowSub:       { color: c.textDim, fontSize: 11, marginTop: 6 },
});
