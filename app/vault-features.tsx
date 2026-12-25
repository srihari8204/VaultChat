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
// Every control here does something. The lock-after timer and the four
// "privacy" switches that used to be on this screen only wrote a SecureStore
// blob that nothing in the app ever read, so they were removed.

import { BRAND_ACCENT } from '../constants/theme';
import React, { useState, useEffect } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet,
  ScrollView, Alert, ActivityIndicator,
  Modal, TextInput, Share,
} from 'react-native';
import { useRouter } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import { copyAndAutoClear } from '../lib/clipboardSafe';
import { createSyncCode, getSettings, updateSettings } from '../lib/chatService';
import { friendlyError } from '../lib/friendlyError';
import KeyboardAvoid from '../components/ui/KeyboardAvoid';

// ─────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────

interface VaultSettings {
  fakePinEnabled:     boolean;
}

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

const DEFAULT_SETTINGS: VaultSettings = {
  fakePinEnabled:    false,
};

// ─────────────────────────────────────────────────────────────────
// Generate temp chat code — 8 chars, alphanumeric
// ─────────────────────────────────────────────────────────────────

function generateCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 8; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  // Format as XXXX-XXXX
  return code.slice(0, 4) + '-' + code.slice(4);
}

// ─────────────────────────────────────────────────────────────────
// Main Screen
// ─────────────────────────────────────────────────────────────────

export default function VaultFeaturesScreen() {
  const router = useRouter();

  const [settings,      setSettings]      = useState<VaultSettings>(DEFAULT_SETTINGS);

  // Temp chat code
  const [chatCode,      setChatCode]      = useState<string | null>(null);
  const [codeExpiry,    setCodeExpiry]    = useState<string | null>(null);
  const [generatingCode,setGeneratingCode]= useState(false);
  const [codeCopied,    setCodeCopied]    = useState(false);

  // Fake PIN modal
  const [showFakePin,   setShowFakePin]   = useState(false);
  const [fakePin,       setFakePin]       = useState('');
  const [fakePinConfirm,setFakePinConfirm]= useState('');
  const [savingFakePin, setSavingFakePin] = useState(false);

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
      const raw = await SecureStore.getItemAsync('vault_features_settings');
      if (raw) setSettings({ ...DEFAULT_SETTINGS, ...JSON.parse(raw) });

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

  const saveSetting = async (key: keyof VaultSettings, value: any) => {
    const updated = { ...settings, [key]: value };
    setSettings(updated);
    // Device-local preferences (no server enforcement layer).
    await SecureStore.setItemAsync(
      'vault_features_settings',
      JSON.stringify(updated)
    );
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

  // ── Fake PIN ──────────────────────────────────────────────────
  const handleSaveFakePin = async () => {
    if (fakePin.length !== 8) {
      Alert.alert('Error', 'Fake PIN must be 8 digits');
      return;
    }
    if (fakePin !== fakePinConfirm) {
      Alert.alert('Error', 'PINs do not match');
      return;
    }
    // Check it's different from real PIN
    const realPin = await SecureStore.getItemAsync('vault_pin');
    if (fakePin === realPin) {
      Alert.alert('Error', 'Fake PIN must be different from your real PIN');
      return;
    }

    setSavingFakePin(true);
    try {
      await SecureStore.setItemAsync('vault_fake_pin', fakePin);
      await saveSetting('fakePinEnabled', true);
      setShowFakePin(false);
      setFakePin('');
      setFakePinConfirm('');
      Alert.alert(
        'Decoy Mode Enabled',
        'When someone enters this PIN, they will see an empty VaultChat account with no messages or contacts.'
      );
    } catch (e: any) {
      Alert.alert('Error', friendlyError(e, 'Could not save the PIN.'));
    } finally {
      setSavingFakePin(false);
    }
  };

  const handleDisableFakePin = async () => {
    Alert.alert('Disable Decoy Mode', 'Remove the fake PIN?', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Disable', style: 'destructive',
        onPress: async () => {
          await SecureStore.deleteItemAsync('vault_fake_pin');
          await saveSetting('fakePinEnabled', false);
        },
      },
    ]);
  };

  // ── Format expiry time ────────────────────────────────────────
  const formatExpiry = (expiryStr: string): string => {
    const expiry = new Date(expiryStr);
    const diff   = expiry.getTime() - Date.now();
    const h      = Math.floor(diff / 3600000);
    const m      = Math.floor((diff % 3600000) / 60000);
    if (h <= 0 && m <= 0) return 'Expired';
    if (h === 0) return `Expires in ${m}m`;
    return `Expires in ${h}h ${m}m`;
  };

  // ─────────────────────────────────────────────────────────────
  // Render
  // ─────────────────────────────────────────────────────────────
  return (
    <View style={styles.container}>

      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()}>
          <Ionicons name="arrow-back" size={26} color={BRAND_ACCENT} />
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
              <Ionicons name="chevron-forward" size={18} color="#9CA3AF" />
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
                Set a separate PIN that opens a believable decoy vault — real and cryptographically isolated from your data.
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color="#9CA3AF" style={{ marginLeft: 'auto' }} />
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
            <Ionicons name="chevron-forward" size={18} color="#9CA3AF" style={{ marginLeft: 'auto' }} />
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
            <Ionicons name="chevron-forward" size={18} color="#9CA3AF" />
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
            <Ionicons name="chevron-forward" size={18} color="#9CA3AF" />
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
                  <Ionicons name="checkmark" size={16} color={BRAND_ACCENT} />
                )}
              </TouchableOpacity>
            ))}
          </View>
        </TouchableOpacity>
      </Modal>

      {/* ── Fake PIN setup modal ── */}
      <Modal
        visible={showFakePin}
        transparent
        animationType="slide"
        onRequestClose={() => setShowFakePin(false)}
      >
        <KeyboardAvoid style={{ flex: 1 }}>
        <TouchableOpacity
          style={modalStyles.overlay}
          activeOpacity={1}
          onPress={() => setShowFakePin(false)}
        >
          <View style={modalStyles.panel}>
            <View style={modalStyles.handle} />
            <Text style={modalStyles.title}>🎭 Set Decoy PIN</Text>
            <Text style={modalStyles.subtitle}>
              When this PIN is entered, a clean empty account is shown.
              Your real messages stay hidden.
            </Text>

            <Text style={modalStyles.inputLabel}>Fake PIN (8 digits)</Text>
            <TextInput
              style={modalStyles.pinInput}
              value={fakePin}
              onChangeText={v => setFakePin(v.replace(/[^0-9]/g, ''))}
              keyboardType="number-pad"
              maxLength={8}
              secureTextEntry
              placeholder="8-digit PIN"
              placeholderTextColor="#6B7280"
            />

            <Text style={modalStyles.inputLabel}>Confirm Fake PIN</Text>
            <TextInput
              style={modalStyles.pinInput}
              value={fakePinConfirm}
              onChangeText={v => setFakePinConfirm(v.replace(/[^0-9]/g, ''))}
              keyboardType="number-pad"
              maxLength={8}
              secureTextEntry
              placeholder="Confirm PIN"
              placeholderTextColor="#6B7280"
            />

            <View style={modalStyles.btnRow}>
              <TouchableOpacity
                style={modalStyles.cancelBtn}
                onPress={() => { setShowFakePin(false); setFakePin(''); setFakePinConfirm(''); }}
              >
                <Text style={modalStyles.cancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[modalStyles.confirmBtn, savingFakePin && modalStyles.confirmBtnDim]}
                onPress={handleSaveFakePin}
                disabled={savingFakePin}
              >
                {savingFakePin
                  ? <ActivityIndicator color="#FFFFFF" size="small" />
                  : <Text style={modalStyles.confirmText}>Enable Decoy</Text>
                }
              </TouchableOpacity>
            </View>
          </View>
        </TouchableOpacity>
        </KeyboardAvoid>
      </Modal>
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────
// Styles
// ─────────────────────────────────────────────────────────────────

