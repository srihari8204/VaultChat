// app/finance/chitti/new.tsx — Create a Lucky Draw group.

import React, { useRef, useState } from 'react';
import { useFinanceTheme } from '../../../components/finance/useFinanceTheme';
import { KeyboardSafe } from '../../../components/ui';
import { View, ScrollView, StyleSheet, Alert, Platform } from 'react-native';
import { useRouter } from 'expo-router';
import { type FinancePalette } from '../../../constants/financeTheme';
import { FinHeader, Label, Field, Btn, DateField, Segment } from '../../../components/finance/ui';
import { useMe } from '../../../components/finance/useMe';
import { fmtDate, num } from '../../../utils/financeFormat';
import { insertGroup, type ChittiStatus } from '../../../db/chitti';
import { useDatePicker } from '../../../components/ui/DatePicker';
import { friendlyError } from '../../../lib/friendlyError';

export default function NewChitti() {
  const FIN = useFinanceTheme();
  const s = React.useMemo(() => makeStyles(FIN), [FIN]);
  const router = useRouter();
  const me = useMe();
  const [name, setName] = useState('');
  const [chitValue, setChitValue] = useState('');
  const [installment, setInstallment] = useState('');
  const [members, setMembers] = useState('');
  const [duration, setDuration] = useState('');
  const [foreman, setForeman] = useState('');
  const [start, setStart] = useState<number>(Date.now());
  const [status, setStatus] = useState<ChittiStatus>('active');
  const saved = useRef(false);
  const picker = useDatePicker();

  const onSave = async () => {
    if (!me || saved.current) return;   // saved: the screen is closing, a late tap must not add it again
    if (!name.trim()) return Alert.alert('Name', 'Enter a group name.');
    const cv = num(chitValue), inst = num(installment), mem = num(members), dur = num(duration);
    if (!(cv > 0)) return Alert.alert('Chit value', 'Enter a chit value greater than 0.');
    if (!(inst > 0)) return Alert.alert('Installment', 'Enter a monthly installment.');
    // From 1, not above 0: 0.4 rounds to no members at all. The upper bounds catch
    // a mistyped figure, which would draw one chip for every month of it.
    if (!(mem >= 1 && mem <= 1000)) return Alert.alert('Members', 'Enter the number of members, from 1 to 1,000.');
    if (!(dur >= 1 && dur <= 600)) return Alert.alert('Duration', 'Enter the duration in months, from 1 to 600.');
    try {
      const g = await insertGroup({
        user_id: me.id, name: name.trim(), chit_value: cv, installment: inst,
        members: Math.round(mem), duration: Math.round(dur), start_date: start,
        foreman: foreman.trim() || null, status,
      });
      saved.current = true;
      router.replace({ pathname: '/finance/chitti/[id]', params: { id: g.id } });
    } catch (e) { Alert.alert('Could not save', friendlyError(e, 'Could not save this group. Please try again.')); }
  };

  return (
    <View style={s.screen}>
      <FinHeader title="New Lucky Draw Group" />
      <KeyboardSafe style={{ flex: 1 }} >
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
            <Btn label="Create Group" icon="checkmark" onPress={onSave} wide />
          </View>
          <View style={{ height: 30 }} />
        </ScrollView>
      </KeyboardSafe>
      {picker.element}
    </View>
  );
}

const makeStyles = (FIN: FinancePalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, paddingBottom: 40, alignSelf: 'center', width: '100%', maxWidth: FIN.contentMax },
  row: { flexDirection: 'row', gap: 12 },
});
