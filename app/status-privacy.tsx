// app/status-privacy.tsx — WhatsApp "Status privacy" (who can see my status).

import { useAuthHeader } from '../hooks/useAuthHeader';
import { HEADER_TOP } from '../constants/layout';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View, FlatList, TouchableOpacity, StyleSheet, ActivityIndicator, Alert,
} from 'react-native';
import { useRouter, Stack } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';
import { AppText as Text, Avatar, AuroraBackground } from '../components/ui';
import {
  setStatusPrivacy, listChats, attachmentUrl,
  type StatusPrivacyMode,
} from '../lib/chatService';
import { api } from '../lib/api';
import { LoadError } from '../components/ui/LoadError';

type Contact = { id: string; name: string; photoURL: string | null };
// One list per mode. "except" lists people the status is hidden FROM, "only"
// lists people it is shared WITH — opposite meanings, so they are never shared.
type Picked = { except: Set<string>; only: Set<string> };
const MODES: { key: StatusPrivacyMode; label: string; sub: string }[] = [
  { key: 'contacts', label: 'My contacts', sub: 'Everyone you share a chat with' },
  { key: 'except', label: 'My contacts except…', sub: 'Hide your status from some people' },
  { key: 'only', label: 'Only share with…', sub: 'Share only with selected people' },
];

