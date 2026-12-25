// app/vault.tsx
// PIN-gated secure storage
// AES-256-GCM encrypted files via d2deService
// Tabs: Documents / Photos / Voice / Videos
// Upload files — stored encrypted in app's secure directory
// Export of the file LIST only (share sheet) — the files are not backed up
// PIN stored in hardware-backed SecureStore

import { BRAND_ACCENT, type Palette } from '../constants/theme';
import { Ionicons } from '@expo/vector-icons';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet,
  FlatList, Alert, Vibration, ActivityIndicator,
  Modal,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as SecureStore from 'expo-secure-store';
import * as DocumentPicker from 'expo-document-picker';
import * as ImagePicker from 'expo-image-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { vaultEncrypt, vaultDecrypt } from '../lib/vaultCrypto';
import { friendlyError } from '../lib/friendlyError';
import { useTheme } from '../lib/theme';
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
// opened or left, and on sign-out (lib/accountData). They used to be written
// straight into the cache folder and never removed.
const OPEN_DIR = (FileSystem as any).cacheDirectory + 'vault_open/';
const MANIFEST_KEY = 'vault_manifest'; // SecureStore key for file list
const FAILS_KEY = 'vault_pin_fails';   // SecureStore: wrong-PIN count + when the next try is allowed

// Where a file's ciphertext lives now. The path saved in the manifest is
// absolute, and iOS moves the app's folder on every update, after which the
// saved path pointed nowhere and no vault file could be opened.
const encPathOf = (f: VaultFile) => VAULT_DIR + f.id + '.enc';

// Wrong-PIN throttle: five free tries, then a wait that doubles up to an hour.
// Kept in SecureStore so closing the app does not reset it.
const FREE_TRIES = 5;
const waitAfter = (n: number) => (n < FREE_TRIES ? 0 : Math.min(60_000 * 2 ** (n - FREE_TRIES), 3_600_000));
async function readFails(): Promise<{ n: number; until: number }> {
  try {
    const v = JSON.parse((await SecureStore.getItemAsync(FAILS_KEY)) || '{}');
    return { n: Number(v.n) || 0, until: Number(v.until) || 0 };
  } catch { return { n: 0, until: 0 }; }
}
function waitText(ms: number): string {
  const min = Math.ceil(ms / 60_000);
  return min <= 1 ? 'a minute' : `${min} minutes`;
}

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

// Length of a PIN created here — the same 6 digits app/backup-pin stores under
// this key.
const NEW_PIN_LENGTH = 6;

