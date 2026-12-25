// db/ledger.selftest.ts — run: npx tsx db/ledger.selftest.ts
//
// Runs the REAL ledger store, CSV writer, CSV parser and importer against a real
// SQLite engine (better-sqlite3). What it has to prove, worst first:
//   1. a payment is recorded whole or not at all, and never on a missing ledger;
//   2. correcting the principal does not forget, or double, what was repaid;
//   3. export → import gives back the same book: Telugu, quotes, line breaks,
//      dates, payments, settled ledgers — and importing twice adds nothing;
//   4. a cell that a spreadsheet would run as a formula is written as text;
//   5. a row that cannot be read is counted, never guessed.
//
// Expo's native modules cannot load under plain Node, so those leaves are stubbed
// through Module._load and the app modules are require()d after the patch.

process.env.TZ = 'Asia/Kolkata';   // 5:30 ahead of UTC: a date read as UTC shows up as the wrong day

import Database from 'better-sqlite3';

let failures = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
}

// ── expo-sqlite over better-sqlite3 ──
const raw = new Database(':memory:');
let failOpen = 1;                       // the first open fails, as on a phone with no free space
let failSql: RegExp | null = null;
const handle = {
  execAsync: async (sql: string) => { raw.exec(sql); },
  runAsync: async (sql: string, args: any[] = []) => {
    if (failSql?.test(sql)) throw new Error('disk full');
    raw.prepare(sql).run(...args);
  },
  getAllAsync: async (sql: string, args: any[] = []) => raw.prepare(sql).all(...args),
  getFirstAsync: async (sql: string, args: any[] = []) => raw.prepare(sql).get(...args) ?? null,
  // BEGIN / COMMIT / ROLLBACK, as expo-sqlite does it; SQLite itself refuses a nested one
  withTransactionAsync: async (fn: () => Promise<void>) => {
    raw.exec('BEGIN');
    try { await fn(); raw.exec('COMMIT'); } catch (e) { raw.exec('ROLLBACK'); throw e; }
  },
};

const files = new Map<string, string>();
const Module = require('module');
const inert: any = new Proxy(function () {}, { get: (_t, k) => (k === '__esModule' ? false : k === Symbol.toPrimitive ? () => '' : inert), apply: () => inert });
const stubs: Record<string, any> = {
  'expo-sqlite': { openDatabaseAsync: async () => { if (failOpen-- > 0) throw new Error('cannot open'); return handle; } },
  'expo-file-system/legacy': {
    cacheDirectory: 'cache/', documentDirectory: 'doc/', EncodingType: { UTF8: 'utf8' },
    deleteAsync: async (d: string) => { for (const k of [...files.keys()]) if (k.startsWith(d)) files.delete(k); },
    makeDirectoryAsync: async () => {}, moveAsync: async () => {},
    writeAsStringAsync: async (uri: string, body: string) => { files.set(uri, body); },
  },
  'expo-sharing': { isAvailableAsync: async () => false },
};
const origLoad = Module._load;
Module._load = function (request: string, parent: any, ...rest: any[]) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  // Screen furniture the importer never touches: react-native, icons, hooks, UI kit.
  if (/^(react-native|expo-|@expo\/|@react-native|@sentry)/.test(request)
    || /(components\/(finance\/(ui|useMe|useFinanceTheme|notify)|ui)|friendlyError)$/.test(request)) return inert;
  return origLoad.call(this, request, parent, ...rest);
};
(globalThis as any).__DEV__ = false;

const L = require('./ledger') as typeof import('./ledger');
const IO = require('../utils/financeIO') as typeof import('../utils/financeIO');
const F = require('../utils/financeFormat') as typeof import('../utils/financeFormat');
const S = require('../app/finance/io') as typeof import('../app/finance/io');

const at = (y: number, m: number, d: number, h = 0) => new Date(y, m - 1, d, h).getTime();
const base = {
  user_id: 'u1', direction: 'lend' as const, name: 'Ramesh', mobile: null, interest_type: 'simple' as const,
  principal: 10000, rate: 2, rate_mode: 'percent' as const, period: 'monthly' as const,
  start_date: at(2026, 1, 5), end_date: null, notes: null,
};
const count = (t: string, w = '1=1') => (raw.prepare(`SELECT COUNT(*) n FROM ${t} WHERE ${w}`).get() as any).n;
const rejects = async (p: Promise<unknown>) => { try { await p; return ''; } catch (e: any) { return e.message as string; } };

const HEAD = ['Name', 'Mobile', 'Direction', 'InterestType', 'Principal', 'Rate', 'RateMode', 'Period', 'Remaining', 'Status', 'Notes', 'Created', 'Start', 'End', 'Updated', 'Payments'];
async function exportFor(user: string): Promise<string> {
  const ups = await L.listLedgerUpdatesForUser(user);
  await IO.exportCsv('t', HEAD, (await L.listLedger(user)).map(l => S.ledgerCsvRow(l, ups.filter(u => u.ledger_id === l.id))));
  return [...files.values()].pop()!;
}

