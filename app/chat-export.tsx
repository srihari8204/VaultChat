// app/chat-export.tsx — Export Chat as Text/HTML (Postgres-backed).
//
// Walks the message history via GET /chats/:id/messages (keyset pagination),
// which is ciphertext, and fills in the text this device has ALREADY decrypted
// (the local message store, then the per-message plaintext cache). Nothing is
// decrypted here: bulk-decrypting old history advances the ratchet out of
// order, tombstones what it cannot open and can reset the session with the
// peer — not something an export may do. A message this device has never
// opened is listed as unreadable; ciphertext and media keys are never written.
// The file is formatted on-device and leaves only through the share sheet.

import { HEADER_TOP } from '../constants/layout';
import React, { useEffect, useState , useMemo, useRef} from 'react';
import { View, Text, TouchableOpacity, StyleSheet, Alert, ActivityIndicator, Share, Modal, TextInput } from 'react-native';
import { useLocalSearchParams, Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { type Palette, BRAND_ACCENT } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { getChat, getMessages, looksEncrypted, type Message } from '../lib/chatService';
import { getCachedMessagesByIds } from '../lib/localDb';
import { unwrapEnvelope } from '../lib/msgEnvelope';
import { unionWithLocalHistoryAsc } from '../lib/messageHistory';
import { getCurrentUserAsync } from './(constants)/authService';
import { chatPinWaitText, getLock, verifyBiometric, verifyPin, type LockedChat } from '../lib/chatLock';
import { AuroraBackground } from '../components/ui';
import { KeyboardSafe } from '../components/ui/KeyboardSafe';
import { friendlyError } from '../lib/friendlyError';
import { chatNeedsUnlock } from '../lib/useChatAccessGuard';

const PAGE = 200;
const UNREADABLE = '[Encrypted message — not readable on this device]';
// Exports are plain text. They are written to the cache directory (not backed
// up, cleared by the OS), and the previous one is removed whenever this screen
// opens or a new export starts.
const EXPORT_FILE = /^(crazzychat|VaultChat)_.*\.(txt|html)$/;

async function removeOldExports(): Promise<void> {
  // documentDirectory: where exports used to be written, and never removed.
  for (const dir of [FileSystem.cacheDirectory, FileSystem.documentDirectory]) {
    if (!dir) continue;
    try {
      for (const name of await FileSystem.readDirectoryAsync(dir)) {
        if (EXPORT_FILE.test(name)) await FileSystem.deleteAsync(dir + name, { idempotent: true }).catch(() => {});
      }
    } catch { /* nothing to clean */ }
  }
}

// One exported line, already reduced to text that is safe to write.
interface ExportRow { m: Message; text: string; readable: boolean }
interface ExportData { rows: ExportRow[]; notes: string[]; nameOf: (m: Message) => string; myId: string }

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function ChatExportScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const params = useLocalSearchParams<{ chatId?: string; id?: string; peerName?: string }>();
  const chatId = String(params.chatId ?? params.id ?? '');
  const peerName = (params.peerName as string) || 'Chat';

  const [exporting, setExporting] = useState(false);
  const [progress, setProgress] = useState('');
  const [msgCount, setMsgCount] = useState(0);
  const inFlight = useRef(false);   // one export per tap

  useEffect(() => { removeOldExports(); }, []);

  // Fetch every message (oldest→newest) by walking the keyset cursor, then
  // UNION the device's own cache.
  //
  // The server is not the whole history. delete-on-delivery sets content = NULL
  // once every recipient acks, so an export built from /chats/:id/messages
  // alone silently omits everything past the retention window — and an export
  // is exactly where a silent omission is worst, because the user believes
  // they now hold a complete archive. The local cache still has those bodies.
  const fetchAll = async (): Promise<{ rows: ExportRow[]; notes: string[] }> => {
    const all: Message[] = [];
    let before: number | undefined;
    for (let i = 0; i < 500; i++) {
      const page = await getMessages(chatId, { before, limit: PAGE });
      all.push(...page);
      setMsgCount(all.length);
      if (page.length < PAGE) break;
      before = page[page.length - 1].id; // oldest id in this (desc) page
    }
    const merged = await unionWithLocalHistoryAsc(chatId, all);
    setMsgCount(merged.length);

    // In that union the server's row wins, and its body is ciphertext. Look the
    // readable copy up again for those rows.
    const local = new Map<number, string>();
    const sealed = merged.filter(m => looksEncrypted(m.content)).map(m => m.id);
    for (let i = 0; i < sealed.length; i += PAGE) {
      const got = await getCachedMessagesByIds(chatId, sealed.slice(i, i + PAGE)).catch(() => [] as Message[]);
      for (const r of got) if (r.content) local.set(r.id, r.content);
    }

    const rows: ExportRow[] = [];
    let skipped = 0;
    for (const m of merged) {
      if (m.type === 'reaction') continue;                         // not a message of its own
      // Disappearing messages are meant to go; a permanent copy defeats that.
      if (m.expiresAt || m.vanishAfterRead) { skipped++; continue; }
      rows.push({ m, ...bodyOf(m, m.deletedAt ? '' : await plainOf(m, local.get(m.id))) });
    }
    const unreadable = rows.filter(r => !r.readable).length;
    const notes: string[] = [];
    if (unreadable) notes.push(`${unreadable} encrypted message${unreadable === 1 ? ' is' : 's are'} not readable on this device and could not be included.`);
    if (skipped) notes.push(`${skipped} disappearing message${skipped === 1 ? ' was' : 's were'} left out.`);
    return { rows, notes };
  };

  // The readable text of a message, from what this device already holds.
  // null = it has never been decrypted here (or its body is gone everywhere).
  const plainOf = async (m: Message, localText: string | undefined): Promise<string | null> => {
    const c = m.content;
    if (!c) return m.type === 'text' ? null : '';
    if (!looksEncrypted(c)) return unwrapEnvelope(c).text;
    if (localText && !looksEncrypted(localText)) return unwrapEnvelope(localText).text;
    try {
      const e2ee = await import('../services/crypto/e2eeSession.rn');
      const pt = await e2ee.e2eeGetCached(chatId, m.id);
      if (pt && pt !== e2ee.E2EE_UNDECRYPTABLE && !looksEncrypted(pt)) return unwrapEnvelope(pt).text;
    } catch { /* no cached text */ }
    return null;
  };

  // A media message's decrypted content is JSON that also carries the file's
  // key. Only its caption may ever reach an export.
  const captionOf = (plain: string): string => {
    try {
      const j = JSON.parse(plain);
      if (j && typeof j === 'object') return typeof j.t === 'string' ? j.t : '';
    } catch { /* a plain caption */ }
    return plain;
  };

  const fmtTime = (iso: string) => { try { return new Date(iso).toLocaleString(); } catch { return ''; } };

  const bodyOf = (m: Message, plain: string | null): { text: string; readable: boolean } => {
    if (m.deletedAt) return { text: '[deleted]', readable: true };
    // View-once media is listed, never described.
    if (m.meta?.viewOnce) return { text: '[View-once media]', readable: true };
    const label = (l: string, caption = '') => ({ text: caption ? l + ' ' + caption : l, readable: true });
    switch (m.type) {
      case 'text': return plain == null ? { text: UNREADABLE, readable: false } : { text: plain, readable: true };
      case 'image': return label('[Image]', captionOf(plain ?? ''));
      case 'video': return label('[Video]', captionOf(plain ?? ''));
      case 'audio': return label('[Voice message]');
      case 'file': return label('[File]', captionOf(plain ?? ''));
      case 'location': return label('[Location]');
      case 'sticker': return label('[Sticker]');
      case 'poll': return label('[Poll]', captionOf(plain ?? ''));
      default: return label('[' + m.type + ']');
    }
  };

  const shareFile = async (filePath: string, mime: string, fallback: string) => {
    if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(filePath, { mimeType: mime });
    else await Share.share({ message: fallback });
  };

  const writeFile = async (ext: string, content: string) => {
    const name = 'crazzychat_' + (peerName.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 40) || 'Chat') + '_' + Date.now() + '.' + ext;
    const filePath = FileSystem.cacheDirectory + name;
    await FileSystem.writeAsStringAsync(filePath, content, { encoding: FileSystem.EncodingType.UTF8 });
    return filePath;
  };

  // ── Export gate ───────────────────────────────────────────────────
  // An export turns a chat that is protected by biometrics/PIN into a plain
  // .txt or .html on the shared filesystem, and it was reachable in two taps
  // with no check at all — including for a chat the user had explicitly locked.
  // So: a locked chat must satisfy its OWN lock (the same method app/chat.tsx
  // enforces) every time, and an unlocked chat gets an explicit confirmation of
  // what is about to leave the vault. Normal exports still work in two taps
  // plus a confirm.
  const [pinPrompt, setPinPrompt] = useState<LockedChat | null>(null);
  const [pin, setPin] = useState('');
  const [pinErr, setPinErr] = useState('');
  const pinResolve = useRef<((ok: boolean) => void) | null>(null);

  const askPin = (lock: LockedChat) => new Promise<boolean>(resolve => {
    pinResolve.current = resolve;
    setPin(''); setPinErr(''); setPinPrompt(lock);
  });
  const closePin = (ok: boolean) => {
    setPinPrompt(null); setPin(''); setPinErr('');
    pinResolve.current?.(ok); pinResolve.current = null;
  };
  const submitPin = () => {
    if (pinPrompt && verifyPin(pinPrompt, pin)) closePin(true);
    else setPinErr(chatPinWaitText(pinPrompt?.chatId ?? '') || 'Incorrect PIN.');
  };

  const confirm = (title: string, message: string) => new Promise<boolean>(resolve => {
    Alert.alert(title, message, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve(false) },
      { text: 'Export', style: 'destructive', onPress: () => resolve(true) },
    ], { onDismiss: () => resolve(false) });
  });

  const authorizeExport = async (): Promise<boolean> => {
    // FAIL CLOSED. getAllLocks now throws when the lock table cannot be read,
    // instead of reporting "nothing is locked". An export is a full plaintext
    // dump of the conversation, so an unreadable lock table must block it, not
    // wave it through (2026-09-17).
    let lock: LockedChat | null = null;
    try {
      lock = await getLock(chatId);
    } catch {
      Alert.alert('Export blocked', 'The chat lock settings could not be read, so this export cannot be authorised.');
      return false;
    }
    // A hidden chat has no lock of its own: its gate is the Hidden Chats PIN, so
    // it can only be exported once it has been opened through that.
    if (!lock && await chatNeedsUnlock(chatId)) {
      Alert.alert('Export blocked', 'This chat is hidden. Open it from Hidden Chats first.');
      return false;
    }
    if (!lock) {
      return confirm(
        'Export this chat?',
        'The exported file is NOT encrypted. Anyone who can open the file can read the whole conversation.',
      );
    }
    // Locked chat — satisfy the lock first, then still confirm.
    //
    // 'both' MEANS BOTH. This used to take the first factor that passed: a
    // biometric OR a PIN, whichever answered, was enough for a full plaintext
    // dump. The user who picked the strongest setting was getting the weakest
    // enforcement (2026-09-17).
    const deny = () => {
      Alert.alert('Export blocked', 'This chat is locked. Unlock it to export.');
      return false;
    };
    const m = lock.lockMethod;
    const bioOk = (m === 'biometric' || m === 'both')
      ? await verifyBiometric('Unlock to export this chat')
      : false;
    if (m === 'both' && !bioOk) return deny();
    // The PIN is REQUIRED for 'pin' and 'both' (for 'both' it is a second
    // factor, never a substitute for the fingerprint above). For 'biometric' it
    // stays what it always was — the fallback when the sensor says no, which is
    // also the only route left on web now that verifyBiometric fails closed there.
    if (m !== 'biometric' || !bioOk) {
      if (!lock.pinHash) return deny();
      if (!(await askPin(lock))) return deny();
    }
    return confirm(
      'Export a LOCKED chat?',
      'This chat is protected by a lock. The exported file is NOT encrypted and is not protected by that lock.',
    );
  };

  const guard = async (fn: (x: ExportData) => Promise<void>) => {
    if (!chatId) { Alert.alert('Export failed', 'Missing chat id.'); return; }
    if (inFlight.current) return;
    if (!(await authorizeExport())) return;
    if (inFlight.current) return;
    inFlight.current = true;
    setExporting(true);
    setProgress('Fetching messages…');
    setMsgCount(0);
    try {
      const me = await getCurrentUserAsync();
      // Without knowing who "You" is, every line would be attributed to the peer.
      if (!me?.id) throw new Error('Sign in again to export this chat.');
      await removeOldExports();
      // Names for the sender column. In a group every other sender used to be
      // printed under the group's own name.
      const chat = await getChat(chatId);
      const names = new Map((chat.members ?? []).map(mem => [mem.userId, mem.name || '']));
      const nameOf = (m: Message) => m.senderId === me.id ? 'You'
        : names.get(m.senderId) || (chat.type === 'group' ? 'Member' : peerName);
      const { rows, notes } = await fetchAll();
      setProgress('Formatting ' + rows.length + ' messages…');
      await fn({ rows, notes, nameOf, myId: me.id });
      setProgress('');
    } catch (e: any) {
      Alert.alert('Export failed', friendlyError(e, "Couldn't export this chat. Please try again."));
    } finally {
      inFlight.current = false;
      setExporting(false);
    }
  };

  const exportAsText = () => guard(async ({ rows, notes, nameOf }) => {
    let text = 'crazzychat Export - ' + peerName + '\n';
    text += 'Exported: ' + new Date().toLocaleString() + '\n';
    text += 'Messages: ' + rows.length + '\n';
    for (const n of notes) text += n + '\n';
    text += '='.repeat(50) + '\n\n';
    for (const { m, text: body } of rows) {
      text += '[' + fmtTime(m.createdAt) + '] ' + nameOf(m) + ': ' + body + '\n';
      if (m.editedAt && !m.deletedAt) text += '  (edited)\n';
    }
    setProgress('Saving file…');
    const filePath = await writeFile('txt', text);
    await shareFile(filePath, 'text/plain', text);
  });

  const exportAsHTML = () => guard(async ({ rows, notes, nameOf, myId }) => {
    const esc = (str: string) => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">';
    html += '<title>crazzychat Export</title><style>';
    html += 'body{font-family:-apple-system,Segoe UI,sans-serif;background:#0A0A0F;color:#fff;max-width:600px;margin:0 auto;padding:16px}';
    html += '.header{text-align:center;padding:20px;border-bottom:1px solid #222;margin-bottom:20px}';
    html += `.header h1{color:${BRAND_ACCENT};margin:0}.header p{color:#888;font-size:12px}`;
    html += '.msg{margin:4px 0;padding:8px 12px;border-radius:14px;max-width:80%;word-wrap:break-word}';
    html += `.mine{background:${BRAND_ACCENT}22;margin-left:auto;border-bottom-right-radius:2px}`;
    html += '.peer{background:#1a1a22;margin-right:auto;border-bottom-left-radius:2px}';
    html += '.time{color:#666;font-size:10px;margin-top:4px;text-align:right}';
    html += '.sender{color:#06B6D4;font-size:11px;font-weight:700;margin-bottom:2px}';
    html += '.meta{color:#777;font-size:10px;font-style:italic}';
    html += '</style></head><body>';
    html += '<div class="header"><h1>crazzychat</h1><p>Chat with ' + esc(peerName) + '</p>';
    html += '<p>' + rows.length + ' messages | Exported ' + new Date().toLocaleString() + '</p>';
    for (const n of notes) html += '<p>' + esc(n) + '</p>';
    html += '</div>';
    for (const { m, text: body } of rows) {
      const isMine = m.senderId === myId;
      html += '<div class="msg ' + (isMine ? 'mine' : 'peer') + '">';
      if (!isMine) html += '<div class="sender">' + esc(nameOf(m)) + '</div>';
      html += '<div>' + esc(body).replace(/\n/g, '<br>') + '</div>';
      html += '<div class="time">' + fmtTime(m.createdAt) + '</div>';
      if (m.editedAt && !m.deletedAt) html += '<div class="meta">(edited)</div>';
      html += '</div>';
    }
    html += '</body></html>';
    setProgress('Saving file…');
    const filePath = await writeFile('html', html);
    await shareFile(filePath, 'text/html', 'crazzychat export');
  });

  return (
    <View style={s.container}>
      <AuroraBackground />
      <Stack.Screen options={{ headerShown: false }} />

      <View style={s.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} style={s.backBtn} hitSlop={10}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Export Chat</Text>
        <View style={{ width: 40 }} />
      </View>

      <View style={s.body}>
        <View style={s.infoCard}>
          <Ionicons name="share-outline" size={26} color={colors.primary} />
          <View style={{ flex: 1, marginLeft: 12 }}>
            <Text style={s.infoTitle}>Export {peerName}</Text>
            <Text style={s.infoDesc}>Save the messages this device can read as a file you can share or keep.</Text>
          </View>
        </View>

        <TouchableOpacity style={s.exportBtn} onPress={exportAsText} disabled={exporting} activeOpacity={0.8}>
          <View style={s.exportIcon}><Ionicons name="document-text-outline" size={22} color={colors.accent} /></View>
          <View style={{ flex: 1 }}>
            <Text style={s.exportTitle}>Export as Text</Text>
            <Text style={s.exportDesc}>Plain text file (.txt) — lightweight, universal</Text>
          </View>
        </TouchableOpacity>

        <TouchableOpacity style={s.exportBtn} onPress={exportAsHTML} disabled={exporting} activeOpacity={0.8}>
          <View style={s.exportIcon}><Ionicons name="globe-outline" size={22} color={colors.accent} /></View>
          <View style={{ flex: 1 }}>
            <Text style={s.exportTitle}>Export as HTML</Text>
            <Text style={s.exportDesc}>Styled web page (.html) — looks like a real chat</Text>
          </View>
        </TouchableOpacity>

        {exporting && (
          <View style={s.progressBox}>
            <ActivityIndicator color={colors.primary} />
            <Text style={s.progressTxt}>{progress}</Text>
            {msgCount > 0 && <Text style={s.progressCount}>{msgCount} messages</Text>}
          </View>
        )}

        <View style={s.noteBox}>
          <Text style={s.noteTitle}>Privacy Note</Text>
          <Text style={s.noteDesc}>Exported files are NOT encrypted. Only export chats you&apos;re comfortable saving in plain text. The export happens entirely on your device. Photos, videos and files are listed but not included, and disappearing messages are left out. A locked chat asks for its lock first.</Text>
        </View>
      </View>

      {/* Chat-lock PIN — same PIN the chat itself requires. */}
      <Modal visible={!!pinPrompt} transparent animationType="fade" onRequestClose={() => closePin(false)}>
        <KeyboardSafe keyboardOnly>
        <View style={s.pinOverlay}>
          <View style={s.pinPanel}>
            <Text style={s.pinTitle}>Chat locked</Text>
            <Text style={s.pinDesc}>Enter this chat&apos;s PIN to export it.</Text>
            <TextInput
              style={[s.pinInput, !!pinErr && { borderColor: colors.danger }]}
              value={pin}
              onChangeText={(t) => { setPin(t); setPinErr(''); }}
              keyboardType="number-pad"
              secureTextEntry
              maxLength={12}
              autoFocus
              accessibilityLabel="Chat lock PIN"
              onSubmitEditing={submitPin}
            />
            {!!pinErr && <Text style={{ color: colors.danger, fontSize: 11, marginBottom: 8 }}>{pinErr}</Text>}
            <View style={{ flexDirection: 'row', gap: 10 }}>
              <TouchableOpacity style={s.pinCancel} onPress={() => closePin(false)} accessibilityRole="button">
                <Text style={{ color: colors.textDim, fontWeight: '700' }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={s.pinOk} onPress={submitPin} accessibilityRole="button">
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Unlock</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
        </KeyboardSafe>
      </Modal>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: 'transparent' },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: HEADER_TOP, paddingHorizontal: 16, paddingBottom: 8 },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '700' },
  body: { flex: 1, padding: 16 },
  infoCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.glassSoft, borderRadius: 14, padding: 16, marginBottom: 20, borderWidth: 1, borderColor: c.glassStroke },
  infoTitle: { color: c.text, fontSize: 16, fontWeight: '800' },
  infoDesc: { color: c.textDim, fontSize: 12, marginTop: 2, lineHeight: 18 },
  exportBtn: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.glassSoft, borderRadius: 14, padding: 16, marginBottom: 10, borderWidth: 1, borderColor: c.glassStroke },
  exportIcon: { width: 48, height: 48, borderRadius: 24, backgroundColor: c.glassSoft, justifyContent: 'center', alignItems: 'center', marginRight: 14 },
  exportTitle: { color: c.text, fontSize: 15, fontWeight: '700' },
  exportDesc: { color: c.textDim, fontSize: 12, marginTop: 2 },
  progressBox: { alignItems: 'center', padding: 20, marginTop: 10 },
  progressTxt: { color: c.textDim, fontSize: 13, marginTop: 8 },
  progressCount: { color: c.textFaint, fontSize: 11, marginTop: 4 },
  noteBox: { marginTop: 24, backgroundColor: c.glassSoft, borderRadius: 12, padding: 14, borderWidth: 1, borderColor: c.glassStroke },
  noteTitle: { color: c.danger, fontSize: 12, fontWeight: '800', marginBottom: 4 },
  noteDesc: { color: c.textDim, fontSize: 11, lineHeight: 18 },
  pinOverlay: { flex: 1, backgroundColor: '#00000099', justifyContent: 'center', padding: 28 },
  pinPanel: { backgroundColor: c.surfaceSolid, borderRadius: 16, padding: 20, borderWidth: 1, borderColor: c.glassStroke },
  pinTitle: { color: c.text, fontSize: 16, fontWeight: '800' },
  pinDesc: { color: c.textDim, fontSize: 12, marginTop: 4, marginBottom: 14 },
  pinInput: { backgroundColor: c.glassSoft, borderRadius: 10, borderWidth: 1, borderColor: c.glassStroke, color: c.text, fontSize: 20, letterSpacing: 6, textAlign: 'center', paddingVertical: 10, marginBottom: 10 },
  pinCancel: { flex: 1, alignItems: 'center', paddingVertical: 12, borderRadius: 10, borderWidth: 1, borderColor: c.glassStroke },
  pinOk: { flex: 1, alignItems: 'center', paddingVertical: 12, borderRadius: 10, backgroundColor: BRAND_ACCENT },
});