function PinGate({ onUnlock, onBack }: { onUnlock: (pin: string) => void; onBack: () => void }) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const pinStyles = useMemo(() => makePinStyles(colors), [colors]);
  const [pin,   setPin]   = useState<string[]>([]);
  const [error, setError] = useState('');
  const [shake, setShake] = useState(false);
  // undefined = still reading; null = no Vault PIN has ever been set.
  const [saved, setSaved] = useState<string | null | undefined>(undefined);
  const [first, setFirst] = useState<string | null>(null);   // new PIN awaiting its confirmation
  const checking = useRef(false);

  useEffect(() => {
    SecureStore.getItemAsync('vault_pin')
      .then(v => setSaved(v || null))
      .catch(() => setError('Could not read your Vault PIN. Close the Vault and try again.'));
  }, []);

  // Wait for as many digits as the stored PIN has. This used to be a fixed 8
  // while the PIN that gets stored is 6 digits, so the gate could never pass.
  const length = saved ? saved.length : NEW_PIN_LENGTH;

  const reject = (message: string) => {
    Vibration.vibrate([0, 100, 100, 100]);
    setError(message);
    setShake(true);
    setTimeout(() => setShake(false), 400);
    setPin([]);
  };

  const check = async (code: string) => {
    const fails = await readFails();
    const wait = fails.until - Date.now();
    if (wait > 0) { reject(`Too many wrong PINs. Try again in ${waitText(wait)}.`); return; }
    if (code === saved) {
      if (fails.n) await SecureStore.deleteItemAsync(FAILS_KEY).catch(() => {});
      onUnlock(code);
      return;
    }
    const n = fails.n + 1;
    const pause = waitAfter(n);
    await SecureStore.setItemAsync(FAILS_KEY, JSON.stringify({ n, until: Date.now() + pause })).catch(() => {});
    reject(pause ? `Incorrect PIN. Try again in ${waitText(pause)}.` : 'Incorrect PIN. Try again.');
  };

  const handleKey = async (key: string) => {
    if (saved === undefined || checking.current) return;
    if (key === 'back') {
      setPin(p => p.slice(0, -1));
      setError('');
      return;
    }
    if (pin.length >= length) return;
    const next = [...pin, key];
    setPin(next);
    if (next.length < length) return;
    const code = next.join('');

    if (saved) {
      checking.current = true;
      try { await check(code); } finally { checking.current = false; }
      return;
    }

    // No PIN yet — a gate nobody can pass helps no one, so set one here:
    // enter it, then enter it again.
    if (first === null) {
      setFirst(code);
      setPin([]);
      setError('');
      return;
    }
    if (code !== first) {
      setFirst(null);
      reject('PINs do not match. Start again.');
      return;
    }
    checking.current = true;
    try {
      await SecureStore.setItemAsync('vault_pin', code);
      onUnlock(code);
    } catch {
      setFirst(null);
      reject('Could not save your PIN. Try again.');
    } finally { checking.current = false; }
  };

  // The files are encrypted with the PIN, so a forgotten PIN cannot be reset —
  // only the Vault can. Without this a forgotten PIN left the Vault unusable
  // for good.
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
              for (const k of [MANIFEST_KEY, 'vault_last_backup', FAILS_KEY, 'vault_pin']) await SecureStore.deleteItemAsync(k);
              setSaved(null); setFirst(null); setPin([]); setError('');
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
      <TouchableOpacity
        onPress={onBack}
        style={[pinStyles.back, { top: insets.top + 8 }]}
        hitSlop={10}
        accessibilityRole="button"
        accessibilityLabel="Back"
      >
        <Ionicons name="arrow-back" size={24} color={colors.text} />
      </TouchableOpacity>
      <Text style={pinStyles.lockIcon}>🔒</Text>
      <Text style={pinStyles.title}>Vault</Text>
      <Text style={pinStyles.sub}>
        {saved
          ? `Enter your ${length}-digit PIN to access`
          : saved === null
            ? (first === null
                ? `Create a ${length}-digit Vault PIN. Your files are encrypted with it, so they cannot be recovered if you forget it.`
                : 'Enter the same PIN again to confirm')
            : ' '}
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
                accessibilityLabel={k === 'back' ? 'Delete' : k}
              >
                <Text style={pinStyles.keyText}>
                  {k === 'back' ? '⌫' : k}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ))}

      {saved ? (
        <TouchableOpacity onPress={forgot} style={{ padding: 10, marginTop: 6 }}>
          <Text style={pinStyles.forgot}>Forgot PIN?</Text>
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
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const styles = useMemo(() => makeStyles(colors), [colors]);

  const [unlocked,    setUnlocked]    = useState(false);
  const [vaultPin,    setVaultPin]    = useState('');
  const [activeTab,   setActiveTab]   = useState<VaultTab>('Documents');
  const [files,       setFiles]       = useState<VaultFile[]>([]);
  // The file list could not be read. Nothing may be saved while this is set:
  // the list would be written back with only the new file in it, and every
  // file added before would be lost from the Vault.
  const [listState,   setListState]   = useState<'loading' | 'ready' | 'failed'>('loading');
  const [busy,        setBusy]        = useState<string | null>(null);   // label of the work in progress
  const [showBackup,  setShowBackup]  = useState(false);
  const [lastBackup,  setLastBackup]  = useState<string | null>(null);
  const filesRef = useRef<VaultFile[]>([]);
  const working = useRef(false);
  const loading = busy !== null;

  const leave = () => { if (router.canGoBack()) router.back(); else router.replace('/(tabs)/chats' as any); };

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
    try {
      const d = await SecureStore.getItemAsync('vault_last_backup');
      if (d) setLastBackup(d);
    } catch {}
  };

  // ── File encryption + save ────────────────────────────────────
  const encryptAndSave = async (
    uri:      string,
    name:     string,
    size:     number,
    mimeType: string,
    type:     VaultTab,
  ): Promise<void> => {
    setBusy('Encrypting…');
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
      setBusy(null);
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
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        Alert.alert('Permission needed', 'Allow photo access in Settings to add photos to the Vault.');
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
      const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (status !== 'granted') {
        Alert.alert('Permission needed', 'Allow photo access in Settings to add videos to the Vault.');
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
    setBusy('Decrypting…');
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
      const tempPath = OPEN_DIR + (file.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || file.id);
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
      setBusy(null);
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
    setBusy('Exporting…');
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
      setBusy(null);
    }
  };

  // ── Filtered files for active tab ─────────────────────────────
  const tabFiles = files.filter(f => f.type === activeTab);

  // ─────────────────────────────────────────────────────────────
  // Show PIN gate until unlocked
  // ─────────────────────────────────────────────────────────────
  if (!unlocked) {
    return <PinGate onBack={leave} onUnlock={(pin) => { setVaultPin(pin); setUnlocked(true); }} />;
  }

  // ─────────────────────────────────────────────────────────────
  // Main Vault UI
  // ─────────────────────────────────────────────────────────────
  return (
    <View style={styles.container}>

      {/* Header */}
      <View style={[styles.header, { paddingTop: insets.top + 8 }]}>
        <TouchableOpacity onPress={leave} hitSlop={10} accessibilityRole="button" accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={26} color={BRAND_ACCENT} />
        </TouchableOpacity>
        <View style={styles.headerCenter}>
          <Text style={styles.headerTitle}>Vault</Text>
          <Text style={styles.headerSub}>AES-256-GCM Encrypted</Text>
        </View>
        <TouchableOpacity
          style={styles.backupBtn}
          onPress={() => setShowBackup(true)}
          accessibilityLabel="Export file list"
        >
          <Text style={styles.backupBtnText}>📤</Text>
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
          <ActivityIndicator color={BRAND_ACCENT} size="large" />
          <Text style={styles.loadingText}>{busy ?? 'Loading…'}</Text>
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
                Tap + to encrypt and store files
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
        <TouchableOpacity
          style={[styles.fab, { bottom: insets.bottom + 24 }]}
          onPress={handleAdd}
          accessibilityRole="button"
          accessibilityLabel={`Add to ${activeTab}`}
        >
          <Ionicons name="add" size={28} color="#FFFFFF" />
        </TouchableOpacity>
      )}

      {/* Export-file-list modal */}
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
          <View style={[styles.backupPanel, { paddingBottom: insets.bottom + 20 }]}>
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
              Your encrypted files stay on this device only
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

