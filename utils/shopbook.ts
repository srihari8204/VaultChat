// utils/shopbook.ts — pure, dependency-free helpers for the SHOP BOOK mini-app.
// Kept out of the screen so the logic is testable and the screen stays thin.

export type ShopStatus = 'open' | 'busy' | 'closed' | 'holiday' | 'vacation';
export type OrderStatus =
  | 'pending' | 'accepted' | 'preparing' | 'packing' | 'ready'
  | 'collected' | 'completed' | 'rejected' | 'cancelled';
export type ItemAvailability =
  | 'pending' | 'available' | 'unavailable' | 'alternative';

// Legacy compat: pre-upgrade orders (and cached responses) used 'new'.
export function normalizeOrderStatus(s: string): OrderStatus {
  return (s === 'new' ? 'pending' : s) as OrderStatus;
}

// ── money ─────────────────────────────────────────────────────────
// Currency-aware (symbol comes from the shop's country config). formatINR
// remains for call sites that predate the tax engine.
export function formatMoney(n: number, symbol = '₹'): string {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  // Lakh grouping (1,00,000) is right for rupees only.
  const digits = Math.abs(v).toLocaleString(symbol === '₹' ? 'en-IN' : 'en-US', { maximumFractionDigits: 2 });
  return (v < 0 ? '-' : '') + symbol + digits;
}

export function formatINR(n: number): string {
  return formatMoney(n, '₹');
}

// The largest amount the backend's NUMERIC(10,2) money columns can hold.
export const MAX_AMOUNT = 99999999.99;

// Reads an amount as people type it: "1,200", "1,200.50", "₹ 1 200",
// "Rs. 450/-". Blank → 0. Anything else → NaN, so the caller can say so
// instead of silently saving 0. Commas count only as thousands separators
// (1,200 · 1,00,000); "12,50" is rejected rather than guessed at, and so is an
// amount too large to store.
export function parseAmount(s: string): number {
  const v = String(s ?? '').replace(/\s/g, '').replace(/^(₹|rs\.?|inr|[$€£¥])/i, '').replace(/\/-$/, '');
  if (!v) return 0;
  if (!/^(\d+|\d{1,3}(,\d{2,3})*,\d{3})(\.\d*)?$|^\.\d+$/.test(v)) return NaN;
  const n = Number(v.replace(/,/g, ''));
  return n <= MAX_AMOUNT ? n : NaN;
}

