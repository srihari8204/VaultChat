// lib/lockedChatLeaks.selftest.ts — run: npx tsx lib/lockedChatLeaks.selftest.ts
//
// A locked or hidden chat is protected inside app/chat.tsx. Every OTHER screen
// that shows a message, a preview or a file of a chat has to ask for that
// protection itself, and nothing fails when one forgets: the message is simply
// readable without the PIN. The same goes for decrypted text written to
// AsyncStorage, which is not encrypted. The screens cannot run under Node, so
// the first half reads their source (comments stripped); the second half runs
// the real safety-number code.

import { readFileSync } from 'node:fs';

let failures = 0;
const check = (name: string, ok: boolean, detail = '') => {
  if (!ok) failures++;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${!ok && detail ? `  (${detail})` : ''}`);
};
const code = (f: string) => readFileSync(f, 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');

console.log('\nLocked and hidden chats outside the chat screen\n');
for (const f of ['app/search.tsx', 'app/bookmarks.tsx', 'app/message-reminder.tsx', 'app/scheduled.tsx', 'app/group-info.tsx', 'app/chat-export.tsx', 'app/shelf.tsx']) {
  check(`${f} asks chatNeedsUnlock`, /await chatNeedsUnlock\(/.test(code(f)));
}
for (const f of ['app/in-chat-search.tsx', 'app/contact-info.tsx']) {
  check(`${f} is guarded`, /useChatAccessGuard\(chatId\)/.test(code(f)));
}
check('the shelf lists no view-once media',
  /meta\.viewOnce/.test(code('lib/localDb.ts').match(/function listAllAttachments[^]*?\n\}\n/)?.[0] ?? ''));
const chats = code('app/(tabs)/chats.tsx');
check('the chat list knows which chats are locked', /getAllLocks\(\)/.test(chats) && /showsPreview/.test(chats));

const reminder = code('app/message-reminder.tsx');
check('a reminder is stored without the message text',
  !/messageId, preview, when/.test(reminder) && !/preview/.test(reminder.match(/interface ReminderRow \{[^}]*\}/)?.[0] ?? 'preview'));
check('a reminder notification does not carry the message text',
  !/body:\s*preview/.test(reminder), 'it is readable on the lock screen');

console.log('\nNothing happens on opening a link\n');
check('a group invite asks before joining', /useState<Phase>\(\{ kind: 'confirm' \}\)/.test(code('app/join/[code].tsx')));
const add = code('app/add/[...segments].tsx');
check('a contact link creates no chat by itself',
  add.indexOf('createDirectChat(') > 0 && !/useEffect\([^]*?createDirectChat\([^]*?\}, \[/.test(add));

console.log('\nThe safety number\n');
const verify = code('app/verify-contact.tsx');
check('your own half never comes from the server',
  /ownIdentityKey\(\)/.test(verify) && !/fetchIdentityKey\(myId\)/.test(verify),
  'a server that substitutes your key could show both sides the same number');

const Module = require('module');
const stubs: Record<string, any> = {
  '@sentry/react-native': { setUser() {} },
  'expo-router': { router: { replace() {}, push() {} } },
  'expo-secure-store': { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} },
};
const origLoad = Module._load;
Module._load = function (request: string, ...rest: any[]) {
  return Object.prototype.hasOwnProperty.call(stubs, request) ? stubs[request] : origLoad.call(this, request, ...rest);
};
(globalThis as any).__DEV__ = false;

(async () => {
  const { packedIdentityOf } = require('./verification') as typeof import('./verification');
  const { createE2EESession } = require('../services/crypto/e2eeSession') as typeof import('../services/crypto/e2eeSession');
  const kv = new Map<string, string>();
  let published = '';
  const session = createE2EESession({
    store: {
      get: async (k: string) => kv.get(k) ?? null,
      set: async (k: string, v: string) => { kv.set(k, v); },
      del: async (k: string) => { kv.delete(k); },
    },
    transport: { publish: async (b: any) => { published = b.identityKey; }, fetch: async () => null },
  } as any);
  await session.ensurePublished();
  check('the key read from this device is exactly the key it published',
    !!published && packedIdentityOf(kv.get('vc_e2ee_identity') as string) === published,
    'otherwise the two phones would show different numbers in an honest chat');

  console.log(failures ? `\n${failures} FAILED\n` : '\nall passed\n');
  process.exit(failures ? 1 : 0);
})();
