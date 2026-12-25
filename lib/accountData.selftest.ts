// npx tsx lib/accountData.selftest.ts
// What a sign-out and an account switch erase, and when the phone asks first.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVICE_KEYS, isChatLeftover, SECURE_ACCOUNT_KEYS, signInPlan } from './accountDataRules';

// Only a KNOWN other owner is asked. An unknown one is the user after an update.
assert.equal(signInPlan('', 'me'), 'go');
assert.equal(signInPlan('me', 'me'), 'go');
assert.equal(signInPlan('someone', 'me'), 'ask');

// Every sign-out: message text, and bookkeeping of what was just cancelled.
for (const k of ['vc_draft_abc', 'vc_draft_index', 'vc_message_reminders_v1', 'scheduled_plain_v1',
  'vc_group_task_reminders_x', 'push:lastRegisteredToken', 'push:lastOutcome', 'vc_chat_dir_v1']) assert.ok(isChatLeftover(k), k);
// …but not the settings of the phone, nor what its owner gets back on signing in.
for (const k of [...DEVICE_KEYS, 'vc_bookmarks', 'vc_chat_locks_v1']) assert.ok(!isChatLeftover(k), k);

const src = (p: string) => readFileSync(join(__dirname, '..', p), 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
const data = src('lib/accountData.ts');
// The finance records may be the only copy: nothing here may name their database.
assert.ok(!/interest\.db|financeDb/.test(data + SECURE_ACCOUNT_KEYS.join()));
// The notes key in memory outlives the stored one; notes sealed with it are lost.
assert.match(data, /clearNotesKeyCache\(\)/);
assert.match(data, /cancelAllNotifications\(\)/);
assert.match(data, /cancelAllScheduledNotificationsAsync\(\)/);
assert.match(data, /finance-export/);
// The SOS watcher stops with the account and starts again for the next one.
assert.match(data.slice(0, data.indexOf('export async function purgeCacheFiles')), /stopFamilyWatch\(\)/);
const layout = src('app/_layout.tsx');
const refresh = layout.slice(layout.indexOf('function refreshSelf()'), layout.indexOf("addPersistentListener('new_message'"));
assert.match(refresh, /startFamilyWatch\(String\(u\.id\)\)/);
assert.match(layout.slice(layout.indexOf('const offHold ='), layout.indexOf('const offHold =') + 700), /refreshSelf\(\)/, 'and after a sign-in, without a restart');
assert.match(layout, /=== 'lock-alarm'\) \{\s*openFromTap\('\/lock-alert'\)/, 'through the app lock, not around it');

// Notes and vault files: kept by a sign-out (their folders are not among the
// purged roots), erased with everything they need by the two real endings.
const erase = data.slice(data.indexOf('export async function eraseDeviceOnlyData'), data.indexOf('async function owner'));
for (const dir of ['vault/', 'VaultScans/', 'note_attachments/', 'wallpapers/']) assert.ok(erase.includes(`'${dir}'`), dir);
assert.match(erase, /deleteItemAsync\(OWNER_KEY\)/);
assert.ok(!/Alert|askToErase|\bapi\(/.test(erase), 'it runs with no session and nobody to answer');
for (const [file, call] of [['app/delete-account.tsx', 'logoutUser()'], ['lib/accountData.ts', "require('../app/(constants)/authService').purgeAccountData()"]] as const) {
  const s = src(file);
  const first = s.indexOf(`await ${call}`) + 1 || s.indexOf(`.${call}`) + 1;
  assert.ok(first > 0 && s.indexOf('eraseDeviceOnlyData()', first) > first, `${file}: erases what the sign-out keeps`);
}
// One false alarm must not destroy the only copy of somebody's notes.
assert.ok(!src('services/securityService.ts').includes('eraseDeviceOnlyData'), 'a security wipe keeps them');
const auth = src('app/(constants)/authService.ts');
assert.ok(!auth.includes('eraseDeviceOnlyData'), 'an ordinary sign-out keeps them');
const roots = src('lib/storageRoots.ts');
assert.ok(!/NOTES_ROOT/.test(roots.slice(roots.indexOf('function userContentRoots'), roots.indexOf('function mediaRoots'))), 'sign-out keeps the photos of the notes');

// Every place that stores a session must ask first and open the app after.
for (const [file, n] of [['lib/onboarding.ts', 1], ['app/(constants)/authService.ts', 2]] as const) {
  const s = src(file);
  const spots = s.split(/await setTokens\(/).slice(0, -1);
  assert.equal(spots.length, n, `${file}: a new sign-in path? It needs takeOverDevice too`);
  for (const before of spots) assert.match(before.slice(-260), /takeOverDevice\(/, file);
}
// A purge that is still running would erase the session stored next, so stop there.
const take = data.slice(data.indexOf('export async function takeOverDevice'));
assert.ok(take.indexOf("throw new Error('Still clearing") > 0 && take.indexOf("throw new Error('Still clearing") < take.indexOf('signInPlan('), 'waits for the purge or gives up');
// The lock screen has to release the hold, or an unlocked user is sent back to it.
assert.match(src('app/app-lock.tsx'), /const enter = \(\) => \{ markUnlocked\(\); resetTo/);
console.log('accountData: all checks passed');
