// app/finance/ledger/update.tsx — Manual amount update (no gateway).
// User enters what they received; remaining auto-computes but stays editable.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useFinanceTheme } from '../../../components/finance/useFinanceTheme';
import { KeyboardSafe } from '../../../components/ui';
import { View, Text, ScrollView, StyleSheet, Alert, Platform } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { type FinancePalette } from '../../../constants/financeTheme';
import { FinHeader, Label, Field, Btn, Card, RowLine, EmptyState, LoadingState, ErrorState } from '../../../components/finance/ui';
import { useLoadStatus } from '../../../components/finance/useLoad';
import { formatINR, fmtDateTime, num } from '../../../utils/financeFormat';
import { getLedger, addLedgerUpdate, type LedgerEntry } from '../../../db/ledger';
import { round2 } from '../../../utils/interest';
import { friendlyError } from '../../../lib/friendlyError';

export default function UpdateAmount() {
  const FIN = useFinanceTheme();
  const s = React.useMemo(() => makeStyles(FIN), [FIN]);
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const [e, setE] = useState<LedgerEntry | null>(null);
  const [received, setReceived] = useState('');
  const [remaining, setRemaining] = useState('');
  const [note, setNote] = useState('');
  const [touchedRemaining, setTouchedRemaining] = useState(false);

  const saved = useRef(false);
  const { status, begin, done, fail } = useLoadStatus();

  const load = useCallback(() => {
    if (!id) { done(); return; }
    begin();
    getLedger(id).then(row => { setE(row); done(); }).catch(fail);
  }, [id, begin, done, fail]);
  useEffect(load, [load]);

  // auto-fill remaining = current remaining − received (until the user edits it)
  useEffect(() => {
    if (!e || touchedRemaining) return;
    const r = num(received);
    const next = Number.isFinite(r) ? Math.max(0, round2(e.remaining - r)) : e.remaining;
    setRemaining(String(next));
  }, [received, e, touchedRemaining]);

  if (!e) return (
    <View style={s.screen}>
      <FinHeader title="Update Amount" />
      {status === 'loading' ? <LoadingState label="Loading this ledger" />
        : status === 'error' ? <ErrorState title="Could not load this ledger" sub="It could not be read. Nothing has been lost." onRetry={load} />
        : <EmptyState icon="document-outline" title="Ledger not found" sub="It may have been deleted." />}
    </View>
  );

  const onSave = async () => {
    if (saved.current) return;   // the screen is closing: a late tap must not record the payment again
    const rec = num(received), rem = num(remaining);
    if (!(rec > 0)) return Alert.alert('Received', 'Enter the amount received (greater than 0).');
    // An emptied field reads as 0, which would mark the loan as fully repaid.
    if (!remaining.trim() || !(rem >= 0)) return Alert.alert('Remaining', 'Enter the amount still remaining (0 if it is fully repaid).');
    try {
      await addLedgerUpdate(e.id, rec, rem, note.trim() || null);
      saved.current = true;
      router.back();
    } catch (err) { Alert.alert('Could not save', friendlyError(err, 'Could not save this update. Please try again.')); }
  };

  return (
    <View style={s.screen}>
      <FinHeader title="Update Amount" />
      <KeyboardSafe style={{ flex: 1 }} >
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Card>
            <Text numberOfLines={1} style={s.who}>{e.name}</Text>
            <RowLine k="Principal" v={formatINR(e.principal)} />
            <RowLine k="Current remaining" v={formatINR(e.remaining)} bold tone={e.remaining > 0 ? 'warn' : 'good'} />
            <RowLine k="Last updated" v={fmtDateTime(e.last_updated)} />
          </Card>

          <Label>Amount Received Now</Label>
          <Field value={received} onChangeText={setReceived} placeholder="₹ 0" keyboardType="numeric" />

          <Label hint="(auto — edit if needed)">New Remaining Amount</Label>
          <Field value={remaining} onChangeText={(t) => { setTouchedRemaining(true); setRemaining(t); }} placeholder="₹ 0" keyboardType="numeric" />

          <Label hint="(optional)">Notes</Label>
          <Field value={note} onChangeText={setNote} placeholder="e.g. paid via UPI" multiline />

          <Text style={s.hint}>This update is timestamped and added to the ledger timeline automatically.</Text>

          <View style={{ marginTop: 18 }}>
            <Btn label="Save Update" icon="checkmark" onPress={onSave} wide />
          </View>
          <View style={{ height: 30 }} />
        </ScrollView>
      </KeyboardSafe>
    </View>
  );
}

const makeStyles = (FIN: FinancePalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, paddingBottom: 40, alignSelf: 'center', width: '100%', maxWidth: FIN.contentMax },
  who: { color: FIN.text, fontSize: 16, fontWeight: '800', marginBottom: 6 },
  hint: { color: FIN.faint, fontSize: 12, marginTop: 12, lineHeight: 17 },
});
