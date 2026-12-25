// app/family.tsx — Family Space: the single hub that absorbed the old Family
// Circle + SOS mini-apps (mockup screen 5). One screen, two modes:
//   dashboard — greeting, status card, map preview, quick tiles, hold-to-SOS,
//               members, today's highlights (decrypted check-ins/SOS)
//   expanded  — full-screen live map + roster sheet
// Circle CRUD (rename/roles/remove/leave/delete) lives in the ⋯ manage sheet;
// all of it rides existing group endpoints. Positions stay E2EE end to end.

import { friendlyError } from '../lib/friendlyError';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, ScrollView, Alert, ActivityIndicator,
  Share, Switch, Modal, TextInput, Animated, Vibration, Pressable, Linking,
} from 'react-native';
import * as Location from 'expo-location';
import { Stack, useRouter, useFocusEffect } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../lib/theme';
import { brandAlpha } from '../constants/theme';
import FamilyMap, { type FamilyMarker } from '../components/family/FamilyMap';
import { listCircles, removeCircle, getSettings, setSettings, type CircleRef } from '../lib/family/store';
import {
  circleMembers, circleInviteCode, renameCircle, leaveCircle, deleteCircle,
  removeCircleMember, setGuardian,
} from '../lib/family/circle';
import {
  startPresence, stopPresence, setSharing, subscribeCircle, isSharing, isBackgroundSharing,
  canShareInBackground, type PresenceEvent,
} from '../lib/family/presence';
import { requestBackgroundPermission, stopBackgroundPresence } from '../lib/family/background';
import { loadAlerts, recordAlert, useUnreadCount } from '../lib/family/alerts';
import {
  requestCheckin, confirmImOk, startEscalationTicker, stopEscalationTicker,
} from '../lib/family/escalationService';
import { MISSES_BEFORE_EMERGENCY } from '../lib/family/escalation';
import { type CircleMember, type MemberPresence, STALE_MS } from '../lib/family/types';
import { sendMessage, getMessages, decryptFromChat, ensureChatKnown } from '../lib/chatService';
import { getCurrentUserAsync } from './(constants)/authService';
import { navigateTo } from '../lib/nav/openNavigation';
import { haversine } from '../lib/nav/geo';
import { getPosition, describeAge } from '../lib/currentPosition';

import KeyboardAvoid from '../components/ui/KeyboardAvoid';
const SOS_HOLD_MS = 1500;

