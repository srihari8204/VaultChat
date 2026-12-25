// components/finance/notify.ts — thin wrapper over expo-notifications for the
// finance reminders. Supports one-shot and truly recurring local notifications
// (daily / weekly / monthly / yearly) via calendar triggers.

import * as Notifications from 'expo-notifications';
import {
  listRemindersOf, deleteReminder, setReminderNotif, type Reminder, type ReminderFreq,
} from '../../db/reminders';

let _asked = false;
let _rearming = false;

export async function ensureNotifyPermission(): Promise<boolean> {
  try {
    const cur = await Notifications.getPermissionsAsync();
    if (cur.granted) return true;
    if (_asked) return false;
    _asked = true;
    const req = await Notifications.requestPermissionsAsync();
    return req.granted;
  } catch { return false; }
}

/** Build the expo-notifications trigger for a frequency anchored at `at`. */
export function triggerFor(freq: ReminderFreq, at: number): Notifications.SchedulableNotificationTriggerInput {
  const T = Notifications.SchedulableTriggerInputTypes;
  // A repeat is a pattern read off the time the user picked, even one already
  // past — clamping it to "now" would repeat on today's date and time instead.
  const d = new Date(at);
  const hour = d.getHours(), minute = d.getMinutes();
  switch (freq) {
    case 'daily':   return { type: T.DAILY, hour, minute };
    // expo weekday: 1 = Sunday … 7 = Saturday
    case 'weekly':  return { type: T.WEEKLY, weekday: d.getDay() + 1, hour, minute };
    case 'monthly': return { type: T.MONTHLY, day: d.getDate(), hour, minute };
    // expo month: 0 = January … 11 = December (same as Date#getMonth)
    case 'yearly':  return { type: T.YEARLY, month: d.getMonth(), day: d.getDate(), hour, minute };
    // A trigger without a `type` is rejected by expo-notifications, so a bare
    // `{ date }` scheduled nothing at all. A one-off has to lie in the future.
    default:        return { type: T.DATE, date: new Date(Math.max(Date.now() + 1000, at)) };   // 'once'
  }
}

async function schedule(title: string, body: string, freq: ReminderFreq, at: number, identifier?: string): Promise<string | null> {
  try {
    return await Notifications.scheduleNotificationAsync({
      identifier,
      content: { title, body },
      trigger: triggerFor(freq, at),
    });
  } catch { return null; }
}

/** Schedule a (possibly recurring) local notification. Returns its id, or null.
 *  A fixed `identifier` makes a re-schedule replace the earlier notification. */
export async function scheduleReminder(title: string, body: string, freq: ReminderFreq, at: number, identifier?: string): Promise<string | null> {
  const ok = await ensureNotifyPermission();
  if (!ok) return null;
  return schedule(title, body, freq, at, identifier);
}

/** Identifier of a reminder's one-off "snoozed" alert. Derived from the reminder
 *  id so it can be replaced or cancelled without being stored anywhere. */
export const snoozeNotifId = (reminderId: string) => `snooze-${reminderId}`;

/** One-shot at a specific time (used for snooze). */
export async function scheduleAt(title: string, body: string, at: number, identifier?: string): Promise<string | null> {
  return scheduleReminder(title, body, 'once', at, identifier);
}

export async function cancel(notifId: string | null): Promise<void> {
  if (!notifId) return;
  try { await Notifications.cancelScheduledNotificationAsync(notifId); } catch {}
}

/** Cancel everything one reminder may have scheduled: its alert and its snooze. */
export async function cancelReminder(r: Pick<Reminder, 'id' | 'notif_id'>): Promise<void> {
  await cancel(r.notif_id);
  await cancel(snoozeNotifId(r.id));
}

/** Remove the reminders set from a ledger that is being deleted. Without this
 *  the phone keeps alerting about a loan that is no longer in the book. */
export async function dropRemindersOf(refType: 'ledger' | 'chitti', refId: string): Promise<void> {
  for (const r of await listRemindersOf(refType, refId)) {
    await cancelReminder(r);
    await deleteReminder(r.id);
  }
}

/**
 * Put back the alerts of active reminders that are no longer scheduled: the
 * reminder was saved while notifications were off, or it came back from a
 * backup onto a phone that never scheduled it. Never prompts for permission.
 * Returns how many were put back.
 */
export async function rearmReminders(rows: Reminder[]): Promise<number> {
  if (_rearming) return 0;
  _rearming = true;
  let count = 0;
  try {
    if (!(await Notifications.getPermissionsAsync()).granted) return 0;
    const live = new Set((await Notifications.getAllScheduledNotificationsAsync()).map(n => n.identifier));
    for (const r of rows) {
      if (r.status !== 'active') continue;
      if (r.notif_id && live.has(r.notif_id)) continue;
      if (r.freq === 'once' && r.next_at <= Date.now()) continue;   // it has already gone off
      // A fixed identifier: scheduling the same reminder twice replaces, never doubles.
      const id = await schedule('Vault Finance', r.title, r.freq, r.next_at, r.notif_id ?? `fin-${r.id}`);
      if (!id) continue;
      if (id !== r.notif_id) await setReminderNotif(r.id, id);
      count++;
    }
  } catch { /* best effort: the reminders are still listed */ }
  finally { _rearming = false; }
  return count;
}
