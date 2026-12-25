// app/finance/ledger/edit.tsx — edit an existing ledger's terms (not balance).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, ScrollView, StyleSheet, Alert } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { FinHeader, Label, Field, Segment, Btn, DateField, EmptyState, EndSpace, useFinStyles, type FinPalette } from '../../../components/finance/ui';
import { LoadError } from '../../../components/ui/LoadError';
import { fmtDate, num } from '../../../utils/financeFormat';
import { getLedger, updateLedgerDetails, type LedgerEntry } from '../../../db/ledger';
import { startOfDay } from '../../../components/finance/calc';
import type { LedgerPeriod } from '../../../utils/finance';
import { useDatePicker } from '../../../components/ui/DatePicker';
import { friendlyError } from '../../../lib/friendlyError';

import KeyboardAvoid from '../../../components/ui/KeyboardAvoid';
export default function EditLedger() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { s } = useFinStyles(makeStyles);
  const [e, setE] = useState<LedgerEntry | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');

  const [name, setName] = useState('');
  const [mobile, setMobile] = useState('');
  const [itype, setItype] = useState<'simple' | 'compound'>('simple');
  const [principal, setPrincipal] = useState('');
  const [rateMode, setRateMode] = useState<'percent' | 'rupees'>('percent');
  const [rate, setRate] = useState('');
  const [period, setPeriod] = useState<LedgerPeriod>('monthly');
  const [start, setStart] = useState<number>(Date.now());
  const [end, setEnd] = useState<number | null>(null);
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const picker = useDatePicker();

  const fetchLedger = useCallback(() => {
    if (!id) { setLoad('missing'); return; }
    getLedger(id).then(row => { setE(row); setLoad(row ? 'ready' : 'missing'); }).catch(() => setLoad('failed'));
  }, [id]);
  useEffect(fetchLedger, [fetchLedger]);

  useEffect(() => {
    if (!e) return;
    setName(e.name); setMobile(e.mobile ?? ''); setItype(e.interest_type);
    setPrincipal(String(e.principal)); setRateMode(e.rate_mode); setRate(String(e.rate));
    setPeriod(e.period); setStart(e.start_date); setEnd(e.end_date); setNotes(e.notes ?? '');
  }, [e]);

  const pickDate = (which: 'start' | 'end') => {
    if (which === 'start') picker.open({ value: start, mode: 'date', title: 'Start Date', onPick: (d) => setStart(d.getTime()) });
    else picker.open({ value: end ?? Date.now(), mode: 'date', title: 'End Date', onPick: (d) => setEnd(d.getTime()), onClear: () => setEnd(null) });
  };

  const onSave = async () => {
    if (!e || saving.current) return;
    if (!name.trim()) return Alert.alert('Name', 'Enter a name.');
    const P = num(principal), R = num(rate);
    if (!(P > 0)) return Alert.alert('Principal', 'Enter a principal greater than 0.');
    if (!(R > 0)) return Alert.alert('Rate', 'Enter a rate greater than 0.');
    if (end != null && startOfDay(end) < startOfDay(start)) return Alert.alert('End date', 'The end date cannot be before the start date.');
    saving.current = true; setBusy(true);
    try {
      await updateLedgerDetails(e.id, {
        name: name.trim(), mobile: mobile.trim() || null, interest_type: itype, principal: P,
        rate: R, rate_mode: rateMode, period, start_date: start, end_date: end, notes: notes.trim() || null,
      });
      router.back();   // stays locked: the screen is closing, a late tap must not save again
    } catch (err) {
      saving.current = false; setBusy(false);
      Alert.alert('Could not save', friendlyError(err, "Couldn't save your changes. Please try again."));
    }
  };

  if (!e) return (
    <View style={s.screen}>
      <FinHeader title="Edit Ledger" />
      {load === 'missing' && <EmptyState icon="document-outline" title="Ledger not found" sub="It may have been deleted." />}
      {load === 'failed' && <LoadError fallback="Couldn't load this ledger." onRetry={fetchLedger} />}
    </View>
  );

  return (
    <View style={s.screen}>
      <FinHeader title="Edit Ledger" />
      <KeyboardAvoid style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Label>Name</Label>
          <Field value={name} onChangeText={setName} placeholder="Enter name" />
          <Label hint="(optional)">Mobile Number</Label>
          <Field value={mobile} onChangeText={setMobile} placeholder="Enter mobile number" keyboardType="phone-pad" />
          <Label>Principal Amount</Label>
          <Field value={principal} onChangeText={setPrincipal} placeholder="₹ 0" keyboardType="numeric" />
          <Label>Interest Type</Label>
          <Segment<'simple' | 'compound'> options={[{ k: 'simple', label: 'Simple' }, { k: 'compound', label: 'Compound (yearly)' }]} value={itype} onChange={setItype} />
          <Label>Rate Type</Label>
          <Segment<'percent' | 'rupees'> options={[{ k: 'percent', label: '% (percentage)' }, { k: 'rupees', label: '₹ per ₹100' }]} value={rateMode} onChange={setRateMode} />
          <Label>{rateMode === 'rupees' ? 'Interest Rate (₹ per ₹100)' : 'Interest Rate (%)'}</Label>
          <Field value={rate} onChangeText={setRate} placeholder="Enter rate" keyboardType="numeric" />
          <Label>Interest Period</Label>
          <Segment<LedgerPeriod> options={[{ k: 'daily', label: 'Daily' }, { k: 'weekly', label: 'Weekly' }, { k: 'monthly', label: 'Monthly' }, { k: 'yearly', label: 'Yearly' }]} value={period} onChange={setPeriod} small />
          <Label>Start Date</Label>
          <DateField value={fmtDate(start)} onPress={() => pickDate('start')} />
          <Label hint="(optional)">End Date</Label>
          <DateField value={end ? fmtDate(end) : ''} onPress={() => pickDate('end')} onClear={() => setEnd(null)} />
          <Label hint="(optional)">Notes</Label>
          <Field value={notes} onChangeText={setNotes} placeholder="Add a note" multiline />
          <View style={{ marginTop: 20 }}>
            <Btn label="Save Changes" icon="checkmark" onPress={onSave} wide disabled={busy} />
          </View>
          <EndSpace />
        </ScrollView>
      </KeyboardAvoid>
      {picker.element}
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, paddingBottom: 40 },
});