export default function StatusPrivacyScreen() {
  const { colors } = useTheme();
  const S = useMemo(() => makeStyles(colors), [colors]);
  const router = useRouter();

  const [mode, setMode] = useState<StatusPrivacyMode>('contacts');
  const [picked, setPicked] = useState<Picked>({ except: new Set(), only: new Set() });
  // What the server last accepted — the UI goes back to this when a save fails.
  const saved = useRef<{ mode: StatusPrivacyMode; picked: Picked }>({ mode, picked });
  // Saves go out one at a time, in order, and only the newest pending choice is
  // sent: each request replaces the whole audience on the server, so overlapping
  // ones could leave an older choice in force.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const latest = useRef(0);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const authHeader = useAuthHeader();
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<unknown>(null);

  const load = useCallback(async () => {
      setLoading(true);
      try {
        // Not chatService.getStatusPrivacy(): that one answers "contacts, nobody
        // picked" when the request fails, and this screen would show it as the
        // user's real choice.
        const [priv, chats] = await Promise.all([
          api<{ mode: StatusPrivacyMode; userIds: string[] }>('/stories/privacy'), listChats(),
        ]);
        const loaded: Picked = { except: new Set(), only: new Set() };
        if (priv.mode !== 'contacts') loaded[priv.mode] = new Set(priv.userIds);
        setMode(priv.mode); setPicked(loaded);
        saved.current = { mode: priv.mode, picked: loaded };
        const seen = new Set<string>();
        const c: Contact[] = [];
        for (const ch of chats) {
          if (ch.type === 'direct' && ch.peerUserId && !seen.has(ch.peerUserId)) {
            seen.add(ch.peerUserId);
            c.push({ id: ch.peerUserId, name: ch.peerName || 'crazzychat user', photoURL: ch.peerPhotoURL ?? null });
          }
        }
        setContacts(c);
        setLoadError(null);
      // Swallowed, a failed load showed "My contacts" as the current choice
      // whatever the real one was, and the next tap overwrote it.
      } catch (e) { setLoadError(e ?? new Error('load failed')); } finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const commit = (m: StatusPrivacyMode, p: Picked) => {
    setMode(m); setPicked(p);
    const id = ++latest.current;
    queue.current = queue.current.then(async () => {
      if (id !== latest.current) return;   // a newer choice replaced this one before it was sent
      try {
        await setStatusPrivacy(m, m === 'contacts' ? [] : [...p[m]]);
        saved.current = { mode: m, picked: p };
      } catch (e: any) {
        if (id !== latest.current) return; // a newer choice is queued and will be saved next
        setMode(saved.current.mode); setPicked(saved.current.picked);
        Alert.alert('Could not save', e?.message ?? 'Try again');
      }
    });
  };

  const pickMode = (m: StatusPrivacyMode) => { if (m !== mode) commit(m, picked); };
  const toggle = (id: string) => {
    if (mode === 'contacts') return;
    const n = new Set(picked[mode]);
    if (n.has(id)) n.delete(id); else n.add(id);
    commit(mode, { ...picked, [mode]: n });
  };
  const selected = mode === 'contacts' ? null : picked[mode];

  return (
    <View style={S.screen}>
      <AuroraBackground />
      <Stack.Screen options={{ headerShown: false }} />
      <View style={S.header}>
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="Back" onPress={() => router.back()} hitSlop={8} style={S.hBtn}><Ionicons name="arrow-back" size={24} color={colors.text} /></TouchableOpacity>
        <Text style={S.hTitle}>Status privacy</Text>
      </View>

      {loading ? (
        <View style={S.center}><ActivityIndicator color={colors.primary} size="large" /></View>
      ) : loadError != null ? (
        <LoadError style={{ flex: 1 }} error={loadError} fallback="Couldn’t load your status privacy." onRetry={load} />
      ) : (
        <FlatList
          data={mode === 'contacts' ? [] : contacts}
          keyExtractor={c => c.id}
          ListHeaderComponent={
            <View>
              {MODES.map(m => (
                <TouchableOpacity
                  key={m.key}
                  style={S.modeRow}
                  activeOpacity={0.7}
                  onPress={() => pickMode(m.key)}
                  accessibilityRole="radio"
                  accessibilityState={{ selected: mode === m.key }}
                >
                  <Ionicons name={mode === m.key ? 'radio-button-on' : 'radio-button-off'} size={22} color={mode === m.key ? colors.primary : colors.textDim} />
                  <View style={{ flex: 1 }}>
                    <Text style={S.modeLabel}>{m.label}</Text>
                    <Text style={S.modeSub}>{m.sub}</Text>
                  </View>
                </TouchableOpacity>
              ))}
              {selected && (
                <Text style={S.sectionLabel}>
                  {mode === 'except' ? 'EXCLUDED' : 'SHARED WITH'} · {selected.size}
                </Text>
              )}
              {mode === 'only' && selected?.size === 0 && (
                <Text style={[S.modeSub, { marginHorizontal: 16, marginBottom: 6 }]}>
                  Nobody can see your status until you choose people below.
                </Text>
              )}
            </View>
          }
          renderItem={({ item }) => {
            const on = !!selected?.has(item.id);
            return (
              <TouchableOpacity
                style={S.contactRow}
                activeOpacity={0.7}
                onPress={() => toggle(item.id)}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on }}
              >
                <Avatar uri={item.photoURL && authHeader ? attachmentUrl(item.photoURL) : null} headers={authHeader ? { Authorization: authHeader } : undefined} name={item.name} size={44} ring />
                <Text style={S.contactName} numberOfLines={1}>{item.name}</Text>
                <Ionicons name={on ? 'checkmark-circle' : 'ellipse-outline'} size={22} color={on ? colors.primary : colors.textDim} />
              </TouchableOpacity>
            );
          }}
        />
      )}
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: 'transparent' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 12, paddingTop: HEADER_TOP, paddingBottom: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.glassStroke },
  hBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  hTitle: { color: c.text, fontSize: 18, fontWeight: '700' },
  modeRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginHorizontal: 16, marginBottom: 8, paddingHorizontal: 14, paddingVertical: 14, borderRadius: 16, backgroundColor: c.glass, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  modeLabel: { color: c.text, fontSize: 16, fontWeight: '600' },
  modeSub: { color: c.textDim, fontSize: 13, marginTop: 2 },
  sectionLabel: { color: c.textDim, fontSize: 12, fontWeight: '700', letterSpacing: 1, marginHorizontal: 16, marginTop: 12, marginBottom: 4 },
  contactRow: { flexDirection: 'row', alignItems: 'center', gap: 14, marginHorizontal: 16, marginBottom: 8, paddingHorizontal: 14, paddingVertical: 10, borderRadius: 16, backgroundColor: c.glass, borderWidth: StyleSheet.hairlineWidth, borderColor: c.glassStroke },
  contactName: { flex: 1, color: c.text, fontSize: 16, fontWeight: '500' },
});
