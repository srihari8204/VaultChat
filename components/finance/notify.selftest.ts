// components/finance/notify.selftest.ts — run: npx tsx components/finance/notify.selftest.ts
//
// Finance reminders, against a stand-in that accepts and refuses exactly what
// expo-notifications 0.32 does: a trigger without a `type` is an error (so every
// "once" reminder and every snooze used to schedule nothing), and a yearly month
// is 0–11 (so a December one used to be refused, and the rest came a month late).

process.env.TZ = 'Asia/Kolkata';

let failures = 0;
function eq(name: string, actual: unknown, expected: unknown) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok ? '' : `  (got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)})`}`);
}

const osAlerts = new Map<string, any>();
let granted = true, asked = 0, n = 0;
const T = { DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly', YEARLY: 'yearly', DATE: 'date' };
const notifications = {
  SchedulableTriggerInputTypes: T,
  getPermissionsAsync: async () => ({ granted }),
  requestPermissionsAsync: async () => { asked++; return { granted }; },
  scheduleNotificationAsync: async (r: any) => {
    const t = r.trigger;
    if (!t || !Object.values(T).includes(t.type)) throw new TypeError('The `trigger` object you provided is invalid.');
    if (t.type === T.YEARLY && !(t.month >= 0 && t.month <= 11)) throw new RangeError('month');
    const id = r.identifier ?? `os-${++n}`;
    osAlerts.set(id, { ...t, title: r.content.title, body: r.content.body });
    return id;
  },
  cancelScheduledNotificationAsync: async (id: string) => { osAlerts.delete(id); },
  getAllScheduledNotificationsAsync: async () => [...osAlerts.keys()].map(identifier => ({ identifier })),
};
let rows: any[] = [];
const reminders = {
  listRemindersOf: async (t: string, id: string) => rows.filter(r => r.ref_type === t && r.ref_id === id),
  deleteReminder: async (id: string) => { rows = rows.filter(r => r.id !== id); },
  setReminderNotif: async (id: string, notif: string) => { rows.find(r => r.id === id).notif_id = notif; },
};
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request: string, ...rest: any[]) {
  if (request === 'expo-notifications') return notifications;
  if (request.endsWith('db/reminders')) return reminders;
  return origLoad.call(this, request, ...rest);
};
const N = require('./notify') as typeof import('./notify');

(async () => {
  console.log('\nVault Finance — reminder alerts\n');
  const soon = Date.now() + 3600_000;
  const id = await N.scheduleReminder('Vault Finance', 'Collect', 'once', soon);
  eq('a one-off is scheduled for its own time', [!!id, osAlerts.get(id!)?.type, +osAlerts.get(id!)?.date], [true, 'date', soon]);

  // Monday 7 December 2026, 21:30 — in the past or the future, the pattern is the same.
  const anchor = new Date(2026, 11, 7, 21, 30).getTime();
  eq('daily', N.triggerFor('daily', anchor), { type: 'daily', hour: 21, minute: 30 });
  eq('weekly', N.triggerFor('weekly', anchor), { type: 'weekly', weekday: 2, hour: 21, minute: 30 });
  eq('monthly', N.triggerFor('monthly', anchor), { type: 'monthly', day: 7, hour: 21, minute: 30 });
  eq('yearly in December', N.triggerFor('yearly', anchor), { type: 'yearly', month: 11, day: 7, hour: 21, minute: 30 });
  eq('a repeat from last year keeps the time the user picked', N.triggerFor('daily', new Date(2020, 0, 1, 6, 5).getTime()), { type: 'daily', hour: 6, minute: 5 });
  for (const f of ['daily', 'weekly', 'monthly', 'yearly', 'once'] as const) eq(`${f} is accepted by the phone`, !!(await N.scheduleReminder('t', 'b', f, anchor)), true);

  // ── snooze leaves the repeat alone, and snoozing twice is still one alert ──
  osAlerts.clear();
  const rep = await N.scheduleReminder('t', 'b', 'monthly', anchor);
  await N.scheduleAt('t', 'b', soon, N.snoozeNotifId('r1'));
  await N.scheduleAt('t', 'b', soon + 1000, N.snoozeNotifId('r1'));
  eq('the repeat and one snooze', [...osAlerts.keys()], [rep, 'snooze-r1']);
  await N.cancelReminder({ id: 'r1', notif_id: rep });
  eq('cancelling a reminder cancels its snooze too', osAlerts.size, 0);

  // ── a deleted ledger stops alerting ──
  const row = (o: any) => ({ user_id: 'u', ref_type: null, ref_id: null, title: 'Collect', freq: 'monthly', next_at: anchor, status: 'active', notif_id: null, created_at: 0, ...o });
  const keep = await N.scheduleReminder('t', 'b', 'daily', anchor);
  rows = [row({ id: 'a', ref_type: 'ledger', ref_id: 'L1', notif_id: await N.scheduleReminder('t', 'b', 'daily', anchor) }), row({ id: 'b', ref_type: 'ledger', ref_id: 'L2', notif_id: keep })];
  await N.dropRemindersOf('ledger', 'L1');
  eq('only the deleted ledger\'s reminder goes', [rows.map(r => r.id), [...osAlerts.keys()]], [['b'], [keep]]);

  // ── alerts put back after a restore ──
  osAlerts.clear();
  rows = [
    row({ id: 'lost' }), row({ id: 'old-phone', notif_id: 'from-old-phone' }),
    row({ id: 'done', status: 'done' }), row({ id: 'past', freq: 'once', next_at: Date.now() - 1000 }),
  ];
  granted = false;
  eq('nothing while notifications are off, and it never asks', [await N.rearmReminders(rows), asked], [0, 0]);
  granted = true;
  eq('the two that should alert are put back', [await N.rearmReminders(rows), [...osAlerts.keys()]], [2, ['fin-lost', 'from-old-phone']]);
  eq('…and the new identifier is stored', rows[0].notif_id, 'fin-lost');
  eq('a second pass adds nothing', [await N.rearmReminders(rows), osAlerts.size], [0, 2]);

  if (failures) { console.log(`\n${failures} FAILED\n`); process.exit(1); }
  console.log('\nnotify.selftest: all checks passed\n');
})().catch(e => { console.error(e); process.exit(1); });
