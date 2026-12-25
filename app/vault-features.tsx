import { AppText as Text } from '../components/ui/Text';
import { AuroraBackground } from '../components/ui';
import { Ionicons } from '@expo/vector-icons';
// app/vault-features.tsx
// crazzychat premium security features
//
// 1. Temp Chat Codes — generate a time-limited invite code
//    that auto-expires and can only be used once
// 2. Disappearing Messages — the account's default timer for new chats
//    (the same server setting Settings shows)
// 3. App Lock — link to Device MFA in Settings
// 4. Vault file list — link to the Vault, which can export its file list
//
// Every control here does something. The lock-after timer, "Screenshot Alerts"
// and "Incognito Keyboard" only wrote a SecureStore value nothing ever read, so
// they are gone, like hideChatPreview before them.


import React, { useState, useEffect, useMemo } from 'react';
import {
  View, TouchableOpacity, StyleSheet,
  ScrollView, Alert, ActivityIndicator,
  Modal, Share,
} from 'react-native';
import { useRouter } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import { copyAndAutoClear } from '../lib/clipboardSafe';
import { createSyncCode, getSettings, updateSettings } from '../lib/chatService';
import type { Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { HEADER_TOP, SCREEN_BOTTOM } from '../constants/layout';

// REMOVED: hidePreviewInApp / hideChatPreview. Both were written to SecureStore
// and read by nothing — and "Hide message text in notification tray" described
// hiding text that is never sent: the server pushes data-only FCM with no body
// and the client hardcodes 'New message'. A switch that claims to protect you
// and does nothing is worse than no switch. The real notification control now
// lives in app/notifications.tsx → PRIVACY (lib/privacyPrefs.ts).

// ─────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────

// Same presets as Settings.
const DISAPPEAR_OPTIONS: { label: string; seconds: number }[] = [
  { label: 'Off',      seconds: 0 },
  { label: '24 hours', seconds: 86400 },
  { label: '7 days',   seconds: 7 * 86400 },
  { label: '90 days',  seconds: 90 * 86400 },
];

// ─────────────────────────────────────────────────────────────────
// Main Screen
// ─────────────────────────────────────────────────────────────────

export default function VaultFeaturesScreen() {
  const { colors: c, scheme } = useTheme();
  const styles = useMemo(() => makeStyles(c, scheme === 'light'), [c, scheme]);
  const modalStyles = useMemo(() => makeModalStyles(c), [c]);
  const router = useRouter();

  // Default disappearing timer, in seconds. An account setting kept on the
  // server; null until it has been read.
  const [disappearSeconds, setDisappearSeconds] = useState<number | null>(null);
  const [savingTimer,      setSavingTimer]      = useState(false);

  // Temp chat code
  const [chatCode,      setChatCode]      = useState<string | null>(null);
  const [codeExpiry,    setCodeExpiry]    = useState<string | null>(null);
  const [generatingCode,setGeneratingCode]= useState(false);
  const [codeCopied,    setCodeCopied]    = useState(false);

  // Disappear picker modal
  const [showDisappear, setShowDisappear] = useState(false);

  // ── Load settings ─────────────────────────────────────────────
  useEffect(() => {
    loadDisappear();
    loadCode();
  }, []);

  const loadDisappear = async () => {
    try {
      const s = await getSettings();
      setDisappearSeconds(s.defaultDisappearingSeconds ?? 0);
    } catch { /* stays null: the row shows a dash and says why when tapped */ }
  };

  const saveDisappear = async (seconds: number) => {
    if (savingTimer) return;
    const prev = disappearSeconds;
    setSavingTimer(true);
    setDisappearSeconds(seconds);
    try {
      await updateSettings({ defaultDisappearingSeconds: seconds });
    } catch (e: any) {
      setDisappearSeconds(prev);
      Alert.alert('Not saved', e?.message ?? 'Could not save the default timer.');
    } finally { setSavingTimer(false); }
  };

  const disappearLabel = disappearSeconds == null
    ? '—'
    : DISAPPEAR_OPTIONS.find(o => o.seconds === disappearSeconds)?.label
      ?? (disappearSeconds >= 86400 ? `${Math.round(disappearSeconds / 86400)} days` : `${Math.round(disappearSeconds / 3600)} hours`);

  const loadCode = async () => {
    try {
      const code   = await SecureStore.getItemAsync('vault_chat_code');
      const expiry = await SecureStore.getItemAsync('vault_chat_code_expiry');
      if (code && expiry) {
        // Check if still valid
        if (new Date(expiry) > new Date()) {
          setChatCode(code);
          setCodeExpiry(expiry);
        } else {
          // Expired — clean up
          await SecureStore.deleteItemAsync('vault_chat_code');
          await SecureStore.deleteItemAsync('vault_chat_code_expiry');
        }
      }
    } catch {}
  };

  // ── Generate temp chat code ───────────────────────────────────
  const handleGenerateCode = async () => {
    setGeneratingCode(true);
    try {
      // Use the real mutual-consent sync-code backend (5-min, single-use).
      // The recipient enters it under "Add Contact → Enter Their Code".
      const { code } = await createSyncCode();
      const expiryStr = new Date(Date.now() + 5 * 60 * 1000).toISOString();

      await SecureStore.setItemAsync('vault_chat_code', code);
      await SecureStore.setItemAsync('vault_chat_code_expiry', expiryStr);

      setChatCode(code);
      setCodeExpiry(expiryStr);
      setCodeCopied(false);
    } catch (e: any) {
      Alert.alert('Error', e.message);
    } finally {
      setGeneratingCode(false);
    }
  };

  const handleCopyCode = async () => {
    if (!chatCode) return;
    await copyAndAutoClear(chatCode);
    setCodeCopied(true);
    setTimeout(() => setCodeCopied(false), 2000);
  };

  const handleShareCode = async () => {
    if (!chatCode) return;
    try {
      await Share.share({
        message: `Join me on crazzychat — use this secure invite code:\n\n${chatCode}\n\nExpires in 5 minutes. Enter it under Add Contact → Enter Their Code.`,
        title:   'crazzychat Secure Invite',
      });
    } catch {}
  };

  // Revoke used to delete only the LOCAL copy (2026-09-22), so the shared code
  // stayed valid on the server until its 5-minute expiry and the button's own
  // promise — "This will invalidate the current invite code" — was false.
  // There is no revoke endpoint (contacts.go registers create/status/verify and
  // nothing else), but POST /contacts/sync/create opens with
  // `DELETE FROM sync_codes WHERE initiator_id = $1`, so minting a replacement
  // and throwing it away kills the shared code server-side at once. The unshared
  // replacement nobody has seen expires on its own five minutes later.
  // On failure the local copy is KEPT: clearing it while the code is still live
  // would hide a working invite from the one person who might re-revoke it.
  const handleRevokeCode = async () => {
    Alert.alert('Revoke Code', 'This will invalidate the current invite code.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Revoke', style: 'destructive',
        onPress: async () => {
          try {
            await createSyncCode();
          } catch (e: any) {
            Alert.alert('Not revoked', `The code is still valid. ${e?.message ?? 'Try again.'}`);
            return;
          }
          await SecureStore.deleteItemAsync('vault_chat_code');
          await SecureStore.deleteItemAsync('vault_chat_code_expiry');
          setChatCode(null);
          setCodeExpiry(null);
        },
      },
    ]);
  };

  // The code is good for five minutes. Without this the screen kept showing
  // "Expires in 5m", and then a dead code, for as long as it stayed open.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!codeExpiry) return;
    const id = setInterval(() => {
      if (new Date(codeExpiry).getTime() <= Date.now()) {
        setChatCode(null); setCodeExpiry(null);
        SecureStore.deleteItemAsync('vault_chat_code').catch(() => {});
        SecureStore.deleteItemAsync('vault_chat_code_expiry').catch(() => {});
      } else setTick(t => t + 1);
    }, 15000);
    return () => clearInterval(id);
  }, [codeExpiry]);

  // ── Format expiry time ────────────────────────────────────────
  const formatExpiry = (expiryStr: string): string => {
    const expiry = new Date(expiryStr);
    const diff   = expiry.getTime() - Date.now();
    const h      = Math.floor(diff / 3600000);
    const m      = Math.floor((diff % 3600000) / 60000);
    if (diff <= 0) return 'Expired';
    if (h === 0) return m < 1 ? 'Expires in under a minute' : `Expires in ${m}m`;
    return `Expires in ${h}h ${m}m`;
  };

  // ─────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────
  return (
    <View style={styles.container}>
      <AuroraBackground />

      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()}>
          <Ionicons name="arrow-back" size={26} color={c.primary} />
        </TouchableOpacity>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>Vault Features</Text>
          <Text style={styles.headerSub}>ADVANCED SECURITY</Text>
        </View>
        <Text style={styles.headerBadge}>⚡</Text>
      </View>

      <ScrollView
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
      >

        {/* ── 1. Temp Chat Codes ── */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionIcon}>🔗</Text>
            <View>
              <Text style={styles.sectionTitle}>Temp Chat Code</Text>
              {/* "24 hours" was wrong by 288x: the server mints these with
                  INTERVAL '5 minutes' (contacts.go) and both read paths enforce
                  it with a 410. */}
              <Text style={styles.sectionDesc}>
                Single-use invite code — expires in 5 minutes
              </Text>
            </View>
          </View>

          {chatCode ? (
            <View style={styles.codeCard}>
              <Text style={styles.codeValue}>{chatCode}</Text>
              {codeExpiry && (
                <Text style={styles.codeExpiry}>{formatExpiry(codeExpiry)}</Text>
              )}
              <View style={styles.codeActions}>
                <TouchableOpacity
                  style={[styles.codeBtn, codeCopied && styles.codeBtnCopied]}
                  onPress={handleCopyCode}
                >
                  <Text style={styles.codeBtnText}>
                    {codeCopied ? '✓ Copied' : '📋 Copy'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={styles.codeBtn}
                  onPress={handleShareCode}
                >
                  <Text style={styles.codeBtnText}>📤 Share</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.codeBtn, styles.codeBtnRevoke]}
                  onPress={handleRevokeCode}
                >
                  <Text style={[styles.codeBtnText, styles.codeBtnTextRevoke]}>
                    🗑️ Revoke
                  </Text>
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <TouchableOpacity
              style={[styles.actionBtn, generatingCode && styles.actionBtnDim]}
              onPress={handleGenerateCode}
              disabled={generatingCode}
            >
              {generatingCode
                ? <ActivityIndicator color="#FFFFFF" size="small" />
                : <Text style={styles.actionBtnText}>Generate Invite Code</Text>
              }
            </TouchableOpacity>
          )}
        </View>

        {/* ── 2. Disappearing Messages ── */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionIcon}>⏱️</Text>
            <View>
              <Text style={styles.sectionTitle}>Disappearing Messages</Text>
              <Text style={styles.sectionDesc}>
                Default timer for new chats you start
              </Text>
            </View>
          </View>

          <TouchableOpacity
            style={styles.pickerRow}
            onPress={() => {
              if (disappearSeconds == null) {
                Alert.alert('Not available', 'Could not load this setting. Check your connection and try again.');
                loadDisappear();
                return;
              }
              setShowDisappear(true);
            }}
          >
            <Text style={styles.pickerLabel}>Default timer</Text>
            <View style={styles.pickerValue}>
              <Text style={styles.pickerValueText}>{disappearLabel}</Text>
              <Ionicons name="chevron-forward" size={18} color={scheme === 'light' ? c.textDim : '#9CA3AF'} />
            </View>
          </TouchableOpacity>

          {!!disappearSeconds && (
            <View style={styles.infoBanner}>
              <Text style={styles.infoBannerText}>
                ⏱️  Messages in new chats you start will auto-delete after{' '}
                {disappearLabel}. Chats you already have keep their own timer.
              </Text>
            </View>
          )}
        </View>

        {/* ── 3. App lock ── */}
        <View style={styles.section}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionIcon}>🔒</Text>
            <View style={{ flex: 1 }}>
              <Text style={styles.sectionTitle}>App Lock</Text>
              <Text style={styles.sectionDesc}>
                Ask for your fingerprint, face or phone lock to open the app
              </Text>
            </View>
          </View>

          <TouchableOpacity
            style={styles.pickerRow}
            onPress={() => router.push('/settings')}
          >
            <Text style={styles.pickerLabel}>Turn on or off in Settings</Text>
            <View style={styles.pickerValue}>
              <Ionicons name="chevron-forward" size={18} color={scheme === 'light' ? c.textDim : '#9CA3AF'} />
            </View>
          </TouchableOpacity>
        </View>

        {/* ── 4. Privacy ── */}
        <View style={styles.section}>
          <Text style={styles.toggleSectionLabel}>PRIVACY SETTINGS</Text>

          <TouchableOpacity
            style={styles.exportRow}
            accessibilityRole="button"
            accessibilityLabel="Notification and link previews"
            onPress={() => router.push('/notifications')}
          >
            <Text style={styles.exportIcon}>🔕</Text>
            <View style={styles.exportInfo}>
              <Text style={styles.exportTitle}>Notification & Link Previews</Text>
              <Text style={styles.exportDesc}>Choose what notifications say, and whether links you receive are fetched</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={scheme === 'light' ? c.textDim : '#9CA3AF'} />
          </TouchableOpacity>
        </View>

        {/* ── 5. Export ── */}
        <View style={styles.section}>
          <Text style={styles.toggleSectionLabel}>EXPORT</Text>

          <TouchableOpacity
            style={styles.exportRow}
            onPress={() => router.push('/vault')}
          >
            <Text style={styles.exportIcon}>🔒</Text>
            <View style={styles.exportInfo}>
              <Text style={styles.exportTitle}>Vault File List</Text>
              <Text style={styles.exportDesc}>Open the Vault to export the list of your files, not the files themselves</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={scheme === 'light' ? c.textDim : '#9CA3AF'} />
          </TouchableOpacity>
        </View>

        <View style={{ height: 40 }} />
      </ScrollView>

      {/* ── Disappearing messages picker ── */}
      <Modal
        visible={showDisappear}
        transparent
        animationType="slide"
        onRequestClose={() => setShowDisappear(false)}
      >
        <TouchableOpacity
          style={modalStyles.overlay}
          activeOpacity={1}
          onPress={() => setShowDisappear(false)}
        >
          <View style={modalStyles.panel}>
            <View style={modalStyles.handle} />
            <Text style={modalStyles.title}>Disappearing Messages</Text>
            {DISAPPEAR_OPTIONS.map(opt => (
              <TouchableOpacity
                key={opt.seconds}
                style={[
                  modalStyles.option,
                  disappearSeconds === opt.seconds && modalStyles.optionActive,
                ]}
                onPress={() => {
                  saveDisappear(opt.seconds);
                  setShowDisappear(false);
                }}
              >
                <Text style={[
                  modalStyles.optionText,
                  disappearSeconds === opt.seconds && modalStyles.optionTextActive,
                ]}>
                  {opt.label}
                </Text>
                {disappearSeconds === opt.seconds && (
                  <Ionicons name="checkmark" size={16} color={c.primary} />
                )}
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>


    </View>
  );
}

// ─────────────────────────────────────────────────────────────────
// Styles
// ─────────────────────────────────────────────────────────────────

const makeStyles = (c: Palette, light: boolean) => StyleSheet.create({
  container:    { flex: 1, backgroundColor: c.bg },
  header: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.bg,
    paddingTop: HEADER_TOP, paddingBottom: 12, paddingHorizontal: 16,
    borderBottomWidth: 0.5, borderBottomColor: c.glassStroke, gap: 12,
  },
  back:          { fontSize: 28, color: c.primary, fontWeight: 'bold' },
  headerCenter:  { flex: 1 },
  headerTitle:   { fontSize: 18, fontWeight: 'bold', color: c.text },
  headerSub:     { fontSize: 12, color: c.primary, marginTop: 1, fontWeight: 'bold' },
  headerBadge:   { fontSize: 22 },

  scroll:        { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 60 },

  // Section
  section: {
    backgroundColor: c.glassSoft,
    borderRadius: 14, borderWidth: 0.5, borderColor: c.glassStroke,
    padding: 16, marginBottom: 12,
  },
  sectionHeader: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 14,
  },
  sectionIcon:   { fontSize: 26, marginTop: 2 },
  sectionTitle:  { fontSize: 15, fontWeight: 'bold', color: c.text, marginBottom: 3 },
  sectionDesc:   { fontSize: 12, color: c.textDim, lineHeight: 17 },

  // Temp chat code
  codeCard: {
    backgroundColor: c.glassSoft, borderRadius: 12,
    borderWidth: 0.5, borderColor: c.glassStroke,
    padding: 14, alignItems: 'center', gap: 6,
  },
  codeValue: {
    fontSize: 28, fontWeight: 'bold', color: c.primary,
    letterSpacing: 3, fontFamily: 'monospace',
  },
  codeExpiry:   { fontSize: 12, color: c.textDim, marginBottom: 4 },
  codeActions:  { flexWrap: 'wrap', flexDirection: 'row', gap: 8, marginTop: 4 },
  codeBtn: {
    minHeight: 44, justifyContent: 'center', backgroundColor: c.surfaceSolid, borderRadius: 8,
    borderWidth: 0.5, borderColor: c.glassStroke,
    paddingHorizontal: 12, paddingVertical: 7,
  },
  codeBtnCopied:    { backgroundColor: 'rgba(34,197,94,0.14)', borderColor: c.primary },
  codeBtnRevoke:    { borderColor: '#FF4D6D44' },
  codeBtnText:      { fontSize: 12, color: c.text },
  codeBtnTextRevoke:{ color: light ? c.danger : '#FF4D6D' },

  actionBtn: {
    backgroundColor: c.primary, borderRadius: 10,
    paddingVertical: 12, alignItems: 'center',
  },
  actionBtnDim:   { opacity: 0.5 },
  actionBtnText:  { color: '#FFFFFF', fontWeight: 'bold', fontSize: 14 },

  // Picker row
  pickerRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: c.surfaceSolid, borderRadius: 10,
    borderWidth: 0.5, borderColor: c.glassStroke,
    paddingHorizontal: 14, paddingVertical: 12,
  },
  pickerLabel:      { fontSize: 14, color: c.text },
  pickerValue:      { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pickerValueText:  { fontSize: 14, color: c.primary, fontWeight: 'bold' },
  pickerChevron:    { fontSize: 18, color: c.textDim },

  // Info banner
  infoBanner: {
    backgroundColor: '#D1FAE520', borderRadius: 8,
    borderWidth: 0.5, borderColor: c.primary + '33',
    paddingHorizontal: 12, paddingVertical: 7, marginTop: 10,
  },
  infoBannerText: { fontSize: 12, color: c.primary, lineHeight: 17 },

  // Toggle section
  toggleSectionLabel: {
    fontSize: 12, fontWeight: 'bold', color: c.textDim,
    letterSpacing: 0.8, marginBottom: 10,
  },

  // Export rows
  exportRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, gap: 12,
    borderBottomWidth: 0.5, borderBottomColor: c.glassStroke,
  },
  exportIcon:    { fontSize: 22 },
  exportInfo:    { flex: 1 },
  exportTitle:   { fontSize: 13, fontWeight: 'bold', color: c.text, marginBottom: 2 },
  exportDesc:    { fontSize: 12, color: c.textDim },
  exportChevron: { fontSize: 18, color: c.textDim },
});

