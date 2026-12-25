// lib/mediaAttachments.ts — E2E media: encrypt-on-upload + decrypt-on-fetch.
//
// uploadEncryptedAttachment: encrypt the file, upload the ciphertext (server
// stores opaque bytes), remember the key locally, return the attachment id +
// key. The caller embeds the key in the E2E message via buildMediaContent().
//
// getDecryptedAttachmentUri: resolve a renderable local file:// URI — download
// the ciphertext, decrypt with the stored key, cache it. If we have no key
// (plaintext/legacy media or a group chat), fall back to the direct auth'd URL.

import * as FileSystem from 'expo-file-system/legacy';
import { uploadAttachment, attachmentUrl, type UploadResult } from './chatService';
import { getAccessToken } from './api';
import {
  newMediaKey, encryptMediaB64, decryptMediaB64,
  encryptMediaFile, decryptMediaFile, type MediaKey,
} from './mediaCrypto';
import { putMediaKey, getMediaKey } from './mediaKeyStore';

export interface EncryptedUpload { attachmentId: string; mediaKey: MediaKey }

// Encrypt `uri`'s bytes, upload the ciphertext, stash the key by attachment id.
//
// P3.1: encryption STREAMS through the native cipher in 4 MB slices
// (mediaCrypto.encryptMediaFile) — the old path held ~4× the file size in the
// JS heap at once (base64 read + plaintext Buffer + ciphertext Buffer + base64
// write) and OOM'd on large videos. Wire format is unchanged (ct||tag, same
// key+nonce), so recipients on any build decrypt it. The whole-file path
// remains only as the Expo Go fallback (no native modules there).
export async function uploadEncryptedAttachment(
  uri: string, filename: string, _mime: string, opts: { viewOnce?: boolean; signal?: AbortSignal } = {},
): Promise<EncryptedUpload> {
  const mk = newMediaKey();
  const tmp = (FileSystem as any).cacheDirectory + `enc_${Date.now()}_${filename.replace(/[^\w.-]/g, '_')}`;
  let streamed = false;
  try {
    streamed = await encryptMediaFile(uri, tmp, mk);
  } catch (e) {
    await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
    throw e;
  }
  if (!streamed) {
    // Expo Go fallback — whole file through the JS heap (bounded use only).
    const fileB64 = await FileSystem.readAsStringAsync(uri, { encoding: 'base64' });
    const ctB64 = encryptMediaB64(fileB64, mk);
    await FileSystem.writeAsStringAsync(tmp, ctB64, { encoding: 'base64' }); // writes the raw ciphertext bytes
  }
  let res: UploadResult;
  try {
    // Upload as opaque bytes so the server never treats it as an image/etc.
    res = await uploadAttachment(tmp, filename, 'application/octet-stream', opts);
  } finally {
    await FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => {});
  }
  await putMediaKey(res.id, mk);
  return { attachmentId: res.id, mediaKey: mk };
}

// A refused download leaves the server's JSON error in the target file. Read it
// for the revoke signal (410 + { revoked: true }): a recipient who was offline
// when the sender revoked never got the socket event, and this is where their
// device learns of it and destroys the key and local copies. The returned error
// carries `status`, and `revoked` when that is what the refusal meant.
async function downloadRefused(attachmentId: string, status: number, file: string): Promise<Error> {
  let body: any = null;
  if (status === 410) { try { body = JSON.parse(await FileSystem.readAsStringAsync(file)); } catch {} }
  await FileSystem.deleteAsync(file, { idempotent: true }).catch(() => {});
  let revoked = false;
  try { revoked = await (await import('./protectedMedia')).handleFetchStatus(attachmentId, status, body); } catch {}
  return Object.assign(new Error(`attachment ${attachmentId} download failed (${status})`), { status, revoked });
}

// Download an attachment's ciphertext to disk (streaming) and decrypt it to
// `dest` in bounded memory. Falls back to the whole-file JS path (fetch →
// arrayBuffer → decrypt) only when the native engines are absent.
async function downloadAndDecrypt(
  attachmentId: string, mk: MediaKey, dest: string, headers?: Record<string, string>,
): Promise<void> {
  const ctTmp = (FileSystem as any).cacheDirectory + `ct_${attachmentId}_${Date.now()}`;
  try {
    const r = await FileSystem.downloadAsync(attachmentUrl(attachmentId), ctTmp, { headers });
    if ((r.status ?? 0) >= 400) throw await downloadRefused(attachmentId, r.status, ctTmp);
    const streamed = await decryptMediaFile(ctTmp, dest, mk);
    if (!streamed) {
      const ctB64 = await FileSystem.readAsStringAsync(ctTmp, { encoding: 'base64' });
      const ptB64 = decryptMediaB64(ctB64, mk);
      await FileSystem.writeAsStringAsync(dest, ptB64, { encoding: 'base64' });
    }
  } finally {
    await FileSystem.deleteAsync(ctTmp, { idempotent: true }).catch(() => {});
  }
}

