// components/finance/ui.tsx — shared UI primitives for the Vault Finance hub.
//
// One set of themed building blocks so every finance screen looks the same and
// screen files stay small. The hub's colours are decided here and nowhere else:
// `useFin()` gives the palette for the app's current theme, and every screen
// builds its styles from it with `useFinStyles(makeStyles)`.

import React, { useMemo } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet, StatusBar, Platform,
  type ViewStyle, type TextStyle, type KeyboardTypeOptions,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { FIN as FIN_LIGHT, type LedgerStatus } from '../../constants/financeTheme';
import { PALETTES } from '../../constants/theme';
import { useTheme } from '../../lib/theme';

type IconName = keyof typeof Ionicons.glyphMap;

// ── Palette ─────────────────────────────────────────────────────────
export type FinPalette = { readonly [K in keyof typeof FIN_LIGHT]: string } & {
  readonly isDark: boolean;
  /** Filled brand surfaces that carry white text (primary button, FAB). */
  readonly brandFill: string;
  /** Green and red surfaces that carry white text (totals card, badge). */
  readonly goodFill: string;
  readonly badFill: string;
  readonly heroFrom: string;
  readonly heroTo: string;
  readonly snackBg: string;
  readonly snackText: string;
  readonly snackAction: string;
};

/** The original light, lavender palette. */
const LIGHT: FinPalette = {
  ...FIN_LIGHT,
  isDark: false,
  brandFill: FIN_LIGHT.brandDeep,
  goodFill: FIN_LIGHT.good,
  badFill: FIN_LIGHT.bad,
  heroFrom: FIN_LIGHT.brandDeep,
  heroTo: FIN_LIGHT.brand,
  snackBg: '#171320',
  snackText: '#FFFFFF',
  snackAction: FIN_LIGHT.brand,
};

/**
 * Dark: the app's own dark surfaces and text, with the finance accents re-tuned
 * for them: lighter, so they read as text and icons on a dark card. A colour
 * that light no longer carries white text, which is why filled surfaces take
 * the `…Fill` tokens instead.
 */
const DARK: FinPalette = {
  brand:      FIN_LIGHT.brand,
  brandDeep:  '#B794E6',
  brandSoft:  'rgba(157,111,208,0.18)',
  accent:     FIN_LIGHT.accent,

  good:       '#18A84D',
  goodSoft:   'rgba(24,168,77,0.14)',
  bad:        '#F25C5C',
  badSoft:    'rgba(242,92,92,0.14)',
  warn:       '#D97706',
  warnSoft:   'rgba(217,119,6,0.14)',
  info:       '#4C8DF7',
  infoSoft:   'rgba(76,141,247,0.14)',

  bg:         PALETTES.dark.bg,
  card:       PALETTES.dark.card,
  card2:      '#1F2029',
  border:     'rgba(255,255,255,0.12)',
  line:       'rgba(255,255,255,0.07)',

  text:       PALETTES.dark.text,
  sub:        '#A7A3B5',
  faint:      '#7C788C',
  onBrand:    '#FFFFFF',

  isDark: true,
  brandFill: '#7A4BB8',
  goodFill: FIN_LIGHT.good,
  badFill: FIN_LIGHT.bad,
  heroFrom: FIN_LIGHT.brandDeep,
  heroTo: FIN_LIGHT.brand,
  snackBg: '#2B2C38',
  snackText: '#FFFFFF',
  snackAction: '#C3A6EC',
};

/** The finance palette for the app's current theme. */
export function useFin(): FinPalette {
  return useTheme().scheme === 'dark' ? DARK : LIGHT;
}

/** The palette plus the styles `make` builds from it. `make` must be declared
 *  at module level, so the styles are rebuilt only when the theme changes. */
export function useFinStyles<T>(make: (c: FinPalette) => T): { FIN: FinPalette; s: T } {
  const FIN = useFin();
  const s = useMemo(() => make(FIN), [FIN, make]);
  return { FIN, s };
}

export function statusColors(FIN: FinPalette): Record<LedgerStatus, { fg: string; bg: string; label: string }> {
  return {
    running:   { fg: FIN.good, bg: FIN.goodSoft, label: 'Running' },
    overdue:   { fg: FIN.bad,  bg: FIN.badSoft,  label: 'Overdue' },
    completed: { fg: FIN.sub,  bg: FIN.card2,    label: 'Completed' },
  };
}

// ── Screen chrome ───────────────────────────────────────────────────
/** Sets the status-bar icons for the hub's surface (dark icons on the light palette). */
export function FinStatusBar({ color }: { color?: string }) {
  const FIN = useFin();
  return <StatusBar barStyle={FIN.isDark ? 'light-content' : 'dark-content'} backgroundColor={color ?? FIN.card} />;
}

