// lib/scheduledLocalCopy.ts — the SENDER's own plaintext copy of scheduled
// messages, keyed by the server row id.
//
// Scheduled messages are E2E-encrypted before they reach the server, so the
// server (and therefore the /scheduled list) only holds ciphertext the sender
// can't self-decrypt. This local map is what the Scheduled tray shows the sender
// as the preview. Purely local, cleaned up on cancel/delivery.

import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'scheduled_plain_v1';
type Copies = Record<string, string>;

async function read(): Promise<Copies> {
  try { const r = await AsyncStorage.getItem(KEY); return r ? JSON.parse(r) : {}; } catch { return {}; }
}
async function write(m: Copies): Promise<void> {
  try { await AsyncStorage.setItem(KEY, JSON.stringify(m)); } catch {}
}

// Every read-modify-write goes through this chain, so a copy saved while a
// reconcile is pruning is not overwritten by the reconcile's older snapshot.
let chain: Promise<unknown> = Promise.resolve();
function update(fn: (m: Copies) => boolean): Promise<void> {
  const run = chain.then(async () => { const m = await read(); if (fn(m)) await write(m); });
  chain = run.catch(() => {});
  return run;
}

export async function putScheduledCopy(id: string, plaintext: string): Promise<void> {
  await update((m) => { m[id] = plaintext; return true; });
}
export async function getScheduledCopy(id: string): Promise<string | null> {
  const m = await read(); return m[id] ?? null;
}
export async function deleteScheduledCopy(id: string): Promise<void> {
  await update((m) => { if (m[id] === undefined) return false; delete m[id]; return true; });
}

// ── After delivery ──────────────────────────────────────────────────────────
// Once the server delivers a scheduled message it is an ordinary chat message —
// but one this device never "sent", so its plaintext was never filed under the
// message's id and the sender saw their own message as one that can't be
// decrypted. File the saved copy under the delivered message's id. (The copy
// itself stays: the Scheduled screen still lists delivered rows for a week.)

const FILED_KEY = 'scheduled_filed_v1';   // scheduled ids already filed under their message id
let reconciling: Promise<string[]> | null = null;

// When each still-waiting copy is due, as of the last fetch (this run only).
// Callers ask on every chat open and every one of our own messages arriving;
// while nothing is due there is nothing to learn from the server.
const dueAt = new Map<string, number>();
const DUE_SLACK_MS = 2 * 60_000;   // device clock vs the server's

/** Returns the ids of chats that gained a readable message. Cheap when there is
 *  nothing to do: no request is made unless an unfiled copy exists and is due
 *  (or its due time is not known yet). `force` asks regardless of due times —
 *  for when one of our own messages has arrived that we cannot read. */
export function reconcileScheduledCopies(force = false): Promise<string[]> {
  if (reconciling) return reconciling;
  reconciling = (async () => {
    const copies = await read();
    let filed: string[] = [];
    try { const r = await AsyncStorage.getItem(FILED_KEY); const p = r ? JSON.parse(r) : []; if (Array.isArray(p)) filed = p; } catch {}
    const waiting = Object.keys(copies).filter((id) => !filed.includes(id));
    if (!waiting.length) return [];
    const soon = Date.now() + DUE_SLACK_MS;
    if (!force && waiting.every((id) => (dueAt.get(id) ?? 0) > soon)) return [];

    const { listScheduledMessages, cacheOwnPlaintext } = await import('./chatService');
    const rows = await listScheduledMessages();
    const touched = new Set<string>();
    for (const r of rows) {
      const id = String(r.id);
      if (!waiting.includes(id)) continue;
      const messageId = Number(r.messageId);
      if (!r.sentAt || !(messageId > 0)) {
        const t = Date.parse(r.sendAt);
        if (Number.isFinite(t)) dueAt.set(id, t);
        continue;
      }
      await cacheOwnPlaintext(r.chatId, messageId, copies[id]);
      filed.push(id);
      dueAt.delete(id);
      touched.add(r.chatId);
    }
    // The server keeps delivered rows for a week and returns at most 200; when
    // the list is complete, forget whatever it no longer knows about.
    if (rows.length < 200) {
      const known = new Set(rows.map((r) => String(r.id)));
      const stale = Object.keys(copies).filter((id) => !known.has(id));
      if (stale.length) {
        // Only the ids judged stale above — never a copy saved since.
        await update((m) => {
          let dropped = false;
          for (const id of stale) if (m[id] !== undefined) { delete m[id]; dropped = true; }
          return dropped;
        });
        for (const id of stale) dueAt.delete(id);
      }
      filed = filed.filter((id) => known.has(id));
    }
    try { await AsyncStorage.setItem(FILED_KEY, JSON.stringify(filed)); } catch {}
    return [...touched];
  })().catch(() => [] as string[]).finally(() => { reconciling = null; });
  return reconciling;
}

export default { putScheduledCopy, getScheduledCopy, deleteScheduledCopy, reconcileScheduledCopies };
