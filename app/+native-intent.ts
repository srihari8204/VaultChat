// app/+native-intent.ts — links coming from outside the app pass through here.
//
// Every file in app/ is a route, so any link in a browser, an SMS or a QR code
// can open any screen. Most of them wait for the user and stay open to links.
// The ones below do not: a link could dial a call the moment it was tapped
// (voicecall?peerUid=…), put up a fake "incoming call", or show the MPIN screen
// for an account the sender chose (mpin-entry?userId=…). In-app navigation and
// notification taps do not come through here.
import { pathFromLaunchUrl, stashLaunchLink } from '../lib/pendingLink';
import { getHold } from '../lib/sessionLock';

const APP_ONLY = /^\/(voicecall|videocall|incoming-call|group-call-active|app-lock|lock|mpin-entry|mpin-recover|onboard(-[a-z]+)?|email-verify|backup-pin|security-questions|biometric-setup|setup-complete|blocked|_sitemap)$/i;

/** "/(tabs)//calls?x=1" → "/calls": the screen a link names, however it is spelt. */
function screenOf(path: string): string {
  let p = path.split('?')[0];
  try { p = decodeURIComponent(p); } catch {}
  return '/' + p.split('/').filter((x) => x && !/^\.+$/.test(x) && !/^\(.*\)$/.test(x)).join('/');
}

/** What the router should open. '' = open nothing (a warm link only brings the
 *  app forward); on a cold start "/" is the normal launch. */
export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string {
  if (!path || path.includes('expo-development-client')) return path;
  let link = pathFromLaunchUrl(path);
  // Not one of our links, or only the launcher's own "vaultchat://".
  if (!link) return !initial && /^(vaultchat|crazzychat):/i.test(path) ? '' : path;
  const screen = screenOf(link);
  if (APP_ONLY.test(screen)) return initial ? '/' : '';
  // A chat link names a chat, nothing else: the screen also takes the path of a
  // file to attach, which is between it and our own camera.
  if (screen === '/chat') {
    const id = /[?&](?:id|chatId)=([^&#]+)/.exec(link)?.[1];
    link = path = id ? `/chat?id=${id}` : '/chat';
  }
  // Cold start: the router opens it now, and the launch gate may put the lock or
  // the sign-in screen in its place. Held already: open it after the unlock.
  if (initial || getHold()) stashLaunchLink(link);
  return !initial && getHold() ? '' : path;
}
