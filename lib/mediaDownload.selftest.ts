// lib/mediaDownload.selftest.ts — run: npx tsx lib/mediaDownload.selftest.ts
//
// Runs the REAL lib/mediaAttachments.ts against an in-memory file system:
//   * two askers for one attachment share ONE download. Each wrote the same
//     `.part`, and the first to finish moved the other's half file into place;
//   * encrypted media without its key fails, instead of saving the ciphertext as
//     the photo — which then counted as the finished file for good;
//   * a download refused because the sender revoked it wipes this device's copy.
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`);
};

const files = new Map<string, string>();
const keys = new Map<string, any>();
const wiped: string[] = [];
let downloads = 0;
let status = 200;
const tick = () => new Promise((r) => setTimeout(r, 5));

const FileSystem = {
  cacheDirectory: 'cache/', documentDirectory: 'doc/',
  makeDirectoryAsync: async () => {},
  getInfoAsync: async (p: string) => ({ exists: files.has(p), size: files.get(p)?.length ?? 0 }),
  deleteAsync: async (p: string) => { files.delete(p); },
  moveAsync: async ({ from, to }: any) => {
    if (!files.has(from)) throw new Error(`no such file ${from}`);
    files.set(to, files.get(from)!); files.delete(from);
  },
  // Writes in two halves, so a second writer or an early move is visible.
  downloadAsync: async (_url: string, dest: string) => {
    downloads++;
    files.set(dest, 'HA'); await tick(); files.set(dest, 'HALVES'); await tick();
    return { status };
  },
};
const mods: Record<string, any> = {
  'expo-file-system/legacy': FileSystem,
  './chatService': { uploadAttachment: null, attachmentUrl: (id: string) => `https://x/${id}` },
  './api': { getAccessToken: async () => 'tok' },
  './mediaCrypto': { decryptMediaFile: async (from: string, to: string) => { files.set(to, `plain:${files.get(from)}`); return true; } },
  './mediaKeyStore': { putMediaKey: async (id: string, k: any) => { keys.set(id, k); }, getMediaKey: async (id: string) => keys.get(id) ?? null },
  './protectedMedia': { handleFetchStatus: async (id: string, st: number, body: any) => { if (st === 410 && body?.revoked) { wiped.push(id); return true; } return false; } },
};
const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'mediaAttachments.ts'), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
}).outputText;
const exp: any = {};
new Function('exports', 'require', 'fetch', js)(exp, (m: string) => mods[m], async () => ({ json: async () => ({ revoked: true }) }));

async function main() {
  console.log('one download per attachment');
  const both = await Promise.all([exp.getAttachmentLocalUri('p1'), exp.getAttachmentLocalUri('p1')]);
  check('two askers, one transfer', downloads === 1, downloads);
  check('the stored file is whole', files.get(both[0]) === 'HALVES' && both[0] === both[1], files.get(both[0]));

  console.log('encrypted media waits for its key');
  downloads = 0;
  const e: any = await exp.getDecryptedAttachmentUri('e1').then(() => null, (x: any) => x);
  check('no key: it fails and saves nothing', e?.code === 'MEDIA_KEY_MISSING' && downloads === 0 && !files.has('doc/media/media_e1'));
  keys.set('e1', { k: 'k', n: 'n' });
  const { uri } = await exp.getDecryptedAttachmentUri('e1');
  check('key arrives: it opens', files.get(uri) === 'plain:HALVES', files.get(uri));
  keys.delete('e1');
  check('a stored copy needs no key', (await exp.getDecryptedAttachmentUri('e1')).uri === uri);

  console.log('revoked while this phone was offline');
  status = 410;
  const r: any = await exp.getAttachmentLocalUri('r1').then(() => null, (x: any) => x);
  check('the refusal wipes the local copies and says so', r?.revoked === true && wiped.join() === 'r1', { r: r?.message, wiped });
  check('and leaves no file behind', ![...files.keys()].some((f) => f.includes('r1')), [...files.keys()]);

  console.log(failures ? `\nFAIL (${failures})` : '\nPASS');
  process.exit(failures ? 1 : 0);
}
main();
