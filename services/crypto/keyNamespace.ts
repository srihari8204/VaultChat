/**
 * Namespace for the E2EE key store.
 *
 * SecureStore cannot list its keys, and the E2EE state is one entry per peer
 * session, per group sender key and per cached message plaintext — so there is
 * no way to delete "everything that belonged to the last account". Instead every
 * key is written under a generation prefix. When a different account takes over
 * the device the generation is bumped: the previous account's sessions and
 * plaintext become unreachable from that moment, without enumerating them.
 *
 * Generation 0 has no prefix, so existing installs keep reading their keys.
 *
 * Pure/injectable (no RN imports) → Node-tested in keyNamespace.selftest.ts.
 */
import type { KVStore } from './e2eeSession';

const GEN_KEY = 'vc_ns_gen';

export interface KeyNamespace {
  /** Wrap a store so every key is read/written under the current generation. */
  scoped(base: KVStore): KVStore;
  /** Abandon the current generation. Returns the new one. */
  bump(): Promise<number>;
  current(): Promise<number>;
}

export function createKeyNamespace(meta: KVStore): KeyNamespace {
  let gen: Promise<number> | null = null;
  const current = (): Promise<number> => {
    if (!gen) {
      gen = meta.get(GEN_KEY).then((v) => {
        const n = parseInt(v ?? '0', 10);
        return Number.isFinite(n) && n > 0 ? n : 0;
      }, () => 0);
    }
    return gen;
  };
  const name = async (key: string) => {
    const g = await current();
    return g === 0 ? key : `n${g}_${key}`;
  };
  return {
    current,
    async bump() {
      const next = (await current()) + 1;
      await meta.set(GEN_KEY, String(next));
      gen = Promise.resolve(next);
      return next;
    },
    scoped(base) {
      return {
        get: async (k) => base.get(await name(k)),
        set: async (k, v) => base.set(await name(k), v),
        del: async (k) => base.del(await name(k)),
      };
    },
  };
}