(async () => {
  console.log('\nVault Finance — ledger store and CSV, on real SQLite\n');

  // ── opening ──
  eq('the first open fails and says so', await rejects(L.listLedger('u1')), 'cannot open');
  eq('…and the next try opens the book', await L.listLedger('u1'), []);

  // ── payments ──
  const a = await L.insertLedger(base);
  await L.addLedgerUpdate(a.id, 2000, 8000, 'cash');
  eq('a payment sets the balance', (await L.getLedger(a.id))!.remaining, 8000);
  failSql = /UPDATE ledger_entries/;
  eq('a payment that fails half way is reported', await rejects(L.addLedgerUpdate(a.id, 500, 7500, null)), 'disk full');
  failSql = null;
  eq('…and leaves nothing behind', [count('ledger_updates'), (await L.getLedger(a.id))!.remaining], [1, 8000]);
  eq('a payment on a deleted ledger is refused', await rejects(L.addLedgerUpdate('gone', 1, 1, null)), 'This ledger no longer exists.');
  eq('…with no orphan row', count('ledger_updates', "ledger_id = 'gone'"), 0);
  // Two at once: SQLite refuses a transaction inside another on one connection.
  await Promise.all([L.addLedgerUpdate(a.id, 100, 7900, null), L.addLedgerUpdate(a.id, 100, 7800, null)]);
  eq('two payments at the same moment both land', [count('ledger_updates'), (await L.getLedger(a.id))!.remaining], [3, 7800]);

  // ── editing the terms ──
  const terms = { ...base, principal: 15000 };
  await L.updateLedgerDetails(a.id, terms);
  eq('principal 10,000 → 15,000 after 2,200 back leaves 12,800', (await L.getLedger(a.id))!.remaining, 12800);
  await L.updateLedgerDetails(a.id, { ...terms, name: 'Ramesh K' });
  eq('editing only the name leaves the balance alone', (await L.getLedger(a.id))!.remaining, 12800);
  await L.updateLedgerDetails(a.id, { ...base, principal: 2000 });
  eq('a principal below what was repaid settles it, never negative',
    [(await L.getLedger(a.id))!.remaining, (await L.getLedger(a.id))!.status], [0, 'completed']);
  eq('editing a deleted ledger is refused', await rejects(L.updateLedgerDetails('gone', terms)), 'This ledger no longer exists.');
  const done = await L.insertLedger({ ...base, name: 'Settled', remaining: 0, status: 'completed', last_updated: at(2026, 3, 1) });
  await L.updateLedgerDetails(done.id, { ...base, name: 'Settled' });
  const after = (await L.getLedger(done.id))!;
  eq('a settled ledger keeps its settlement day, and stays settled', [after.last_updated, after.status, after.remaining], [at(2026, 3, 1), 'completed', 0]);

  // ── another account ──
  await L.insertLedger({ ...base, user_id: 'u2', name: 'Other account' });
  eq('payments are read per account', (await L.listLedgerUpdatesForUser('u2')).length, 0);
  eq('ledgers are read per account', (await L.listLedger('u2')).map(l => l.name), ['Other account']);

  // ── CSV round trip ──
  const note = 'మొదటి విడత, "నగదు"\nసాక్షి: సీత\r\n-- చివరి';
  await L.importLedgers([
    { ledger: { ...base, user_id: 'x', name: 'వెంకట రావు', mobile: '+919848022338', notes: note, principal: 100000.5, remaining: 60000.5, end_date: at(2027, 1, 5), created_at: at(2026, 1, 6), last_updated: at(2026, 4, 2) },
      payments: [{ received: 25000, at: at(2026, 2, 1) }, { received: 15000, at: at(2026, 4, 2) }] },
    { ledger: { ...base, user_id: 'x', name: '=HYPERLINK("http://evil","x")', direction: 'borrow', interest_type: 'compound', rate_mode: 'rupees', period: 'yearly', created_at: at(2026, 5, 1), last_updated: at(2026, 5, 1) }, payments: [] },
    { ledger: { ...base, user_id: 'x', name: "'-quoted", rate: 0, remaining: 0, status: 'completed', created_at: at(2026, 6, 1), last_updated: at(2026, 7, 9) }, payments: [{ received: 10000, at: at(2026, 7, 9) }] },
    { ledger: { ...base, user_id: 'x', name: 'Twin', created_at: at(2026, 8, 1), last_updated: at(2026, 8, 1) }, payments: [] },
    { ledger: { ...base, user_id: 'x', name: 'Twin', created_at: at(2026, 8, 1), last_updated: at(2026, 8, 1) }, payments: [] },
  ]);
  const csv = await exportFor('x');
  eq('the file starts with a UTF-8 mark, so Excel shows Telugu', csv.charCodeAt(0), 0xFEFF);
  eq('a formula is written as text', csv.includes(`"'=HYPERLINK(""http://evil"",""x"")"`), true);
  eq('a phone number is written as text', csv.includes("'+919848022338"), true);

  const strip = (rows: any[]) => rows.map(({ id: _i, user_id: _u, ...r }) => r).sort((p, q) => p.created_at - q.created_at || p.name.localeCompare(q.name));
  eq('import: every row', await S.importLedgerCsv('y', csv), { count: 5, skipped: 0, known: 0 });
  eq('the imported book is the exported book', strip(await L.listLedger('y')), strip(await L.listLedger('x')));
  const pays = async (u: string) => (await L.listLedgerUpdatesForUser(u)).map(p => [p.received, p.remaining, p.updated_at]);
  eq('…with its payments and their dates', await pays('y'), await pays('x'));
  eq('importing the same file again adds nothing', await S.importLedgerCsv('y', csv), { count: 0, skipped: 0, known: 5 });
  eq('importing into the book it came from adds nothing', await S.importLedgerCsv('x', csv), { count: 0, skipped: 0, known: 5 });
  eq('a file saved again by Excel (CRLF) reads the same', (await S.importLedgerCsv('crlf', csv.replace(/^\uFEFF/, '').replace(/(?<!\r)\n(?=[^\n]*,(lend|borrow),)/g, '\r\n'))).count, 5);

  // ── older and hand-made files ──
  const old = 'Name,Mobile,Direction,InterestType,Principal,Rate,RateMode,Period,Remaining,Status,Notes,Created\n'
    + 'Old Loan,,lend,simple,5000,2,percent,monthly,0,completed,,07/02/2026\n';
  eq('a file from before the Start column', await S.importLedgerCsv('old', old), { count: 1, skipped: 0, known: 0 });
  const o = (await L.listLedger('old'))[0];
  eq('…starts on its Created day, and is still settled', [F.fmtDate(o.start_date), o.remaining, o.status], ['07/02/2026', 0, 'completed']);
  eq('…and is skipped the second time', (await S.importLedgerCsv('old', old)).known, 1);

  const bad = HEAD.slice(0, 11).join(',') + '\n'
    + 'Good,,lend,simple,"1,00,000",2,percent,monthly,,running,\n'
    + ',,lend,simple,100,2,percent,monthly,,running,\n'
    + 'No principal,,lend,simple,abc,2,percent,monthly,,running,\n'
    + 'Half typed,,lend,simple,"12,5",2,percent,monthly,,running,\n'
    + 'Bad rate,,lend,simple,100,two,percent,monthly,,running,\n'
    + 'Bad rest,,lend,simple,100,2,percent,monthly,??,running,\n';
  eq('unreadable rows are counted, not guessed', await S.importLedgerCsv('bad', bad), { count: 1, skipped: 5, known: 0 });
  eq('…and the good one is right', (await L.listLedger('bad')).map(l => [l.name, l.principal, l.remaining]), [['Good', 100000, 100000]]);
  eq('columns in another order', (await S.importLedgerCsv('order', 'Principal,Name\n250,Sita\n')).count, 1);
  eq('…land in the right place', (await L.listLedger('order')).map(l => [l.name, l.principal]), [['Sita', 250]]);
  eq('a file cut off inside a quoted cell is refused',
    (await rejects(S.importLedgerCsv('cut', HEAD.join(',') + '\nA,,lend,simple,100,2,percent,monthly,,running,"half a no'))).startsWith('This file is damaged'), true);

  failSql = /INSERT INTO ledger_updates/;
  eq('an import that fails part-way is reported', await rejects(S.importLedgerCsv('half', csv)), 'disk full');
  failSql = null;
  eq('…and leaves nothing behind', count('ledger_entries', "user_id = 'half'"), 0);

  // ── the pieces ──
  eq('parseCsv is the inverse of toCsv',
    IO.parseCsv(IO.toCsv(['a', 'b'], [['=1+1', 'x,"y"\nz'], ["'=2", '@me'], ['-5', -5]])), [['a', 'b'], ['=1+1', 'x,"y"\nz'], ["'=2", '@me'], ['-5', '-5']]);
  eq('numbers stay numbers, negative ones too', IO.toCsv(['n'], [[-5]]), 'n\n-5');
  eq('parseDate reads what fmtDate writes, in the phone\'s zone', F.parseDate(F.fmtDate(at(2026, 12, 25, 23))), at(2026, 12, 25));
  eq('a day that does not exist is not a date', F.parseDate('31/02/2026'), null);
  eq('a control character cannot make the .xls unreadable', IO.toExcelXml('s', ['h'], [['a\u0001b']]).includes('>ab<'), true);

  if (failures) { console.log(`\n${failures} FAILED\n`); process.exit(1); }
  console.log('\nledger.selftest: all checks passed\n');
})().catch(e => { console.error(e); process.exit(1); });
