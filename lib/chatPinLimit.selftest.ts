// lib/chatPinLimit.selftest.ts — run: npx tsx lib/chatPinLimit.selftest.ts
//
// A chat PIN is 4 to 8 digits and verifyPin() answered as often as it was asked,
// so anyone holding the unlocked phone could simply try them all — on the chat
// itself, on the screen that removes the lock, and on the export gate. This runs
// the REAL lib/chatLock.ts against stub storage.

import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { backoffFor } from '../services/security/pinAttempts';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || detail === undefined ? '' : `  (${String(detail)})`}`);
}

const src = fs.readFileSync(path.join(__dirname, 'chatLock.ts'), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export default .*$/gm, '').replace(/^export /gm, '');
const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText;

/** A fresh app start over the same storage, with a clock the test moves. */
function boot(store: Map<string, string>, clock: { t: number }) {
  const AsyncStorage = {
    getItem: async (k: string) => store.get(k) ?? null,
    setItem: async (k: string, v: string) => { store.set(k, v); },
  };
  const FakeDate = class extends Date { static now() { return clock.t; } };
  // eslint-disable-next-line no-new-func
  return new Function('AsyncStorage', 'LocalAuthentication', 'Platform', 'sha256', 'bytesToHex', 'backoffFor', 'Date',
    `${js}\nreturn { getLock, setChatLock, verifyPin, chatPinWaitMs, chatPinWaitText };`,
  )(AsyncStorage, {}, { OS: 'android' }, sha256, bytesToHex, backoffFor, FakeDate);
}

async function main() {
  console.log('\nChat PIN limit self-test\n');
  const store = new Map<string, string>();
  const clock = { t: 1_800_000_000_000 };
  let m = boot(store, clock);
  await m.setChatLock('A', 'Alice', 'pin', 0, '4821');
  await m.setChatLock('B', 'Bob', 'pin', 0, '7777');
  let a = await m.getLock('A');
  const b = await m.getLock('B');

  check('the right PIN opens', m.verifyPin(a, '4821') === true);
  check('a wrong one does not', m.verifyPin(a, '0000') === false);
  check('one mistake costs no wait', m.verifyPin(a, '4821') === true && m.chatPinWaitText('A') === null);

  // Someone typing guesses as fast as they can for one hour.
  let looked = 0;
  for (let s = 0; s < 3600; s++) {
    if (m.chatPinWaitMs('A') === 0) looked++;
    m.verifyPin(a, String(1000 + s));
    clock.t += 1000;
  }
  check('an hour of guessing gets about sixty looks, not thousands', looked < 80, looked);
  check('the right PIN is not even looked at while waiting',
    m.chatPinWaitMs('A') > 0 && m.verifyPin(a, '4821') === false);
  check('...and the user is told how long', /Try again in \d+ seconds?\./.test(m.chatPinWaitText('A') ?? ''), m.chatPinWaitText('A'));
  check('another chat is not held up', m.verifyPin(b, '7777') === true);
  check('...and opening it does not clear the guesses at this one', m.chatPinWaitMs('A') > 0);

  // Kill the app and start again: the wait must still be there.
  m = boot(store, clock);
  a = await m.getLock('A');
  check('restarting the app does not reset the wait', m.chatPinWaitMs('A') > 0 && m.verifyPin(a, '4821') === false);

  clock.t -= 365 * 24 * 3600_000;
  check('a clock set back never owes more than one full wait', m.chatPinWaitMs('A') <= 60_000, m.chatPinWaitMs('A'));
  clock.t += 365 * 24 * 3600_000 + 61_000;
  check('after the wait the right PIN opens again', m.verifyPin(a, '4821') === true);
  check('...and clears the count', m.chatPinWaitMs('A') === 0 && m.verifyPin(a, '1') === false && m.verifyPin(a, '4821') === true);
  check('an empty PIN is not counted as a guess',
    m.verifyPin(a, '') === false && m.verifyPin(a, '') === false && m.verifyPin(a, '') === false && m.chatPinWaitMs('A') === 0);
}

main().then(() => {
  console.log(failures === 0 ? '\nAll chat PIN limit checks passed.\n' : `\n${failures} chat PIN limit check(s) FAILED.\n`);
  process.exit(failures === 0 ? 0 : 1);
}, (e) => { console.error(e); process.exit(1); });
