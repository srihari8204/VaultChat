// app/media-viewer.tsx — Universal In-App Media Viewer
// Images: zoom, pan | Videos: stream while loading | Audio: built-in player | Code: inline preview

import { BRAND_ACCENT } from '../constants/theme';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { Ionicons } from '@expo/vector-icons';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, StatusBar,
  ActivityIndicator, Dimensions, ScrollView, Animated,
  PanResponder, Alert, useWindowDimensions } from 'react-native';
import { useLocalSearchParams, Stack, useRouter } from 'expo-router';
import { Video, Audio, ResizeMode, type AVPlaybackStatusSuccess } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as MediaLibrary from 'expo-media-library';
import { getMedia, copyToCache, purgeLocalCopies } from '../lib/mediaStore';
import { getMediaKey } from '../lib/mediaKeyStore';
import { decryptMediaFile, decryptMediaB64 } from '../lib/mediaCrypto';
import { markViewedOnce } from '../lib/viewOnceStore';
import { friendlyError } from '../lib/friendlyError';
import { viewerRouteFor } from '../lib/docOpen';
import { getAccessToken } from '../lib/api';
import { attachmentUrl, markAttachmentViewed, reportScreenshotCaptured } from '../lib/chatService';
import { getCurrentUserAsync } from './(constants)/authService';
import ProtectedMediaView from '../components/ProtectedMediaView';
import { onScreenshot } from '../lib/screenGuard';
import { permissionDenied } from '../lib/permissionDenied';

// Playback status is a union (loaded | error); every read below wants the loaded
// shape. Partial<> keeps the `{}` initial state honest — the fields genuinely
// are absent until the first status callback lands.
type PlaybackState = Partial<AVPlaybackStatusSuccess>;

const C = { bg: '#000', accent: '#4A9FFF', green: BRAND_ACCENT };

const getFileType = (name) => {
  const ext = (name || '').split('.').pop()?.toLowerCase() || '';
  if (['jpg','jpeg','png','gif','webp','bmp','svg','heic'].includes(ext)) return 'image';
  if (['mp4','mov','avi','mkv','webm','flv','wmv','m4v'].includes(ext)) return 'video';
  if (['mp3','wav','m4a','aac','ogg','flac','wma'].includes(ext)) return 'audio';
  if (['js','jsx','ts','tsx','py','java','c','cpp','go','rs','rb','php','swift','kt','dart','sh','bat','ps1','sql','html','css','json','xml','yaml','yml','md','txt','toml','ini','csv','log'].includes(ext)) return 'code';
  if (ext === 'pdf') return 'pdf';
  if (['zip','rar','7z','tar','gz','bz2','xz'].includes(ext)) return 'archive';
  return 'unknown';
};

const formatSize = (b) => { if (!b) return ''; if (b<1024) return b+' B'; if (b<1048576) return (b/1024).toFixed(1)+' KB'; return (b/1048576).toFixed(1)+' MB'; };
const formatDur = (ms) => { if (!ms) return '0:00'; const s=Math.floor(ms/1000); return Math.floor(s/60)+':'+(s%60<10?'0':'')+(s%60); };

