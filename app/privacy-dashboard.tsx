/**
 * app/privacy-dashboard.tsx
 * Privacy Dashboard — security score, feature checklist, privacy controls.
 */

import { brandAlpha } from '../constants/theme';
import { Ionicons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { LinearGradient } from 'expo-linear-gradient';
import { Stack, useFocusEffect, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useRef, useState , useMemo} from 'react';
import {
  ActivityIndicator,
  Alert,
  Animated,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import Svg, { Circle } from 'react-native-svg';
import { getSettings, updateSettings, listTrustedContacts } from '../lib/chatService';
import { getSecurityOverview } from '../lib/security';
import { E2EE_ENABLED } from '../constants/flags';
import { isMfaEnabled } from '../lib/mfa';
import { isVaultSetup } from '../services/security/duressVault';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';


// v2: holds only what was really read from (or saved to) the actual settings,
// kept as the last known value for when a request fails. v1 also stored rows
// that had merely been tapped, so it is not read any more.
const STORAGE_KEY = 'vc_privacy_settings_v2';

// The server keeps last-seen visibility as on/off, so those are the only two
// choices offered. ("My Contacts" used to be offered too and was saved as plain
// "everyone".)
type PrivacyLevel = 'everyone' | 'nobody';

interface PrivacySettings {
  duressPin: boolean;
  biometricLock: boolean;
  trustedContacts: boolean;
  lastSeenHidden: boolean;
  readReceiptsOff: boolean;
  lastSeenPrivacy: PrivacyLevel;
  blockedCount: number;
}

const DEFAULT_SETTINGS: PrivacySettings = {
  duressPin: false,
  biometricLock: false,
  trustedContacts: false,
  lastSeenHidden: false,
  readReceiptsOff: false,
  lastSeenPrivacy: 'everyone',
  blockedCount: 0,
};

type FeatureKey = 'duressPin' | 'biometricLock' | 'trustedContacts' | 'lastSeenHidden' | 'readReceiptsOff';
// The two rows that are switched right here (saved to the server).
type ToggleKey = 'lastSeenHidden' | 'readReceiptsOff';

interface FeatureItem {
  key: FeatureKey;
  label: string;
  points: number;
  suggestion: string;
  /** Screen that owns the setting, for rows that cannot be switched from here. */
  route?: string;
}

// Every row mirrors a setting that really exists and is read on load, so a row
// is ticked (and scores) only when that setting is on. The rows this list used
// to have with nothing behind them — Face Lock, Screenshot Protection, 2FA —
// are gone: tapping them only flipped a local flag and raised the score. So is
// "PIN Set": it read a PIN that only a retired sign-up screen could create, so
// it could never be ticked and capped the score at 85.
// Points add up to 100 together with E2E_POINTS.
const E2E_POINTS = 10;
const FEATURES: FeatureItem[] = [
  { key: 'duressPin', label: 'Duress PIN Configured', points: 18, suggestion: 'Set a duress PIN: entering it opens a decoy account instead of your real one. Nothing is deleted.', route: '/duresspin' },
  { key: 'biometricLock', label: 'Device Lock at Launch', points: 18, suggestion: 'Turn on Device MFA in Settings to require your fingerprint, face or PIN at launch.', route: '/settings' },
  { key: 'trustedContacts', label: 'Trusted Contacts Set', points: 18, suggestion: 'Add trusted contacts: the people who are alerted when you send an Emergency SOS.', route: '/trusted-contacts' },
  { key: 'lastSeenHidden', label: 'Last Seen Hidden', points: 18, suggestion: 'Hide your last seen to protect your activity.' },
  { key: 'readReceiptsOff', label: 'Read Receipts Off', points: 18, suggestion: 'Turn off read receipts for more privacy.' },
];


function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function PrivacyDashboardScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const [settings, setSettings] = useState<PrivacySettings>(DEFAULT_SETTINGS);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const [retrying, setRetrying] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  const savingRef = useRef(false);

  const fadeIn = useRef(new Animated.Value(0)).current;
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    Animated.timing(fadeIn, { toValue: 1, duration: 400, useNativeDriver: true }).start();
    return () => { alive.current = false; };
  }, [fadeIn]);

  const persist = (v: PrivacySettings) => { AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(v)).catch(() => {}); };

  const loadSettings = useCallback(async () => {
    let failed: unknown = null;
    try {
      let local = DEFAULT_SETTINGS;
      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY);
        if (raw) {
          local = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
          if (alive.current) setSettings(local);   // last known values first, then refresh
        }
      } catch {}
      // Overlay REAL state so the score + checklist reflect reality, not local guesses.
      const [bs, ov, duress, mfa, trusted] = await Promise.all([
        getSettings().catch((e) => { failed = failed ?? e ?? true; return null; }),
        getSecurityOverview().catch(() => null),
        isVaultSetup().catch(() => false),
        isMfaEnabled(),
        listTrustedContacts().catch((e) => { failed = failed ?? e ?? true; return null; }),
      ]);
      // A save started while this was loading knows better than this answer does.
      if (!alive.current || savingRef.current) return;
      const next: PrivacySettings = {
        ...local,
        duressPin: !!duress,
        biometricLock: !!mfa,
        // A request that failed keeps the last value really read — it does not mean "off".
        trustedContacts: trusted ? trusted.length > 0 : local.trustedContacts,
        lastSeenHidden:  bs ? bs.lastSeenVisible === false : local.lastSeenHidden,
        readReceiptsOff: bs ? bs.readReceipts === false : local.readReceiptsOff,
        lastSeenPrivacy: bs ? (bs.lastSeenVisible === false ? 'nobody' : 'everyone') : (local.lastSeenHidden ? 'nobody' : 'everyone'),
        blockedCount: ov ? ov.blockedContacts : local.blockedCount,
      };
      setSettings(next);
      setLoadErr(failed);
      persist(next);
    } finally {
      if (alive.current) setRetrying(false);
    }
  }, []);

  // Reload whenever the screen is shown again: several rows are changed on
  // other screens (Duress PIN, Settings, Trusted contacts).
  useFocusEffect(useCallback(() => { loadSettings(); }, [loadSettings]));

  // The score is the share of rows whose real setting is on — nothing else.
  const score = Math.min(
    (E2EE_ENABLED ? E2E_POINTS : 0) + FEATURES.reduce((n, f) => n + (settings[f.key] ? f.points : 0), 0),
    100,
  );

  const getScoreColor = () => {
    if (score >= 80) return colors.primary;
    if (score >= 50) return '#F59E0B';
    return colors.danger;
  };

  // Save one server-backed setting: show the new value at once, and put the old
  // one back (with the reason) if the server did not take it.
  const saveToServer = async (key: string, updated: PrivacySettings, patch: Parameters<typeof updateSettings>[0]) => {
    // A ref: two taps in the same frame both see the old `saving` state.
    if (savingRef.current) return;
    savingRef.current = true;
    const prev = settings;
    setSettings(updated);
    setSaving(key);
    try {
      await updateSettings(patch);
      persist(updated);
    } catch (e) {
      if (alive.current) setSettings(prev);
      Alert.alert('Could not save', friendlyError(e, "Couldn't save that setting."));
    } finally {
      savingRef.current = false;
      if (alive.current) setSaving(null);
    }
  };

  const toggleFeature = (key: ToggleKey) => {
    const on = !settings[key];
    if (key === 'readReceiptsOff') {
      saveToServer(key, { ...settings, readReceiptsOff: on }, { readReceipts: !on });
    } else {
      saveToServer(key, { ...settings, lastSeenHidden: on, lastSeenPrivacy: on ? 'nobody' : 'everyone' }, { lastSeenVisible: !on });
    }
  };

  const setLastSeen = (value: PrivacyLevel) => {
    if (settings.lastSeenPrivacy === value) return;
    saveToServer('lastSeenPrivacy', { ...settings, lastSeenPrivacy: value, lastSeenHidden: value === 'nobody' }, { lastSeenVisible: value !== 'nobody' });
  };

  const suggestions = FEATURES.filter(f => !settings[f.key]);

  // ── Score Ring ──
  const renderScoreRing = () => {
    const size = 160;
    const strokeWidth = 10;
    const radius = (size - strokeWidth) / 2;
    const circumference = 2 * Math.PI * radius;
    const progress = score / 100;

    return (
      <View style={s.scoreContainer}>
        <View style={s.ringWrapper}>
          <Svg width={size} height={size} style={{ transform: [{ rotate: '-90deg' }] }}>
            {/* Background ring */}
            <Circle
              cx={size / 2}
              cy={size / 2}
              r={radius}
              stroke={colors.border}
              strokeWidth={strokeWidth}
              fill="transparent"
            />
            {/* Progress ring */}
            <Circle
              cx={size / 2}
              cy={size / 2}
              r={radius}
              stroke={getScoreColor()}
              strokeWidth={strokeWidth}
              fill="transparent"
              strokeDasharray={`${circumference}`}
              strokeDashoffset={circumference * (1 - progress)}
              strokeLinecap="round"
            />
          </Svg>
          <View style={s.scoreTextContainer}>
            <Text style={[s.scoreNumber, { color: getScoreColor() }]}>{score}</Text>
            <Text style={s.scoreLabel}>Security Score</Text>
          </View>
        </View>

        <Text style={s.scoreHint}>
          {score >= 80 ? 'Excellent! Your account is well protected.' :
           score >= 50 ? 'Good, but there\'s room for improvement.' :
           'Your security needs attention. Enable more features below.'}
        </Text>
      </View>
    );
  };

  // ── Feature Checklist ──
  // A row is ticked only by the real setting. The two server-backed rows are
  // switched here; the others open the screen that owns the setting.
  const renderChecklist = () => (
    <View style={s.section}>
      <Text style={s.sectionTitle}>Security Features</Text>
      <View style={s.checkRow}>
        <View style={[s.checkIcon, E2EE_ENABLED ? s.checkIconOn : s.checkIconOff]}>
          <Ionicons name={E2EE_ENABLED ? 'checkmark' : 'close'} size={14} color={E2EE_ENABLED ? '#FFF' : colors.textDim} />
        </View>
        <Text style={[s.checkLabel, !E2EE_ENABLED && { color: colors.textDim }]}>E2E Encryption</Text>
        {E2EE_ENABLED && (
          <View style={s.alwaysBadge}>
            <Text style={s.alwaysBadgeText}>Always On</Text>
          </View>
        )}
      </View>
      {FEATURES.map((f) => {
        const enabled = !!settings[f.key];
        const isToggle = f.key === 'lastSeenHidden' || f.key === 'readReceiptsOff';
        return (
          <TouchableOpacity
            key={f.key}
            style={s.checkRow}
            onPress={() => {
              if (isToggle) toggleFeature(f.key as ToggleKey);
              else if (f.route) router.push(f.route as any);
            }}
            disabled={(!isToggle && !f.route) || saving !== null}
          >
            <View style={[s.checkIcon, enabled ? s.checkIconOn : s.checkIconOff]}>
              <Ionicons
                name={enabled ? 'checkmark' : 'close'}
                size={14}
                color={enabled ? '#FFF' : colors.textDim}
              />
            </View>
            <Text style={[s.checkLabel, !enabled && { color: colors.textDim }]}>{f.label}</Text>
            {saving === f.key
              ? <ActivityIndicator size="small" color={colors.primary} />
              : f.route ? <Ionicons name="chevron-forward" size={16} color={colors.textDim} /> : null}
          </TouchableOpacity>
        );
      })}
    </View>
  );

  // ── Privacy Options ──
  // Only what is really saved and enforced is offered here. "Profile Photo",
  // "About" and a Show/Hide "Online Status" used to sit in this card too: the
  // server has no About or online setting, and stores but never applies the
  // photo one, so those chips changed nothing for anyone else.
  const renderPrivacyControls = () => (
    <View style={s.section}>
      <Text style={s.sectionTitle}>Privacy Controls</Text>
      <View style={s.privacyRow}>
        <View style={s.privacyLeft}>
          <Ionicons name="time" size={20} color={colors.accent} style={{ marginRight: 10 }} />
          <Text style={s.privacyLabel}>Last Seen</Text>
          {saving === 'lastSeenPrivacy' && <ActivityIndicator size="small" color={colors.primary} style={{ marginLeft: 10 }} />}
        </View>
        <View style={s.privacyChips}>
          {([{ label: 'Everyone', value: 'everyone' }, { label: 'Nobody', value: 'nobody' }] as { label: string; value: PrivacyLevel }[]).map(opt => (
            <TouchableOpacity
              key={opt.value}
              style={[s.pChip, settings.lastSeenPrivacy === opt.value && s.pChipActive]}
              onPress={() => setLastSeen(opt.value)}
              disabled={saving !== null}
            >
              <Text style={[s.pChipText, settings.lastSeenPrivacy === opt.value && s.pChipTextActive]}>{opt.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>

      {/* Online status is hidden per person, by Ghost Mode — there is no
          account-wide switch for it. */}
      <TouchableOpacity style={[s.blockedRow, s.rowLine]} onPress={() => router.push('/ghost-mode' as any)}>
        <View style={[s.privacyLeft, { marginBottom: 0, flex: 1 }]}>
          <Ionicons name="glasses-outline" size={20} color={colors.accent} style={{ marginRight: 10 }} />
          <View style={{ flex: 1 }}>
            <Text style={s.privacyLabel}>Online, typing &amp; read status</Text>
            <Text style={s.privacySub}>Hide them from specific people with Ghost Mode</Text>
          </View>
        </View>
        <Ionicons name="chevron-forward" size={16} color={colors.accent} />
      </TouchableOpacity>

      {/* Blocked contacts — the list lives at the end of Settings. ('/blocked' is
          the device-compromised lock screen, which has no way out.) */}
      <TouchableOpacity style={s.blockedRow} onPress={() => router.push({ pathname: '/settings', params: { section: 'blocked' } } as any)}>
        <View style={[s.privacyLeft, { marginBottom: 0 }]}>
          <Ionicons name="ban" size={20} color={colors.danger} style={{ marginRight: 10 }} />
          <Text style={s.privacyLabel}>Blocked Contacts</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center' }}>
          <Text style={s.blockedCount}>{settings.blockedCount}</Text>
          <Text style={s.manageLink}>Manage</Text>
          <Ionicons name="chevron-forward" size={16} color={colors.accent} />
        </View>
      </TouchableOpacity>
    </View>
  );

  // ── Suggestions ──
  const renderSuggestions = () => {
    if (suggestions.length === 0) return null;

    return (
      <View style={s.section}>
        <Text style={s.sectionTitle}>Improve Your Score</Text>
        {suggestions.map((f, i) => (
          <View key={i} style={s.suggestionRow}>
            <Ionicons name="arrow-up-circle" size={18} color={colors.accent} style={{ marginRight: 10, marginTop: 1 }} />
            <View style={{ flex: 1 }}>
              <Text style={s.suggestionLabel}>{f.label}</Text>
              <Text style={s.suggestionText}>{f.suggestion}</Text>
            </View>
            <Text style={s.suggestionPoints}>+{f.points}</Text>
          </View>
        ))}
      </View>
    );
  };

  return (
    <View style={s.container}>
      <Stack.Screen options={{ headerShown: false }} />
      <LinearGradient colors={[colors.bg, colors.surfaceSolid, colors.bg]} style={StyleSheet.absoluteFill} />

      <Animated.View style={{ flex: 1, opacity: fadeIn }}>
        {/* Header */}
        <View style={[s.header, { paddingTop: insets.top + 8 }]}>
          <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={s.headerTitle}>Privacy Dashboard</Text>
          <View style={{ width: 40 }} />
        </View>

        <ScrollView contentContainerStyle={{ paddingBottom: 60 + insets.bottom }} showsVerticalScrollIndicator={false}>
          {renderScoreRing()}
          {!!loadErr && (
            <LoadError
              compact
              style={{ marginHorizontal: 16, marginTop: 12 }}
              error={loadErr}
              fallback="Couldn't load some of your settings."
              onRetry={() => { setRetrying(true); loadSettings(); }}
              retrying={retrying}
            />
          )}
          {renderChecklist()}
          {renderPrivacyControls()}
          {renderSuggestions()}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingBottom: 12,
  },
  backBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { fontSize: 18, fontWeight: '700', color: c.text },

  // Score ring
  scoreContainer: { alignItems: 'center', marginTop: 12, marginBottom: 8, paddingHorizontal: 24 },
  ringWrapper: { position: 'relative', width: 160, height: 160, justifyContent: 'center', alignItems: 'center' },
  scoreTextContainer: { position: 'absolute', alignItems: 'center' },
  scoreNumber: { fontSize: 42, fontWeight: '800' },
  scoreLabel: { fontSize: 12, color: c.textDim, marginTop: -2 },
  scoreHint: { fontSize: 13, color: c.textDim, textAlign: 'center', marginTop: 12, lineHeight: 20 },

  // Sections
  section: {
    marginHorizontal: 16,
    marginTop: 20,
    backgroundColor: c.card,
    borderRadius: 16,
    padding: 16,
    borderWidth: 1,
    borderColor: c.border,
  },
  sectionTitle: { fontSize: 16, fontWeight: '700', color: c.text, marginBottom: 12 },

  // Checklist
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: c.separator,
  },
  checkIcon: {
    width: 24,
    height: 24,
    borderRadius: 12,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  checkIconOn: { backgroundColor: c.primary },
  checkIconOff: { backgroundColor: c.surface, borderWidth: 1, borderColor: c.border },
  checkLabel: { fontSize: 14, color: c.text, fontWeight: '500', flex: 1 },
  alwaysBadge: {
    backgroundColor: brandAlpha(0.15),
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
  },
  alwaysBadgeText: { fontSize: 10, color: c.primary, fontWeight: '700' },

  // Privacy controls
  privacyRow: {
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: c.separator,
  },
  privacyLeft: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  privacyLabel: { fontSize: 14, color: c.text, fontWeight: '600' },
  privacySub: { fontSize: 12, color: c.textDim, marginTop: 2 },
  rowLine: { borderBottomWidth: 1, borderBottomColor: c.separator },
  privacyChips: { flexDirection: 'row', gap: 6 },
  pChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.border,
  },
  pChipActive: { backgroundColor: brandAlpha(0.15), borderColor: c.accent },
  pChipText: { fontSize: 12, color: c.textDim, fontWeight: '600' },
  pChipTextActive: { color: c.accent },

  blockedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 12,
  },
  blockedCount: { fontSize: 14, fontWeight: '700', color: c.text, marginRight: 8 },
  manageLink: { fontSize: 13, color: c.accent, fontWeight: '600', marginRight: 4 },

  // Suggestions
  suggestionRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: c.separator,
  },
  suggestionLabel: { fontSize: 13, fontWeight: '600', color: c.text },
  suggestionText: { fontSize: 12, color: c.textDim, marginTop: 2, lineHeight: 18 },
  suggestionPoints: { fontSize: 13, fontWeight: '700', color: c.accent, marginLeft: 8 },
});