const styles = StyleSheet.create({
  container:    { flex: 1, backgroundColor: '#FFFFFF' },
  header: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: '#F9FAFB',
    paddingTop: 48, paddingBottom: 12, paddingHorizontal: 16,
    borderBottomWidth: 0.5, borderBottomColor: '#E5E7EB', gap: 12,
  },
  back:          { fontSize: 28, color: BRAND_ACCENT, fontWeight: 'bold' },
  headerCenter:  { flex: 1 },
  headerTitle:   { fontSize: 18, fontWeight: 'bold', color: '#000000' },
  headerSub:     { fontSize: 9, color: BRAND_ACCENT, marginTop: 1, fontWeight: 'bold' },
  headerBadge:   { fontSize: 22 },

  scroll:        { flex: 1 },
  scrollContent: { padding: 16, paddingBottom: 60 },

  // Section
  section: {
    backgroundColor: '#F9FAFB',
    borderRadius: 14, borderWidth: 0.5, borderColor: '#E5E7EB',
    padding: 16, marginBottom: 12,
  },
  sectionHeader: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 12, marginBottom: 14,
  },
  sectionIcon:   { fontSize: 26, marginTop: 2 },
  sectionTitle:  { fontSize: 15, fontWeight: 'bold', color: '#000000', marginBottom: 3 },
  sectionDesc:   { fontSize: 12, color: '#6B7280', lineHeight: 17 },

  // Temp chat code
  codeCard: {
    backgroundColor: '#FFFFFF', borderRadius: 12,
    borderWidth: 0.5, borderColor: '#E5E7EB',
    padding: 14, alignItems: 'center', gap: 6,
  },
  codeValue: {
    fontSize: 28, fontWeight: 'bold', color: BRAND_ACCENT,
    letterSpacing: 3, fontFamily: 'monospace',
  },
  codeExpiry:   { fontSize: 11, color: '#6B7280', marginBottom: 4 },
  codeActions:  { flexDirection: 'row', gap: 8, marginTop: 4 },
  codeBtn: {
    backgroundColor: '#F3F4F6', borderRadius: 8,
    borderWidth: 0.5, borderColor: '#E5E7EB',
    paddingHorizontal: 12, paddingVertical: 7,
  },
  codeBtnCopied:    { backgroundColor: '#D1FAE5', borderColor: BRAND_ACCENT },
  codeBtnRevoke:    { borderColor: '#FF4D6D44' },
  codeBtnText:      { fontSize: 12, color: '#000000' },
  codeBtnTextRevoke:{ color: '#FF4D6D' },

  actionBtn: {
    backgroundColor: BRAND_ACCENT, borderRadius: 10,
    paddingVertical: 12, alignItems: 'center',
  },
  actionBtnDim:   { backgroundColor: '#D1FAE5' },
  actionBtnText:  { color: '#FFFFFF', fontWeight: 'bold', fontSize: 14 },

  // Picker row
  pickerRow: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    backgroundColor: '#F3F4F6', borderRadius: 10,
    borderWidth: 0.5, borderColor: '#E5E7EB',
    paddingHorizontal: 14, paddingVertical: 12,
  },
  pickerLabel:      { fontSize: 14, color: '#000000' },
  pickerValue:      { flexDirection: 'row', alignItems: 'center', gap: 6 },
  pickerValueText:  { fontSize: 14, color: BRAND_ACCENT, fontWeight: 'bold' },
  pickerChevron:    { fontSize: 18, color: '#6B7280' },

  // Info banner
  infoBanner: {
    backgroundColor: '#D1FAE520', borderRadius: 8,
    borderWidth: 0.5, borderColor: BRAND_ACCENT + '33',
    paddingHorizontal: 12, paddingVertical: 7, marginTop: 10,
  },
  infoBannerText: { fontSize: 12, color: BRAND_ACCENT, lineHeight: 17 },

  // Toggle section
  toggleSectionLabel: {
    fontSize: 10, fontWeight: 'bold', color: '#6B7280',
    letterSpacing: 0.8, marginBottom: 10,
  },

  // Export rows
  exportRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingVertical: 12, gap: 12,
    borderBottomWidth: 0.5, borderBottomColor: '#F3F4F6',
  },
  exportIcon:    { fontSize: 22 },
  exportInfo:    { flex: 1 },
  exportTitle:   { fontSize: 13, fontWeight: 'bold', color: '#000000', marginBottom: 2 },
  exportDesc:    { fontSize: 11, color: '#6B7280' },
  exportChevron: { fontSize: 18, color: '#6B7280' },
});

