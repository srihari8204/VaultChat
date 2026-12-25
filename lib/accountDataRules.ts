// lib/accountDataRules.ts — the decisions behind lib/accountData.ts, with no
// native imports so lib/accountData.selftest.ts can run them.

/** AsyncStorage keys that describe the PHONE. Everything else is erased when a
 *  different account takes the phone over: a new key is account data unless it
 *  is added here. */
export const DEVICE_KEYS: ReadonlySet<string> = new Set([
  'vc_theme_pref', 'vaultchat.lang', 'shopbook.lang', 'vc_sound_prefs', 'vc_vision_comfort_v1',
  'vc_reader_settings_v1', 'vc_netstate_v1', 'vc_call_reliability_done', 'vc_media_migrated_v1',
  'vaultchat.remoteFlags.v1', 'vaultchat.usageCounter.enabled',
]);

/** SecureStore cannot be listed, so the account's keys are named. (Tokens, the
 *  device PIN, the cached profile, the message keys: purgeAccountData.) */
export const SECURE_ACCOUNT_KEYS: readonly string[] = [
  'vc.mfa.token',                                            // the app lock switch
  'vc_notes_dek_v1',                                         // notes
  'vault_manifest', 'vc_vault_pin_v1', 'vault_vc_pin_fail_state', 'vault_last_backup',   // vault files
  'vault_chat_code', 'vault_chat_code_expiry', 'vc_chat_pin_fails',
  'vc_backup_dek', 'vc_backup_e2ee_secret', 'vc_backup_e2ee_header',   // or their backup is sealed under the old account's key
  'vc_audit_key', 'vc_family_bg_key', 'vc_shadow_code_hash', 'vc_session_active',
];

/** AsyncStorage keys that go with the chats on EVERY sign-out. */
export function isChatLeftover(key: string): boolean {
  return key.startsWith('vc_draft_')                         // typed but not sent (and vc_draft_index)
    || key.startsWith('vc_group_task_reminders_')            // booked alerts, now cancelled: book them again
    || key.startsWith('push:last')                           // "already registered", no longer true
    || ['scheduled_plain_v1', 'vc_message_reminders_v1', 'vc_chat_dir_v1', 'vc_notif_seen_v1',
      'vc_msg_queue_v1', 'vc_media_outbox_v1', 'scheduled_queue_v1'].includes(key);
}

/** 'ask' only when another account is KNOWN to own what is here. An unknown owner
 *  is never treated as somebody else: that would offer to erase the user's own
 *  notes on the first sign-in after an update. */
export function signInPlan(owner: string, userId: string): 'go' | 'ask' {
  return owner && owner !== userId ? 'ask' : 'go';
}
