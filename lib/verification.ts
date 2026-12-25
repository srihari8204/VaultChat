// lib/verification.ts — contact safety-number verification (#101).
//
// Supplies the public identity keys used to build a safety number, and persists
// the user's out-of-band "verified" decision (synced across devices via the
// backend). No secret material crosses this boundary — identity keys are public.

import { api } from './api';

/**
 * This device's own identity key, from its key store — never from the server.
 * With both halves of the number fetched, a server that handed your contact a
 * substitute key for you could show both sides the same number.
 */
export async function ownIdentityKey(): Promise<string | null> {
  const { exportE2EEKeys } = await import('../services/crypto/e2eeSession.rn');
  const { identity } = await exportE2EEKeys([]);
  return identity ? packedIdentityOf(identity) : null;
}

/** The stored identity's PUBLIC halves, packed exactly as the key bundle publishes them. */
export function packedIdentityOf(storedIdentity: string): string {
  const id = JSON.parse(storedIdentity) as { ikPub: string; signPub: string };
  return Buffer.from(id.ikPub + id.signPub, 'hex').toString('base64');
}

/** True when the open session with this contact was built on a DIFFERENT key than `packedKey`. */
export async function sessionUsesAnotherKey(contactId: string, packedKey: string): Promise<boolean> {
  try {
    const { e2eePeerIdentityKey } = await import('../services/crypto/e2eeSession.rn');
    const inUse = await e2eePeerIdentityKey(contactId);   // hex, or null when there is no session yet
    return !!inUse && inUse.toLowerCase() !== Buffer.from(packedKey, 'base64').subarray(0, 32).toString('hex');
  } catch { return false; }
}

/** A user's public packed identity key (base64), or null if they haven't provisioned E2EE. */
export async function fetchIdentityKey(userId: string): Promise<string | null> {
  try {
    const r = await api<{ identityKey: string }>(`/user/${encodeURIComponent(userId)}/identity`);
    return r?.identityKey ?? null;
  } catch (e: any) {
    if (e?.status === 404) return null;
    throw e;
  }
}

// protobuf-migration. Decodes the typed answer into the SAME object the JSON
// path produces.
//
// `?? []` is belt-and-braces, not decoration: protobuf-es initialises a
// repeated field to [], so an account with no verifications arrives as a
// ZERO-BYTE body and still decodes to an empty array — never undefined, which
// getVerifiedContacts would otherwise have to paper over a second time.
//
// The dynamic import carries no `.js` suffix: Metro cannot resolve one, and tsc
// does not catch it.
async function decodeContactVerifications(bytes: Uint8Array): Promise<{ verified: string[] }> {
  const { ContactVerifications: Wire } = await import('./ccwire/gen/ccwire/v1/contact_verifications_pb');
  return { verified: Wire.fromBinary(bytes).verified ?? [] };
}

/** Contact ids the user has marked as verified. */
export async function getVerifiedContacts(): Promise<string[]> {
  // Passing a decoder only OFFERS protobuf. A server that answers JSON — every
  // deployment until the Go half ships — is parsed by the unchanged path in
  // api(), with no second request.
  const r = await api<{ verified: string[] }>('/user/contact-verifications',
    { proto: decodeContactVerifications });
  return r?.verified ?? [];
}

/** Set or clear the verified flag for a contact. */
export async function setContactVerified(contactId: string, verified: boolean): Promise<void> {
  await api('/user/contact-verifications', { method: 'POST', json: { contactId, verified } });
}

// ── What was verified ─────────────────────────────────────────────────
// The backend keeps one yes/no per contact, so a mark outlived the keys it was
// given for. This device also remembers the number itself: when it no longer
// matches, the keys have changed since and the mark means nothing.
// The `vc_peer_ik_` prefix keeps it out of backups, like the keys of
// lib/keyChange.ts; the account id keeps two accounts on one phone apart.
// AsyncStorage is imported where it is used: this module is also loaded in Node.
const numberKey = (myId: string, contactId: string) => `vc_peer_ik_verified_${myId}_${contactId}`;
const storage = async () => (await import('@react-native-async-storage/async-storage')).default;

/** The safety number this device saw when the contact was verified, if it did. */
export async function getVerifiedNumber(myId: string, contactId: string): Promise<string | null> {
  return (await storage()).getItem(numberKey(myId, contactId)).catch(() => null);
}

export async function rememberVerifiedNumber(myId: string, contactId: string, number: string | null): Promise<void> {
  const s = await storage();
  if (number) await s.setItem(numberKey(myId, contactId), number);
  else await s.removeItem(numberKey(myId, contactId));
}

export default {};
