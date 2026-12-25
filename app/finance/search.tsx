// app/finance/search.tsx — universal finance search across ledgers & chitti.
// Matches on name, mobile/phone, notes and exact amount.

import React, { useCallback, useMemo, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, TextInput, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, useFocusEffect } from 'expo-router';
import { FinHeader, Pill, EmptyState, statusColors, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { LoadError } from '../../components/ui/LoadError';
import { useMe } from '../../components/finance/useMe';
import { formatINR, inrShort } from '../../utils/financeFormat';
import { listLedger, type LedgerEntry } from '../../db/ledger';
import { listGroups, type ChittiGroup } from '../../db/chitti';
import { ledgerStatus } from '../../components/finance/calc';

export default function FinanceSearch() {
  const router = useRouter();
  const me = useMe();
  const { FIN, s } = useFinStyles(makeStyles);
  const [q, setQ] = useState('');
  const [ledgers, setLedgers] = useState<LedgerEntry[]>([]);
  const [groups, setGroups] = useState<ChittiGroup[]>([]);
  const [err, setErr] = useState<unknown>(null);

  const reload = useCallback(() => {
    if (!me) return;
    Promise.all([listLedger(me.id), listGroups(me.id)])
      .then(([l, g]) => { setLedgers(l); setGroups(g); setErr(null); })
      .catch(setErr);
  }, [me]);
  useFocusEffect(reload);

  const query = q.trim().toLowerCase();
  const amount = Number(q.replace(/[₹,\s]/g, ''));
  const hasAmount = Number.isFinite(amount) && amount > 0;
  // A typed number is text to look for (in a name, phone or note) and an exact
  // amount — never an "at least this much" filter.
  const digits = /^[₹\d\s,+()-]+$/.test(query) ? query.replace(/\D/g, '') : '';

  const matchedLedgers = useMemo(() => {
    if (!query) return [];
    return ledgers.filter(l =>
      l.name.toLowerCase().includes(query) ||
      (l.mobile ?? '').toLowerCase().includes(query) ||
      (!!digits && (l.mobile ?? '').replace(/\D/g, '').includes(digits)) ||
      (l.notes ?? '').toLowerCase().includes(query) ||
      (hasAmount && Math.abs(l.principal - amount) < 1),
    ).slice(0, 40);
  }, [ledgers, query, digits, amount, hasAmount]);

  const matchedGroups = useMemo(() => {
    if (!query) return [];
    return groups.filter(g =>
      g.name.toLowerCase().includes(query) ||
      (g.foreman ?? '').toLowerCase().includes(query) ||
      (hasAmount && (Math.abs(g.chit_value - amount) < 1 || Math.abs(g.installment - amount) < 1)),
    ).slice(0, 20);
  }, [groups, query, amount, hasAmount]);

  const empty = !err && query.length > 0 && matchedLedgers.length === 0 && matchedGroups.length === 0;
  const sc = statusColors(FIN);

  return (
    <View style={s.screen}>
      <FinHeader title="Search" />
      <View style={s.searchWrap}>
        <Ionicons name="search" size={18} color={FIN.faint} />
        <TextInput
          style={s.input} value={q} onChangeText={setQ} autoFocus
          placeholder="Name, mobile, note or amount" placeholderTextColor={FIN.faint} returnKeyType="search"
          keyboardAppearance={FIN.isDark ? 'dark' : 'light'}
        />
        {q.length > 0 && <TouchableOpacity onPress={() => setQ('')} hitSlop={8}><Ionicons name="close-circle" size={18} color={FIN.faint} /></TouchableOpacity>}
      </View>

      <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        {!!err && <LoadError error={err} fallback="Couldn't load your finance data to search." onRetry={reload} />}
        {!err && query.length === 0 && <EmptyState icon="search-outline" title="Search your finances" sub="Find ledgers and chitti groups by name, mobile number, note or exact amount." />}
        {empty && <EmptyState icon="sad-outline" title="No matches" sub={`Nothing found for “${q}”.`} />}

        {matchedLedgers.length > 0 && <Text style={s.section}>Ledgers · {matchedLedgers.length}</Text>}
        {matchedLedgers.map(e => {
          const c = sc[ledgerStatus(e)];
          return (
            <TouchableOpacity key={e.id} style={s.card} activeOpacity={0.85}
              onPress={() => router.push({ pathname: '/finance/ledger/[id]', params: { id: e.id } })}>
              <View style={[s.dot, { backgroundColor: e.direction === 'lend' ? FIN.good : FIN.bad }]} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={s.title} numberOfLines={1}>{e.name}</Text>
                <Text style={s.sub} numberOfLines={1}>{e.direction === 'lend' ? 'Lent' : 'Borrowed'}{e.mobile ? ` · ${e.mobile}` : ''}</Text>
              </View>
              <View style={{ alignItems: 'flex-end', gap: 5 }}>
                <Text style={s.amt}>{formatINR(e.principal)}</Text>
                <Pill label={c.label} fg={c.fg} bg={c.bg} />
              </View>
            </TouchableOpacity>
          );
        })}

        {matchedGroups.length > 0 && <Text style={s.section}>Chitti groups · {matchedGroups.length}</Text>}
        {matchedGroups.map(g => (
          <TouchableOpacity key={g.id} style={s.card} activeOpacity={0.85}
            onPress={() => router.push({ pathname: '/finance/chitti/[id]', params: { id: g.id } })}>
            <View style={[s.dot, { backgroundColor: FIN.brand }]} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text style={s.title} numberOfLines={1}>{g.name}</Text>
              <Text style={s.sub} numberOfLines={1}>{g.members} members · {inrShort(g.installment)}/mo</Text>
            </View>
            <Text style={s.amt}>{inrShort(g.chit_value)}</Text>
          </TouchableOpacity>
        ))}
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  searchWrap: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: FIN.card, marginHorizontal: 16, marginTop: 10, borderRadius: 12, borderWidth: 1, borderColor: FIN.border, paddingHorizontal: 12 },
  input: { flex: 1, paddingVertical: 12, fontSize: 15, color: FIN.text },
  body: { padding: 16, paddingTop: 8 },
  section: { color: FIN.text, fontSize: 14, fontWeight: '800', marginTop: 12, marginBottom: 10 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginBottom: 9, borderWidth: 1, borderColor: FIN.border },
  dot: { width: 9, height: 9, borderRadius: 5 },
  title: { color: FIN.text, fontSize: 14.5, fontWeight: '700' },
  sub: { color: FIN.sub, fontSize: 12, marginTop: 2 },
  amt: { color: FIN.text, fontSize: 14, fontWeight: '800' },
});
