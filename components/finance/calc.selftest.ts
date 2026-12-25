// components/finance/calc.selftest.ts — run: npx tsx components/finance/calc.selftest.ts
//
// The interest, status, period and repeat maths behind every Vault Finance
// screen. Each block names the wrong figure a lender would have seen.

// A fixed zone, so the local-date checks mean the same thing on every machine:
// India for the app's users, and it is 5:30 ahead of UTC, which is what makes a
// date read in the wrong zone land on the wrong day.
process.env.TZ = 'Asia/Kolkata';

import {
  daysBetween, interestFor, ledgerInterest, ledgerStatus, nextOccurrence, occursOn, periodRange, startOfDay, summarize,
} from './calc';
import type { LedgerEntry, LedgerUpdate } from '../../db/ledger';

let failures = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
}
const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();
const day = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${d.getHours()}:${d.getMinutes()}`; };

const NOW = at(2026, 12, 25, 11);
let seq = 0;
const loan = (o: Partial<LedgerEntry>): LedgerEntry => ({
  id: `l${++seq}`, user_id: 'u', direction: 'lend', name: 'Ramesh', mobile: null, interest_type: 'simple',
  principal: 10000, rate: 2, rate_mode: 'percent', period: 'monthly', start_date: at(2026, 1, 1), end_date: null,
  remaining: o.principal ?? 10000, status: 'running', notes: null, created_at: NOW, last_updated: NOW, ...o,
});
const paid = (l: LedgerEntry, received: number, when: number): LedgerUpdate =>
  ({ id: `p${++seq}`, ledger_id: l.id, received, remaining: 0, note: null, updated_at: when });

console.log('\nVault Finance — ledger maths\n');

// ── whole days ──
eq('the time of day a date was picked at earns nothing', daysBetween(at(2026, 1, 1, 23, 59), at(2026, 1, 2, 0, 1)), 1);
eq('same day is zero days', daysBetween(at(2026, 1, 1, 9), at(2026, 1, 1, 18)), 0);
eq('an end before the start is zero, not negative', daysBetween(at(2026, 1, 5), at(2026, 1, 1)), 0);

// ── interest ──
eq('simple: 10,000 at 24% for half a year', interestFor('simple', 10000, 24, 0.5).interest, 1200);
eq('compound for whole years is unchanged', Math.round(interestFor('compound', 10000, 10, 2).total), 12100);
const half = Math.round(interestFor('compound', 10000, 24, 0.5).interest * 100) / 100;   // as the screens round it
eq('compound for a part year is not less than simple', half, 1200);
eq('compound: 1.5 years is a year compounded, then half a year on it', Math.round(interestFor('compound', 10000, 10, 1.5).total), 11550);
eq('nothing before the start', interestFor('compound', 10000, 24, -1), { interest: 0, total: 10000 });
eq('an interest-free loan earns nothing', interestFor('simple', 10000, 0, 3), { interest: 0, total: 10000 });

// A loan with no end date always showed exactly one year of interest.
eq('open-ended: 31 days at 2% a month', ledgerInterest(loan({ start_date: at(2026, 1, 1) }), at(2026, 2, 1)).interest, 203.84);
eq('open-ended on the first day: nothing yet', ledgerInterest(loan({ start_date: at(2026, 1, 1, 18) }), at(2026, 1, 1, 20)).interest, 0);
eq('with an end date, up to that date', ledgerInterest(loan({ end_date: at(2027, 1, 1) }), at(2026, 2, 1)).days, 365);
eq('settled with no end date, up to the settlement day',
  ledgerInterest(loan({ status: 'completed', remaining: 0, last_updated: at(2026, 1, 11, 16) }), NOW).days, 10);

// ── status: 'overdue' was never worked out, so the count was always 0 ──
eq('past the end date with money left', ledgerStatus(loan({ end_date: at(2026, 12, 24, 23) }), NOW), 'overdue');
eq('due today is not overdue yet', ledgerStatus(loan({ end_date: at(2026, 12, 25, 1) }), NOW), 'running');
eq('settled is never overdue', ledgerStatus(loan({ end_date: at(2026, 1, 1), status: 'completed', remaining: 0 }), NOW), 'completed');
eq('no end date', ledgerStatus(loan({}), NOW), 'running');
eq('a stored "overdue" is not trusted', ledgerStatus(loan({ status: 'overdue' }), NOW), 'running');

// ── periods ──
eq('this month', [day(periodRange('month', NOW).from), day(periodRange('month', NOW).to)], ['2026-12-1 0:0', '2027-1-1 0:0']);
eq('this year', [day(periodRange('year', NOW).from), day(periodRange('year', NOW).to)], ['2026-1-1 0:0', '2027-1-1 0:0']);

// ── report totals ──
{
  const old = loan({ principal: 50000, remaining: 30000, start_date: at(2026, 3, 1) });
  const fresh = loan({ principal: 1000, remaining: 1000, start_date: at(2026, 12, 3), created_at: at(2026, 12, 3) });
  const owed = loan({ principal: 700, direction: 'borrow', remaining: 200, start_date: at(2026, 12, 4) });
  const all = [old, fresh, owed];
  const ups = [paid(old, 15000, at(2026, 12, 10)), paid(old, 5000, at(2026, 6, 10)), paid(owed, 500, at(2026, 12, 11))];
  const m = periodRange('month', NOW);
  const s = summarize(all, ups, m.from, m.to, NOW);
  eq('this month: only loans that started in it', [s.lent, s.borrowed], [1000, 700]);
  eq('money received this month on an older loan is this month\'s', s.collections, 15000);
  eq('money paid back on a borrowed loan is not a collection', s.collections < 15500, true);
  eq('outstanding covers the loans shown', s.outstanding, 1000);
  const a = summarize(all, ups, -Infinity, Infinity, NOW);
  eq('all time', [a.lent, a.collections, a.outstanding], [51000, 20000, 31000]);
  eq('lent = collected + outstanding over the whole book', a.lent, a.collections + a.outstanding);

  const imported = loan({ principal: 9000, remaining: 4000, start_date: at(2026, 12, 2) });
  eq('a repaid amount with no payment rows still counts', summarize([imported], [], m.from, m.to, NOW).collections, 5000);

  const rows = Array.from({ length: 1000 }, () => loan({ principal: 0.1, remaining: 0.1 }));
  eq('a thousand 10-paise loans add up exactly', summarize(rows, [], -Infinity, Infinity, NOW).lent, 100);

  const comp = loan({ interest_type: 'compound', rate: 10, period: 'yearly', end_date: at(2028, 1, 1), start_date: at(2026, 1, 1) });
  eq('a compound ledger is not totalled as simple', Math.round(summarize([comp], [], -Infinity, Infinity, NOW).pending), Math.round(ledgerInterest(comp, NOW).interest));
}

// ── repeating reminders ──
const anchor = at(2026, 12, 7, 9, 30);   // a Monday, 9:30
eq('daily: later today', day(nextOccurrence('daily', at(2026, 12, 1, 18), NOW)), '2026-12-25 18:0');
eq('daily: already gone off today', day(nextOccurrence('daily', anchor, NOW)), '2026-12-26 9:30');
eq('weekly keeps the weekday', day(nextOccurrence('weekly', anchor, NOW)), '2026-12-28 9:30');
eq('monthly keeps the day', day(nextOccurrence('monthly', anchor, NOW)), '2027-1-7 9:30');
eq('monthly on the 31st skips the short months', day(nextOccurrence('monthly', at(2027, 1, 31, 9), at(2027, 2, 1))), '2027-3-31 9:0');
eq('yearly', day(nextOccurrence('yearly', anchor, NOW)), '2027-12-7 9:30');
eq('a one-off is where it was put', nextOccurrence('once', anchor, NOW), anchor);
eq('occursOn: weekly', [occursOn('weekly', anchor, at(2026, 12, 14, 23)), occursOn('weekly', anchor, at(2026, 12, 15))], [true, false]);
eq('occursOn: monthly', [occursOn('monthly', anchor, at(2027, 5, 7)), occursOn('monthly', anchor, at(2027, 5, 8))], [true, false]);
eq('occursOn: once, whatever the time of day', [occursOn('once', anchor, at(2026, 12, 7, 23)), occursOn('once', anchor, at(2026, 12, 8))], [true, false]);
// Whatever freq: the next occurrence is never in the past, and is a day it occurs on.
for (const f of ['daily', 'weekly', 'monthly', 'yearly'] as const) {
  let bad = 0;
  for (let k = 0; k < 400; k++) {
    const now = at(2026, 1, 1, 13) + k * 86400000;
    const n = nextOccurrence(f, anchor, now);
    if (n < now || !occursOn(f, anchor, n) || startOfDay(n) > n) bad++;
  }
  eq(`${f}: 400 days in a row`, bad, 0);
}

if (failures) { console.log(`\n${failures} FAILED\n`); process.exit(1); }
console.log('\ncalc.selftest: all checks passed\n');
