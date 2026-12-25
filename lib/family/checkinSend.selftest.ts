// Run: npx tsx lib/family/checkinSend.selftest.ts
//
// A check-in that never left the phone must not look sent: "I'm OK" has to fail
// out loud, and a request nobody received must not start the ladder that ends in
// an emergency alert.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as escalation from './escalation';

const js = ts.transpileModule(readFileSync(join(__dirname, 'escalationService.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

function load(online: boolean) {
  const store = new Map<string, string>();
  const sent: string[] = [];
  const alerts: string[] = [];
  const stubs: Record<string, any> = {
    '@react-native-async-storage/async-storage': { __esModule: true, default: {
      getItem: async (k: string) => store.get(k) ?? null, setItem: async (k: string, v: string) => { store.set(k, v); },
    } },
    './escalation': escalation,
  };
  const other = {
    sendMessage: async (_c: string, text: string) => { if (!online) throw new Error('Network request failed'); sent.push(text); },
    recordAlert: async (a: any) => { alerts.push(a.text); return a; },
    notifyFamilyAlert: async () => {},
  };
  const exports: any = {};
  runInNewContext(js, { exports, require: (m: string) => stubs[m] ?? other, console, Date, Math, JSON, setInterval, clearInterval });
  return { m: exports, sent, alerts };
}
const ask = { circleId: 'c', subjectId: 'mum', subjectName: 'Mum', meId: 'me', meName: 'Me' };

async function main() {
  const off = load(false);
  await assert.rejects(off.m.requestCheckin(ask), 'an unsent request is reported');
  assert.equal((await off.m.activeLadders('c')).length, 0, '...and starts no ladder');
  await assert.rejects(off.m.confirmImOk('c', 'me', 'Me'), 'an unsent "I\'m OK" is reported');
  assert.deepEqual(off.alerts, [], 'nothing is recorded as said');

  const on = load(true);
  await on.m.requestCheckin(ask);
  await on.m.requestCheckin(ask);
  assert.equal(on.sent.length, 1, 'asking twice sends one request');
  assert.equal((await on.m.activeLadders('c')).length, 1);
  await on.m.confirmImOk('c', 'mum', 'Mum');
  assert.equal((await on.m.activeLadders('c')).length, 0, '"I\'m OK" stops the ladder');
  assert.equal(on.sent.length, 2);
  console.log('checkinSend: all checks passed');
}
main().catch((e) => { console.error(e); process.exit(1); });
