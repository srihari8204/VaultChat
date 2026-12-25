import assert from 'node:assert/strict';
import { commitWhiteboardPath, strokeSegment } from './whiteboardStroke';

const points = [{ x: 1, y: 2 }, { x: 3, y: 4 }];

assert.equal(commitWhiteboardPath([{ x: 1, y: 2 }], 'pen', '#111827', 4), null);
assert.deepEqual(commitWhiteboardPath(points, 'pen', '#FF3C6E', 8), {
  points,
  color: '#FF3C6E',
  width: 8,
});
assert.deepEqual(commitWhiteboardPath(points, 'eraser', '#FF3C6E', 8), {
  points,
  color: '#FFFFFF',
  width: 24,
});

// A quick horizontal line: the piece covers the whole gap between two samples
// (100 apart) plus the round ends, instead of a 4-wide dot at the far one.
assert.deepEqual(strokeSegment({ x: 10, y: 50 }, { x: 110, y: 50 }, 4), {
  left: 8, top: 48, width: 104, height: 4, transform: [{ rotate: '0rad' }],
});
// Straight down: same length, turned a quarter, still centred between the two.
const down = strokeSegment({ x: 20, y: 0 }, { x: 20, y: 30 }, 6);
assert.deepEqual([down.left + down.width / 2, down.top + down.height / 2, down.width], [20, 15, 36]);
assert.equal(down.transform[0].rotate, `${Math.PI / 2}rad`);

console.log('whiteboard.selftest: 6 assertions passed');
