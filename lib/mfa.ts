// lib/mfa.ts — device-level MFA (biometric / device PIN) on top of the account.
// A random 256-bit token in SecureStore marks MFA "on" for this device; the
// server mirror is users.mfa_enabled (POST /auth/mfa/configure). When on, a cold
// launch is gated by biometric OR the account MPIN (see app/app-lock.tsx).

import * as Crypto from 'expo-crypto';
import * as LocalAuthentication from 'expo-local-authentication';
import * as SecureStore from 'expo-secure-store';
import { configureMfa } from './onboarding';
import { markUnlocked } from './sessionLock';

export const MFA_TOKEN_KEY = 'vc.mfa.token';

export async function isMfaEnabled(): Promise<boolean> {
  try { return !!(await SecureStore.getItemAsync(MFA_TOKEN_KEY)); } catch { return false; }
}

export async function deviceSecurityAvailable(): Promise<boolean> {
  try { return (await LocalAuthentication.hasHardwareAsync()) && (await LocalAuthentication.isEnrolledAsync()); }
  catch { return false; }
}

// Prompt biometric, store the device token, mirror to the server. Returns false
// if the device has no enrolled security or the user dismisses the prompt.
// THROWS when the change could not be made (storage or server); MFA is then
// left OFF on this device, so the caller's switch must stay off too.
export async function enableMfa(): Promise<boolean> {
  if (!(await deviceSecurityAvailable())) return false;
  const r = await LocalAuthentication.authenticateAsync({ promptMessage: 'Confirm to enable VaultChat MFA' });
  if (!r.success) return false;
  const bytes = await Crypto.getRandomBytesAsync(32);
  const token = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  markUnlocked();   // just authenticated — turning the lock on must not lock the user out mid-screen
  await SecureStore.setItemAsync(MFA_TOKEN_KEY, token);
  try {
    await configureMfa(true);
  } catch (e) {
    // The token alone turns the launch lock on. Take it back out, or the device
    // would be locked while the switch (and the server) still say "off".
    await SecureStore.deleteItemAsync(MFA_TOKEN_KEY).catch(() => {});
    throw e;
  }
  return true;
}

// THROWS when the change could not be made; MFA is then still ON on this
// device (check isMfaEnabled() for the state to show).
export async function disableMfa(): Promise<void> {
  // Server first: if it cannot be reached nothing has changed locally.
  await configureMfa(false);
  try {
    await SecureStore.deleteItemAsync(MFA_TOKEN_KEY);
  } catch (e) {
    // The lock is still on here — put the server mirror back to match.
    configureMfa(true).catch(() => {});
    throw e;
  }
}

// Launch-gate biometric prompt (no enrollment side effects).
export async function promptBiometricUnlock(): Promise<boolean> {
  try {
    const r = await LocalAuthentication.authenticateAsync({ promptMessage: 'Unlock VaultChat', fallbackLabel: 'Use MPIN' });
    return r.success;
  } catch { return false; }
}
