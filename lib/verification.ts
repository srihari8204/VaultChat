// lib/verification.ts — contact safety-number verification (#101).
//
// Supplies the public identity keys used to build a safety number, and persists
// the user's out-of-band "verified" decision (synced across devices via the
// backend). No secret material crosses this boundary — identity keys are public.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { api } from './api';

/**
 * This device's own identity key, from its key store — never from the server.
 * With both halves of the number fetched, a server that handed your contact a
 * substitute key for you could show both sides the same number.
 */
export async function ownIdentityKey(): Promise<string | null> {
  const { e2eeOwnIdentityKey } = await import('../services/crypto/e2eeSession.rn');
  return e2eeOwnIdentityKey();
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

/** Contact ids the user has marked as verified. */
export async function getVerifiedContacts(): Promise<string[]> {
  const r = await api<{ verified: string[] }>('/user/contact-verifications');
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
// (Account data: cleared on an account switch with the rest of AsyncStorage.)
const NUMBERS_KEY = 'vc_verified_numbers_v1';

async function readNumbers(): Promise<Record<string, string>> {
  try {
    const p = JSON.parse((await AsyncStorage.getItem(NUMBERS_KEY)) || '{}');
    return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
  } catch { return {}; }
}

/** The safety number this device saw when the contact was verified, if it did. */
export async function getVerifiedNumber(contactId: string): Promise<string | null> {
  return (await readNumbers())[contactId] ?? null;
}

export async function rememberVerifiedNumber(contactId: string, number: string | null): Promise<void> {
  const all = await readNumbers();
  if (number) all[contactId] = number; else delete all[contactId];
  await AsyncStorage.setItem(NUMBERS_KEY, JSON.stringify(all));
}

export default {};
