// npx tsx lib/ringTracker.selftest.ts
import assert from 'node:assert';
import {
  acceptOnRingScreen, getRingScreenPeer, getRingingPeer, releaseRing, ringOnScreen, setRingScreenAccept,
  setRingScreenPeer, setRingingPeer,
} from './ringTracker';

const realNow = Date.now;
let now = 1_000_000;
Date.now = () => now;
try {
  // A marker nothing cleared (the app was in the background and the caller gave
  // up) runs out, so the next call from the same person rings.
  setRingingPeer('a');
  now += 45_000;
  assert.equal(getRingingPeer(), 'a', 'still ringing for the length of a ring');
  now += 16_000;
  assert.equal(getRingingPeer(), null, 'an abandoned marker runs out');

  // A call screen closing releases its own caller only.
  setRingingPeer('b'); setRingScreenPeer('b');
  releaseRing('a');
  assert.equal(getRingingPeer(), 'b', "somebody else's ring is left alone");
  assert.equal(getRingScreenPeer(), 'b');
  releaseRing('b');
  assert.equal(getRingingPeer(), null);
  assert.equal(getRingScreenPeer(), null);

  // Declined: the ring already on its way is ignored, a new call is not.
  setRingingPeer('c'); setRingScreenPeer('c');
  releaseRing('c', true);
  assert.equal(getRingScreenPeer(), null, 'the screen is gone at once');
  assert.equal(getRingingPeer(), 'c', 'a late repeat ring is still de-duped');
  now += 2_600;
  assert.equal(getRingingPeer(), null, 'calling again after a decline rings');

  // Answer on the notification uses the ring screen, if that caller has one.
  let accepted = 0;
  assert.equal(acceptOnRingScreen('d'), false, 'no ring screen: the caller opens the call itself');
  setRingScreenAccept('d', () => { accepted++; });
  assert.equal(acceptOnRingScreen('e'), false, "somebody else's ring is not answered");
  setRingScreenAccept('e', null);
  assert.equal(acceptOnRingScreen('d'), true);
  assert.equal(accepted, 1);
  assert.equal(ringOnScreen(), 'd');
  setRingScreenAccept('d', null);
  assert.equal(acceptOnRingScreen('d'), false);
  assert.equal(ringOnScreen(), null);
} finally { Date.now = realNow; }
console.log('ringTracker ok');
