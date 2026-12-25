// app/media-gallery.tsx — Media Gallery per Chat (Postgres-backed).
//
// Photos / Videos / Files / Links shared in a conversation, pulled from the
// real message history (GET /chats/:id/messages) and filtered by type.
// Thumbnails load through the auth'd attachment endpoint; tapping a photo
// opens it in a self-contained full-screen viewer. Videos play in the app's
// media viewer and files open the way the chat's file bubble opens them.
// Links are read from the message text this device has already decrypted
// (the server only holds ciphertext) and open externally.
// View-once media is never listed here. No Firestore.

import React, { useState, useEffect, useCallback , useMemo} from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList, Dimensions, ActivityIndicator, Linking, Image, Modal, Platform, Alert,
} from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import * as Sharing from 'expo-sharing';
import { useChatAccessGuard } from '../lib/useChatAccessGuard';
import { useLocalSearchParams, Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getAccessToken, getCachedUser } from '../lib/api';
import { getMessages, getChat, decryptFromChat, looksEncrypted, attachmentUrl, type Message } from '../lib/chatService';
import { getDecryptedAttachmentUri, parseMediaContent } from '../lib/mediaAttachments';
import { getMedia, copyToCache } from '../lib/mediaStore';
import { getCachedMessages } from '../lib/localDb';
import { thumbDataUri } from '../lib/thumbnails';
import { unwrapPreview } from '../lib/linkPreview';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import { readCache, writeCache } from '../lib/localCache';

const { width: SW } = Dimensions.get('window');
const TILE = (SW - 40) / 3;
const PAGE = 200;

type ThumbSrc = { uri: string; headers?: Record<string, string> } | null;

/**
 * Lazy thumbnail: resolves (and decrypts if needed) only when the tile mounts.
 *
 * Declared at module scope on purpose. It used to be built with useCallback
 * INSIDE the screen component while calling useState/useEffect itself — a
 * rules-of-hooks violation, and a remount hazard: React compares element types
 * by reference, so any render that produced a new function identity would tear
 * down and rebuild every tile, re-running the decrypt for each one.
 */
function MediaThumb({ m, style, resizeMode = 'cover', resolveSrc, placeholder }: {
  m: Message;
  style: any;
  resizeMode?: 'cover' | 'contain';
  resolveSrc: (m: Message) => Promise<ThumbSrc>;
  placeholder: string;
}) {
  const [src, setSrc] = useState<ThumbSrc>(null);
  useEffect(() => {
    let cancel = false;
    (async () => { const r = await resolveSrc(m); if (!cancel) setSrc(r); })();
    return () => { cancel = true; };
  }, [m, resolveSrc]);
  if (!src) return <View style={[style, { backgroundColor: placeholder }]} />;
  return <Image source={src} style={style} resizeMode={resizeMode} />;
}

type TabId = 'photos' | 'videos' | 'files' | 'links';
interface LinkItem { id: number; url: string; createdAt: string }

// Per-chat media buckets persisted so the gallery opens instantly on re-entry.
// Links are not part of it: they come from decrypted message text and this
// cache is not encrypted at rest.
interface GalleryCache {
  photos: Message[];
  videos: Message[];
  files: Message[];
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function MediaGalleryScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const { chatId, id: idParam, peerName, tab: tabParam } = useLocalSearchParams<{ chatId?: string; id?: string; peerName?: string; tab?: string }>();
  const cid = String(chatId ?? idParam ?? '');

