// components/finance/notify.ts — thin wrapper over expo-notifications for the
// finance reminders. Supports one-shot and truly recurring local notifications
// (daily / weekly / monthly / yearly) via calendar triggers.

import * as Notifications from 'expo-notifications';
import type { ReminderFreq } from '../../db/reminders';

let _asked = false;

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
function triggerFor(freq: ReminderFreq, at: number): Notifications.SchedulableNotificationTriggerInput {
  const T = Notifications.SchedulableTriggerInputTypes;
  const d = new Date(Math.max(Date.now() + 1000, at));
  const hour = d.getHours(), minute = d.getMinutes();
  switch (freq) {
    case 'daily':   return { type: T.DAILY, hour, minute };
    // expo weekday: 1 = Sunday … 7 = Saturday
    case 'weekly':  return { type: T.WEEKLY, weekday: d.getDay() + 1, hour, minute };
    case 'monthly': return { type: T.MONTHLY, day: d.getDate(), hour, minute };
    // expo month: 0 = January … 11 = December (same as Date#getMonth)
    case 'yearly':  return { type: T.YEARLY, month: d.getMonth(), day: d.getDate(), hour, minute };
    // A trigger without a `type` is rejected by expo-notifications, so a bare
    // `{ date }` scheduled nothing at all.
    default:        return { type: T.DATE, date: d };   // 'once'
  }
}

/** Schedule a (possibly recurring) local notification. Returns its id, or null.
 *  A fixed `identifier` makes a re-schedule replace the earlier notification. */
export async function scheduleReminder(title: string, body: string, freq: ReminderFreq, at: number, identifier?: string): Promise<string | null> {
  const ok = await ensureNotifyPermission();
  if (!ok) return null;
  try {
    return await Notifications.scheduleNotificationAsync({
      identifier,
      content: { title, body },
      trigger: triggerFor(freq, at),
    });
  } catch { return null; }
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
