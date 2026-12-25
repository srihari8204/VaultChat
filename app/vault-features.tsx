import { Ionicons } from '@expo/vector-icons';
// app/vault-features.tsx
// VaultChat premium security features
//
// 1. Temp Chat Codes — generate a time-limited invite code
//    that auto-expires and can only be used once
// 2. Disappearing Messages — the account's default timer for new chats
//    (the same server setting Settings shows)
// 3. Decoy / Duress PIN — link to /duresspin
// 4. App Lock — link to Device MFA in Settings
// 5. Export — where chat export and the Vault file-list export live
//
// Every control here does something. The lock-after timer, the four "privacy"
// switches and the in-screen "fake PIN" that used to be on this screen only
// wrote SecureStore values that nothing in the app ever read, so they were
// removed (the real decoy is the Duress PIN screen).

import { brandAlpha, type Palette } from '../constants/theme';
import React, { useState, useEffect, useMemo } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet,
  ScrollView, Alert, ActivityIndicator,
  Modal, Share,
} from 'react-native';
import { useRouter } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { copyAndAutoClear } from '../lib/clipboardSafe';
import { createSyncCode, getSettings, updateSettings } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import { useTheme } from '../lib/theme';

// ─────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────

// Same presets as the per-chat timer and Settings.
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
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useMemo(() => makeStyles(colors), [colors]);
  const modalStyles = useMemo(() => makeModalStyles(colors), [colors]);

  // Temp chat code
  const [chatCode,      setChatCode]      = useState<string | null>(null);
  const [codeExpiry,    setCodeExpiry]    = useState<string | null>(null);
  const [generatingCode,setGeneratingCode]= useState(false);
  const [codeCopied,    setCodeCopied]    = useState(false);

  // Disappear picker modal
  const [showDisappear, setShowDisappear] = useState(false);
  // Default disappearing timer, in seconds. An account setting kept on the
  // server; null until it has been read.
  const [disappearSeconds, setDisappearSeconds] = useState<number | null>(null);

  // ── Load settings ─────────────────────────────────────────────
  useEffect(() => {
    loadSettings();
    loadDisappear();
  }, []);

  const loadDisappear = async () => {
    try {
      const s = await getSettings();
      setDisappearSeconds(s.defaultDisappearingSeconds ?? 0);
    } catch {}
  };

  const saveDisappear = async (seconds: number) => {
    const prev = disappearSeconds;
    setDisappearSeconds(seconds);
    try {
      await updateSettings({ defaultDisappearingSeconds: seconds });
    } catch (e: any) {
      setDisappearSeconds(prev);
      Alert.alert('Not saved', friendlyError(e, 'Could not save the default timer.'));
    }
  };

  const disappearLabel = disappearSeconds == null
    ? '—'
    : DISAPPEAR_OPTIONS.find(o => o.seconds === disappearSeconds)?.label
      ?? (disappearSeconds >= 86400 ? `${Math.round(disappearSeconds / 86400)} days` : `${Math.round(disappearSeconds / 3600)} hours`);

  const loadSettings = async () => {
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
      Alert.alert('Error', friendlyError(e, 'Could not create an invite code.'));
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
        message: `Join me on VaultChat — use this secure invite code:\n\n${chatCode}\n\nExpires in 5 minutes. Enter it under Add Contact → Enter Their Code.`,
        title:   'VaultChat Secure Invite',
      });
    } catch {}
  };

  const handleRevokeCode = async () => {
    // There is no server call that cancels a code, so this only forgets it here.
    Alert.alert('Remove Code', 'This removes the code from this screen. Anyone who already has it can still use it until it expires.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Remove', style: 'destructive',
        onPress: async () => {
          await SecureStore.deleteItemAsync('vault_chat_code');
          await SecureStore.deleteItemAsync('vault_chat_code_expiry');
          setChatCode(null);
          setCodeExpiry(null);
        },
      },
    ]);
  };

  // The code is good for five minutes. Without this the screen went on showing
  // "Expires in 5m" (and then a dead code) for as long as it stayed open.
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

      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        <TouchableOpacity onPress={() => router.back()} hitSlop={10} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={26} color={colors.primary} />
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
            <View style={{ flex: 1 }}>
              <Text style={styles.sectionTitle}>Temp Chat Code</Text>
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
                    🗑️ Remove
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
            <View style={{ flex: 1 }}>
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
              <Ionicons name="chevron-forward" size={18} color={colors.textFaint} />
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

        {/* ── 3. Decoy / Duress PIN → the REAL cryptographically-separate vault ──
            (The old in-screen "fake PIN" wrote a key nothing read. The genuine
            decoy vault lives on /duresspin: a scrypt-derived, AES-GCM-sealed
            alternate vault that the real PIN never unlocks.) */}
        <TouchableOpacity style={styles.section} activeOpacity={0.7} onPress={() => router.push('/duresspin')}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionIcon}>🎭</Text>
            <View style={{ flex: 1 }}>
              <Text style={styles.sectionTitle}>Decoy / Duress PIN</Text>
              <Text style={styles.sectionDesc}>
                Set a second PIN for the lock screen. It opens a decoy account with made-up chats, and your real chats stay locked.
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textFaint} style={{ marginLeft: 'auto' }} />
          </View>
        </TouchableOpacity>

        {/* ── 4. App lock → the real setting. (The "Lock after" picker that was
            here saved a value nothing read. The app lock is Device MFA.) */}
        <TouchableOpacity style={styles.section} activeOpacity={0.7} onPress={() => router.push('/settings' as any)}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionIcon}>🔒</Text>
            <View style={{ flex: 1 }}>
              <Text style={styles.sectionTitle}>App Lock</Text>
              <Text style={styles.sectionDesc}>
                Lock VaultChat with your device PIN, fingerprint or face. Turn on Device MFA in Settings.
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textFaint} style={{ marginLeft: 'auto' }} />
          </View>
        </TouchableOpacity>

        {/* ── 5. Export ── */}
        <View style={styles.section}>
          <Text style={styles.toggleSectionLabel}>EXPORT</Text>

          <TouchableOpacity
            style={styles.exportRow}
            onPress={() => Alert.alert(
              'Export a chat',
              'Open the chat, tap the name at the top, then choose "Export chat". The exported file is not encrypted.',
              [{ text: 'OK', onPress: () => router.push('/(tabs)/chats') }]
            )}
          >
            <Text style={styles.exportIcon}>📧</Text>
            <View style={styles.exportInfo}>
              <Text style={styles.exportTitle}>Export a Chat</Text>
              <Text style={styles.exportDesc}>Save a chat as text or HTML — the file is not encrypted</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textFaint} />
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.exportRow}
            onPress={() => router.push('/vault')}
          >
            <Text style={styles.exportIcon}>🔒</Text>
            <View style={styles.exportInfo}>
              <Text style={styles.exportTitle}>Vault File List</Text>
              <Text style={styles.exportDesc}>Open the Vault to export the list of your files — not the files themselves</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={colors.textFaint} />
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
          <View style={[modalStyles.panel, { paddingBottom: 20 + insets.bottom }]}>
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
                  <Ionicons name="checkmark" size={16} color={colors.primary} />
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
// Styles — from the active palette. They were fixed light colours (white
// panels, black titles), so the screen stayed white in dark mode.
// ─────────────────────────────────────────────────────────────────