  // `tab` lets a caller open straight on a tab (contact info → Shared Files).
  const [tab, setTab] = useState<TabId>(
    tabParam === 'videos' || tabParam === 'files' || tabParam === 'links' ? tabParam : 'photos');
  const [authHeader, setAuthHeader] = useState<string | null>(null);
  const [photos, setPhotos] = useState<Message[]>([]);
  const [videos, setVideos] = useState<Message[]>([]);
  const [files, setFiles] = useState<Message[]>([]);
  const [links, setLinks] = useState<LinkItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);   // the history could not be fetched
  const [retrying, setRetrying] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [viewer, setViewer] = useState<Message | null>(null); // photo being viewed full-screen
  const [meId, setMeId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);   // video / file being opened

  useEffect(() => {
    let active = true;
    // Cache key includes the chat id so different chats' galleries don't collide.
    const cacheKey = 'media-gallery:' + cid;

    // Never listed: view-once media, and disappearing media whose time is up.
    const listable = (m: Message) =>
      !m.meta?.viewOnce && !(m.expiresAt && Date.parse(m.expiresAt) <= Date.now());

    // Links live inside the message text, which the server only holds as
    // ciphertext. They are read from the chat's local message store instead —
    // the text this device has already decrypted (the same store the chat and
    // in-chat search read) — so nothing is decrypted or cached from here.
    const loadLinks = async () => {
      const local = await getCachedMessages(cid, 1000).catch(() => [] as Message[]);
      const lk: LinkItem[] = [];
      for (const m of local) {
        if (m.type !== 'text' || !m.content || looksEncrypted(m.content)) continue;
        if (m.expiresAt && Date.parse(m.expiresAt) <= Date.now()) continue;   // disappearing message, already gone
        const found = unwrapPreview(m.content).text.match(/https?:\/\/[^\s]+/gi);
        if (found) for (const raw of found) {
          const u = raw.replace(/[.,;:!?'"]+$/, '');   // sentence punctuation is not part of the link
          if (u.length > 8) lk.push({ id: m.id, url: u, createdAt: m.createdAt });
        }
      }
      if (active) setLinks(lk);
    };
    if (cid) loadLinks().catch(() => {});

    (async () => {
      // Local-first: paint the cached buckets instantly so the gallery opens
      // without a spinner; individual thumbnails still decrypt on demand.
      if (cid) {
        const cached = await readCache<GalleryCache>(cacheKey);
        if (active && cached) {
          // A cache written before view-once media was excluded can still hold
          // it, and a cached disappearing message may have run out since.
          const bucket = (v: unknown) => (Array.isArray(v) ? (v as Message[]).filter(listable) : []);
          setPhotos(bucket(cached.photos)); setVideos(bucket(cached.videos)); setFiles(bucket(cached.files));
          setLoading(false);
        }
      }

      try {
        const [tok, me] = await Promise.all([getAccessToken(), getCachedUser().catch(() => null)]);
        if (active) { setAuthHeader(tok ? `Bearer ${tok}` : null); setMeId(me?.id ?? null); }
        if (!cid) return;

        // Remember the chat's direct peer so encrypted media content can be
        // decrypted (to recover per-file keys) — same as the chat screen does.
        await getChat(cid).catch(() => {});

        // Walk the history (cap a few pages) and bucket by type.
        const all: Message[] = [];
        let before: number | undefined;
        for (let i = 0; i < 5; i++) {
          const page = await getMessages(cid, { before, limit: PAGE });
          all.push(...page);
          if (page.length < PAGE) break;
          before = page[page.length - 1].id;
        }
        if (!active) return;
        const ph: Message[] = [], vd: Message[] = [], fl: Message[] = [];
        for (const m of all) {
          if (m.deletedAt) continue;
          // View-once media may only be shown by the chat bubble's protected
          // viewer (fetching it here would also burn the recipient's one view).
          if (!listable(m)) continue;
          if (m.type === 'image' && m.meta?.attachmentId) ph.push(m);
          else if (m.type === 'video' && m.meta?.attachmentId) vd.push(m);
          else if (m.type === 'file' && m.meta?.attachmentId) fl.push(m);
        }
        setPhotos(ph); setVideos(vd); setFiles(fl);
        setLoadError(null);
        writeCache<GalleryCache>(cacheKey, { photos: ph, videos: vd, files: fl });
      } catch (e) {
        // Whatever was painted from the cache stays; the render says the list
        // may be out of date, or that it could not be loaded at all.
        if (active) setLoadError(e ?? new Error('load failed'));
      } finally {
        if (active) { setLoading(false); setRetrying(false); }
      }
    })();
    return () => { active = false; };
  }, [cid, reloadKey]);

  const retry = useCallback(() => { setRetrying(true); setReloadKey(k => k + 1); }, []);

  const fmtDate = useCallback((iso: string) => { try { return new Date(iso).toLocaleDateString(); } catch { return ''; } }, []);

  // Resolve a renderable source for a media message: for encrypted attachments,
  // decrypt the content to recover the per-file key, then return a decrypted
  // local file:// URI; for plaintext, return the auth-gated /uploads URL.
  const resolveSrc = useCallback(async (
    m: Message,
  ): Promise<{ uri: string; headers?: Record<string, string> } | null> => {
    const aid = m.meta?.attachmentId;
    if (!aid) return null;
    if (m.meta?.encrypted) {
      try {
        const plain = await decryptFromChat(cid, m.senderId, m.content, m.id);
        await parseMediaContent(aid, plain);
        return await getDecryptedAttachmentUri(aid);
      } catch { return null; }
    }
    return { uri: attachmentUrl(aid), headers: authHeader ? { Authorization: authHeader } : undefined };
  }, [cid, authHeader]);


  // Encrypted media → the decrypted local file, or null when this device holds
  // no key for it (resolveSrc then only has the raw ciphertext URL to offer).
  const decryptedFile = useCallback(async (m: Message): Promise<string | null> => {
    const r = await resolveSrc(m);
    return r && !/^https?:/i.test(r.uri) ? r.uri : null;
  }, [resolveSrc]);

  // Videos play in the app's media viewer, opened with the same params the
  // chat bubble passes: a decrypted local file for encrypted media, otherwise
  // the attachment id (the viewer resolves the saved copy or downloads once).
  const openVideo = useCallback(async (m: Message) => {
    if (busyId != null) return;
    setBusyId(m.id);
    try {
      const params: any = { filename: String(m.meta?.filename || ''), msgType: 'video' };
      if (m.meta?.encrypted) {
        const uri = await decryptedFile(m);
        if (!uri) { Alert.alert('Can’t play video', 'This video can’t be decrypted on this device.'); return; }
        params.mediaUrl = uri;
      } else {
        params.attachmentId = String(m.meta?.attachmentId);
        params.isMine = m.senderId === meId ? '1' : '';
        params.mime = String(m.meta?.mime || '');
      }
      router.push({ pathname: '/media-viewer' as any, params });
    } finally {
      // Held briefly so a double tap can't stack two viewers.
      setTimeout(() => setBusyId(null), 700);
    }
  }, [busyId, decryptedFile, meId, router]);

  // Same path as the chat's file bubble: resolve a local copy, expose it through
  // the cache-dir FileProvider, then hand it to the OS — Android "Open with",
  // iOS share / open-in sheet.
  const openFile = useCallback(async (m: Message) => {
    if (busyId != null) return;
    setBusyId(m.id);
    try {
      const aid = String(m.meta?.attachmentId);
      const filename = String(m.meta?.filename || m.meta?.fileName || m.meta?.name || 'file');
      const mime = String(m.meta?.mime || 'application/octet-stream');
      let localUri: string;
      if (m.meta?.encrypted) {
        const uri = await decryptedFile(m);
        if (!uri) { Alert.alert('Can’t open file', 'This file can’t be decrypted on this device.'); return; }
        localUri = uri;
      } else {
        localUri = await getMedia(aid, { kind: 'file', isMine: m.senderId === meId, mime, filename });
      }
      const openUri = await copyToCache(localUri, filename || `file-${aid}`);

      if (Platform.OS === 'android') {
        try {
          const contentUri = await FileSystem.getContentUriAsync(openUri);
          await IntentLauncher.startActivityAsync('android.intent.action.VIEW', {
            data: contentUri,
            flags: 1, // FLAG_GRANT_READ_URI_PERMISSION
            type: mime || undefined,
          });
        } catch {
          // No app can open this type → offer to share/save instead.
          try {
            if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(openUri, { mimeType: mime, dialogTitle: filename });
            else Alert.alert('Can’t open file', 'No app on this device can open this file type.');
          } catch { Alert.alert('Can’t open file', 'No app on this device can open this file type.'); }
        }
      } else if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(openUri, { mimeType: mime, dialogTitle: filename });
      }
    } catch (e) {
      Alert.alert('Could not open file', friendlyError(e, 'Couldn’t open this file. Please try again.'));
    } finally {
      setBusyId(null);
    }
  }, [busyId, decryptedFile, meId]);

  const renderPhoto = ({ item }: { item: Message }) => (
    <TouchableOpacity style={s.tile} onPress={() => setViewer(item)} activeOpacity={0.8}>
      <MediaThumb m={item} style={s.tileImg} resolveSrc={resolveSrc} placeholder={colors.surfaceSolid} />
    </TouchableOpacity>
  );

  const renderVideo = ({ item }: { item: Message }) => (
    <TouchableOpacity style={s.tile} onPress={() => openVideo(item)} activeOpacity={0.8}>
      {/* The sender's embedded preview frame. An <Image> can't decode the video
          file itself, so resolving it here only downloaded every video in full. */}
      {typeof item.meta?.thumb === 'string' && (
        <Image source={{ uri: thumbDataUri(item.meta.thumb) }} style={s.tileImg} resizeMode="cover" />
      )}
      <View style={s.playBadge}>
        {busyId === item.id ? <ActivityIndicator size="small" color="#fff" /> : <Ionicons name="play" size={16} color="#fff" />}
      </View>
    </TouchableOpacity>
  );

  const renderFile = ({ item }: { item: Message }) => (
    <TouchableOpacity style={s.fileRow} onPress={() => openFile(item)}>
      <View style={s.fileIcon}><Ionicons name="document-text-outline" size={22} color={colors.accent} /></View>
      <View style={{ flex: 1 }}>
        <Text style={s.fileName} numberOfLines={1}>{item.meta?.fileName || item.meta?.name || item.meta?.filename || 'File'}</Text>
        <Text style={s.fileDate}>{fmtDate(item.createdAt)}</Text>
      </View>
      {busyId === item.id
        ? <ActivityIndicator size="small" color={colors.textDim} />
        : <Ionicons name="download-outline" size={18} color={colors.textDim} />}
    </TouchableOpacity>
  );

  const renderLink = ({ item }: { item: LinkItem }) => (
    <TouchableOpacity style={s.fileRow} onPress={() => Linking.openURL(item.url).catch(() => {})}>
      <View style={s.fileIcon}><Ionicons name="link-outline" size={20} color={colors.accent} /></View>
      <View style={{ flex: 1 }}>
        <Text style={[s.fileName, { color: colors.accent }]} numberOfLines={2}>{item.url}</Text>
        <Text style={s.fileDate}>{fmtDate(item.createdAt)}</Text>
      </View>
    </TouchableOpacity>
  );

  const TABS: { id: TabId; label: string; count: number }[] = [
    { id: 'photos', label: 'Photos', count: photos.length },
    { id: 'videos', label: 'Videos', count: videos.length },
    { id: 'files', label: 'Files', count: files.length },
    { id: 'links', label: 'Links', count: links.length },
  ];

  const shownCount = tab === 'photos' ? photos.length : tab === 'videos' ? videos.length : tab === 'files' ? files.length : links.length;

  // Locked / hidden chats are unlocked on the chat screen, not here.
  const accessBlocked = useChatAccessGuard(cid);
  if (accessBlocked) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;

  return (
    <View style={s.container}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={10}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.title} numberOfLines={1}>{(peerName as string) || 'Shared'} Media</Text>
        <View style={{ width: 40 }} />
      </View>

      <View style={s.tabs}>
        {TABS.map(t => (
          <TouchableOpacity key={t.id} style={[s.tab, tab === t.id && s.tabActive]} onPress={() => setTab(t.id)}>
            <Text style={[s.tabTxt, tab === t.id && s.tabTxtActive]}>{t.label}</Text>
            <Text style={[s.tabCount, tab === t.id && { color: '#FFFFFF' }]}>{t.count}</Text>
          </TouchableOpacity>
        ))}
      </View>

      {/* Links come from this device's own store, so a failed fetch only
          concerns the three media tabs. */}
      {!loading && loadError != null && tab !== 'links' && shownCount > 0 && (
        <LoadError compact error={loadError} fallback="Couldn't refresh. Showing what was saved on this device." onRetry={retry} retrying={retrying} />
      )}

      {loading ? (
        <ActivityIndicator color={colors.primary} style={{ marginTop: 40 }} />
      ) : loadError != null && tab !== 'links' && shownCount === 0 ? (
        // A failed load is not "No photos shared yet".
        <LoadError style={{ flex: 1 }} error={loadError} fallback="Couldn't load this chat's media." onRetry={retry} retrying={retrying} />
      ) : tab === 'photos' ? (
        <FlatList data={photos} numColumns={3} keyExtractor={m => String(m.id)} renderItem={renderPhoto}
          contentContainerStyle={{ padding: 8 }} ListEmptyComponent={<Empty label="No photos shared yet" />} />
      ) : tab === 'videos' ? (
        <FlatList data={videos} numColumns={3} keyExtractor={m => String(m.id)} renderItem={renderVideo}
          contentContainerStyle={{ padding: 8 }} ListEmptyComponent={<Empty label="No videos shared yet" />} />
      ) : tab === 'files' ? (
        <FlatList data={files} keyExtractor={m => String(m.id)} renderItem={renderFile}
          contentContainerStyle={{ padding: 12 }} ListEmptyComponent={<Empty label="No files shared yet" />} />
      ) : (
        <FlatList data={links} keyExtractor={(l, i) => `${l.id}-${i}`} renderItem={renderLink}
          contentContainerStyle={{ padding: 12 }} ListEmptyComponent={<Empty label="No links shared yet" />} />
      )}

      {/* Self-contained full-screen photo viewer */}
      <Modal visible={!!viewer} transparent animationType="fade" onRequestClose={() => setViewer(null)}>
        <View style={s.viewerBg}>
          <TouchableOpacity style={s.viewerClose} onPress={() => setViewer(null)} hitSlop={12}>
            <Ionicons name="close" size={28} color="#fff" />
          </TouchableOpacity>
          {viewer && <MediaThumb m={viewer} style={s.viewerImg} resizeMode="contain" resolveSrc={resolveSrc} placeholder={colors.surfaceSolid} />}
        </View>
      </Modal>
    </View>
  );
}

