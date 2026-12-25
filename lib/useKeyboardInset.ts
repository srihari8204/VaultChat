// lib/useKeyboardInset.ts
// Android runs edge-to-edge (app.json `edgeToEdgeEnabled`): screens extend under
// the system navigation bar, and the window is no longer resized when the
// keyboard opens. Anything pinned to the bottom of a screen therefore has to
// clear the navigation bar itself, and move up by hand for the keyboard.
import { useEffect, useState } from 'react';
import { Keyboard, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

export type KeyboardInset = {
  /** Visible keyboard height, 0 when closed. */
  keyboard: number;
  /** System navigation bar / home indicator height. */
  bottom: number;
  /**
   * Bottom padding for a full-height screen: clears the keyboard while it is
   * open, otherwise the navigation bar.
   */
  pad: number;
};

export function useKeyboardInset(): KeyboardInset {
  const { bottom } = useSafeAreaInsets();
  const [keyboard, setKeyboard] = useState(0);

  useEffect(() => {
    const showEvt = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvt = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const s = Keyboard.addListener(showEvt, (e) => setKeyboard(e.endCoordinates?.height ?? 0));
    const h = Keyboard.addListener(hideEvt, () => setKeyboard(0));
    return () => { s.remove(); h.remove(); };
  }, []);

  // Android reports the keyboard height WITHOUT the navigation bar that sits
  // under it (ime inset minus system-bar inset), so the bar is added back. iOS
  // reports the full height, home-indicator area included.
  const pad = keyboard > 0
    ? (Platform.OS === 'android' ? keyboard + bottom : keyboard)
    : bottom;

  return { keyboard, bottom, pad };
}
