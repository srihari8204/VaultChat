// lib/callLog.selftest.ts — run: npx tsx lib/callLog.selftest.ts
//
// The call log is one JSON value that every change reads, edits and writes back,
// and calls that rang while the app was closed are folded into it later. Checks
// that nothing is lost between two changes, and what such an import adds.
//
// AsyncStorage does not load under Node, so that one import is replaced and the
// rest of the file is run as it ships.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const kv: Record<string, string> = {};
const tick = () => new Promise((r) => setTimeout(r, 1));
(globalThis as any).__callLogStorage = {
  async getItem(k: string) { await tick(); return kv[k] ?? null; },
  async setItem(k: string, v: string) { await tick(); kv[k] = v; },
  async removeItem(k: string) { await tick(); delete kv[k]; },
};

const src = readFileSync(join(__dirname, 'callLog.ts'), 'utf8');
const importLine = "import AsyncStorage from '@react-native-async-storage/async-storage';";
assert.ok(src.includes(importLine), 'the storage import moved: update this test');
const dir = mkdtempSync(join(tmpdir(), 'vc-calllog-'));
const file = join(dir, 'callLog.mts');
writeFileSync(file, src.replace(importLine, 'const AsyncStorage = (globalThis as any).__callLogStorage;'));

const T = 1_750_000_000_000;
const KEY = 'vc_call_log_v1';

async function main() {
  const log: typeof import('./callLog') = await import(pathToFileURL(file).href);
  const call = (peerUid: string, at: number, extra: object = {}) => log.addCallLog({
    chatId: `c-${peerUid}`, peerUid, peerName: peerUid, kind: 'audio', direction: 'incoming', at, durationSec: 5, ...extra,
  });

  // Two changes at once: both survive.
  await Promise.all([call('a', T), call('b', T + 10_000), call('c', T + 20_000)]);
  assert.deepEqual((await log.getCallLog()).map((e) => e.peerUid), ['c', 'b', 'a']);
  const a = (await log.getCallLog()).find((e) => e.peerUid === 'a')!;
  await Promise.all([log.removeCallLog([a.id]), call('d', T + 30_000)]);
  assert.deepEqual((await log.getCallLog()).map((e) => e.peerUid), ['d', 'c', 'b']);

  // An unreadable log is an empty one, and can be written to again.
  for (const bad of ['{not json', '{"a":1}', 'null']) {
    kv[KEY] = bad;
    assert.deepEqual(await log.getCallLog(), []);
    await call('e', T);
    assert.equal((await log.getCallLog()).length, 1);
  }

  // Calls that rang while the app was closed.
  await log.clearCallLog();
  await call('a', T, { direction: 'missed', durationSec: 0 });
  await call('b', T, { direction: 'incoming', durationSec: 60 });
  const added = await log.importNativeCalls([
    { callId: 'c-a', callerId: 'a', callerName: 'A', direction: 'missed', at: T + 20_000 },   // the app logged this one
    { callId: 'c-b', callerId: 'b', callerName: 'B', direction: 'missed', at: T + 20_000 },   // answered before: another call
    { callId: 'c-n', callerId: 'n', callerName: ' ', direction: 'declined', at: T + 90_000, isVideo: true },
    { callId: 'c-n', callerId: 'n', direction: 'missed', at: T + 100_000 },                   // rang again at once: its own call
    { callId: 'g1', callerId: 'a', callerName: 'Family', isGroup: true, direction: 'missed', at: T + 120_000 },
    { callId: 'c-x', direction: 'missed', at: T }, { callerId: 'x', direction: 'missed' }, null as any,
  ]);
  assert.equal(added, 4);
  const all = await log.getCallLog();
  assert.deepEqual(all.map((e) => e.at), all.map((e) => e.at).sort((x, y) => y - x), 'newest first');
  const group = all.find((e) => e.group)!;
  assert.deepEqual([group.peerUid, group.chatId, group.peerName, group.direction], ['', 'g1', 'Family', 'missed']);
  const declined = all.find((e) => e.direction === 'declined')!;
  assert.deepEqual([declined.peerUid, declined.kind, declined.peerName], ['n', 'video', 'crazzychat user']);
  assert.equal(all.filter((e) => e.peerUid === 'n').length, 2);
  assert.equal(all.filter((e) => e.peerUid === 'a').length, 1, 'one call, one row');
  assert.equal(await log.importNativeCalls('junk' as any), 0);

  console.log('callLog ok');
}
main().finally(() => rmSync(dir, { recursive: true, force: true })).catch((e) => { console.error(e); process.exit(1); });
