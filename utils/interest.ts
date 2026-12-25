// utils/interest.ts — pure interest math + INR formatting (no side effects; unit-testable).

export type InterestType = 'simple' | 'compound';

export interface InterestResult {
  interest: number;
  total: number;
}

/** SI = (P × R × T) / 100 ; total = P + SI */
export function simpleInterest(principal: number, ratePct: number, years: number): InterestResult {
  const interest = (principal * ratePct * years) / 100;
  return { interest, total: principal + interest };
}

/** Round to 2 decimals for consistent display + storage. */
export function round2(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/** Indian-locale currency (₹, lakh/crore grouping). Falls back if Intl is missing. */
export function formatINR(amount: number): string {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(amount);
  } catch {
    return '₹' + round2(amount).toLocaleString('en-IN');
  }
}
