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

import React, { useEffect, useRef, useState , useMemo} from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Alert, ActivityIndicator, Share,
} from 'react-native';
import { useChatAccessGuard } from '../lib/useChatAccessGuard';
import { useLocalSearchParams, Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import { type Palette, BRAND_ACCENT } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { friendlyError } from '../lib/friendlyError';
import { getChat, getMessages, looksEncrypted, type Message } from '../lib/chatService';
import { getCachedMessagesByIds } from '../lib/localDb';
import { unwrapPreview } from '../lib/linkPreview';
import { getCurrentUserAsync } from './(constants)/authService';

const PAGE = 200;
const UNREADABLE = '[Encrypted message — not readable on this device]';
// Exports are plain text. They are written to the cache directory (not backed
// up, cleared by the OS and on account switch), and the previous one is removed
// whenever this screen opens or a new export starts.
const EXPORT_FILE = /^VaultChat_.*\.(txt|html)$/;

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

// One exported line. `text` is '' when there is nothing readable to print.
interface ExportRow { m: Message; text: string; readable: boolean }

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
  const inFlight = useRef(false);
  const [progress, setProgress] = useState('');
  const [msgCount, setMsgCount] = useState(0);

  useEffect(() => { removeOldExports(); }, []);

  // The readable text of a message, from what this device already holds.
  // Returns null when it has never been decrypted here.
  const plainOf = async (m: Message, local: Map<number, Message>): Promise<string | null> => {
    const c = m.content;
    if (!c) return '';
    if (!looksEncrypted(c)) return unwrapPreview(c).text;            // pre-encryption history
    const row = local.get(m.id);
    if (row?.content && !looksEncrypted(row.content)) return unwrapPreview(row.content).text;
    try {
      const e2ee = await import('../services/crypto/e2eeSession.rn');
      const pt = await e2ee.e2eeGetCached(chatId, m.id);
      if (pt && pt !== e2ee.E2EE_UNDECRYPTABLE && !looksEncrypted(pt)) return unwrapPreview(pt).text;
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

  const bodyOf = (m: Message, plain: string | null): { text: string; readable: boolean } => {
    if (m.deletedAt) return { text: '[deleted]', readable: true };
    // View-once media is listed, never described.
    if (m.meta?.viewOnce) return { text: '[View-once media]', readable: true };
    const label = (l: string, withCaption: boolean) => {
      const cap = withCaption && plain ? captionOf(plain) : '';
      return { text: cap ? `${l} ${cap}` : l, readable: true };
    };
    switch (m.type) {
      case 'text':
        if (plain == null) return { text: UNREADABLE, readable: false };
        return { text: plain, readable: true };
      case 'image': return label('[Image]', true);
      case 'video': return label('[Video]', true);
      case 'audio': return label('[Voice message]', false);
      case 'file':
      case 'vaultbeam': return label('[File]', m.type === 'file');
      case 'location': return label('[Location]', false);
      case 'sticker': return label('[Sticker]', false);
      case 'poll': return label('[Poll]', true);
      default: return { text: `[${m.type}]`, readable: true };
    }
  };

  // Fetch every message (oldest→newest) by walking the keyset cursor.
  const fetchAll = async (): Promise<{ rows: ExportRow[]; skipped: number }> => {
    const rows: ExportRow[] = [];
    let skipped = 0;
    let before: number | undefined;
    for (let i = 0; i < 500; i++) {
      const page = await getMessages(chatId, { before, limit: PAGE });
      const local = new Map<number, Message>();
      for (const r of await getCachedMessagesByIds(chatId, page.map(m => m.id)).catch(() => [] as Message[])) local.set(r.id, r);
      for (const m of page) {
        if (m.type === 'reaction') continue;                         // not a message of its own
        // Disappearing messages are meant to go; a permanent copy defeats that.
        if (m.expiresAt || m.vanishAfterRead) { skipped++; continue; }
        const body = bodyOf(m, m.deletedAt ? '' : await plainOf(m, local));
        rows.push({ m, ...body });
      }
      setMsgCount(rows.length);
      if (page.length < PAGE) break;
      before = page[page.length - 1].id; // oldest id in this (desc) page
    }
    rows.sort((a, b) => a.m.id - b.m.id);
    return { rows, skipped };
  };

  const fmtTime = (iso: string) => { try { return new Date(iso).toLocaleString(); } catch { return ''; } };

  const shareFile = async (filePath: string, mime: string, fallback: string) => {
    if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(filePath, { mimeType: mime });
    else await Share.share({ message: fallback });
  };

  const writeFile = async (ext: string, content: string) => {
    const dir = FileSystem.cacheDirectory;
    if (!dir) throw new Error('no cache directory');
    const name = 'VaultChat_' + (peerName.replace(/[^a-zA-Z0-9]/g, '_').slice(0, 40) || 'Chat') + '_' + Date.now() + '.' + ext;
    const filePath = dir + name;
    await FileSystem.writeAsStringAsync(filePath, content, { encoding: FileSystem.EncodingType.UTF8 });
    return filePath;
  };

  type Formatter = (x: { rows: ExportRow[]; skipped: number; unreadable: number; nameOf: (m: Message) => string; myId: string }) => Promise<void>;

  const run = async (fn: Formatter) => {
    if (inFlight.current) return;
    if (!chatId) { Alert.alert('Export failed', 'Open this screen from a chat to export it.'); return; }
    inFlight.current = true;
    setExporting(true);
    setProgress('Fetching messages…');
    setMsgCount(0);
    try {
      const me = await getCurrentUserAsync();
      // Without knowing who "You" is, every line would be attributed to the peer.
      if (!me?.id) throw new Error('not signed in');
      await removeOldExports();
      // Names for the sender column. In a group every other sender used to be
      // printed under the group's own name.
      const chat = await getChat(chatId);
      const names = new Map<string, string>();
      for (const mem of chat.members ?? []) names.set(mem.userId, mem.name || mem.email || '');
      const nameOf = (m: Message) => m.senderId === me.id ? 'You'
        : names.get(m.senderId) || (chat.type === 'group' ? 'Member' : peerName);

      const { rows, skipped } = await fetchAll();
      const unreadable = rows.filter(r => !r.readable).length;
      setProgress('Formatting ' + rows.length + ' messages…');
      await fn({ rows, skipped, unreadable, nameOf, myId: me.id });
      setProgress('');
    } catch (e: any) {
      Alert.alert('Export failed', friendlyError(e, "Couldn't export this chat. Please try again."));
    } finally {
      inFlight.current = false;
      setExporting(false);
    }
  };

  // Said before any file is written, not only in the small print below.
  const guard = (fn: Formatter) => {
    if (exporting) return;
    Alert.alert(
      'Export without encryption?',
      'The exported file is plain text. Anyone who gets it — through the app you share it to, a backup or the device itself — can read this chat.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Export', style: 'destructive', onPress: () => { run(fn); } },
      ],
    );
  };

  const notes = (skipped: number, unreadable: number): string[] => {
    const out: string[] = [];
    if (unreadable) out.push(`${unreadable} encrypted message${unreadable === 1 ? ' has' : 's have'} not been opened on this device and could not be included.`);
    if (skipped) out.push(`${skipped} disappearing message${skipped === 1 ? ' was' : 's were'} left out.`);
    return out;
  };

  const exportAsText = () => guard(async ({ rows, skipped, unreadable, nameOf }) => {
    let text = 'VaultChat Export - ' + peerName + '\n';
    text += 'Exported: ' + new Date().toLocaleString() + '\n';
    text += 'Messages: ' + rows.length + '\n';
    for (const n of notes(skipped, unreadable)) text += n + '\n';
    text += '='.repeat(50) + '\n\n';
    for (const { m, text: body } of rows) {
      text += '[' + fmtTime(m.createdAt) + '] ' + nameOf(m) + ': ' + body + '\n';
      if (m.editedAt && !m.deletedAt) text += '  (edited)\n';
    }
    setProgress('Saving file…');
    const filePath = await writeFile('txt', text);
    await shareFile(filePath, 'text/plain', text);
  });

  const exportAsHTML = () => guard(async ({ rows, skipped, unreadable, nameOf, myId }) => {
    const esc = (str: string) => str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    let html = '<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">';
    html += '<title>VaultChat Export</title><style>';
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
    html += '<div class="header"><h1>VaultChat</h1><p>Chat with ' + esc(peerName) + '</p>';
    html += '<p>' + rows.length + ' messages | Exported ' + esc(new Date().toLocaleString()) + '</p>';
    for (const n of notes(skipped, unreadable)) html += '<p>' + esc(n) + '</p>';
    html += '</div>';
    for (const { m, text: body } of rows) {
      const isMine = m.senderId === myId;
      html += '<div class="msg ' + (isMine ? 'mine' : 'peer') + '">';
      if (!isMine) html += '<div class="sender">' + esc(nameOf(m)) + '</div>';
      html += '<div>' + esc(body).replace(/\n/g, '<br>') + '</div>';
      html += '<div class="time">' + esc(fmtTime(m.createdAt)) + '</div>';
      if (m.editedAt && !m.deletedAt) html += '<div class="meta">(edited)</div>';
      html += '</div>';
    }
    html += '</body></html>';
    setProgress('Saving file…');
    const filePath = await writeFile('html', html);
    await shareFile(filePath, 'text/html', 'VaultChat export');
  });

  // Locked / hidden chats are unlocked on the chat screen, not here.
  const accessBlocked = useChatAccessGuard(chatId);
  if (accessBlocked) return <View style={{ flex: 1, backgroundColor: colors.bg }} />;

  return (
    <View style={s.container}>
      <Stack.Screen options={{ headerShown: false }} />

      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={10}>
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
          <Text style={s.noteDesc}>Exported files are NOT encrypted. Only export chats you&apos;re comfortable saving in plain text. The file is put together on your device from messages it has already decrypted; photos, videos and files are listed but not included, and disappearing messages are left out. A copy stays in the app&apos;s temporary storage until you open this screen or export again.</Text>
        </View>
      </View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 54, paddingHorizontal: 16, paddingBottom: 8 },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '700' },
  body: { flex: 1, padding: 16 },
  infoCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.card, borderRadius: 14, padding: 16, marginBottom: 20, borderWidth: 1, borderColor: c.border },
  infoTitle: { color: c.text, fontSize: 16, fontWeight: '800' },
  infoDesc: { color: c.textDim, fontSize: 12, marginTop: 2, lineHeight: 18 },
  exportBtn: { flexDirection: 'row', alignItems: 'center', backgroundColor: c.card, borderRadius: 14, padding: 16, marginBottom: 10, borderWidth: 1, borderColor: c.border },
  exportIcon: { width: 48, height: 48, borderRadius: 24, backgroundColor: c.surface, justifyContent: 'center', alignItems: 'center', marginRight: 14 },
  exportTitle: { color: c.text, fontSize: 15, fontWeight: '700' },
  exportDesc: { color: c.textDim, fontSize: 12, marginTop: 2 },
  progressBox: { alignItems: 'center', padding: 20, marginTop: 10 },
  progressTxt: { color: c.textDim, fontSize: 13, marginTop: 8 },
  progressCount: { color: c.textFaint, fontSize: 11, marginTop: 4 },
  noteBox: { marginTop: 24, backgroundColor: c.surface, borderRadius: 12, padding: 14, borderWidth: 1, borderColor: c.border },
  noteTitle: { color: c.danger, fontSize: 12, fontWeight: '800', marginBottom: 4 },
  noteDesc: { color: c.textDim, fontSize: 12, lineHeight: 18 },
});
