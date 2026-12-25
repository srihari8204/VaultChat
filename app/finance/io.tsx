// app/finance/io.tsx — Import / Export finance data (CSV & Excel), fully local.
// Export writes a share-sheet file; import reads a CSV and bulk-inserts ledgers.

import React, { useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { FinHeader, Segment, Btn, Card, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { useMe } from '../../components/finance/useMe';
import { fmtDate } from '../../utils/financeFormat';
import { listLedger, listLedgerUpdatesForUser, importLedgers, type LedgerEntry, type LedgerUpdate, type NewLedger } from '../../db/ledger';
import { listGroups } from '../../db/chitti';
import { exportCsv, exportExcel } from '../../utils/financeIO';
import type { LedgerPeriod } from '../../utils/finance';
import { friendlyError } from '../../lib/friendlyError';

type Dataset = 'ledger' | 'chitti';
type Format = 'excel' | 'csv';

export default function FinanceIO() {
  const me = useMe();
  const { FIN, s } = useFinStyles(makeStyles);
  const [dataset, setDataset] = useState<Dataset>('ledger');
  const [format, setFormat] = useState<Format>('excel');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  const onExport = async () => {
    if (!me || lock.current) return;
    lock.current = true; setBusy(true);
    try {
      if (dataset === 'ledger') {
        const [rows, updates] = await Promise.all([listLedger(me.id), listLedgerUpdatesForUser(me.id)]);
        if (rows.length === 0) return Alert.alert('Nothing to export', 'No ledgers yet.');
        const data = rows.map(l => ledgerRow(l, updates.filter(u => u.ledger_id === l.id)));
        await (format === 'excel' ? exportExcel : exportCsv)('vault-ledger', LEDGER_HEADERS, data);
      } else {
        const groups = await listGroups(me.id);
        if (groups.length === 0) return Alert.alert('Nothing to export', 'No chitti groups yet.');
        const headers = ['Name', 'ChitValue', 'Installment', 'Members', 'Duration', 'Foreman', 'Status', 'Start'];
        const data = groups.map(g => [g.name, g.chit_value, g.installment, g.members, g.duration, g.foreman ?? '', g.status, fmtDate(g.start_date)]);
        await (format === 'excel' ? exportExcel : exportCsv)('vault-chitti', headers, data);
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
      // The Excel (.xls) export is XML, not CSV.
      if (/^\uFEFF?\s*</.test(content)) {
        return Alert.alert('Not a CSV file', 'That looks like an Excel export. Only a CSV export can be imported back: choose CSV under Format, export, and import that file.');
      }
      const parsed = parseLedgerCsv(content, Date.now());
      const fresh = dropKnown(parsed.ledgers, await listLedger(me.id));
      await importLedgers(fresh.map(p => ({ ledger: { ...p.ledger, user_id: me.id }, payments: p.payments })));
      const n = fresh.length, known = parsed.ledgers.length - n;
      const plural = (k: number, w: string) => `${k} ${w}${k === 1 ? '' : 's'}`;
      const notes = [
        known > 0 ? `${plural(known, 'ledger')} skipped: already in your Ledger Book.` : '',
        parsed.unreadable > 0 ? `${plural(parsed.unreadable, 'row')} could not be read (no name or amount).` : '',
      ].filter(Boolean).join(' ');
      if (n === 0 && known === 0) {
        Alert.alert('Nothing imported', `No ledgers were found in that file. ${notes} Import needs a CSV file with the columns listed on this screen.`.replace(/\s+/g, ' '));
      } else {
        Alert.alert(n > 0 ? 'Import complete' : 'Nothing new to import', `${plural(n, 'ledger')} imported. ${notes}`.trim());
      }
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
          <View style={s.infoRow}>
            <Ionicons name="cloud-upload-outline" size={18} color={FIN.brandDeep} />
            <Text style={s.infoTxt}>
              {dataset === 'ledger'
                ? 'Export creates a file of your ledgers and the payments recorded on them. Nothing is uploaded: the file goes only where you share it. To restore it later, export as CSV — the Excel file cannot be imported back.'
                : 'Export creates a list of your chitti groups (members, collections and auctions are not included, and it cannot be imported back). Nothing is uploaded: the file goes only where you share it.'}
            </Text>
          </View>
        </Card>

        <View style={{ marginTop: 16 }}>
          <Btn label={`Export ${dataset === 'ledger' ? 'Ledger' : 'Chitti'}`} icon="download-outline" onPress={onExport} wide disabled={busy} />
        </View>
        <View style={{ marginTop: 12 }}>
          <Btn label="Import Ledger from CSV" kind="ghost" icon="cloud-upload-outline" onPress={onImport} wide disabled={busy} />
        </View>

        <Text style={s.hint}>
          CSV import expects the same columns as the export:{'\n'}{LEDGER_HEADERS.join(', ')}{'\n'}
          Ledgers already in your Ledger Book are skipped, so importing a file twice does not duplicate them.
        </Text>
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

// ── Ledger CSV (no storage, no UI) ──────────────────────────────────

// Start/End, and later Updated/Payments, were added at the end, so files
// exported earlier still line up.
const LEDGER_HEADERS = ['Name', 'Mobile', 'Direction', 'InterestType', 'Principal', 'Rate', 'RateMode', 'Period', 'Remaining', 'Status', 'Notes', 'Created', 'Start', 'End', 'Updated', 'Payments'];

/** One export row. Payments are "dd/mm/yyyy=amount; …", oldest first. */
function ledgerRow(l: LedgerEntry, payments: LedgerUpdate[]): (string | number)[] {
  // the CSV writer quotes on \n but not on a bare \r, which would split the row
  const text = (v: string | null) => (v ?? '').replace(/\r\n?/g, '\n');
  const paid = [...payments].sort((a, b) => a.updated_at - b.updated_at).map(u => `${fmtDate(u.updated_at)}=${u.received}`).join('; ');
  return [
    text(l.name), text(l.mobile), l.direction, l.interest_type, l.principal, l.rate, l.rate_mode, l.period, l.remaining, l.status,
    text(l.notes), fmtDate(l.created_at), fmtDate(l.start_date), l.end_date != null ? fmtDate(l.end_date) : '', fmtDate(l.last_updated), paid,
  ];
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

/** Inverse of fmtDate (dd/mm/yyyy); yyyy-mm-dd is read too. Local midnight;
 *  null when blank or not a real date. */
function parseDate(v: string): number | null {
  const t = v.trim();
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(t);
  const ymd = dmy ? null : /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(t);
  if (!dmy && !ymd) return null;
  const day = Number(dmy ? dmy[1] : ymd![3]), month = Number(dmy ? dmy[2] : ymd![2]), year = Number(dmy ? dmy[3] : ymd![1]);
  const d = new Date(year, month - 1, day);
  return d.getFullYear() === year && d.getMonth() === month - 1 && d.getDate() === day ? d.getTime() : null;
}

/** An amount as people type it: "1,200", "₹ 1,20,000.50", "Rs. 500". NaN when
 *  blank or not a number. */
function parseAmount(v: string): number {
  const t = v.replace(/₹|rs\.?|inr|[,\s]/gi, '');
  return /^-?(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : NaN;
}

function parsePayments(v: string): { received: number; at: number }[] {
  const out: { received: number; at: number }[] = [];
  for (const part of v.split(';')) {
    const [d, a] = part.split('=');
    const at = parseDate(d ?? ''), received = parseAmount(a ?? '');
    if (at != null && received > 0) out.push({ received, at });
  }
  return out;
}

type LoanTerms = Pick<LedgerEntry, 'name' | 'direction' | 'principal' | 'rate' | 'rate_mode' | 'period' | 'interest_type'>;
const termsKey = (l: LoanTerms) => [l.name.trim().toLowerCase(), l.direction, l.principal, l.rate, l.rate_mode, l.period, l.interest_type];
/** The same loan: same person, direction, amount and terms, over the same dates. */
const datedKey = (l: LoanTerms & Pick<LedgerEntry, 'start_date' | 'end_date'>) =>
  JSON.stringify(['dated', ...termsKey(l), fmtDate(l.start_date), l.end_date != null ? fmtDate(l.end_date) : '']);
/** For a file from before the Start/End columns: same terms, created the same day. */
const createdKey = (l: LoanTerms, createdAt: number) => JSON.stringify(['created', ...termsKey(l), fmtDate(createdAt)]);

interface ParsedLedger { key: string; ledger: Omit<NewLedger, 'user_id'>; payments: { received: number; at: number }[]; }

/** Read an exported ledger CSV: the inverse of ledgerRow. Rows with no name or
 *  no amount above zero are counted as unreadable. */
function parseLedgerCsv(content: string, nowMs: number): { ledgers: ParsedLedger[]; unreadable: number } {
  const rows = parseCsv(content.replace(/^\uFEFF/, ''));
  const out: ParsedLedger[] = []; let unreadable = 0;
  if (rows.length === 0) return { ledgers: out, unreadable };
  // Columns are found by header name; a file without our headers is read in export order.
  const head = rows[0].map(h => h.trim().toLowerCase());
  const named = head.includes('name') && head.includes('principal');
  const at = (h: string) => (named ? head.indexOf(h.toLowerCase()) : LEDGER_HEADERS.indexOf(h));
  for (let i = named ? 1 : 0; i < rows.length; i++) {
    const c = rows[i];
    const cell = (h: string) => (c[at(h)] ?? '').trim();
    const low = (h: string) => cell(h).toLowerCase();
    const name = cell('Name');
    const principal = parseAmount(cell('Principal'));
    if (!name || !(principal > 0)) { unreadable++; continue; }
    const rateIn = parseAmount(cell('Rate'));
    const settled = low('Status') === 'completed';
    // Remaining 0 is a real value (fully repaid) and must survive; only a blank
    // or unreadable cell falls back.
    const remIn = parseAmount(cell('Remaining'));
    const remaining = Number.isNaN(remIn) ? (settled ? 0 : principal) : Math.max(0, remIn);
    const period = low('Period');
    const created = parseDate(cell('Created'));
    const startIn = parseDate(cell('Start'));
    // Files exported before the Start column existed only carry Created.
    const today = new Date(nowMs); today.setHours(0, 0, 0, 0);
    const start = startIn ?? created ?? today.getTime();
    // Empty for a file from before the Payments column: what has come back is
    // then only known as principal − remaining, with no dates.
    const payments = parsePayments(cell('Payments'));
    const lastPaid = payments.reduce<number | null>((m, p) => (m == null || p.at > m ? p.at : m), null);
    const ledger: Omit<NewLedger, 'user_id'> = {
      direction: low('Direction').startsWith('borrow') ? 'borrow' : 'lend', name, mobile: cell('Mobile') || null,
      interest_type: low('InterestType') === 'compound' ? 'compound' : 'simple', principal, rate: rateIn > 0 ? rateIn : 0,
      rate_mode: low('RateMode') === 'rupees' ? 'rupees' : 'percent',
      period: (['daily', 'weekly', 'monthly', 'yearly'].includes(period) ? period : 'monthly') as LedgerPeriod,
      start_date: start, end_date: parseDate(cell('End')), notes: cell('Notes') || null, remaining,
      // 'overdue' is worked out from the end date, never stored
      status: settled || remaining <= 0 ? 'completed' : 'running',
      created_at: created ?? undefined,
      // a settled open-ended ledger stops earning interest on this day
      last_updated: parseDate(cell('Updated')) ?? lastPaid ?? undefined,
    };
    out.push({ key: startIn != null || created == null ? datedKey(ledger) : createdKey(ledger, created), ledger, payments });
  }
  return { ledgers: out, unreadable };
}

/** The parsed ledgers that are not in the book yet. One existing ledger
 *  accounts for one matching row, so two genuinely identical loans both survive
 *  a first import and are both skipped on a second. */
function dropKnown(parsed: ParsedLedger[], existing: LedgerEntry[]): ParsedLedger[] {
  const have = new Map<string, number>();
  for (const l of existing) for (const k of [datedKey(l), createdKey(l, l.created_at)]) have.set(k, (have.get(k) ?? 0) + 1);
  return parsed.filter(p => {
    const n = have.get(p.key) ?? 0;
    if (n > 0) have.set(p.key, n - 1);
    return n === 0;
  });
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  label: { color: FIN.text, fontSize: 14, fontWeight: '700', marginTop: 16, marginBottom: 8 },
  infoRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  infoTxt: { flex: 1, color: FIN.sub, fontSize: 13, lineHeight: 19 },
  hint: { color: FIN.faint, fontSize: 11.5, marginTop: 16, lineHeight: 17 },
});