// The presence engine (lib/family/presence) is one set of module variables with
// async start/stop/toggle. Run one of those at a time, in the order asked for:
// a start still in flight when the screen closed, or a second tap on the switch
// while the first was working, left a GPS watcher running that nothing stopped,
// or saved "sharing on" after the user had turned it off. Module scope, so it
// also holds across leaving the screen and coming straight back.
let presenceChain: Promise<unknown> = Promise.resolve();
const PRESENCE_OP_LIMIT_MS = 30_000;
function presenceOp<T>(fn: () => Promise<T>): Promise<T> {
  const run = () => new Promise<T>((resolve, reject) => {
    // A step stuck waiting on GPS must not hold every later step (or the switch) for good.
    const t = setTimeout(() => reject(new Error('Location is taking too long to respond. Please try again.')), PRESENCE_OP_LIMIT_MS);
    fn().then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
  const next = presenceChain.then(run, run);
  presenceChain = next.catch(() => {});
  return next;
}
/** The circle the engine was last started for in this session. */
let engineCircle: string | null = null;

/**
 * Really stop publishing my location. setSharing(false) alone is not enough: it
 * does nothing when the engine's own flag is already off, which it always is
 * after an app restart — while the OS background task carries on regardless.
 */
async function stopSharingEverywhere(): Promise<void> {
  try { await setSharing(false); } catch {}
  await stopBackgroundPresence();
}
const AVATAR_COLORS = ['#4A9FFF', '#EC4899', '#22C55E', '#F59E0B', '#A855F7', '#EF4444', '#14B8A6', '#F97316'];
const colorFor = (id: string) => AVATAR_COLORS[[...id].reduce((a, c) => a + c.charCodeAt(0), 0) % AVATAR_COLORS.length];

const CHECKINS: { label: string; emoji: string; color: string }[] = [
  { label: "I'm Safe",     emoji: '✅', color: '#22C55E' },
  { label: 'On My Way',    emoji: '🚗', color: '#4A9FFF' },
  { label: 'Running Late', emoji: '⏳', color: '#F59E0B' },
  { label: 'Need Help',    emoji: '🆘', color: '#EF4444' },
];
// Family Space message prefixes — used to pick highlights out of the circle chat.
const HIGHLIGHT_RE = /^(🆘|✅|🚗|⏳)/;

function ago(ts: number): string {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 45) return 'now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function dist(m: number): string { return m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`; }
function greeting(): string {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

interface Highlight { icon: string; text: string; at: number }

export default function FamilySpaceScreen() {
  const { colors } = useTheme();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const [me, setMe] = useState<{ id: string; name: string } | null>(null);
  const [circles, setCircles] = useState<CircleRef[]>([]);
  const [active, setActive] = useState<CircleRef | null>(null);
  const [members, setMembers] = useState<CircleMember[]>([]);
  const [presences, setPresences] = useState<Record<string, MemberPresence>>({});
  const [share, setShare] = useState(false);
  const [loading, setLoading] = useState(true);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [manage, setManage] = useState(false);
  const [checkin, setCheckin] = useState(false);
  const [renameTxt, setRenameTxt] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [highlights, setHighlights] = useState<Highlight[]>([]);
  const [bump, setBump] = useState(0); // re-pull highlights after we send something
  const bgAsked = useRef(false);       // only nag once per mount about always-on location
  const unread = useUnreadCount(active?.id ?? null);

  const shareRef = useRef(false);   // the saved "Share my location" switch, readable from effects
  const [shareBusy, setShareBusy] = useState(false);
  const toggling = useRef(false);
  const presenceUp = useRef(false);  // the engine is running for the active circle
  // toggleShare waiting for one particular (re)start of the engine to finish.
  const presenceWait = useRef<{ forTry: number; resolve: (ok: boolean) => void } | null>(null);
  const [presenceTry, setPresenceTry] = useState(0);   // bump to start the engine again after a failure
  const presenceTryRef = useRef(0);
  const activeRef = useRef<CircleRef | null>(null);
  activeRef.current = active;
  const presencesRef = useRef<Record<string, MemberPresence>>({});
  presencesRef.current = presences;
  const alive = useRef(true);
  const redirected = useRef(false);
  const toSetup = () => { if (redirected.current) return; redirected.current = true; router.replace('/family-setup' as any); };
  useEffect(() => { loadAlerts(); }, []);

  // identity + circle list
  useEffect(() => { (async () => {
    const u = await getCurrentUserAsync().catch(() => null);
    setMe(u ? { id: String(u.id), name: u.name || u.email || 'Me' } : null);
    const cs = await listCircles();
    setCircles(cs);
    if (!cs.length) { toSetup(); return; }
    // Read the saved switch BEFORE the circle becomes active: presence starts
    // as soon as it does, and it used to start with sharing off every time.
    const saved = (await getSettings()).sharing;
    shareRef.current = saved;
    setShare(saved);
    setActive((prev) => prev ?? cs[0]);
    setLoading(false);
  })(); }, []);

  const refreshMembers = () => {
    // Through the ref: the focus effect below keeps the first render's closure.
    const id = activeRef.current?.id;
    if (!id) return;
    circleMembers(id).then((ms) => { if (activeRef.current?.id === id) setMembers(ms); }).catch(async (e: any) => {
      // Kicked, or the circle was deleted: the group now 403/404s forever.
      // Forget it locally instead of hammering the server from every focus
      // and highlights poll (seen live: one phone retrying a dead circle
      // every few seconds).
      if (e?.status === 403 || e?.status === 404) {
        await removeCircle(id);
        await afterCircleGone(id);
      }
    });
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setMembers([]); refreshMembers(); }, [active?.id]);

  // presence (broadcast self + receive others) for the active circle
  useEffect(() => {
    if (!active || !me) return;
    const circleId = active.id;
    let unsub: (() => void) | null = null, cancelled = false;
    // Only the wait that was started for THIS run: the cleanup of the run before
    // it also passes through here.
    const settle = (ok: boolean): boolean => {
      const w = presenceWait.current;
      if (!w || w.forTry !== presenceTry) return false;
      presenceWait.current = null;
      w.resolve(ok);
      return true;
    };
    setPresences({});
    presenceOp(async () => {
      if (cancelled) return;
      // Moving to another circle: tell the one we were sharing with that it has
      // stopped, instead of leaving our last position on their map.
      if (engineCircle && engineCircle !== circleId && isSharing()) await stopSharingEverywhere();
      engineCircle = circleId;
      await startPresence({ circleIds: [circleId], myId: me.id, myName: me.name, share: shareRef.current, onSelf: (p) => setPresences((prev) => ({ ...prev, [p.userId]: p })) });
      if (!cancelled) presenceUp.current = true;
    }).then(async () => {
      if (cancelled) return;
      settle(true);
      const u = await subscribeCircle(circleId, me.id, (e: PresenceEvent) => {
        if (cancelled) return;
        setPresences((prev) => { const n = { ...prev }; if (e.presence) n[e.userId] = e.presence; else delete n[e.userId]; return n; });
      });
      if (cancelled) u(); else unsub = u;
      // The escalation ladder runs on the requesting guardian's device only,
      // so it ticks wherever Family Space is open — a cold start settles any
      // ladder that came due while away (advance() collapses those).
      if (!cancelled) startEscalationTicker([circleId], me.id);
    }).catch(async (err: any) => {
      if (cancelled) return;
      if (settle(false)) return;   // toggleShare is waiting on this start: it undoes and reports it
      // Show what the engine is really doing, not what was last saved.
      let on = presenceUp.current && isSharing();
      if (!presenceUp.current && isSharing()) {
        // The watcher failed after sharing had been switched on. Only the
        // background task can still be publishing; if it is not, nothing is.
        on = await isBackgroundSharing().catch(() => false);
        if (!on) await presenceOp(stopSharingEverywhere).catch(() => {});
      }
      if (cancelled) return;
      shareRef.current = on;
      setShare(on);
      if (presenceUp.current) { Alert.alert('Family Space', friendlyError(err, "Couldn't load your family's locations.")); return; }
      const denied = await Location.getForegroundPermissionsAsync().then((p) => p.status !== 'granted', () => false);
      Alert.alert(
        'Family Space',
        denied ? 'Location access is off for VaultChat, so your location is not being shared and the map cannot show you.' : friendlyError(err, 'Could not start location.'),
        denied ? [{ text: 'Not now', style: 'cancel' }, { text: 'Open settings', onPress: () => { Linking.openSettings(); } }] : undefined,
      );
    });
    return () => {
      cancelled = true;
      settle(false);
      unsub?.();
      stopEscalationTicker();
      presenceUp.current = false;
      // Queued behind a start that is still in flight, so that start cannot
      // finish afterwards and leave its watcher running with nobody to stop it.
      presenceOp(() => stopPresence()).catch(() => {});
    };
  }, [active?.id, me?.id, presenceTry]);

  // Presence is NOT stopped when this screen merely loses focus. It used to be,
  // and nothing restarted it: opening a member, Safe Zones or Alerts and coming
  // back left the switch reading ON with nothing being shared. It stops when
  // Family Space is left (the effect above) or the switch is turned off.

  // Refresh on focus — /family-add and /family-setup both mutate state this
  // screen already has in memory, and neither changes active.id, so nothing
  // else would re-read it.
  useFocusEffect(React.useCallback(() => {
    let live = true;
    (async () => {
      const cs = await listCircles();
      if (!live) return;
      setCircles(cs);
      if (!cs.length) { toSetup(); return; }
      // Keep the user on the space they were looking at unless it is gone.
      setActive(prev => (prev && cs.some(c => c.id === prev.id)) ? prev : cs[0]);
    })();
    refreshMembers();
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router]));

  // today's highlights — recent check-ins / SOS decrypted from the circle chat
  useEffect(() => {
    if (!active) return;
    let dead = false;
    (async () => {
      try {
        await ensureChatKnown(active.id);
        const msgs = await getMessages(active.id, { limit: 30 });
        const out: Highlight[] = [];
        for (const m of msgs) {
          if (m.deletedAt || !m.content || (m.type !== 'text' && m.type !== 'system')) continue;
          let t = '';
          try { t = await decryptFromChat(active.id, m.senderId, m.content, m.id); } catch { continue; }
          if (!HIGHLIGHT_RE.test(t)) continue;
          const icon = [...t][0] ?? '•';
          out.push({ icon, text: t.slice(icon.length).trim(), at: new Date(m.createdAt).getTime() });
        }
        out.sort((a, b) => b.at - a.at);
        if (!dead) setHighlights(out.slice(0, 5));
      } catch {}
    })();
    return () => { dead = true; };
  }, [active?.id, bump]);

  /**
   * Turn sharing on or off. Resolves true when sharing really is in the state
   * asked for; otherwise the switch is back where the engine is and the user
   * has been told. One at a time: a second tap while the first is still working
   * is ignored (the switch is disabled meanwhile).
   */
  const toggleShare = async (v: boolean, opts: { quiet?: boolean } = {}): Promise<boolean> => {
    if (toggling.current) return false;
    toggling.current = true;
    setShareBusy(true);
    const show = (on: boolean) => { shareRef.current = on; if (alive.current) setShare(on); };
    show(v);
    try {
      if (!v) {
        // Turning off never depends on anything else being ready.
        await presenceOp(stopSharingEverywhere);
        await setSettings({ sharing: false });
        return true;
      }
      if (!activeRef.current || !me) throw new Error('');
      const perm = await Location.requestForegroundPermissionsAsync();
      if (perm.status !== 'granted') {
        show(false);
        if (!opts.quiet) {
          Alert.alert("Couldn't start sharing", 'Location access is off for VaultChat. Your location is not being shared.', [
            { text: 'Not now', style: 'cancel' },
            { text: 'Open settings', onPress: () => { Linking.openSettings(); } },
          ]);
        }
        return false;
      }
      if (presenceUp.current) {
        await presenceOp(() => setSharing(true));
      } else {
        // The engine never started (location was refused when the screen
        // opened, say): start it now, with sharing on, and wait for the result.
        const forTry = presenceTryRef.current + 1;
        presenceTryRef.current = forTry;
        const ok = await new Promise<boolean>((resolve) => {
          presenceWait.current = { forTry, resolve };
          setPresenceTry(forTry);
        });
        if (!ok) throw new Error('');
      }
      await setSettings({ sharing: true });
      if (!opts.quiet) await offerBackground();
      return true;
    } catch (e) {
      // The switch must show what is really happening. A failed start is undone
      // completely, so "off" is true; a failed stop is reported as still on.
      if (v) await presenceOp(stopSharingEverywhere).catch(() => {});
      show(!v);
      if (!opts.quiet) {
        Alert.alert(
          v ? "Couldn't start sharing" : "Couldn't stop sharing",
          friendlyError(e, v ? 'Your location is not being shared. Please try again.' : 'Your location may still be shared. Please try again.'),
        );
      }
      return false;
    } finally {
      toggling.current = false;
      if (alive.current) setShareBusy(false);
    }
  };

  /**
   * Sharing only used to survive while this screen was in front. Ask once for
   * always-on so it keeps working in a pocket; declining is a valid answer and
   * simply leaves the foreground-only behaviour in place.
   */
  const offerBackground = async () => {
    if (bgAsked.current) return;
    bgAsked.current = true;
    try {
      if (await canShareInBackground()) return;
      Alert.alert(
        'Keep sharing in the background?',
        'Without always-on location, your family only sees you while this screen is open. You can change this any time in system settings.',
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Allow', onPress: async () => {
            const ok = await requestBackgroundPermission();
            // Restart sharing so it is handed to the background task — unless
            // it was switched off while the system dialog was up.
            if (ok && shareRef.current && presenceUp.current) {
              presenceOp(async () => { if (!shareRef.current) return; await setSharing(false); await setSharing(true); }).catch(() => {});
            }
          } },
        ],
      );
    } catch {}
  };

  const markers: FamilyMarker[] = useMemo(() => {
    const now = Date.now();
    const nameById = new Map(members.map((m) => [m.id, m.name]));
    return Object.entries(presences).map(([uid, p]) => ({
      id: uid, name: uid === me?.id ? 'You' : (nameById.get(uid) || 'Member'),
      lat: p.pos.lat, lng: p.pos.lng, battery: p.battery, self: uid === me?.id, stale: now - p.ts > STALE_MS,
    }));
  }, [presences, members, me?.id]);

  // Unknown (the member list has not loaded) is not "guardian": that showed
  // rename / delete to people the server would refuse.
  const myRole = members.find((m) => m.id === me?.id)?.role ?? 'member';
  const liveCount = useMemo(() => {
    const now = Date.now();
    return Object.values(presences).filter((p) => now - p.ts <= STALE_MS).length;
  }, [presences]);

  // Contact picker. The invite code still exists (see invite() below) but it is
  // the fallback: /family-setup was only ever reachable at zero circles, so a
  // recipient who already had a space of their own had NO screen on which to
  // enter a code. Adding a contact directly needs neither screen.
  const openAdd = () => {
    if (!active) return;
    router.push({ pathname: '/family-add' as any, params: { circleId: active.id, circleName: active.name } });
  };

  const invite = async () => {
    if (!active) return;
    try {
      const code = await circleInviteCode(active.id);
      await Share.share({ message: `Join my Family Space "${active.name}" on VaultChat.\nCode: ${code}` });
    } catch (e: any) { Alert.alert('Invite', friendlyError(e, 'Could not create an invite.')); }
  };

  // ── SOS: hold-to-activate ────────────────────────────────────────────
  const sosProg = useRef(new Animated.Value(0)).current;
  const sosTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sosBusy = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      // A hold in progress must not fire an SOS from a screen that has closed.
      if (sosTimer.current) { clearTimeout(sosTimer.current); sosTimer.current = null; }
    };
  }, []);
  const fireSos = async () => {
    sosTimer.current = null;
    sosProg.setValue(0);
    const circle = activeRef.current;
    if (!circle || !me || sosBusy.current) return;
    sosBusy.current = true;
    Vibration.vibrate([0, 400, 150, 400]);
    try {
      // The alert goes out first and never waits on GPS or on live sharing:
      // a slow or missing fix used to hold it back indefinitely. Use the fix
      // the map already has; otherwise give a new one a few seconds.
      let where = '';
      const at = (lat: number, lng: number) => `${lat.toFixed(5)}, ${lng.toFixed(5)}`;
      const mine = presencesRef.current[me.id];
      if (mine && Date.now() - mine.ts <= STALE_MS) {
        where = ` (${at(mine.pos.lat, mine.pos.lng)})`;
      } else {
        try {
          if ((await Location.getForegroundPermissionsAsync()).status === 'granted') {
            const fix = await getPosition({ accuracy: Location.Accuracy.High, timeoutMs: 4000 });
            if (fix) {
              const c = fix.location.coords;
              // An old position is labelled as one, so nobody is sent to where I was.
              where = fix.stale
                ? ` (last known location, ${describeAge(fix.ageMs)}: ${at(c.latitude, c.longitude)})`
                : ` (${at(c.latitude, c.longitude)})`;
            }
          }
        } catch {}
      }
      await sendMessage(circle.id, `🆘 ${me.name} triggered an SOS — please respond${where}`, 'system');
      try {
        await recordAlert({
          circleId: circle.id, kind: 'sos', actorId: me.id, actorName: me.name,
          text: `${me.name} triggered an SOS`,
        });
      } catch {}
      setBump((b) => b + 1);
      // Live location next. Say what really happened: the circle is alerted
      // either way, but may not be able to follow me on the map.
      const live = (shareRef.current && presenceUp.current && isSharing()) || await toggleShare(true, { quiet: true });
      if (!alive.current) return;
      Alert.alert(
        'SOS sent',
        live
          ? 'Your circle has been alerted and your live location is on.'
          : "Your circle has been alerted, but your live location could not be turned on. Tell them where you are.",
        [
          { text: 'Also alert trusted contacts', onPress: () => router.push('/emergency-sos' as any) },
          { text: 'OK' },
        ],
      );
    } catch (e: any) {
      if (!alive.current) return;
      Alert.alert('SOS not sent', `${friendlyError(e, 'Could not send SOS.')}\n\nYour circle has NOT been alerted.`, [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Try again', onPress: () => { fireSos(); } },
      ]);
    } finally { sosBusy.current = false; }
  };
  const sosStart = () => {
    if (sosTimer.current || sosBusy.current) return;
    Vibration.vibrate(30);
    Animated.timing(sosProg, { toValue: 1, duration: SOS_HOLD_MS, useNativeDriver: true }).start();
    sosTimer.current = setTimeout(fireSos, SOS_HOLD_MS);
  };
  const sosEnd = () => {
    if (sosTimer.current) { clearTimeout(sosTimer.current); sosTimer.current = null; }
    Animated.timing(sosProg, { toValue: 0, duration: 120, useNativeDriver: true }).start();
  };

  // ── Check-in ─────────────────────────────────────────────────────────
  const sendCheckin = async (c: typeof CHECKINS[number]) => {
    if (!active || !me) return;
    setCheckin(false);
    try {
      const suffix = note.trim() ? ` — ${note.trim()}` : '';
      await sendMessage(active.id, `${c.emoji} ${me.name}: ${c.label}${suffix}`);
      await recordAlert({
        circleId: active.id, kind: c.label === 'Need Help' ? 'sos' : 'checkin',
        actorId: me.id, actorName: me.name, text: `${me.name}: ${c.label}${suffix}`,
      });
      setNote('');
      setBump((b) => b + 1);
    } catch (e: any) { Alert.alert('Check-in', friendlyError(e, 'Could not send.')); }
  };

  // ── Escalation ladder (F6) ───────────────────────────────────────────
  /** Guardian asks a member to check in; the ladder escalates if they don't. */
  const askCheckin = (m: CircleMember) => {
    if (!active || !me) return;
    Alert.alert(
      `Ask ${m.name} to check in?`,
      `They'll be asked now, reminded twice if there's no reply, and after ${MISSES_BEFORE_EMERGENCY} missed reminders the circle gets an emergency alert.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Ask', onPress: async () => {
          try {
            await requestCheckin({
              circleId: active.id, subjectId: m.id, subjectName: m.name,
              meId: me.id, meName: me.name,
            });
            setBump((b) => b + 1);
          } catch (e: any) { Alert.alert('Check-in', friendlyError(e, 'Could not send the request.')); }
        } },
      ],
    );
  };

  /** Member answers a request. Harmless when no ladder is running for them. */
  const sendImOk = async () => {
    if (!active || !me) return;
    setCheckin(false);
    try {
      await confirmImOk(active.id, me.id, me.name);
      setBump((b) => b + 1);
    } catch (e: any) { Alert.alert('Check-in', friendlyError(e, 'Could not send.')); }
  };

  // ── Member management (guardians) ────────────────────────────────────
  const memberActions = (m: CircleMember) => {
    if (!active || !me || m.id === me.id || myRole !== 'guardian') return;
    Alert.alert(m.name, 'Manage this member', [
      { text: 'Ask to check in', onPress: () => askCheckin(m) },
      { text: m.role === 'guardian' ? 'Make member' : 'Make guardian', onPress: async () => {
        try { await setGuardian(active.id, m.id, m.role !== 'guardian'); refreshMembers(); }
        catch (e: any) { Alert.alert('Role', friendlyError(e, 'Could not change role.')); }
      } },
      { text: 'Remove from circle', style: 'destructive', onPress: () => {
        Alert.alert('Remove member?', `${m.name} will no longer see or share locations in "${active.name}".`, [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Remove', style: 'destructive', onPress: async () => {
            try { await removeCircleMember(active.id, m.id); refreshMembers(); }
            catch (e: any) { Alert.alert('Remove', friendlyError(e, 'Could not remove.')); }
          } },
        ]);
      } },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  // ── Circle management ────────────────────────────────────────────────
  const afterCircleGone = async (goneId: string) => {
    const wasActive = activeRef.current?.id === goneId;
    if (wasActive) {
      setManage(false);
      // Out of the circle means out of its map: stop publishing to it now,
      // including the background task, which otherwise keeps running (with its
      // "sharing your location" notification) for a circle I am no longer in.
      await presenceOp(stopSharingEverywhere).catch(() => {});
    }
    const cs = await listCircles();
    if (!cs.length) {
      // No circle left to share with. Do not carry "sharing on" over to
      // whichever circle is created or joined next.
      shareRef.current = false;
      await setSettings({ sharing: false }).catch(() => {});
      if (!alive.current) return;
      setShare(false);
      setCircles(cs);
      toSetup();
      return;
    }
    if (!alive.current) return;
    setCircles(cs);
    if (wasActive) setActive(cs[0]);
  };
  const doRename = async () => {
    if (!active || !renameTxt.trim() || busy) return;
    setBusy(true);
    try {
      await renameCircle(active.id, renameTxt);
      const name = renameTxt.trim();
      setActive({ ...active, name });
      setCircles(await listCircles());
      setRenameTxt('');
    } catch (e: any) { Alert.alert('Rename', friendlyError(e, 'Could not rename.')); }
    finally { setBusy(false); }
  };
  const doLeave = () => {
    if (!active || !me) return;
    Alert.alert('Leave circle?', `You will stop sharing and seeing locations in "${active.name}".`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Leave', style: 'destructive', onPress: async () => {
        try { await leaveCircle(active.id, me.id); await afterCircleGone(active.id); }
        catch (e: any) { Alert.alert('Could not leave', friendlyError(e, 'Check your connection and try again. You are still in this circle.')); }
      } },
    ]);
  };
  const doDelete = () => {
    if (!active || !me) return;
    Alert.alert('Delete circle?', `"${active.name}" will be disbanded for everyone. This cannot be undone.`, [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Delete circle', style: 'destructive', onPress: async () => {
        setBusy(true);
        try { await deleteCircle(active.id, me.id); await afterCircleGone(active.id); }
        catch (e: any) { Alert.alert('Delete', friendlyError(e, 'Could not delete the circle.')); }
        finally { setBusy(false); }
      } },
    ]);
  };

  if (loading) return <View style={[st.center, { backgroundColor: colors.bg }]}><ActivityIndicator color={colors.primary} /></View>;

  const mine = me ? presences[me.id] : undefined;
  const roster = members.length ? members : (me ? [{ id: me.id, name: 'You', role: 'member' as const, avatar: null }] : []);
  const allGood = liveCount > 0;
  const firstName = (me?.name || 'there').split(/\s+/)[0];

  const memberRow = (m: CircleMember, i: number) => {
    const p = presences[m.id];
    const isMe = m.id === me?.id;
    const d = p && mine && !isMe ? dist(haversine(mine.pos, p.pos)) : null;
    return (
      <Pressable
        key={m.id}
        onLongPress={() => memberActions(m)}
        onPress={() => active && router.push({
          pathname: '/family-member' as any,
          params: { circleId: active.id, circleName: active.name, userId: m.id, name: isMe ? 'You' : m.name, role: m.role },
        })}
        style={[st.row, { borderColor: colors.border }, i === 0 && { borderTopWidth: 0 }]}
      >
        <View style={[st.dot, { backgroundColor: colorFor(m.id), opacity: p ? 1 : 0.5 }]}>
          <Text style={st.dotTxt}>{(m.name || '?').trim()[0]?.toUpperCase()}</Text>
        </View>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text style={{ color: colors.text, fontWeight: '600' }} numberOfLines={1}>{isMe ? 'You' : m.name}</Text>
            {m.role === 'guardian' && <Ionicons name="star" size={11} color={colors.primary} />}
          </View>
          <Text style={{ color: colors.textDim, fontSize: 12 }} numberOfLines={1}>
            {p ? `${ago(p.ts)}${d ? ` · ${d} away` : ''}${p.speed && p.speed > 3 ? ' · moving' : ''}` : 'Location off'}
          </Text>
        </View>
        {p?.battery != null && (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
            <Ionicons name={p.charging ? 'battery-charging' : p.battery <= 20 ? 'battery-dead' : 'battery-half'} size={15}
              color={p.battery <= 20 && !p.charging ? colors.danger : colors.textDim} />
            <Text style={{ color: p.battery <= 20 && !p.charging ? colors.danger : colors.textDim, fontSize: 11 }}>{Math.round(p.battery)}%</Text>
          </View>
        )}
        {p && (
          <TouchableOpacity onPress={() => { setFocusId(m.id); setExpanded(true); }} style={st.rowBtn}><Ionicons name="locate" size={18} color={colors.primary} /></TouchableOpacity>
        )}
        {p && !isMe && (
          <TouchableOpacity onPress={() => navigateTo(p.pos.lat, p.pos.lng, m.name)} style={st.rowBtn}><Ionicons name="navigate-circle" size={20} color={colors.primary} /></TouchableOpacity>
        )}
      </Pressable>
    );
  };

  const shareToggleRow = (
    <View style={st.shareRow}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Ionicons name={share ? 'navigate' : 'navigate-outline'} size={18} color={share ? colors.primary : colors.textDim} />
        <Text style={{ color: colors.text, fontWeight: '600' }}>Share my location</Text>
      </View>
      <Switch value={share} disabled={shareBusy} onValueChange={(v) => { toggleShare(v); }} trackColor={{ true: colors.primary }} />
    </View>
  );

  return (
    <View style={[st.screen, { backgroundColor: colors.bg }]}>
      <Stack.Screen options={{ headerShown: true, headerStyle: { backgroundColor: colors.bg }, headerTintColor: colors.text, headerShadowVisible: false, title: 'Family Space', headerTitleAlign: 'center',
        headerRight: () => (
          <View style={{ flexDirection: 'row' }}>
            <TouchableOpacity onPress={openAdd} style={{ paddingHorizontal: 6 }}><Ionicons name="person-add" size={20} color={colors.primary} /></TouchableOpacity>
            <TouchableOpacity onPress={() => { setRenameTxt(''); setManage(true); }} style={{ paddingHorizontal: 6 }}><Ionicons name="ellipsis-vertical" size={20} color={colors.primary} /></TouchableOpacity>
          </View>
        ) }} />

      {expanded ? (
        /* ── expanded: full-screen live map + roster sheet ── */
        <>
          <View style={{ flex: 1 }}>
            <FamilyMap members={markers} focusId={focusId} onSelect={(id) => setFocusId(id)} style={{ flex: 1 }} />
            <TouchableOpacity onPress={() => setExpanded(false)} style={[st.collapse, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="contract" size={18} color={colors.text} />
            </TouchableOpacity>
          </View>
          <View style={[st.sheet, { backgroundColor: colors.card, borderColor: colors.border, paddingBottom: 14 + insets.bottom }]}>
            {shareToggleRow}
            <ScrollView style={{ maxHeight: 190 }} contentContainerStyle={{ paddingBottom: 6 }}>
              {roster.map(memberRow)}
            </ScrollView>
          </View>
        </>
      ) : (
        /* ── dashboard ── */
        <ScrollView contentContainerStyle={st.dash} showsVerticalScrollIndicator={false}>
          {/* greeting */}
          <View style={st.greetRow}>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontSize: 20, fontWeight: '800' }}>{greeting()}, {firstName} 👋</Text>
              <Text style={{ color: colors.textDim, fontSize: 12.5, marginTop: 2 }}>{active?.name}</Text>
            </View>
          </View>

          {/* circle switcher */}
          {circles.length > 1 && (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, marginBottom: 10 }} contentContainerStyle={{ gap: 8 }}>
              {circles.map((c) => (
                <TouchableOpacity key={c.id} onPress={() => setActive(c)}
                  style={[st.chip, { borderColor: active?.id === c.id ? colors.primary : colors.border, backgroundColor: active?.id === c.id ? brandAlpha(0.1) : 'transparent' }]}>
                  <Text style={{ color: active?.id === c.id ? colors.primary : colors.text, fontWeight: active?.id === c.id ? '700' : '500', fontSize: 13 }}>{c.name}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          )}

          {/* status card */}
          <View style={[st.status, { backgroundColor: colors.card, borderColor: colors.border }]}>
            <View style={[st.statusIcon, { backgroundColor: allGood ? colors.success + '22' : colors.surface }]}>
              <Ionicons name={allGood ? 'shield-checkmark' : 'shield-outline'} size={20} color={allGood ? colors.success : colors.textDim} />
            </View>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.text, fontWeight: '800', fontSize: 15 }}>{allGood ? 'All good' : 'Nobody live yet'}</Text>
              <Text style={{ color: colors.textDim, fontSize: 12 }}>
                {liveCount ? `${liveCount} of ${roster.length} sharing live` : share ? 'Waiting for locations…' : 'Turn on sharing to appear on the map'}
              </Text>
            </View>
            <View style={st.avatarRow}>
              {roster.slice(0, 4).map((m, i) => (
                <View key={m.id} style={[st.miniDot, { backgroundColor: colorFor(m.id), marginLeft: i ? -8 : 0, borderColor: colors.card, opacity: presences[m.id] ? 1 : 0.45 }]}>
                  <Text style={st.miniDotTxt}>{(m.name || '?').trim()[0]?.toUpperCase()}</Text>
                </View>
              ))}
              {roster.length > 4 && <View style={[st.miniDot, { backgroundColor: colors.border, marginLeft: -8, borderColor: colors.card }]}><Text style={[st.miniDotTxt, { color: colors.text }]}>+{roster.length - 4}</Text></View>}
            </View>
          </View>

          {/* map preview */}
          <TouchableOpacity activeOpacity={0.9} onPress={() => setExpanded(true)} style={[st.mapCard, { borderColor: colors.border }]}>
            <FamilyMap members={markers} focusId={focusId} onSelect={() => setExpanded(true)} style={{ flex: 1 }} />
            <View style={[st.mapBadge, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="expand" size={13} color={colors.text} /><Text style={{ color: colors.text, fontSize: 12, fontWeight: '700' }}>Live Map</Text>
            </View>
          </TouchableOpacity>

          {/* quick tiles */}
          <View style={st.tiles}>
            <TouchableOpacity onPress={() => setCheckin(true)} style={[st.tile, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="checkmark-done-circle" size={21} color={colors.success} /><Text style={[st.tileTxt, { color: colors.text }]}>Check-in</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => active && router.push({ pathname: '/family-places' as any, params: { circleId: active.id, name: active.name } })}
              style={[st.tile, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="location" size={21} color={colors.primary} /><Text style={[st.tileTxt, { color: colors.text }]}>Places</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => active && router.push({ pathname: '/family-alerts' as any, params: { circleId: active.id, circleName: active.name } })}
              style={[st.tile, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="notifications" size={21} color={colors.primary} /><Text style={[st.tileTxt, { color: colors.text }]}>Alerts</Text>
              {unread > 0 && (
                <View style={[st.badge, { backgroundColor: colors.danger, borderColor: colors.card }]}>
                  <Text style={st.badgeTxt}>{unread > 99 ? '99+' : unread}</Text>
                </View>
              )}
            </TouchableOpacity>
            <TouchableOpacity onPress={() => active && router.push({ pathname: '/family-history' as any, params: { circleId: active.id, circleName: active.name } })}
              style={[st.tile, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="time" size={21} color={colors.primary} /><Text style={[st.tileTxt, { color: colors.text }]}>History</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => router.push('/emergency-sos' as any)} style={[st.tile, { backgroundColor: colors.card, borderColor: colors.border }]}>
              <Ionicons name="medkit" size={21} color={colors.danger} /><Text style={[st.tileTxt, { color: colors.text }]}>Emergency</Text>
            </TouchableOpacity>
          </View>

          {/* hold-to-SOS */}
          <Pressable onPressIn={sosStart} onPressOut={sosEnd} style={[st.sosBig, { borderColor: colors.danger, backgroundColor: colors.danger + '14' }]}>
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.danger + '55', transform: [{ scaleX: sosProg }] }]} />
            <View style={[st.sosIcon, { backgroundColor: colors.danger }]}><Text style={{ fontSize: 20 }}>🆘</Text></View>
            <View style={{ flex: 1 }}>
              <Text style={{ color: colors.danger, fontWeight: '900', fontSize: 15 }}>HOLD FOR SOS</Text>
              <Text style={{ color: colors.textDim, fontSize: 12 }}>Alerts your circle and shares your live location</Text>
            </View>
          </Pressable>

          {shareToggleRow}

          {/* members */}
          <View style={st.secHead}>
            <Text style={[st.secTitle, { color: colors.text }]}>Family Members</Text>
            <TouchableOpacity onPress={invite}><Text style={{ color: colors.primary, fontWeight: '700', fontSize: 13 }}>+ Invite</Text></TouchableOpacity>
          </View>
          <View style={[st.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
            {roster.map(memberRow)}
          </View>

          {/* today's highlights */}
          {highlights.length > 0 && (
            <>
              <View style={st.secHead}><Text style={[st.secTitle, { color: colors.text }]}>Today&apos;s Highlights</Text></View>
              <View style={[st.card, { backgroundColor: colors.card, borderColor: colors.border }]}>
                {highlights.map((h, i) => (
                  <View key={i} style={[st.row, { borderColor: colors.border }, i === 0 && { borderTopWidth: 0 }]}>
                    <Text style={{ fontSize: 16 }}>{h.icon}</Text>
                    <Text style={{ flex: 1, color: colors.text, fontSize: 13.5 }} numberOfLines={2}>{h.text}</Text>
                    <Text style={{ color: colors.textFaint, fontSize: 11 }}>{ago(h.at)}</Text>
                  </View>
                ))}
              </View>
            </>
          )}
          <View style={{ height: 24 + insets.bottom }} />
        </ScrollView>
      )}

      {/* ── Check-in sheet ── */}
      <Modal visible={checkin} transparent animationType="slide" onRequestClose={() => setCheckin(false)}>
        <KeyboardAvoid style={st.modalWrap}>
          <Pressable style={{ flex: 1 }} onPress={() => setCheckin(false)} />
          <View style={[st.modal, { backgroundColor: colors.surfaceSolid, borderColor: colors.border, paddingBottom: 28 + insets.bottom }]}>
            <Text style={[st.modalTitle, { color: colors.text }]}>Let your family know</Text>
            <View style={st.checkGrid}>
              {CHECKINS.map((c) => (
                <TouchableOpacity key={c.label} onPress={() => sendCheckin(c)}
                  style={[st.checkBtn, { backgroundColor: c.color + '1e', borderColor: c.color + '55' }]}>
                  <Text style={{ fontSize: 18 }}>{c.emoji}</Text>
                  <Text style={{ color: colors.text, fontWeight: '700', fontSize: 13.5 }}>{c.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            <TextInput value={note} onChangeText={setNote} placeholder="Add a note (optional)" placeholderTextColor={colors.textFaint}
              style={[st.noteInput, { color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]} />
            {/* Answers a guardian's check-in request and stops its ladder. Shown
                always: the request arrives as a notification, and the member
                should be able to answer it without hunting for context. */}
            <TouchableOpacity onPress={sendImOk} style={[st.okBtn, { borderColor: colors.success }]}>
              <Text style={{ fontSize: 16 }}>👍</Text>
              <Text style={{ color: colors.success, fontWeight: '800', fontSize: 14 }}>I&apos;m OK — answer a check-in request</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoid>
      </Modal>

      {/* ── Manage circle sheet ── */}
      <Modal visible={manage} transparent animationType="slide" onRequestClose={() => setManage(false)}>
        <KeyboardAvoid style={st.modalWrap}>
          <Pressable style={{ flex: 1 }} onPress={() => setManage(false)} />
          <View style={[st.modal, { backgroundColor: colors.surfaceSolid, borderColor: colors.border, paddingBottom: 28 + insets.bottom }]}>
            <Text style={[st.modalTitle, { color: colors.text }]}>{active?.name}</Text>

            {myRole === 'guardian' && (
              <View style={{ flexDirection: 'row', gap: 8, marginBottom: 4 }}>
                <TextInput value={renameTxt} onChangeText={setRenameTxt} placeholder="Rename circle" placeholderTextColor={colors.textFaint}
                  style={[st.noteInput, { flex: 1, marginTop: 0, color: colors.text, borderColor: colors.border, backgroundColor: colors.surface }]}
                  returnKeyType="done" onSubmitEditing={doRename} />
                <TouchableOpacity onPress={doRename} disabled={!renameTxt.trim() || busy}
                  style={[st.saveBtn, { backgroundColor: renameTxt.trim() ? colors.primary : colors.border }]}>
                  {busy ? <ActivityIndicator color="#fff" size="small" /> : <Ionicons name="checkmark" size={20} color="#fff" />}
                </TouchableOpacity>
              </View>
            )}

            <TouchableOpacity onPress={() => { setManage(false); openAdd(); }} style={[st.mRow, { borderColor: colors.border }]}>
              <Ionicons name="person-add" size={19} color={colors.primary} /><Text style={[st.mTxt, { color: colors.text }]}>Add from contacts</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setManage(false); invite(); }} style={[st.mRow, { borderColor: colors.border }]}>
              <Ionicons name="key-outline" size={19} color={colors.primary} /><Text style={[st.mTxt, { color: colors.text }]}>Share an invite code</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setManage(false); router.push({ pathname: '/family-setup' as any, params: { from: 'family' } }); }} style={[st.mRow, { borderColor: colors.border }]}>
              <Ionicons name="add-circle-outline" size={19} color={colors.primary} /><Text style={[st.mTxt, { color: colors.text }]}>Create or join another space</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setManage(false); active && router.push({ pathname: '/chat', params: { id: active.id } } as any); }} style={[st.mRow, { borderColor: colors.border }]}>
              <Ionicons name="chatbubbles" size={19} color={colors.primary} /><Text style={[st.mTxt, { color: colors.text }]}>Open circle chat</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => { setManage(false); router.push('/emergency-sos' as any); }} style={[st.mRow, { borderColor: colors.border }]}>
              <Ionicons name="medkit" size={19} color={colors.danger} /><Text style={[st.mTxt, { color: colors.text }]}>Emergency SOS (trusted contacts)</Text>
            </TouchableOpacity>
            <Text style={{ color: colors.textFaint, fontSize: 12, paddingVertical: 8 }}>
              Tap a member for their details and history. Long-press to change their role or remove them.
            </Text>
            <TouchableOpacity onPress={doLeave} style={[st.mRow, { borderColor: colors.border }]}>
              <Ionicons name="exit-outline" size={19} color={colors.danger} /><Text style={[st.mTxt, { color: colors.danger }]}>Leave circle</Text>
            </TouchableOpacity>
            {myRole === 'guardian' && (
              <TouchableOpacity onPress={doDelete} disabled={busy} style={[st.mRow, { borderColor: colors.border }]}>
                <Ionicons name="trash" size={19} color={colors.danger} /><Text style={[st.mTxt, { color: colors.danger, fontWeight: '800' }]}>Delete circle</Text>
              </TouchableOpacity>
            )}
          </View>
        </KeyboardAvoid>
      </Modal>
    </View>
  );
}

const st = StyleSheet.create({
  screen: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  dash: { padding: 14 },
  greetRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 12 },
  chip: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 14, paddingVertical: 7 },
  status: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 12, borderWidth: 1, borderRadius: 16, marginBottom: 10 },
  statusIcon: { width: 38, height: 38, borderRadius: 19, alignItems: 'center', justifyContent: 'center' },
  avatarRow: { flexDirection: 'row', alignItems: 'center' },
  miniDot: { width: 26, height: 26, borderRadius: 13, alignItems: 'center', justifyContent: 'center', borderWidth: 2 },
  miniDotTxt: { color: '#fff', fontWeight: '800', fontSize: 11 },
  mapCard: { height: 200, borderRadius: 18, borderWidth: 1, overflow: 'hidden', marginBottom: 10 },
  mapBadge: { position: 'absolute', top: 10, right: 10, flexDirection: 'row', alignItems: 'center', gap: 5, paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, borderWidth: 1 },
  collapse: { position: 'absolute', top: 12, right: 12, width: 38, height: 38, borderRadius: 19, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  // 5 tiles wrap onto two rows at ~3 per row (30% basis + the 10px gaps).
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 10 },
  tile: { flexBasis: '30%', flexGrow: 1, alignItems: 'center', justifyContent: 'center', gap: 5, height: 66, borderWidth: 1, borderRadius: 16 },
  tileTxt: { fontSize: 12.5, fontWeight: '700' },
  badge: { position: 'absolute', top: 6, right: 10, minWidth: 18, height: 18, borderRadius: 9, borderWidth: 1.5, paddingHorizontal: 4, alignItems: 'center', justifyContent: 'center' },
  badgeTxt: { color: '#fff', fontSize: 10, fontWeight: '800' },
  sosBig: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderWidth: 1.5, borderRadius: 18, overflow: 'hidden', marginBottom: 6 },
  sosIcon: { width: 42, height: 42, borderRadius: 21, alignItems: 'center', justifyContent: 'center' },
  shareRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: 8 },
  secHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8, marginBottom: 8 },
  secTitle: { fontSize: 13, fontWeight: '800', textTransform: 'uppercase', letterSpacing: 0.4 },
  card: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, marginBottom: 4 },
  sheet: { borderTopWidth: 1, borderTopLeftRadius: 18, borderTopRightRadius: 18, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 14, gap: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 9, borderTopWidth: StyleSheet.hairlineWidth },
  dot: { width: 34, height: 34, borderRadius: 17, alignItems: 'center', justifyContent: 'center' },
  dotTxt: { color: '#fff', fontWeight: '800' },
  rowBtn: { padding: 6 },
  modalWrap: { flex: 1, justifyContent: 'flex-end', backgroundColor: 'rgba(0,0,0,0.45)' },
  modal: { borderTopLeftRadius: 20, borderTopRightRadius: 20, borderWidth: 1, padding: 16, paddingBottom: 28, gap: 8 },
  modalTitle: { fontSize: 17, fontWeight: '800', marginBottom: 6, textAlign: 'center' },
  checkGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  checkBtn: { flexBasis: '47%', flexGrow: 1, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, height: 52, borderRadius: 14, borderWidth: 1 },
  okBtn: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    height: 48, borderRadius: 13, borderWidth: 1.5, marginTop: 10 },
  noteInput: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, height: 46, marginTop: 4, fontSize: 14.5 },
  saveBtn: { width: 46, height: 46, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  mRow: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 13, borderTopWidth: StyleSheet.hairlineWidth },
  mTxt: { fontSize: 15, fontWeight: '600' },
});