const makeModalStyles = (c: Palette) => StyleSheet.create({
  overlay:  { flex: 1, backgroundColor: '#00000088', justifyContent: 'flex-end' },
  panel: {
    backgroundColor: c.bg,
    borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: 20, paddingBottom: 36 + SCREEN_BOTTOM,
  },
  handle: {
    width: 40, height: 4, backgroundColor: c.surfaceSolid,
    borderRadius: 2, alignSelf: 'center', marginBottom: 16,
  },
  title: {
    fontSize: 17, fontWeight: 'bold', color: c.text,
    textAlign: 'center', marginBottom: 8,
  },
  subtitle: {
    fontSize: 13, color: c.textDim, textAlign: 'center',
    lineHeight: 19, marginBottom: 16,
  },
  option: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: 14, paddingHorizontal: 16, borderRadius: 10,
    marginBottom: 6, backgroundColor: c.surfaceSolid,
    borderWidth: 0.5, borderColor: c.glassStroke,
  },
  optionActive:     { backgroundColor: 'rgba(34,197,94,0.14)', borderColor: c.primary },
  optionText:       { fontSize: 15, color: c.text },
  optionTextActive: { color: c.primary, fontWeight: 'bold' },
  checkmark:        { fontSize: 16, color: c.primary, fontWeight: 'bold' },
  inputLabel:       { fontSize: 12, color: c.textDim, marginBottom: 6, marginTop: 4 },
  pinInput: {
    backgroundColor: c.surfaceSolid, borderRadius: 10,
    borderWidth: 0.5, borderColor: c.glassStroke,
    paddingHorizontal: 14, paddingVertical: 11,
    color: c.text, fontSize: 20,
    letterSpacing: 4, textAlign: 'center', marginBottom: 12,
  },
  btnRow:       { flexDirection: 'row', gap: 10, marginTop: 8 },
  cancelBtn: {
    flex: 1, backgroundColor: c.surfaceSolid, borderRadius: 10,
    borderWidth: 0.5, borderColor: c.glassStroke,
    paddingVertical: 13, alignItems: 'center',
  },
  cancelText:   { color: c.textDim, fontWeight: 'bold' },
  confirmBtn: {
    flex: 1, backgroundColor: c.primary,
    borderRadius: 10, paddingVertical: 13, alignItems: 'center',
  },
  confirmBtnDim:  { opacity: 0.5 },
  confirmText:    { color: '#FFFFFF', fontWeight: 'bold', fontSize: 15 },
});
