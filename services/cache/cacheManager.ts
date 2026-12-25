// services/cache/cacheManager.ts — cache measurement + deletion (device side).
//
// ⚠️ DEVICE-ONLY (imports expo-file-system / AsyncStorage / the local DB): not
// run under the Node self-tests. It executes the plans that cachePlan.ts (pure,
// Node-tested) produces. Both safety rules live in the planner: which CATEGORIES
// may be cleared (planCleanup) and which ENTRIES of the cache directory are ours
// to remove (classifyCacheEntry). This file only walks the disk and applies them.
//
// SEPARATION OF CACHE vs USER DATA (the key correctness property):
//   • Everything deleted here is under FileSystem.cacheDirectory — OS-evictable
//     scratch that the app can re-create.
//   • Chats, saved media, document ORIGINALS, backups (.vcbak), encryption keys
//     (SecureStore), settings, and OFFLINE downloads live under
//     documentDirectory / SecureStore (lib/storageRoots) and no code path here
//     can reach them: scanCache starts at the cache directory and only ever
//     descends, into folders the planner names.
//
// Interruption-safe: deletion is per-file and idempotent (deleting an
// already-gone file is a no-op), so a killed cleanup simply resumes on the next
// run — it never leaves a half-deleted, corrupt cache.

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { unlinkBackup } from '../../lib/backupHold';
import {
  planCleanup, dueForAutoClean, allCleanableIds, classifyCacheEntry, categoryForFile,
  type CacheCategoryId, type CleanupPlan,
} from './cachePlan';

const LAST_CLEAN_KEY = 'vc_cache_last_clean';
const AUTO_DAYS_KEY = 'vc_cache_auto_days';        // 0 = off, else 7/15/30
const CLEAR_LOGOUT_KEY = 'vc_cache_clear_logout';  // '1' = on

// Automatic cleanup runs at launch, alongside the resume of interrupted sends.
// A file this young may be one of their staging files, so it is left for the
// next run.
const AUTO_CLEAN_KEEP_NEWER_MS = 10 * 60 * 1000;

interface CacheFile { uri: string; name: string; size: number; mtime: number }
interface CacheScan {
  /** Files this service may delete, by the category they are shown under. */
  files: Partial<Record<CacheCategoryId, CacheFile[]>>;
  /** Size of the image library's own disk cache (cleared through its API). */
  imageCacheBytes: number;
}

// A name from readDirectory is not URI-safe as it stands (spaces, %, #).
const child = (dir: string, name: string) => (dir.endsWith('/') ? dir : dir + '/') + encodeURIComponent(name);

/** Every file below `dir`, recursively. */
async function listFiles(dir: string, out: CacheFile[] = []): Promise<CacheFile[]> {
  let names: string[] = [];
  try { names = await FileSystem.readDirectoryAsync(dir); } catch { return out; }
  for (const name of names) {
    const uri = child(dir, name);
    let info: any;
    try { info = await FileSystem.getInfoAsync(uri); } catch { continue; }
    if (!info?.exists) continue;
    if (info.isDirectory) await listFiles(uri, out);
    else out.push({ uri, name, size: info.size ?? 0, mtime: (info.modificationTime ?? 0) * 1000 });
  }
  return out;
}

/**
 * The one scan of the real cache directory. measureCacheSizes and
 * executeCleanup both go through it, so what is shown is what gets cleared.
 */
async function scanCache(): Promise<CacheScan> {
  const scan: CacheScan = { files: {}, imageCacheBytes: 0 };
  const root = FileSystem.cacheDirectory;
  if (!root) return scan;
  let names: string[] = [];
  try { names = await FileSystem.readDirectoryAsync(root); } catch { return scan; }
  for (const name of names) {
    const uri = child(root, name);
    let info: any;
    try { info = await FileSystem.getInfoAsync(uri); } catch { continue; }
    if (!info?.exists) continue;
    const kind = classifyCacheEntry(name, !!info.isDirectory);
    if (kind === 'foreign') continue;
    if (kind === 'imageCacheDir') {
      for (const f of await listFiles(uri)) scan.imageCacheBytes += f.size;
      continue;
    }
    const found = kind === 'outputDir'
      ? await listFiles(uri)
      : [{ uri, name, size: info.size ?? 0, mtime: (info.modificationTime ?? 0) * 1000 }];
    for (const f of found) (scan.files[categoryForFile(f.name)] ??= []).push(f);
  }
  return scan;
}

function sizesOf(scan: CacheScan): Record<string, number> {
  // Categories with nothing on disk (thumbnails are kept with the media library;
  // there is no AI or search-index cache; dbCache is a VACUUM) stay at 0.
  const out: Record<string, number> = {};
  for (const id of allCleanableIds()) out[id] = (scan.files[id] ?? []).reduce((a, f) => a + f.size, 0);
  out.image += scan.imageCacheBytes;
  return out;
}

/** Measure per-category cache size (bytes). Feeds cachePlan.summarizeSizes. */
export async function measureCacheSizes(): Promise<Record<string, number>> {
  return sizesOf(await scanCache());
}

