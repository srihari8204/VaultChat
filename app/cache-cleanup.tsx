// app/cache-cleanup.tsx — Application Cache Cleanup screen.
//
// A renderer over the Node-tested planner (services/cache/cachePlan). It frees
// rebuildable cache only — chats, saved media, document originals, backups,
// keys, settings, and offline files are not cache categories and can never be
// selected here. Every clear asks for confirmation and shows how much will be
// freed.
//
// Sizes are measured here, from the cache directory itself (see scanCache).
// services/cache/cacheManager.measureCacheSizes looks in per-category
// sub-folders (images/, thumbnails/, doc-cache/ …) that nothing in the app
// writes to, so this screen used to report 0 B whatever was on disk.

import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator, Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View,
} from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import {
  CACHE_CATEGORIES, formatBytes, planCleanup, smartSelection, summarizeSizes,
  type CacheCategoryId,
} from '../services/cache/cachePlan';
import { executeCleanup, getLastCleanAt } from '../services/cache/cacheManager';

// ── Where the cache really is ────────────────────────────────────────────────
// Loose files straight in the cache directory — decrypted media copies (dec_*),
// interrupted uploads (enc_*, mp_*, ct_*), viewer and share copies — plus the
// image library's own folder. All of it is re-creatable; nothing the user saved
// lives under the cache directory (lib/storageRoots). Files are sorted into the
// planner's categories by type, and anything unrecognised is "Temporary files".
const EXT: Partial<Record<CacheCategoryId, string[]>> = {
  image:    ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'bmp', 'img'],
  video:    ['mp4', 'mov', 'mkv', 'webm', 'avi', 'm4v'],
  audio:    ['m4a', 'mp3', 'wav', 'aac', 'ogg', 'opus', 'caf'],
  document: ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'txt', 'csv', 'html', 'zip'],
};
const IMAGE_CACHE_DIR = /image_manager_disk_cache|ImageCache/i;   // Glide (Android), SDWebImage (iOS)

// Categories the app keeps no cache files for: thumbnails are stored with the
// media library, and there is no AI or search-index cache on disk.
const NO_FILES: CacheCategoryId[] = ['thumbnail', 'ai', 'search'];
const SHOWN_CATEGORIES = CACHE_CATEGORIES.filter((c) => !NO_FILES.includes(c.id));
// Most of the cache has no file extension (dec_<id>, enc_*, mp_*), so it is
// counted under "Temporary files" — say what that row really holds.
const TEMP_DESCRIPTION = 'Decrypted media copies, interrupted uploads and other temporary files.';

type CacheFiles = Partial<Record<CacheCategoryId, { bytes: number; uris: string[] }>>;

