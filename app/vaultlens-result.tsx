// app/vaultlens-result.tsx — VaultLens result. Full-bleed reveal + exactly three
// one-tap actions (Set as DP / Save / Share) and a small secondary row
// (Regenerate / Try another). While generating: full-bleed shimmer (no spinner),
// "Almost there…" after 20s. Failure: tap-to-retry (quota already refunded).

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Image, TouchableOpacity, StyleSheet, Alert, Dimensions } from 'react-native';
import { useLocalSearchParams, useRouter, Stack } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as FileSystem from 'expo-file-system/legacy';
import * as MediaLibrary from 'expo-media-library';
import * as Sharing from 'expo-sharing';
import * as Haptics from 'expo-haptics';
import Animated, { FadeIn } from 'react-native-reanimated';
import { useTheme } from '../lib/theme';
import { SPACING, RADIUS, BRAND_ACCENT, brandAlpha, ELEVATION } from '../constants/theme';
import { AppText, Header } from '../components/ui';
import { Shimmer } from '../components/vaultlens/Shimmer';
import { useGen, useQuota, getGen, getHistory, startGeneration, retryGeneration, freshUrl, settleGeneration, type VLGen } from '../lib/vaultlens/store';
import { writeCache } from '../lib/localCache';
import { getResult } from '../lib/vaultlens/api';
import { getStrings } from '../lib/vaultlens/strings';
import { uploadAttachment } from '../lib/chatService';
import { api } from '../lib/api';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';

const { width: SW } = Dimensions.get('window');
const haptic = () => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {}); };

