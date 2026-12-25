// app/finance/ledger/update.tsx — Manual amount update (no gateway).
// User enters what they received; remaining auto-computes but stays editable.

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { FinHeader, Label, Field, Btn, Card, RowLine, EmptyState, useFinStyles, type FinPalette } from '../../../components/finance/ui';
import { LoadError } from '../../../components/ui/LoadError';
import { formatINR, fmtDateTime, num } from '../../../utils/financeFormat';
import { getLedger, addLedgerUpdate, type LedgerEntry } from '../../../db/ledger';
import { round2 } from '../../../utils/interest';
import { friendlyError } from '../../../lib/friendlyError';

import KeyboardAvoid from '../../../components/ui/KeyboardAvoid';
export default function UpdateAmount() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { s } = useFinStyles(makeStyles);
  const [e, setE] = useState<LedgerEntry | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  const [received, setReceived] = useState('');
  const [remaining, setRemaining] = useState('');
  const [note, setNote] = useState('');
  const [touchedRemaining, setTouchedRemaining] = useState(false);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);

  const fetchLedger = useCallback(() => {
    if (!id) { setLoad('missing'); return; }
    getLedger(id).then(row => { setE(row); setLoad(row ? 'ready' : 'missing'); }).catch(() => setLoad('failed'));
  }, [id]);
  useEffect(fetchLedger, [fetchLedger]);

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
      {load === 'missing' && <EmptyState icon="document-outline" title="Ledger not found" sub="It may have been deleted." />}
      {load === 'failed' && <LoadError fallback="Couldn't load this ledger." onRetry={fetchLedger} />}
    </View>
  );

  const lent = e.direction === 'lend';   // on a borrowed ledger the money goes out, not in

  const onSave = async () => {
    if (saving.current) return;
    const rec = num(received), rem = num(remaining);
    if (!(rec > 0)) return Alert.alert(lent ? 'Received' : 'Repaid', `Enter the amount ${lent ? 'received' : 'repaid'} (greater than 0).`);
    // An emptied field reads as 0, which would mark the loan as fully repaid.
    if (!remaining.trim() || !(rem >= 0)) return Alert.alert('Remaining', 'Enter the amount still remaining (0 if it is fully repaid).');
    saving.current = true; setBusy(true);
    try {
      await addLedgerUpdate(e.id, rec, rem, note.trim() || null);
      router.back();   // stays locked: the screen is closing, a late tap must not record it again
    } catch (err) {
      saving.current = false; setBusy(false);
      Alert.alert('Could not save', friendlyError(err, "Couldn't save this update. Please try again."));
    }
  };

  return (
    <View style={s.screen}>
      <FinHeader title="Update Amount" />
      <KeyboardAvoid style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Card>
            <Text style={s.who}>{e.name}</Text>
            <RowLine k="Principal" v={formatINR(e.principal)} />
            <RowLine k="Current remaining" v={formatINR(e.remaining)} bold tone={e.remaining > 0 ? 'warn' : 'good'} />
            <RowLine k="Last updated" v={fmtDateTime(e.last_updated)} />
          </Card>

          <Label>{lent ? 'Amount Received Now' : 'Amount Repaid Now'}</Label>
          <Field value={received} onChangeText={setReceived} placeholder="₹ 0" keyboardType="numeric" />

          <Label hint="(auto — edit if needed)">New Remaining Amount</Label>
          <Field value={remaining} onChangeText={(t) => { setTouchedRemaining(true); setRemaining(t); }} placeholder="₹ 0" keyboardType="numeric" />

          <Label hint="(optional)">Notes</Label>
          <Field value={note} onChangeText={setNote} placeholder="e.g. paid via UPI" multiline />

          <Text style={s.hint}>This update is timestamped and added to the ledger timeline automatically.</Text>

          <View style={{ marginTop: 18 }}>
            <Btn label="Save Update" icon="checkmark" onPress={onSave} wide disabled={busy} />
          </View>
          <View style={{ height: 30 }} />
        </ScrollView>
      </KeyboardAvoid>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, paddingBottom: 40 },
  who: { color: FIN.text, fontSize: 16, fontWeight: '800', marginBottom: 6 },
  hint: { color: FIN.faint, fontSize: 12, marginTop: 12, lineHeight: 17 },
});
