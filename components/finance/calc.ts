// components/finance/calc.ts — the ledger maths every finance screen shares, so
// the calculator, ledger detail, dashboard and reports cannot drift apart.
// Pure: no React, no storage. All dates are read in the phone's local time.

import { simpleInterest, round2, type InterestResult, type InterestType } from '../../utils/interest';
import { periodRateToAnnualPct } from '../../utils/finance';
import { sumRupees } from '../../utils/money';
import type { LedgerStatus } from '../../constants/financeTheme';
import type { LedgerEntry, LedgerUpdate } from '../../db/ledger';

const DAY_MS = 86400000;

export const startOfDay = (ms: number) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/**
 * Whole calendar days from one local date to a later one (0 when `toMs` is the
 * same day or earlier). The screens show and pick dates only, so the time of
 * day a date happened to be picked at must not earn interest. Rounding keeps a
 * 23- or 25-hour day (where clocks change) at one day.
 */
export function daysBetween(fromMs: number, toMs: number): number {
  return Math.max(0, Math.round((startOfDay(toMs) - startOfDay(fromMs)) / DAY_MS));
}

/**
 * Interest on `principal` at `annualPct` over `years`.
 * Compound is compounded once a year; a part-year at the end earns simple
 * interest on the balance compounded so far. Raising to a fractional power
 * instead, P·(1+r)^t, comes out BELOW simple interest whenever t < 1.
 */
export function interestFor(type: InterestType, principal: number, annualPct: number, years: number): InterestResult {
  const t = years > 0 ? years : 0;
  if (type === 'simple') return simpleInterest(principal, annualPct, t);
  const r = annualPct / 100;
  const whole = Math.floor(t);
  const total = principal * Math.pow(1 + r, whole) * (1 + r * (t - whole));
  return { interest: total - principal, total };
}

/** Interest and total for a ledger, by whole days on a 365-day year: start date
 *  → end date, or → today when it has no end date (a settled one stops on the
 *  day it was settled). */
export function ledgerInterest(e: LedgerEntry, nowMs: number = Date.now()) {
  const annual = periodRateToAnnualPct(e.rate, e.rate_mode, e.period);
  const until = e.end_date ?? (e.status === 'completed' ? e.last_updated : nowMs);
  const days = daysBetween(e.start_date, until);
  const years = days / 365;
  const res = interestFor(e.interest_type, e.principal, annual, years);
  return { interest: round2(res.interest), total: round2(res.total), years, days, annual };
}

/** The status to show. 'overdue' depends on today's date, so it is never read
 *  from the row: not settled, and the end day has passed. */
export function ledgerStatus(e: Pick<LedgerEntry, 'status' | 'remaining' | 'end_date'>, nowMs: number = Date.now()): LedgerStatus {
  if (e.status === 'completed') return 'completed';
  if (e.end_date != null && e.remaining > 0 && e.end_date < startOfDay(nowMs)) return 'overdue';
  return 'running';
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
  const lent: number[] = [], borrowed: number[] = [], earned: number[] = [], pending: number[] = [];
  const collections: number[] = [], outstanding: number[] = [];
  let active = 0, overdue = 0, completed = 0;
  for (const l of ledgers) {
    const { interest } = ledgerInterest(l, nowMs);
    const status = ledgerStatus(l, nowMs);
    if (l.direction === 'lend') {
      lent.push(l.principal);
      (status === 'completed' ? earned : pending).push(interest);
      outstanding.push(l.remaining);
    } else borrowed.push(l.principal);
    if (status === 'running') active += 1;
    if (status === 'overdue') overdue += 1;
    if (status === 'completed') completed += 1;
  }
  const lentIds = new Set(all.filter(l => l.direction === 'lend').map(l => l.id));
  const recorded = new Map<string, number[]>();
  for (const u of updates) {
    if (!lentIds.has(u.ledger_id)) continue;
    recorded.set(u.ledger_id, [...(recorded.get(u.ledger_id) ?? []), u.received]);
    if (u.updated_at >= from && u.updated_at < to) collections.push(u.received);
  }
  // A ledger imported from a file without payment dates carries a repaid amount
  // but no payment rows. That part has no date of its own, so it counts on the
  // loan's start date.
  for (const l of ledgers) {
    if (l.direction !== 'lend') continue;
    const undated = sumRupees([l.principal, -l.remaining, ...(recorded.get(l.id) ?? []).map(n => -n)]);
    if (undated > 0) collections.push(undated);
  }
  return {
    lent: sumRupees(lent), borrowed: sumRupees(borrowed), earned: sumRupees(earned), pending: sumRupees(pending),
    collections: sumRupees(collections), outstanding: sumRupees(outstanding),
    active, overdue, completed, ledgers,
  };
}

// ── Dates that repeat ───────────────────────────────────────────────

export type RepeatFreq = 'once' | 'daily' | 'weekly' | 'monthly' | 'yearly';

/**
 * When a reminder next alerts, at or after `nowMs`. A repeating reminder is a
 * pattern read off its anchor — the time of day, plus the weekday, the day of
 * the month, or the day and month — which is exactly what the OS trigger built
 * in notify.ts repeats on. So the date shown is the date the alert fires.
 */
export function nextOccurrence(freq: RepeatFreq, anchorMs: number, nowMs: number = Date.now()): number {
  if (freq === 'once') return anchorMs;
  const a = new Date(anchorMs), n = new Date(nowMs);
  const at = (y: number, m: number, d: number) => new Date(y, m, d, a.getHours(), a.getMinutes(), 0, 0);
  const y = n.getFullYear(), m = n.getMonth(), d = n.getDate();
  if (freq === 'daily') {
    const t = at(y, m, d);
    return (t.getTime() >= nowMs ? t : at(y, m, d + 1)).getTime();
  }
  if (freq === 'weekly') {
    const ahead = (a.getDay() - n.getDay() + 7) % 7;
    const t = at(y, m, d + ahead);
    return (t.getTime() >= nowMs ? t : at(y, m, d + ahead + 7)).getTime();
  }
  if (freq === 'monthly') {
    // A month without that day (the 31st in April) is skipped, not moved.
    for (let k = 0; k < 24; k++) {
      const t = at(y, m + k, a.getDate());
      if (t.getDate() === a.getDate() && t.getTime() >= nowMs) return t.getTime();
    }
    return anchorMs;
  }
  for (let k = 0; k < 12; k++) {   // yearly; 29 Feb only comes round in leap years
    const t = at(y + k, a.getMonth(), a.getDate());
    if (t.getMonth() === a.getMonth() && t.getTime() >= nowMs) return t.getTime();
  }
  return anchorMs;
}

/** Whether a reminder alerts on the local day that contains `dayMs`. */
export function occursOn(freq: RepeatFreq, anchorMs: number, dayMs: number): boolean {
  const a = new Date(anchorMs), d = new Date(dayMs);
  if (freq === 'daily') return true;
  if (freq === 'weekly') return a.getDay() === d.getDay();
  if (freq === 'monthly') return a.getDate() === d.getDate();
  if (freq === 'yearly') return a.getDate() === d.getDate() && a.getMonth() === d.getMonth();
  return startOfDay(anchorMs) === startOfDay(dayMs);
}
