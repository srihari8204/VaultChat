// app/add/[...segments].tsx — deep-link handler for `vaultchat://add/<vaultId>/<name>`.
//
// The "My QR" code (app/qr-contact.tsx) encodes a VaultID as
//   vaultchat://add/<vaultId>/<encodedName>
// Expo Router maps that URL onto this catch-all route, so scanning the QR with
// the OS camera — or tapping a shared link — opens the app straight here. We
// resolve the VaultID to a real user (GET /user/by-vault/:id), open (or create)
// the direct chat, and replace into it. Same path the in-app scanner uses, so
// external and in-app scans behave identically.

import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { type Palette } from '../../constants/theme';
import { useTheme } from '../../lib/theme';
import { createDirectChat, getMyProfile, resolveVaultId } from '../../lib/chatService';
import { AuroraBackground } from '../../components/ui';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function AddByVaultIdScreen() {
  const { colors } = useTheme();
  const S = useS();
  const router = useRouter();
  const { segments } = useLocalSearchParams<{ segments?: string | string[] }>();
  const [error, setError] = useState<string | null>(null);
  // Resolved contact, waiting for the user to confirm. Opening a link only looks
  // the VaultID up; the chat is created when the user taps Start chat.
  const [peer, setPeer] = useState<{ userId: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const ran = useRef(false);

  // First path segment is the VaultID; a second (optional) is a display name
  // hint we only use for the resolving label until the server name comes back.
  const parts = Array.isArray(segments) ? segments : segments ? [segments] : [];
  const vaultId = (parts[0] ?? '').replace(/^@/, '').trim();
  // The link text is not ours: a stray "%" makes decodeURIComponent throw, which
  // here would be a crash while rendering.
  const nameHint = (() => {
    if (!parts[1]) return '';
    try { return decodeURIComponent(parts[1]); } catch { return ''; }
  })();

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    (async () => {
      if (!vaultId) { setError('This link is missing a VaultID.'); return; }
      try {
        const me = await getMyProfile();
        if (me.vaultId && me.vaultId.replace(/^@/, '') === vaultId) {
          setError("That's your own VaultID.");
          return;
        }
        const found = await resolveVaultId(vaultId);
        setPeer({ userId: found.userId, name: found.name || '' });
      } catch (e: any) {
        const msg = e?.status === 404
          ? `No crazzychat user found for @${vaultId}.`
          : e?.status === 401
            ? 'Sign in first, then open this link again.'
            : (e?.message ?? 'Could not open this contact.');
        setError(msg);
      }
    })();
  }, [vaultId]);

  const startChat = async () => {
    if (!peer || busy) return;
    setBusy(true);
    try {
      const { id } = await createDirectChat({ userId: peer.userId });
      router.replace({
        pathname: '/chat',
        params: { id, peerUid: peer.userId, peerName: peer.name || vaultId },
      } as any);
    } catch (e: any) {
      setError(e?.message ?? 'Could not open this contact.');
    } finally { setBusy(false); }
  };

  return (
    <View style={[S.screen, S.center]}>
      <AuroraBackground />
      {!error && peer ? (
        <>
          <Text style={S.icon}>👤</Text>
          <Text style={S.title}>Start a chat with {peer.name || `@${vaultId}`}?</Text>
          <Text style={S.sub}>@{vaultId}</Text>
          <TouchableOpacity style={S.btn} onPress={startChat} disabled={busy} activeOpacity={0.85}>
            {busy ? <ActivityIndicator color="#fff" /> : <Text style={S.btnTxt}>Start chat</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => router.replace('/(tabs)/chats')} disabled={busy} style={{ paddingVertical: 10 }}>
            <Text style={S.sub}>Not now</Text>
          </TouchableOpacity>
        </>
      ) : error ? (
        <>
          <Text style={S.icon}>🔗</Text>
          <Text style={S.title}>Couldn’t add contact</Text>
          <Text style={S.sub}>{error}</Text>
          <TouchableOpacity style={S.btn} onPress={() => router.replace('/(tabs)/chats')} activeOpacity={0.85}>
            <Text style={S.btnTxt}>Go to Chats</Text>
          </TouchableOpacity>
        </>
      ) : (
        <>
          <ActivityIndicator color={colors.primary} size="large" />
          <Text style={S.sub}>Looking up {nameHint || `@${vaultId}`}…</Text>
        </>
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  center: { justifyContent: 'center', alignItems: 'center', paddingHorizontal: 32, gap: 12 },
  icon:   { fontSize: 44, marginBottom: 4 },
  title:  { color: c.text, fontSize: 20, fontWeight: '800', textAlign: 'center' },
  sub:    { color: c.textDim, fontSize: 14, textAlign: 'center', lineHeight: 20 },
  btn:    { marginTop: 12, backgroundColor: c.primary, borderRadius: 12, paddingVertical: 14, paddingHorizontal: 28 },
  btnTxt: { color: '#fff', fontSize: 15, fontWeight: '700' },
});