async function scanCache(dir: string, out: CacheFiles, inImageDir = false): Promise<CacheFiles> {
  let names: string[] = [];
  try { names = await FileSystem.readDirectoryAsync(dir); } catch { return out; }
  for (const name of names) {
    const uri = dir + (dir.endsWith('/') ? '' : '/') + name;
    let info: any;
    try { info = await FileSystem.getInfoAsync(uri); } catch { continue; }
    if (!info?.exists) continue;
    if (info.isDirectory) { await scanCache(uri, out, inImageDir || IMAGE_CACHE_DIR.test(name)); continue; }
    const ext = name.toLowerCase().split('.').pop() || '';
    const id: CacheCategoryId = inImageDir
      ? 'image'
      : (Object.keys(EXT) as CacheCategoryId[]).find((k) => EXT[k]!.includes(ext)) ?? 'temp';
    const slot = out[id] ?? (out[id] = { bytes: 0, uris: [] });
    slot.bytes += info.size ?? 0;
    slot.uris.push(uri);
  }
  return out;
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function CacheCleanupScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();

  const [sizes, setSizes] = useState<Record<string, number>>({});
  const [selected, setSelected] = useState<Set<CacheCategoryId>>(new Set(smartSelection()));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [lastClean, setLastClean] = useState<number | null>(null);
  const files = useRef<CacheFiles>({});   // what the last scan found, per category

  const load = useCallback(async () => {
    setLoading(true);
    const [found, last] = await Promise.all([
      scanCache(FileSystem.cacheDirectory ?? '', {}), getLastCleanAt(),
    ]);
    files.current = found;
    const s: Record<string, number> = {};
    for (const c of CACHE_CATEGORIES) s[c.id] = found[c.id]?.bytes ?? 0;   // dbCache: a VACUUM, no files
    setSizes(s); setLastClean(last);
    setLoading(false);
  }, []);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const summary = useMemo(() => summarizeSizes(sizes), [sizes]);
  const selectedPlan = useMemo(() => planCleanup(sizes, { selected: Array.from(selected) }), [sizes, selected]);

  const toggle = (id: CacheCategoryId) => {
    setSelected((prev) => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const runCleanup = useCallback(async (plan: ReturnType<typeof planCleanup>, label: string) => {
    if (plan.items.length === 0) { Alert.alert('Nothing to clear', 'No cache is selected.'); return; }
    Alert.alert(
      `Clear ${label}?`,
      `This frees about ${formatBytes(plan.totalBytes)} of cache. Your chats, media, documents, backups, and keys are not affected — cache is rebuilt automatically when needed.`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: `Clear ${formatBytes(plan.totalBytes)}`, style: 'destructive',
          onPress: async () => {
            setBusy(true);
            try {
              for (const item of plan.items) {
                for (const uri of files.current[item.id]?.uris ?? []) {
                  await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
                }
              }
              // Runs the database VACUUM when that row is selected and records
              // the time of this cleanup.
              const res = await executeCleanup(plan);
              Alert.alert('Cache cleared', `Freed about ${formatBytes(res.freedBytes)}.`);
            } catch {
              Alert.alert('Cleanup failed', 'Some cache could not be cleared. Please try again.');
            } finally { setBusy(false); load(); }
          },
        },
      ],
    );
  }, [load]);

  const onSmart = () => runCleanup(planCleanup(sizes, { smart: true }), 'safe cache (Smart)');
  const onSelected = () => runCleanup(selectedPlan, 'selected cache');

  return (
    <View style={S.container}>
      <View style={S.header}>
        <TouchableOpacity onPress={() => router.back()} style={S.backBtn} hitSlop={10}>
          <Ionicons name="chevron-back" size={26} color={colors.text} />
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <Text style={S.headerTitle}>Cache cleanup</Text>
          <Text style={S.headerSub}>Free storage — never your data</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 40 }} showsVerticalScrollIndicator={false}>
        <View style={S.hero}>
          <Text style={S.totalNum}>{formatBytes(summary.totalBytes)}</Text>
          <Text style={S.totalLabel}>reclaimable cache{lastClean ? ` · last cleared ${new Date(lastClean).toLocaleDateString()}` : ''}</Text>
        </View>

        <View style={S.btnRow}>
          <TouchableOpacity style={[S.actBtn, S.actPrimary]} onPress={onSmart} disabled={busy} activeOpacity={0.85}>
            {busy ? <ActivityIndicator size="small" color="#fff" /> : <Ionicons name="flash" size={16} color="#fff" />}
            <Text style={S.actPrimaryText}>One-Tap Smart Cleanup</Text>
          </TouchableOpacity>
        </View>

        <Text style={S.sectionTitle}>CATEGORIES</Text>
        {loading ? (
          <View style={S.center}><ActivityIndicator color={colors.primary} /></View>
        ) : (
          <View style={S.card}>
            {SHOWN_CATEGORIES.map((c, i) => {
              const bytes = sizes[c.id] ?? 0;
              const on = selected.has(c.id);
              return (
                <View key={c.id}>
                  <TouchableOpacity style={S.row} onPress={() => toggle(c.id)} activeOpacity={0.7}>
                    <Ionicons name={on ? 'checkbox' : 'square-outline'} size={22} color={on ? colors.primary : colors.textFaint} />
                    <View style={{ flex: 1 }}>
                      <Text style={S.rowLabel}>{c.label}</Text>
                      <Text style={S.rowDesc}>{c.id === 'temp' ? TEMP_DESCRIPTION : c.description}</Text>
                    </View>
                    <Text style={S.rowSize}>{formatBytes(bytes)}</Text>
                  </TouchableOpacity>
                  {i < SHOWN_CATEGORIES.length - 1 && <View style={S.divider} />}
                </View>
              );
            })}
          </View>
        )}

        <TouchableOpacity style={[S.actBtn, S.actClear]} onPress={onSelected} disabled={busy || selectedPlan.items.length === 0} activeOpacity={0.85}>
          <Ionicons name="trash" size={16} color={colors.danger} />
          <Text style={[S.actClearText, { color: colors.danger }]}>Clear selected · {formatBytes(selectedPlan.totalBytes)}</Text>
        </TouchableOpacity>

        {/* "Auto-clear" and "Clear cache on logout" were here. Both run through
            services/cache/cacheManager at launch / sign-out, which still clears
            the folders nothing writes to — so they did nothing. They can come
            back once that module clears the real cache directory. */}

        <View style={S.note}>
          <Text style={S.noteText}>
            Cache is temporary data that VaultChat recreates as needed. The first time you reopen a chat
            after clearing, images and thumbnails may take a moment to reload. Offline files you saved are
            not cache and are never removed.
          </Text>
        </View>
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingTop: 54, paddingBottom: 14, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: c.border },
  backBtn: { padding: 4 },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '800' },
  headerSub: { color: c.textDim, fontSize: 12, marginTop: 1 },

  hero: { alignItems: 'center', paddingVertical: 22 },
  totalNum: { color: c.text, fontSize: 40, fontWeight: '900', letterSpacing: -1 },
  totalLabel: { color: c.textDim, fontSize: 12.5, marginTop: 4 },

  btnRow: { paddingHorizontal: 16 },
  actBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, marginHorizontal: 16, paddingVertical: 14, borderRadius: 14, marginTop: 8 },
  actPrimary: { backgroundColor: c.primary, marginHorizontal: 0 },
  actPrimaryText: { color: '#fff', fontWeight: '800', fontSize: 15 },
  actClear: { borderWidth: 1, borderColor: c.border, backgroundColor: c.card },
  actClearText: { fontWeight: '800', fontSize: 14 },

  sectionTitle: { color: c.textFaint, fontSize: 11, fontWeight: '800', letterSpacing: 1, marginTop: 24, marginBottom: 8, marginLeft: 20 },
  card: { marginHorizontal: 16, backgroundColor: c.card, borderRadius: 16, borderWidth: 1, borderColor: c.border, overflow: 'hidden' },
  divider: { height: 1, backgroundColor: c.separator, marginLeft: 16 },
  center: { paddingVertical: 30, alignItems: 'center' },

  row: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  rowLabel: { color: c.text, fontSize: 14.5, fontWeight: '700' },
  rowDesc: { color: c.textDim, fontSize: 12, marginTop: 2, lineHeight: 16 },
  rowSize: { color: c.textDim, fontSize: 13, fontWeight: '700', fontVariant: ['tabular-nums'] },

  note: { marginHorizontal: 16, marginTop: 20, padding: 14, borderRadius: 12, borderWidth: 1, borderColor: c.border, backgroundColor: c.card },
  noteText: { color: c.textDim, fontSize: 12.5, lineHeight: 18 },
});
