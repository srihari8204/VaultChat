// lib/family/watch.ts — app-wide listener for other members' SOS.
//
// An SOS, an Emergency Connect or an "I'm OK" from another member arrives as an
// end-to-end encrypted `system` message in the space's chat. Only the Family
// screen turned those into alerts, so a guardian anywhere else in the app saw
// an ordinary "New message" at best. This listens for the whole signed-in
// session and feeds the same ingestion.
//
// Limit: it runs while the app's JS is alive. A phone whose app was killed
// still depends on the server's push, and catches up here on the next start.

import { addPersistentListener } from '../socket';
import { listGroups } from '../groups/store';
import { ingestCircle } from './presence';

let off: (() => void) | null = null;
let me = '';
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Coalesce a burst into one fetch per space. */
function schedule(circleId: string): void {
  if (timers.has(circleId)) return;
  timers.set(circleId, setTimeout(() => {
    timers.delete(circleId);
    if (me) ingestCircle(circleId, me).catch(() => {});
  }, 1500));
}

/** Start (or re-point) the watcher for the signed-in user. */
export async function startFamilyWatch(meId: string): Promise<void> {
  if (!meId || (off && me === meId)) return;
  stopFamilyWatch();
  me = meId;
  off = addPersistentListener('new_message', async (m: any) => {
    if (m?.type !== 'system' || !m.chatId || String(m.senderId ?? '') === me) return;
    if ((await listGroups()).some((g) => String(g.id) === String(m.chatId))) schedule(String(m.chatId));
  });
  // Anything that arrived while the app was closed.
  for (const g of await listGroups()) schedule(String(g.id));
}

export function stopFamilyWatch(): void {
  off?.();
  off = null; me = '';
  timers.forEach((t) => clearTimeout(t));
  timers.clear();
}
