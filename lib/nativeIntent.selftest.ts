// lib/nativeIntent.selftest.ts — run: npx tsx lib/nativeIntent.selftest.ts
//
// What a link from outside may open, and what happens to it while the app is
// locked: nothing opens above the lock, and the link survives the unlock with
// its query (a chat link carries the chat id there).
import assert from 'node:assert/strict';
import { redirectSystemPath as open } from '../app/+native-intent';
import { clearLaunchLink, consumeLaunchLink, stashLaunchLink } from './pendingLink';
import {
  getHold, grantChatAccess, hasChatAccess, holdAt, isUnlocked, markUnlocked, onHoldChange, openWhileHeld,
} from './sessionLock';

const warm = (path: string) => open({ path, initial: false });
const cold = (path: string) => open({ path, initial: true });

// Screens that act on opening are not reachable from a link, however spelt.
for (const p of ['voicecall?peerUid=u1', 'videocall?peerUid=u1', 'incoming-call?peerUid=u1', 'group-call-active?chatId=1',
  'mpin-entry?userId=u1', 'mpin-recover?userId=u1', 'onboard-mpin', 'app-lock', 'lock', 'backup-pin?from=settings',
  '/voicecall?peerUid=u1', '(tabs)/voicecall?peerUid=u1', './voicecall?peerUid=u1', 'voice%63all?peerUid=u1', 'voicecall/?peerUid=u1']) {
  assert.equal(warm('vaultchat://' + p), '', p);
  assert.equal(cold('crazzychat://' + p), '/', p);
}
assert.equal(consumeLaunchLink(), null, 'a refused link is not replayed after the unlock either');

// The links the app hands out, and plain screens, still work.
for (const u of ['vaultchat://join/ABC', 'vaultchat://add/v123/Asha', 'https://api.corefinite.com/live/join/XYZ',
  'vaultchat://shop-book?shop=s1', 'vaultchat://games?game=chess&room=r1', 'vaultchat://emergency-sos',
  'vaultchat://navigate?lat=1&lng=2', 'vaultchat://i/tok']) assert.equal(warm(u), u);
const dev = 'vaultchat://expo-development-client/?url=http%3A%2F%2F10.0.0.2';
assert.equal(warm(dev), dev);
assert.equal(warm('vaultchat://'), '', 'the bare scheme only brings the app forward');
assert.equal(cold('vaultchat://'), 'vaultchat://');

// A chat link carries the chat and nothing else.
assert.equal(warm('vaultchat://chat?id=c1&capturedUri=file:///data/x.db&capturedType=file'), '/chat?id=c1');

// Cold start into the lock: the gate only knows the pathname; the id survives.
clearLaunchLink();
cold('vaultchat://chat?id=c1');
stashLaunchLink('/chat');
assert.equal(consumeLaunchLink(), '/chat?id=c1');

// Locked: a warm link opens nothing now, and opens after the unlock.
let changes = 0;
const off = onHoldChange(() => { changes++; });
grantChatAccess('c9');
holdAt('/app-lock');
assert.equal(hasChatAccess('c9'), false, 'locking the app withdraws access to locked chats');
assert.equal(isUnlocked(), false);
assert.equal(warm('vaultchat://join/ABC'), '');
markUnlocked();
assert.equal(getHold(), null);
assert.equal(changes, 2);
off();
assert.equal(consumeLaunchLink(), '/join/ABC');

// The rule the root layout covers screens by.
for (const p of ['/app-lock', '/onboard', '/onboard-mpin', '/email-verify', '/mpin-entry', '/mpin-recover', '/blocked',
  '/incoming-call', '/voicecall', '/videocall', '/group-call-active']) assert.equal(openWhileHeld(p), true, p);
for (const p of ['/', '/chats', '/chat', '/encrypted-notes', '/settings', '/lock', '/restore-backup', '/vault', '/onboarding'])
  assert.equal(openWhileHeld(p), false, p);

console.log('nativeIntent self-test: all checks passed');
