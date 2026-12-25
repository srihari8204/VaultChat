// lib/meetingParse.ts — the "When?" field of the meeting scheduler.
//
// The field has two inputs: text the user types ("tomorrow at 3pm") and a date
// picked in the calendar / time picker. Only typed text goes through the
// parser. A picked Date is kept exactly as picked; the text box just shows it.
// The screen used to format the picked date into the box and re-parse that
// text, which read the day number as the hour ("Dec 28 at 10:00 AM" became
// Dec 29, 4:00 AM).
//
// No React Native imports, so this runs under plain node for testing.

// ── Day / Month names ────────────────────────────────────────────
export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
export const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
export const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
export const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const MONTH_ALT = [...MONTH_NAMES, 'Sept', ...MONTH_SHORT].join('|');
const monthIndex = (name: string) =>
  MONTH_SHORT.findIndex(m => m.toLowerCase() === name.slice(0, 3).toLowerCase());

// "2026-12-28" — read as a local date. (new Date('2026-12-28') is UTC midnight,
// which is the day before for anyone west of Greenwich.)
const ISO_DATE_RE = /\b(\d{4})-(\d{1,2})-(\d{1,2})(?:t|\b)/;
// "March 20", "Jan 5", "December 25th", "Dec 28 2027". The day must not be the
// start of a time: in "28th December 3pm" the 3 belongs to "3pm".
const MONTH_DAY_RE = new RegExp(
  `\\b(${MONTH_ALT})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?!\\s*(?:am|pm|:\\d))\\b(?:\\s+(20\\d{2})\\b)?`, 'i'
);
// "28 Dec", "5th of January 2027". The day has to start a word of its own (the
// text is space-padded), so the minutes of "10:30 Dec 28" are not taken for it.
const DAY_MONTH_RE = new RegExp(
  `\\s(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MONTH_ALT})\\b\\.?(?:\\s+(20\\d{2})\\b)?`, 'i'
);
// "in 2 hours", "in 3 days", "in 2 weeks"
const IN_AMOUNT_RE = /\bin\s+(\d+)\s+(hour|hr|minute|min|day|week|wk)s?\b/i;
// "next monday", "this fri", "saturday"
const WEEKDAY_RE = /\b(?:(next|this)\s+)?(monday|mon|tuesday|tues|tue|wednesday|wed|thursday|thurs|thur|thu|friday|fri|saturday|sat|sunday|sun)\b/i;

const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

// `bare` is a number with nothing to mark it as a time ("tomorrow 5"); it only
// counts as one next to a recognised date. `meridiem` is whether am/pm was said.
type TimeOfDay = { h: number; m: number; bare: boolean; meridiem: boolean };

