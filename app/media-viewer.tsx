// app/media-viewer.tsx — Universal In-App Media Viewer
// Images: zoom, pan | Videos: stream while loading | Audio: built-in player | Code: inline preview

import { BRAND_ACCENT } from '../constants/theme';
import { Ionicons } from '@expo/vector-icons';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, StatusBar,
  ActivityIndicator, ScrollView, Animated,
  PanResponder, Alert, Platform,
} from 'react-native';
import { useLocalSearchParams, Stack, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Video, Audio, ResizeMode, type AVPlaybackStatusSuccess } from 'expo-av';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as MediaLibrary from 'expo-media-library';
import { getMedia, copyToCache } from '../lib/mediaStore';
import { getMediaKey } from '../lib/mediaKeyStore';
import { decryptMediaFile, decryptMediaB64 } from '../lib/mediaCrypto';
import { friendlyError } from '../lib/friendlyError';
import { getAccessToken } from '../lib/api';
import { attachmentUrl, markAttachmentViewed, reportScreenshotCaptured } from '../lib/chatService';
import { markViewedOnce } from '../lib/viewOnceStore';
import { getCurrentUserAsync } from './(constants)/authService';
import ProtectedMediaView from '../components/ProtectedMediaView';
import { onScreenshot } from '../lib/screenGuard';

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
  return 'unknown';
};

