// components/ui/DatePicker.tsx
// One date / time picker for both platforms.
//
//   const picker = useDatePicker();
//   ...
//   picker.open({ value: new Date(), mode: 'date', onPick: (d) => setDate(d) });
//   ...
//   return (<>{screen}{picker.element}</>);     // render `element` once
//
// Why it exists: screens called `DateTimePickerAndroid.open` directly, which
// does nothing at all on iOS, and several treated a cancelled Android dialog as
// a pick (so Cancel still changed the date). Here `onPick` runs only when the
// user confirms; `onClear`, if given, adds a way to remove an optional date.
import React, { useCallback, useMemo, useState } from 'react';
import { Modal, Platform, Pressable, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import DateTimePicker, { DateTimePickerAndroid } from '@react-native-community/datetimepicker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../../lib/theme';

export type DatePickMode = 'date' | 'time' | 'datetime';

export interface DatePickOptions {
  value?: Date | number | null;
  mode?: DatePickMode;
  minimumDate?: Date;
  maximumDate?: Date;
  /** Called only when the user confirms a value. */
  onPick: (d: Date) => void;
  /** When set, the picker offers "Clear" (iOS sheet) and reports it here. */
  onClear?: () => void;
  title?: string;
}

function toDate(v: Date | number | null | undefined): Date {
  if (v instanceof Date && !isNaN(v.getTime())) return v;
  if (typeof v === 'number' && isFinite(v)) return new Date(v);
  return new Date();
}

export function useDatePicker(): { open: (o: DatePickOptions) => void; element: React.ReactElement | null } {
  const { colors, scheme } = useTheme();
  const insets = useSafeAreaInsets();
  const [ios, setIos] = useState<(DatePickOptions & { draft: Date }) | null>(null);

  const open = useCallback((o: DatePickOptions) => {
    const start = toDate(o.value);
    const mode = o.mode ?? 'date';
    if (Platform.OS === 'android') {
      const ask = (m: 'date' | 'time', value: Date, done: (d: Date) => void) => {
        DateTimePickerAndroid.open({
          value, mode: m, is24Hour: false,
          minimumDate: o.minimumDate, maximumDate: o.maximumDate,
          // `dismissed` (Cancel / Back / tap outside) must not count as a pick.
          onChange: (ev, d) => { if (ev?.type === 'set' && d) done(d); },
        });
      };
      if (mode === 'datetime') {
        ask('date', start, (day) => {
          const base = new Date(day);
          base.setHours(start.getHours(), start.getMinutes(), 0, 0);
          ask('time', base, (t) => {
            const out = new Date(day);
            out.setHours(t.getHours(), t.getMinutes(), 0, 0);
            o.onPick(out);
          });
        });
      } else {
        ask(mode, start, o.onPick);
      }
      return;
    }
    if (Platform.OS === 'ios') { setIos({ ...o, draft: start }); return; }
    // Web / other: no native picker — nothing to show.
  }, []);

  const element = useMemo(() => {
    if (Platform.OS !== 'ios' || !ios) return null;
    const close = () => setIos(null);
    return (
      <Modal visible transparent animationType="slide" onRequestClose={close}>
        <Pressable style={s.scrim} onPress={close} />
        <View style={[s.sheet, { backgroundColor: colors.surfaceSolid, borderColor: colors.border, paddingBottom: insets.bottom + 8 }]}>
          <View style={[s.bar, { borderBottomColor: colors.border }]}>
            <TouchableOpacity onPress={close} hitSlop={10}><Text style={[s.barBtn, { color: colors.textDim }]}>Cancel</Text></TouchableOpacity>
            <Text style={[s.title, { color: colors.text }]} numberOfLines={1}>{ios.title ?? ''}</Text>
            <View style={s.right}>
              {!!ios.onClear && (
                <TouchableOpacity onPress={() => { const f = ios.onClear!; close(); f(); }} hitSlop={10}>
                  <Text style={[s.barBtn, { color: colors.danger }]}>Clear</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity onPress={() => { const f = ios.onPick; const d = ios.draft; close(); f(d); }} hitSlop={10}>
                <Text style={[s.barBtn, { color: colors.primary, fontWeight: '800' }]}>Done</Text>
              </TouchableOpacity>
            </View>
          </View>
          <DateTimePicker
            value={ios.draft}
            mode={ios.mode ?? 'date'}
            display="spinner"
            themeVariant={scheme === 'dark' ? 'dark' : 'light'}
            minimumDate={ios.minimumDate}
            maximumDate={ios.maximumDate}
            onChange={(_e, d) => { if (d) setIos(cur => (cur ? { ...cur, draft: d } : cur)); }}
          />
        </View>
      </Modal>
    );
  }, [ios, colors, scheme, insets.bottom]);

  return { open, element };
}

const s = StyleSheet.create({
  scrim: { ...StyleSheet.absoluteFillObject, backgroundColor: 'rgba(0,0,0,0.45)' },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, borderTopLeftRadius: 20, borderTopRightRadius: 20, borderTopWidth: 1 },
  bar:   { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth },
  right: { flexDirection: 'row', alignItems: 'center', gap: 18 },
  title: { flex: 1, textAlign: 'center', fontSize: 15, fontWeight: '700', marginHorizontal: 8 },
  barBtn:{ fontSize: 15, fontWeight: '600' },
});

export default useDatePicker;
