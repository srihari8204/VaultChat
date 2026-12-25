// app/finance/io.tsx — Import / Export finance data (CSV & Excel), fully local.
// Export writes a share-sheet file; import reads a CSV and bulk-inserts ledgers.

import React, { useState } from 'react';
import { useFinanceTheme } from '../../components/finance/useFinanceTheme';
import { View, Text, ScrollView, StyleSheet, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import { type FinancePalette } from '../../constants/financeTheme';
import { FinHeader, Segment, Btn, Card } from '../../components/finance/ui';
import { useMe } from '../../components/finance/useMe';
import { fmtDate, parseDate, num as parseAmount } from '../../utils/financeFormat';
import { toPaise, fromPaise } from '../../utils/money';
import { listLedger, listLedgerUpdatesForUser, importLedgers, type LedgerEntry, type LedgerUpdate, type NewLedger } from '../../db/ledger';
import { listReminders } from '../../db/reminders';
import { listGroups, listMembers, listCollections, listAuctions } from '../../db/chitti';
import { exportCsv, exportExcel, shareTextFile, parseCsv } from '../../utils/financeIO';
import { buildBackup, restoreBackup } from '../../db/financeBackup';
import { rearmReminders } from '../../components/finance/notify';
import { friendlyError } from '../../lib/friendlyError';
import type { LedgerPeriod } from '../../utils/finance';

type Dataset = 'ledger' | 'chitti' | 'backup';
type Format = 'excel' | 'csv';

const LD_HEADERS = ['Group', 'MemberNo', 'Name', 'Mobile', 'Address', 'Paid', 'Pending', 'Overdue', 'Won'];

// Start, End, Updated and Payments were added at the end, so files exported
// earlier still line up.
const LEDGER_HEADERS = ['Name', 'Mobile', 'Direction', 'InterestType', 'Principal', 'Rate', 'RateMode', 'Period', 'Remaining', 'Status', 'Notes', 'Created', 'Start', 'End', 'Updated', 'Payments'];

export default function FinanceIO() {
  const FIN = useFinanceTheme();
  const s = React.useMemo(() => makeStyles(FIN), [FIN]);
  const me = useMe();
  const [dataset, setDataset] = useState<Dataset>('ledger');
  const [format, setFormat] = useState<Format>('excel');

  const onExport = async () => {
    if (!me) return;
    try {
      if (dataset === 'ledger') {
        const [rows, updates] = await Promise.all([listLedger(me.id), listLedgerUpdatesForUser(me.id)]);
        if (rows.length === 0) return Alert.alert('Nothing to export', 'No ledgers yet.');
        const data = rows.map(l => ledgerCsvRow(l, updates.filter(u => u.ledger_id === l.id)));
        format === 'excel' ? await exportExcel('vault-ledger', LEDGER_HEADERS, data) : await exportCsv('vault-ledger', LEDGER_HEADERS, data);
      } else if (dataset === 'backup') {
        // Full round-trippable backup — the only export that can be restored.
        const snap = await buildBackup(me.id);
        if (snap.ledgers.length === 0 && snap.groups.length === 0) {
          return Alert.alert('Nothing to back up', 'Add a ledger or a Lucky Draw group first.');
        }
        // The phone's own date: toISOString is UTC, which is still yesterday in
        // India until 5:30 in the morning.
        const stamp = fmtDate(Date.now()).split('/').reverse().join('-');
        const n = snap.groups.length + snap.ledgers.length;
        await shareTextFile(`vault-finance-backup-${stamp}.json`, JSON.stringify(snap), 'application/json');
        // Explicit confirmation: this file is the only restore path, and the
        // share sheet is easy to dismiss by accident. Without this the user
        // cannot tell "backed up" from "nothing happened".
        Alert.alert('Backup created',
          `${n} record${n === 1 ? '' : 's'} saved to vault-finance-backup-${stamp}.json.\n\n` +
          'Save it to Drive or Files — it stays only on this device otherwise.');
      } else {
        // Member-level sheet: one row per member with their dues tally. Far more
        // useful to an organizer than the old group-only sheet, which omitted
        // every member, collection and auction.
        const groups = await listGroups(me.id);
        if (groups.length === 0) return Alert.alert('Nothing to export', 'No Lucky Draw groups yet.');
        const data: (string | number)[][] = [];
        for (const g of groups) {
          const [members, cols, aucs] = await Promise.all([
            listMembers(g.id), listCollections(g.id), listAuctions(g.id),
          ]);
          for (const m of members) {
            const mine = cols.filter(c => c.member_id === m.id);
            const won = aucs.filter(a => a.winner_id === m.id).map(a => `M${a.month}`).join(' ');
            data.push([
              g.name, m.number, m.name, m.phone ?? '', m.address ?? '',
              mine.filter(c => c.status === 'paid').length,
              mine.filter(c => c.status === 'pending').length,
              mine.filter(c => c.status === 'overdue').length,
              won,
            ]);
          }
        }
        if (data.length === 0) return Alert.alert('Nothing to export', 'Your Lucky Draw groups have no members yet.');
        format === 'excel' ? await exportExcel('vault-lucky-draw', LD_HEADERS, data) : await exportCsv('vault-lucky-draw', LD_HEADERS, data);
      }
    } catch (e) { Alert.alert('Export failed', friendlyError(e, 'Could not create the export file. Please try again.')); }
  };

  const onImport = async () => {
    if (!me) return;
    if (dataset === 'chitti') {
      return Alert.alert('Use Full Backup', 'The Lucky Draw sheet is for reading in Excel. To restore Lucky Draw data, choose Full Backup and import the .json file.');
    }
    try {
      const res = await DocumentPicker.getDocumentAsync({ type: ['*/*'], copyToCacheDirectory: true });
      if (res.canceled || !res.assets?.[0]) return;
      const content = await FileSystem.readAsStringAsync(res.assets[0].uri);

      if (dataset === 'backup') {
        const parsed = JSON.parse(content.replace(/^\uFEFF/, ''));
        const c = await restoreBackup(me.id, parsed);
        // The reminders came back as rows; this phone has not scheduled their alerts.
        listReminders(me.id).then(rearmReminders).catch(() => {});
        return Alert.alert('Restore complete',
          `${c.groups} Lucky Draw group${c.groups === 1 ? '' : 's'}, ${c.members} member${c.members === 1 ? '' : 's'}, ` +
          `${c.collections} due${c.collections === 1 ? '' : 's'}, ${c.auctions} auction${c.auctions === 1 ? '' : 's'} and ` +
          `${c.ledgers} ledger${c.ledgers === 1 ? '' : 's'} restored.`);
      }

      // The Excel (.xls) export is XML, not CSV, and read as one it holds no ledgers.
      if (/^\uFEFF?\s*</.test(content) || content.startsWith('PK\u0003\u0004')) {
        return Alert.alert('Not a CSV file', 'Only a CSV file can be imported. Choose CSV under Format when you export, or save the sheet as "CSV UTF-8" in Excel.');
      }
      // Excel's plain "CSV" is not UTF-8: every name in it would come in damaged.
      if (content.includes('\uFFFD')) {
        return Alert.alert('Not a UTF-8 file', 'Some letters in this file cannot be read, so names would be damaged. In Excel, save the sheet as "CSV UTF-8" and import that file.');
      }
      const { count, skipped, known } = await importLedgerCsv(me.id, content);
      Alert.alert(count > 0 ? 'Import complete' : 'Nothing imported',
        `${count} ledger${count === 1 ? '' : 's'} imported.`
        + (known ? ` ${known} skipped — already in your Ledger Book.` : '')
        + (skipped ? ` ${skipped} row${skipped === 1 ? '' : 's'} skipped — the name, principal, rate or remaining amount could not be read, and nothing is guessed.` : ''));
    } catch (e) {
      Alert.alert('Import failed', friendlyError(e, 'Could not read the file.'));
    }
  };

  return (
    <View style={s.screen}>
      <FinHeader title="Import / Export" />
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        <Text style={s.label}>Data</Text>
        <Segment<Dataset>
          options={[{ k: 'ledger', label: 'Ledger' }, { k: 'chitti', label: 'Lucky Draw' }, { k: 'backup', label: 'Full Backup' }]}
          value={dataset} onChange={setDataset}
        />

        {dataset !== 'backup' && (
          <>
            <Text style={s.label}>Format</Text>
            <Segment<Format> options={[{ k: 'excel', label: 'Excel (.xls)' }, { k: 'csv', label: 'CSV' }]} value={format} onChange={setFormat} />
          </>
        )}

        <Card style={{ marginTop: 20 }}>
          <View style={s.infoRow}>
            <Ionicons name={dataset === 'backup' ? 'shield-checkmark-outline' : 'cloud-upload-outline'} size={18} color={FIN.brandDeep} />
            <Text style={s.infoTxt}>
              {dataset === 'backup'
                ? 'A complete .json copy of your ledgers and Lucky Draw groups — members, dues, auctions and history. This is the only export you can restore from. Keep it somewhere safe.'
                : 'Export creates a spreadsheet you can share or print. Everything stays on your device.'}
            </Text>
          </View>
        </Card>

        <View style={{ marginTop: 16 }}>
          <Btn
            label={dataset === 'backup' ? 'Export Full Backup' : `Export ${dataset === 'ledger' ? 'Ledger' : 'Lucky Draw'}`}
            icon="download-outline" onPress={onExport} wide
          />
        </View>
        <View style={{ marginTop: 12 }}>
          <Btn
            label={dataset === 'backup' ? 'Restore from Backup' : 'Import Ledger from CSV'}
            kind="ghost" icon="cloud-upload-outline" onPress={onImport} wide
          />
        </View>

        <Text style={s.hint}>
          {dataset === 'backup'
            ? 'Restoring merges the file into your data — rows you already have are updated, nothing is deleted. Importing the same file twice is safe.'
            : dataset === 'chitti'
              ? `Spreadsheet columns:\n${LD_HEADERS.join(', ')}\n\nTo restore Lucky Draw data, use Full Backup.`
              : `CSV import expects the same columns as the export:\n${LEDGER_HEADERS.join(', ')}\n\nLedgers already in your Ledger Book are skipped, so importing the same file twice is safe.`}
        </Text>
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

/** One export row. Payments are "dd/mm/yyyy=amount; …", oldest first. */
export function ledgerCsvRow(l: LedgerEntry, payments: LedgerUpdate[]): (string | number)[] {
  const paid = [...payments].sort((a, b) => a.updated_at - b.updated_at).map(u => `${fmtDate(u.updated_at)}=${u.received}`).join('; ');
  return [
    l.name, l.mobile ?? '', l.direction, l.interest_type, l.principal, l.rate, l.rate_mode, l.period, l.remaining, l.status,
    l.notes ?? '', fmtDate(l.created_at), fmtDate(l.start_date), l.end_date != null ? fmtDate(l.end_date) : '', fmtDate(l.last_updated), paid,
  ];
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
const termsKey = (l: LoanTerms) => [l.name.trim().toLowerCase(), l.direction, toPaise(l.principal), l.rate, l.rate_mode, l.period, l.interest_type];
/** The same loan: same person, direction, amount and terms, over the same dates. */
const datedKey = (l: LoanTerms & Pick<LedgerEntry, 'start_date' | 'end_date'>) =>
  JSON.stringify(['dated', ...termsKey(l), fmtDate(l.start_date), l.end_date != null ? fmtDate(l.end_date) : '']);
/** For a file from before the Start/End columns: same terms, created the same day. */
const createdKey = (l: LoanTerms, createdAt: number) => JSON.stringify(['created', ...termsKey(l), fmtDate(createdAt)]);

/**
 * Parse an exported ledger CSV and insert the ledgers that are not in the book yet.
 *
 * Returns how many were imported AND how many were skipped: a skipped row is a
 * ledger the user expected to see, and silently dropping it just moves the
 * surprise to the day they go looking for it (2026-09-17). `known` counts the
 * rows that match a ledger already there.
 */
export async function importLedgerCsv(userId: string, content: string): Promise<{ count: number; skipped: number; known: number }> {
  const rows = parseCsv(content);
  if (rows.length === 0) return { count: 0, skipped: 0, known: 0 };
  // Columns are found by header name; a file without our headers is read in export order.
  const head = rows[0].map(h => h.trim().toLowerCase());
  const named = head.includes('name') && head.includes('principal');
  const at = (h: string) => (named ? head.indexOf(h.toLowerCase()) : LEDGER_HEADERS.indexOf(h));
  const parsed: { key: string; ledger: NewLedger; payments: { received: number; at: number }[] }[] = [];
  let skipped = 0;
  for (let i = named ? 1 : 0; i < rows.length; i++) {
    const c = rows[i];
    const cell = (h: string) => (c[at(h)] ?? '').trim();
    const low = (h: string) => cell(h).toLowerCase();
    const name = cell('Name');
    if (!name) { skipped++; continue; }
    // A THIRD copy of the amount parser used to live here, with the same bare
    // comma strip that turns 12,5 into 125. CSV rows come from a file the user
    // did not type, so a wrong number here is not even visible to them at the
    // moment it is made. Share the hardened one (2026-09-17).
    const principal = fromPaise(toPaise(parseAmount(cell('Principal'))));   // unreadable → 0
    if (!(principal > 0)) skipped++;
    if (!(principal > 0)) continue;
    // Blank is an interest-free loan. A rate that cannot be read is not: it
    // would quietly turn a loan at 2% a month into one that earns nothing.
    const rate = parseAmount(cell('Rate'));
    if (!(rate >= 0)) { skipped++; continue; }
    // Remaining = 0 is a SETTLED ledger, not a missing cell. `num(c[8]) ||
    // principal` could not tell them apart, so every fully repaid ledger came
    // back from its own export owing the full principal again while its status
    // still said "completed". A cell that really says 0 stays 0 (2026-09-17).
    //
    // BLANK AND UNPARSEABLE ARE NOT THE SAME ANSWER EITHER. They still shared
    // the `principal` fallback, so a Remaining cell of "₹1,00,000.00" — which
    // this parser refuses, correctly — restored the FULL PRINCIPAL on a ledger
    // that was settled, while its status column still said "completed". A blank
    // cell means the exporter had no column and the principal is the honest
    // default; a cell we cannot read is a number we must not invent, so the row
    // is skipped exactly as a row with an unreadable principal already is.
    const remCell = cell('Remaining');
    const rem = parseAmount(remCell);
    if (remCell !== '' && !Number.isFinite(rem)) { skipped++; continue; }
    const settled = low('Status') === 'completed';
    const remaining = remCell === '' ? (settled ? 0 : principal) : Math.max(0, rem);
    const period = low('Period');
    const created = parseDate(cell('Created')), start = parseDate(cell('Start'));
    const payments = parsePayments(cell('Payments'));
    const ledger: NewLedger = {
      user_id: userId, direction: low('Direction').startsWith('borrow') ? 'borrow' : 'lend', name, mobile: cell('Mobile') || null,
      interest_type: low('InterestType') === 'compound' ? 'compound' : 'simple', principal, rate,
      rate_mode: low('RateMode') === 'rupees' ? 'rupees' : 'percent',
      period: (['daily', 'weekly', 'monthly', 'yearly'].includes(period) ? period : 'monthly') as LedgerPeriod,
      // Interest runs from the start date, so "now" would erase what is owed so
      // far. A file from before the Start column only carries Created.
      start_date: start ?? created ?? Date.now(), end_date: parseDate(cell('End')), notes: cell('Notes') || null,
      // 'overdue' is worked out from the end date, never stored
      remaining, status: settled || remaining <= 0 ? 'completed' : 'running',
      created_at: created ?? undefined,
      // a settled open-ended ledger stops earning interest on this day
      last_updated: parseDate(cell('Updated')) ?? (payments.length ? Math.max(...payments.map(p => p.at)) : undefined),
    };
    parsed.push({ key: start != null || created == null ? datedKey(ledger) : createdKey(ledger, created), ledger, payments });
  }

  // One ledger already in the book accounts for one matching row, so two
  // genuinely identical loans both survive a first import and are both skipped
  // on a second.
  const have = new Map<string, number>();
  for (const l of await listLedger(userId)) {
    for (const k of [datedKey(l), createdKey(l, l.created_at)]) have.set(k, (have.get(k) ?? 0) + 1);
  }
  const fresh = parsed.filter(p => {
    const n = have.get(p.key) ?? 0;
    if (n > 0) have.set(p.key, n - 1);
    return n === 0;
  });
  await importLedgers(fresh);
  return { count: fresh.length, skipped, known: parsed.length - fresh.length };
}

const makeStyles = (FIN: FinancePalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16, alignSelf: 'center', width: '100%', maxWidth: FIN.contentMax },
  label: { color: FIN.text, fontSize: 14, fontWeight: '700', marginTop: 16, marginBottom: 8 },
  infoRow: { flexDirection: 'row', gap: 10, alignItems: 'flex-start' },
  infoTxt: { flex: 1, color: FIN.sub, fontSize: 13, lineHeight: 19 },
  hint: { color: FIN.faint, fontSize: 11.5, marginTop: 16, lineHeight: 17 },
});
