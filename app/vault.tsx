import { AppText as Text } from '../components/ui/Text';
import { AuroraBackground } from '../components/ui';
// app/vault.tsx
// PIN-gated secure storage
// AES-256-GCM encrypted files via d2deService
// Tabs: Documents / Photos / Voice / Videos
// Upload files — stored encrypted in app's secure directory
// Export of the file LIST only (share sheet) — the files are not backed up
// The Vault has its own PIN: services/security/vaultPin

import { BRAND_ACCENT } from '../constants/theme';
import { Ionicons } from '@expo/vector-icons';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  View, TouchableOpacity, StyleSheet,
  FlatList, Alert, Vibration, ActivityIndicator,
  Modal,
} from 'react-native';
import { useRouter } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import {
  NEW_PIN_LENGTH, VAULT_MANIFEST_KEY as MANIFEST_KEY,
  clearVaultPin, createVaultPin, tryVaultPin, vaultPinState,
} from '../services/security/vaultPin';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { vaultEncrypt, vaultDecrypt } from '../lib/vaultCrypto';
import type { Palette } from '../constants/theme';
import { useColors, useTheme } from '../lib/theme';
import { HEADER_TOP } from '../constants/layout';
import { permissionDenied } from '../lib/permissionDenied';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';

// ─────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────

type VaultTab = 'Documents' | 'Photos' | 'Voice' | 'Videos';

interface VaultFile {
  id:          string;
  name:        string;
  size:        number;       // bytes
  type:        VaultTab;
  encPath:     string;       // path to encrypted file on disk
  addedAt:     number;       // timestamp ms
  mimeType:    string;
}

// ─────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────

const TAB_CONFIG: Record<VaultTab, { icon: string; color: string; accept: string }> = {
  Documents: { icon: '📄', color: '#3B82F6', accept: '*/*' },
  Photos:    { icon: '🖼️', color: '#F5C842', accept: 'image/*' },
  Voice:     { icon: '🎵', color: '#EC4899', accept: 'audio/*' },
  Videos:    { icon: '🎥', color: BRAND_ACCENT, accept: 'video/*' },
};

const VAULT_DIR = (FileSystem as any).documentDirectory + 'vault/';
// Readable copies handed to the share sheet. Emptied every time the Vault is
// opened or left; they used to be written into the cache root and stay there.
const OPEN_DIR = (FileSystem as any).cacheDirectory + 'vault_open/';

// Where a file's ciphertext lives now. The path saved in the list is absolute,
// and iOS moves the app's folder on every update.
const encPathOf = (f: VaultFile) => VAULT_DIR + f.id + '.enc';

function formatSize(bytes: number): string {
  if (bytes < 1024)       return `${bytes} B`;
  if (bytes < 1048576)    return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString([], {
    day: '2-digit', month: 'short', year: 'numeric',
  });
}

// ─────────────────────────────────────────────────────────────────
// PIN Entry Component
// ─────────────────────────────────────────────────────────────────

