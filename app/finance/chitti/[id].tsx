// app/finance/chitti/[id].tsx — Chitti group detail: members, manual collections
// (each installment marked paid/pending/overdue) and auction results.

import React, { useCallback, useMemo, useRef, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity, TextInput, Alert } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { FinHeader, HeroCard, Segment, StatTile, Field, Btn, EmptyState, useFinStyles, type FinPalette } from '../../../components/finance/ui';
import { LoadError } from '../../../components/ui/LoadError';
import KeyboardAvoid from '../../../components/ui/KeyboardAvoid';
import { addMonths, startOfDay } from '../../../components/finance/calc';
import { inrShort, fmtDate, num } from '../../../utils/financeFormat';
import { formatINR } from '../../../utils/interest';
import {
  getGroup, deleteGroup, insertMember, listMembers, deleteMember,
  markCollection, listCollections, recordAuction, listAuctions, deleteAuction,
  type ChittiGroup, type ChittiMember, type ChittiCollection, type CollectionStatus, type ChittiAuction,
} from '../../../db/chitti';
import { friendlyError } from '../../../lib/friendlyError';

type Tab = 'members' | 'collections' | 'auctions';
const CYCLE: CollectionStatus[] = ['pending', 'paid', 'overdue'];
const colMeta = (FIN: FinPalette): Record<CollectionStatus, { fg: string; bg: string; label: string; icon: keyof typeof Ionicons.glyphMap }> => ({
  paid:    { fg: FIN.good, bg: FIN.goodSoft, label: 'Paid',    icon: 'checkmark-circle' },
  pending: { fg: FIN.warn, bg: FIN.warnSoft, label: 'Pending', icon: 'ellipse-outline' },
  overdue: { fg: FIN.bad,  bg: FIN.badSoft,  label: 'Overdue', icon: 'alert-circle' },
});