const formatSize = (b) => { if (!b) return ''; if (b<1024) return b+' B'; if (b<1048576) return (b/1024).toFixed(1)+' KB'; return (b/1048576).toFixed(1)+' MB'; };
const formatDur = (ms) => { if (!ms) return '0:00'; const s=Math.floor(ms/1000); return Math.floor(s/60)+':'+(s%60<10?'0':'')+(s%60); };
// Extension of a file name or URI ('' when it has none).
const extOf = (p) => (/\.([A-Za-z0-9]{1,5})$/.exec((p || '').split(/[?#]/)[0]) || [])[1]?.toLowerCase() || '';
const isRemote = (u: string) => /^https?:\/\//i.test(u);
const baseName = (u: string) => (u.split(/[?#]/)[0].split('/').pop() || 'media').replace(/[^\w.-]/g, '_');

// iOS picks a decoder from the file extension and will not play a file that has
// none — and the decrypt cache writes plain `dec_<id>`. Hand the player a copy
// named for its type (an APFS clone, so the bytes are not duplicated) and remove
// it when the viewer closes. Android reads the container itself and needs none.
function useTypedCopy(fileUri: string, ext: string, enabled: boolean): string {
  const [typed, setTyped] = useState('');
  useEffect(() => {
    if (!enabled || !fileUri) return;
    let cancel = false;
    const dest = FileSystem.cacheDirectory + 'vv_' + baseName(fileUri) + '.' + ext;
    const drop = () => FileSystem.deleteAsync(dest, { idempotent: true }).catch(() => {});
    (async () => {
      try {
        await FileSystem.deleteAsync(dest, { idempotent: true });
        await FileSystem.copyAsync({ from: fileUri, to: dest });
        if (cancel) drop(); else setTyped(dest);
      } catch { if (!cancel) setTyped(fileUri); }   // let the player try the original
    })();
    return () => { cancel = true; drop(); };
  }, [fileUri, ext, enabled]);
  return enabled ? typed : fileUri;
}
const needsTypedCopy = (fileUri: string) => Platform.OS === 'ios' && !!fileUri && !isRemote(fileUri) && !extOf(fileUri);

// The viewers below sit at module level on purpose. Declared inside
// MediaViewerScreen they were a brand-new component type on every render, so
// any state change in the screen (the file size arriving, the auth header, the
// watermark identity) unmounted the player and restarted playback from zero.

// IMAGE
function ImageViewer({ fileUri, headers, setLoading, setError, onViewed }: {
  fileUri: string; headers?: { Authorization: string };
  setLoading: (v: boolean) => void; setError: (m: string) => void; onViewed: () => void;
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
      <Animated.Image source={headers ? { uri: fileUri, headers } : { uri: fileUri }} style={[s.fullImg, { transform: [{ scale }] }]} resizeMode="contain"
        onLoad={() => { setImgLoaded(true); setLoading(false); onViewed(); }} onError={() => { setError("This photo couldn't be displayed."); setLoading(false); }} />
    </View>
  );
}

// VIDEO — streams while loading
function VideoPlayer({ fileUri, ext, setLoading, setError, onViewed }: {
  fileUri: string; ext: string; setLoading: (v: boolean) => void; setError: (m: string) => void; onViewed: () => void;
}) {
  const insets = useSafeAreaInsets();
  const videoRef = useRef(null);
  const [st, setSt] = useState<PlaybackState>({});
  const [ctrl, setCtrl] = useState(true);
  const [shouldPlay, setShouldPlay] = useState(true);
  const playUri = useTypedCopy(fileUri, ext, needsTypedCopy(fileUri));
  // The screen's spinner covers the typed copy being made; after that the
  // player shows its own buffering state.
  useEffect(() => { if (playUri) setLoading(false); }, [playUri, setLoading]);
  if (!playUri) return null;
  return (
    <TouchableOpacity style={s.full} activeOpacity={1} onPress={() => setCtrl(!ctrl)}>
      <Video ref={videoRef} source={{ uri: playUri }} style={s.fullVid} resizeMode={ResizeMode.CONTAIN}
        shouldPlay={shouldPlay} isLooping={false} useNativeControls={false} progressUpdateIntervalMillis={250}
        // onViewed here as well as in onLoad: a video that is playing has been
        // seen, whichever callback the platform delivers first (it is idempotent).
        onPlaybackStatusUpdate={(status) => { if (!status.isLoaded) return; onViewed(); setSt(status); if (status.didJustFinish) setShouldPlay(false); }}
        onLoad={() => { setLoading(false); onViewed(); }} onError={() => { setError("This video couldn't be played."); setLoading(false); }} />
      {st.isBuffering && !st.isPlaying && <View style={s.bufOverlay}><ActivityIndicator color={C.accent} size="large" /><Text style={s.bufTxt}>Streaming...</Text></View>}
      {ctrl && (
        <View style={[s.vidCtrl, { paddingBottom: 16 + insets.bottom }]}>
          <TouchableOpacity style={s.playBtn} onPress={async () => {
            const v = videoRef.current; if (!v) return;
            try {
              if (st.isPlaying) { await v.pauseAsync(); setShouldPlay(false); }
              else {
                // Replay from the start if it had reached the end.
                if (st.didJustFinish || (st.durationMillis && st.positionMillis >= st.durationMillis)) { await v.setPositionAsync(0); }
                await v.playAsync(); setShouldPlay(true);
              }
            } catch { /* the player was torn down mid-tap */ }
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
function AudioPlayer({ fileUri, ext, fileName, fileSize, setLoading }: {
  fileUri: string; ext: string; fileName: string; fileSize: number; setLoading: (v: boolean) => void;
}) {
  const typed = needsTypedCopy(fileUri);
  const playUri = useTypedCopy(fileUri, ext, typed);
  // Drawn once: random heights picked during render made the bars jump on every
  // progress tick (five times a second).
  const bars = useMemo(() => Array.from({ length: 40 }, () => 8 + Math.random() * 28), []);
  const soundRef = useRef(null);
  const [ast, setAst] = useState<PlaybackState>({});
  // A failed load used to reject unhandled and leave the screen's spinner up
  // for good. `attempt` re-runs the load when the user taps "Try again".
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!playUri) return;   // the typed copy is still being made
    let cancel = false;
    setFailed(false);
    setLoading(true);
    (async () => {
      try {
        await Audio.setAudioModeAsync({ playsInSilentModeIOS: true });
        const { sound } = await Audio.Sound.createAsync({ uri: playUri }, { shouldPlay: false, progressUpdateIntervalMillis: 200 }, (st) => { if (st.isLoaded) setAst(st); });
        if (cancel) { sound.unloadAsync().catch(() => {}); return; }
        soundRef.current = sound;
      } catch { if (!cancel) setFailed(true); }
      if (!cancel) setLoading(false);
    })();
    return () => { cancel = true; soundRef.current?.unloadAsync().catch(() => {}); soundRef.current = null; };
  }, [playUri, attempt, setLoading]);
  const prog = (ast.positionMillis||0) / (ast.durationMillis||1);
  const seek = async (to: number) => { try { await soundRef.current?.setPositionAsync(to * (ast.durationMillis || 0)); } catch {} };
  const toggle = async () => {
    const snd = soundRef.current; if (!snd) return;
    try {
      if (ast.isPlaying) { await snd.pauseAsync(); return; }
      // At the end, Play starts it again instead of doing nothing.
      if (ast.durationMillis && (ast.positionMillis || 0) >= ast.durationMillis) await snd.setPositionAsync(0);
      await snd.playAsync();
    } catch {}
  };
  return (
    <View style={s.audioWrap}>
      <View style={s.audioCard}>
        <Ionicons name="musical-notes" size={48} color="#1F2937" />
        <Text style={s.audioName}>{fileName}</Text>
        <Text style={s.audioMeta}>{formatSize(fileSize)}{ast.durationMillis ? ' | ' + formatDur(ast.durationMillis) : ''}</Text>
        {failed ? (
          <>
            <Text style={s.audioErr}>Couldn&apos;t load this audio.</Text>
            <TouchableOpacity style={s.audioRetry} onPress={() => setAttempt(a => a + 1)}>
              <Text style={s.audioRetryTxt}>Try again</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <View style={s.waveform}>{bars.map((h,i) => <View key={i} style={[s.waveBar,{height:h,backgroundColor:i/40<prog?C.accent:'#D1D5DB'}]}/>)}</View>
            <View style={s.audioTimeRow}><Text style={s.audioTime}>{formatDur(ast.positionMillis)}</Text><Text style={s.audioTime}>{formatDur(ast.durationMillis)}</Text></View>
            <View style={s.audioCtrlRow}>
              <TouchableOpacity onPress={() => seek(Math.max(0, prog - 0.1))} hitSlop={8}><Ionicons name="play-back" size={26} color="#1F2937" /></TouchableOpacity>
              <TouchableOpacity style={s.audioPlayBtn} onPress={toggle}>
                <Ionicons name={ast.isPlaying?'pause':'play'} size={30} color="#000" />
              </TouchableOpacity>
              <TouchableOpacity onPress={() => seek(Math.min(1, prog + 0.1))} hitSlop={8}><Ionicons name="play-forward" size={26} color="#1F2937" /></TouchableOpacity>
            </View>
          </>
        )}
      </View>
    </View>
  );
}

// CODE/TEXT
function CodeViewer({ fileUri, fileName, setLoading, allowExport, headers }: {
  fileUri: string; fileName: string; setLoading: (v: boolean) => void; allowExport: boolean;
  headers?: Record<string, string>;
}) {
  const router = useRouter();
  const [content, setContent] = useState('');
  // A failed load is shown as a message, not as the file's text: it used to be
  // put in `content`, where it read (and counted) as a one-line file.
  const [failed, setFailed] = useState('');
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
            const res = await FileSystem.downloadAsync(fileUri, lp, headers ? { headers } : {});
            if (res.status >= 400) throw new Error('download failed (' + res.status + ')');
            text = await FileSystem.readAsStringAsync(lp);
          } finally { FileSystem.deleteAsync(lp, { idempotent: true }).catch(() => {}); }
        } else text = await FileSystem.readAsStringAsync(fileUri);
        if (!cancel) { setContent(text); setFailed(''); }
      } catch (e) { if (!cancel) setFailed(friendlyError(e, "Couldn't open this file.")); }
      if (!cancel) setLoading(false);
    })();
    return () => { cancel = true; };
  // Keyed on the token, not the headers object (a new one every render). The
  // token arrives a moment after the screen opens; the fetch is repeated then.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fileUri, setLoading, headers?.Authorization]);
  const lines = content.split('\n');
  if (failed) {
    return (
      <View style={{flex:1,backgroundColor:'#0D1117',justifyContent:'center',alignItems:'center',padding:32}}>
        <Ionicons name="document-text-outline" size={40} color="#6E7681" />
        <Text style={{color:'#E6EDF3',fontSize:15,fontWeight:'700',marginTop:12,textAlign:'center'}}>{fileName}</Text>
        <Text style={{color:'#8B949E',fontSize:13,marginTop:8,textAlign:'center'}}>{failed}</Text>
      </View>
    );
  }
  return (
    // One dark code palette throughout: the page was white with pale grey code
    // on it, under a dark header whose title was dark too.
    <ScrollView style={{flex:1,backgroundColor:'#0D1117'}}>
      <View style={{padding:12,backgroundColor:'#161B22',borderBottomWidth:1,borderBottomColor:'#21262D'}}>
        <Text style={{color:'#E6EDF3',fontSize:14,fontWeight:800}}>{fileName}</Text>
        <Text style={{color:'#8B949E',fontSize:11,marginTop:4}}>{lines.length} lines | {formatSize(content.length)}</Text>
        {allowExport && (
          <TouchableOpacity style={{marginTop:10,backgroundColor:'#4A9FFF22',borderRadius:10,paddingVertical:10,flexDirection:'row',gap:6,justifyContent:'center',alignItems:'center',borderWidth:1,borderColor:'#4A9FFF44'}}
            onPress={()=>router.push({pathname:'/file-preview',params:{uri:fileUri,filename:fileName,mediaUrl:fileUri}})}>
            <Ionicons name="code-slash-outline" size={14} color="#4A9FFF" />
            <Text style={{color:'#4A9FFF',fontSize:12,fontWeight:'700'}}>Open with Syntax Highlighting</Text>
          </TouchableOpacity>
        )}
      </View>
      {lines.slice(0,500).map((l,i)=><View key={i} style={{flexDirection:'row',minHeight:22}}><Text style={{color:'#6E7681',fontSize:12,fontFamily:'monospace',width:40,textAlign:'right',paddingRight:12,paddingTop:2}}>{i+1}</Text><Text style={{color:'#C9D1D9',fontSize:12,fontFamily:'monospace',flex:1,paddingTop:2}}>{l}</Text></View>)}
      {lines.length>500&&<Text style={{color:'#6E7681',fontSize:12,textAlign:'center',padding:20}}>...{lines.length-500} more lines</Text>}
      <View style={{height:100}}/>
    </ScrollView>
  );
}

// PDF / UNKNOWN
function GenericViewer({ fileName, fileSize, setLoading, onSave }: {
  fileName: string; fileSize: number; setLoading: (v: boolean) => void; onSave?: () => void;
}) {
  useEffect(()=>{setLoading(false);},[setLoading]);
  return (<View style={s.audioWrap}><View style={s.audioCard}><Ionicons name="document-outline" size={48} color="#1F2937" /><Text style={s.audioName}>{fileName}</Text><Text style={s.audioMeta}>{formatSize(fileSize)}</Text>
    {onSave && <TouchableOpacity style={{marginTop:20,backgroundColor:C.accent,borderRadius:14,flexDirection:'row',gap:8,alignItems:'center',paddingVertical:14,paddingHorizontal:32}} onPress={onSave}><Ionicons name="download-outline" size={16} color="#000" /><Text style={{color:'#000',fontSize:14,fontWeight:'800'}}>Download & Open</Text></TouchableOpacity>}
  </View></View>);
}

export default function MediaViewerScreen() {
  const { uri, mediaUrl, attachmentId, needsAuth, isMine, mime, filename, msgType, viewOnce, chatId, noExport, msgId } = useLocalSearchParams();
  const isViewOnce = viewOnce === '1';
  const hideExport = isViewOnce || noExport === '1';   // noExport: the sender's own view-once media
  const initialUri = (mediaUrl || uri || '') + '';
  // The attachment to burn once it has been seen. For encrypted media the
  // bubble hands over its decrypted cache file (dec_<id>) and no id, which left
  // the server copy un-burned — so the id is read back from that name.
  const voId = isViewOnce ? String(attachmentId || (/(?:^|\/)dec_([^/.?#]+)$/.exec(initialUri) || [])[1] || '') : '';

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
  // Every plaintext file a view-once open can leave in the cache: the decrypted
  // copy the bubble made, this viewer's own download, and the half-written
  // stages of both. The server burns the attachment on first view, so these are
  // the ONLY remaining copies — none may outlive the screen. Paths are added
  // BEFORE anything is written, so a failed or abandoned load is covered too.
  // Removed on unmount; lib/mediaCacheGC.purgeEphemeralMedia() covers a crash.
  const ephemeral = useRef<Set<string>>(new Set()).current;
  // The sweep in flight, so a retry never starts writing a file that an earlier
  // sweep is still about to delete.
  const dropping = useRef<Promise<unknown>>(Promise.resolve());
  const dropEphemeral = useRef(() => {
    dropping.current = Promise.all([...ephemeral].map((p) => FileSystem.deleteAsync(p, { idempotent: true }).catch(() => {})));
  }).current;
  useEffect(() => dropEphemeral, [dropEphemeral]);
  // Mark the server "viewed" only AFTER the media has loaded — never before, or
  // the POST /viewed flips viewed_at while the GET is still in flight and the GET
  // 410s. View-once is also downloaded to cache (below), never persisted.
  // Until this runs the one view has not been used: a failed download can be
  // tried again (below) and the server still serves it.
  const markViewedAfterLoad = () => {
    if (!isViewOnce || viewedRef.current) return;
    viewedRef.current = true;
    // The chat's own "viewed" record, for a caller that passes the message id
    // and leaves the marking to the moment the media was really shown.
    if (msgId) markViewedOnce(String(msgId)).catch(() => {});
    if (!voId) return;
    // The server copy is only burned by this call, so one dropped request must
    // not leave it downloadable. Deliberately not tied to the screen: closing
    // the viewer straight after looking is the normal case.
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
  // What to call it when the message carried no file name.
  const label = filename ? fileName : fileType === 'image' ? 'Photo' : fileType === 'video' ? 'Video' : fileType === 'audio' ? 'Audio' : 'File';
  const mediaExt = extOf(fileName) || (fileType === 'video' ? 'mp4' : fileType === 'audio' ? 'm4a' : 'jpg');
  const noun = fileType === 'image' ? 'photo' : fileType === 'video' ? 'video' : 'file';
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Nothing a retry could fetch: the server no longer has it, or there was
  // never anything to load.
  const [final, setFinal] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [fileSize, setFileSize] = useState(0);

  // View-once: get exactly one readable copy into an EPHEMERAL cache file
  // (vo_*, never the browsable media folder) and return it.
  const resolveViewOnce = async (): Promise<string> => {
    const cache = FileSystem.cacheDirectory || '';
    await dropping.current;
    if (initialUri) {
      if (isRemote(initialUri) || !initialUri.startsWith(cache)) return initialUri;
      // The bubble's decrypted copy sits in the shared decrypt cache, which
      // nothing empties. Take it over under the ephemeral prefix (and with its
      // real extension, which iOS needs to play a video).
      const dest = cache + 'vo_' + baseName(initialUri) + '.' + mediaExt;
      ephemeral.add(initialUri); ephemeral.add(dest);
      try {
        await FileSystem.deleteAsync(dest, { idempotent: true });
        await FileSystem.moveAsync({ from: initialUri, to: dest });
        return dest;
      } catch { return initialUri; }   // shown from where it is; still removed on close
    }
    if (!voId) throw Object.assign(new Error('view-once: nothing to load'), { gone: true });
    const dest = cache + 'vo_' + voId + '.' + mediaExt;
    const ct = cache + 'vo_' + voId + '.ct';
    ephemeral.add(dest); ephemeral.add(ct); ephemeral.add(dest + '.vctmp');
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

  // When opened by attachmentId (the common path from a chat bubble) we resolve
  // a local file here — so the bubble navigates INSTANTLY and we show a spinner,
  // instead of the bubble awaiting a download (which made taps feel unreliable
  // and stacked multiple viewers).
  const [fileUri, setFileUri] = useState<string>(isViewOnce ? '' : initialUri);
  useEffect(() => {
    let cancel = false;
    const onErr = (msg = `Couldn't load this ${noun}. Check your connection and try again.`, last = false) => {
      if (!cancel) { setError(msg); setFinal(last); setLoading(false); }
    };
    if (isViewOnce) {
      (async () => {
        try {
          const u = await resolveViewOnce();
          // Closed while it was loading: the unmount sweep ran before this file
          // was complete, so sweep again.
          if (cancel) { dropEphemeral(); return; }
          setFileUri(u);
          // The viewer shows its own progress from here; the screen's spinner
          // would otherwise sit on top of the "recording detected" notice,
          // which renders no media and so never clears it.
          setLoading(false);
        } catch (e: any) {
          dropEphemeral();   // nothing half-written is left behind
          if (e?.gone) onErr(`This ${noun} is no longer available.`, true);
          else onErr();
        }
      })();
      return () => { cancel = true; };
    }
    if (initialUri) return;
    if (!attachmentId) { onErr(`This ${noun} is no longer available.`, true); return; }
    getMedia(String(attachmentId), {
      kind: msgType === 'video' ? 'video' : 'image',
      isMine: isMine === '1',
      mime: mime ? String(mime) : undefined,
      filename: filename ? String(filename) : undefined,
    })
      .then(u => { if (!cancel) setFileUri(u); })
      .catch(() => onErr());
    return () => { cancel = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- resolved once per opened attachment (and per retry)
  }, [attachmentId, attempt]);

  // "Try again" after a failure. A view-once that has not been on screen yet is
  // fetched afresh: its view is only spent in markViewedAfterLoad, so the
  // server still serves it. Anything whose file is already here is simply
  // shown again — clearing the error remounts the viewer on it.
  const retry = () => {
    if (final) return;
    setError('');
    setLoading(true);
    if (isViewOnce && !initialUri && !viewedRef.current) { setFileUri(''); setAttempt((a) => a + 1); }
    else if (!fileUri) setAttempt((a) => a + 1);
  };

  useEffect(() => {
    if (fileUri.startsWith('http')) fetch(fileUri, { method: 'HEAD' }).then(r => setFileSize(parseInt(r.headers.get('content-length') || '0'))).catch(() => {});
  }, [fileUri]);

  // ── Share / Save ─────────────────────────────────────────
  // Both hand another app a copy in the cache (the only place the share
  // sheet's FileProvider serves from), named for its type: the gallery refuses a
  // file whose type it can't tell. The copies go when the viewer closes.
  const exportCopies = useRef<string[]>([]).current;
  useEffect(() => () => {
    exportCopies.forEach((p) => { FileSystem.deleteAsync(p, { idempotent: true }).catch(() => {}); });
  }, [exportCopies]);
  const exportCopy = async (): Promise<string> => {
    const ext = extOf(fileName) || extOf(fileUri) || (fileType === 'video' ? 'mp4' : fileType === 'image' ? 'jpg' : fileType === 'audio' ? 'm4a' : 'file');
    const name = 'vc_' + Date.now() + '.' + ext;
    if (isRemote(fileUri)) {
      const localPath = FileSystem.cacheDirectory + name;
      exportCopies.push(localPath);
      const res = await FileSystem.downloadAsync(fileUri, localPath, needsAuth && authHeaders ? { headers: authHeaders } : {});
      if (res.status >= 400) throw new Error('download failed (' + res.status + ')');
      return localPath;
    }
    // Already a file on this device (the bubble's saved copy, or a decrypted
    // one) — downloadAsync only fetches http(s), so Save always failed here.
    const localPath = await copyToCache(fileUri, name);
    exportCopies.push(localPath);
    return localPath;
  };
  const exporting = useRef(false);
  const runExport = async (fallback: string, act: (path: string) => Promise<void>) => {
    // hideExport is re-checked here, not only where the buttons are drawn.
    if (hideExport || !fileUri || exporting.current) return;
    exporting.current = true;
    try { await act(await exportCopy()); }
    catch (e) { Alert.alert('Error', friendlyError(e, fallback)); }
    finally { exporting.current = false; }
  };
  const shareSheet = async (path: string) => {
    if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(path, { dialogTitle: label });
    else Alert.alert('Sharing unavailable', "This device can't share files.");
  };
  // Share used to pass the file's path as Share.share's `url`, which Android
  // ignores: only the file name went out, as text.
  const shareFile = () => runExport("Couldn't share this file.", shareSheet);
  const saveToDevice = () => runExport("Couldn't save this file.", async (path) => {
    if (fileType !== 'image' && fileType !== 'video') { await shareSheet(path); return; }
    const { status } = await MediaLibrary.requestPermissionsAsync();
    if (status !== 'granted') { Alert.alert('Permission needed', 'Allow access to your photos to save this to your gallery.'); return; }
    await MediaLibrary.saveToLibraryAsync(path);
    Alert.alert('Saved', label + ' saved to your gallery.');
  });

  const imageEl = <ImageViewer fileUri={fileUri} headers={needsAuth && fileUri.startsWith('http') ? authHeaders : undefined} setLoading={setLoading} setError={setError} onViewed={markViewedAfterLoad} />;
  const videoEl = <VideoPlayer fileUri={fileUri} ext={mediaExt} setLoading={setLoading} setError={setError} onViewed={markViewedAfterLoad} />;

  return (
    <>
      <Stack.Screen options={{ headerShown: true, title: label, headerStyle: { backgroundColor: '#000' }, headerTintColor: '#fff', headerShadowVisible: false,
        // Share/Save are hidden for view-once media. Offering "Download" on a
        // photo the sender was promised is one-view-only would hand the
        // recipient a permanent copy through the app's own UI — the protection
        // has to hold in the viewer, not only on the server.
        headerRight: () => hideExport || !fileUri ? null : <View style={{flexDirection:'row',gap:20,marginRight:8}}>
          <TouchableOpacity onPress={shareFile} hitSlop={8} accessibilityLabel="Share"><Ionicons name="share-social-outline" size={22} color="#fff" /></TouchableOpacity>
          <TouchableOpacity onPress={saveToDevice} hitSlop={8} accessibilityLabel="Save"><Ionicons name="download-outline" size={22} color="#fff" /></TouchableOpacity>
        </View>,
      }} />
      <View style={s.container}>
        <StatusBar barStyle="light-content" backgroundColor="#000" />
        {loading && !error && <ActivityIndicator color={C.accent} style={s.center} />}
        {error ? (
          <View style={s.errWrap}>
            <Ionicons name="cloud-offline-outline" size={40} color="#9CA3AF" />
            <Text style={s.errTxt}>{error}</Text>
            {!final && (
              <TouchableOpacity style={s.errBtn} onPress={retry} accessibilityRole="button">
                <Text style={s.errBtnTxt}>Try again</Text>
              </TouchableOpacity>
            )}
          </View>
        ) : !fileUri ? null : (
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
              {fileType === 'audio' && <AudioPlayer fileUri={fileUri} ext={mediaExt} fileName={label} fileSize={fileSize} setLoading={setLoading} />}
              {fileType === 'code' && <CodeViewer fileUri={fileUri} fileName={fileName} setLoading={setLoading} allowExport={!hideExport} headers={needsAuth && fileUri.startsWith('http') ? authHeaders : undefined} />}
              {(fileType === 'pdf' || fileType === 'unknown') && <GenericViewer fileName={label} fileSize={fileSize} setLoading={setLoading} onSave={hideExport ? undefined : saveToDevice} />}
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
  vidCtrl:{position:'absolute',bottom:0,left:0,right:0,backgroundColor:'#000000AA',padding:16},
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
  waveform:{flexDirection:'row',alignItems:'center',gap:2,marginTop:24,height:40},
  waveBar:{width:3,borderRadius:2},
  audioTimeRow:{flexDirection:'row',justifyContent:'space-between',width:'100%',marginTop:8},
  audioTime:{color:'#9CA3AF',fontSize:11},
  audioCtrlRow:{flexDirection:'row',alignItems:'center',gap:24,marginTop:20},
  audioPlayBtn:{width:64,height:64,borderRadius:32,backgroundColor:C.accent,justifyContent:'center',alignItems:'center'},
  errWrap:{flex:1,justifyContent:'center',alignItems:'center',paddingHorizontal:32,gap:14},
  errTxt:{color:'#E5E7EB',fontSize:15,lineHeight:22,textAlign:'center'},
  errBtn:{marginTop:4,borderWidth:1,borderColor:C.accent,borderRadius:22,paddingVertical:11,paddingHorizontal:26},
  errBtnTxt:{color:C.accent,fontSize:14,fontWeight:'700'},
  audioErr:{color:'#FF3C6E',fontSize:14,marginTop:24,textAlign:'center'},
  audioRetry:{marginTop:16,backgroundColor:C.accent,borderRadius:14,paddingVertical:12,paddingHorizontal:28},
  audioRetryTxt:{color:'#000',fontSize:14,fontWeight:'800'},
});
