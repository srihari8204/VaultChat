// app/finance/calendar.tsx — month calendar aggregating every finance due date:
// open ledgers' end dates, chitti auction dates and reminders.

import React, { useCallback, useMemo, useState } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useFocusEffect } from 'expo-router';
import { FinHeader, EmptyState, useFinStyles, type FinPalette } from '../../components/finance/ui';
import { LoadError } from '../../components/ui/LoadError';
import { useMe } from '../../components/finance/useMe';
import { fmtDate, fmtDateTime } from '../../utils/financeFormat';
import { listLedger, type LedgerEntry } from '../../db/ledger';
import { listReminders, type Reminder } from '../../db/reminders';
import { listGroups, type ChittiGroup } from '../../db/chitti';
import { addMonths, occursOn } from '../../components/finance/calc';

/** `timed` events carry a time of day worth showing; the others are dates. */
interface Ev { at: number; label: string; tone: 'good' | 'bad' | 'warn' | 'brand'; timed?: boolean; }
const WD = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MON = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dayKey = (ms: number) => { const d = new Date(ms); return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`; };

export default function FinanceCalendar() {
  const me = useMe();
  const { FIN, s } = useFinStyles(makeStyles);
  const today = new Date();
  const [year, setYear] = useState(today.getFullYear());
  const [monthIdx, setMonthIdx] = useState(today.getMonth());
  const [selected, setSelected] = useState<number>(today.getDate());
  const [data, setData] = useState<{ ledgers: LedgerEntry[]; reminders: Reminder[]; groups: ChittiGroup[] }>({ ledgers: [], reminders: [], groups: [] });
  const [err, setErr] = useState<unknown>(null);

  const reload = useCallback(() => {
    if (!me) return;
    Promise.all([listLedger(me.id), listReminders(me.id), listGroups(me.id)])
      .then(([ledgers, reminders, groups]) => { setData({ ledgers, reminders, groups }); setErr(null); })
      .catch(setErr);
  }, [me]);
  useFocusEffect(reload);

  // The shown month's events by day.
  const byDay = useMemo(() => {
    const map: Record<string, Ev[]> = {};
    const add = (e: Ev) => {
      const d = new Date(e.at);
      if (d.getFullYear() === year && d.getMonth() === monthIdx) (map[dayKey(e.at)] ??= []).push(e);
    };
    // a settled ledger has nothing left to fall due
    for (const l of data.ledgers) {
      if (l.end_date != null && l.status !== 'completed') add({ at: l.end_date, label: `${l.name} — ${l.direction === 'lend' ? 'due back' : 'to repay'}`, tone: l.direction === 'lend' ? 'good' : 'bad' });
    }
    const days = new Date(year, monthIdx + 1, 0).getDate();
    for (const r of data.reminders) {
      if (r.status !== 'active') continue;
      if (r.freq === 'once') { add({ at: r.next_at, label: r.title, tone: 'warn', timed: true }); continue; }
      // A repeating reminder is on every day it alerts, from when it was set up.
      const a = new Date(r.next_at);
      for (let d = 1; d <= days; d++) {
        const at = new Date(year, monthIdx, d, a.getHours(), a.getMinutes()).getTime();
        if (at >= r.created_at && occursOn(r.freq, r.next_at, at)) add({ at, label: r.title, tone: 'warn', timed: true });
      }
    }
    // One auction a month for the group's duration, the first a month after it starts.
    for (const g of data.groups) {
      if (g.status !== 'active') continue;
      for (let k = 1; k <= Math.min(g.duration, 600); k++) add({ at: addMonths(g.start_date, k), label: `${g.name} — auction M${k}`, tone: 'brand' });
    }
    return map;
  }, [data, year, monthIdx]);

  // build the month grid (Mon-first)
  const cells = useMemo(() => {
    const first = new Date(year, monthIdx, 1);
    const startDow = (first.getDay() + 6) % 7; // Mon=0
    const days = new Date(year, monthIdx + 1, 0).getDate();
    const arr: (number | null)[] = Array(startDow).fill(null);
    for (let d = 1; d <= days; d++) arr.push(d);
    while (arr.length % 7 !== 0) arr.push(null);
    return arr;
  }, [year, monthIdx]);

  const step = (dir: -1 | 1) => {
    let m = monthIdx + dir, y = year;
    if (m < 0) { m = 11; y -= 1; } if (m > 11) { m = 0; y += 1; }
    setMonthIdx(m); setYear(y); setSelected(1);
  };

  const selectedKey = `${year}-${monthIdx}-${selected}`;
  const dayEvents = [...(byDay[selectedKey] ?? [])].sort((a, b) => a.at - b.at);
  const toneColor = (t: Ev['tone']) => t === 'good' ? FIN.good : t === 'bad' ? FIN.bad : t === 'brand' ? FIN.brandDeep : FIN.warn;

  return (
    <View style={s.screen}>
      <FinHeader title="Calendar" />
      <ScrollView contentContainerStyle={s.body} showsVerticalScrollIndicator={false}>
        <View style={s.monthHead}>
          <TouchableOpacity onPress={() => step(-1)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Previous month"><Ionicons name="chevron-back" size={22} color={FIN.text} /></TouchableOpacity>
          <Text style={s.monthTitle}>{MON[monthIdx]} {year}</Text>
          <TouchableOpacity onPress={() => step(1)} hitSlop={10} accessibilityRole="button" accessibilityLabel="Next month"><Ionicons name="chevron-forward" size={22} color={FIN.text} /></TouchableOpacity>
        </View>

        <View style={s.wdRow}>{WD.map(w => <Text key={w} style={s.wd}>{w}</Text>)}</View>
        <View style={s.grid}>
          {cells.map((d, i) => {
            if (d === null) return <View key={i} style={s.cell} />;
            const key = `${year}-${monthIdx}-${d}`;
            const has = !!byDay[key];
            const isToday = d === today.getDate() && monthIdx === today.getMonth() && year === today.getFullYear();
            const isSel = d === selected;
            return (
              <TouchableOpacity key={i} style={s.cell} onPress={() => setSelected(d)}>
                <View style={[s.dayWrap, isSel && s.daySel, isToday && !isSel && s.dayToday]}>
                  <Text style={[s.dayTxt, isSel && { color: '#fff' }]}>{d}</Text>
                </View>
                {has && <View style={s.evDot} />}
              </TouchableOpacity>
            );
          })}
        </View>

        <Text style={s.section}>{MON[monthIdx]} {selected} · {dayEvents.length} event{dayEvents.length === 1 ? '' : 's'}</Text>
        {err ? (
          <LoadError error={err} fallback="Couldn't load your finance dates." onRetry={reload} />
        ) : dayEvents.length === 0 ? (
          <EmptyState icon="calendar-outline" title="Nothing due" sub="No finance events on this day." />
        ) : dayEvents.map((e, i) => (
          <View key={i} style={s.evRow}>
            <View style={[s.evBar, { backgroundColor: toneColor(e.tone) }]} />
            <View style={{ flex: 1 }}>
              <Text style={s.evLabel}>{e.label}</Text>
              <Text style={s.evTime}>{e.timed ? fmtDateTime(e.at) : fmtDate(e.at)}</Text>
            </View>
          </View>
        ))}
        <View style={{ height: 30 }} />
      </ScrollView>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: FIN.bg },
  body: { padding: 16 },
  monthHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 6 },
  monthTitle: { color: FIN.text, fontSize: 18, fontWeight: '800' },
  wdRow: { flexDirection: 'row', marginTop: 10 },
  wd: { flex: 1, textAlign: 'center', color: FIN.faint, fontSize: 11, fontWeight: '700' },
  grid: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 6 },
  cell: { width: `${100 / 7}%`, aspectRatio: 1, alignItems: 'center', justifyContent: 'center' },
  dayWrap: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  daySel: { backgroundColor: FIN.brand },
  dayToday: { borderWidth: 1.5, borderColor: FIN.brand },
  dayTxt: { color: FIN.text, fontSize: 14, fontWeight: '600' },
  evDot: { width: 5, height: 5, borderRadius: 3, marginTop: 2, backgroundColor: FIN.brand },
  section: { color: FIN.text, fontSize: 15, fontWeight: '800', marginTop: 18, marginBottom: 12 },
  evRow: { flexDirection: 'row', gap: 12, backgroundColor: FIN.card, borderRadius: 12, padding: 13, marginBottom: 9, borderWidth: 1, borderColor: FIN.border },
  evBar: { width: 4, borderRadius: 2 },
  evLabel: { color: FIN.text, fontSize: 14, fontWeight: '700' },
  evTime: { color: FIN.sub, fontSize: 12, marginTop: 2 },
});
