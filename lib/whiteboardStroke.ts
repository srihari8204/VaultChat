export const CANVAS_BG = '#FFFFFF';
export const DEFAULT_INK = '#111827';

export type Tool = 'pen' | 'eraser';
export type Point = { x: number; y: number };
export type PathData = { points: Point[]; color: string; width: number };

export function commitWhiteboardPath(points: Point[], tool: Tool, color: string, brushSize: number): PathData | null {
  if (points.length < 2) return null;
  return {
    points,
    color: tool === 'eraser' ? CANVAS_BG : color,
    width: tool === 'eraser' ? brushSize * 3 : brushSize,
  };
}

/**
 * One joined piece of a stroke: a bar from one touch sample to the next, with
 * round ends. Drawn as a dot per sample, a quick line was a row of separate
 * dots, on the board and in the picture that was sent.
 */
export function strokeSegment(from: Point, to: Point, width: number) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const len = Math.sqrt(dx * dx + dy * dy);
  return {
    left: (from.x + to.x) / 2 - (len + width) / 2,
    top: (from.y + to.y) / 2 - width / 2,
    width: len + width,
    height: width,
    transform: [{ rotate: `${Math.atan2(dy, dx)}rad` }],
  };
}
