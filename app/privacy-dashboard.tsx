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
  Platform,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import Svg, { Circle } from 'react-native-svg';
import { getSettings, updateSettings, listTrustedContacts } from '../lib/chatService';
import { getSecurityOverview } from '../lib/security';
import { hasPIN } from './(constants)/authService';
import { E2EE_ENABLED } from '../constants/flags';
import { isMfaEnabled } from '../lib/mfa';
import { isVaultSetup } from '../services/security/duressVault';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';


const TOP = Platform.OS === 'android' ? (StatusBar.currentHeight ?? 0) : 44;
// v2: holds only what was really read from (or saved to) the actual settings,
// kept as the last known value for when a request fails. v1 also stored rows
// that had merely been tapped, so it is not read any more.
const STORAGE_KEY = 'vc_privacy_settings_v2';

type PrivacyLevel = 'everyone' | 'contacts' | 'nobody';

interface PrivacySettings {
  pinSet: boolean;
  duressPin: boolean;
  biometricLock: boolean;
  trustedContacts: boolean;
  lastSeenHidden: boolean;
  readReceiptsOff: boolean;
  lastSeenPrivacy: PrivacyLevel;
  profilePhotoPrivacy: PrivacyLevel;
  aboutPrivacy: PrivacyLevel;
  onlineStatus: boolean; // true = show, false = hide
  blockedCount: number;
}

const DEFAULT_SETTINGS: PrivacySettings = {
  pinSet: false,
  duressPin: false,
  biometricLock: false,
  trustedContacts: false,
  lastSeenHidden: false,
  readReceiptsOff: false,
  lastSeenPrivacy: 'everyone',
  profilePhotoPrivacy: 'everyone',
  aboutPrivacy: 'everyone',
  onlineStatus: true,
  blockedCount: 0,
};

type FeatureKey = 'pinSet' | 'duressPin' | 'biometricLock' | 'trustedContacts' | 'lastSeenHidden' | 'readReceiptsOff';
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
// are gone: tapping them only flipped a local flag and raised the score.
// Points add up to 100 together with E2E_POINTS.
const E2E_POINTS = 10;
const FEATURES: FeatureItem[] = [
  { key: 'pinSet', label: 'PIN Set', points: 15, suggestion: 'Set a PIN to add a second layer of security.' },
  { key: 'duressPin', label: 'Duress PIN Configured', points: 15, suggestion: 'Set a duress PIN: entering it opens a decoy account instead of your real one. Nothing is deleted.', route: '/duresspin' },
  { key: 'biometricLock', label: 'Biometric Lock', points: 15, suggestion: 'Turn on Device MFA in Settings to require your fingerprint, face or PIN at launch.', route: '/settings' },
  { key: 'trustedContacts', label: 'Trusted Contacts Set', points: 15, suggestion: 'Add trusted contacts: the people who are alerted when you send an Emergency SOS.', route: '/trusted-contacts' },
  { key: 'lastSeenHidden', label: 'Last Seen Hidden', points: 15, suggestion: 'Hide your last seen to protect your activity.' },
  { key: 'readReceiptsOff', label: 'Read Receipts Off', points: 15, suggestion: 'Turn off read receipts for more privacy.' },
];


