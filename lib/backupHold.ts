// lib/backupHold.ts — is the backup in the account one this install may replace?
//
// The account holds ONE backup and an upload replaces it. After a reinstall, or
// after signing out and in again, this phone has almost nothing to back up — but
// the scheduled run saw "never backed up", ran a few seconds after the chat list
// opened, and replaced the user's whole history with an empty bundle while
// "Restore your chats?" was still on screen. The restore then brought back
// nothing. (app/restore-backup.tsx promises that skipping changes nothing.)
//
// So an install may replace the account's copy only once it is LINKED to it: it
// restored that copy, or wrote it. Until then the automatic backup leaves it
// alone, and a manual one asks first.
//
// Pure apart from the key-value store passed in; run lib/backupHold.selftest.ts.

export const BACKUP_LINKED_KEY = 'vc_backup_linked_v1';
export const BACKUP_FOREIGN_SINCE_KEY = 'vc_backup_foreign_since_v1';
const BACKUP_SETTINGS_KEY = 'vc_backup_settings';   // lib/backupScheduler

/**
 * How long the automatic backup waits for someone who never restores. Not
 * forever: with no new backup at all, their next lost phone costs them
 * everything written since.
 */
export const HOLD_MS = 30 * 24 * 60 * 60 * 1000;

export interface HoldKV {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<unknown>;
  removeItem(key: string): Promise<unknown>;
}

/**
 * When this install first noticed an account backup it neither wrote nor
 * restored; 0 when there is none. Throws when the server could not be asked —
 * "could not find out" must never be read as "nothing there to lose".
 */
export async function foreignBackupSince(
  kv: HoldKV,
  serverCopy: () => Promise<{ exists: boolean; unavailable?: true }>,
  now = Date.now(),
): Promise<number> {
  if (await kv.getItem(BACKUP_LINKED_KEY)) return 0;
  const seen = Number(await kv.getItem(BACKUP_FOREIGN_SINCE_KEY)) || 0;
  if (seen > 0) return seen;
  // Installs from before this check have no link key, but they have backed up.
  if ((await lastBackupAt(kv)) > 0) return 0;
  const copy = await serverCopy();
  if (copy.unavailable) {
    throw Object.assign(new Error('The backup in your account could not be checked. Try again when you are online.'), { code: 'BACKUP_HELD' });
  }
  if (!copy.exists) return 0;
  await kv.setItem(BACKUP_FOREIGN_SINCE_KEY, String(now));
  return now;
}

/** This install has just written, or restored, the account's backup. */
export async function linkBackup(kv: HoldKV): Promise<void> {
  await kv.setItem(BACKUP_LINKED_KEY, '1');
  await kv.removeItem(BACKUP_FOREIGN_SINCE_KEY);
}

/** Signing out wipes the messages here, so the account's copy is no longer ours to replace. */
export async function unlinkBackup(kv: HoldKV): Promise<void> {
  await kv.removeItem(BACKUP_LINKED_KEY);
  await kv.removeItem(BACKUP_FOREIGN_SINCE_KEY);
  const raw = await kv.getItem(BACKUP_SETTINGS_KEY);
  if (!raw) return;
  let s: any;
  try { s = JSON.parse(raw); } catch { return; }
  await kv.setItem(BACKUP_SETTINGS_KEY, JSON.stringify({ ...s, lastBackupAt: 0 }));
}

async function lastBackupAt(kv: HoldKV): Promise<number> {
  try { return Number(JSON.parse((await kv.getItem(BACKUP_SETTINGS_KEY)) ?? '{}').lastBackupAt) || 0; }
  catch { return 0; }
}
