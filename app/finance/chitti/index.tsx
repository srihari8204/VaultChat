// app/finance/chitti/index.tsx — Chitti Paata group list with progress + status.

import React, { useCallback, useMemo, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, useFocusEffect } from 'expo-router';
import { FinHeader, Segment, ProgressRing, EmptyState, useFinStyles, type FinPalette } from '../../../components/finance/ui';
import { LoadError } from '../../../components/ui/LoadError';
import { useMe } from '../../../components/finance/useMe';
import { inrShort } from '../../../utils/financeFormat';
import { listGroups, listCollections, type ChittiGroup } from '../../../db/chitti';

import { useSafeAreaInsets } from 'react-native-safe-area-context';
type Tab = 'active' | 'closed' | 'draft';

export default function ChittiList() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const me = useMe();
  const { FIN, s } = useFinStyles(makeStyles);
  const [tab, setTab] = useState<Tab>('active');
  const [groups, setGroups] = useState<ChittiGroup[]>([]);
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [err, setErr] = useState<unknown>(null);

  const reload = useCallback(() => {
    if (!me) return;
    (async () => {
      const gs = await listGroups(me.id);
      setGroups(gs); setErr(null);
      const prog: Record<string, number> = {};
      for (const g of gs) {
        const cols = await listCollections(g.id);
        const paid = cols.filter(c => c.status === 'paid').length;
        const totalSlots = g.members * g.duration || 1;
        prog[g.id] = (paid / totalSlots) * 100;
      }
      setProgress(prog);
    })().catch(setErr);
  }, [me]);
  useFocusEffect(reload);

  const shown = useMemo(() => groups.filter(g => g.status === tab), [groups, tab]);

  return (
    <View style={s.screen}>
      <FinHeader title="Chitti Paata" right={
        <TouchableOpacity onPress={() => router.push('/finance/chitti/new')} hitSlop={8} accessibilityRole="button" accessibilityLabel="New chitti group">
          <Ionicons name="add-circle" size={26} color={FIN.brandDeep} />
        </TouchableOpacity>
      } />
      <View style={s.filterWrap}>
        <Segment<Tab>
          options={[{ k: 'active', label: 'Active' }, { k: 'closed', label: 'Closed' }, { k: 'draft', label: 'Draft' }]}
          value={tab} onChange={setTab}
        />
      </View>
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        {err ? (
          <LoadError error={err} fallback="Couldn't load your chitti groups." onRetry={reload} />
        ) : shown.length === 0 ? (
          <EmptyState icon="people-outline" title={`No ${tab} groups`} sub="Create a chit-fund group to track members and collections." />
        ) : shown.map(g => (
          <TouchableOpacity key={g.id} style={s.card} activeOpacity={0.85}
            onPress={() => router.push({ pathname: '/finance/chitti/[id]', params: { id: g.id } })}>
            <ProgressRing pct={progress[g.id] ?? 0} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={s.name} numberOfLines={1}>{g.name}</Text>
              <Text style={s.sub} numberOfLines={1}>{g.members} members · {inrShort(g.installment)}/mo</Text>
              <Text style={s.chit}>Chit value {inrShort(g.chit_value)}</Text>
            </View>
            <Ionicons name="chevron-forward" size={18} color={FIN.faint} />
          </TouchableOpacity>
        ))}
        <View style={{ height: 90 + insets.bottom }} />
      </ScrollView>
      <TouchableOpacity style={[s.fab, { bottom: 20 + insets.bottom }]} activeOpacity={0.9} onPress={() => router.push('/finance/chitti/new')}>
        <Ionicons name="add" size={22} color="#fff" />
        <Text style={s.fabTxt}>New Chitti Group</Text>
      </TouchableOpacity>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  filterWrap: { paddingHorizontal: 16, paddingTop: 12 },
  body: { padding: 16, paddingTop: 12 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FIN.card, borderRadius: 14, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: FIN.border },
  name: { color: FIN.text, fontSize: 15.5, fontWeight: '700' },
  sub: { color: FIN.sub, fontSize: 12.5, marginTop: 2 },
  chit: { color: FIN.brandDeep, fontSize: 12, fontWeight: '700', marginTop: 3 },
  fab: { position: 'absolute', left: 16, right: 16, bottom: 20, flexDirection: 'row', gap: 8, backgroundColor: FIN.brandFill, borderRadius: 14, paddingVertical: 15, alignItems: 'center', justifyContent: 'center', elevation: 6 },
  fabTxt: { color: '#fff', fontSize: 15, fontWeight: '800' },
});
