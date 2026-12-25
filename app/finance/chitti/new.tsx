// app/finance/chitti/new.tsx — Create a Chitti Paata group.

import React, { useRef, useState } from 'react';
import { View, ScrollView, StyleSheet, Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { FinHeader, Label, Field, Btn, DateField, Segment, useFinStyles, type FinPalette } from '../../../components/finance/ui';
import { useMe } from '../../../components/finance/useMe';
import { fmtDate, num } from '../../../utils/financeFormat';
import { insertGroup, type ChittiStatus } from '../../../db/chitti';
import { useDatePicker } from '../../../components/ui/DatePicker';
import { friendlyError } from '../../../lib/friendlyError';

import KeyboardAvoid from '../../../components/ui/KeyboardAvoid';
export default function NewChitti() {
  const router = useRouter();
  const { s } = useFinStyles(makeStyles);
  const me = useMe();
  const [name, setName] = useState('');
  const [chitValue, setChitValue] = useState('');
  const [installment, setInstallment] = useState('');
  const [members, setMembers] = useState('');
  const [duration, setDuration] = useState('');
  const [foreman, setForeman] = useState('');
  const [start, setStart] = useState<number>(Date.now());
  const [status, setStatus] = useState<ChittiStatus>('active');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const picker = useDatePicker();

  const onSave = async () => {
    if (!me || saving.current) return;
    if (!name.trim()) return Alert.alert('Name', 'Enter a group name.');
    // members and months are whole numbers; the detail screen draws one chip per month
    const cv = num(chitValue), inst = num(installment), mem = Math.round(num(members)), dur = Math.round(num(duration));
    if (!(cv > 0)) return Alert.alert('Chit value', 'Enter a chit value greater than 0.');
    if (!(inst > 0)) return Alert.alert('Installment', 'Enter a monthly installment.');
    if (!(mem >= 1 && mem <= 1000)) return Alert.alert('Members', 'Enter the number of members (1 to 1000).');
    if (!(dur >= 1 && dur <= 600)) return Alert.alert('Duration', 'Enter the duration in months (1 to 600).');
    saving.current = true; setBusy(true);
    try {
      const g = await insertGroup({
        user_id: me.id, name: name.trim(), chit_value: cv, installment: inst,
        members: mem, duration: dur, start_date: start,
        foreman: foreman.trim() || null, status,
      });
      // stays locked: the screen is being replaced, a late tap must not create a second group
      router.replace({ pathname: '/finance/chitti/[id]', params: { id: g.id } });
    } catch (e) {
      saving.current = false; setBusy(false);
      Alert.alert('Could not save', friendlyError(e, "Couldn't create this group. Please try again."));
    }
  };

  return (
    <View style={s.screen}>
      <FinHeader title="New Chitti Group" />
      <KeyboardAvoid style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Label>Group Name</Label>
          <Field value={name} onChangeText={setName} placeholder="e.g. Sundar Group" />

          <Label>Chit Value</Label>
          <Field value={chitValue} onChangeText={setChitValue} placeholder="₹ 0" keyboardType="numeric" />

          <Label>Monthly Installment</Label>
          <Field value={installment} onChangeText={setInstallment} placeholder="₹ 0" keyboardType="numeric" />

          <View style={s.row}>
            <View style={{ flex: 1 }}>
              <Label>Members</Label>
              <Field value={members} onChangeText={setMembers} placeholder="e.g. 20" keyboardType="numeric" />
            </View>
            <View style={{ flex: 1 }}>
              <Label>Duration (months)</Label>
              <Field value={duration} onChangeText={setDuration} placeholder="e.g. 20" keyboardType="numeric" />
            </View>
          </View>

          <Label hint="(optional)">Foreman</Label>
          <Field value={foreman} onChangeText={setForeman} placeholder="Organizer name" />

          <Label>Start Date</Label>
          <DateField value={fmtDate(start)} onPress={() => picker.open({ value: start, mode: 'date', title: 'Start Date', onPick: (d) => setStart(d.getTime()) })} />

          <Label>Status</Label>
          <Segment<ChittiStatus> options={[{ k: 'active', label: 'Active' }, { k: 'draft', label: 'Draft' }, { k: 'closed', label: 'Closed' }]} value={status} onChange={setStatus} small />

          <View style={{ marginTop: 20 }}>
            <Btn label="Create Group" icon="checkmark" onPress={onSave} wide disabled={busy} />
          </View>
          <View style={{ height: 30 }} />
        </ScrollView>
      </KeyboardAvoid>
      {picker.element}
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, paddingBottom: 40 },
  row: { flexDirection: 'row', gap: 12 },
});