export default function VaultLensResult() {
  const { colors } = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const t = getStrings();
  const quota = useQuota();
  const { id } = useLocalSearchParams<{ id: string }>();
  const gen = useGen(id);
  const [slow, setSlow] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [hydrated, setHydrated] = useState<{ url: string | null; status: string } | null>(null);
  const [hydrateErr, setHydrateErr] = useState<unknown>(null);
  const [hydrating, setHydrating] = useState(false);
  const localFile = useRef<string | null>(null);
  const retried = useRef(false);

  // A different result on the same screen starts clean.
  useEffect(() => { setHydrated(null); setHydrateErr(null); localFile.current = null; retried.current = false; }, [id]);

  // History items aren't in the live store — hydrate from the server (re-signs URL).
  // If that fails there is nothing to wait for, so show a retry instead of the
  // "Generating…" shimmer (which would never end).
  const hydrate = useCallback(() => {
    if (!id || getGen(id)) return;
    setHydrating(true);
    getResult(id)
      .then((r) => { setHydrated({ url: r.url, status: r.status }); setHydrateErr(null); })
      .catch((e) => setHydrateErr(e ?? true))
      .finally(() => setHydrating(false));
  }, [id]);
  useEffect(() => { hydrate(); }, [hydrate]);

  // Once the server says a result is finished, that wins over a live card that
  // is still waiting: the socket event that would have moved it is lost when
  // the app is in the background at that moment.
  const settled = hydrated && (hydrated.status === 'done' || hydrated.status === 'failed') ? hydrated : null;
  const status: VLGen['status'] = gen?.status === 'done' ? 'done'
    : settled ? (settled.status as VLGen['status'])
    : gen?.status ?? (hydrated?.status as VLGen['status'] | undefined) ?? 'queued';
  const url = gen?.url ?? hydrated?.url ?? null;
  const offline = !!gen?.pending;
  const waiting = (status === 'queued' || status === 'processing') && !offline && !hydrateErr;

  // While waiting, ask the server now and then, so a missed event cannot leave
  // the shimmer up for ever. After a manual retry only "done" is believed: the
  // server may still be reporting the earlier failure.
  useEffect(() => {
    if (!id || !waiting) return;
    let stop = false;
    const iv = setInterval(async () => {
      try {
        const r = await getResult(String(id));
        if (stop) return;
        if (r.status === 'done' || (r.status === 'failed' && !retried.current)) {
          setHydrated({ url: r.url, status: r.status });
          settleGeneration(String(id), r.status, r.url);
        }
      } catch { /* keep waiting: the event may still arrive */ }
    }, 6000);
    return () => { stop = true; clearInterval(iv); };
  }, [id, waiting]);

  // "Almost there…" once generation passes 20s.
  useEffect(() => {
    if (status === 'queued' || status === 'processing') {
      const to = setTimeout(() => setSlow(true), 20000);
      return () => clearTimeout(to);
    }
    setSlow(false);
  }, [status]);

  // Download the result to a local cache file (needed for DP/save/share).
  const ensureLocal = useCallback(async (): Promise<string> => {
    if (localFile.current) return localFile.current;
    const dest = `${FileSystem.cacheDirectory}vaultlens_${id}.jpg`;
    const fetchTo = async (u: string | null) => {
      if (!u) return false;
      try { return ((await FileSystem.downloadAsync(u, dest)).status ?? 0) < 400; } catch { return false; }
    };
    // The link in hand may have expired; a second try asks for a new one.
    if (!(await fetchTo(url)) && !(id && await fetchTo(await freshUrl(String(id))))) {
      throw new Error("Couldn't download the image. Check your connection and try again.");
    }
    localFile.current = dest;
    return dest;
  }, [url, id]);

  // One action at a time. A ref, because two taps in the same frame both see
  // the old state and would upload or save twice.
  const busyRef = useRef(false);
  const run = useCallback(async (key: string, fallback: string, fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    haptic(); setBusy(key);
    try { await fn(); }
    catch (e: any) { Alert.alert(t.title, friendlyError(e, fallback)); }
    finally { busyRef.current = false; setBusy(null); }
  }, [t]);

  const onSetDp = useCallback(() => run('dp', "Couldn't set your profile photo.", async () => {
    const file = await ensureLocal();
    const up = await uploadAttachment(file, 'vaultlens.jpg', 'image/jpeg');
    const updated = await api('/user/profile', { method: 'PUT', json: { photoURL: up.id } });
    if (updated) writeCache('my-profile', updated);
    Alert.alert(t.title, t.dpUpdated);
  }), [run, ensureLocal, t]);

  const onSave = useCallback(() => run('save', "Couldn't save the image.", async () => {
    const perm = await MediaLibrary.requestPermissionsAsync();
    if (!perm.granted) { Alert.alert('Permission needed', 'Allow photo access to save.'); return; }
    await MediaLibrary.saveToLibraryAsync(await ensureLocal());
    Alert.alert(t.title, t.savedGallery);
  }), [run, ensureLocal, t]);

  const onShare = useCallback(() => run('share', "Couldn't share the image.", async () => {
    const file = await ensureLocal();
    if (await Sharing.isAvailableAsync()) await Sharing.shareAsync(file);
    else Alert.alert(t.title, "Sharing isn't available on this device.");
  }), [run, ensureLocal, t]);

  const onRegenerate = useCallback(async () => {
    if (busyRef.current) return;
    if (quota && quota.remaining <= 0) { Alert.alert(t.title, t.quotaReached); return; }
    busyRef.current = true;
    haptic();
    try {
      // A result opened from History is not in the live store; its style is in the saved row.
      const g = getGen(String(id)) ?? (await getHistory(500)).find((h) => h.id === id);
      if (!g) { Alert.alert(t.title, "Couldn't find the style of this image. Pick it again from the style list."); return; }
      const newId = await startGeneration({ id: g.styleId, name: g.styleName, pack: g.packId });
      router.replace({ pathname: '/vaultlens-result', params: { id: newId } } as any);
    } finally { busyRef.current = false; }
  }, [id, router, quota, t]);

  // A failed card in the live store is retried in place (its look was refunded);
  // one opened from History can only be looked up again.
  const canRetry = !!gen;
  const onRetry = useCallback(() => {
    if (!id) return;
    if (getGen(String(id))) { retried.current = true; setHydrated(null); retryGeneration(String(id)); }
    else hydrate();
  }, [id, hydrate]);
  const outOfLooks = !!quota && quota.remaining <= 0;

  const s = styles(colors);

  return (
    <View style={s.screen}>
      <Stack.Screen options={{ headerShown: false }} />
      <Header title="" right={<TouchableOpacity onPress={() => router.replace('/vaultlens' as any)} hitSlop={10}><Ionicons name="grid-outline" size={20} color={colors.text} /></TouchableOpacity>} />

      <View style={s.stage}>
        {hydrateErr && !gen && !hydrated ? (
          <LoadError
            style={[s.full, { backgroundColor: colors.bg }]}
            error={hydrateErr}
            fallback="Couldn't load this image."
            onRetry={hydrate}
            retrying={hydrating}
          />
        ) : status === 'done' && url ? (
          <Animated.View entering={FadeIn.duration(450)} style={s.full}>
            <Image source={{ uri: url }} style={s.full} resizeMode="cover" />
          </Animated.View>
        ) : status === 'failed' ? (
          <TouchableOpacity style={[s.full, s.center, { backgroundColor: colors.bg }]} activeOpacity={0.85} onPress={onRetry} disabled={!canRetry && hydrating}>
            <Ionicons name="refresh-circle" size={54} color={colors.textDim} />
            <AppText variant="h3" style={{ marginTop: SPACING.sm }}>{t.didntWork}</AppText>
            {outOfLooks
              ? <AppText variant="callout" color={colors.textDim} style={{ textAlign: 'center', paddingHorizontal: SPACING.xl }}>{t.quotaReached}</AppText>
              : canRetry ? <AppText variant="callout" color={colors.textDim}>{t.tapRetry}</AppText> : null}
          </TouchableOpacity>
        ) : (
          <View style={[s.full, { backgroundColor: colors.bg }]}>
            <Shimmer width={SW} height={SW * 1.25} radius={0} />
            <View style={[StyleSheet.absoluteFill, s.center]} pointerEvents="none">
              <Ionicons name="sparkles" size={30} color={brandAlpha(0.9)} />
              <AppText variant="bodyStrong" style={{ marginTop: SPACING.sm, textAlign: 'center', paddingHorizontal: SPACING.xl }}>{offline ? t.offlineQueued : slow ? t.almostThere : t.generating}</AppText>
              {gen?.styleName ? <AppText variant="caption" color={colors.textDim}>{gen.styleName}</AppText> : null}
            </View>
          </View>
        )}
      </View>

      {/* Actions */}
      {status === 'done' && (
        <View style={[s.actions, { paddingBottom: SPACING.lg + insets.bottom }]}>
          <View style={s.primaryRow}>
            <PrimaryAction icon="person-circle" label={t.setDp} onPress={onSetDp} busy={busy === 'dp'} disabled={!!busy} colors={colors} highlight />
            <PrimaryAction icon="download" label={t.saveGallery} onPress={onSave} busy={busy === 'save'} disabled={!!busy} colors={colors} />
            <PrimaryAction icon="share-social" label={t.share} onPress={onShare} busy={busy === 'share'} disabled={!!busy} colors={colors} />
          </View>
          <View style={s.secondaryRow}>
            <TouchableOpacity style={s.secBtn} onPress={onRegenerate}><Ionicons name="refresh" size={15} color={colors.textDim} /><AppText variant="caption" color={colors.textDim}>{t.regenerate}</AppText></TouchableOpacity>
            <TouchableOpacity style={s.secBtn} onPress={() => router.replace('/vaultlens' as any)}><Ionicons name="grid" size={15} color={colors.textDim} /><AppText variant="caption" color={colors.textDim}>{t.tryAnother}</AppText></TouchableOpacity>
          </View>
        </View>
      )}
    </View>
  );
}

