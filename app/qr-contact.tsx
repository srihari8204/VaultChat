// app/qr-contact.tsx — QR Code Add Contact (Postgres-backed).
//
// "My QR" renders your VaultID (GET /user/profile → vaultId) as a QR.
// "Scan" reads a VaultChat QR, resolves the handle (GET /user/by-vault/:id),
// and opens/creates a direct chat (POST /chats). A group-invite QR (…/join/CODE)
// is handed to the join screen, which asks before joining. No Firestore.

import { brandAlpha } from '../constants/theme';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, Alert, ActivityIndicator, Share,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import QRCode from 'react-native-qrcode-svg';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import { getMyProfile, resolveVaultId, createDirectChat } from '../lib/chatService';

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function QRContactScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const [tab, setTab] = useState<'my' | 'scan'>('my');
  const [myVaultId, setMyVaultId] = useState('');
  const [myName, setMyName] = useState('VaultChat User');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [processing, setProcessing] = useState(false);

  const active = useRef(true);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = await getMyProfile();
      if (!active.current) return;
      setMyVaultId(p.vaultId || ''); setMyName(p.name || 'VaultChat User');
      setLoadError(null);
    } catch (e) {
      // Not "No VaultID yet" — the profile simply didn't load.
      if (active.current) setLoadError(e);
    } finally {
      if (active.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    active.current = true;
    load();
    return () => { active.current = false; };
  }, [load]);

  const qrData = `vaultchat://add/${myVaultId}/${encodeURIComponent(myName)}`;

  const handleShare = async () => {
    if (!myVaultId) return;
    try {
      await Share.share({
        message: `Add me on VaultChat! My VaultID: @${myVaultId}\nhttps://vaultchat.app/add/${myVaultId}`,
      });
    } catch { /* user cancelled */ }
  };

  // Only a VaultChat code is looked up. Anything else used to be sent to the
  // server as if it were a VaultID — the full text of whatever QR was scanned.
  const parseVaultId = (data: string): string => {
    const d = data.trim();
    const link = d.match(/\/add\/([^/?#\s]+)/);
    const id = (link ? link[1] : d).replace(/^@/, '');
    return /^[A-Za-z0-9._-]{1,64}$/.test(id) ? id : '';
  };

  const handleScan = useCallback(async ({ data }: { data: string }) => {
    if (scanned || processing) return;
    setScanned(true);
    setProcessing(true);
    try {
      const invite = data.match(/\/join\/([A-Za-z0-9_-]{1,128})(?:[/?#]|$)/);
      if (invite) { router.replace(`/join/${invite[1]}` as any); return; }
      // `scanned` stays set after each alert below, so the camera does not fire
      // again on the code it is still pointing at (it used to stack one alert
      // per frame); "Scan Again" clears it.
      const vaultId = parseVaultId(data);
      if (!vaultId) { Alert.alert('Invalid', 'Not a VaultChat QR code.'); return; }
      if (vaultId.toLowerCase() === myVaultId.toLowerCase()) { Alert.alert('That’s you', "That's your own QR code!"); return; }

      const peer = await resolveVaultId(vaultId);
      Alert.alert('Contact found', `${peer.name || vaultId} (@${peer.vaultId})`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Open chat',
          onPress: async () => {
            try {
              const { id } = await createDirectChat({ userId: peer.userId });
              router.replace({ pathname: '/chat', params: { id, peerUid: peer.userId, peerName: peer.name || vaultId } } as any);
            } catch (e: any) {
              Alert.alert('Error', friendlyError(e, 'Could not start the chat.'));
            }
          },
        },
      ]);
    } catch (e: any) {
      // Only a 404 means there is no such user; offline/timeout is not "Not found".
      if (e?.status === 404) Alert.alert('Not found', 'No VaultChat user with that ID.');
      else Alert.alert('Could not look up that code', friendlyError(e, 'Please try again.'));
    } finally {
      setProcessing(false);
    }
  }, [scanned, processing, myVaultId, router]);

  return (
    <View style={s.container}>

      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={10}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.title}>QR Contact</Text>
        <View style={{ width: 40 }} />
      </View>

      <View style={s.tabs}>
        <TouchableOpacity style={[s.tab, tab === 'my' && s.tabActive]} onPress={() => setTab('my')}>
          <Text style={[s.tabTxt, tab === 'my' && s.tabTxtActive]}>My QR</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[s.tab, tab === 'scan' && s.tabActive]} onPress={() => { setTab('scan'); setScanned(false); }}>
          <Text style={[s.tabTxt, tab === 'scan' && s.tabTxtActive]}>Scan</Text>
        </TouchableOpacity>
      </View>

      {tab === 'my' ? (
        <View style={s.myQR}>
          {loading ? (
            <ActivityIndicator color={colors.primary} size="large" />
          ) : loadError != null && !myVaultId ? (
            <LoadError error={loadError} fallback="Couldn't load your QR code." onRetry={load} retrying={loading} />
          ) : (
            <>
              <View style={s.qrCard}>
                <Text style={s.qrName}>{myName}</Text>
                <Text style={s.qrId}>@{myVaultId || '…'}</Text>
                <View style={s.qrBox}>
                  {myVaultId
                    ? <QRCode value={qrData} size={200} backgroundColor="#FFFFFF" color="#0A0A0F" />
                    : <Text style={{ color: '#888' }}>No VaultID yet</Text>}
                </View>
                <Text style={s.qrHint}>Show this to add you on VaultChat</Text>
              </View>
              <TouchableOpacity style={[s.shareBtn, { flexDirection: 'row', alignItems: 'center', gap: 8 }]} onPress={handleShare} disabled={!myVaultId}>
                <Ionicons name="share-outline" size={16} color={colors.primary} />
                <Text style={s.shareTxt}>Share my VaultID</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      ) : (
        <View style={s.scanArea}>
          {!permission ? (
            <ActivityIndicator color={colors.primary} size="large" style={{ flex: 1 }} />
          ) : !permission.granted ? (
            <View style={s.noPerm}>
              <Text style={s.noPermTxt}>Camera permission is required to scan QR codes.</Text>
              <TouchableOpacity style={s.shareBtn} onPress={requestPermission}>
                <Text style={s.shareTxt}>Grant Permission</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <>
              <CameraView
                style={s.scanner}
                facing="back"
                barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                onBarcodeScanned={scanned ? undefined : handleScan}
              />
              <View style={s.scanOverlay} pointerEvents="none">
                <View style={s.scanFrame} />
                <Text style={s.scanHint}>{processing ? 'Processing…' : 'Point camera at a VaultChat QR code'}</Text>
              </View>
              {scanned && !processing && (
                <TouchableOpacity style={[s.shareBtn, { position: 'absolute', bottom: 40, alignSelf: 'center' }]} onPress={() => setScanned(false)}>
                  <Text style={s.shareTxt}>Scan Again</Text>
                </TouchableOpacity>
              )}
            </>
          )}
        </View>
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 54, paddingHorizontal: 16, paddingBottom: 12 },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  title: { color: c.text, fontSize: 18, fontWeight: '800' },
  tabs: { flexDirection: 'row', marginHorizontal: 16, backgroundColor: c.surface, borderRadius: 12, padding: 3, borderWidth: 1, borderColor: c.border },
  tab: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: 10 },
  tabActive: { backgroundColor: c.primary },
  tabTxt: { color: c.textDim, fontSize: 14, fontWeight: '700' },
  tabTxtActive: { color: '#FFFFFF' },
  myQR: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 },
  qrCard: { backgroundColor: c.card, borderRadius: 24, padding: 32, alignItems: 'center', width: '100%', maxWidth: 320, borderWidth: 1, borderColor: c.border },
  qrName: { color: c.text, fontSize: 20, fontWeight: '900', marginBottom: 4 },
  qrId: { color: c.accent, fontSize: 14, marginBottom: 20, fontWeight: '700' },
  qrBox: { padding: 12, backgroundColor: '#FFFFFF', borderRadius: 12, minWidth: 224, minHeight: 224, alignItems: 'center', justifyContent: 'center' },
  qrHint: { color: c.textDim, fontSize: 12, marginTop: 16, textAlign: 'center' },
  shareBtn: { marginTop: 24, backgroundColor: brandAlpha(0.13), borderRadius: 14, paddingVertical: 14, paddingHorizontal: 28, borderWidth: 1, borderColor: brandAlpha(0.3) },
  shareTxt: { color: c.primary, fontSize: 14, fontWeight: '700' },
  scanArea: { flex: 1, position: 'relative', marginTop: 12 },
  scanner: { flex: 1 },
  scanOverlay: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, justifyContent: 'center', alignItems: 'center' },
  scanFrame: { width: 250, height: 250, borderWidth: 2, borderColor: c.primary, borderRadius: 20, backgroundColor: 'transparent' },
  scanHint: { color: '#fff', fontSize: 14, marginTop: 20, textAlign: 'center', fontWeight: '600', textShadowColor: '#000', textShadowRadius: 4 },
  noPerm: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 32 },
  noPermTxt: { color: c.textDim, fontSize: 15, textAlign: 'center', marginBottom: 20 },
});
