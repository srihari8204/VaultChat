// app/finance/io.tsx — Import / Export finance data (CSV & Excel), fully local.
// Export writes a share-sheet file; import reads a CSV and bulk-inserts ledgers.

import React, { useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { FIN } from '../../constants/financeTheme';
import { FinHeader, Segment, Btn, Card } from '../../components/finance/ui';
import { useMe } from '../../components/finance/useMe';
import { fmtDate } from '../../utils/financeFormat';
import { listLedger, insertLedger } from '../../db/ledger';
import { listGroups } from '../../db/chitti';
import { exportCsv, exportExcel } from '../../utils/financeIO';
import type { LedgerPeriod } from '../../utils/finance';
import type { LedgerStatus } from '../../constants/financeTheme';
import { friendlyError } from '../../lib/friendlyError';

type Dataset = 'ledger' | 'chitti';
type Format = 'excel' | 'csv';

// Start/End were added after Created, at the end, so files exported earlier still line up.
const LEDGER_HEADERS = ['Name', 'Mobile', 'Direction', 'InterestType', 'Principal', 'Rate', 'RateMode', 'Period', 'Remaining', 'Status', 'Notes', 'Created', 'Start', 'End'];

export default function FinanceIO() {
  const me = useMe();
  const [dataset, setDataset] = useState<Dataset>('ledger');
  const [format, setFormat] = useState<Format>('excel');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  const onExport = async () => {
    if (!me || lock.current) return;
    lock.current = true; setBusy(true);
    try {
      if (dataset === 'ledger') {
        const rows = await listLedger(me.id);
        if (rows.length === 0) return Alert.alert('Nothing to export', 'No ledgers yet.');
        const data = rows.map(l => [l.name, l.mobile ?? '', l.direction, l.interest_type, l.principal, l.rate, l.rate_mode, l.period, l.remaining, l.status, l.notes ?? '', fmtDate(l.created_at), fmtDate(l.start_date), l.end_date ? fmtDate(l.end_date) : '']);
        format === 'excel' ? await exportExcel('vault-ledger', LEDGER_HEADERS, data) : await exportCsv('vault-ledger', LEDGER_HEADERS, data);
      } else {
        const groups = await listGroups(me.id);
        if (groups.length === 0) return Alert.alert('Nothing to export', 'No chitti groups yet.');
        const headers = ['Name', 'ChitValue', 'Installment', 'Members', 'Duration', 'Foreman', 'Status', 'Start'];
        const data = groups.map(g => [g.name, g.chit_value, g.installment, g.members, g.duration, g.foreman ?? '', g.status, fmtDate(g.start_date)]);
        format === 'excel' ? await exportExcel('vault-chitti', headers, data) : await exportCsv('vault-chitti', headers, data);
      }
    } catch (e) { Alert.alert('Export failed', friendlyError(e, "Couldn't create the export file. Please try again.")); }
    finally { lock.current = false; setBusy(false); }
  };

  const onImport = async () => {
    if (!me || lock.current) return;
    if (dataset !== 'ledger') return Alert.alert('Ledger only', 'CSV import currently supports the Ledger Book.');
    lock.current = true; setBusy(true);
    try {
      const res = await DocumentPicker.getDocumentAsync({ type: ['text/csv', 'text/comma-separated-values', 'application/vnd.ms-excel', '*/*'], copyToCacheDirectory: true });
      if (res.canceled || !res.assets?.[0]) return;
      const content = await FileSystem.readAsStringAsync(res.assets[0].uri);
      const count = await importLedgerCsv(me.id, content);
      Alert.alert('Import complete', `${count} ledger${count === 1 ? '' : 's'} imported.`);
    } catch (e) { Alert.alert('Import failed', friendlyError(e, "Couldn't read that file.")); }
    finally { lock.current = false; setBusy(false); }
  };

  return (
    <View style={s.screen}>
      <FinHeader title="Import / Export" />
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        <Text style={s.label}>Data</Text>
        <Segment<Dataset> options={[{ k: 'ledger', label: 'Ledger Book' }, { k: 'chitti', label: 'Chitti Paata' }]} value={dataset} onChange={setDataset} />

        <Text style={s.label}>Format</Text>
        <Segment<Format> options={[{ k: 'excel', label: 'Excel (.xls)' }, { k: 'csv', label: 'CSV' }]} value={format} onChange={setFormat} />

        <Card style={{ marginTop: 20 }}>
          <View style={s.infoRow}><Ionicons name="cloud-upload-outline" size={18} color={FIN.brandDeep} /><Text style={s.infoTxt}>Export creates a file you can share or back up. Everything stays on your device.</Text></View>
        </Card>

        <View style={{ marginTop: 16 }}>
          <Btn label={`Export ${dataset === 'ledger' ? 'Ledger' : 'Chitti'}`} icon="download-outline" onPress={onExport} wide disabled={busy} />
        </View>
        <View style={{ marginTop: 12 }}>
          <Btn label="Import Ledger from CSV" kind="ghost" icon="cloud-upload-outline" onPress={onImport} wide disabled={busy} />
        </View>

        <Text style={s.hint}>
          CSV import expects the same columns as the export:{'\n'}{LEDGER_HEADERS.join(', ')}
        </Text>
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

/** Split CSV text into rows of cells. A quoted cell may hold commas, doubled
 *  quotes and line breaks — a multi-line note must not be cut into two rows. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cur = ''; let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = ''; rows.push(row); row = [];
    } else cur += ch;
  }
  if (cur.length > 0 || row.length > 0) { row.push(cur); rows.push(row); }
  return rows.filter(r => r.some(c => c.trim().length > 0));
}

/** Inverse of fmtDate (dd/mm/yyyy). null when blank or not a real date. */
function parseDate(v: string): number | null {
  const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(v.trim());
  if (!m) return null;
  const day = Number(m[1]), month = Number(m[2]), year = Number(m[3]);
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day ? d.getTime() : null;
}

/** Parse an exported ledger CSV and insert rows. Returns the count imported.
 *  The inverse of onExport: every column it writes is read back. */
async function importLedgerCsv(userId: string, content: string): Promise<number> {
  const rows = parseCsv(content.replace(/^\uFEFF/, ''));
  if (rows.length < 2) return 0;
  // Columns are found by header name; a file without our headers is read in export order.
  const head = rows[0].map(h => h.trim().toLowerCase());
  const named = head.includes('name') && head.includes('principal');
  const at = (h: string) => (named ? head.indexOf(h.toLowerCase()) : LEDGER_HEADERS.indexOf(h));
  const cell = (c: string[], h: string) => (c[at(h)] ?? '').trim();
  const num = (v: string) => { const n = Number(v.replace(/,/g, '')); return Number.isFinite(n) ? n : 0; };
  let count = 0;
  for (let i = 1; i < rows.length; i++) {
    const c = rows[i];
    const name = cell(c, 'Name');
    if (!name) continue;
    const principal = num(cell(c, 'Principal'));
    if (!(principal > 0)) continue;
    const period = cell(c, 'Period');
    const statusIn = cell(c, 'Status');
    // Remaining 0 is a real value (fully repaid) and must survive; only a blank
    // or unreadable cell falls back.
    const remIn = cell(c, 'Remaining');
    const rem = remIn === '' ? NaN : Number(remIn.replace(/,/g, ''));
    const remaining = Number.isFinite(rem) && rem >= 0 ? rem : (statusIn === 'completed' ? 0 : principal);
    const status = (['running', 'overdue', 'completed'].includes(statusIn) ? statusIn : remaining <= 0 ? 'completed' : 'running') as LedgerStatus;
    const created = parseDate(cell(c, 'Created'));
    await insertLedger({
      user_id: userId, direction: cell(c, 'Direction') === 'borrow' ? 'borrow' : 'lend', name, mobile: cell(c, 'Mobile') || null,
      interest_type: cell(c, 'InterestType') === 'compound' ? 'compound' : 'simple', principal, rate: num(cell(c, 'Rate')),
      rate_mode: cell(c, 'RateMode') === 'rupees' ? 'rupees' : 'percent', period: (['daily', 'weekly', 'monthly', 'yearly'].includes(period) ? period : 'monthly') as LedgerPeriod,
      // Files exported before the Start column existed only carry Created.
      start_date: parseDate(cell(c, 'Start')) ?? created ?? Date.now(), end_date: parseDate(cell(c, 'End')),
      notes: cell(c, 'Notes') || null, remaining, status, created_at: created ?? undefined,
    });
    count++;
  }
  return count;
}

const s = StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  label: { color: FIN.text, fontSize: 14, fontWeight: '700', marginTop: 16, marginBottom: 8 },
  infoRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  infoTxt: { flex: 1, color: FIN.sub, fontSize: 13, lineHeight: 19 },
  hint: { color: FIN.faint, fontSize: 11.5, marginTop: 16, lineHeight: 17 },
});
