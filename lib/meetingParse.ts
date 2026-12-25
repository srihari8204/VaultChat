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

// "March 20", "Jan 5", "December 25th"
const MONTH_DAY_RE = new RegExp(
  `(${MONTH_NAMES.join('|')}|${MONTH_SHORT.join('|')})\\s+(\\d{1,2})(?:st|nd|rd|th)?`, 'i'
);
// "in 2 hours", "in 3 days"
const IN_AMOUNT_RE = /\bin\s+(\d+)\s+(hour|hr|minute|min|day)s?\b/i;

// ── Natural Language Date Parser ─────────────────────────────────
// `now` is a parameter only so tests can pin the clock.
export function parseNaturalDate(input: string, now: Date = new Date()): Date | null {
  if (!input || !input.trim()) return null;
  const raw = input.trim().toLowerCase();
  let result: Date | null = null;

  // Helper: set time on a date from "3pm", "10am", "2:30pm", "14:00"
  function applyTime(date: Date, timeStr: string): Date {
    const d = new Date(date);
    // Match "3pm", "3:30pm", "10am", "14:00", "2:30 pm"
    const m = timeStr.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i);
    if (m) {
      let hours = parseInt(m[1], 10);
      const mins = m[2] ? parseInt(m[2], 10) : 0;
      const period = m[3]?.toLowerCase();
      if (period === 'pm' && hours < 12) hours += 12;
      if (period === 'am' && hours === 12) hours = 0;
      d.setHours(hours, mins, 0, 0);
    }
    return d;
  }

  // Extract time portion from the string. The numbers that belong to the date
  // ("dec 28", "in 3 days") are taken out first — otherwise the first number
  // found is the day, and "Dec 28 at 10am" is read as 28 o'clock.
  const timeMatch = raw.replace(MONTH_DAY_RE, ' ').replace(IN_AMOUNT_RE, ' ')
    .match(/(?:at\s+)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  const timeStr = timeMatch ? timeMatch[1] : null;

  // "today"
  if (/\btoday\b/.test(raw)) {
    result = new Date(now);
    if (timeStr) result = applyTime(result, timeStr);
    else result.setHours(now.getHours() + 1, 0, 0, 0);
    return result;
  }

  // "tonight"
  if (/\btonight\b/.test(raw)) {
    result = new Date(now);
    result.setHours(20, 0, 0, 0);
    if (timeStr) result = applyTime(result, timeStr);
    return result;
  }

  // "tomorrow"
  if (/\btomorrow\b/.test(raw)) {
    result = new Date(now);
    result.setDate(result.getDate() + 1);
    if (timeStr) result = applyTime(result, timeStr);
    else result.setHours(10, 0, 0, 0);
    return result;
  }

  // "day after tomorrow"
  if (/\bday after tomorrow\b/.test(raw)) {
    result = new Date(now);
    result.setDate(result.getDate() + 2);
    if (timeStr) result = applyTime(result, timeStr);
    else result.setHours(10, 0, 0, 0);
    return result;
  }

  // "in X hours/minutes/days"
  const inMatch = raw.match(IN_AMOUNT_RE);
  if (inMatch) {
    const amount = parseInt(inMatch[1], 10);
    const unit = inMatch[2].toLowerCase();
    result = new Date(now);
    if (unit.startsWith('hour') || unit.startsWith('hr')) {
      result.setHours(result.getHours() + amount);
    } else if (unit.startsWith('min')) {
      result.setMinutes(result.getMinutes() + amount);
    } else if (unit.startsWith('day')) {
      result.setDate(result.getDate() + amount);
      if (timeStr) result = applyTime(result, timeStr);
      else result.setHours(10, 0, 0, 0);
    }
    return result;
  }

  // "next <day>" or just "<day>"
  const dayPattern = /(?:(?:next|this)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)/i;
  const dayMatch = raw.match(dayPattern);
  if (dayMatch) {
    const targetDay = DAY_NAMES.findIndex(
      d => d.toLowerCase() === dayMatch[1].toLowerCase()
    );
    result = new Date(now);
    const currentDay = result.getDay();
    let daysAhead = targetDay - currentDay;
    // If "next" is explicitly stated, or if the day is today/past, go to next week
    if (daysAhead <= 0 || /\bnext\b/.test(raw)) {
      if (daysAhead <= 0) daysAhead += 7;
      if (/\bnext\b/.test(raw) && daysAhead < 7) daysAhead += 7;
      // Correct: if "next" and daysAhead was already 7+, don't double-add
      if (/\bnext\b/.test(raw) && daysAhead > 13) daysAhead -= 7;
    }
    result.setDate(result.getDate() + daysAhead);
    if (timeStr) result = applyTime(result, timeStr);
    else result.setHours(10, 0, 0, 0);
    return result;
  }

  // "March 20", "Jan 5 at 2pm", "December 25 3:30pm"
  const monthMatch = raw.match(MONTH_DAY_RE);
  if (monthMatch) {
    const monthIdx = [...MONTH_NAMES, ...MONTH_SHORT].findIndex(
      m => m.toLowerCase() === monthMatch[1].toLowerCase()
    ) % 12;
    const day = parseInt(monthMatch[2], 10);
    result = new Date(now.getFullYear(), monthIdx, day);
    // Roll to next year only for a day that has already gone. Comparing with
    // `now` did it for today's own date too (midnight is always before now).
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    if (result < today) result.setFullYear(result.getFullYear() + 1);
    if (timeStr) result = applyTime(result, timeStr);
    else result.setHours(10, 0, 0, 0);
    return result;
  }

  // Fallback: try native Date.parse
  const parsed = new Date(raw);
  if (!isNaN(parsed.getTime())) return parsed;

  return null;
}

// ── Format helpers ───────────────────────────────────────────────
export function formatDateTime(d: Date): string {
  const day = DAY_SHORT[d.getDay()];
  const month = MONTH_SHORT[d.getMonth()];
  const date = d.getDate();
  let hours = d.getHours();
  const mins = d.getMinutes().toString().padStart(2, '0');
  const ampm = hours >= 12 ? 'PM' : 'AM';
  if (hours > 12) hours -= 12;
  if (hours === 0) hours = 12;
  return `${day}, ${month} ${date} at ${hours}:${mins} ${ampm}`;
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
