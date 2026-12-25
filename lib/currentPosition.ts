// lib/currentPosition.ts
// "Where am I right now", with a deadline.
//
// A GPS fix can take forever (indoors, GPS off). A fresh one gets a few seconds;
// after that the device's last known position is used instead. That fallback can
// be hours old, so every result carries its age: a caller that shows the
// position, or sends it to someone, must not pass an old one off as current.
import * as Location from 'expo-location';

export interface PositionFix {
  location: Location.LocationObject;
  /** How old the fix was when it was returned, in ms. */
  ageMs: number;
  /** True when this is where the user WAS, not where they are now. */
  stale: boolean;
}

/** A fix older than this is no longer "current". */
export const STALE_AFTER_MS = 2 * 60_000;

export interface PositionOptions {
  accuracy?: Location.Accuracy;
  /** How long a fresh fix may take before the last known position is used. */
  timeoutMs?: number;
  /** The oldest last known position worth returning. Default: any age. */
  maxAgeMs?: number;
}

/**
 * A fresh fix if one arrives in time, otherwise the last known position (marked
 * `stale` when old), otherwise null. Never throws and never waits longer than
 * `timeoutMs` for GPS. Location permission must already be granted.
 */
export async function getPosition(o: PositionOptions = {}): Promise<PositionFix | null> {
  const { accuracy = Location.Accuracy.Balanced, timeoutMs = 10_000, maxAgeMs } = o;

  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  const fresh = Location.getCurrentPositionAsync({ accuracy }).catch(() => null);
  let loc = await Promise.race([fresh, deadline]);
  if (timer) clearTimeout(timer);

  let fallback = false;
  if (!usable(loc)) {
    fallback = true;
    loc = await Location.getLastKnownPositionAsync(maxAgeMs != null ? { maxAge: maxAgeMs } : {}).catch(() => null);
  }
  if (!usable(loc)) return null;

  const known = typeof loc.timestamp === 'number' && loc.timestamp > 0;
  const ageMs = known ? Math.max(0, Date.now() - loc.timestamp) : 0;
  if (fallback && maxAgeMs != null && (!known || ageMs > maxAgeMs)) return null;
  // A fallback with no timestamp cannot be shown to be recent, so it is not.
  return { location: loc, ageMs, stale: known ? ageMs > STALE_AFTER_MS : fallback };
}

function usable(loc: Location.LocationObject | null): loc is Location.LocationObject {
  return !!loc?.coords && Number.isFinite(loc.coords.latitude) && Number.isFinite(loc.coords.longitude);
}

/** "3 min ago" — for telling someone how old a position is. */
export function describeAge(ageMs: number): string {
  const min = Math.round(ageMs / 60_000);
  if (min < 1) return 'moments ago';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h} h ago`;
  return `${Math.round(h / 24)} days ago`;
}