// ── distance ──────────────────────────────────────────────────────
export function formatDistance(km?: number | null): string {
  if (km == null || !Number.isFinite(km)) return '';
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(1)} km`;
}

// ── open / closed ─────────────────────────────────────────────────
// Times are "HH:MM" 24h strings. `nowMins` defaults to the current local time.
export function minsOfDay(hhmm: string): number | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm?.trim() ?? '');
  if (!m) return null;
  const h = +m[1], mm = +m[2];
  if (h > 23 || mm > 59) return null;
  return h * 60 + mm;
}

export interface OpenState {
  isOpen: boolean;
  // "Open now" | "Closing in 20 min" | "Lunch break" | "Opens at 08:00"
  // | "Opens tomorrow" | "On holiday" | "Closed"
  label: string;
  tone: 'open' | 'soon' | 'closed';
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export interface ShopTimings {
  openTime: string;
  closeTime: string;
  status: ShopStatus;
  weeklyHoliday?: string;   // e.g. 'sun'
  lunchStart?: string;      // HH:MM, '' = none
  lunchEnd?: string;
}

// Now accepts a shop-like object so lunch-break + weekly-holiday are honoured.
// `now` is injectable for tests.
export function shopOpenState(s: ShopTimings, now?: Date): OpenState {
  if (s.status === 'closed') return { isOpen: false, label: 'Closed', tone: 'closed' };
  if (s.status === 'holiday') return { isOpen: false, label: 'On holiday', tone: 'closed' };
  if (s.status === 'vacation') return { isOpen: false, label: 'On vacation', tone: 'closed' };
  const d = now ?? new Date();
  const nowMins = d.getHours() * 60 + d.getMinutes();
  const today = DAYS[d.getDay()];

  // Weekly holiday → closed today; if it opens tomorrow, say so.
  if (s.weeklyHoliday && s.weeklyHoliday.toLowerCase() === today) {
    return { isOpen: false, label: 'On holiday', tone: 'closed' };
  }

  const o = minsOfDay(s.openTime), c = minsOfDay(s.closeTime);
  if (o == null || c == null) {
    return s.status === 'busy'
      ? { isOpen: true, label: 'Busy', tone: 'soon' }
      : { isOpen: true, label: 'Open now', tone: 'open' };
  }

  // Lunch break window (if set) — shop is temporarily closed.
  const ls = s.lunchStart ? minsOfDay(s.lunchStart) : null;
  const le = s.lunchEnd ? minsOfDay(s.lunchEnd) : null;
  if (ls != null && le != null && nowMins >= ls && nowMins < le) {
    return { isOpen: false, label: `Lunch break · back ${s.lunchEnd}`, tone: 'soon' };
  }

  // Handle shops that close after midnight (close < open).
  const within = c >= o ? (nowMins >= o && nowMins < c) : (nowMins >= o || nowMins < c);
  if (!within) {
    // Before opening today → "Opens at"; after closing → "Opens tomorrow".
    if (nowMins < o) return { isOpen: false, label: `Opens at ${s.openTime}`, tone: 'closed' };
    return { isOpen: false, label: 'Opens tomorrow', tone: 'closed' };
  }
  const minsToClose = (c - nowMins + 1440) % 1440;
  if (minsToClose <= 30) return { isOpen: true, label: `Closing in ${minsToClose} min`, tone: 'soon' };
  if (s.status === 'busy') return { isOpen: true, label: 'Busy', tone: 'soon' };
  return { isOpen: true, label: 'Open now', tone: 'open' };
}

// ── order status → customer-facing label / progress ───────────────
export const ORDER_STEPS: OrderStatus[] = [
  'pending', 'accepted', 'preparing', 'packing', 'ready', 'collected', 'completed',
];

export function orderStatusLabel(s: OrderStatus): string {
  switch (s) {
    case 'pending':    return 'Order placed';
    case 'accepted':   return 'Accepted';
    case 'preparing':  return 'Preparing';
    case 'packing':    return 'Packing';
    case 'ready':      return 'Ready to collect';
    case 'collected':  return 'Collected';
    case 'completed':  return 'Completed';
    case 'rejected':   return 'Rejected';
    case 'cancelled':  return 'Cancelled';
  }
}

// Progress 0..1 along the happy path (terminal failures = 0).
export function orderProgress(s: OrderStatus): number {
  if (s === 'cancelled' || s === 'rejected') return 0;
  const i = ORDER_STEPS.indexOf(s);
  return i < 0 ? 0 : i / (ORDER_STEPS.length - 1);
}

// The next status an owner can advance an order to (null when the next move
// is a decision — accept/reject from pending — or the state is terminal).
export function nextOrderStatus(s: OrderStatus): OrderStatus | null {
  switch (s) {
    case 'accepted':  return 'preparing';
    case 'preparing': return 'packing';
    case 'packing':   return 'ready';
    case 'ready':     return 'collected';
    default:          return null;
  }
}

// ── cancellation windows (spec: order-management / cancellation) ──
export function canCustomerCancel(s: OrderStatus): boolean {
  return s === 'pending';
}

export function canOwnerCancel(s: OrderStatus): boolean {
  return s === 'pending' || s === 'accepted' || s === 'preparing';
}

// The six rejection reason codes (must match the backend's table).
export const REJECT_REASONS: { code: string; label: string }[] = [
  { code: 'out_of_stock',  label: 'Out of Stock' },
  { code: 'shop_closed',   label: 'Shop Closed' },
  { code: 'quantity',      label: 'Quantity Not Available' },
  { code: 'outside_hours', label: 'Outside Business Hours' },
  { code: 'technical',     label: 'Technical Issue' },
  { code: 'other',         label: 'Other' },
];

// ── order timeline ────────────────────────────────────────────────
export interface TimelineEvent { status: OrderStatus; note: string; at: string }

// ── cart ──────────────────────────────────────────────────────────
export interface CartItem {
  key: string;   // client id
  name: string;
  brand: string;
  qty: number;
  price: number;
  note: string;
  unit?: string;        // from the catalog product, when known
  taxPercent?: number;  // snapshotted onto the order line for invoicing
}

export function cartTotal(items: CartItem[]): number {
  return items.reduce((sum, it) => sum + (it.price || 0) * (it.qty || 0), 0);
}

export function clientKey(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
}

// ── Phase 2 ───────────────────────────────────────────────────────
export interface CouponLike { kind: 'percent' | 'flat'; value: number; minOrder: number }

// Client-side preview of a coupon's discount (server re-validates on place).
export function couponDiscount(subtotal: number, coupon?: CouponLike | null): number {
  if (!coupon || subtotal < coupon.minOrder) return 0;
  const d = coupon.kind === 'percent' ? (subtotal * coupon.value) / 100 : coupon.value;
  return Math.round(Math.min(d, subtotal) * 100) / 100;
}

// `symbol` is the currency of the shop that issued the coupon.
export function couponLabel(c: CouponLike & { code?: string }, symbol = '₹'): string {
  const off = c.kind === 'percent' ? `${c.value}% off` : `${formatMoney(c.value, symbol)} off`;
  const min = c.minOrder > 0 ? ` over ${formatMoney(c.minOrder, symbol)}` : '';
  return `${off}${min}`;
}

// ★★★★☆ for a 0–5 rating.
export function starText(rating: number): string {
  const full = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
  return '★★★★★'.slice(0, full) + '☆☆☆☆☆'.slice(0, 5 - full);
}

export function loyaltyTier(points: number): string {
  if (points >= 500) return 'Gold';
  if (points >= 150) return 'Silver';
  return 'Bronze';
}

// ── bulk catalog paste ────────────────────────────────────────────
export interface ParsedProduct { name: string; brand: string; unit: string; price: number }

// Parse a pasted product list. One product per line. Accepts either:
//   "Aashirvaad Atta 5kg 285"                (name … trailing price)
//   "Pressure Cooker 5L ₹1,450"              (the price may carry a currency
//                                             mark, thousands commas or "/-")
//   "Aashirvaad Atta, Aashirvaad, 5kg, 285"  (name, brand, unit, price — commas)
//   "Tata Salt, 20"                          (name, price)
const TRAILING_PRICE =
  /^(.*?)(?:\s+|\s*(?=[₹$€£¥]))((?:₹|rs\.?|inr|[$€£¥])?\s*(?:\d{1,3}(?:,\d{2,3})*,\d{3}|\d+)(?:\.\d+)?(?:\s*\/-)?)$/i;
// The comma format ending in a price with thousands commas: "…, 32inch, 12,500".
const CSV_GROUPED_PRICE =
  /^(.*?),\s+((?:₹|rs\.?|inr|[$€£¥])?\s*\d{1,3}(?:,\d{2,3})*,\d{3}(?:\.\d+)?(?:\s*\/-)?)$/i;

export function parseBulkProducts(text: string): ParsedProduct[] {
  const out: ParsedProduct[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let name = '', brand = '', unit = '', price = 0;
    // A comma inside the trailing price ("1,450") is a thousands separator, not
    // a field separator — it used to split the line into name "… 1", price 450.
    const m = TRAILING_PRICE.exec(line);
    if (m && !m[1].includes(',')) {
      name = m[1].trim(); price = parseAmount(m[2]);
    } else if (line.includes(',')) {
      let p = line.split(',').map((x) => x.trim());
      // Fields separated by ", " and a last number whose own commas have no
      // space: those are thousands separators. (With no spaces anywhere —
      // "Eggs,Farm,12,500" — it cannot be told apart from unit 12, price 500,
      // and is left as fields.)
      const g = CSV_GROUPED_PRICE.exec(line);
      if (g && !/,\S/.test(g[1])) p = [...g[1].split(',').map((x) => x.trim()), g[2]];
      name = p[0] ?? '';
      const last = parseAmount(p[p.length - 1] ?? '');
      if (p.length >= 2 && Number.isFinite(last)) {
        price = last;
        if (p.length >= 3) brand = p[1];
        if (p.length >= 4) unit = p[2];
      } else {
        brand = p[1] ?? '';
        unit = p[2] ?? '';
      }
    } else {
      name = line;
    }
    if (name) out.push({ name, brand, unit, price: Number.isFinite(price) ? price : 0 });
  }
  return out;
}

export default {};
