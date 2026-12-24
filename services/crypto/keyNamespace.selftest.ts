import { createKeyNamespace } from './keyNamespace';

const mem = new Map<string, string>();
const base = {
  get: async (k: string) => (mem.has(k) ? mem.get(k)! : null),
  set: async (k: string, v: string) => { mem.set(k, v); },
  del: async (k: string) => { mem.delete(k); },
};
let failed = 0;
const check = (name: string, ok: boolean) => { console.log(`  ${ok ? '✓ PASS' : '✗ FAIL'}  ${name}`); if (!ok) failed++; };

(async () => {
  const ns = createKeyNamespace(base);
  const kv = ns.scoped(base);
  await kv.set('vc_e2ee_identity', 'A-identity');
  check('generation 0 writes the bare key (existing installs unchanged)', mem.get('vc_e2ee_identity') === 'A-identity');
  check('generation 0 reads it back', (await kv.get('vc_e2ee_identity')) === 'A-identity');

  await ns.bump();
  check('after a bump the previous account\'s key is unreachable', (await kv.get('vc_e2ee_identity')) === null);
  await kv.set('vc_e2ee_identity', 'B-identity');
  check('the new account gets its own key', (await kv.get('vc_e2ee_identity')) === 'B-identity');
  check('…stored under the new generation', mem.get('n1_vc_e2ee_identity') === 'B-identity');
  check('the old value was not overwritten in place', mem.get('vc_e2ee_identity') === 'A-identity');

  const ns2 = createKeyNamespace(base);           // "app restart"
  check('generation survives a restart', (await ns2.current()) === 1 && (await ns2.scoped(base).get('vc_e2ee_identity')) === 'B-identity');
  await ns2.bump();
  check('a second bump isolates again', (await ns2.scoped(base).get('vc_e2ee_identity')) === null);

  console.log('──────────────────────────────────');
  if (failed) { console.log(`${failed} TEST(S) FAILED ✗`); process.exit(1); }
  console.log('ALL PASSED ✓');
})();