export function FinHeader({ title, right }: { title: string; right?: React.ReactNode }) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <View style={[s.header, { paddingTop: insets.top + 12 }]}>
      <FinStatusBar />
      <TouchableOpacity onPress={() => router.back()} hitSlop={10} style={s.hBtn} accessibilityRole="button" accessibilityLabel="Back">
        <Ionicons name="arrow-back" size={22} color={FIN.text} />
      </TouchableOpacity>
      <Text style={s.headerTitle} numberOfLines={1}>{title}</Text>
      <View style={s.hRight}>{right}</View>
    </View>
  );
}

/** The gap that ends a scrolling screen. It clears the system navigation bar,
 *  which the app draws under (edge to edge) and whose height differs by phone. */
export function EndSpace() {
  const insets = useSafeAreaInsets();
  return <View style={{ height: 30 + insets.bottom }} />;
}

export function Label({ children, hint }: { children: React.ReactNode; hint?: string }) {
  const { s } = useFinStyles(makeStyles);
  return <Text style={s.label}>{children}{hint ? <Text style={s.hint}>  {hint}</Text> : null}</Text>;
}

export function SectionTitle({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  const { s } = useFinStyles(makeStyles);
  return (
    <View style={s.sectionRow}>
      <Text style={s.sectionTitle}>{children}</Text>
      {action}
    </View>
  );
}

// ── Inputs ──────────────────────────────────────────────────────────
export function Field(props: {
  value: string; onChangeText: (t: string) => void; placeholder?: string;
  keyboardType?: KeyboardTypeOptions; multiline?: boolean; style?: ViewStyle | TextStyle | (ViewStyle | TextStyle)[];
}) {
  const { style, multiline, ...rest } = props;
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <TextInput
      {...rest}
      multiline={multiline}
      placeholderTextColor={FIN.faint}
      keyboardAppearance={FIN.isDark ? 'dark' : 'light'}
      style={[s.field, multiline && s.fieldMulti, style as any]}
    />
  );
}

export function DateField({ value, onPress, onClear }: { value: string; onPress: () => void; onClear?: () => void }) {
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <TouchableOpacity style={s.dateField} onPress={onPress} activeOpacity={0.85}>
      <Text style={[s.dateTxt, !value && { color: FIN.faint }]}>{value || 'dd/mm/yyyy'}</Text>
      {/* The Android system date dialog has no "clear" button (the iOS sheet does). */}
      {!!onClear && !!value && Platform.OS === 'android' && (
        <TouchableOpacity onPress={onClear} hitSlop={10} style={s.dateClear} accessibilityRole="button" accessibilityLabel="Clear date">
          <Text style={s.dateClearTxt}>Clear</Text>
        </TouchableOpacity>
      )}
      <View style={s.dateBtn}><Ionicons name="calendar" size={18} color="#fff" /></View>
    </TouchableOpacity>
  );
}

