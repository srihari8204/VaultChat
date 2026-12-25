// components/finance/calc.ts — the ledger maths every finance screen shares, so
// the calculator, ledger detail, dashboard and reports cannot drift apart.

import { simpleInterest, round2, type InterestResult, type InterestType } from '../../utils/interest';
import { periodRateToAnnualPct } from '../../utils/finance';
import type { LedgerStatus } from '../../constants/financeTheme';
import type { LedgerEntry, LedgerUpdate } from '../../db/ledger';

const YEAR_MS = 365 * 86400000;

const startOfDay = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/**
 * Interest on `principal` at `annualPct` over `years`.
 * Compound is compounded once a year; a part-year at the end earns simple
 * interest on the balance compounded so far. Raising to a fractional power
 * instead, P·(1+r)^t, comes out BELOW simple interest whenever t < 1.
 */
export function interestFor(type: InterestType, principal: number, annualPct: number, years: number): InterestResult {
  if (type === 'simple') return simpleInterest(principal, annualPct, years);
  const r = annualPct / 100;
  const whole = Math.floor(years);
  const total = principal * Math.pow(1 + r, whole) * (1 + r * (years - whole));
  return { interest: total - principal, total };
}

/** Interest and total for a ledger: start date → end date, or → today when it
 *  has no end date (a settled one stops at the moment it was settled). */
export function ledgerInterest(e: LedgerEntry, nowMs: number = Date.now()) {
  const annual = periodRateToAnnualPct(e.rate, e.rate_mode, e.period);
  const until = e.end_date ?? (e.status === 'completed' ? e.last_updated : nowMs);
  const years = Math.max(0, (until - e.start_date) / YEAR_MS);
  const res = interestFor(e.interest_type, e.principal, annual, years);
  return { interest: round2(res.interest), total: round2(res.total), years, annual };
}

/** The status to show. Nothing writes 'overdue' to the row (it depends on
 *  today's date), so it is derived: not settled and the end day has passed. */
export function ledgerStatus(e: Pick<LedgerEntry, 'status' | 'remaining' | 'end_date'>, nowMs: number = Date.now()): LedgerStatus {
  if (e.status === 'completed') return 'completed';
  if (e.end_date != null && e.remaining > 0 && e.end_date < startOfDay(nowMs)) return 'overdue';
  return e.status;
}

export type ReportPeriod = 'month' | 'year' | 'all';

/** [from, to) of the current calendar month / year, in local time. */
export function periodRange(p: ReportPeriod, nowMs: number = Date.now()): { from: number; to: number } {
  const d = new Date(nowMs);
  if (p === 'month') return { from: new Date(d.getFullYear(), d.getMonth(), 1).getTime(), to: new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime() };
  if (p === 'year') return { from: new Date(d.getFullYear(), 0, 1).getTime(), to: new Date(d.getFullYear() + 1, 0, 1).getTime() };
  return { from: -Infinity, to: Infinity };
}

export interface LedgerSummary {
  lent: number; borrowed: number; earned: number; pending: number;
  collections: number; outstanding: number;
  active: number; overdue: number; completed: number;
  ledgers: LedgerEntry[];
}

/**
 * Totals for the period [from, to). Loans count by their start date; payments
 * count by the date they were recorded, whichever loan they belong to — money
 * received this month on a loan that began earlier is still this month's.
 */
export function summarize(all: LedgerEntry[], updates: LedgerUpdate[], from: number, to: number, nowMs: number = Date.now()): LedgerSummary {
  const ledgers = all.filter(l => l.start_date >= from && l.start_date < to);
  const acc: LedgerSummary = { lent: 0, borrowed: 0, earned: 0, pending: 0, collections: 0, outstanding: 0, active: 0, overdue: 0, completed: 0, ledgers };
  for (const l of ledgers) {
    const { interest } = ledgerInterest(l, nowMs);
    const status = ledgerStatus(l, nowMs);
    if (l.direction === 'lend') {
      acc.lent += l.principal;
      if (status === 'completed') acc.earned += interest; else acc.pending += interest;
      acc.outstanding += l.remaining;
    } else acc.borrowed += l.principal;
    if (status === 'running') acc.active += 1;
    if (status === 'overdue') acc.overdue += 1;
    if (status === 'completed') acc.completed += 1;
  }
  const lentIds = new Set(all.filter(l => l.direction === 'lend').map(l => l.id));
  const recorded = new Map<string, number>();
  for (const u of updates) {
    if (!lentIds.has(u.ledger_id)) continue;
    recorded.set(u.ledger_id, (recorded.get(u.ledger_id) ?? 0) + u.received);
    if (u.updated_at >= from && u.updated_at < to) acc.collections += u.received;
  }
  // A ledger imported from CSV carries a repaid amount but no payment rows. That
  // part has no date of its own, so it counts on the loan's start date.
  for (const l of ledgers) {
    const undated = l.direction === 'lend' ? l.principal - l.remaining - (recorded.get(l.id) ?? 0) : 0;
    if (undated > 0) acc.collections += undated;
  }
  return acc;
}