// Take the time of day out of `text` (which already has its date removed).
// 'invalid' is an impossible time: "25:00", "9:75", "13am".
function takeTime(text: string): { time: TimeOfDay | 'invalid' | null; rest: string } {
  const cut = (m: RegExpMatchArray) => text.slice(0, m.index!) + ' ' + text.slice(m.index! + m[0].length);
  let m: RegExpMatchArray | null;

  if ((m = text.match(/\b(?:at\s+)?(noon|midnight)\b/))) {
    return { time: { h: m[1] === 'noon' ? 12 : 0, m: 0, bare: false, meridiem: true }, rest: cut(m) };
  }
  // "3pm", "3:30 pm", "12am"
  if ((m = text.match(/\b(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/))) {
    let h = parseInt(m[1], 10);
    const mins = m[2] ? parseInt(m[2], 10) : 0;
    if (h < 1 || h > 12 || mins > 59) return { time: 'invalid', rest: cut(m) };
    if (m[3] === 'pm' && h < 12) h += 12;
    if (m[3] === 'am' && h === 12) h = 0;
    return { time: { h, m: mins, bare: false, meridiem: true }, rest: cut(m) };
  }
  // "14:00", "9:05"
  if ((m = text.match(/\b(?:at\s+)?(\d{1,2}):(\d{2})\b/))) {
    const h = parseInt(m[1], 10), mins = parseInt(m[2], 10);
    if (h > 23 || mins > 59) return { time: 'invalid', rest: cut(m) };
    return { time: { h, m: mins, bare: false, meridiem: false }, rest: cut(m) };
  }
  // "at 5", or a bare "17"
  if ((m = text.match(/\b(at\s+)?(\d{1,2})\b/))) {
    const h = parseInt(m[2], 10);
    if (h > 23) return { time: 'invalid', rest: cut(m) };
    return { time: { h, m: 0, bare: !m[1], meridiem: false }, rest: cut(m) };
  }
  return { time: null, rest: text };
}

// ── Natural Language Date Parser ─────────────────────────────────
// Returns null rather than a guess: a number it cannot place ("28/12 10am",
// "Friday the 13th"), a date that does not exist ("Feb 30") and an impossible
// time all come back as "could not parse".
// `now` is a parameter only so tests can pin the clock.
export function parseNaturalDate(input: string, now: Date = new Date()): Date | null {
  if (!input || !input.trim()) return null;
  let text = ' ' + input.trim().toLowerCase().replace(/,/g, ' ').replace(/\b([ap])\.m\.?/g, '$1m') + ' ';
  const cut = (m: RegExpMatchArray) => { text = text.slice(0, m.index!) + ' ' + text.slice(m.index! + m[0].length); };

  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  // A real calendar day, or null ("Feb 30", month 13).
  const ymd = (y: number, mo: number, d: number): Date | null => {
    if (mo < 0 || mo > 11 || d < 1) return null;
    const r = new Date(y, mo, d);
    return r.getMonth() === mo && r.getDate() === d ? r : null;
  };
  const addDays = (n: number) => { const r = new Date(today); r.setDate(r.getDate() + n); return r; };
  const monthDay = (mo: number, d: number, year?: string): Date | null => {
    if (year) return ymd(parseInt(year, 10), mo, d);
    // No year given: this year, or next year once the day has gone. Today's own
    // date stays this year (comparing with `now` used to push it a year out).
    for (const y of [now.getFullYear(), now.getFullYear() + 1]) {
      const r = ymd(y, mo, d);
      if (r && r >= today) return r;
    }
    return null;
  };

  // ── 1. The date. Its text is removed so that none of its numbers can be read
  //       as the time ("Dec 28 at 10am" used to be 28 o'clock).
  let day: Date | null = null;         // local midnight of the chosen day
  let exact: Date | null = null;       // "in 2 hours": an instant, no time of day
  let defaultHour = 10;
  let evening = false;                 // "tonight at 9" means 9pm
  let m: RegExpMatchArray | null;

  if ((m = text.match(ISO_DATE_RE))) {
    day = ymd(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
    if (!day) return null;
    cut(m);
  } else if ((m = text.match(DAY_MONTH_RE))) {
    day = monthDay(monthIndex(m[2]), parseInt(m[1], 10), m[3]);
    if (!day) return null;
    cut(m);
  } else if ((m = text.match(MONTH_DAY_RE))) {
    day = monthDay(monthIndex(m[1]), parseInt(m[2], 10), m[3]);
    if (!day) return null;
    cut(m);
  } else if ((m = text.match(/\bday after tomorrow\b/))) {
    // Before "tomorrow", which it contains.
    day = addDays(2); cut(m);
  } else if ((m = text.match(/\btomorrow\b/))) {
    day = addDays(1); cut(m);
  } else if ((m = text.match(/\btonight\b/))) {
    day = addDays(0); defaultHour = 20; evening = true; cut(m);
  } else if ((m = text.match(/\btoday\b/))) {
    day = addDays(0); defaultHour = -1; cut(m);
  } else if ((m = text.match(IN_AMOUNT_RE))) {
    const amount = parseInt(m[1], 10);
    const unit = m[2].toLowerCase();
    // Hours and minutes are elapsed time, so they are added to the instant and
    // not to the wall-clock fields (which skip or repeat an hour when the
    // clocks change).
    if (unit.startsWith('h')) exact = new Date(now.getTime() + amount * HOUR_MS);
    else if (unit.startsWith('min')) exact = new Date(now.getTime() + amount * MINUTE_MS);
    else day = addDays(unit.startsWith('w') ? amount * 7 : amount);
    cut(m);
  } else if ((m = text.match(WEEKDAY_RE))) {
    const name = m[2].slice(0, 3);
    const target = DAY_SHORT.findIndex(d => d.toLowerCase() === name);
    // The first such day after today (a week on if it is today).
    let ahead = (target - today.getDay() + 7) % 7 || 7;
    // "next Friday" said on a Monday is the Friday of the following week; said
    // on a Saturday it is simply the coming one. Weeks run Monday to Sunday.
    const weekPos = (d: number) => (d + 6) % 7;
    if (m[1] === 'next' && weekPos(target) > weekPos(today.getDay())) ahead += 7;
    day = addDays(ahead);
    cut(m);
  }

  // ── 2. The time of day, from what is left.
  const taken = takeTime(text);
  if (taken.time === 'invalid') return null;
  const time = taken.time;
  // A bare number is a time only beside a day ("tomorrow 5"); alone it is not
  // something this can place.
  if (time?.bare && !day) return null;
  // Digits still unread ("28/12", "the 13th", a second time) mean the text says
  // something this did not understand — do not guess around it.
  if (/\d/.test(taken.rest)) return null;

  if (exact) return time ? null : exact;

  if (!day) {
    // A time alone ("5pm"): today if it is still to come, otherwise tomorrow.
    if (!time) return null;
    const r = new Date(today);
    r.setHours(time.h, time.m, 0, 0);
    if (r.getTime() <= now.getTime()) { r.setDate(r.getDate() + 1); r.setHours(time.h, time.m, 0, 0); }
    return r;
  }

  const result = new Date(day);
  if (time) {
    const h = evening && !time.meridiem && time.h < 12 ? time.h + 12 : time.h;
    result.setHours(h, time.m, 0, 0);
  } else if (defaultHour < 0) {
    // "today" with no time: the top of the next hour.
    result.setHours(now.getHours() + 1, 0, 0, 0);
  } else {
    result.setHours(defaultHour, 0, 0, 0);
  }
  return result;
}

// ── Format helpers ───────────────────────────────────────────────
// The year is shown only when it is not the current one — "Dec 24" typed on
// Dec 25 means next year, and without the year that was invisible.
export function formatDateTime(d: Date, now: Date = new Date()): string {
  const day = DAY_SHORT[d.getDay()];
  const month = MONTH_SHORT[d.getMonth()];
  const date = d.getDate();
  const year = d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`;
  let hours = d.getHours();
  const mins = d.getMinutes().toString().padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  if (hours > 12) hours -= 12;
  if (hours === 0) hours = 12;
  return `${day}, ${month} ${date}${year} at ${hours}:${mins} ${ampm}`;
}

// ── The "When?" field ────────────────────────────────────────────
/** What the text box shows and the date it stands for. */
export interface WhenValue { text: string; date: Date | null }

/** The user typed (or tapped a suggestion): the text is what gets parsed. */
export function whenFromText(text: string, now: Date = new Date()): WhenValue {
  return { text, date: text.trim() ? parseNaturalDate(text, now) : null };
}

/** The user picked in the calendar / time picker: the Date is kept as-is and
 *  the text is only its label — it is never parsed back. */
export function whenFromPicker(picked: Date): WhenValue {
  return { text: formatDateTime(picked), date: picked };
}

export default {};