export function Segment<T extends string>({ options, value, onChange, small }: {
  options: { k: T; label: string }[]; value: T; onChange: (k: T) => void; small?: boolean;
}) {
  const { s } = useFinStyles(makeStyles);
  return (
    <View style={s.segment}>
      {options.map(o => {
        const active = value === o.k;
        return (
          <TouchableOpacity key={o.k} style={[s.segBtn, small && s.segBtnSm, active && s.segBtnOn]} onPress={() => onChange(o.k)} activeOpacity={0.85}>
            <Text style={[s.segTxt, small && { fontSize: 12 }, active && { color: '#fff' }]}>{o.label}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

export function Radio({ label, active, onPress }: { label: string; active: boolean; onPress: () => void }) {
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <TouchableOpacity style={s.radio} onPress={onPress} activeOpacity={0.85}>
      <View style={[s.radioDot, active && { borderColor: FIN.brand }]}>{active && <View style={s.radioInner} />}</View>
      <Text style={[s.radioLabel, active && { color: FIN.brandDeep, fontWeight: '700' }]}>{label}</Text>
    </TouchableOpacity>
  );
}

// ── Buttons ─────────────────────────────────────────────────────────
export function Btn({ label, onPress, kind = 'primary', icon, wide, style, disabled }: {
  label: string; onPress: () => void; kind?: 'primary' | 'ghost' | 'danger';
  icon?: IconName; wide?: boolean; style?: ViewStyle; disabled?: boolean;
}) {
  const { FIN, s } = useFinStyles(makeStyles);
  const ghost = kind === 'ghost';
  return (
    <TouchableOpacity
      style={[s.btn, wide && { flex: 1 }, ghost ? s.btnGhost : kind === 'danger' ? s.btnDanger : s.btnPrimary, disabled && { opacity: 0.55 }, style]}
      onPress={onPress} activeOpacity={0.88} disabled={disabled}
    >
      {icon && <Ionicons name={icon} size={16} color={ghost ? FIN.brandDeep : '#fff'} style={{ marginRight: 6 }} />}
      <Text style={[s.btnTxt, ghost && { color: FIN.brandDeep }]}>{label}</Text>
    </TouchableOpacity>
  );
}

// ── Cards / tiles ───────────────────────────────────────────────────
export function Card({ children, style }: { children: React.ReactNode; style?: ViewStyle }) {
  const { s } = useFinStyles(makeStyles);
  return <View style={[s.card, style]}>{children}</View>;
}

export function StatTile({ value, label, tone = 'plain' }: {
  value: string; label: string; tone?: 'plain' | 'good' | 'bad' | 'warn' | 'info' | 'brand';
}) {
  const { FIN, s } = useFinStyles(makeStyles);
  const c = tone === 'good' ? FIN.good : tone === 'bad' ? FIN.bad : tone === 'warn' ? FIN.warn
    : tone === 'info' ? FIN.info : tone === 'brand' ? FIN.brandDeep : FIN.text;
  return (
    <View style={s.tile}>
      <Text style={[s.tileVal, { color: c }]} numberOfLines={1} adjustsFontSizeToFit>{value}</Text>
      {/* Four tiles share a phone's width: a label wraps onto as many lines as it
          needs (longer translations, larger system fonts) and is never cut off. */}
      <Text style={s.tileLbl}>{label}</Text>
    </View>
  );
}

export function HeroCard({ children, colors }: { children: React.ReactNode; colors?: [string, string] }) {
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <LinearGradient colors={colors ?? [FIN.heroFrom, FIN.heroTo]} start={{ x: 0, y: 0 }} end={{ x: 1, y: 1 }} style={s.hero}>
      {children}
    </LinearGradient>
  );
}

export function Pill({ label, fg, bg }: { label: string; fg: string; bg: string }) {
  const { s } = useFinStyles(makeStyles);
  return <View style={[s.pill, { backgroundColor: bg }]}><Text style={[s.pillTxt, { color: fg }]}>{label}</Text></View>;
}

export function RowLine({ k, v, bold, tone }: { k: string; v: string; bold?: boolean; tone?: 'good' | 'bad' | 'warn' }) {
  const { FIN, s } = useFinStyles(makeStyles);
  const c = tone === 'good' ? FIN.good : tone === 'bad' ? FIN.bad : tone === 'warn' ? FIN.warn : FIN.text;
  return (
    <View style={s.rowLine}>
      <Text style={s.rowKey}>{k}</Text>
      <Text style={[s.rowVal, bold && { fontWeight: '800' }, { color: c }]}>{v}</Text>
    </View>
  );
}

export function QuickAction({ icon, label, onPress, colors }: {
  icon: IconName; label: string; onPress: () => void; colors?: [string, string];
}) {
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <TouchableOpacity style={s.qa} onPress={onPress} activeOpacity={0.85}>
      <LinearGradient colors={colors ?? [FIN.heroTo, FIN.heroFrom]} style={s.qaIcon}>
        <Ionicons name={icon} size={20} color="#fff" />
      </LinearGradient>
      <Text style={s.qaLbl} numberOfLines={2}>{label}</Text>
    </TouchableOpacity>
  );
}

export function EmptyState({ icon, title, sub }: { icon: IconName; title: string; sub?: string }) {
  const { FIN, s } = useFinStyles(makeStyles);
  return (
    <View style={s.empty}>
      <View style={s.emptyIcon}><Ionicons name={icon} size={26} color={FIN.faint} /></View>
      <Text style={s.emptyTitle}>{title}</Text>
      {sub ? <Text style={s.emptySub}>{sub}</Text> : null}
    </View>
  );
}

/** A ring around the percentage (the ring itself is always full). */
export function ProgressRing({ pct, size = 44 }: { pct: number; size?: number }) {
  const { s } = useFinStyles(makeStyles);
  const clamped = Math.max(0, Math.min(100, pct));
  return (
    <View style={[s.ring, { width: size, height: size, borderRadius: size / 2 }]}>
      <View style={[s.ringInner, { width: size - 10, height: size - 10, borderRadius: (size - 10) / 2 }]}>
        <Text style={s.ringTxt}>{Math.round(clamped)}%</Text>
      </View>
    </View>
  );
}

const makeStyles = (FIN: FinPalette) => StyleSheet.create({
  header: {
    flexDirection: 'row', alignItems: 'center', backgroundColor: FIN.card,
    paddingBottom: 12, paddingHorizontal: 6,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: FIN.border,
  },
  hBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { flex: 1, color: FIN.text, fontSize: 19, fontWeight: '800' },
  hRight: { minWidth: 40, alignItems: 'flex-end', paddingRight: 6, flexDirection: 'row', gap: 4 },

  label: { color: FIN.text, fontSize: 14, fontWeight: '700', marginTop: 14, marginBottom: 6 },
  hint: { color: FIN.faint, fontSize: 12, fontWeight: '400' },
  sectionRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 20, marginBottom: 10 },
  sectionTitle: { color: FIN.text, fontSize: 16, fontWeight: '800' },

  field: { backgroundColor: FIN.card, borderWidth: 1, borderColor: FIN.border, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 12, fontSize: 15, color: FIN.text },
  fieldMulti: { height: 88, textAlignVertical: 'top' },

  dateField: { flexDirection: 'row', alignItems: 'center', backgroundColor: FIN.card, borderWidth: 1, borderColor: FIN.border, borderRadius: 10, overflow: 'hidden' },
  dateTxt: { flex: 1, paddingHorizontal: 12, fontSize: 15, color: FIN.text },
  dateClear: { paddingHorizontal: 12, paddingVertical: 8 },
  dateClearTxt: { color: FIN.bad, fontSize: 13, fontWeight: '700' },
  dateBtn: { backgroundColor: FIN.brandFill, paddingVertical: 13, paddingHorizontal: 22, alignItems: 'center', justifyContent: 'center' },

  segment: { flexDirection: 'row', backgroundColor: FIN.card, borderRadius: 10, borderWidth: 1, borderColor: FIN.border, overflow: 'hidden' },
  segBtn: { flex: 1, paddingVertical: 11, alignItems: 'center', justifyContent: 'center' },
  segBtnSm: { paddingVertical: 8 },
  segBtnOn: { backgroundColor: FIN.brand },
  segTxt: { color: FIN.sub, fontSize: 14, fontWeight: '700' },

  radio: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  radioDot: { width: 20, height: 20, borderRadius: 10, borderWidth: 2, borderColor: FIN.faint, alignItems: 'center', justifyContent: 'center' },
  radioInner: { width: 10, height: 10, borderRadius: 5, backgroundColor: FIN.brand },
  radioLabel: { color: FIN.text, fontSize: 15 },

  btn: { flexDirection: 'row', borderRadius: 10, paddingVertical: 13, paddingHorizontal: 22, alignItems: 'center', justifyContent: 'center' },
  btnPrimary: { backgroundColor: FIN.brandFill },
  btnGhost: { backgroundColor: FIN.brandSoft, borderWidth: 1, borderColor: FIN.brand },
  btnDanger: { backgroundColor: FIN.badFill },
  btnTxt: { color: '#fff', fontSize: 15, fontWeight: '800' },

  card: { backgroundColor: FIN.card, borderRadius: 14, padding: 16, borderWidth: 1, borderColor: FIN.border },
  tile: { flex: 1, backgroundColor: FIN.card, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 8, borderWidth: 1, borderColor: FIN.border, minWidth: 0 },
  tileVal: { fontSize: 20, fontWeight: '800', letterSpacing: -0.4 },
  tileLbl: { color: FIN.sub, fontSize: 11.5, lineHeight: 15, marginTop: 3 },

  hero: { borderRadius: 16, padding: 18 },

  pill: { paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999 },
  pillTxt: { fontSize: 10.5, fontWeight: '800', letterSpacing: 0.2 },

  rowLine: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 8, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: FIN.line },
  rowKey: { color: FIN.sub, fontSize: 14 },
  rowVal: { color: FIN.text, fontSize: 15, fontWeight: '600' },

  qa: { alignItems: 'center', width: '22%' },
  qaIcon: { width: 52, height: 52, borderRadius: 16, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  qaLbl: { color: FIN.sub, fontSize: 11, lineHeight: 14, fontWeight: '600', textAlign: 'center' },

  empty: { alignItems: 'center', paddingVertical: 40, gap: 6 },
  emptyIcon: { width: 56, height: 56, borderRadius: 28, backgroundColor: FIN.card2, alignItems: 'center', justifyContent: 'center', marginBottom: 6 },
  emptyTitle: { color: FIN.text, fontSize: 15, fontWeight: '700' },
  emptySub: { color: FIN.sub, fontSize: 13, textAlign: 'center', paddingHorizontal: 30 },

  ring: { backgroundColor: FIN.brand, alignItems: 'center', justifyContent: 'center' },
  ringInner: { backgroundColor: FIN.card, alignItems: 'center', justifyContent: 'center' },
  ringTxt: { fontSize: 11, fontWeight: '800', color: FIN.text },
});
