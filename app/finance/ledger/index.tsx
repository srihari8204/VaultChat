// app/finance/ledger/index.tsx — Ledger Book list (All / Lent / Borrowed) with
// status filtering and a 30-second undo-delete snackbar.

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useFinanceTheme } from '../../../components/finance/useFinanceTheme';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity, Animated, AppState, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { financeStatusColors, TABULAR, type FinancePalette } from '../../../constants/financeTheme';
import { FinHeader, Segment, Pill, EmptyState, LoadingState, ErrorState } from '../../../components/finance/ui';
import { useLoadStatus } from '../../../components/finance/useLoad';
import { useMe } from '../../../components/finance/useMe';
import { formatINR, PERIOD_LABEL } from '../../../utils/financeFormat';
import { listLedger, deleteLedger, type LedgerEntry } from '../../../db/ledger';
import { ledgerStatus } from '../../../components/finance/calc';
import { dropRemindersOf } from '../../../components/finance/notify';

type Filter = 'all' | 'lend' | 'borrow';

export default function LedgerList() {
  const FIN = useFinanceTheme();
  const s = React.useMemo(() => makeStyles(FIN), [FIN]);
  const STATUS_COLORS = React.useMemo(() => financeStatusColors(FIN), [FIN]);
  // s.fab/s.snack live in a module-scope StyleSheet, so a literal bottom there
  // would freeze at launch and never follow a rotation. Read the inset from the
  // hook and apply it at the element instead (2026-09-17).
  const insets = useSafeAreaInsets();
  const router = useRouter();
  const me = useMe();
  const [filter, setFilter] = useState<Filter>('all');
  const [rows, setRows] = useState<LedgerEntry[]>([]);
  const [pendingDelete, setPendingDelete] = useState<LedgerEntry | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<LedgerEntry | null>(null);   // same entry as pendingDelete, readable from timers
  const snack = useRef(new Animated.Value(0)).current;

  const { status, begin, done, fail } = useLoadStatus();
  const reload = useCallback(() => {
    if (!me) return;
    begin();
    // a ledger waiting out its undo window is still in the database — keep it hidden
    listLedger(me.id).then(r => { setRows(r.filter(x => x.id !== pending.current?.id)); done(); }).catch(fail);
  }, [me, begin, done, fail]);

  // The row stays in the database until its undo window ends; this ends it.
  const commitPending = useCallback(() => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const e = pending.current;
    if (!e) return;
    pending.current = null;
    setPendingDelete(null);
    deleteLedger(e.id).then(() => dropRemindersOf('ledger', e.id).catch(() => {})).catch(() => {
      reload();
      Alert.alert('Could not delete', `${e.name} is still in your Ledger Book. Please try again.`);
    });
  }, [reload]);

  // FLUSH ON THE WAY OUT. A pending delete is a decision the user already made;
  // leaving is not an undo. Leaving means forward as well as back, and the app
  // going to the background: the ledger is hidden here but still in the
  // database, so every other screen would go on showing it, and a timer that
  // never fires (the app is closed) would bring it back here.
  useFocusEffect(useCallback(() => {
    reload();
    return commitPending;
  }, [reload, commitPending]));
  useEffect(() => {
    const sub = AppState.addEventListener('change', (st) => { if (st === 'background') commitPending(); });
    return () => sub.remove();
  }, [commitPending]);

  const shown = useMemo(
    () => (filter === 'all' ? rows : rows.filter(r => r.direction === filter)),
    [rows, filter],
  );

  const askDelete = (e: LedgerEntry) => {
    // COMMIT THE PREVIOUS ONE FIRST (2026-09-17). Only ONE delete can be
    // undoable at a time, so the earlier one is committed, not dropped: just
    // clearing its timer silently brought it back on the next reload.
    commitPending();
    // optimistic remove + start the 30s undo window
    setRows(prev => prev.filter(r => r.id !== e.id));
    pending.current = e;
    setPendingDelete(e);
    snack.setValue(0);
    Animated.timing(snack, { toValue: 1, duration: 180, useNativeDriver: true }).start();
    timer.current = setTimeout(commitPending, 30000);
  };
  const undo = () => {
    if (!pending.current) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    pending.current = null;
    setPendingDelete(null);
    reload();   // nothing was deleted yet: the row only has to be shown again
  };

  return (
    <View style={s.screen}>
      <FinHeader title="Ledger Book" right={
        <TouchableOpacity accessibilityRole="button" accessibilityLabel="New ledger" onPress={() => router.push('/finance/ledger/new')} hitSlop={8}>
          <Ionicons name="add-circle" size={26} color={FIN.brandDeep} />
        </TouchableOpacity>
      } />

      <View style={s.filterWrap}>
        <Segment<Filter>
          options={[{ k: 'all', label: 'All' }, { k: 'lend', label: 'Lent' }, { k: 'borrow', label: 'Borrowed' }]}
          value={filter} onChange={setFilter}
        />
      </View>

      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        {status === 'loading' ? (
          <LoadingState label="Loading your ledger book" />
        ) : status === 'error' ? (
          <ErrorState title="Could not load ledgers" sub="Your ledger book could not be read. Nothing has been lost." onRetry={reload} />
        ) : shown.length === 0 ? (
          <EmptyState icon="book-outline" title="No ledgers yet" sub="Add your first lend or borrow entry to start tracking." />
        ) : shown.map(e => {
          const sc = STATUS_COLORS[ledgerStatus(e)];
          const lent = e.direction === 'lend';
          return (
            <TouchableOpacity key={e.id} style={s.card} activeOpacity={0.85}
              onPress={() => router.push({ pathname: '/finance/ledger/[id]', params: { id: e.id } })}
              onLongPress={() => askDelete(e)}
            >
              <View style={[s.avatar, { backgroundColor: lent ? FIN.goodSoft : FIN.badSoft }]}>
                <Ionicons name={lent ? 'arrow-up' : 'arrow-down'} size={16} color={lent ? FIN.good : FIN.bad} />
              </View>
              <View style={{ flex: 1, minWidth: 0 }}>
                <Text style={s.name} numberOfLines={1}>{e.name}</Text>
                {/* The outstanding balance is the LAST thing on this line, so a
                    single line ellipsised exactly the number a lender opens this
                    screen to read. Two lines: the rate/period can wrap, the money
                    cannot be hidden (2026-09-17). */}
                <Text style={s.sub} numberOfLines={2}>
                  {e.rate}{e.rate_mode === 'rupees' ? '₹' : '%'} · {PERIOD_LABEL[e.period]}
                  {e.remaining < e.principal ? ` · ₹${e.remaining.toLocaleString('en-IN')} left` : ''}
                </Text>
              </View>
              {/* This column had no flex, so at font scale 1.5 it took whatever
                  width the amount wanted and the name column - which DOES carry
                  minWidth: 0 - shrank to a lone "…". Let it shrink, and let the
                  amount scale down inside it instead of starving the name. */}
              <View style={{ alignItems: 'flex-end', gap: 5, flexShrink: 1, minWidth: 0 }}>
                <Text style={s.amt} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.75}>{formatINR(e.principal)}</Text>
                <Pill label={sc.label} fg={sc.fg} bg={sc.bg} />
              </View>
            </TouchableOpacity>
          );
        })}
        {shown.length > 0 && <Text style={s.hint}>Long-press a ledger to delete (30-second undo on this screen)</Text>}
        <View style={{ height: 90 }} />
      </ScrollView>

      <TouchableOpacity style={[s.fab, { bottom: insets.bottom + 20 }]} activeOpacity={0.9} onPress={() => router.push('/finance/ledger/new')}>
        <Ionicons name="add" size={22} color={FIN.onBrand} />
        <Text style={s.fabTxt}>Add New Ledger</Text>
      </TouchableOpacity>

      {pendingDelete && (
        <Animated.View style={[s.snack, { bottom: insets.bottom + 84, opacity: snack, transform: [{ translateY: snack.interpolate({ inputRange: [0, 1], outputRange: [20, 0] }) }] }]}>
          <Text style={s.snackTxt}>Ledger deleted</Text>
          <TouchableOpacity onPress={undo} hitSlop={8}><Text style={s.snackBtn}>UNDO</Text></TouchableOpacity>
        </Animated.View>
      )}
    </View>
  );
}