const makeStyles = (c: Palette) => StyleSheet.create({
  container:    { flex: 1, backgroundColor: c.bg },
  header: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.card,
    paddingBottom: 12, paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border, gap: 12,
  },
  headerCenter:  { flex: 1 },
  headerTitle:   { fontSize: 18, fontWeight: 'bold', color: c.text },
  headerSub:     { fontSize: 9, color: c.primary, marginTop: 1, fontWeight: 'bold' },
  headerBadge:   { fontSize: 22 },

  scroll:        { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 60 },

  // Section
  section: {
    backgroundColor: c.card,
    borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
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
    backgroundColor: c.bg, borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
    padding: 14, alignItems: 'center', gap: 6,
  },
  codeValue: {
    fontSize: 28, fontWeight: 'bold', color: c.primary,
    letterSpacing: 3, fontFamily: 'monospace',
  },
  codeExpiry:   { fontSize: 11, color: c.textDim, marginBottom: 4 },
  codeActions:  { flexDirection: 'row', gap: 8, marginTop: 4 },
  codeBtn: {
    backgroundColor: c.surfaceSolid, borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
    paddingHorizontal: 12, paddingVertical: 7,
  },
  codeBtnCopied:    { backgroundColor: brandAlpha(0.18), borderColor: c.primary },
  codeBtnRevoke:    { borderColor: c.danger },
  codeBtnText:      { fontSize: 12, color: c.text },
  codeBtnTextRevoke:{ color: c.danger },

  actionBtn: {
    backgroundColor: c.primary, borderRadius: 10,
    paddingVertical: 12, alignItems: 'center',
  },
  actionBtnDim:   { opacity: 0.6 },
  actionBtnText:  { color: '#FFFFFF', fontWeight: 'bold', fontSize: 14 },

  // Picker row
  pickerRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: c.surfaceSolid, borderRadius: 10,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
    paddingHorizontal: 14, paddingVertical: 12,
  },
  pickerLabel:      { fontSize: 14, color: c.text },
  pickerValue:      { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pickerValueText:  { fontSize: 14, color: c.primary, fontWeight: 'bold' },

  // Info banner
  infoBanner: {
    backgroundColor: brandAlpha(0.12), borderRadius: 8,
    borderWidth: StyleSheet.hairlineWidth, borderColor: brandAlpha(0.3),
    paddingHorizontal: 12, paddingVertical: 7, marginTop: 10,
  },
  infoBannerText: { fontSize: 12, color: c.text, lineHeight: 17 },

  // Toggle section
  toggleSectionLabel: {
    fontSize: 10, fontWeight: 'bold', color: c.textDim,
    letterSpacing: 0.8, marginBottom: 10,
  },

  // Export rows
  exportRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.separator,
  },
  exportIcon:    { fontSize: 22 },
  exportInfo:    { flex: 1 },
  exportTitle:   { fontSize: 13, fontWeight: 'bold', color: c.text, marginBottom: 2 },
  exportDesc:    { fontSize: 11, color: c.textDim },
});

const makeModalStyles = (c: Palette) => StyleSheet.create({
  overlay:  { flex: 1, backgroundColor: '#00000088', justifyContent: 'flex-end' },
  panel: {
    backgroundColor: c.card,
    borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: 20,
  },
  handle: {
    width: 40, height: 4, backgroundColor: c.border,
    borderRadius: 2, alignSelf: 'center', marginBottom: 16,
  },
  title: {
    fontSize: 17, fontWeight: 'bold', color: c.text,
    textAlign: 'center', marginBottom: 8,
  },
  option: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: 14, paddingHorizontal: 16, borderRadius: 10,
    marginBottom: 6, backgroundColor: c.surfaceSolid,
    borderWidth: StyleSheet.hairlineWidth, borderColor: c.border,
  },
  optionActive:     { backgroundColor: brandAlpha(0.18), borderColor: c.primary },
  optionText:       { fontSize: 15, color: c.text },
  optionTextActive: { color: c.primary, fontWeight: 'bold' },
});
