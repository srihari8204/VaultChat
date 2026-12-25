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

export async function putScheduledCopy(id: string, plaintext: string): Promise<void> {
  const m = await read(); m[id] = plaintext; await write(m);
}
export async function getScheduledCopy(id: string): Promise<string | null> {
  const m = await read(); return m[id] ?? null;
}
export async function deleteScheduledCopy(id: string): Promise<void> {
  const m = await read(); if (m[id] !== undefined) { delete m[id]; await write(m); }
}

// ── After delivery ──────────────────────────────────────────────────────────
// Once the server delivers a scheduled message it is an ordinary chat message —
// but one this device never "sent", so its plaintext was never filed under the
// message's id and the sender saw their own message as one that can't be
// decrypted. File the saved copy under the delivered message's id. (The copy
// itself stays: the Scheduled screen still lists delivered rows for a week.)

const FILED_KEY = 'scheduled_filed_v1';   // scheduled ids already filed under their message id
let reconciling: Promise<string[]> | null = null;

/** Returns the ids of chats that gained a readable message. Cheap when there is
 *  nothing waiting: no request is made unless an unfiled copy exists. */
export function reconcileScheduledCopies(): Promise<string[]> {
  if (reconciling) return reconciling;
  reconciling = (async () => {
    const copies = await read();
    let filed: string[] = [];
    try { const r = await AsyncStorage.getItem(FILED_KEY); filed = r ? JSON.parse(r) : []; } catch {}
    const waiting = Object.keys(copies).filter((id) => !filed.includes(id));
    if (!waiting.length) return [];

    const { listScheduledMessages, cacheOwnPlaintext } = await import('./chatService');
    const rows = await listScheduledMessages();
    const touched = new Set<string>();
    for (const r of rows) {
      const id = String(r.id);
      const messageId = Number(r.messageId);
      if (!waiting.includes(id) || !r.sentAt || !(messageId > 0)) continue;
      await cacheOwnPlaintext(r.chatId, messageId, copies[id]);
      filed.push(id);
      touched.add(r.chatId);
    }
    // The server keeps delivered rows for a week and returns at most 200; when
    // the list is complete, forget whatever it no longer knows about.
    if (rows.length < 200) {
      const known = new Set(rows.map((r) => String(r.id)));
      let dropped = false;
      for (const id of Object.keys(copies)) if (!known.has(id)) { delete copies[id]; dropped = true; }
      if (dropped) await write(copies);
      filed = filed.filter((id) => known.has(id));
    }
    try { await AsyncStorage.setItem(FILED_KEY, JSON.stringify(filed)); } catch {}
    return [...touched];
  })().catch(() => [] as string[]).finally(() => { reconciling = null; });
  return reconciling;
}

export default { putScheduledCopy, getScheduledCopy, deleteScheduledCopy, reconcileScheduledCopies };