function PrimaryAction({ icon, label, onPress, busy, disabled, colors, highlight }:
  { icon: any; label: string; onPress: () => void; busy?: boolean; disabled?: boolean; colors: any; highlight?: boolean }) {
  return (
    <TouchableOpacity style={[pa.btn, { backgroundColor: highlight ? BRAND_ACCENT : colors.card }, disabled && !busy && { opacity: 0.5 }]} onPress={onPress} disabled={disabled} activeOpacity={0.85}>
      <Ionicons name={busy ? 'hourglass' : icon} size={22} color={highlight ? '#fff' : colors.text} />
      <AppText variant="tiny" color={highlight ? '#fff' : colors.text} numberOfLines={1} style={{ marginTop: 4 }}>{label}</AppText>
    </TouchableOpacity>
  );
}

const pa = StyleSheet.create({
  btn: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingVertical: SPACING.md, borderRadius: RADIUS.lg, ...ELEVATION.sm },
});

const styles = (c: any) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.bg },
  stage: { flex: 1, backgroundColor: '#000', overflow: 'hidden' },
  full: { width: '100%', height: '100%' },
  center: { alignItems: 'center', justifyContent: 'center' },
  actions: { padding: SPACING.lg, gap: SPACING.md },
  primaryRow: { flexDirection: 'row', gap: SPACING.sm },
  secondaryRow: { flexDirection: 'row', justifyContent: 'center', gap: SPACING.xl },
  secBtn: { flexDirection: 'row', alignItems: 'center', gap: 5, paddingVertical: SPACING.xs },
});
