// app/finance/reminders.tsx — finance reminders (local notifications).
// Opened standalone, or from a ledger with ?refType&refId&title to prefill.

import React, { useCallback, useRef, useState } from 'react';
import { useFinanceTheme } from '../../components/finance/useFinanceTheme';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useFocusEffect } from 'expo-router';
import { type FinancePalette } from '../../constants/financeTheme';
import { FinHeader, Label, Field, Segment, Btn, Pill, EmptyState, Card, LoadingState, ErrorState } from '../../components/finance/ui';
import { useLoadStatus } from '../../components/finance/useLoad';
import { useMe } from '../../components/finance/useMe';
import { fmtDateTime } from '../../utils/financeFormat';
import {
  insertReminder, listReminders, setReminderStatus, snoozeReminder, deleteReminder,
  type Reminder, type ReminderFreq,
} from '../../db/reminders';
import { scheduleReminder, scheduleAt, cancel, cancelReminder, snoozeNotifId, rearmReminders } from '../../components/finance/notify';
import { nextOccurrence } from '../../components/finance/calc';
import { useDatePicker } from '../../components/ui/DatePicker';
import { friendlyError } from '../../lib/friendlyError';

const FREQ_LABEL: Record<ReminderFreq, string> = { once: 'Once', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' };

export default function Reminders() {
  const FIN = useFinanceTheme();
  const s = React.useMemo(() => makeStyles(FIN), [FIN]);
  const params = useLocalSearchParams<{ refType?: string; refId?: string; title?: string }>();
  const me = useMe();
  const [rows, setRows] = useState<Reminder[]>([]);
  const [showAdd, setShowAdd] = useState(!!params.title);
  const [title, setTitle] = useState(params.title ?? '');
  const [freq, setFreq] = useState<ReminderFreq>('monthly');
  const [when, setWhen] = useState<number>(Date.now() + 86400000);

  // aliased: this screen already has a `done` list of completed reminders
  const { status, begin: beginLoad, done: loadOk, fail: loadFail } = useLoadStatus();
  const reload = useCallback(() => {
    if (!me) return;
    beginLoad();
    listReminders(me.id).then(async (r) => {
      setRows(r); loadOk();
      // Alerts that were never scheduled (notifications were off), or that came
      // back from a backup onto this phone, are put back; see notify.ts.
      if (await rearmReminders(r)) setRows(await listReminders(me.id));
    }).catch(loadFail);
  }, [me, beginLoad, loadOk, loadFail]);
  useFocusEffect(reload);

  const picker = useDatePicker();
  const lock = useRef(false);
  // One change at a time: a double tap must not add, snooze or delete twice.
  const guard = async (fn: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true;
    try { await fn(); }
    catch (e) { Alert.alert('Reminders', friendlyError(e, 'Could not update your reminders. Please try again.')); }
    finally { lock.current = false; }
  };

  const pickWhen = () => picker.open({ value: when, mode: 'datetime', title: 'Remind at', onPick: (d) => setWhen(d.getTime()) });

  const onAdd = () => guard(async () => {
    if (!me) return;
    if (!title.trim()) return Alert.alert('Title', 'Enter a reminder title.');
    if (freq === 'once' && when <= Date.now()) return Alert.alert('When', 'Pick a time in the future.');
    // The 29th–31st do not exist in every month, and the phone then refuses,
    // skips or shifts the alert, differently on Android and iOS.
    if (freq === 'monthly' && new Date(when).getDate() > 28) {
      return Alert.alert('Monthly reminder', 'Pick a day from the 1st to the 28th, so the reminder can repeat every month.');
    }
    const notifId = await scheduleReminder('Vault Finance', title.trim(), freq, when);
    try {
      await insertReminder({
        user_id: me.id,
        ref_type: params.refType === 'ledger' || params.refType === 'chitti' ? params.refType : null,
        ref_id: params.refId ?? null,
        title: title.trim(), freq, next_at: when, notif_id: notifId,
      });
    } catch (e) { await cancel(notifId); throw e; }   // not saved: nothing could ever cancel that alert
    setShowAdd(false); setTitle(''); reload();
    if (!notifId) Alert.alert('No alert scheduled', 'The reminder was saved, but its notification could not be scheduled. Allow notifications for this app in your phone settings, then open Reminders again.');
  });

  const onDone = (r: Reminder) => guard(async () => { await cancelReminder(r); await setReminderStatus(r.id, 'done'); reload(); });
  const onSnooze = (r: Reminder) => guard(async () => {
    const next = Date.now() + 86400000;
    // Snoozing again replaces the earlier snooze (same identifier) instead of stacking alerts.
    const snoozeId = await scheduleAt('Vault Finance', r.title, next, snoozeNotifId(r.id));
    if (!snoozeId) return Alert.alert('Could not snooze', 'The notification could not be scheduled. Check that notifications are allowed for this app.');
    if (r.freq === 'once') {
      // A one-off simply moves to the new time.
      if (r.notif_id !== snoozeId) await cancel(r.notif_id);
      await snoozeReminder(r.id, next, snoozeId);
      reload();
    } else {
      // A repeating reminder keeps its own schedule — and the time it repeats
      // at, which is read from next_at — so the snooze is one extra alert.
      Alert.alert('Snoozed', `You will get one extra alert on ${fmtDateTime(next)}. The ${FREQ_LABEL[r.freq].toLowerCase()} reminder carries on as before.`);
    }
  });
  const onDelete = (r: Reminder) => Alert.alert('Delete reminder?', `Delete "${r.title}"?`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Delete', style: 'destructive', onPress: () => guard(async () => { await cancelReminder(r); await deleteReminder(r.id); reload(); }) },
  ]);

  // A repeating reminder shows the next time it will actually alert, not the
  // (soon past) date it was first set for.
  const now = Date.now();
  const active = rows.filter(r => r.status === 'active')
    .map(r => ({ r, next: nextOccurrence(r.freq, r.next_at, now) }))
    .sort((a, b) => a.next - b.next);
  const done = rows.filter(r => r.status === 'done');

  return (
    <View style={s.screen}>
      <FinHeader title="Reminders" right={
        <TouchableOpacity accessibilityLabel={showAdd ? "Close the new reminder form" : "Add a reminder"} onPress={() => setShowAdd(v => !v)} hitSlop={8}>
          <Ionicons name={showAdd ? 'close' : 'add-circle'} size={26} color={FIN.brandDeep} />
        </TouchableOpacity>
      } />
      <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {showAdd && (
          <Card style={{ marginBottom: 8 }}>
            <Label>Title</Label>
            <Field value={title} onChangeText={setTitle} placeholder="e.g. Ramesh — interest due" />
            <Label>Repeat</Label>
            <Segment<ReminderFreq>
              options={[{ k: 'once', label: 'Once' }, { k: 'daily', label: 'Daily' }, { k: 'weekly', label: 'Weekly' }, { k: 'monthly', label: 'Monthly' }]}
              value={freq} onChange={setFreq} small
            />
            <Label>When</Label>
            <TouchableOpacity style={s.whenBtn} onPress={pickWhen}>
              <Ionicons name="time-outline" size={18} color={FIN.brandDeep} />
              <Text style={s.whenTxt}>{fmtDateTime(when)}</Text>
            </TouchableOpacity>
            {/* A repeat follows the weekday / day of month and time picked above, starting with its next match. */}
            {freq !== 'once' && <Text style={s.sub}>First alert: {fmtDateTime(nextOccurrence(freq, when, now))}</Text>}
            <View style={{ marginTop: 14 }}><Btn label="Add Reminder" icon="notifications" onPress={onAdd} wide /></View>
          </Card>
        )}

        {status === 'loading' && <LoadingState label="Loading reminders" />}
        {status === 'error' && (
          <ErrorState title="Could not load reminders" sub="Your reminders could not be read. Nothing has been lost." onRetry={reload} />
        )}
        {status === 'ready' && active.length === 0 && done.length === 0 && !showAdd && (
          <EmptyState icon="notifications-outline" title="No reminders" sub="Add reminders for interest dues, collections and auctions." />
        )}

        {active.length > 0 && <Text style={s.section}>Active</Text>}
        {active.map(({ r, next }) => (
          <View key={r.id} style={[s.card, s.activeCard]}>
            <View style={s.reminderHeading}>
              <View style={s.dot} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={s.title} numberOfLines={2}>{r.title}</Text>
                <Text style={s.sub}>{fmtDateTime(next)}</Text>
              </View>
            </View>
            <View style={s.actions}>
              <Pill label={FREQ_LABEL[r.freq]} fg={FIN.brandDeep} bg={FIN.brandSoft} />
              <View style={{ flex: 1 }} />
              <TouchableOpacity accessibilityRole="button" accessibilityLabel={`Snooze ${r.title} for a day`} onPress={() => onSnooze(r)} style={s.iconBtn}><Ionicons name="alarm-outline" size={18} color={FIN.warn} /></TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" accessibilityLabel={`Mark ${r.title} done`} onPress={() => onDone(r)} style={s.iconBtn}><Ionicons name="checkmark-done" size={18} color={FIN.good} /></TouchableOpacity>
              <TouchableOpacity accessibilityRole="button" accessibilityLabel={`Delete ${r.title}`} onPress={() => onDelete(r)} style={s.iconBtn}><Ionicons name="trash-outline" size={17} color={FIN.faint} /></TouchableOpacity>
            </View>
          </View>
        ))}

        {done.length > 0 && <Text style={s.section}>Completed</Text>}
        {done.map(r => (
          <View key={r.id} style={s.card}>
            <Ionicons name="checkmark-circle" size={18} color={FIN.good} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[s.title, { textDecorationLine: 'line-through' }]} numberOfLines={1}>{r.title}</Text>
              <Text style={s.sub}>{r.freq === 'once' ? fmtDateTime(r.next_at) : FREQ_LABEL[r.freq]}</Text>
            </View>
            <TouchableOpacity accessibilityRole="button" accessibilityLabel={`Delete ${r.title}`} onPress={() => onDelete(r)} style={s.iconBtn}><Ionicons name="trash-outline" size={17} color={FIN.faint} /></TouchableOpacity>
          </View>
        ))}
        <View style={{ height: 30 }} />
      </ScrollView>
      {picker.element}
    </View>
  );
}

const makeStyles = (FIN: FinancePalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, alignSelf: 'center', width: '100%', maxWidth: FIN.contentMax },
  section: { color: FIN.text, fontSize: 14, fontWeight: '800', marginTop: 16, marginBottom: 10 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginBottom: 9, borderWidth: 1, borderColor: FIN.glassEdge, shadowColor: '#101828', shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 2 },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: FIN.good },
  title: { color: FIN.text, fontSize: 14.5, fontWeight: '700' },
  sub: { color: FIN.sub, fontSize: 12, marginTop: 2 },
  activeCard: { flexDirection: 'column', alignItems: 'stretch' },
  reminderHeading: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', gap: 4, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: FIN.border, paddingTop: 8 },
  iconBtn: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: FIN.cardStrong, borderRadius: 12 },
  whenBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: FIN.brandSoft, borderRadius: 10, paddingVertical: 12, paddingHorizontal: 14, borderWidth: 1, borderColor: FIN.brand },
  whenTxt: { color: FIN.brandDeep, fontSize: 14, fontWeight: '700' },
});
