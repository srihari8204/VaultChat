// app/finance/reports.tsx — period reports with totals, breakdown and export.

import React, { useCallback, useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import { useFocusEffect } from 'expo-router';
import { FinHeader, Segment, StatTile, Card, RowLine, Btn, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { LoadError } from '../../components/ui/LoadError';
import { useMe } from '../../components/finance/useMe';
import { inrShort, fmtDate } from '../../utils/financeFormat';
import { formatINR } from '../../utils/interest';
import { listLedger, listLedgerUpdatesForUser } from '../../db/ledger';
import { listGroups } from '../../db/chitti';
import { ledgerStatus, periodRange, summarize, type LedgerSummary, type ReportPeriod as Period } from '../../components/finance/calc';
import { sharePdf, pdfDocument, kvTable, exportExcel } from '../../utils/financeIO';
import { friendlyError } from '../../lib/friendlyError';

interface Report extends LedgerSummary { chitti: number }
// what the figures cover, shown under them and printed in the PDF
const BASIS = 'A loan counts in the period it started in. Its interest runs to its end date or, with no end date, to today (to the day it was settled). Collections count in the period the payment was recorded. Chitti groups are not filtered by period.';
const ZERO: Report = { lent: 0, borrowed: 0, earned: 0, pending: 0, collections: 0, outstanding: 0, active: 0, overdue: 0, completed: 0, chitti: 0, ledgers: [] };

export default function Reports() {
  const me = useMe();
  const { s } = useFinStyles(makeStyles);
  const [period, setPeriod] = useState<Period>('month');
  const [r, setR] = useState<Report>(ZERO);
  const [err, setErr] = useState<unknown>(null);
  const loadSeq = useRef(0);
  const exporting = useRef(false);

  const reload = useCallback(() => {
    if (!me) return;
    // only the newest load may land: switching period quickly must not leave
    // an earlier period's totals under the new heading
    const seq = ++loadSeq.current;
    (async () => {
      const { from, to } = periodRange(period);
      const [all, groups, updates] = await Promise.all([listLedger(me.id), listGroups(me.id), listLedgerUpdatesForUser(me.id)]);
      if (seq !== loadSeq.current) return;
      setR({ ...summarize(all, updates, from, to), chitti: groups.filter(g => g.status === 'active').length });
      setErr(null);
    })().catch(e => { if (seq === loadSeq.current) setErr(e); });
  }, [me, period]);
  useFocusEffect(reload);

  const label = period === 'month' ? 'This Month' : period === 'year' ? 'This Year' : 'All Time';

  const rows = () => [
    { k: 'Total lent', v: formatINR(r.lent) },
    { k: 'Total borrowed', v: formatINR(r.borrowed) },
    { k: 'Interest earned (settled loans)', v: formatINR(r.earned) },
    { k: 'Interest pending (open loans)', v: formatINR(r.pending) },
    { k: 'Collections received', v: formatINR(r.collections) },
    { k: 'Still owed to you', v: formatINR(r.outstanding), tot: true },
    { k: 'Active loans', v: String(r.active) },
    { k: 'Overdue loans', v: String(r.overdue) },
    { k: 'Completed loans', v: String(r.completed) },
    { k: 'Active chitti groups (all)', v: String(r.chitti) },
  ];

  // One export at a time: a second tap would open a second share sheet.
  const exportOnce = async (fallback: string, fn: () => Promise<unknown>) => {
    if (exporting.current) return;
    exporting.current = true;
    try { await fn(); }
    catch (e) { Alert.alert('Export failed', friendlyError(e, fallback)); }
    finally { exporting.current = false; }
  };
  const onPdf = () => exportOnce("Couldn't create the PDF. Please try again.", () =>
    sharePdf(pdfDocument(`Finance Report — ${label}`, kvTable(rows()) + `<p class="sub" style="margin-top:14px">${BASIS}</p>`), 'report'));
  const onExcel = () => {
    if (r.ledgers.length === 0) return Alert.alert('Nothing to export', period === 'all' ? 'No ledgers yet.' : `No loans started ${period === 'month' ? 'this month' : 'this year'}.`);
    const headers = ['Name', 'Direction', 'Principal', 'Remaining', 'Status', 'Rate', 'Period', 'Start'];
    const data = r.ledgers.map(l => [l.name, l.direction, l.principal, l.remaining, ledgerStatus(l), l.rate, l.period, fmtDate(l.start_date)]);
    return exportOnce("Couldn't create the spreadsheet. Please try again.", () => exportExcel(`vault-finance-${period}`, headers, data));
  };

  return (
    <View style={s.screen}>
      <FinHeader title="Reports" />
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        <Segment<Period> options={[{ k: 'month', label: 'Month' }, { k: 'year', label: 'Year' }, { k: 'all', label: 'All Time' }]} value={period} onChange={setPeriod} />

        <Text style={s.heading}>{label}</Text>
        {!!err && <LoadError compact error={err} fallback="Couldn't load your report." onRetry={reload} style={s.loadErr} />}
        <View style={s.tileRow}>
          <StatTile value={inrShort(r.lent)} label="Total lent" tone="good" />
          <StatTile value={inrShort(r.borrowed)} label="Total borrowed" tone="bad" />
        </View>
        <View style={[s.tileRow, { marginTop: 8 }]}>
          <StatTile value={inrShort(r.earned)} label="Interest earned" tone="good" />
          <StatTile value={inrShort(r.pending)} label="Interest pending" tone="warn" />
        </View>

        <Card style={{ marginTop: 16 }}>
          <RowLine k="Collections received" v={formatINR(r.collections)} />
          <RowLine k="Still owed to you" v={formatINR(r.outstanding)} bold tone="warn" />
          <RowLine k="Active loans" v={String(r.active)} />
          <RowLine k="Overdue loans" v={String(r.overdue)} tone="bad" />
          <RowLine k="Completed loans" v={String(r.completed)} />
          <RowLine k="Active chitti groups (all)" v={String(r.chitti)} />
        </Card>
        <Text style={s.basis}>{BASIS}</Text>

        <View style={s.btnRow}>
          <Btn label="Export PDF" kind="ghost" icon="document-text-outline" onPress={onPdf} wide />
          <Btn label="Export Excel" kind="ghost" icon="grid-outline" onPress={onExcel} wide />
        </View>
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  heading: { color: FIN.text, fontSize: 16, fontWeight: '800', marginTop: 18, marginBottom: 12 },
  loadErr: { backgroundColor: FIN.card, borderRadius: 12, borderWidth: 1, borderColor: FIN.border, marginBottom: 12 },
  basis: { color: FIN.sub, fontSize: 12, lineHeight: 17, marginTop: 10 },
  tileRow: { flexDirection: 'row', gap: 8 },
  btnRow: { flexDirection: 'row', gap: 12, marginTop: 18 },
});