const Empty = ({ label }: { label: string }) => {
  const { colors } = useTheme();
  return (
    <View style={{ alignItems: 'center', paddingVertical: 60 }}>
      <Text style={{ color: colors.textDim, fontSize: 14 }}>{label}</Text>
    </View>
  );
};

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 54, paddingHorizontal: 16, paddingBottom: 8, gap: 12 },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  title: { color: c.text, fontSize: 18, fontWeight: '800', flex: 1 },
  tabs: { flexDirection: 'row', paddingHorizontal: 12, paddingTop: 8, gap: 6 },
  tab: { flex: 1, alignItems: 'center', paddingVertical: 10, borderRadius: 10, backgroundColor: c.surface, borderWidth: 1, borderColor: c.border },
  tabActive: { backgroundColor: c.primary, borderColor: c.primary },
  tabTxt: { color: c.textDim, fontSize: 12, fontWeight: '700' },
  tabTxtActive: { color: '#FFFFFF' },
  tabCount: { color: c.textDim, fontSize: 10, marginTop: 2 },
  tile: { width: TILE, height: TILE, margin: 4, borderRadius: 8, overflow: 'hidden', backgroundColor: c.surfaceSolid },
  tileImg: { width: '100%', height: '100%' },
  playBadge: { position: 'absolute', top: '50%', left: '50%', marginLeft: -16, marginTop: -16, width: 32, height: 32, borderRadius: 16, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', alignItems: 'center' },
  fileRow: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.card, borderRadius: 12, padding: 12, marginBottom: 6, borderWidth: 1, borderColor: c.border, gap: 12 },
  fileIcon: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.surface, justifyContent: 'center', alignItems: 'center' },
  fileName: { color: c.text, fontSize: 13, fontWeight: '600' },
  fileDate: { color: c.textDim, fontSize: 11, marginTop: 2 },
  viewerBg: { flex: 1, backgroundColor: 'rgba(0,0,0,0.95)', justifyContent: 'center', alignItems: 'center' },
  viewerClose: { position: 'absolute', top: 54, right: 20, zIndex: 10 },
  viewerImg: { width: '100%', height: '80%' },
});
