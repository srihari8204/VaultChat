// lib/backupHold.selftest.ts — run: npx tsx lib/backupHold.selftest.ts
//
// An install with no history of its own must not replace the account's backup.
import assert from 'node:assert/strict';
import {
  BACKUP_FOREIGN_SINCE_KEY, BACKUP_LINKED_KEY, foreignBackupSince, linkBackup, unlinkBackup,
} from './backupHold';

function store(init: Record<string, string> = {}) {
  const m = new Map(Object.entries(init));
  return {
    m,
    getItem: async (k: string) => m.get(k) ?? null,
    setItem: async (k: string, v: string) => { m.set(k, v); },
    removeItem: async (k: string) => { m.delete(k); },
  };
}
const there = async () => ({ exists: true });
const none = async () => ({ exists: false });
const offline = async () => ({ exists: false, unavailable: true as const });
const never = async (): Promise<{ exists: boolean }> => { throw new Error('server must not be asked'); };
const settings = (lastBackupAt: number) => ({ vc_backup_settings: JSON.stringify({ frequency: 'weekly', lastBackupAt }) });

async function main() {
  // A reinstall: the account has a backup this phone knows nothing about.
  let kv = store();
  assert.equal(await foreignBackupSince(kv, there, 1000), 1000, 'an unknown backup is noticed');
  assert.equal(await foreignBackupSince(kv, never, 5000), 1000, 'the wait counts from the first sighting, with no second request');

  // Restoring it (or replacing it on purpose) ends the wait.
  await linkBackup(kv);
  assert.equal(await foreignBackupSince(kv, never, 9000), 0);
  assert.ok(!kv.m.has(BACKUP_FOREIGN_SINCE_KEY));

  // No backup in the account: nothing to protect, and nothing is remembered.
  kv = store();
  assert.equal(await foreignBackupSince(kv, none, 1), 0);
  assert.equal(kv.m.size, 0);

  // Not being able to ask is not "nothing there".
  await assert.rejects(foreignBackupSince(store(), offline, 1), { code: 'BACKUP_HELD' });

  // An install from before this check has backed up already; its next run goes on.
  assert.equal(await foreignBackupSince(store(settings(123)), never, 1), 0);

  // Signing out empties the phone, so the same backup is foreign on the way back in.
  kv = store({ ...settings(123), [BACKUP_LINKED_KEY]: '1' });
  await unlinkBackup(kv);
  assert.equal(await foreignBackupSince(kv, there, 77), 77);
  assert.equal(JSON.parse(kv.m.get('vc_backup_settings')!).frequency, 'weekly', 'the schedule itself is kept');

  console.log('backupHold selftest: PASS');
}
main().catch((e) => { console.error(e); process.exit(1); });
