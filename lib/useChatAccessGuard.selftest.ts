// lib/useChatAccessGuard.selftest.ts — run: npx tsx lib/useChatAccessGuard.selftest.ts
//
// Every screen that shows a chat's content outside the chat screen asks here
// first. Each "could not read it" used to answer "not locked".
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

let failures = 0;
const check = (name: string, ok: boolean) => { if (!ok) failures++; console.log(`  ${ok ? '✓' : '✗'} ${name}`); };

const src = fs.readFileSync(path.join(__dirname, 'useChatAccessGuard.ts'), 'utf8')
  .replace(/^import .*$/gm, '').replace(/^export default .*$/gm, '').replace(/^export /gm, '');
const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.None } }).outputText;

const boom = async () => { throw new Error('unreadable'); };
const base = { granted: false, cleared: false, getLock: async () => null as any, getCachedChat: async () => ({ id: 'c' }) as any, getChat: async () => ({ id: 'c' }) as any };
const load = (o: Partial<typeof base>) => {
  const w = { ...base, ...o };
  return new Function('getLock', 'getCachedChat', 'getChat', 'hasChatAccess', 'isClearedChat', 'useRouter', 'useEffect', 'useState',
    `${js}\nreturn { chatNeedsUnlock, visitNeedsUnlock };`)(w.getLock, w.getCachedChat, w.getChat, () => w.granted, async () => w.cleared, null, null, null);
};

async function main() {
  for (const fn of ['chatNeedsUnlock', 'visitNeedsUnlock']) {
    console.log(fn);
    const ask = (o: Partial<typeof base>) => load(o)[fn]('c') as Promise<boolean>;
    check('an ordinary chat is open', await ask({}) === false);
    check('a locked chat is not', await ask({ getLock: async () => ({ locked: true }) }) === true);
    check('a hidden chat is not', await ask({ getCachedChat: async () => ({ hidden: true }) }) === true);
    check('one emptied with "Clear chat" is open: it was not hidden to protect it', await ask({ cleared: true, getCachedChat: async () => ({ hidden: true }) }) === false);
    check('...unless it has a lock', await ask({ cleared: true, getLock: async () => ({ locked: true }) }) === true);
    check('one already unlocked is', await ask({ granted: true, getLock: boom }) === false);
    check('an unreadable lock table counts as locked', await ask({ getLock: boom }) === true);
    check('an ordinary chat opens offline', await ask({ getChat: boom }) === false);
  }
  const visit = (o: Partial<typeof base>) => load(o).visitNeedsUnlock('c') as Promise<boolean>;
  check('no local row: the server says it is hidden', await visit({ getCachedChat: async () => null, getChat: async () => ({ hidden: true }) }) === true);
  check('no local row: the server says it is ordinary', await visit({ getCachedChat: async () => null }) === false);
  check('nobody can say: the chat screen decides', await visit({ getCachedChat: boom, getChat: boom }) === true);
  console.log(failures ? `\nFAIL (${failures})` : '\nPASS');
  process.exit(failures ? 1 : 0);
}
main();