// Extension of a file name or URI ('' when it has none).
const extOf = (p) => (/\.([A-Za-z0-9]{1,5})$/.exec((p || '').split(/[?#]/)[0]) || [])[1]?.toLowerCase() || '';

type MediaSource = { uri: string; headers?: { Authorization: string } };

// The viewers below sit at module level on purpose. Declared inside
// MediaViewerScreen they were a brand-new component type on every render, so
// any state change in the screen (the spinner clearing, the file size arriving,
// the watermark identity, a ROTATION) unmounted the player and restarted
// playback from zero.

// IMAGE
function ImageViewer({ source, setLoading, setError, onViewed }: {
  source: MediaSource; setLoading: (v: boolean) => void; setError: (m: string) => void; onViewed: () => void;
}) {
  const scale = useRef(new Animated.Value(1)).current;
  const [imgLoaded, setImgLoaded] = useState(false);
  const lastScale = useRef(1);
  const panResponder = useRef(PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onPanResponderRelease: (_, g) => {
      if (Math.abs(g.dx) < 5 && Math.abs(g.dy) < 5) {
        const ns = lastScale.current > 1 ? 1 : 2.5; lastScale.current = ns;
        Animated.spring(scale, { toValue: ns, useNativeDriver: true }).start();
      }
    },
  })).current;
  return (
    <View style={s.full} {...panResponder.panHandlers}>
      {!imgLoaded && <ActivityIndicator color={C.accent} style={s.center} />}
      <Animated.Image source={source} style={[s.fullImg, { transform: [{ scale }] }]} resizeMode="contain"
        onLoad={() => { setImgLoaded(true); setLoading(false); onViewed(); }} onError={() => { setError('Failed to load image'); setLoading(false); }} />
    </View>
  );
}

// VIDEO — streams while loading
function VideoPlayer({ source, waitingForAuth, setLoading, setError, onViewed }: {
  source: MediaSource; waitingForAuth: boolean;
  setLoading: (v: boolean) => void; setError: (m: string) => void; onViewed: () => void;
}) {
  const videoRef = useRef(null);
  const [st, setSt] = useState<PlaybackState>({});
  const [ctrl, setCtrl] = useState(true);
  const [shouldPlay, setShouldPlay] = useState(true);
  useEffect(() => { if (!waitingForAuth) setLoading(false); }, [waitingForAuth, setLoading]);
  // expo-av loads a source once and never retries, so mounting before the
  // token is ready would fail permanently rather than briefly.
  if (waitingForAuth) return <View style={s.full}><ActivityIndicator color={C.accent} style={s.center} /></View>;
  return (
    <TouchableOpacity style={s.full} activeOpacity={1} onPress={() => setCtrl(!ctrl)}>
      <Video ref={videoRef} source={source} style={s.fullVid} resizeMode={ResizeMode.CONTAIN}
        shouldPlay={shouldPlay} isLooping={false} useNativeControls={false} progressUpdateIntervalMillis={250}
        onPlaybackStatusUpdate={(status) => { if (!status.isLoaded) return; setSt(status); if (status.didJustFinish) setShouldPlay(false); }}
        onLoad={() => { setLoading(false); onViewed(); }} onError={() => { setError('Failed to load video'); setLoading(false); }} />
      {st.isBuffering && !st.isPlaying && <View style={s.bufOverlay}><ActivityIndicator color={C.accent} size="large" /><Text style={s.bufTxt}>Streaming...</Text></View>}
      {ctrl && (
        <View style={s.vidCtrl}>
          <TouchableOpacity style={s.playBtn} accessibilityLabel="Play or pause video" onPress={async () => {
            const v = videoRef.current; if (!v) return;
            if (st.isPlaying) { await v.pauseAsync(); setShouldPlay(false); }
            else {
              // Replay from the start if it had reached the end.
              if (st.didJustFinish || (st.durationMillis && st.positionMillis >= st.durationMillis)) { await v.setPositionAsync(0); }
              await v.playAsync(); setShouldPlay(true);
            }
          }}>
            <Ionicons name={st.isPlaying ? 'pause' : 'play'} size={40} color="#fff" />
          </TouchableOpacity>
          <View style={s.progRow}>
            <Text style={s.timeTxt}>{formatDur(st.positionMillis)}</Text>
            <View style={s.seekBg}>
              <View style={[s.seekBuf, { width: `${(st.playableDurationMillis||0) / (st.durationMillis||1) * 100}%` }]} />
              <View style={[s.seekFill, { width: `${(st.positionMillis||0) / (st.durationMillis||1) * 100}%` }]} />
            </View>
            <Text style={s.timeTxt}>{formatDur(st.durationMillis)}</Text>
          </View>
        </View>
      )}
    </TouchableOpacity>
  );
}

// AUDIO
function AudioPlayer({ source, waitingForAuth, fileName, fileSize, setLoading, setError }: {
  source: MediaSource; waitingForAuth: boolean; fileName: string; fileSize: number;
  setLoading: (v: boolean) => void; setError: (m: string) => void;
}) {
  const soundRef = useRef(null);
  // Drawn once: random heights picked during render made the bars jump on every
  // progress tick (five times a second).
  const bars = useMemo(() => Array.from({ length: 40 }, () => 8 + Math.random() * 28), []);
  const [ast, setAst] = useState<PlaybackState>({});
  useEffect(() => {
    // Same reason as VideoPlayer: never create the sound without the token.
    if (waitingForAuth) return;
    let dead = false;
    (async () => {
      try {
        await Audio.setAudioModeAsync({ playsInSilentModeIOS: true });
        const { sound } = await Audio.Sound.createAsync(source, { shouldPlay: false, progressUpdateIntervalMillis: 200 }, (st) => { if (st.isLoaded) setAst(st); });
        // The screen can close while createAsync is in flight; without this the
        // sound is created after unmount and never unloaded — it keeps playing
        // with no controls left to stop it.
        if (dead) { sound.unloadAsync().catch(() => {}); return; }
        soundRef.current = sound;
      } catch {
        // Unhandled, this left the screen's spinner up for good.
        if (!dead) setError('Failed to load audio');
      }
      if (!dead) setLoading(false);
    })();
    return () => { dead = true; soundRef.current?.unloadAsync().catch(() => {}); soundRef.current = null; };
  }, [source, waitingForAuth, setLoading, setError]);
  const prog = (ast.positionMillis||0) / (ast.durationMillis||1);
  return (
    <View style={s.audioWrap}>
      <View style={s.audioCard}>
        <Ionicons name="musical-notes" size={48} color="#1F2937" />
        <Text style={s.audioName}>{fileName}</Text>
        <Text style={s.audioMeta}>{formatSize(fileSize)}{ast.durationMillis ? ' | ' + formatDur(ast.durationMillis) : ''}</Text>
        <View style={s.waveform}>{bars.map((h,i) => <View key={i} style={[s.waveBar,{height:h,backgroundColor:i/40<prog?C.accent:'#D1D5DB'}]}/>)}</View>
        <View style={s.audioTimeRow}><Text style={s.audioTime}>{formatDur(ast.positionMillis)}</Text><Text style={s.audioTime}>{formatDur(ast.durationMillis)}</Text></View>
        <View style={s.audioCtrlRow}>
          <TouchableOpacity onPress={async()=>{if(!soundRef.current)return;const p=Math.max(0,prog-0.1);await soundRef.current.setPositionAsync(p*(ast.durationMillis||0));}} accessibilityLabel="Back ten per cent"><Ionicons name="play-back" size={26} color="#1F2937" /></TouchableOpacity>
          <TouchableOpacity style={s.audioPlayBtn} onPress={async()=>{
            const snd = soundRef.current; if (!snd) return;
            if (ast.isPlaying) { await snd.pauseAsync(); return; }
            // At the end, Play starts it again instead of doing nothing.
            if (ast.durationMillis && (ast.positionMillis || 0) >= ast.durationMillis) await snd.setPositionAsync(0);
            await snd.playAsync();
          }} accessibilityLabel="Play or pause audio">
            <Ionicons name={ast.isPlaying?'pause':'play'} size={30} color="#000" />
          </TouchableOpacity>
          <TouchableOpacity onPress={async()=>{if(!soundRef.current)return;const p=Math.min(1,prog+0.1);await soundRef.current.setPositionAsync(p*(ast.durationMillis||0));}} accessibilityLabel="Forward ten per cent"><Ionicons name="play-forward" size={26} color="#1F2937" /></TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

// CODE/TEXT
function CodeViewer({ fileUri, fileName, setLoading, setError }: {
  fileUri: string; fileName: string; setLoading: (v: boolean) => void; setError: (m: string) => void;
}) {
  const router = useRouter();
  const [content, setContent] = useState('');
  useEffect(() => {
    let cancel = false;
    (async () => {
      try {
        let text: string;
        if (fileUri.startsWith('http')) {
          // The download is only a way to read the text; it is not kept. An
          // error page (expired link, no access) is not shown as the file.
          const lp = FileSystem.cacheDirectory + 'vv_prev_' + Date.now();
          try {
            const token = await getAccessToken();
            const res = await FileSystem.downloadAsync(fileUri, lp, token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
            if (res.status >= 400) throw new Error('download failed (' + res.status + ')');
            text = await FileSystem.readAsStringAsync(lp);
          } finally { FileSystem.deleteAsync(lp, { idempotent: true }).catch(() => {}); }
        } else text = await FileSystem.readAsStringAsync(fileUri);
        if (!cancel) setContent(text);
      } catch (e) { if (!cancel) setError(friendlyError(e, 'Could not open this file.')); }
      if (!cancel) setLoading(false);
    })();
    return () => { cancel = true; };
  }, [fileUri, setLoading, setError]);
  const lines = content.split('\n');
  return (
    // One dark code palette throughout: the page was white with pale grey code
    // on it, under a dark header whose title was dark too.
    <ScrollView style={{flex:1,backgroundColor:'#0D1117'}}>
      <View style={{padding:12,backgroundColor:'#161B22',borderBottomWidth:1,borderBottomColor:'#21262D'}}>
        <Text style={{color:'#E6EDF3',fontSize:14,fontWeight:800}}>{fileName}</Text>
        <Text style={{color:'#8B949E',fontSize:11,marginTop:4}}>{lines.length} lines | {formatSize(content.length)}</Text>
        <TouchableOpacity style={{marginTop:10,backgroundColor:'#4A9FFF22',borderRadius:10,paddingVertical:10,flexDirection:'row',gap:6,justifyContent:'center',alignItems:'center',borderWidth:1,borderColor:'#4A9FFF44'}}
          onPress={()=>router.push({pathname:'/file-preview',params:{uri:fileUri,filename:fileName,mediaUrl:fileUri}})}>
          <Ionicons name="code-slash-outline" size={14} color="#4A9FFF" />
          <Text style={{color:'#4A9FFF',fontSize:12,fontWeight:'700'}}>Open with Syntax Highlighting</Text>
        </TouchableOpacity>
      </View>
      {lines.slice(0,500).map((l,i)=><View key={i} style={{flexDirection:'row',minHeight:22}}><Text style={{color:'#6E7681',fontSize:12,fontFamily:'monospace',width:40,textAlign:'right',paddingRight:12,paddingTop:2}}>{i+1}</Text><Text style={{color:'#C9D1D9',fontSize:12,fontFamily:'monospace',flex:1,paddingTop:2}}>{l}</Text></View>)}
      {lines.length>500&&<Text style={{color:'#6E7681',fontSize:12,textAlign:'center',padding:20}}>...{lines.length-500} more lines</Text>}
      <View style={{height:100}}/>
    </ScrollView>
  );
}

// PDF / UNKNOWN
// A zip is browsable, not just downloadable: app/archive-viewer lists its
// contents and extracts a single entry on tap, so reading one file out of an
// archive does not mean unpacking all of it onto the device.
type CardProps = { fileUri: string; fileName: string; fileSize: number; mime?: string; setLoading: (v: boolean) => void; onSave: () => void };
function ArchiveCard({ fileUri, fileName, fileSize, setLoading, onSave }: CardProps) {
  const router = useRouter();
  useEffect(()=>{setLoading(false);},[setLoading]);
  return (<View style={s.audioWrap}><View style={s.audioCard}><Ionicons name="file-tray-full-outline" size={48} color="#1F2937" /><Text style={s.audioName}>{fileName}</Text><Text style={s.audioMeta}>{formatSize(fileSize)}</Text>
    <TouchableOpacity style={{marginTop:20,backgroundColor:C.accent,borderRadius:14,flexDirection:'row',gap:8,alignItems:'center',paddingVertical:14,paddingHorizontal:32}}
      onPress={()=>router.push({pathname:'/archive-viewer',params:{uri:fileUri,filename:fileName}} as any)}>
      <Ionicons name="folder-open-outline" size={16} color="#000" /><Text style={{color:'#000',fontSize:14,fontWeight:'800'}}>Browse contents</Text>
    </TouchableOpacity>
    <TouchableOpacity style={{marginTop:12,borderRadius:14,borderWidth:1,borderColor:'#4A9FFF55',paddingVertical:12,paddingHorizontal:28}} onPress={onSave}>
      <Text style={{color:'#4A9FFF',fontSize:13,fontWeight:'700'}}>Save to device</Text>
    </TouchableOpacity>
  </View></View>);
}

function GenericViewer({ fileUri, fileName, fileSize, mime, setLoading, onSave }: CardProps) {
  const router = useRouter();
  useEffect(()=>{setLoading(false);},[setLoading]);
  return (<View style={s.audioWrap}><View style={s.audioCard}><Ionicons name="document-outline" size={48} color="#1F2937" /><Text style={s.audioName}>{fileName}</Text><Text style={s.audioMeta}>{formatSize(fileSize)}</Text>
    <TouchableOpacity style={{marginTop:20,backgroundColor:C.accent,borderRadius:14,flexDirection:'row',gap:8,alignItems:'center',paddingVertical:14,paddingHorizontal:32}} onPress={onSave}><Ionicons name="download-outline" size={16} color="#000" /><Text style={{color:'#000',fontSize:14,fontWeight:'800'}}>Download & Open</Text></TouchableOpacity>
    {/* The universal viewer (app/file-viewer.tsx) was unreachable — registered
        as a route but never navigated to. It shows file metadata and hands
        documents to the device's own PDF/Office app WITHOUT saving a copy to
        shared storage, which "Download & Open" above does do. */}
    <TouchableOpacity
      style={{marginTop:12,borderRadius:14,borderWidth:1,borderColor:'#4A9FFF55',flexDirection:'row',gap:8,alignItems:'center',paddingVertical:12,paddingHorizontal:28}}
      onPress={()=>router.push({pathname:'/file-viewer',params:{uri:fileUri,filename:fileName,mimeType:mime||''}})}
      activeOpacity={0.8}
    >
      <Ionicons name="eye-outline" size={16} color="#4A9FFF" />
      <Text style={{color:'#4A9FFF',fontSize:13,fontWeight:'700'}}>Open without saving</Text>
    </TouchableOpacity>
  </View></View>);
}

function MediaViewerScreen() {
  // Reactive size. The module-level Dimensions.get above is captured ONCE at
  // import and never updates, so it froze the layout at the size the app
  // launched with. Shadowing it here makes every use in this component follow
  // rotation; StyleSheet.create keeps the initial value, which is fine for
  // static rules.
  const {width: SW, height: SH} = useWindowDimensions();

  const router = useRouter();
  const { uri, mediaUrl, attachmentId, needsAuth, save, isMine, mime, filename, msgType, viewOnce, chatId, encrypted, msgId } = useLocalSearchParams();
  const isViewOnce = viewOnce === '1';
  const initialUri = (mediaUrl || uri || '') + '';
  // The attachment to burn once it has been seen. For encrypted media the bubble
  // hands over its already-decrypted file (media_<id>, or dec_<id> from an older
  // build) and NO id, which left the server copy un-burned and the plaintext on
  // this device for good — so the id is read back from that name.
  const voId = isViewOnce ? String(attachmentId || (/(?:^|\/)(?:media|dec)_([^/.?#]+)$/.exec(initialUri) || [])[1] || '') : '';

  // ── VaultView watermark identity ─────────────────────────
  // The overlay carries the VIEWER's identity, not the sender's — that is what
  // makes a second-phone photo self-incriminating. Loaded from the local
  // session so it works offline.
  const [me, setMe] = useState<{ name?: string; phone?: string } | null>(null);
  useEffect(() => {
    if (!isViewOnce) return;
    getCurrentUserAsync()
      .then((u: any) => setMe({ name: u?.name || u?.email, phone: u?.phone || u?.phoneNumber }))
      .catch(() => {});
  }, [isViewOnce]);

  // Screenshot while protected media is open → tell the sender. On Android
  // FLAG_SECURE means this rarely fires (the capture is black); on iOS it is the
  // whole defence.
  useEffect(() => {
    if (!isViewOnce || !chatId) return;
    const stop = onScreenshot(() => {
      reportScreenshotCaptured(String(chatId)).catch(() => {});
    });
    return stop;
  }, [isViewOnce, chatId]);
  const viewedRef = useRef(false);
  // Every plaintext file a view-once open can leave behind: the decrypted copy
  // the bubble made, this viewer's own download, and the half-written stages of
  // both. The server burns the attachment on first view, so these are the ONLY
  // remaining copies — none may outlive the screen. Paths are added BEFORE
  // anything is written, so a failed or abandoned load is covered too.
  // lib/mediaCacheGC.purgeEphemeralMedia() is the crash-recovery path.
  const ephemeral = useRef<Set<string>>(new Set()).current;
  // The sweep in flight, so a retry never starts writing a file that an earlier
  // sweep is still about to delete.
  const dropping = useRef<Promise<unknown>>(Promise.resolve());
  const dropEphemeral = useRef(() => {
    dropping.current = Promise.all([...ephemeral].map((p) => FileSystem.deleteAsync(p, { idempotent: true }).catch(() => {})));
  }).current;
  useEffect(() => () => {
    dropEphemeral();
    // Seen, so nothing on this device may still hold it: sweep the media folders
    // for any other copy (and the thumbnail) as well.
    if (viewedRef.current && voId) purgeLocalCopies(voId).catch(() => {});
  }, [dropEphemeral, voId]);
  // Mark the server "viewed" only AFTER the media has loaded — never before, or
  // the POST /viewed flips viewed_at while the GET is still in flight and the GET
  // 410s. View-once is also downloaded to cache (below), never persisted.
  const markViewedAfterLoad = () => {
    if (!isViewOnce || viewedRef.current) return;
    viewedRef.current = true;
    // The chat's own "viewed" record, for a caller that passes the message id and
    // leaves the marking to the moment the media was really shown.
    if (msgId) markViewedOnce(String(msgId)).catch(() => {});
    if (!voId) return;
    // The server copy is only burned by this call, so one dropped request must
    // not leave it downloadable. Deliberately not tied to the screen: closing the
    // viewer straight after looking is the normal case.
    const burn = (left: number) => {
      markAttachmentViewed(voId).catch(() => { if (left > 0) setTimeout(() => burn(left - 1), 4000); });
    };
    burn(3);
  };
  const fileName = (filename || 'file') + '';
  // For our own /uploads images we attach the Bearer header so Fresco serves the
  // already-cached image instantly (no re-download).
  const [authHeaders, setAuthHeaders] = useState<{ Authorization: string } | undefined>(undefined);
  useEffect(() => {
    if (needsAuth) getAccessToken().then(t => { if (t) setAuthHeaders({ Authorization: `Bearer ${t}` }); });
  }, [needsAuth]);

  const fileType = msgType === 'image' ? 'image' : msgType === 'video' ? 'video' : msgType === 'audio' ? 'audio' : getFileType(fileName);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Nothing a retry could fetch: the server no longer has it.
  const [final, setFinal] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [fileSize, setFileSize] = useState(0);
  // When opened by attachmentId (the common path from a chat bubble) we resolve
  // a local file here — so the bubble navigates INSTANTLY and we show a spinner,
  // instead of the bubble awaiting a download (which made taps feel unreliable
  // and stacked multiple viewers).
  const [fileUri, setFileUri] = useState<string>(isViewOnce ? '' : initialUri);

  // ONE source rule for every player.
  //
  // saveToDevice sends the bearer token and so did the Image — but Video and
  // Audio were built with a bare { uri }, so authenticated media DOWNLOADED
  // fine and refused to PLAY. The server answers 401, expo-av reports a generic
  // load failure, and it looks like a broken player rather than a missing
  // header. Images kept working, which is exactly what makes this read as "the
  // video player is broken" rather than "the request was unauthenticated".
  const remoteNeedsAuth = !!needsAuth && /^https?:\/\//i.test(fileUri);
  // Memoised: AudioPlayer loads when this object changes.
  const source = useMemo<MediaSource>(
    () => (remoteNeedsAuth && authHeaders ? { uri: fileUri, headers: authHeaders } : { uri: fileUri }),
    [remoteNeedsAuth, authHeaders, fileUri],
  );

  // Mounting a player before the token resolves is the same 401 with extra
  // steps: getAccessToken is async, expo-av loads a source once and does NOT
  // retry, so a player that loses that race stays broken until the screen is
  // reopened — intermittently, which is the worst way to hit it.
  const waitingForAuth = remoteNeedsAuth && !authHeaders;

  // View-once: get exactly one readable copy into an EPHEMERAL cache file (vo_*,
  // never the browsable media folder) and return it.
  const resolveViewOnce = async (): Promise<string> => {
    const cache = FileSystem.cacheDirectory || '';
    const ext = extOf(fileName) || (msgType === 'video' ? 'mp4' : 'jpg');
    await dropping.current;
    if (initialUri && (!voId || (await FileSystem.getInfoAsync(initialUri).catch(() => null))?.exists)) {
      if (!voId) return initialUri;
      // The bubble's decrypted copy sits in the persistent media folder, which
      // nothing empties. Take it over under the ephemeral prefix.
      const dest = cache + 'vo_' + voId + '.' + ext;
      ephemeral.add(initialUri); ephemeral.add(dest);
      try {
        await FileSystem.deleteAsync(dest, { idempotent: true });
        await FileSystem.moveAsync({ from: initialUri, to: dest });
        return dest;
      } catch { return initialUri; }   // shown from where it is; still removed on close
    }
    const dest = cache + 'vo_' + voId + '.' + ext;
    const ct = cache + 'vo_' + voId + '.ct';
    ephemeral.add(dest); ephemeral.add(ct);
    const token = await getAccessToken();
    // Encrypted media the bubble had not finished decrypting arrives here by id:
    // the bytes on the server are ciphertext, so decrypt them — showing them
    // as-is failed, and the one allowed view was already spent.
    const mk = await getMediaKey(voId).catch(() => null);
    // The GET runs while viewed_at is still NULL, so it serves; viewed_at is
    // flipped only after onLoad (markViewedAfterLoad).
    const res = await FileSystem.downloadAsync(attachmentUrl(voId), mk ? ct : dest, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    if (res.status >= 400) throw Object.assign(new Error('view-once GET ' + res.status), { gone: res.status === 410 || res.status === 404 });
    if (mk) {
      try {
        if (!(await decryptMediaFile(ct, dest, mk))) {
          // No native cipher (Expo Go): whole file through memory.
          const ctB64 = await FileSystem.readAsStringAsync(ct, { encoding: 'base64' });
          await FileSystem.writeAsStringAsync(dest, decryptMediaB64(ctB64, mk), { encoding: 'base64' });
        }
      } finally { await FileSystem.deleteAsync(ct, { idempotent: true }).catch(() => {}); }
    }
    return dest;
  };

  useEffect(() => {
    if (!isViewOnce && (fileUri || !attachmentId)) return;
    if (isViewOnce && !initialUri && !voId) return;   // the "Nothing to show" screen below
    let cancel = false;
    const onErr = () => { if (!cancel) { setError('Failed to load media'); setLoading(false); } };
    if (isViewOnce) {
      (async () => {
        try {
          const u = await resolveViewOnce();
          // Closed while it was loading: the unmount sweep ran before this file
          // was complete, so sweep again.
          if (cancel) { dropEphemeral(); return; }
          setFileUri(u);
          // The viewer shows its own progress from here; this spinner would sit
          // on top of the "recording detected" notice, which renders no media
          // and so never clears it.
          setLoading(false);
        } catch (e: any) {
          dropEphemeral();   // nothing half-written is left behind
          if (e?.gone && !cancel) { setFinal(true); setError('This media is no longer available.'); setLoading(false); }
          else onErr();
        }
      })();
      return () => { cancel = true; };
    }
    // KIND MUST MATCH THE FILE, not just "video or not".
    //
    // Every non-video attachment was fetched as kind:'image'. The Shelf opens
    // documents through this screen, so a PDF was stored as
    // "VaultChat Images/IMG-<id>.pdf" — and, worse, the sender's own Sent/
    // lookup in getMedia is keyed on the same path, so a file the sender
    // already had on disk missed and was DOWNLOADED BACK from the server.
    //
    // `encrypted` is passed for the same reason it exists: without it getMedia
    // cannot tell "plaintext" from "encrypted but this device has no key", and
    // the no-key branch writes raw CIPHERTEXT into a file named .pdf (audit
    // F-8). With it, callers get MediaKeyMissingError and can say so.
    getMedia(String(attachmentId), {
      kind: msgType === 'video' ? 'video'
          : msgType === 'audio' ? 'audio'
          : msgType === 'image' ? 'image'
          : fileType === 'image' ? 'image'
          : fileType === 'video' ? 'video'
          : fileType === 'audio' ? 'audio'
          : 'file',
      isMine: isMine === '1',
      mime: mime ? String(mime) : undefined,
      filename: filename ? String(filename) : undefined,
      encrypted: encrypted === '1',
    })
      .then(u => { if (!cancel) setFileUri(u); })
      .catch(onErr);
    return () => { cancel = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- resolved once per opened attachment (and per retry)
  }, [attachmentId, attempt]);

  // "Try again" after a failure. A view-once that has not been on screen yet is
  // fetched afresh: its view is only spent in markViewedAfterLoad, so the server
  // still serves it. A file already here is simply shown again — clearing the
  // error remounts the viewer on it.
  const retry = () => {
    if (final) return;
    setError('');
    setLoading(true);
    if (isViewOnce && !viewedRef.current) { setFileUri(''); setAttempt((a) => a + 1); }
    else if (!fileUri) setAttempt((a) => a + 1);
  };

  useEffect(() => {
    if (fileUri.startsWith('http')) fetch(fileUri, { method: 'HEAD' }).then(r => setFileSize(parseInt(r.headers.get('content-length') || '0'))).catch(() => {});
  }, [fileUri]);

  // Documents READ here, they do not sit behind a download button.
  //
  // A PDF opened from the Shelf landed on GenericViewer, whose primary action is
  // "Download & Open" — it saves a copy to shared storage and hands the file to
  // another app. The in-app renderer (components/PdfView, pdf.js) was reachable
  // only through the secondary "Open without saving" link, so the default path
  // for reading a document was OUT of crazzychat. file-viewer is the screen that
  // renders PDF pages, Word/Excel/PowerPoint structure and text, so send the
  // resolved local file straight there, exactly as video already redirects.
  const docRoute = viewerRouteFor(fileName, mime ? String(mime) : undefined);
  useEffect(() => {
    if (!fileUri || docRoute !== '/file-viewer') return;
    router.replace({
      pathname: '/file-viewer',
      params: { uri: fileUri, filename: fileName, mimeType: (mime || '') + '' },
    } as any);
  }, [fileUri, docRoute, fileName, mime, router]);

  // Share the FILE, not a string.
  //
  // This used to be React Native's Share.share({ url: fileUri }). Two problems,
  // and together they are the reported crash:
  //   * `url` is iOS-only. On Android it is ignored, so the sheet offered the
  //     filename as text and never the media.
  //   * fileUri is a file:// path (media is decrypted to disk before viewing),
  //     and handing a file:// URI to another app trips Android's StrictMode
  //     FileUriExposedException. Other apps must receive a content:// URI from
  //     a FileProvider.
  //
  // expo-sharing does the FileProvider work, and it is what saveToDevice below
  // and every path in file-viewer.tsx already use — this button was the one
  // place still on the old API.
  //
  // The gallery refuses a file whose type it cannot tell, and an app receiving
  // one cannot open it — and decrypted media is stored as a bare media_<id>, so
  // both hand over a copy named for its type.
  const exportCopy = async (): Promise<string> => {
    const m = (mime || '') + '';
    const ext = extOf(fileName) || extOf(fileUri)
      || (m === 'audio/mpeg' ? 'mp3' : (/^(?:image|video|audio)\/(png|gif|webp|webm|ogg|wav|aac)$/.exec(m) || [])[1])
      || (fileType === 'video' ? 'mp4' : fileType === 'audio' ? 'm4a' : fileType === 'image' ? 'jpg' : 'bin');
    // downloadAsync ONLY accepts http(s). fileUri is already a local path for
    // encrypted media (decrypted to disk) and for anything opened from the
    // Shelf, and passing that in throws:
    //   IllegalArgumentException: Expected URL scheme 'http' or 'https' but was 'file'
    // which surfaced as a bare red "Error" dialog on tapping Save/Download.
    if (/^https?:\/\//i.test(fileUri)) {
      const localPath = FileSystem.cacheDirectory + 'vv_' + Date.now() + '.' + ext;
      const token = await getAccessToken();
      const res = await FileSystem.downloadAsync(fileUri, localPath,
        token ? { headers: { Authorization: `Bearer ${token}` } } : undefined);
      if (res.status >= 400) throw new Error(`Download failed (${res.status})`);
      return localPath;
    }
    if (extOf(fileUri)) return fileUri;
    return copyToCache(fileUri, extOf(fileName) ? fileName : `${fileName}-${Date.now()}.${ext}`, attachmentId ? String(attachmentId) : undefined);
  };

  const shareFile = async () => {
    try {
      if (!fileUri || isViewOnce) return;
      if (!(await Sharing.isAvailableAsync())) { Alert.alert('Sharing unavailable', 'No app on this device can receive this file.'); return; }
      await Sharing.shareAsync(await exportCopy(), {
        mimeType: mime ? String(mime) : undefined,
        dialogTitle: fileName,
      });
    } catch (e: any) {
      Alert.alert('Could not share', friendlyError(e, 'Try again'));
    }
  };

  const saveToDevice = async () => {
    try {
      if (!fileUri || isViewOnce) return;
      if (['image','video'].includes(fileType)) {
        const { status, canAskAgain } = await MediaLibrary.requestPermissionsAsync();
        // No else here meant a refused Save was indistinguishable from a saved
        // one: nothing happened and nothing was said (2026-09-17).
        if (status !== 'granted') { permissionDenied('Photo access needed', 'Allow photo access to save this to your gallery.', canAskAgain); return; }
        const localPath = await exportCopy();
        await MediaLibrary.saveToLibraryAsync(localPath);
        // The gallery has its own copy now; do not leave a second one behind.
        if (localPath !== fileUri) FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
        Alert.alert('Saved!', fileName + ' saved to gallery');
      } else if (await Sharing.isAvailableAsync()) { await Sharing.shareAsync(await exportCopy()); }
    } catch (e) { Alert.alert('Error', friendlyError(e, 'Could not save this file.')); }
  };

  // NO SOURCE = NOTHING TO VIEW, AND THE USER MUST NOT BE STRANDED.
  //
  // Reached by a bare deep link (vaultchat://media-viewer), a notification whose
  // attachment was revoked, or a view-once item already burned. Without this the
  // screen drew a black container with no header and no text at all — a blank
  // wall with no way out. After the hooks, so hook order is unchanged.
  if (!uri && !mediaUrl && !attachmentId) {
    return (
      <>
        <Stack.Screen options={{
          headerShown: true, title: 'Media unavailable',
          headerStyle: { backgroundColor: '#000' }, headerTintColor: '#fff',
        }} />
        <View style={[s.container, { alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 }]}>
          <Ionicons name="image-outline" size={44} color="#8A94A6" />
          <Text style={{ color: '#fff', fontSize: 17, fontWeight: '700', textAlign: 'center' }}>
            Nothing to show
          </Text>
          <Text style={{ color: '#8A94A6', fontSize: 14, textAlign: 'center' }}>
            This link carried no media, or the file is no longer available.
          </Text>
          <TouchableOpacity
            onPress={() => (router.canGoBack() ? router.back() : router.replace('/(tabs)/chats' as any))}
            accessibilityRole="button"
            accessibilityLabel="Go back"
            style={{ marginTop: 8, paddingHorizontal: 20, paddingVertical: 12, borderRadius: 24, backgroundColor: '#1D4ED8' }}
          >
            <Text style={{ color: '#fff', fontWeight: '700' }}>Go back</Text>
          </TouchableOpacity>
        </View>
      </>
    );
  }

  const imageEl = <ImageViewer source={source} setLoading={setLoading} setError={setError} onViewed={markViewedAfterLoad} />;
  const videoEl = <VideoPlayer source={source} waitingForAuth={waitingForAuth} setLoading={setLoading} setError={setError} onViewed={markViewedAfterLoad} />;
  const card = { fileUri, fileName, fileSize, mime: (mime || '') + '', setLoading, onSave: saveToDevice };

  return (
    <>
      <Stack.Screen options={{ headerShown: true, title: fileName, headerStyle: { backgroundColor: '#000' }, headerTintColor: '#fff',
        // Share/Save are hidden for view-once media. Offering "Download" on a
        // photo the sender was promised is one-view-only would hand the
        // recipient a permanent copy through the app's own UI — the protection
        // has to hold in the viewer, not only on the server.
        headerRight: () => isViewOnce ? null : <View style={{flexDirection:'row',gap:20,marginRight:8}}>
          <TouchableOpacity onPress={shareFile} hitSlop={8} accessibilityLabel="Share"><Ionicons name="share-social-outline" size={22} color="#fff" /></TouchableOpacity>
          <TouchableOpacity onPress={saveToDevice} hitSlop={8} accessibilityLabel="Save to device"><Ionicons name="download-outline" size={22} color="#fff" /></TouchableOpacity>
        </View>,
      }} />
      <View style={s.container}>
        <StatusBar barStyle="light-content" backgroundColor="#000" />
        {loading && !error && <ActivityIndicator color={C.accent} style={s.center} />}
        {error ? (
          <View style={[s.full, { padding: 24, gap: 14 }]}>
            <Text style={{color:'#FF3C6E',textAlign:'center'}}>{error}</Text>
            {!final && (
              <TouchableOpacity onPress={retry} accessibilityRole="button" hitSlop={8}
                style={{borderRadius:14,borderWidth:1,borderColor:'#4A9FFF55',paddingVertical:12,paddingHorizontal:28}}>
                <Text style={{color:'#4A9FFF',fontSize:13,fontWeight:'700'}}>Try again</Text>
              </TouchableOpacity>
            )}
          </View>
        ) : !fileUri ? (
          <ActivityIndicator color={C.accent} style={s.center} size="large" />
        ) : (
          // Protected media renders inside the VaultView guard: watermarked, and
          // refused outright while a recording/mirror is active. Everything else
          // renders exactly as before.
          isViewOnce && (fileType === 'image' || fileType === 'video') ? (
            <ProtectedMediaView
              watermarkName={me?.name}
              watermarkPhone={me?.phone}
              onBlocked={() => { if (chatId) reportScreenshotCaptured(String(chatId)).catch(() => {}); }}
            >
              {fileType === 'image' ? imageEl : videoEl}
            </ProtectedMediaView>
          ) : (
            <>
              {fileType === 'image' && imageEl}
              {fileType === 'video' && videoEl}
              {fileType === 'audio' && <AudioPlayer source={source} waitingForAuth={waitingForAuth} fileName={fileName} fileSize={fileSize} setLoading={setLoading} setError={setError} />}
              {fileType === 'code' && <CodeViewer fileUri={fileUri} fileName={fileName} setLoading={setLoading} setError={setError} />}
              {fileType === 'archive' && <ArchiveCard {...card} />}
              {(fileType === 'pdf' || fileType === 'unknown') && <GenericViewer {...card} />}
            </>
          )
        )}
      </View>
    </>
  );
}

const s = StyleSheet.create({
  container:{flex:1,backgroundColor:'#000'},
  full:{flex:1,justifyContent:'center',alignItems:'center'},
  center:{position:'absolute',top:'45%',alignSelf:'center',zIndex:10},
  fullImg:{width:'100%',height:'100%'},
  fullVid:{width:'100%',height:'100%'},
  bufOverlay:{position:'absolute',justifyContent:'center',alignItems:'center'},
  bufTxt:{color:'#6B7280',fontSize:12,marginTop:8},
  vidCtrl:{position:'absolute',bottom:0,left:0,right:0,backgroundColor:'#000000AA',padding:16,paddingBottom:30},
  playBtn:{alignSelf:'center',marginBottom:12},
  progRow:{flexDirection:'row',alignItems:'center',gap:8},
  timeTxt:{color:'#ccc',fontSize:11,width:40},
  seekBg:{flex:1,height:4,backgroundColor:'#D1D5DB',borderRadius:2,overflow:'hidden'},
  seekBuf:{position:'absolute',height:'100%',backgroundColor:'#6B7280',borderRadius:2},
  seekFill:{height:'100%',backgroundColor:C.accent,borderRadius:2},
  audioWrap:{flex:1,justifyContent:'center',padding:24},
  audioCard:{backgroundColor:'#F9FAFB',borderRadius:24,padding:32,alignItems:'center',borderWidth:1,borderColor:'#E5E7EB'},
  audioName:{color:'#1F2937',fontSize:16,fontWeight:800,marginTop:12,textAlign:'center'},
  audioMeta:{color:'#9CA3AF',fontSize:12,marginTop:4},
  waveform:{
    // layout-exempt: draws fixed-width bars, no text — height is the drawing.
    flexDirection:'row',alignItems:'center',gap:2,marginTop:24,height:40,
  },
  waveBar:{width:3,borderRadius:2},
  audioTimeRow:{flexDirection:'row',justifyContent:'space-between',width:'100%',marginTop:8},
  audioTime:{color:'#9CA3AF',fontSize:11},
  audioCtrlRow:{flexDirection:'row',alignItems:'center',gap:24,marginTop:20},
  audioPlayBtn:{width:64,height:64,borderRadius:32,backgroundColor:C.accent,justifyContent:'center',alignItems:'center'},
});

// A render fault in a viewer used to take the WHOLE app down: these screens
// render untrusted, arbitrary media (a truncated video, a malformed PDF, an
// office file with a codec this device lacks) and none of them were wrapped.
// The boundary turns that crash into a dismissable screen with the chat intact.
export default function MediaViewerScreenBoundary() {
  return (
    <ErrorBoundary screen="MediaViewerScreen" fallbackTitle="Media Viewer Error" fallbackMessage="This photo or video could not be displayed.">
      <MediaViewerScreen />
    </ErrorBoundary>
  );
}
