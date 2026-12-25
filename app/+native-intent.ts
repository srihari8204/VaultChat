// app/+native-intent.ts — the ONLY door for links coming from outside the app.
//
// Expo Router maps any vaultchat://<path> onto the matching route file, so
// without this every screen was reachable from a link in a browser, an SMS or a
// QR code: sign-in as another account (mpin-entry?userId=…), a call that dials
// on open (voicecall?peerUid=…), screens that sit behind a PIN, and so on.
//
// Only the links the app actually hands out are let through. Each lands on a
// screen that does nothing until the user acts. Everything else opens the app
// at its normal start. In-app navigation and notification taps do not pass
// through here.
const ALLOWED: RegExp[] = [
  /^\/join\/[A-Za-z0-9_-]{1,128}$/,                 // group invite
  /^\/add\/[^/?#]{1,128}(\/[^/?#]{0,256})?$/,        // "My QR" contact link
];

// Shop Book's QR / share link, vaultchat://shop-book?shop=<id>: opens that
// shop's page to look at. Only a well-formed shop id is carried over.
function shopLink(input: string, clean: string): string | null {
  if (clean !== '/shop-book') return null;
  const m = String(input).match(/[?&]shop=([A-Za-z0-9_-]{1,64})(?=[&#]|$)/);
  return m ? `/shop-book?shop=${m[1]}` : null;
}

function toPath(input: string): string {
  let p = String(input || '');
  // vaultchat://join/abc , vaultchat:///join/abc , https://vaultchat.app/join/abc
  const scheme = p.match(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/+(.*)$/);
  if (scheme) {
    p = scheme[1];
    if (/^https?:/i.test(input)) p = p.replace(/^[^/]*/, '');   // drop the web host
  }
  p = '/' + p.replace(/^\/+/, '');
  return p.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
}

export function redirectSystemPath({ path }: { path: string; initial: boolean }): string {
  try {
    // Leave the dev-client launcher's own URLs alone.
    if (path.includes('expo-development-client')) return path;
    const clean = toPath(path);
    // Query strings are dropped on purpose: the only parameter any allowed link
    // takes is Shop Book's shop id.
    if (ALLOWED.some((re) => re.test(clean))) return clean;
    const shop = shopLink(path, clean);
    if (shop) return shop;
  } catch {}
  return '/';
}