function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function PrivacyDashboardScreen() {
  const { colors } = useTheme();
  const s = useS();
  const router = useRouter();

  const [settings, setSettings] = useState<PrivacySettings>(DEFAULT_SETTINGS);
  const [loadErr, setLoadErr] = useState<unknown>(null);
  const [retrying, setRetrying] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);

  const fadeIn = useRef(new Animated.Value(0)).current;
  const scoreAnim = useRef(new Animated.Value(0)).current;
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
      const [bs, ov, pin, duress, mfa, trusted] = await Promise.all([
        getSettings().catch((e) => { failed = failed ?? e ?? true; return null; }),
        getSecurityOverview().catch(() => null),
        hasPIN().catch(() => false),
        isVaultSetup().catch(() => false),
        isMfaEnabled(),
        listTrustedContacts().catch((e) => { failed = failed ?? e ?? true; return null; }),
      ]);
      if (!alive.current) return;
      const next: PrivacySettings = {
        ...local,
        pinSet: !!pin,
        duressPin: !!duress,
        biometricLock: !!mfa,
        // A request that failed keeps the last value really read — it does not mean "off".
        trustedContacts: trusted ? trusted.length > 0 : local.trustedContacts,
        lastSeenHidden:  bs ? bs.lastSeenVisible === false : local.lastSeenHidden,
        readReceiptsOff: bs ? bs.readReceipts === false : local.readReceiptsOff,
        lastSeenPrivacy: bs ? (bs.lastSeenVisible ? 'everyone' : 'nobody') : local.lastSeenPrivacy,
        profilePhotoPrivacy: bs ? (bs.profilePhotoVisible ? 'everyone' : 'nobody') : local.profilePhotoPrivacy,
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

  const saveSettings = (updated: PrivacySettings) => {
    setSettings(updated);
    persist(updated);
  };

  // The score is the share of rows whose real setting is on — nothing else.
  const score = Math.min(
    (E2EE_ENABLED ? E2E_POINTS : 0) + FEATURES.reduce((n, f) => n + (settings[f.key] ? f.points : 0), 0),
    100,
  );

  useEffect(() => {
    Animated.timing(scoreAnim, { toValue: score, duration: 1200, useNativeDriver: false }).start();
  }, [score, scoreAnim]);

  const getScoreColor = () => {
    if (score >= 80) return colors.primary;
    if (score >= 50) return '#F59E0B';
    return colors.danger;
  };

  // Save one server-backed setting: show the new value at once, and put the old
  // one back (with the reason) if the server did not take it.
  const saveToServer = async (key: string, updated: PrivacySettings, patch: Parameters<typeof updateSettings>[0]) => {
    if (saving) return;
    const prev = settings;
    setSettings(updated);
    setSaving(key);
    try {
      await updateSettings(patch);
      persist(updated);
    } catch (e) {
      setSettings(prev);
      Alert.alert('Could not save', friendlyError(e, "Couldn't save that setting."));
    } finally {
      setSaving(null);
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

  const setPrivacyLevel = (key: 'lastSeenPrivacy' | 'profilePhotoPrivacy' | 'aboutPrivacy', value: PrivacyLevel) => {
    const updated = { ...settings, [key]: value };
    if (key === 'lastSeenPrivacy') {
      updated.lastSeenHidden = value === 'nobody';
      saveToServer(key, updated, { lastSeenVisible: value !== 'nobody' });
    } else if (key === 'profilePhotoPrivacy') {
      saveToServer(key, updated, { profilePhotoVisible: value !== 'nobody' });
    } else {
      saveSettings(updated);
    }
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
              stroke="rgba(255,255,255,0.06)"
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
  const renderPrivacyOption = (
    label: string,
    key: 'lastSeenPrivacy' | 'profilePhotoPrivacy' | 'aboutPrivacy',
    icon: string
  ) => {
    const value = settings[key];
    const options: { label: string; value: PrivacyLevel }[] = [
      { label: 'Everyone', value: 'everyone' },
      { label: 'My Contacts', value: 'contacts' },
      { label: 'Nobody', value: 'nobody' },
    ];

    return (
      <View style={s.privacyRow}>
        <View style={s.privacyLeft}>
          <Ionicons name={icon as any} size={20} color={colors.accent} style={{ marginRight: 10 }} />
          <Text style={s.privacyLabel}>{label}</Text>
        </View>
        <View style={s.privacyChips}>
          {options.map(opt => (
            <TouchableOpacity
              key={opt.value}
              style={[s.pChip, value === opt.value && s.pChipActive]}
              onPress={() => setPrivacyLevel(key, opt.value)}
            >
              <Text style={[s.pChipText, value === opt.value && s.pChipTextActive]}>{opt.label}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>
    );
  };

  const renderPrivacyControls = () => (
    <View style={s.section}>
      <Text style={s.sectionTitle}>Privacy Controls</Text>
      {renderPrivacyOption('Last Seen', 'lastSeenPrivacy', 'time')}
      {renderPrivacyOption('Profile Photo', 'profilePhotoPrivacy', 'person-circle')}
      {renderPrivacyOption('About', 'aboutPrivacy', 'information-circle')}

      {/* Online status */}
      <View style={s.privacyRow}>
        <View style={s.privacyLeft}>
          <Ionicons name="ellipse" size={20} color={settings.onlineStatus ? colors.primary : colors.textDim} style={{ marginRight: 10 }} />
          <Text style={s.privacyLabel}>Online Status</Text>
        </View>
        <View style={s.privacyChips}>
          <TouchableOpacity
            style={[s.pChip, settings.onlineStatus && s.pChipActive]}
            onPress={() => saveSettings({ ...settings, onlineStatus: true })}
          >
            <Text style={[s.pChipText, settings.onlineStatus && s.pChipTextActive]}>Show</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[s.pChip, !settings.onlineStatus && s.pChipActive]}
            onPress={() => saveSettings({ ...settings, onlineStatus: false })}
          >
            <Text style={[s.pChipText, !settings.onlineStatus && s.pChipTextActive]}>Hide</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Blocked contacts — the list lives at the end of Settings. ('/blocked' is
          the device-compromised lock screen, which has no way out.) */}
      <TouchableOpacity style={s.blockedRow} onPress={() => router.push({ pathname: '/settings', params: { section: 'blocked' } } as any)}>
        <View style={s.privacyLeft}>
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
      <LinearGradient colors={[colors.bg, '#F9FAFB', colors.bg]} style={StyleSheet.absoluteFill} />

      <Animated.View style={{ flex: 1, opacity: fadeIn }}>
        {/* Header */}
        <View style={s.header}>
          <TouchableOpacity onPress={() => router.back()} style={s.backBtn}>
            <Ionicons name="arrow-back" size={24} color={colors.text} />
          </TouchableOpacity>
          <Text style={s.headerTitle}>Privacy Dashboard</Text>
          <View style={{ width: 40 }} />
        </View>

        <ScrollView contentContainerStyle={{ paddingBottom: 60 }} showsVerticalScrollIndicator={false}>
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
    paddingTop: TOP + 8,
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
    borderBottomColor: 'rgba(255,255,255,0.04)',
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
  checkIconOff: { backgroundColor: 'rgba(255,255,255,0.08)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)' },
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
    borderBottomColor: 'rgba(255,255,255,0.04)',
  },
  privacyLeft: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
  privacyLabel: { fontSize: 14, color: c.text, fontWeight: '600' },
  privacyChips: { flexDirection: 'row', gap: 6 },
  pChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: '#111D32',
    borderWidth: 1,
    borderColor: c.border,
  },
  pChipActive: { backgroundColor: 'rgba(74,159,255,0.15)', borderColor: c.accent },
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
    borderBottomColor: 'rgba(255,255,255,0.04)',
  },
  suggestionLabel: { fontSize: 13, fontWeight: '600', color: c.text },
  suggestionText: { fontSize: 12, color: c.textDim, marginTop: 2, lineHeight: 18 },
  suggestionPoints: { fontSize: 13, fontWeight: '700', color: c.accent, marginLeft: 8 },
});
