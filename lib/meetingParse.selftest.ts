// Run: npx tsx lib/meetingParse.selftest.ts
//
// Guards the "When?" field of app/meeting-scheduler.tsx: the wrong day or the
// wrong hour is silent — the meeting is simply stored for another time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatDateTime, parseNaturalDate, whenFromPicker } from './meetingParse';

// Friday 25 December 2026, 10:30 local.
const NOW = new Date(2026, 11, 25, 10, 30);
const at = (y: number, mo: number, d: number, h: number, m = 0) => new Date(y, mo - 1, d, h, m).getTime();
const parse = (s: string) => parseNaturalDate(s, NOW)?.getTime() ?? null;

const cases: [string, number | null][] = [
  // The day number is not the hour ("28 o'clock" became the 29th at 4 AM).
  ['Dec 28 at 10am', at(2026, 12, 28, 10)],
  ['Mon, Dec 28 at 10:00 AM', at(2026, 12, 28, 10)],
  ['December 25 3:30pm', at(2026, 12, 25, 15, 30)],
  ['28 Dec 3pm', at(2026, 12, 28, 15)],
  ['2026-12-28 14:00', at(2026, 12, 28, 14)],
  ['Jan 5 at 2pm', at(2027, 1, 5, 14)],
  // "in 3 days" is not 3 o'clock.
  ['in 3 days', at(2026, 12, 28, 10)],
  ['in 3 days at 4pm', at(2026, 12, 28, 16)],
  ['in 2 hours', at(2026, 12, 25, 12, 30)],
  // It contains "tomorrow", which used to win.
  ['day after tomorrow 9am', at(2026, 12, 27, 9)],
  ['tomorrow at 3pm', at(2026, 12, 26, 15)],
  ['tonight at 9', at(2026, 12, 25, 21)],
  // The suggestion chips.
  ['Tomorrow 10am', at(2026, 12, 26, 10)],
  ['Friday 3pm', at(2027, 1, 1, 15)],
  ['Next Monday 9am', at(2026, 12, 28, 9)],
  ['Today 5pm', at(2026, 12, 25, 17)],
  ['Next Wednesday 2pm', at(2026, 12, 30, 14)],
  // Never a guess.
  ['28/12 10am', null],
  ['Feb 30', null],
  ['tomorrow 25:00', null],
  ['', null],
];
for (const [text, want] of cases) {
  assert.equal(parse(text), want, `"${text}" → ${parse(text) && new Date(parse(text)!)} (wanted ${want && new Date(want)})`);
}

// A picked date is stored as picked, whatever its label says.
const picked = new Date(2026, 11, 28, 10, 0);
assert.equal(whenFromPicker(picked).date, picked);
assert.equal(formatDateTime(picked, NOW), 'Mon, Dec 28 at 10:00 AM');
assert.equal(formatDateTime(new Date(2027, 11, 24, 0, 5), NOW), 'Fri, Dec 24 2027 at 12:05 AM');

// The screen must not read its own label back.
const screen = readFileSync(join(__dirname, '..', 'app', 'meeting-scheduler.tsx'), 'utf8');
assert.ok(!/useEffect\([^]*?parseNaturalDate/.test(screen), 'the When? box is re-parsed by an effect again');

console.log(`meetingParse.selftest: ${cases.length + 4} assertions passed`);
