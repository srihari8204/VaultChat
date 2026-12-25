// app/finance/interest.tsx — Interest Calculator (simple/compound, %/₹, by
// dates or duration). Saves to on-device history; result exports to PDF.

import React, { useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import { FinHeader, Label, Field, Segment, Radio, Btn, DateField, HeroCard, Card, RowLine, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { useMe } from '../../components/finance/useMe';
import { fmtDate, num } from '../../utils/financeFormat';
import { round2, formatINR, type InterestType } from '../../utils/interest';
import { periodRateToAnnualPct, type LedgerPeriod } from '../../utils/finance';
import { daysBetween, interestFor } from '../../components/finance/calc';
import { insertInterest } from '../../db/interestHistory';
import { sharePdf, pdfDocument, kvTable } from '../../utils/financeIO';
import { useDatePicker } from '../../components/ui/DatePicker';
import { friendlyError } from '../../lib/friendlyError';

import KeyboardAvoid from '../../components/ui/KeyboardAvoid';
export default function InterestCalc() {
  const me = useMe();
  const { FIN, s } = useFinStyles(makeStyles);
  const [type, setType] = useState<InterestType>('simple');
  const [principal, setPrincipal] = useState('');
  const [rateMode, setRateMode] = useState<'percent' | 'rupees'>('percent');
  const [rate, setRate] = useState('');
  const [period, setPeriod] = useState<LedgerPeriod>('monthly');
  const [timeMode, setTimeMode] = useState<'dates' | 'duration'>('dates');
  const [from, setFrom] = useState<number | null>(null);
  const [to, setTo] = useState<number>(Date.now());
  const [durY, setDurY] = useState(''); const [durM, setDurM] = useState(''); const [durD, setDurD] = useState('');
  // The result keeps the inputs it was worked out from, so the figures and the
  // PDF still belong together after a field is edited without recalculating.
  const [res, setRes] = useState<{ interest: number; total: number; years: number; days: number | null; type: InterestType; principal: number; rate: string } | null>(null);
  const picker = useDatePicker();
  const lastSaved = useRef('');
  const sharing = useRef(false);

  const pick = (which: 'from' | 'to') => {
    picker.open({
      value: which === 'from' ? (from ?? Date.now()) : to, mode: 'date',
      title: which === 'from' ? 'From Date' : 'To Date',
      onPick: (d) => { if (which === 'from') setFrom(d.getTime()); else setTo(d.getTime()); },
    });
  };

  const onCalc = async () => {
    const P = num(principal), R = num(rate);
    if (!(P > 0)) return Alert.alert('Principal', 'Enter a principal greater than 0.');
    if (!(R > 0)) return Alert.alert('Rate', 'Enter a rate greater than 0.');
    let years: number;
    let days: number | null = null;
    if (timeMode === 'dates') {
      if (!from) return Alert.alert('From date', 'Pick a start date.');
      // whole days on a 365-day year, the same count the Ledger Book uses
      days = daysBetween(from, to);
      if (!(days > 0)) return Alert.alert('Dates', 'End date must be after start date.');
      years = days / 365;
    } else {
      years = (num(durY) || 0) + (num(durM) || 0) / 12 + (num(durD) || 0) / 365;
      if (!(years > 0)) return Alert.alert('Duration', 'Enter a duration greater than 0.');
    }
    const annual = periodRateToAnnualPct(R, rateMode, period);
    const r = interestFor(type, P, annual, years);
    const out = { interest: round2(r.interest), total: round2(r.total), years, days, type, principal: P, rate: `${R}${rateMode === 'rupees' ? '₹ per ₹100' : '%'} ${period}` };
    setRes(out);
    // A double-tap (or Calculate again on the same inputs) must not add a second history row.
    const sig = [type, P, R, rateMode, period, years].join('|');
    if (me && sig !== lastSaved.current) {
      lastSaved.current = sig;
      try {
        await insertInterest({ user_id: me.id, user_name: me.name, type, principal: P, rate: R, time_years: round2(years), frequency: type === 'compound' ? 1 : null, interest: out.interest, total_amount: out.total });
      } catch { lastSaved.current = ''; }
    }
  };

  const onClear = () => { setPrincipal(''); setRate(''); setFrom(null); setTo(Date.now()); setDurY(''); setDurM(''); setDurD(''); setRes(null); };

  const duration = res ? (res.days != null ? `${res.days} day${res.days === 1 ? '' : 's'} (${res.years.toFixed(2)} years)` : `${res.years.toFixed(2)} years`) : '';

  const onShare = async () => {
    if (!res || sharing.current) return;   // a second tap would open a second share sheet
    sharing.current = true;
    const html = pdfDocument('Interest Calculation', kvTable([
      { k: 'Interest type', v: res.type === 'simple' ? 'Simple' : 'Compound (yearly)' },
      { k: 'Principal', v: formatINR(res.principal) },
      { k: 'Rate', v: res.rate },
      { k: 'Duration', v: duration },
      { k: 'Interest', v: formatINR(res.interest) },
      { k: 'Total payable', v: formatINR(res.total), tot: true },
    ]));
    try { await sharePdf(html, 'interest'); }
    catch (e) { Alert.alert('Share failed', friendlyError(e, "Couldn't create the PDF. Please try again.")); }
    finally { sharing.current = false; }
  };

  const monthly = res ? round2(res.interest / (res.years * 12 || 1)) : 0;
  const daily = res ? round2(res.interest / (res.years * 365 || 1)) : 0;

  return (
    <View style={s.screen}>
      <FinHeader title="Interest Calculator" />
      <KeyboardAvoid style={{ flex: 1 }}>
        <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <Label>Interest Type</Label>
          <View style={s.radioRow}>
            <Radio label="Simple" active={type === 'simple'} onPress={() => setType('simple')} />
            <Radio label="Compound (yearly)" active={type === 'compound'} onPress={() => setType('compound')} />
          </View>

          <Label>Principal Amount</Label>
          <Field value={principal} onChangeText={setPrincipal} placeholder="₹ 0" keyboardType="numeric" />

          <Label>Rate Type</Label>
          <Segment<'percent' | 'rupees'> options={[{ k: 'percent', label: '% (percentage)' }, { k: 'rupees', label: '₹ per ₹100' }]} value={rateMode} onChange={setRateMode} />

          <Label>{rateMode === 'rupees' ? 'Interest Rate (₹ per ₹100)' : 'Interest Rate (%)'}</Label>
          <Field value={rate} onChangeText={setRate} placeholder="Enter rate" keyboardType="numeric" />

          <Label>Interest Period</Label>
          <Segment<LedgerPeriod> options={[{ k: 'daily', label: 'Daily' }, { k: 'weekly', label: 'Weekly' }, { k: 'monthly', label: 'Monthly' }, { k: 'yearly', label: 'Yearly' }]} value={period} onChange={setPeriod} small />

          <View style={[s.radioRow, { marginTop: 16 }]}>
            <Radio label="Dates" active={timeMode === 'dates'} onPress={() => setTimeMode('dates')} />
            <Radio label="Duration" active={timeMode === 'duration'} onPress={() => setTimeMode('duration')} />
          </View>

          {timeMode === 'dates' ? (
            <>
              <Label>From Date</Label>
              <DateField value={from ? fmtDate(from) : ''} onPress={() => pick('from')} />
              <Label>To Date</Label>
              <DateField value={fmtDate(to)} onPress={() => pick('to')} />
            </>
          ) : (
            <>
              <Label>Duration</Label>
              <View style={s.durRow}>
                <Field style={{ flex: 1 }} value={durY} onChangeText={setDurY} placeholder="Years" keyboardType="numeric" />
                <Field style={{ flex: 1 }} value={durM} onChangeText={setDurM} placeholder="Months" keyboardType="numeric" />
                <Field style={{ flex: 1 }} value={durD} onChangeText={setDurD} placeholder="Days" keyboardType="numeric" />
              </View>
            </>
          )}

          <View style={s.btnRow}>
            <Btn label="Clear" kind="ghost" onPress={onClear} wide />
            <Btn label="Calculate" icon="calculator" onPress={onCalc} wide />
          </View>

          {res && (
            <>
              <HeroCard colors={[FIN.good, '#0f7a38']}>
                <Text style={s.heroLabel}>TOTAL (P + I)</Text>
                <Text style={s.heroVal}>{formatINR(res.total)}</Text>
              </HeroCard>
              <Card style={{ marginTop: 12 }}>
                <RowLine k="Interest" v={formatINR(res.interest)} bold />
                <RowLine k="Monthly interest" v={formatINR(monthly)} />
                <RowLine k="Daily interest" v={formatINR(daily)} />
                <RowLine k="Duration" v={duration} />
              </Card>
              <View style={s.btnRow}>
                <Btn label="Share PDF" kind="ghost" icon="share-outline" onPress={onShare} wide />
              </View>
            </>
          )}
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
  radioRow: { flexDirection: 'row', gap: 28, marginTop: 4 },
  durRow: { flexDirection: 'row', gap: 8 },
  btnRow: { flexDirection: 'row', gap: 12, marginTop: 20 },
  heroLabel: { color: 'rgba(255,255,255,0.85)', fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  heroVal: { color: '#fff', fontSize: 28, fontWeight: '800', marginTop: 6 },
});
