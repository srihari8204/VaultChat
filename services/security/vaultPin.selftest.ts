// services/security/vaultPin.selftest.ts — run: npx tsx services/security/vaultPin.selftest.ts
//
// The Vault gate could never be passed (it wanted 8 digits, the stored PIN has
// 6), and because files are encrypted with the PIN, every way of changing or
// re-creating it by accident destroys them. The real module runs here on an
// in-memory SecureStore.

import assert from 'node:assert/strict';

const store = new Map<string, string>();
let readFails = false;
const Module = require('module');
const stubs: Record<string, any> = {
  'expo-secure-store': {
    getItemAsync: async (k: string) => { if (readFails) throw new Error('keystore busy'); return store.get(k) ?? null; },
    setItemAsync: async (k: string, v: string) => { store.set(k, v); },
    deleteItemAsync: async (k: string) => { store.delete(k); },
  },
  'react-native-get-random-values': {},
  'react-native-quick-crypto': {},
  './pinStore': { verifyPin: async (pin: string) => pin === '12345678' },
};
const origLoad = Module._load;
Module._load = function (request: string, ...rest: any[]) {
  if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
  return origLoad.call(this, request, ...rest);
};

const v = require('./vaultPin') as typeof import('./vaultPin');

(async () => {
  assert.deepEqual(await v.vaultPinState(), { mode: 'create', length: 6 }, 'an empty Vault asks for a new PIN');

  await v.createVaultPin('246810');
  assert.deepEqual(await v.vaultPinState(), { mode: 'enter', length: 6 }, 'the gate waits for as many digits as were set');
  assert.ok(!JSON.stringify([...store]).includes('246810'), 'the PIN itself is never stored');
  assert.equal(await v.tryVaultPin('246810'), null, 'the right PIN opens it');

  assert.match((await v.tryVaultPin('000000'))!, /Incorrect/);
  assert.match((await v.tryVaultPin('000000'))!, /Incorrect/);
  assert.match((await v.tryVaultPin('246810'))!, /Too many/, 'guessing costs time, and the message says so');
  assert.ok(![...store.keys()].includes('vc_pin_fail_state'), "Vault guesses never touch the app PIN's counter");

  readFails = true;
  await assert.rejects(v.vaultPinState(), 'an unreadable keystore is not an empty Vault');
  readFails = false;

  await v.clearVaultPin();
  store.set(v.VAULT_MANIFEST_KEY, '[{"id":"a"}]');
  assert.equal((await v.vaultPinState()).mode, 'old', 'files without a Vault PIN never lead to "create a PIN"');
  assert.equal(await v.tryVaultPin('12345678'), null, 'the PIN those files were made with opens them');
  assert.deepEqual(await v.vaultPinState(), { mode: 'enter', length: 8 }, 'and becomes the Vault PIN');

  console.log('vaultPin selftest: PASS');
})().catch((e) => { console.error(e); process.exit(1); });
