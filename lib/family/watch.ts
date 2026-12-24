// App-wide family alert watcher.
//
// Crossings, SOS, check-ins and Emergency Connect from OTHER members arrive as
// end-to-end encrypted messages in the circle's chat. They were only read and
// turned into alerts by the Family Space screen, so a guardian who was anywhere
// else in the app saw an ordinary "new message" notification at best. This
// listens for the whole signed-in session and feeds the same ingestion.
//
// Limits: it runs while the app's JS is alive (foreground, or background with
// the connection kept up). A phone whose app has been killed still depends on
// the server's push.
import { addPersistentListener } from '../socket';
import { listCircles } from './store';
import { ingestCircle } from './presence';

let off: (() => void) | null = null;
let me = '';
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function schedule(circleId: string): void {
  if (timers.has(circleId)) return;
  timers.set(circleId, setTimeout(() => {
    timers.delete(circleId);
    if (me) ingestCircle(circleId, me).catch(() => {});
  }, 1500));
}

/** Start (or re-point) the watcher for the signed-in user. */
export async function startFamilyWatch(meId: string): Promise<void> {
  if (!meId) return;
  if (off && me === String(meId)) return;
  stopFamilyWatch();
  me = String(meId);
  off = addPersistentListener('new_message', async (m: any) => {
    if (!m?.chatId || (m.type !== 'system' && m.type !== 'text')) return;
    if (String(m.senderId ?? '') === me) return;
    const circles = await listCircles().catch(() => []);
    if (circles.some(c => String(c.id) === String(m.chatId))) schedule(String(m.chatId));
  });
  // Catch up on anything that arrived while the app was closed.
  const circles = await listCircles().catch(() => []);
  for (const c of circles) schedule(String(c.id));
}

export function stopFamilyWatch(): void {
  try { off?.(); } catch {}
  off = null; me = '';
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
}

export default {};