function PinGate({ onUnlock, onBack }: { onUnlock: (pin: string) => void; onBack: () => void }) {
  const c = useColors();
  const { scheme } = useTheme();
  const pinStyles = useMemo(() => makePinStyles(c, scheme === 'light'), [c, scheme]);
  const [pin,   setPin]   = useState<string[]>([]);
  const [error, setError] = useState('');
  const [shake, setShake] = useState(false);
  // null while the keystore is being read.
  const [gate,  setGate]  = useState<Awaited<ReturnType<typeof vaultPinState>> | null>(null);
  const [first, setFirst] = useState<string | null>(null);   // new PIN awaiting its confirmation
  const checking = useRef(false);

  const loadGate = () => {
    vaultPinState()
      .then(g => { setGate(g); setError(''); })
      .catch(() => setError('Could not read your Vault PIN. Close the Vault and try again.'));
  };
  useEffect(loadGate, []);

  const length = gate?.length ?? NEW_PIN_LENGTH;

  const reject = (message: string) => {
    Vibration.vibrate([0, 100, 100, 100]);
    setError(message);
    setShake(true);
    setTimeout(() => setShake(false), 400);
    setPin([]);
  };

  const submit = async (code: string) => {
    if (gate?.mode !== 'create') {
      const refused = await tryVaultPin(code);
      if (refused) reject(refused); else onUnlock(code);
      return;
    }
    // No PIN yet: enter one, then enter it again.
    if (first === null) {
      setFirst(code);
      setPin([]);
      setError('');
    } else if (code !== first) {
      setFirst(null);
      reject('PINs do not match. Start again.');
    } else {
      await createVaultPin(code);
      onUnlock(code);
    }
  };

  const handleKey = async (key: string) => {
    if (!gate || checking.current) return;
    if (key === 'back') {
      setPin(p => p.slice(0, -1));
      setError('');
      return;
    }
    if (pin.length >= length) return;
    const next = [...pin, key];
    setPin(next);
    if (next.length < length) return;
    checking.current = true;
    try {
      await submit(next.join(''));
    } catch {
      setFirst(null);
      reject('Something went wrong. Try again.');
    } finally { checking.current = false; }
  };

  // The files are encrypted with the PIN, so a forgotten PIN cannot be reset —
  // only the Vault can.
  const forgot = () => {
    Alert.alert(
      'Erase the Vault?',
      'Vault files are encrypted with your PIN and cannot be opened without it. Erasing deletes every file in the Vault from this phone and lets you choose a new PIN. This cannot be undone.',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Erase Vault', style: 'destructive',
          onPress: async () => {
            try {
              await FileSystem.deleteAsync(VAULT_DIR, { idempotent: true });
              await SecureStore.deleteItemAsync(MANIFEST_KEY);
              await SecureStore.deleteItemAsync('vault_last_backup');
              await clearVaultPin();
              setFirst(null); setPin([]);
              loadGate();
            } catch {
              setError('Could not erase the Vault. Try again.');
            }
          },
        },
      ],
    );
  };

  const KEYS = [
    ['1', '2', '3'],
    ['4', '5', '6'],
    ['7', '8', '9'],
    ['back', '0', ''],
  ];

  return (
    <View style={pinStyles.container}>
      <AuroraBackground />
      <TouchableOpacity
        style={pinStyles.back}
        onPress={onBack}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel="Back"
      >
        <Ionicons name="arrow-back" size={26} color={c.primary} />
      </TouchableOpacity>
      <Text style={pinStyles.lockIcon}>🔒</Text>
      <Text style={pinStyles.title}>Vault</Text>
      <Text style={pinStyles.sub}>
        {!gate ? ' '
          : gate.mode !== 'create' ? `Enter your ${length}-digit PIN to access`
          : first !== null ? 'Enter the same PIN again to confirm'
          : `Create a ${length}-digit Vault PIN. Your files are encrypted with it, so they cannot be recovered if you forget it.`}
      </Text>

      {/* PIN dots */}
      <View style={[pinStyles.dotsRow, shake && pinStyles.shake]}>
        {Array(length).fill(0).map((_, i) => (
          <View
            key={i}
            style={[
              pinStyles.dot,
              i < pin.length && pinStyles.dotFilled,
            ]}
          />
        ))}
      </View>

      {error ? <Text style={pinStyles.error}>{error}</Text> : null}

      {/* Numpad */}
      {KEYS.map((row, ri) => (
        <View key={ri} style={pinStyles.keyRow}>
          {row.map((k, ki) => {
            if (!k) return <View key={ki} style={pinStyles.keyEmpty} />;
            return (
              <TouchableOpacity
                key={k}
                style={pinStyles.key}
                onPress={() => handleKey(k)}
              >
                <Text style={pinStyles.keyText}>
                  {k === 'back' ? '⌫' : k}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ))}

      {gate && gate.mode !== 'create' ? (
        <TouchableOpacity style={pinStyles.forgot} onPress={forgot} accessibilityRole="button">
          <Text style={pinStyles.forgotText}>Forgot PIN?</Text>
        </TouchableOpacity>
      ) : null}

      <Text style={pinStyles.note}>
        🔐 Files are AES-256-GCM encrypted
      </Text>
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────
// Main Vault Screen
// ─────────────────────────────────────────────────────────────────

export default function VaultScreen() {
  const c = useColors();
  const styles = useMemo(() => makeStyles(c), [c]);
  const router = useRouter();

  const [unlocked,    setUnlocked]    = useState(false);
  const [vaultPin,    setVaultPin]    = useState('');
  const [activeTab,   setActiveTab]   = useState<VaultTab>('Documents');
  const [files,       setFiles]       = useState<VaultFile[]>([]);
  // Nothing may be added while the list could not be read: it would be written
  // back with only the new file in it, and every earlier file would be lost.
  const [listState,   setListState]   = useState<'loading' | 'ready' | 'failed'>('loading');
  const [loading,     setLoading]     = useState(false);
  const [showBackup,  setShowBackup]  = useState(false);
  const [lastBackup,  setLastBackup]  = useState<string | null>(null);
  const filesRef = useRef<VaultFile[]>([]);
  const working  = useRef(false);

  // No readable copy outlives the visit: clear them on the way in and out.
  useEffect(() => {
    const sweep = () => { FileSystem.deleteAsync(OPEN_DIR, { idempotent: true }).catch(() => {}); };
    sweep();
    return sweep;
  }, []);

  // ── Load manifest on unlock ───────────────────────────────────
  useEffect(() => {
    if (unlocked) {
      loadManifest();
      loadLastBackupDate();
    }
  }, [unlocked]);

  const ensureDir = async (dir: string) => {
    const info = await FileSystem.getInfoAsync(dir);
    if (!info.exists) {
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
    }
  };

  const loadManifest = async () => {
    setListState('loading');
    try {
      const raw = await SecureStore.getItemAsync(MANIFEST_KEY);
      const list = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(list)) throw new Error('bad manifest');
      filesRef.current = list;
      setFiles(list);
      setListState('ready');
    } catch {
      setListState('failed');
    }
  };

  const saveManifest = async (updated: VaultFile[]) => {
    await SecureStore.setItemAsync(MANIFEST_KEY, JSON.stringify(updated));
    filesRef.current = updated;
    setFiles(updated);
  };

  const loadLastBackupDate = async () => {
    const d = await SecureStore.getItemAsync('vault_last_backup').catch(() => null);
    if (d) setLastBackup(d);
  };

  // ── File encryption + save ────────────────────────────────────
  const encryptAndSave = async (
    uri:      string,
    name:     string,
    size:     number,
    mimeType: string,
    type:     VaultTab,
  ): Promise<void> => {
    setLoading(true);
    let encPath = '';
    try {
      // 1. Read file as base64
      const base64 = await FileSystem.readAsStringAsync(uri, {
        encoding: 'base64',
      });

      // 2. Encrypt with AES-256-GCM using a key derived from the Vault PIN
      const encrypted = vaultEncrypt(vaultPin, base64);

      // 3. Save encrypted payload to disk
      const fileId  = `vault_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      await ensureDir(VAULT_DIR);
      encPath = VAULT_DIR + fileId + '.enc';

      await FileSystem.writeAsStringAsync(
        encPath,
        JSON.stringify(encrypted),
        { encoding: 'utf8' }
      );

      // 4. Add to manifest
      const newFile: VaultFile = {
        id: fileId, name, size, type,
        encPath, addedAt: Date.now(), mimeType,
      };
      await saveManifest([...filesRef.current, newFile]);

      Alert.alert('Added to Vault', `${name} encrypted and stored.`);
    } catch (e: any) {
      // Not listed, so it could never be opened or deleted: don't leave it behind.
      if (encPath) FileSystem.deleteAsync(encPath, { idempotent: true }).catch(() => {});
      Alert.alert('Error', friendlyError(e, 'Could not encrypt that file.'));
    } finally {
      setLoading(false);
    }
  };

  // ── Add file handlers per tab ─────────────────────────────────
  const handleAdd = async () => {
    if (listState !== 'ready' || working.current) return;
    working.current = true;
    try {
      await pickAndSave();
    } catch (e: any) {
      Alert.alert('Error', friendlyError(e, 'Could not open the file picker.'));
    } finally {
      working.current = false;
    }
  };

  // The picker leaves its own, unencrypted copy of the chosen file in the cache.
  const dropPickerCopy = (uri: string) => {
    const cache = (FileSystem as any).cacheDirectory as string | null;
    if (cache && uri.startsWith(cache)) FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
  };

  const pickAndSave = async () => {
    if (activeTab === 'Photos') {
      const { status, canAskAgain } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        permissionDenied('Photo access needed', 'Allow gallery access to move a photo into the vault.', canAskAgain);
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        quality:    0.85,
      });
      if (!result.canceled && result.assets[0]) {
        const asset = result.assets[0];
        const name  = asset.fileName || `photo_${Date.now()}.jpg`;
        await encryptAndSave(
          asset.uri, name, asset.fileSize || 0, asset.mimeType || 'image/jpeg', 'Photos'
        );
        dropPickerCopy(asset.uri);
      }
    } else if (activeTab === 'Videos') {
      const { status , canAskAgain } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        permissionDenied('Photo access needed', 'Allow gallery access to move a video into the vault.', canAskAgain);
        return;
      }
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ImagePicker.MediaTypeOptions.Videos,
      });
      if (!result.canceled && result.assets[0]) {
        const asset = result.assets[0];
        const name  = asset.fileName || `video_${Date.now()}.mp4`;
        await encryptAndSave(
          asset.uri, name, asset.fileSize || 0, asset.mimeType || 'video/mp4', 'Videos'
        );
        dropPickerCopy(asset.uri);
      }
    } else {
      // Documents and Voice — use document picker
      const result = await DocumentPicker.getDocumentAsync({
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (!result.canceled && result.assets[0]) {
        const asset = result.assets[0];
        await encryptAndSave(
          asset.uri,
          asset.name,
          asset.size || 0,
          asset.mimeType || 'application/octet-stream',
          activeTab,
        );
        dropPickerCopy(asset.uri);
      }
    }
  };

  // ── Decrypt and open file ─────────────────────────────────────
  const handleOpen = async (file: VaultFile) => {
    if (working.current) return;
    working.current = true;
    setLoading(true);
    try {
      // 1. Read encrypted payload from disk
      const raw = await FileSystem.readAsStringAsync(encPathOf(file), {
        encoding: 'utf8',
      });
      const payload = JSON.parse(raw);

      // 2. Decrypt with the PIN-derived key
      const base64 = vaultDecrypt(vaultPin, payload);

      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('Cannot open files here', 'This device has no way to open or share a file.');
        return;
      }

      // 3. Write the readable copy where it is swept on leaving the Vault
      await ensureDir(OPEN_DIR);
      const tempPath = OPEN_DIR + encodeURIComponent(file.name.replace(/[\\/:*?"<>|]/g, '_') || file.id);
      await FileSystem.writeAsStringAsync(tempPath, base64, {
        encoding: 'base64',
      });

      // 4. Share/open with system viewer
      await Sharing.shareAsync(tempPath, {
        mimeType: file.mimeType,
        dialogTitle: file.name,
      });
    } catch {
      Alert.alert('Error', 'Could not decrypt this file.');
    } finally {
      working.current = false;
      setLoading(false);
    }
  };

  // ── Delete file ───────────────────────────────────────────────
  const handleDelete = (file: VaultFile) => {
    Alert.alert(
      'Delete File',
      `Permanently delete "${file.name}" from Vault?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete', style: 'destructive',
          onPress: async () => {
            try {
              await FileSystem.deleteAsync(encPathOf(file), { idempotent: true });
              await saveManifest(filesRef.current.filter(f => f.id !== file.id));
            } catch (e: any) {
              Alert.alert('Error', friendlyError(e, 'Could not delete that file.'));
            }
          },
        },
      ]
    );
  };

  // ── Export file list ──────────────────────────────────────────
  // This is NOT a backup. It shares the manifest — the plain JSON list of
  // vault files (names, sizes, dates) — through the system share sheet. The
  // encrypted files stay in the app's vault directory and are not included,
  // so nothing can be restored from the export. Every label says so.
  const handleBackup = async () => {
    if (working.current) return;
    working.current = true;
    setLoading(true);
    try {
      const now = new Date().toLocaleDateString();
      const manifestRaw = (await SecureStore.getItemAsync(MANIFEST_KEY)) || '[]';
      await ensureDir(OPEN_DIR);
      const exportPath = OPEN_DIR + `vault_manifest_${Date.now()}.json`;
      await FileSystem.writeAsStringAsync(exportPath, manifestRaw, { encoding: 'utf8' });

      setShowBackup(false);
      if (!(await Sharing.isAvailableAsync())) {
        Alert.alert('Cannot export here', 'This device has no way to share a file.');
        return;
      }
      await SecureStore.setItemAsync('vault_last_backup', now);
      setLastBackup(now);
      await Sharing.shareAsync(exportPath, { mimeType: 'application/json', dialogTitle: 'Vault file list' });
    } catch (e: any) {
      Alert.alert('Error', friendlyError(e, 'Could not export the file list.'));
    } finally {
      working.current = false;
      setLoading(false);
    }
  };

  // ── Filtered files for active tab ─────────────────────────────
  const tabFiles = files.filter(f => f.type === activeTab);

  // ─────────────────────────────────────────────────────────────
  // Show PIN gate until unlocked
  // ─────────────────────────────────────────────────────────────
  if (!unlocked) {
    return <PinGate onBack={() => router.back()} onUnlock={(pin) => { setVaultPin(pin); setUnlocked(true); }} />;
  }

  // ─────────────────────────────────────────────────────────────
  // Main Vault UI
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
          <Text style={styles.headerTitle}>Vault</Text>
          <Text style={styles.headerSub}>AES-256-GCM Encrypted</Text>
        </View>
        <TouchableOpacity hitSlop={4}
          style={styles.backupBtn}
          onPress={() => setShowBackup(true)}
          accessibilityRole="button"
          accessibilityLabel="Export file list"
        >
          <Text style={styles.backupBtnText}>💾</Text>
        </TouchableOpacity>
      </View>

      {/* Stats bar */}
      <View style={styles.statsBar}>
        <View style={styles.statItem}>
          <Text style={styles.statNum}>{files.length}</Text>
          <Text style={styles.statLabel}>Files</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={styles.statNum}>
            {formatSize(files.reduce((a, f) => a + f.size, 0))}
          </Text>
          <Text style={styles.statLabel}>Total Size</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={styles.statNum}>{lastBackup || 'Never'}</Text>
          <Text style={styles.statLabel}>List Exported</Text>
        </View>
      </View>

      {/* Tabs */}
      <View style={styles.tabs}>
        {(Object.keys(TAB_CONFIG) as VaultTab[]).map(tab => {
          const count = files.filter(f => f.type === tab).length;
          return (
            <TouchableOpacity
              key={tab}
              style={[styles.tab, activeTab === tab && styles.tabActive]}
              onPress={() => setActiveTab(tab)}
            >
              <Text style={styles.tabIcon}>{TAB_CONFIG[tab].icon}</Text>
              <Text style={[styles.tabText, activeTab === tab && styles.tabTextActive]}>
                {tab}
              </Text>
              {count > 0 && (
                <View style={[styles.tabCount,
                  { backgroundColor: TAB_CONFIG[tab].color + '33' }]}>
                  <Text style={[styles.tabCountText,
                    { color: TAB_CONFIG[tab].color }]}>
                    {count}
                  </Text>
                </View>
              )}
            </TouchableOpacity>
          );
        })}
      </View>

      {/* File list */}
      {listState === 'failed' ? (
        <LoadError fallback="Couldn't read your Vault file list." onRetry={loadManifest} />
      ) : loading || listState === 'loading' ? (
        <View style={styles.loadingWrap}>
          <ActivityIndicator color={c.primary} size="large" />
          <Text style={styles.loadingText}>{listState === 'loading' ? 'Loading...' : 'Working...'}</Text>
        </View>
      ) : (
        <FlatList
          data={tabFiles}
          keyExtractor={f => f.id}
          contentContainerStyle={styles.listContent}
          ListEmptyComponent={
            <View style={styles.emptyWrap}>
              <Text style={styles.emptyIcon}>{TAB_CONFIG[activeTab].icon}</Text>
              <Text style={styles.emptyTitle}>
                No {activeTab.toLowerCase()} yet
              </Text>
              <Text style={styles.emptyHint}>
                Tap + Add to encrypt and store files
              </Text>
            </View>
          }
          renderItem={({ item }) => (
            <TouchableOpacity
              style={styles.fileRow}
              onPress={() => handleOpen(item)}
              onLongPress={() => handleDelete(item)}
            >
              <View style={[styles.fileIcon,
                { backgroundColor: TAB_CONFIG[item.type].color + '22' }]}>
                <Text style={styles.fileIconText}>
                  {TAB_CONFIG[item.type].icon}
                </Text>
              </View>
              <View style={styles.fileInfo}>
                <Text style={styles.fileName} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={styles.fileMeta}>
                  {formatSize(item.size)}  ·  {formatDate(item.addedAt)}
                </Text>
              </View>
              <View style={styles.fileActions}>
                <View style={styles.encBadge}>
                  <Text style={styles.encBadgeText}>🔐 ENC</Text>
                </View>
                <TouchableOpacity
                  style={styles.deleteBtn}
                  onPress={() => handleDelete(item)}
                >
                  <Text style={styles.deleteBtnText}>🗑️</Text>
                </TouchableOpacity>
              </View>
            </TouchableOpacity>
          )}
        />
      )}

      {/* Add file FAB */}
      {listState === 'ready' && !loading && (
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Add to vault" style={styles.fab} onPress={handleAdd}>
          <Ionicons name="add" size={28} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Backup modal */}
      <Modal
        visible={showBackup}
        transparent
        animationType="slide"
        onRequestClose={() => setShowBackup(false)}
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPress={() => setShowBackup(false)}
        >
          <View style={styles.backupPanel}>
            <View style={styles.backupHandle} />
            <Text style={styles.backupTitle}>Export File List</Text>
            <Text style={styles.backupDesc}>
              This exports the list of your {files.length} vault files (names,
              sizes and dates) — not the files themselves, so nothing can be
              restored from it. The list is not encrypted.
            </Text>

            <View style={styles.backupBtnRow}>
              <TouchableOpacity
                style={styles.backupCancelBtn}
                onPress={() => setShowBackup(false)}
              >
                <Text style={styles.backupCancelText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.backupConfirmBtn}
                onPress={handleBackup}
                disabled={loading}
              >
                {loading
                  ? <ActivityIndicator color="#FFFFFF" size="small" />
                  : <Text style={styles.backupConfirmText}>Export List</Text>
                }
              </TouchableOpacity>
            </View>

            {lastBackup && (
              <Text style={styles.backupLastText}>
                List last exported: {lastBackup}
              </Text>
            )}

            <Text style={styles.backupNote}>
              Vault files are kept only on this phone
            </Text>
          </View>
        </TouchableOpacity>
      </Modal>

      
    </View>
  );
}

// ─────────────────────────────────────────────────────────────────
// Styles
// ─────────────────────────────────────────────────────────────────

const makePinStyles = (c: Palette, light: boolean) => StyleSheet.create({
  container: {
    flex: 1, backgroundColor: c.glassSoft,
    alignItems: 'center', justifyContent: 'center',
  },
  lockIcon:  { fontSize: 52, marginBottom: 12 },
  title:     { fontSize: 26, fontWeight: 'bold', color: c.text, marginBottom: 4 },
  back:      { position: 'absolute', top: HEADER_TOP, left: 16, zIndex: 1 },
  sub:       { fontSize: 13, color: c.textDim, marginBottom: 32, paddingHorizontal: 32, textAlign: 'center' },
  dotsRow:   { flexDirection: 'row', gap: 12, marginBottom: 10 },
  shake:     { transform: [{ translateX: 8 }] },
  dot: {
    width: 14, height: 14, borderRadius: 7,
    backgroundColor: c.surfaceSolid,
    borderWidth: 1.5, borderColor: c.glassStroke,
  },
  dotFilled: { backgroundColor: c.primary, borderColor: c.primary },
  error:     { color: light ? c.danger : '#FF4D6D', fontSize: 13, marginBottom: 12 },
  keyRow:    { flexDirection: 'row', gap: 20, marginBottom: 14 },
  key: {
    width: 72, height: 72, borderRadius: 36,
    backgroundColor: c.bg,
    borderWidth: 1, borderColor: c.glassStroke,
    justifyContent: 'center', alignItems: 'center',
  },
  keyEmpty:  { width: 72, height: 72 },
  keyText:   { fontSize: 24, color: c.text, fontWeight: '600' },
  forgot:     { minHeight: 44, justifyContent: 'center', paddingHorizontal: 16 },
  forgotText: { fontSize: 13, color: c.primary, fontWeight: '600' },
  note:      { marginTop: 28, color: c.textDim, fontSize: 11 },
});

const makeStyles = (c: Palette) => StyleSheet.create({
  container:    { flex: 1, backgroundColor: c.bg },

  // Header
  header: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.bg,
    paddingTop: HEADER_TOP, paddingBottom: 12, paddingHorizontal: 16,
    borderBottomWidth: 0.5, borderBottomColor: c.glassStroke,
    gap: 12,
  },
  back:         { fontSize: 28, color: c.primary, fontWeight: 'bold' },
  headerCenter: { flex: 1 },
  headerTitle:  { fontSize: 18, fontWeight: 'bold', color: c.text },
  headerSub:    { fontSize: 12, color: c.primary, marginTop: 1 },
  backupBtn: {
    width: 44, height: 44, backgroundColor: c.glassSoft,
    borderRadius: 9, borderWidth: 0.5, borderColor: c.glassStroke,
    justifyContent: 'center', alignItems: 'center',
  },
  backupBtnText: { fontSize: 18 },

  // Stats
  statsBar: {
    flexDirection: 'row', backgroundColor: c.bg,
    paddingVertical: 12, paddingHorizontal: 20,
    borderBottomWidth: 0.5, borderBottomColor: c.glassStroke,
  },
  statItem:    { flex: 1, alignItems: 'center' },
  statNum:     { fontSize: 15, fontWeight: 'bold', color: c.text },
  statLabel:   { fontSize: 12, color: c.textDim, marginTop: 2 },
  statDivider: { width: 0.5, backgroundColor: c.surfaceSolid, marginVertical: 4 },

  // Tabs
  tabs: {
    flexDirection: 'row',
    borderBottomWidth: 0.5, borderBottomColor: c.glassStroke,
  },
  tab: {
    flex: 1, alignItems: 'center', paddingVertical: 10, gap: 3,
  },
  tabActive: {
    borderBottomWidth: 2, borderBottomColor: c.primary,
  },
  tabIcon:       { fontSize: 20 },
  tabText:       { fontSize: 12, color: c.textDim },
  tabTextActive: { color: c.primary, fontWeight: 'bold' },
  tabCount: {
    borderRadius: 8, paddingHorizontal: 5, paddingVertical: 1,
  },
  tabCountText:  { fontSize: 12, fontWeight: 'bold' },

  // Loading
  loadingWrap: {
    flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12,
  },
  loadingText: { fontSize: 13, color: c.textDim },

  // List
  listContent: { padding: 14, paddingBottom: 100, flexGrow: 1 },

  // Empty
  emptyWrap: {
    flex: 1, alignItems: 'center', paddingTop: 64, gap: 10,
  },
  emptyIcon:  { fontSize: 52 },
  emptyTitle: { fontSize: 16, fontWeight: 'bold', color: c.textDim },
  emptyHint:  { fontSize: 12, color: c.textDim, textAlign: 'center' },

  // File row
  fileRow: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.bg,
    borderRadius: 12, padding: 12, marginBottom: 8,
    borderWidth: 0.5, borderColor: c.glassStroke,
  },
  fileIcon: {
    width: 44, height: 44, borderRadius: 10,
    justifyContent: 'center', alignItems: 'center', marginRight: 12,
  },
  fileIconText:  { fontSize: 22 },
  fileInfo:      { flex: 1 },
  fileName:      { fontSize: 14, fontWeight: 'bold', color: c.text, marginBottom: 3 },
  fileMeta:      { fontSize: 12, color: c.textDim },
  fileActions:   { flexDirection: 'row', alignItems: 'center', gap: 8 },
  encBadge: {
    backgroundColor: 'rgba(34,197,94,0.14)', borderRadius: 6,
    borderWidth: 0.5, borderColor: c.primary + '44',
    paddingHorizontal: 6, paddingVertical: 2,
  },
  encBadgeText:  { fontSize: 12, color: c.primary, fontWeight: 'bold' },
  deleteBtn:     { padding: 4 },
  deleteBtnText: { fontSize: 16 },

  // FAB
  fab: {
    position: 'absolute', right: 18, bottom: 74,
    width: 54, height: 54, borderRadius: 27,
    backgroundColor: c.primary,
    justifyContent: 'center', alignItems: 'center',
    elevation: 6,
  },
  fabText: { fontSize: 28, color: '#FFFFFF', fontWeight: 'bold', lineHeight: 32 },

  // Backup modal
  modalOverlay: {
    flex: 1, backgroundColor: '#00000088', justifyContent: 'flex-end',
  },
  backupPanel: {
    backgroundColor: c.bg,
    borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: 20, paddingBottom: 36,
  },
  backupHandle: {
    width: 40, height: 4, backgroundColor: c.surfaceSolid,
    borderRadius: 2, alignSelf: 'center', marginBottom: 16,
  },
  backupTitle: {
    fontSize: 17, fontWeight: 'bold', color: c.text,
    textAlign: 'center', marginBottom: 8,
  },
  backupDesc: {
    fontSize: 13, color: c.textDim, lineHeight: 20,
    textAlign: 'center', marginBottom: 20,
  },
  backupLabel:   { fontSize: 12, color: c.textDim, marginBottom: 6 },
  backupInput: {
    backgroundColor: c.surfaceSolid, borderRadius: 10,
    borderWidth: 0.5, borderColor: c.glassStroke,
    paddingHorizontal: 14, paddingVertical: 11,
    color: c.text, fontSize: 15, marginBottom: 16,
  },
  backupBtnRow:  { flexDirection: 'row', gap: 10, marginBottom: 12 },
  backupCancelBtn: {
    flex: 1, backgroundColor: c.surfaceSolid,
    borderRadius: 10, borderWidth: 0.5, borderColor: c.glassStroke,
    paddingVertical: 13, alignItems: 'center',
  },
  backupCancelText:  { color: c.textDim, fontWeight: 'bold' },
  backupConfirmBtn: {
    flex: 1, backgroundColor: c.primary,
    borderRadius: 10, paddingVertical: 13, alignItems: 'center',
  },
  backupConfirmText: { color: '#FFFFFF', fontWeight: 'bold', fontSize: 15 },
  backupLastText:    { fontSize: 12, color: c.textDim, textAlign: 'center' },
  backupNote:        { fontSize: 12, color: c.text, textAlign: 'center', marginTop: 6 },
});