const modalStyles = StyleSheet.create({
  overlay:  { flex: 1, backgroundColor: '#00000088', justifyContent: 'flex-end' },
  panel: {
    backgroundColor: '#F9FAFB',
    borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: 20, paddingBottom: 36,
  },
  handle: {
    width: 40, height: 4, backgroundColor: '#E5E7EB',
    borderRadius: 2, alignSelf: 'center', marginBottom: 16,
  },
  title: {
    fontSize: 17, fontWeight: 'bold', color: '#000000',
    textAlign: 'center', marginBottom: 8,
  },
  subtitle: {
    fontSize: 13, color: '#6B7280', textAlign: 'center',
    lineHeight: 19, marginBottom: 16,
  },
  option: {
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingVertical: 14, paddingHorizontal: 16, borderRadius: 10,
    marginBottom: 6, backgroundColor: '#F3F4F6',
    borderWidth: 0.5, borderColor: '#E5E7EB',
  },
  optionActive:     { backgroundColor: '#D1FAE5', borderColor: BRAND_ACCENT },
  optionText:       { fontSize: 15, color: '#000000' },
  optionTextActive: { color: BRAND_ACCENT, fontWeight: 'bold' },
  checkmark:        { fontSize: 16, color: BRAND_ACCENT, fontWeight: 'bold' },
  inputLabel:       { fontSize: 11, color: '#6B7280', marginBottom: 6, marginTop: 4 },
  pinInput: {
    backgroundColor: '#F3F4F6', borderRadius: 10,
    borderWidth: 0.5, borderColor: '#E5E7EB',
    paddingHorizontal: 14, paddingVertical: 11,
    color: '#000000', fontSize: 20,
    letterSpacing: 4, textAlign: 'center', marginBottom: 12,
  },
  btnRow:       { flexDirection: 'row', gap: 10, marginTop: 8 },
  cancelBtn: {
    flex: 1, backgroundColor: '#F3F4F6', borderRadius: 10,
    borderWidth: 0.5, borderColor: '#E5E7EB',
    paddingVertical: 13, alignItems: 'center',
  },
  cancelText:   { color: '#6B7280', fontWeight: 'bold' },
  confirmBtn: {
    flex: 1, backgroundColor: BRAND_ACCENT,
    borderRadius: 10, paddingVertical: 13, alignItems: 'center',
  },
  confirmBtnDim:  { backgroundColor: '#D1FAE5' },
  confirmText:    { color: '#FFFFFF', fontWeight: 'bold', fontSize: 15 },
});