// Resolve a renderable URI for an attachment, decrypting if we hold a key.
export async function getDecryptedAttachmentUri(
  attachmentId: string,
): Promise<{ uri: string; headers?: Record<string, string> }> {
  const token = await getAccessToken();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;

  const mk = await getMediaKey(attachmentId);
  if (!mk) return { uri: attachmentUrl(attachmentId), headers }; // plaintext / no key

  const cached = (FileSystem as any).cacheDirectory + `dec_${attachmentId}`;
  const info = await FileSystem.getInfoAsync(cached);
  if (!info.exists) {
    // P3.1: download to disk + streaming decrypt — the old fetch→arrayBuffer→
    // base64 path held the whole ciphertext AND plaintext in the JS heap (the
    // exact pattern the plaintext branch was rewritten to avoid).
    await downloadAndDecrypt(attachmentId, mk, cached, headers);
  }
  return { uri: cached }; // local decrypted file; no auth header needed
}

// Resolve ANY attachment (plaintext or encrypted) to a local file:// URI.
// expo-av's Android <Video> won't send auth headers, so video playback must
// come from a local file — this downloads (with the Bearer header) and decrypts
// if we hold a key, caching the result. Uses the same fetch+write path proven by
// getDecryptedAttachmentUri (never depends on FileSystem.downloadAsync, which is
// absent from the SDK 54 main module).
// Persistent on-device media store (NOT the cache dir — "Clear cache" wipes that
// and the server purges its copy after delivery). Lives under documentDirectory,
// so downloaded media survives cache clears and server-side purge, like
// WhatsApp's media folder. Removed only on uninstall.
const MEDIA_DIR = (FileSystem as any).documentDirectory + 'media/';
let _mediaDirReady = false;
async function ensureMediaDir(): Promise<void> {
  if (_mediaDirReady) return;
  try { await FileSystem.makeDirectoryAsync(MEDIA_DIR, { intermediates: true }); } catch {}
  _mediaDirReady = true;
}

export async function getAttachmentLocalUri(attachmentId: string): Promise<string> {
  const token = await getAccessToken();
  const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
  const mk = await getMediaKey(attachmentId);

  await ensureMediaDir();
  const cached = MEDIA_DIR + `media_${attachmentId}`;
  // Migrate any file previously saved in the cache dir so existing media isn't re-downloaded.
  const info = await FileSystem.getInfoAsync(cached);
  if (info.exists && (info as any).size) return cached;

  if (!mk) {
    // Plaintext: STREAM the bytes straight to disk. Never load the whole file
    // into memory — doing that (fetch→arrayBuffer→base64) OOM'd when several
    // video bubbles resolved at once. downloadAsync (legacy) writes to disk.
    // Into a side file first: a download cut short (app killed, connection
    // dropped) otherwise left a partial file here that passed the "already
    // saved" check above and was served as the whole video from then on.
    const part = cached + '.part';
    try {
      const r = await FileSystem.downloadAsync(attachmentUrl(attachmentId), part, { headers });
      if ((r.status ?? 0) >= 400) throw await downloadRefused(attachmentId, r.status, part);
      await FileSystem.deleteAsync(cached, { idempotent: true }).catch(() => {});
      await FileSystem.moveAsync({ from: part, to: cached });
    } catch (e) {
      await FileSystem.deleteAsync(part, { idempotent: true }).catch(() => {});
      throw e;
    }
    return cached;
  }

  // Encrypted: download to disk + streaming decrypt (P3.1) — bounded memory
  // even when several video bubbles resolve at once.
  await downloadAndDecrypt(attachmentId, mk, cached, headers);
  return cached;
}

// ── Media envelope (the E2E-encrypted message content for a media message) ──
// We pack the caption + key into the content that the per-peer Double Ratchet
// encrypts, so the key is delivered E2E (never in plaintext meta).
export function buildMediaContent(caption: string, mk: MediaKey): string {
  return JSON.stringify({ t: caption || '', mk });
}

// Parse a decrypted media-message content. Stores the key locally (so the
// recipient's galleries can decrypt) and returns the caption to display.
export async function parseMediaContent(
  attachmentId: string | undefined, decrypted: string,
): Promise<string> {
  try {
    const j = JSON.parse(decrypted);
    if (j && j.mk && j.mk.k && j.mk.n) {
      if (attachmentId) await putMediaKey(attachmentId, j.mk as MediaKey);
      return typeof j.t === 'string' ? j.t : '';
    }
  } catch { /* legacy/plaintext caption */ }
  return decrypted;
}
