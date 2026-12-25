// app/chat-backup.tsx — Chat backup (WhatsApp-style, single simple screen).
//
// One BACK UP button (no passphrase — the key is account-managed), Last Backup
// times, and a few settings: frequency, network.
//
// What the copy on this screen may and may not say (see lib/cloudBackup.ts):
//   • A backup goes to the app's private storage and, when a Google account is
//     connected, to that account's Drive. Nothing uploads it to our server.
//   • The on-device copy is deleted with the app, so after a reinstall only the
//     Drive copy can be restored — from this screen, by hand. Nothing restores
//     by itself.
//   • The key is issued and kept by the server, so the backup is protected by
//     the account, not end-to-end encrypted.
//
// There is deliberately no "Include videos" switch: backups hold messages only
// and nothing in lib/cloudBackup.ts or lib/backupScheduler.ts reads the stored
// `includeVideos` value, so the switch that used to be here did nothing.

import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, ScrollView, Alert, ActivityIndicator,
} from 'react-native';
import { Stack, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../lib/theme';
import { friendlyError } from '../lib/friendlyError';
import { type Palette } from '../constants/theme';
import {
  backupToGoogleDrive, restoreFromGoogleDrive,
  writeLocalBackup, restoreLocalBackup, listLocalBackups, type LocalBackup,
} from '../lib/cloudBackup';
import { driveBackupMeta, getDriveEmail, getDriveToken } from '../lib/googleDrive';
import {
  getBackupSettings, saveBackupSettings, markBackupDone, type BackupSettings,
} from '../lib/backupScheduler';

const FREQ = [
  { id: 'manual', label: 'Off' },
  { id: 'daily', label: 'Daily' },
  { id: 'weekly', label: 'Weekly' },
  { id: 'monthly', label: 'Monthly' },
] as const;
const NET = [
  { id: 'wifi', label: 'Wi-Fi only' },
  { id: 'any', label: 'Wi-Fi or mobile data' },
] as const;

function fmt(ms: number | undefined | null): string {
  if (!ms) return 'Never';
  const d = new Date(ms);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ', ' +
    d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export default function ChatBackupScreen() {
  const router = useRouter();
  const { colors } = useTheme();
  const s = useMemo(() => makeStyles(colors), [colors]);

  const [settings, setSettings] = useState<BackupSettings | null>(null);
  const [drive, setDrive] = useState<{ exists: boolean; modifiedTime?: string; unknown?: boolean }>({ exists: false });
  const [gEmail, setGEmail] = useState<string | null>(null);
  const [local, setLocal] = useState<LocalBackup[]>([]);
  const [busy, setBusy] = useState<'backup' | 'restore' | 'signin' | null>(null);
  const running = useRef(false);   // `busy` lags a render: two quick taps started two backups

  const refresh = async () => {
    setSettings(await getBackupSettings());
    driveBackupMeta().then(setDrive).catch(() => {});
    getDriveEmail().then(setGEmail).catch(() => {});
    listLocalBackups().then(setLocal).catch(() => {});
  };

  const connectGoogle = async () => {
    if (running.current) return;
    running.current = true;
    setBusy('signin');
    try {
      await getDriveToken(true);          // triggers the Google sign-in dialog
      setGEmail(await getDriveEmail());
      setDrive(await driveBackupMeta());
    } catch (e: any) {
      Alert.alert('Google sign-in failed', friendlyError(e, 'Please try again.'));
    } finally { running.current = false; setBusy(null); }
  };
  useEffect(() => { refresh(); }, []);

  const patch = async (p: Partial<BackupSettings>) => {
    const next = { ...(settings as BackupSettings), ...p };
    setSettings(next);
    await saveBackupSettings(next);
  };

  const onBackUp = async () => {
    if (running.current) return;
    running.current = true;
    setBusy('backup');
    try {
      await writeLocalBackup(new Date());           // device copy always
      let driveOk = false;
      try { await backupToGoogleDrive(true); driveOk = true; } catch { /* not signed in / cancelled / upload failed */ }
      await markBackupDone();
      await refresh();
      // With an account signed in, a miss means the Drive upload itself failed —
      // telling that user to "connect a Google Account" would be wrong.
      const driveFailed = !driveOk && !!(await getDriveEmail());
      Alert.alert('Backup complete', driveOk
        ? 'Backed up to Google Drive and this device.'
        : driveFailed
          ? 'Saved to this device, but the Google Drive backup did not complete. Check your connection and try again.'
          : 'Saved to this device only. This copy is removed if you uninstall the app — connect a Google account below to also back up to Drive.');
    } catch (e: any) {
      Alert.alert('Backup failed', friendlyError(e, 'Please try again.'));
    } finally { running.current = false; setBusy(null); }
  };

  const onRestore = () => {
    Alert.alert(
      'Restore chats?',
      'Restores messages from your Google Drive backup, or from the copy on this phone if Drive can’t be used. App settings saved in the backup replace the current ones. Restart the app afterwards.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Restore', onPress: async () => {
            if (running.current) return;
            running.current = true;
            setBusy('restore');
            try {
              let n = 0;
              let from = 'Google Drive';
              try { n = await restoreFromGoogleDrive(); }
              catch (driveErr: any) {
                try { n = await restoreLocalBackup(); from = 'the copy on this phone'; }   // fall back to local file
                catch (localErr: any) {
                  // No copy on the phone either. Report why Drive failed: only
                  // Drive's own "No backup found" means there is no backup — a
                  // sign-in or network failure used to be reported as that too.
                  throw localErr?.message === 'No local backup found' ? driveErr : localErr;
                }
              }
              Alert.alert('Restore complete', `${n} messages restored from ${from}. Restart the app to see them.`);
            } catch (e: any) {
              Alert.alert('Restore failed', e?.message === 'No backup found'
                ? 'No backup found in this Google account or on this phone.'
                : friendlyError(e, "Couldn't restore the backup. Check your connection and Google account, then try again."));
            } finally { running.current = false; setBusy(null); }
          } },
      ],
    );
  };

  if (!settings) return <View style={s.root} />;

  return (
    <View style={s.root}>
      <Stack.Screen options={{ headerShown: false }} />
      <View style={s.header}>
        <TouchableOpacity onPress={() => router.back()} style={s.iconBtn} hitSlop={8}>
          <Ionicons name="arrow-back" size={24} color={colors.text} />
        </TouchableOpacity>
        <Text style={s.headerTitle}>Chat backup</Text>
      </View>

      <ScrollView contentContainerStyle={{ paddingBottom: 40 }}>
        {/* Last backup + BACK UP */}
        <View style={s.top}>
          <Ionicons name="cloud-upload-outline" size={44} color={colors.primary} style={{ marginBottom: 12 }} />
          <Text style={s.topDesc}>
            Back up your messages so you can restore them later. A copy is kept on this phone, and in
            your Google Drive when a Google account is connected — only the Drive copy survives
            reinstalling the app.
          </Text>
          <View style={s.timesRow}>
            <Text style={s.timeLabel}>On device</Text>
            <Text style={s.timeVal}>{fmt(local[0]?.mtime)}</Text>
          </View>
          <View style={s.timesRow}>
            <Text style={s.timeLabel}>Google Drive</Text>
            <Text style={s.timeVal}>{drive.modifiedTime ? fmt(new Date(drive.modifiedTime).getTime()) : drive.unknown ? "Couldn't check" : 'Never'}</Text>
          </View>

          <TouchableOpacity style={[s.backupBtn, busy && s.btnOff]} onPress={onBackUp} disabled={!!busy} activeOpacity={0.85}>
            {busy === 'backup'
              ? <ActivityIndicator color="#fff" />
              : <Text style={s.backupTxt}>BACK UP</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={onRestore} disabled={!!busy} style={{ paddingVertical: 10 }}>
            <Text style={s.restoreLink}>{busy === 'restore' ? 'Restoring…' : 'Restore'}</Text>
          </TouchableOpacity>
        </View>

        <View style={s.divider} />

        {/* Auto backup */}
        <Text style={s.section}>AUTO BACKUP</Text>
        {FREQ.map(f => (
          <TouchableOpacity key={f.id} style={s.optRow} onPress={() => patch({ frequency: f.id })} activeOpacity={0.7}>
            <Ionicons name={settings.frequency === f.id ? 'radio-button-on' : 'radio-button-off'} size={22} color={settings.frequency === f.id ? colors.primary : colors.textDim} />
            <Text style={s.optLabel}>{f.label}</Text>
          </TouchableOpacity>
        ))}

        <View style={s.divider} />
        <Text style={s.section}>GOOGLE ACCOUNT</Text>
        <TouchableOpacity style={s.optRow} onPress={connectGoogle} disabled={!!busy} activeOpacity={0.7}>
          <Ionicons name="logo-google" size={20} color={colors.primary} />
          <Text style={[s.optLabel, { flex: 1 }]} numberOfLines={1}>{gEmail || 'Connect a Google account'}</Text>
          {busy === 'signin'
            ? <ActivityIndicator color={colors.primary} />
            : <Ionicons name="chevron-forward" size={18} color={colors.textDim} />}
        </TouchableOpacity>

        <View style={s.divider} />
        <Text style={s.section}>AUTO BACKUP OVER</Text>
        {NET.map(n => (
          <TouchableOpacity key={n.id} style={s.optRow} onPress={() => patch({ network: n.id })} activeOpacity={0.7}>
            <Ionicons name={settings.network === n.id ? 'radio-button-on' : 'radio-button-off'} size={22} color={settings.network === n.id ? colors.primary : colors.textDim} />
            <Text style={s.optLabel}>{n.label}</Text>
          </TouchableOpacity>
        ))}

        <Text style={s.note}>
          Backups are encrypted with a key VaultChat keeps for your account, so they are protected by
          your account rather than end-to-end encrypted. After reinstalling, sign in, connect the same
          Google account here and tap Restore.
        </Text>
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  root: { flex: 1, backgroundColor: c.bg },
  header: { flexDirection: 'row', alignItems: 'center', paddingTop: 54, paddingHorizontal: 12, paddingBottom: 12, backgroundColor: c.bg, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: c.border, gap: 8 },
  iconBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  headerTitle: { color: c.text, fontSize: 18, fontWeight: '700' },

  top: { alignItems: 'center', paddingHorizontal: 24, paddingTop: 24 },
  topDesc: { color: c.textDim, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  timesRow: { flexDirection: 'row', justifyContent: 'space-between', alignSelf: 'stretch', marginTop: 14, paddingHorizontal: 6 },
  timeLabel: { color: c.textDim, fontSize: 14 },
  timeVal: { color: c.text, fontSize: 14, fontWeight: '600' },
  backupBtn: { backgroundColor: c.primary, borderRadius: 26, paddingVertical: 14, paddingHorizontal: 48, marginTop: 22, minWidth: 200, alignItems: 'center' },
  btnOff: { opacity: 0.6 },
  backupTxt: { color: '#fff', fontSize: 15, fontWeight: '800', letterSpacing: 0.5 },
  restoreLink: { color: c.primary, fontSize: 14, fontWeight: '700' },

  divider: { height: StyleSheet.hairlineWidth, backgroundColor: c.separator, marginVertical: 12 },
  section: { color: c.textDim, fontSize: 11, fontWeight: '800', letterSpacing: 1, paddingHorizontal: 18, paddingBottom: 6 },
  optRow: { flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 18, paddingVertical: 13 },
  optLabel: { color: c.text, fontSize: 15 },
  note: { color: c.textFaint, fontSize: 12, lineHeight: 17, paddingHorizontal: 18, paddingTop: 18 },
});