const makeStyles = (FIN: FinancePalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  filterWrap: { paddingHorizontal: 16, paddingTop: 12, alignSelf: 'center', width: '100%', maxWidth: FIN.contentMax },
  body: { padding: 16, paddingTop: 12, alignSelf: 'center', width: '100%', maxWidth: FIN.contentMax },
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FIN.card, borderRadius: 14, padding: 14, marginBottom: 10, borderWidth: 1, borderColor: FIN.glassEdge, shadowColor: '#101828', shadowOpacity: 0.08, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 2 },
  avatar: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  name: { color: FIN.text, fontSize: 15, fontWeight: '700' },
  sub: { color: FIN.sub, fontSize: 12.5, marginTop: 2 },
  amt: { color: FIN.text, fontSize: 15, fontWeight: '800', ...TABULAR },
  hint: { color: FIN.faint, fontSize: 11.5, textAlign: 'center', marginTop: 8 },

  fab: { position: 'absolute', left: 16, right: 16, bottom: 20, flexDirection: 'row', gap: 8, backgroundColor: FIN.brandDeep, borderRadius: 14, paddingVertical: 15, alignItems: 'center', justifyContent: 'center', shadowColor: FIN.brandDeep, shadowOpacity: 0.35, shadowRadius: 10, shadowOffset: { width: 0, height: 4 }, elevation: 6 },
  fabTxt: { color: FIN.onBrand, fontSize: 15, fontWeight: '800' },

  snack: { position: 'absolute', left: 16, right: 16, bottom: 84, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: FIN.text, borderRadius: 12, paddingVertical: 13, paddingHorizontal: 16 },
  snackTxt: { color: FIN.cardSolid, fontSize: 14, fontWeight: '600' },
  snackBtn: { color: FIN.cardSolid, fontSize: 14, fontWeight: '800', letterSpacing: 0.5 },
});
