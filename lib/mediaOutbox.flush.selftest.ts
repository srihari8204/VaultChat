// lib/mediaOutbox.flush.selftest.ts — run: npx tsx lib/mediaOutbox.flush.selftest.ts
//
// Executes the REAL lib/mediaOutbox.ts (import block rewritten to stubs, body
// verbatim — the pattern of lib/messageQueue.flush.selftest.ts). What it proves:
//
//   1. A photo picked while another is uploading is still in the queue after that
//      upload finishes. Every write used to replace the whole queue with the copy
//      it had read earlier, so the new photo was erased and never sent.
//   2. A photo cancelled while it waits behind another is not sent, and does not
//      come back.
//   3. When the durable copy could not be made, the file being sent is the user's
//      OWN file: neither "sent" nor "cancelled" may delete it.
//   4. Being offline does not use up the attempts: after any time in airplane mode
//      the photo leaves on reconnect. Failures while online still stop at the
//      ceiling (each one re-encrypts the whole file).

import { readFileSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let failures = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${ok || detail === undefined ? '' : `  (${JSON.stringify(detail)})`}`);
}

const WORK = join(tmpdir(), `vc-media-flush-${process.pid}`);
mkdirSync(WORK, { recursive: true });
writeFileSync(join(WORK, 'package.json'), '{"type":"module"}');
writeFileSync(join(WORK, 'stubs.js'), `
const H = () => globalThis.__H;
export default { addEventListener(cb) { H().net.push(cb); return () => {}; } };
let _n = 0;
export function randomUUID() { return 'id' + (++_n); }
export const documentDirectory = 'file:///docs/';
export async function makeDirectoryAsync() {}
export async function copyAsync({ from, to }) { if (H().copyFails) throw new Error('disk full'); H().files.add(to); }
export async function getInfoAsync(p) { return { exists: H().files.has(p) }; }
export async function deleteAsync(p) { H().files.delete(p); H().deleted.push(p); }
export const UPLOAD_PROGRESS = false;
export async function sendMediaMessage(chatId, type, file, opts) { return H().send(file, opts); }
export function warnOnce() {}
export function redactIds(s) { return s; }
// Rows are copied in and out, like SQLite: mutating an object must not count as saving it.
const copy = (v) => JSON.parse(JSON.stringify(v));
export async function queuePut(q, id, item) { if (H().diskFull) throw new Error('full'); H().rows.set(id, copy(item)); }
export async function queueGet(q, id) { const r = H().rows.get(id); return r ? copy(r) : null; }
export async function queueList() { return [...H().rows.values()].map(copy); }
export async function queueDelete(q, id) { H().rows.delete(id); }
export async function queueMigrate() { return 0; }
`);

let src = readFileSync(join(__dirname, 'mediaOutbox.ts'), 'utf8')
  .replace(/^import NetInfo from .*$/m, `import NetInfo from './stubs.js';`)
  .replace(/^import \* as Crypto from .*$/m, `import * as Crypto from './stubs.js';`)
  .replace(/^import \* as FileSystem from .*$/m, `import * as FileSystem from './stubs.js';`)
  .replace(/^import \{ sendMediaMessage.*$/m, `import { sendMediaMessage } from './stubs.js';`)
  .replace(/^import \{ type Message \}.*$/m, '')
  .replace(/^import (\{[^}]*\}) from '\.(?:\.\/constants\/flags|\/localDb|\/diagLog)';$/gm, `import $1 from './stubs.js';`)
  .replace(/\bMediaType\b/g, 'any').replace(/\bUploadPhase\b/g, 'any').replace(/\bMessage\b(?=[;\s}])/g, 'any');
const stray = [...src.matchAll(/^import .*from '([^']+)';$/gm)].map(m => m[1]).filter(p => p !== './stubs.js');
check('every mediaOutbox import is accounted for', stray.length === 0, stray);
writeFileSync(join(WORK, 'mo.ts'), src);

const H: any = { rows: new Map(), files: new Set(), deleted: [], net: [], sent: [], copyFails: false, diskFull: false, send: null };
(globalThis as any).__H = H;

// Timers are driven by hand: backoff must not make this test wait minutes.
const timers: { fn: () => void; ms: number }[] = [];
const realSetTimeout = globalThis.setTimeout;
(globalThis as any).setTimeout = (fn: any, ms = 0) => { const t = { fn, ms }; timers.push(t); return t; };
(globalThis as any).clearTimeout = (t: any) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
(globalThis as any).setInterval = () => 0;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => realSetTimeout(r, 0)); };
const runTimers = async () => { for (const t of timers.splice(0)) t.fn(); await settle(); };

const pick = (n: string) => ({ uri: `file:///gallery/${n}`, filename: n, mime: 'image/jpeg' });
const gates: (() => void)[] = [];
const slowSend = async (file: any) => {
  await new Promise<void>(r => gates.push(r));
  H.sent.push(file.filename);
  return { id: H.sent.length };
};

async function main() {
  console.log('\nMedia outbox flush self-test\n');
  const mo = await import(pathToFileURL(join(WORK, 'mo.ts')).href);
  mo.initMediaOutbox();
  await settle();
  const net = (up: boolean) => H.net.forEach((cb: any) => cb({ isConnected: up, isInternetReachable: up }));

  console.log('1. picked while another uploads:');
  H.send = slowSend;
  await mo.enqueueMedia('c', 'image', pick('a.jpg'));
  await settle();
  const b = await mo.enqueueMedia('c', 'image', pick('b.jpg'));
  const c = await mo.enqueueMedia('c', 'image', pick('c.jpg'));
  gates.shift()!(); await settle();
  check('the first one is sent', H.sent.join() === 'a.jpg', H.sent);
  check('the ones picked meanwhile are still queued', H.rows.has(b.tempId) && H.rows.has(c.tempId), [...H.rows.keys()]);

  console.log('2. cancelled while waiting behind another:');
  await runTimers();                       // the next pass: b uploads, c waits behind it
  await mo.cancelMedia(c.tempId);
  gates.shift()!(); await settle();
  await runTimers();
  check('it is not sent', H.sent.join() === 'a.jpg,b.jpg' && gates.length === 0, H.sent);
  check('...and is gone from the queue, with its copy', H.rows.size === 0 && H.files.size === 0, [...H.files]);
  check('a cancel during the upload does not come back either', await (async () => {
    H.send = (_f: any, o: any) => new Promise((_r, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))));
    const d = await mo.enqueueMedia('c', 'image', pick('d.jpg')); await settle();
    await mo.cancelMedia(d.tempId); await settle();
    return H.rows.size === 0;
  })());

  console.log('3. the user’s own file:');
  H.send = async (f: any) => { H.sent.push(f.filename); return { id: 9 }; };
  H.copyFails = true; H.deleted.length = 0;
  await mo.enqueueMedia('c', 'image', pick('own.jpg')); await settle();
  check('it is sent from where it is', H.sent.at(-1) === 'own.jpg' && H.rows.size === 0, H.sent);
  check('...and not deleted afterwards', !H.deleted.some((p: string) => p.includes('/gallery/')), H.deleted);
  H.diskFull = true;
  const threw = await mo.enqueueMedia('c', 'image', pick('own2.jpg')).then(() => false, () => true);
  H.diskFull = false;
  H.send = async () => { throw Object.assign(new Error('refused'), { status: 403 }); };
  const own = await mo.enqueueMedia('c', 'image', pick('own3.jpg')); await settle();
  check('a refused send stays, as failed', H.rows.get(own.tempId)?.state === 'failed');
  await mo.cancelMedia(own.tempId);
  check('cancel and a failed save leave the original alone too',
    threw && H.rows.size === 0 && !H.deleted.some((p: string) => p.includes('/gallery/')), H.deleted);
  H.copyFails = false;

  console.log('4. offline:');
  let tries = 0;
  H.send = async () => { tries++; throw new Error('Network request failed'); };
  net(false); await runTimers();
  const e = await mo.enqueueMedia('c', 'image', pick('e.jpg')); await settle();
  for (let i = 0; i < 20; i++) await runTimers();
  check('it stays pending, however long that lasts', H.rows.get(e.tempId)?.state === 'pending' && H.rows.get(e.tempId)?.attempts === 0,
    H.rows.get(e.tempId));
  check('...without re-encrypting it over and over', tries <= 1 && timers.length === 0, { tries, timers: timers.length });
  H.send = async (f: any) => { H.sent.push(f.filename); return { id: 10 }; };
  net(true); await settle();
  check('...and leaves on reconnect', H.sent.at(-1) === 'e.jpg' && H.rows.size === 0, H.sent);
  let failedEvents = 0;
  mo.on('failed', () => { failedEvents++; });
  tries = 0; H.send = async () => { tries++; throw Object.assign(new Error('boom'), { status: 500 }); };
  const f = await mo.enqueueMedia('c', 'image', pick('f.jpg')); await settle();
  for (let i = 0; i < 20; i++) await runTimers();
  check('a server that keeps failing still stops at the ceiling, as failed',
    tries === 8 && failedEvents === 1 && H.rows.get(f.tempId)?.state === 'failed', { tries, failedEvents });
  H.send = async (x: any) => { H.sent.push(x.filename); return { id: 11 }; };
  await mo.retryMedia(f.tempId); await settle();
  check('...and Retry sends it', H.sent.at(-1) === 'f.jpg' && H.rows.size === 0, H.sent);
}

main().catch((e) => { failures++; console.error(e); }).finally(() => {
  rmSync(WORK, { recursive: true, force: true });
  console.log(failures === 0 ? '\nPASS\n' : `\nFAIL — ${failures} check(s)\n`);
  process.exit(failures === 0 ? 0 : 1);
});
