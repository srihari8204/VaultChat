// components/ui/KeyboardAvoid.tsx
// Drop-in replacement for <KeyboardAvoidingView>.
//
// iOS keeps the stock component. On Android the app is edge-to-edge, so the
// window does not resize for the keyboard and every form that relied on that
// had its lower fields and Save button covered. Here the view measures where
// it really sits on screen and pads itself by exactly the part the keyboard
// covers — so it is also correct below a header, inside a sheet, or when the
// system did resize the window after all (the overlap is then zero).
import React, { useEffect, useRef, useState } from 'react';
import {
  Keyboard, KeyboardAvoidingView, Platform, View,
  type KeyboardAvoidingViewProps,
} from 'react-native';

type Props = Omit<KeyboardAvoidingViewProps, 'behavior'> & { children?: React.ReactNode };

export default function KeyboardAvoid({ style, children, keyboardVerticalOffset, ...rest }: Props) {
  const ref = useRef<View>(null);
  const [pad, setPad] = useState(0);

  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const show = Keyboard.addListener('keyboardDidShow', (e) => {
      const keyboardTop = e.endCoordinates?.screenY;
      if (typeof keyboardTop !== 'number') return;
      ref.current?.measureInWindow((_x, y, _w, h) => {
        if (!h) return;
        setPad(Math.max(0, Math.round(y + h - keyboardTop)));
      });
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => setPad(0));
    return () => { show.remove(); hide.remove(); };
  }, []);

  if (Platform.OS === 'ios') {
    return (
      <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={keyboardVerticalOffset} style={style} {...rest}>
        {children}
      </KeyboardAvoidingView>
    );
  }
  return (
    // collapsable={false}: a layout-only view can be flattened away, and then
    // there is nothing to measure.
    <View ref={ref} collapsable={false} style={[style, pad > 0 ? { paddingBottom: pad } : null]} {...rest}>
      {children}
    </View>
  );
}
