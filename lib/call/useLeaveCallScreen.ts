// lib/call/useLeaveCallScreen.ts — how a call screen (ringing, voice, video,
// group) closes itself once its call is over.
//
// router.back() closes whatever is in FRONT, which is not always the screen
// asking. With a second caller's ring screen on top, the first call ending shut
// that ring instead and left its own "Call ended" screen behind for good; and
// with one call screen above another, both asked at once and a third screen went
// with them. So a screen leaves when it is the one in front, now or later.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useFocusEffect, useRouter } from 'expo-router';

/**
 * Leave once `over` is true. Ending is final for a call that was seen alive on
 * this screen: by the time the user comes back to it, the status may already
 * describe the call that took its place.
 */
export function useLeaveCallScreen(over: boolean, delayMs = 200): void {
  const router = useRouter();
  const [focused, setFocused] = useState(true);
  useFocusEffect(useCallback(() => {
    setFocused(true);
    return () => setFocused(false);
  }, []));

  // Not before the call was alive: a screen just opened still sees the status
  // of the call before it.
  const alive = useRef(false);
  const [ended, setEnded] = useState(false);
  useEffect(() => {
    if (!over) alive.current = true;
    else if (alive.current) setEnded(true);
  }, [over]);

  const left = useRef(false);
  useEffect(() => {
    if (!(over || ended) || !focused || left.current) return;
    const t = setTimeout(() => {
      left.current = true;
      // A call answered from a notification can be the only screen there is:
      // back() does nothing then, and the user sat on a dead call screen.
      if (router.canGoBack()) router.back();
      else router.replace('/(tabs)/chats' as any);
    }, delayMs);
    return () => clearTimeout(t);
  }, [over, ended, focused, delayMs, router]);
}