const makePinStyles = (c: Palette) => StyleSheet.create({
  container: {
    flex: 1, backgroundColor: c.bg,
    alignItems: 'center', justifyContent: 'center',
  },
  back:      { position: 'absolute', left: 16, zIndex: 1, width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  lockIcon:  { fontSize: 52, marginBottom: 12 },
  title:     { fontSize: 26, fontWeight: 'bold', color: c.text, marginBottom: 4 },
  sub:       { fontSize: 13, color: c.textDim, marginBottom: 32, textAlign: 'center', paddingHorizontal: 32 },
  dotsRow:   { flexDirection: 'row', gap: 12, marginBottom: 10 },
  shake:     { transform: [{ translateX: 8 }] },
  dot: {
    width: 14, height: 14, borderRadius: 7,
    backgroundColor: c.card,
    borderWidth: 1.5, borderColor: c.textFaint,
  },
  dotFilled: { backgroundColor: BRAND_ACCENT, borderColor: BRAND_ACCENT },
  error:     { color: c.danger, fontSize: 13, marginBottom: 12, textAlign: 'center', paddingHorizontal: 32 },
  keyRow:    { flexDirection: 'row', gap: 20, marginBottom: 14 },
  key: {
    width: 72, height: 72, borderRadius: 36,
    backgroundColor: c.surfaceSolid,
    borderWidth: 1, borderColor: c.border,
    justifyContent: 'center', alignItems: 'center',
  },
  keyEmpty:  { width: 72, height: 72 },
  keyText:   { fontSize: 24, color: c.text, fontWeight: '600' },
  forgot:    { color: c.textDim, fontSize: 13, fontWeight: '600' },
  note:      { marginTop: 14, color: c.textDim, fontSize: 11 },
});

const makeStyles = (c: Palette) => StyleSheet.create({
  container:    { flex: 1, backgroundColor: c.bg },

  // Header
  header: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: c.surfaceSolid,
    paddingBottom: 12, paddingHorizontal: 16,
    borderBottomWidth: 0.5, borderBottomColor: c.border,
    gap: 12,
  },
  headerCenter: { flex: 1 },
  headerTitle:  { fontSize: 18, fontWeight: 'bold', color: c.text },
  headerSub:    { fontSize: 9, color: BRAND_ACCENT, marginTop: 1 },
  backupBtn: {
    width: 36, height: 36, backgroundColor: c.card,
    borderRadius: 9, borderWidth: 0.5, borderColor: c.border,
    justifyContent: 'center', alignItems: 'center',
  },
  backupBtnText: { fontSize: 18 },

  // Stats
  statsBar: {
    flexDirection: 'row', backgroundColor: c.surfaceSolid,
    paddingVertical: 12, paddingHorizontal: 20,
    borderBottomWidth: 0.5, borderBottomColor: c.border,
  },
  statItem:    { flex: 1, alignItems: 'center' },
  statNum:     { fontSize: 15, fontWeight: 'bold', color: c.text },
  statLabel:   { fontSize: 10, color: c.textDim, marginTop: 2 },
  statDivider: { width: 0.5, backgroundColor: c.border, marginVertical: 4 },

  // Tabs
  tabs: {
    flexDirection: 'row',
    borderBottomWidth: 0.5, borderBottomColor: c.border,
  },
  tab: {
    flex: 1, alignItems: 'center', paddingVertical: 10, gap: 3,
  },
  tabActive: {
    borderBottomWidth: 2, borderBottomColor: BRAND_ACCENT,
  },
  tabIcon:       { fontSize: 20 },
  tabText:       { fontSize: 10, color: c.textDim },
  tabTextActive: { color: BRAND_ACCENT, fontWeight: 'bold' },
  tabCount: {
    borderRadius: 8, paddingHorizontal: 5, paddingVertical: 1,
  },
  tabCountText:  { fontSize: 9, fontWeight: 'bold' },

  // Loading
  loadingWrap: {
    flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12,
  },
  loadingText: { fontSize: 13, color: c.textDim },

  // List
  listContent: { padding: 14, paddingBottom: 120, flexGrow: 1 },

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
    backgroundColor: c.surfaceSolid,
    borderRadius: 12, padding: 12, marginBottom: 8,
    borderWidth: 0.5, borderColor: c.border,
  },
  fileIcon: {
    width: 44, height: 44, borderRadius: 10,
    justifyContent: 'center', alignItems: 'center', marginRight: 12,
  },
  fileIconText:  { fontSize: 22 },
  fileInfo:      { flex: 1 },
  fileName:      { fontSize: 14, fontWeight: 'bold', color: c.text, marginBottom: 3 },
  fileMeta:      { fontSize: 11, color: c.textDim },
  fileActions:   { flexDirection: 'row', alignItems: 'center', gap: 8 },
  encBadge: {
    backgroundColor: BRAND_ACCENT + '22', borderRadius: 6,
    borderWidth: 0.5, borderColor: BRAND_ACCENT + '44',
    paddingHorizontal: 6, paddingVertical: 2,
  },
  encBadgeText:  { fontSize: 9, color: BRAND_ACCENT, fontWeight: 'bold' },
  deleteBtn:     { padding: 4 },
  deleteBtnText: { fontSize: 16 },

  // FAB
  fab: {
    position: 'absolute', right: 18,
    width: 54, height: 54, borderRadius: 27,
    backgroundColor: BRAND_ACCENT,
    justifyContent: 'center', alignItems: 'center',
    elevation: 6,
  },

  // Backup modal
  modalOverlay: {
    flex: 1, backgroundColor: '#00000088', justifyContent: 'flex-end',
  },
  backupPanel: {
    backgroundColor: c.surfaceSolid,
    borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: 20,
  },
  backupHandle: {
    width: 40, height: 4, backgroundColor: c.textFaint,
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
  backupBtnRow:  { flexDirection: 'row', gap: 10, marginBottom: 12 },
  backupCancelBtn: {
    flex: 1, backgroundColor: c.card,
    borderRadius: 10, borderWidth: 0.5, borderColor: c.border,
    paddingVertical: 13, alignItems: 'center',
  },
  backupCancelText:  { color: c.textDim, fontWeight: 'bold' },
  backupConfirmBtn: {
    flex: 1, backgroundColor: BRAND_ACCENT,
    borderRadius: 10, paddingVertical: 13, alignItems: 'center',
  },
  backupConfirmText: { color: '#FFFFFF', fontWeight: 'bold', fontSize: 15 },
  backupLastText:    { fontSize: 11, color: c.textDim, textAlign: 'center' },
  backupNote:        { fontSize: 10, color: c.textFaint, textAlign: 'center', marginTop: 6 },
});
