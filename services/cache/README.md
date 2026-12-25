# Application Cache Cleanup

Frees storage by clearing **rebuildable cache only** — never chats, saved media,
document originals, backups, encryption keys, settings, or offline downloads.
Caches rebuild lazily (re-download / re-generate) the next time they're needed,
so clearing is low-risk and reversible in effect.

## Safety model (why user data can't be lost)

An **allowlist**, not a blocklist. Only the ids in `CACHE_CATEGORIES` are
cleanable; the planner *refuses* anything else — including `chats`, `keys`,
`offline`, `backups`, `settings` — dropping them into `rejected`, never into the
plan. There is no id you can pass that deletes user data, and the Node self-test
asserts exactly that. On disk, cache lives under `cacheDirectory` while user data
lives under `documentDirectory` / SecureStore, so the two are physically
separate and the manager only ever descends from the cache directory.

## Files

| File | Status |
|------|--------|
| `cachePlan.ts` | ✅ **Shipped, pure.** Category registry, `smartSelection()`, `planCleanup()` (allowlist-guarded), `summarizeSizes()`, `dueForAutoClean()`, `formatBytes()`. No disk access. |
| `cachePlan.selftest.ts` | ✅ **Shipped.** ~30 Node assertions — headlined by "user data is never selectable". |
| `cacheManager.ts` | ⚠️ **Device-only** (expo-file-system / AsyncStorage / local DB). Measures cache sizes, executes a plan (per-file idempotent deletes → interruption-safe), VACUUMs the DB cache, records last-clean time. Also: auto-clean/clear-on-logout settings, `maybeAutoClean()` (boot), `clearCacheOnLogout()` (logout). Not Node-tested. |
| `app/cache-cleanup.tsx` | ⚠️ **Device-only.** The screen — per-category sizes, One-Tap Smart Cleanup, clear-selected with a confirm dialog + freed estimate, auto-clean interval (Off/7/15/30), clear-on-logout switch. Reached from `app/storage-manager.tsx`. Thin renderer over the pure planner. |

## Features covered

- Clear image / thumbnail / video / audio / document / AI / search / temp caches,
  and a DB-cache VACUUM (rebuild cache pages only — never rows).
- **One-Tap Smart Cleanup** — `smartSelection()` = the safe-to-auto-clean subset
  (excludes the search index + DB VACUUM, which are heavier to rebuild).
- **Show cache size** — `summarizeSizes()` / `measureCacheSizes()`.
- **Automatic cleanup** after N days (7/15/30) — `dueForAutoClean()`.
- **Clear on logout** — `planCleanup(sizes, { all: true })`.
- **Exclude offline files** — offline downloads are not a cache category and live
  outside `cacheDirectory`, so they are structurally excluded.

## What is on disk

The app's cache is loose files at the top of `cacheDirectory` (decrypted media
copies `dec_*`, interrupted uploads `enc_*` / `mp_*` / `ct_*`, viewer, share and
export copies) plus the output folders of the capture / pick / edit / print
libraries. `cacheManager.scanCache()` is the one scanner; `measureCacheSizes()`
and `executeCleanup()` both use it, so what is shown is what is cleared.

`cachePlan.classifyCacheEntry()` decides, per top-level entry, whether it is ours.
Folders owned by other libraries (HTTP cache, WebView, crash reporter …) are
neither counted nor touched. The image library's cache is counted under "Image
cache" and emptied through `Image.clearDiskCache()`, not by deleting its files.
Thumbnails, AI and search have no files under the cache directory and read 0 B.

Automatic cleanup leaves files modified in the last 10 minutes alone: it runs at
launch, while interrupted sends are resuming.

## Pending on-device (verify on the dev build)

- Sizes and deletion against a real device cache directory (proved here only
  against a temporary directory with the file-system module stubbed).
- `app/cache-cleanup.tsx` should call `measureCacheSizes()` and
  `executeCleanup(plan)` and show `res.freedBytes`, instead of its own scan.

## Test

```
npm test -- cachePlan
```
