// app/finance/customer.tsx — per-person profile aggregating all their ledgers.
// Opened with ?name=... (optionally &mobile=...). Customers aren't a table;
// they're derived by grouping ledger entries by name.

import React, { useCallback, useMemo, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity } from 'react-native';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { FinHeader, HeroCard, StatTile, Pill, EmptyState, statusColors, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { LoadError } from '../../components/ui/LoadError';
import { useMe } from '../../components/finance/useMe';
import { formatINR, fmtDate, inrShort, PERIOD_LABEL } from '../../utils/financeFormat';
import { listLedger, type LedgerEntry } from '../../db/ledger';
import { ledgerStatus } from '../../components/finance/calc';

export default function CustomerProfile() {
  const { name } = useLocalSearchParams<{ name: string }>();
  const router = useRouter();
  const me = useMe();
  const { FIN, s } = useFinStyles(makeStyles);
  const [rows, setRows] = useState<LedgerEntry[]>([]);
  const [err, setErr] = useState<unknown>(null);

  const reload = useCallback(() => {
    if (!me || !name) return;
    listLedger(me.id)
      .then(all => { setRows(all.filter(l => l.name.trim().toLowerCase() === String(name).trim().toLowerCase())); setErr(null); })
      .catch(setErr);
  }, [me, name]);
  useFocusEffect(reload);

  const totals = useMemo(() => {
    let lent = 0, borrowed = 0, remaining = 0;
    for (const l of rows) {
      if (l.direction === 'lend') { lent += l.principal; remaining += l.remaining; }
      else borrowed += l.principal;
    }
    return { lent, borrowed, remaining };
  }, [rows]);

  const mobile = rows.find(r => r.mobile)?.mobile ?? null;
  const sc = statusColors(FIN);

  return (
    <View style={s.screen}>
      <FinHeader title="Customer" />
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        <View style={s.head}>
          <View style={s.avatar}><Text style={s.avatarTxt}>{String(name ?? '?').charAt(0).toUpperCase()}</Text></View>
          <View style={{ flex: 1 }}>
            <Text style={s.name}>{name}</Text>
            {mobile ? <Text style={s.mobile}>{mobile}</Text> : null}
          </View>
        </View>

        <HeroCard>
          <Text style={s.heroLabel}>NET PRINCIPAL · LENT − BORROWED</Text>
          <Text style={s.heroVal}>{inrShort(totals.lent - totals.borrowed)}</Text>
          <View style={s.heroFoot}>
            <Text style={s.heroFootTxt}>Lent {inrShort(totals.lent)}</Text>
            <Text style={s.heroFootTxt}>Borrowed {inrShort(totals.borrowed)}</Text>
          </View>
        </HeroCard>

        <View style={s.tileRow}>
          <StatTile value={String(rows.length)} label="Ledgers" tone="brand" />
          <StatTile value={inrShort(totals.remaining)} label="Owed to you" tone="warn" />
          <StatTile value={String(rows.filter(r => r.status === 'completed').length)} label="Settled" tone="good" />
        </View>

        <Text style={s.section}>Ledgers</Text>
        {err ? (
          <LoadError error={err} fallback="Couldn't load this customer's ledgers." onRetry={reload} />
        ) : rows.length === 0 ? (
          <EmptyState icon="person-outline" title="No ledgers" sub="This customer has no ledger entries." />
        ) : rows.map(e => {
          const c = sc[ledgerStatus(e)];
          const lent = e.direction === 'lend';
          return (
            <TouchableOpacity key={e.id} style={s.card} activeOpacity={0.85}
              onPress={() => router.push({ pathname: '/finance/ledger/[id]', params: { id: e.id } })}>
              <View style={[s.dot, { backgroundColor: lent ? FIN.good : FIN.bad }]} />
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={s.cardTitle}>{lent ? 'Lent' : 'Borrowed'} · {formatINR(e.principal)}</Text>
                <Text style={s.cardSub}>{e.rate}{e.rate_mode === 'rupees' ? '₹' : '%'} · {PERIOD_LABEL[e.period]} · {fmtDate(e.created_at)}</Text>
              </View>
              <Pill label={c.label} fg={c.fg} bg={c.bg} />
            </TouchableOpacity>
          );
        })}
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14 },
  avatar: { width: 52, height: 52, borderRadius: 26, backgroundColor: FIN.brandSoft, alignItems: 'center', justifyContent: 'center' },
  avatarTxt: { color: FIN.brandDeep, fontSize: 22, fontWeight: '800' },
  name: { color: FIN.text, fontSize: 20, fontWeight: '800' },
  mobile: { color: FIN.sub, fontSize: 13, marginTop: 2 },
  heroLabel: { color: 'rgba(255,255,255,0.85)', fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  heroVal: { color: '#fff', fontSize: 28, fontWeight: '800', marginTop: 6 },
  heroFoot: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.2)' },
  heroFootTxt: { color: 'rgba(255,255,255,0.9)', fontSize: 12, fontWeight: '600' },
  tileRow: { flexDirection: 'row', gap: 8, marginTop: 12 },
  section: { color: FIN.text, fontSize: 16, fontWeight: '800', marginTop: 20, marginBottom: 12 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginBottom: 9, borderWidth: 1, borderColor: FIN.border },
  dot: { width: 9, height: 9, borderRadius: 5 },
  cardTitle: { color: FIN.text, fontSize: 14.5, fontWeight: '700' },
  cardSub: { color: FIN.sub, fontSize: 12, marginTop: 2 },
});
