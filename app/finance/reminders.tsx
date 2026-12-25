// app/finance/reminders.tsx — finance reminders (local notifications).
// Opened standalone, or from a ledger with ?refType&refId&title to prefill.

import React, { useCallback, useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useFocusEffect } from 'expo-router';
import { FinHeader, Label, Field, Segment, Btn, Pill, EmptyState, Card, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { LoadError } from '../../components/ui/LoadError';
import { useMe } from '../../components/finance/useMe';
import { fmtDateTime } from '../../utils/financeFormat';
import {
  insertReminder, listReminders, setReminderStatus, snoozeReminder, setReminderNotif, deleteReminder,
  type Reminder, type ReminderFreq,
} from '../../db/reminders';
import { scheduleReminder, scheduleAt, cancel, snoozeNotifId, rearmReminders } from '../../components/finance/notify';
import { nextOccurrence } from '../../components/finance/calc';
import { useDatePicker } from '../../components/ui/DatePicker';
import { friendlyError } from '../../lib/friendlyError';

const FREQ_LABEL: Record<ReminderFreq, string> = { once: 'Once', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly', yearly: 'Yearly' };

export default function Reminders() {
  const params = useLocalSearchParams<{ refType?: string; refId?: string; title?: string }>();
  const { FIN, s } = useFinStyles(makeStyles);
  const me = useMe();
  const [rows, setRows] = useState<Reminder[]>([]);
  const [err, setErr] = useState<unknown>(null);
  const [showAdd, setShowAdd] = useState(!!params.title);
  const [title, setTitle] = useState(params.title ?? '');
  const [freq, setFreq] = useState<ReminderFreq>('monthly');
  const [when, setWhen] = useState<number>(Date.now() + 86400000);

  const reload = useCallback(() => {
    if (!me) return;
    (async () => {
      let all: Reminder[];
      try { all = await listReminders(me.id); } catch (e) { setErr(e); return; }
      setRows(all); setErr(null);
      // Alerts cancelled at sign-out (or never scheduled) are put back; see notify.ts.
      if (await rearmReminders(all, setReminderNotif)) listReminders(me.id).then(setRows).catch(() => {});
    })();
  }, [me]);
  useFocusEffect(reload);

  const picker = useDatePicker();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  // One change at a time: a double-tap must not add, snooze or delete twice.
  const guard = async (fn: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true);
    try { await fn(); }
    catch (e) { Alert.alert('Reminders', friendlyError(e, "Couldn't update your reminders. Please try again.")); }
    finally { lock.current = false; setBusy(false); }
  };

  const pickWhen = () => picker.open({ value: when, mode: 'datetime', title: 'Remind at', onPick: (d) => setWhen(d.getTime()) });

  const onAdd = () => guard(async () => {
    if (!me) return;
    if (!title.trim()) return Alert.alert('Title', 'Enter a reminder title.');
    if (freq === 'once' && when <= Date.now()) return Alert.alert('When', 'Pick a time in the future.');
    // The 29th–31st do not exist in every month, and the phone then skips or
    // shifts the alert, differently on Android and iOS.
    if (freq === 'monthly' && new Date(when).getDate() > 28) {
      return Alert.alert('Monthly reminder', 'Pick a day from the 1st to the 28th, so the reminder can repeat every month.');
    }
    const notifId = await scheduleReminder(title.trim(), freq, when);
    try {
      await insertReminder({
        user_id: me.id,
        ref_type: params.refType === 'ledger' || params.refType === 'chitti' ? params.refType : null,
        ref_id: params.refId ?? null,
        title: title.trim(), freq, next_at: when, notif_id: notifId,
      });
    } catch (e) { await cancel(notifId); throw e; }
    setShowAdd(false); setTitle(''); reload();
    if (!notifId) Alert.alert('No alert scheduled', 'The reminder was saved, but VaultChat could not schedule its notification. Allow notifications for VaultChat in your phone settings; the alert is then set up the next time you open Vault Finance.');
  });

  const onDone = (r: Reminder) => guard(async () => {
    await cancel(r.notif_id); await cancel(snoozeNotifId(r.id));
    await setReminderStatus(r.id, 'done'); reload();
  });
  const onSnooze = (r: Reminder) => guard(async () => {
    const next = Date.now() + 86400000;
    // Snoozing again replaces the earlier snooze (same identifier) instead of stacking alerts.
    const snoozeId = await scheduleAt(r.title, next, snoozeNotifId(r.id));
    if (!snoozeId) return Alert.alert('Could not snooze', 'VaultChat could not schedule the notification. Check that notifications are allowed.');
    if (r.freq === 'once') {
      // A one-off simply moves to the new time.
      if (r.notif_id !== snoozeId) await cancel(r.notif_id);
      await snoozeReminder(r.id, next, snoozeId);
      reload();
    } else {
      // A repeating reminder keeps its own schedule — and the time it repeats
      // at, which is read from next_at — so the snooze is one extra alert.
      Alert.alert('Snoozed', `You'll get one extra alert on ${fmtDateTime(next)}. The ${FREQ_LABEL[r.freq].toLowerCase()} reminder carries on as before.`);
    }
  });
  const onDelete = (r: Reminder) => Alert.alert('Delete reminder?', `Delete "${r.title}"?`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Delete', style: 'destructive', onPress: () => guard(async () => {
      await cancel(r.notif_id); await cancel(snoozeNotifId(r.id));
      await deleteReminder(r.id); reload();
    }) },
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
        <TouchableOpacity onPress={() => setShowAdd(v => !v)} hitSlop={8} accessibilityRole="button" accessibilityLabel={showAdd ? 'Close' : 'Add reminder'}>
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
            {freq !== 'once' && <Text style={s.whenHint}>First alert: {fmtDateTime(nextOccurrence(freq, when, now))}</Text>}
            <View style={{ marginTop: 14 }}><Btn label="Add Reminder" icon="notifications" onPress={onAdd} wide disabled={busy} /></View>
          </Card>
        )}

        {!!err && <LoadError error={err} fallback="Couldn't load your reminders." onRetry={reload} />}

        {!err && active.length === 0 && done.length === 0 && !showAdd && (
          <EmptyState icon="notifications-outline" title="No reminders" sub="Add reminders for interest dues, collections and auctions." />
        )}

        {active.length > 0 && <Text style={s.section}>Active</Text>}
        {active.map(({ r, next }) => (
          <View key={r.id} style={s.card}>
            <View style={s.dot} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={s.title} numberOfLines={1}>{r.title}</Text>
              <Text style={s.sub}>{fmtDateTime(next)}</Text>
            </View>
            <Pill label={FREQ_LABEL[r.freq]} fg={FIN.brandDeep} bg={FIN.brandSoft} />
            <TouchableOpacity onPress={() => onSnooze(r)} hitSlop={6} style={s.iconBtn} accessibilityRole="button" accessibilityLabel="Snooze for a day"><Ionicons name="alarm-outline" size={18} color={FIN.warn} /></TouchableOpacity>
            <TouchableOpacity onPress={() => onDone(r)} hitSlop={6} style={s.iconBtn} accessibilityRole="button" accessibilityLabel="Mark done"><Ionicons name="checkmark-done" size={18} color={FIN.good} /></TouchableOpacity>
            <TouchableOpacity onPress={() => onDelete(r)} hitSlop={6} style={s.iconBtn} accessibilityRole="button" accessibilityLabel="Delete"><Ionicons name="trash-outline" size={17} color={FIN.faint} /></TouchableOpacity>
          </View>
        ))}

        {done.length > 0 && <Text style={s.section}>Completed</Text>}
        {done.map(r => (
          <View key={r.id} style={[s.card, { opacity: 0.6 }]}>
            <Ionicons name="checkmark-circle" size={18} color={FIN.good} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={[s.title, { textDecorationLine: 'line-through' }]} numberOfLines={1}>{r.title}</Text>
              <Text style={s.sub}>{r.freq === 'once' ? fmtDateTime(r.next_at) : FREQ_LABEL[r.freq]}</Text>
            </View>
            <TouchableOpacity onPress={() => onDelete(r)} hitSlop={6} style={s.iconBtn} accessibilityRole="button" accessibilityLabel="Delete"><Ionicons name="trash-outline" size={17} color={FIN.faint} /></TouchableOpacity>
          </View>
        ))}
        <View style={{ height: 30 }} />
      </ScrollView>
      {picker.element}
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  section: { color: FIN.text, fontSize: 14, fontWeight: '800', marginTop: 16, marginBottom: 10 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginBottom: 9, borderWidth: 1, borderColor: FIN.border },
  dot: { width: 9, height: 9, borderRadius: 5, backgroundColor: FIN.good },
  title: { color: FIN.text, fontSize: 14.5, fontWeight: '700' },
  sub: { color: FIN.sub, fontSize: 12, marginTop: 2 },
  iconBtn: { padding: 3 },
  whenBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: FIN.brandSoft, borderRadius: 10, paddingVertical: 12, paddingHorizontal: 14, borderWidth: 1, borderColor: FIN.brand },
  whenTxt: { color: FIN.brandDeep, fontSize: 14, fontWeight: '700' },
  whenHint: { color: FIN.sub, fontSize: 12, marginTop: 8 },
});