async function clearImageLibraryCache(): Promise<void> {
  // The image library keeps an index of its cache folder; deleting the files
  // behind its back is not safe while it runs, so it empties itself.
  try {
    const { Image } = require('expo-image');
    await Image.clearDiskCache();
  } catch { /* best-effort */ }
}

async function vacuumDbCache(): Promise<void> {
  // Rebuild/compact the local SQLite file. VACUUM rewrites free pages only — it
  // never drops rows, so messages/chats are untouched. Best-effort.
  try {
    const { getLocalDb } = require('../../lib/localDb');
    const db = await getLocalDb();
    await db.execAsync('VACUUM');
  } catch { /* best-effort */ }
}

export interface CleanupResult { freedBytes: number; clearedIds: CacheCategoryId[]; }

export interface CleanupOptions {
  /** Leave files modified within this many ms (work that may still be in flight). */
  keepNewerThanMs?: number;
}

/**
 * Execute a plan produced by cachePlan.planCleanup. Only the plan's items are
 * touched (the planner already guaranteed they are cache). Returns the bytes
 * actually freed and which categories were cleared, and stamps the last-clean
 * time.
 */
export async function executeCleanup(plan: CleanupPlan, opts: CleanupOptions = {}): Promise<CleanupResult> {
  const scan = await scanCache();
  const keepFrom = opts.keepNewerThanMs ? Date.now() - opts.keepNewerThanMs : Infinity;
  const cleared: CacheCategoryId[] = [];

  for (const item of plan.items) {
    if (item.id === 'dbCache') {
      await vacuumDbCache();
    } else {
      for (const f of scan.files[item.id] ?? []) {
        if (f.mtime >= keepFrom) continue;
        try { await FileSystem.deleteAsync(f.uri, { idempotent: true }); } catch { /* keep going */ }
      }
      if (item.id === 'image') await clearImageLibraryCache();
    }
    cleared.push(item.id);
  }

  // Report what really went: the planned size of each category less whatever is
  // still there (a file that would not delete, or was too new to touch).
  const left = sizesOf(await scanCache());
  let freedBytes = 0;
  for (const item of plan.items) freedBytes += Math.max(0, item.bytes - (left[item.id] ?? 0));

  await AsyncStorage.setItem(LAST_CLEAN_KEY, String(Date.now())).catch(() => {});
  return { freedBytes, clearedIds: cleared };
}

/** Last automatic/manual cleanup time (ms), or null if never. */
export async function getLastCleanAt(): Promise<number | null> {
  try {
    const raw = await AsyncStorage.getItem(LAST_CLEAN_KEY);
    const n = raw ? parseInt(raw, 10) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// ─── Settings ────────────────────────────────────────────────────────────────

/** Automatic-cleanup interval in days (0 = off). */
export async function getAutoCleanDays(): Promise<number> {
  try {
    const raw = await AsyncStorage.getItem(AUTO_DAYS_KEY);
    const n = raw ? parseInt(raw, 10) : 0;
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch { return 0; }
}
export async function setAutoCleanDays(days: number): Promise<void> {
  await AsyncStorage.setItem(AUTO_DAYS_KEY, String(days | 0)).catch(() => {});
}

/** Whether to clear cache automatically on logout. */
export async function getClearOnLogout(): Promise<boolean> {
  try { return (await AsyncStorage.getItem(CLEAR_LOGOUT_KEY)) === '1'; } catch { return false; }
}
export async function setClearOnLogout(on: boolean): Promise<void> {
  await AsyncStorage.setItem(CLEAR_LOGOUT_KEY, on ? '1' : '0').catch(() => {});
}

// ─── Orchestration (boot + logout) ───────────────────────────────────────────

/**
 * Run automatic Smart Cleanup if it's due per the configured interval. Call from
 * the app-launch deferred pass. Safe/no-op when automatic cleanup is off or not
 * yet due. Runs in the background (the caller does not await UI-critically).
 */
export async function maybeAutoClean(): Promise<CleanupResult | null> {
  const days = await getAutoCleanDays();
  if (days <= 0) return null;
  const last = await getLastCleanAt();
  if (!dueForAutoClean(last, Date.now(), days)) return null;
  const sizes = await measureCacheSizes();
  return executeCleanup(planCleanup(sizes, { smart: true }), { keepNewerThanMs: AUTO_CLEAN_KEEP_NEWER_MS });
}

/** Clear ALL cache on logout when the setting is enabled. */
export async function clearCacheOnLogout(): Promise<CleanupResult | null> {
  // Whatever the setting says: signing out wipes the messages on this phone, so
  // from here on an automatic backup would replace the account's backup with an
  // empty one. This makes it wait until that backup has been restored.
  await unlinkBackup(AsyncStorage).catch(() => {});
  if (!(await getClearOnLogout())) return null;
  const sizes = await measureCacheSizes();
  return executeCleanup(planCleanup(sizes, { all: true }));
}