export default function ChittiDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const { FIN, s } = useFinStyles(makeStyles);
  const [g, setG] = useState<ChittiGroup | null>(null);
  const [load, setLoad] = useState<'loading' | 'ready' | 'missing' | 'failed'>('loading');
  const [tab, setTab] = useState<Tab>('members');
  const [members, setMembers] = useState<ChittiMember[]>([]);
  const [collections, setCollections] = useState<ChittiCollection[]>([]);
  const [auctions, setAuctions] = useState<ChittiAuction[]>([]);
  const [month, setMonth] = useState(1);
  const [newMember, setNewMember] = useState('');

  // auction form
  const [winnerId, setWinnerId] = useState<string | null>(null);
  const [bid, setBid] = useState('');
  const [commission, setCommission] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  const reload = useCallback(() => {
    if (!id) { setLoad('missing'); return; }
    Promise.all([getGroup(id), listMembers(id), listCollections(id), listAuctions(id)])
      .then(([group, mem, col, auc]) => {
        setG(group); setMembers(mem); setCollections(col); setAuctions(auc);
        setLoad(group ? 'ready' : 'missing');
      })
      .catch(() => setLoad('failed'));
  }, [id]);
  useFocusEffect(reload);

  const statusFor = useCallback(
    (memberId: string): CollectionStatus => collections.find(c => c.member_id === memberId && c.month === month)?.status ?? 'pending',
    [collections, month],
  );

  const paidThisMonth = useMemo(
    () => members.filter(m => statusFor(m.id) === 'paid').length,
    [members, statusFor],
  );

  if (!g) return (
    <View style={s.screen}>
      <FinHeader title="Chitti Group" />
      {load === 'missing' && <EmptyState icon="people-outline" title="Group not found" sub="It may have been deleted." />}
      {load === 'failed' && <LoadError fallback="Couldn't load this group." onRetry={reload} />}
    </View>
  );
  const COL_META = colMeta(FIN);
  // capped, so a group saved with a mistyped duration can still be opened (and deleted)
  const months = Array.from({ length: Math.max(1, Math.min(g.duration, 600)) }, (_, i) => i + 1);

  // One write at a time: a double-tap must not add a member or record an auction twice.
  const guard = async (fn: () => Promise<void>) => {
    if (lock.current) return;
    lock.current = true; setBusy(true);
    try { await fn(); }
    catch (e) { Alert.alert('Could not save', friendlyError(e, "Couldn't save that change. Please try again.")); }
    finally { lock.current = false; setBusy(false); }
  };

  const addMember = () => guard(async () => {
    if (!newMember.trim()) return;
    // after a removal the count is no longer the highest number in use
    await insertMember({ group_id: g.id, name: newMember.trim(), phone: null, number: members.reduce((n, m) => Math.max(n, m.number), 0) + 1 });
    setNewMember('');
    reload();
  });

  const cycleStatus = (m: ChittiMember) => guard(async () => {
    const cur = statusFor(m.id);
    const next = CYCLE[(CYCLE.indexOf(cur) + 1) % CYCLE.length];
    await markCollection(g.id, m.id, month, g.installment, next);
    reload();
  });

  const saveAuction = (winner: ChittiMember, b: number, c: number) => guard(async () => {
    await recordAuction(g, month, winner.id, winner.name, b, c);
    setBid(''); setCommission(''); setWinnerId(null);
    reload();
  });
  const submitAuction = () => {
    const b = num(bid), c = num(commission) || 0;
    const winner = members.find(m => m.id === winnerId);
    if (!winner) return Alert.alert('Winner', 'Select the winning member.');
    if (!(b > 0)) return Alert.alert('Winning bid', 'Enter the winning bid amount.');
    if (c < 0) return Alert.alert('Commission', 'The commission cannot be negative.');
    // a month holds one auction: recording it again overwrites the earlier result
    const earlier = auctions.find(a => a.month === month);
    if (!earlier) return saveAuction(winner, b, c);
    Alert.alert('Replace auction?', `Month ${month} already has an auction won by ${earlier.winner_name}. Replace it?`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Replace', style: 'destructive', onPress: () => saveAuction(winner, b, c) },
    ]);
  };
  const previewDividend = () => {
    const b = num(bid), c = num(commission) || 0;
    if (!(b > 0)) return 0;
    return Math.max(0, b - c) / (g.members || 1);
  };

  const onDelete = () => Alert.alert('Delete group?', `Delete ${g.name} and all its members/collections?`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Delete', style: 'destructive', onPress: () => guard(async () => { await deleteGroup(g.id); router.back(); }) },
  ]);

  const onDeleteMember = (m: ChittiMember) => Alert.alert('Remove member?', `Remove ${m.name} from ${g.name}?`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Delete', style: 'destructive', onPress: () => guard(async () => { await deleteMember(m.id); reload(); }) },
  ]);

  const onDeleteAuction = (a: ChittiAuction) => Alert.alert('Delete auction?', `Delete the month ${a.month} auction won by ${a.winner_name}?`, [
    { text: 'Cancel', style: 'cancel' },
    { text: 'Delete', style: 'destructive', onPress: () => guard(async () => { await deleteAuction(a.id); reload(); }) },
  ]);

  // One auction a month for the group's duration, the first a month after it starts.
  const today = startOfDay(Date.now());
  let auctionDay = addMonths(g.start_date, Math.max(1, g.duration));
  let auctionNext = false;
  for (let k = 1; k <= g.duration; k++) {
    const at = addMonths(g.start_date, k);
    if (startOfDay(at) >= today) { auctionDay = at; auctionNext = true; break; }
  }

  return (
    <View style={s.screen}>
      <FinHeader title={g.name} right={
        <TouchableOpacity onPress={onDelete} hitSlop={8} accessibilityRole="button" accessibilityLabel="Delete group"><Ionicons name="trash-outline" size={20} color={FIN.bad} /></TouchableOpacity>
      } />
      <KeyboardAvoid style={{ flex: 1 }}>
      <ScrollView contentContainerStyle={s.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
        <HeroCard>
          <Text style={s.heroLabel}>CHIT VALUE</Text>
          <Text style={s.heroVal}>{inrShort(g.chit_value)}</Text>
          <View style={s.heroFoot}>
            <Text style={s.heroFootTxt}>Installment {inrShort(g.installment)}</Text>
            <Text style={s.heroFootTxt}>{auctionNext ? 'Next auction' : 'Last auction'} {fmtDate(auctionDay)}</Text>
          </View>
        </HeroCard>

        <View style={s.tileRow}>
          <StatTile value={String(members.length)} label={`of ${g.members} members`} tone="brand" />
          <StatTile value={String(paidThisMonth)} label={`Paid · month ${month}`} tone="good" />
          <StatTile value={String(members.length - paidThisMonth)} label={`Not paid · month ${month}`} tone="warn" />
        </View>

        <View style={{ marginTop: 16 }}>
          <Segment<Tab> options={[{ k: 'members', label: 'Members' }, { k: 'collections', label: 'Collections' }, { k: 'auctions', label: 'Auctions' }]} value={tab} onChange={setTab} small />
        </View>

        {tab === 'members' ? (
          <>
            {/* @members */}
            <View style={s.addRow}>
              <TextInput style={s.addInput} value={newMember} onChangeText={setNewMember} placeholder="Add member name" placeholderTextColor={FIN.faint} keyboardAppearance={FIN.isDark ? 'dark' : 'light'} onSubmitEditing={addMember} returnKeyType="done" />
              <TouchableOpacity style={s.addBtn} onPress={addMember} accessibilityRole="button" accessibilityLabel="Add member"><Ionicons name="add" size={22} color="#fff" /></TouchableOpacity>
            </View>
            {members.length === 0 ? <Text style={s.empty}>No members yet — add them above.</Text> : members.map(m => (
              <View key={m.id} style={s.memRow}>
                <View style={s.memNum}><Text style={s.memNumTxt}>{m.number}</Text></View>
                <Text style={s.memName}>{m.name}</Text>
                <TouchableOpacity onPress={() => onDeleteMember(m)} hitSlop={8}>
                  <Ionicons name="close" size={16} color={FIN.faint} />
                </TouchableOpacity>
              </View>
            ))}
          </>
        ) : tab === 'collections' ? (
          <>
            {/* Month selector */}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.monthRow}>
              {months.map(mn => (
                <TouchableOpacity key={mn} style={[s.monthChip, month === mn && s.monthChipOn]} onPress={() => setMonth(mn)}>
                  <Text style={[s.monthTxt, month === mn && { color: '#fff' }]}>M{mn}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
            {members.length === 0 ? <Text style={s.empty}>Add members first to record collections.</Text> : members.map(m => {
              const st = statusFor(m.id);
              const meta = COL_META[st];
              return (
                <TouchableOpacity key={m.id} style={s.memRow} activeOpacity={0.85} onPress={() => cycleStatus(m)}>
                  <View style={s.memNum}><Text style={s.memNumTxt}>{m.number}</Text></View>
                  <Text style={s.memName}>{m.name}</Text>
                  <View style={[s.colPill, { backgroundColor: meta.bg }]}>
                    <Ionicons name={meta.icon} size={13} color={meta.fg} />
                    <Text style={[s.colTxt, { color: meta.fg }]}>{meta.label}</Text>
                  </View>
                </TouchableOpacity>
              );
            })}
            {members.length > 0 && <Text style={s.hint}>Tap a row to cycle Pending → Paid → Overdue</Text>}
          </>
        ) : (
          <>
            {/* @auctions */}
            {members.length === 0 ? <Text style={s.empty}>Add members first to record auctions.</Text> : (
              <View style={s.auctionForm}>
                <Text style={s.formLabel}>Record auction · Month {month}</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.monthRow}>
                  {months.map(mn => (
                    <TouchableOpacity key={mn} style={[s.monthChip, month === mn && s.monthChipOn]} onPress={() => setMonth(mn)}>
                      <Text style={[s.monthTxt, month === mn && { color: '#fff' }]}>M{mn}</Text>
                    </TouchableOpacity>
                  ))}
                </ScrollView>
                <Text style={s.formLabel}>Winner</Text>
                <View style={s.winnerWrap}>
                  {members.map(m => (
                    <TouchableOpacity key={m.id} style={[s.winnerChip, winnerId === m.id && s.winnerChipOn]} onPress={() => setWinnerId(m.id)}>
                      <Text style={[s.winnerTxt, winnerId === m.id && { color: '#fff' }]}>{m.name}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
                <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                  <View style={{ flex: 1 }}><Text style={s.formLabel}>Winning bid</Text><Field value={bid} onChangeText={setBid} placeholder="₹ 0" keyboardType="numeric" /></View>
                  <View style={{ flex: 1 }}><Text style={s.formLabel}>Commission</Text><Field value={commission} onChangeText={setCommission} placeholder="₹ 0" keyboardType="numeric" /></View>
                </View>
                <Text style={s.dividendHint}>Dividend / member ≈ {formatINR(previewDividend())}</Text>
                <View style={{ marginTop: 10 }}><Btn label="Record Auction" icon="hammer-outline" onPress={submitAuction} wide disabled={busy} /></View>
              </View>
            )}

            {auctions.length > 0 && <Text style={[s.formLabel, { marginTop: 18 }]}>Auction history</Text>}
            {auctions.map(a => (
              <View key={a.id} style={s.auctionRow}>
                <View style={s.aMonth}><Text style={s.aMonthTxt}>M{a.month}</Text></View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={s.aWinner} numberOfLines={1}>{a.winner_name}</Text>
                  <Text style={s.aSub}>Bid {formatINR(a.winning_bid)} · Commission {formatINR(a.commission)}</Text>
                  <Text style={s.aDiv}>Dividend/member {formatINR(a.dividend)}</Text>
                </View>
                <TouchableOpacity onPress={() => onDeleteAuction(a)} hitSlop={8}><Ionicons name="close" size={16} color={FIN.faint} /></TouchableOpacity>
              </View>
            ))}
          </>
        )}
        <View style={{ height: 30 }} />
      </ScrollView>
      </KeyboardAvoid>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  heroLabel: { color: 'rgba(255,255,255,0.85)', fontSize: 10.5, fontWeight: '700', letterSpacing: 0.8 },
  heroVal: { color: '#fff', fontSize: 28, fontWeight: '800', marginTop: 6 },
  heroFoot: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 12, paddingTop: 12, borderTopWidth: 1, borderTopColor: 'rgba(255,255,255,0.2)' },
  heroFootTxt: { color: 'rgba(255,255,255,0.9)', fontSize: 12, fontWeight: '600' },
  tileRow: { flexDirection: 'row', gap: 8, marginTop: 12 },

  addRow: { flexDirection: 'row', gap: 8, marginTop: 16 },
  addInput: { flex: 1, backgroundColor: FIN.card, borderWidth: 1, borderColor: FIN.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 11, fontSize: 15, color: FIN.text },
  addBtn: { width: 48, borderRadius: 10, backgroundColor: FIN.brandFill, alignItems: 'center', justifyContent: 'center' },

  memRow: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginTop: 10, borderWidth: 1, borderColor: FIN.border },
  memNum: { width: 26, height: 26, borderRadius: 13, backgroundColor: FIN.brandSoft, alignItems: 'center', justifyContent: 'center' },
  memNumTxt: { color: FIN.brandDeep, fontSize: 12, fontWeight: '800' },
  memName: { flex: 1, color: FIN.text, fontSize: 15, fontWeight: '600' },

  monthRow: { gap: 8, paddingVertical: 14 },
  monthChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, borderWidth: 1, borderColor: FIN.border, backgroundColor: FIN.card },
  monthChipOn: { backgroundColor: FIN.brand, borderColor: FIN.brand },
  monthTxt: { color: FIN.sub, fontSize: 13, fontWeight: '700' },

  colPill: { flexDirection: 'row', alignItems: 'center', gap: 4, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999 },
  colTxt: { fontSize: 11.5, fontWeight: '800' },

  empty: { color: FIN.sub, fontSize: 13, textAlign: 'center', paddingVertical: 24 },
  hint: { color: FIN.faint, fontSize: 11.5, textAlign: 'center', marginTop: 10 },

  auctionForm: { backgroundColor: FIN.card, borderRadius: 14, padding: 14, marginTop: 14, borderWidth: 1, borderColor: FIN.border },
  formLabel: { color: FIN.text, fontSize: 13, fontWeight: '700', marginBottom: 6, marginTop: 4 },
  winnerWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 7 },
  winnerChip: { paddingHorizontal: 12, paddingVertical: 7, borderRadius: 999, borderWidth: 1, borderColor: FIN.border, backgroundColor: FIN.card2 },
  winnerChipOn: { backgroundColor: FIN.brand, borderColor: FIN.brand },
  winnerTxt: { color: FIN.sub, fontSize: 12.5, fontWeight: '700' },
  dividendHint: { color: FIN.brandDeep, fontSize: 12.5, fontWeight: '700', marginTop: 10 },

  auctionRow: { flexDirection: 'row', alignItems: 'center', gap: 12, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginTop: 10, borderWidth: 1, borderColor: FIN.border },
  aMonth: { width: 34, height: 34, borderRadius: 10, backgroundColor: FIN.brandSoft, alignItems: 'center', justifyContent: 'center' },
  aMonthTxt: { color: FIN.brandDeep, fontSize: 12, fontWeight: '800' },
  aWinner: { color: FIN.text, fontSize: 14.5, fontWeight: '700' },
  aSub: { color: FIN.sub, fontSize: 12, marginTop: 2 },
  aDiv: { color: FIN.good, fontSize: 12, fontWeight: '700', marginTop: 2 },
});
