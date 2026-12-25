import { HEADER_TOP, SCREEN_BOTTOM } from '../constants/layout';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useFocusEffect, useRouter } from 'expo-router';
import { useEffect, useRef, useState, useCallback , useMemo, type ComponentProps } from 'react';
import { Alert, Animated, Easing, ActivityIndicator, Linking, ScrollView, StyleSheet, Switch, TouchableOpacity, View } from 'react-native';
import { brandAlpha, type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { AppText as Text, AuroraBackground } from '../components/ui';
import { readCache, writeCache } from '../lib/localCache';
import * as Location from 'expo-location';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { LoadError } from '../components/ui/LoadError';
import { friendlyError } from '../lib/friendlyError';
import { sosPosition, sosLocationLine } from '../lib/currentPosition';
import {
  sendSOS, listSOSHistory, listTrustedContacts, getSettings, updateSettings,
  type SOSHistoryItem, type TrustedContact, type UserSettings,
} from '../lib/chatService';
import {
  NOTIF_PREVIEW_OPTIONS, getNotifPreview, setNotifPreview,
  getRemoteLinkPreviews, setRemoteLinkPreviews, type NotifPreview,
} from '../lib/privacyPrefs';

type IoniconName = ComponentProps<typeof Ionicons>['name'];

const NAV: { id: string; icon: IoniconName; label: string; route: string }[] = [
  { id: 'chats', icon: 'chatbubble-ellipses-outline', label: 'Chats', route: '/(tabs)/chats' },
  { id: 'shield', icon: 'shield-checkmark-outline', label: 'Shield', route: '/dashboard' },
  { id: 'community', icon: 'people-outline', label: 'Community', route: '/communities' },
  { id: 'vault', icon: 'file-tray-full-outline', label: 'Vault', route: '/filevault' },
  { id: 'alerts', icon: 'notifications-outline', label: 'Alerts', route: '/notifications' },
];

// Only settings the server applies: profilePhotoVisible is stored, but nothing
// reads it when a photo is served, so it is not offered as a switch.
const SETTING_DEFS: { key: keyof UserSettings; title: string; desc: string; icon: IoniconName }[] = [
  { key:'discoverable',        title:'Discoverable',  desc:'Let others find you by phone or handle', icon:'search-outline' },
  { key:'lastSeenVisible',     title:'Last Seen',     desc:'Show your last-seen time to contacts',   icon:'eye-outline' },
  { key:'readReceipts',        title:'Read Receipts', desc:'Send read receipts in your chats',       icon:'checkmark-done-outline' },
];

type AlertsCache = { sos?: SOSHistoryItem[]; contacts?: TrustedContact[]; settings?: UserSettings | null };

function fmtTime(iso: string): string {
  const d = Date.now() - new Date(iso).getTime();
  const m = Math.floor(d / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return new Date(iso).toLocaleDateString();
}

function NotificationsContent() {
  const S = useS();
  const { colors } = useTheme();
  const router=useRouter();
  const [activeTab,setActiveTab]=useState<'alerts'|'settings'|'panic'>('alerts');
  const navTab='alerts';   // this screen is the Alerts tab of the bar below
  const [sos,setSos]=useState<SOSHistoryItem[]>([]);
  const [contacts,setContacts]=useState<TrustedContact[]>([]);
  const [settings,setSettings]=useState<UserSettings|null>(null);
  const [loading,setLoading]=useState(true);
  // What could not be loaded and is not covered by a saved copy either.
  const [loadErr,setLoadErr]=useState<{ sos?: unknown; contacts?: unknown; settings?: unknown }>({});
  // True once the server itself has answered the contacts request. Only then
  // does an empty list really mean "no trusted contacts".
  const [contactsConfirmed,setContactsConfirmed]=useState(false);
  const sendingRef=useRef(false);
  const alive=useRef(true);
  const [panicArmed,setPanicArmed]=useState(false);
  const [panicCountdown,setPanicCountdown]=useState(0);
  const [sending,setSending]=useState(false);
  const fadeIn=useRef(new Animated.Value(0)).current;
  const panicAnim=useRef(new Animated.Value(1)).current;
  const glowAnim=useRef(new Animated.Value(0)).current;

  // Device-local privacy prefs (lib/privacyPrefs) — these are real controls,
  // read by lib/messageNotifications.ts and components/LinkPreview.tsx.
  const [notifPreview, setNotifPreviewState] = useState<NotifPreview>('name');
  const [remoteLinks, setRemoteLinksState] = useState(false);

  const loadSos = useCallback(async () => { try { setSos(await listSOSHistory()); } catch {} }, []);

  useEffect(() => {
    let cancel = false;
    (async () => {
      const [n, l] = await Promise.all([getNotifPreview(), getRemoteLinkPreviews()]);
      if (cancel) return;
      setNotifPreviewState(n); setRemoteLinksState(l);
    })();
    return () => { cancel = true; };
  }, []);

  const load = useCallback(async () => {
    // Local-first: paint last-known SOS history / contacts / privacy settings, then refresh.
    const cached = await readCache<AlertsCache>('alerts');
    if (alive.current && cached) {
      setSos(cached.sos ?? []); setContacts(cached.contacts ?? []); setSettings(cached.settings ?? null);
      setLoading(false);
    }
    try {
      const err: { sos?: unknown; contacts?: unknown; settings?: unknown } = {};
      const [h, c, s] = await Promise.all([
        listSOSHistory().catch((e) => { err.sos = e ?? true; return null; }),
        listTrustedContacts().catch((e) => { err.contacts = e ?? true; return null; }),
        getSettings().catch((e) => { err.settings = e ?? true; return null; }),
      ]);
      if (!alive.current) return;
      // Fall back to cached values for any piece that failed, so a partial
      // network failure never blanks a section we already showed.
      const sosV = h ?? cached?.sos ?? [];
      const contactsV = c ?? cached?.contacts ?? [];
      const settingsV = s ?? cached?.settings ?? null;
      setSos(sosV); setContacts(contactsV); setSettings(settingsV);
      if (c) setContactsConfirmed(true);
      // An empty list after a failure must never read as "none".
      setLoadErr({
        sos: h || sosV.length ? undefined : err.sos,
        contacts: c || contactsV.length ? undefined : err.contacts,
        settings: settingsV ? undefined : err.settings,
      });
      // Save only what the server returned, now or earlier.
      writeCache<AlertsCache>('alerts', { sos: h ?? cached?.sos, contacts: c ?? cached?.contacts, settings: s ?? cached?.settings });
    } finally { if (alive.current) setLoading(false); }
  }, []);

  // On open and on return: contacts are added on another screen.
  useFocusEffect(useCallback(() => { load(); }, [load]));

  useEffect(()=>{
    alive.current = true;
    Animated.timing(fadeIn,{toValue:1,duration:500,useNativeDriver:true}).start();
    // CAPTURE THE LOOP SO IT CAN BE STOPPED (2026-09-17). The handle was
    // discarded, and the cleanup only flipped an unrelated flag belonging to
    // the async loader. useNativeDriver is false here (it
    // animates a colour), so it runs on the JS thread: opening this screen ONCE
    // made every later screen pay a 60fps JS tax for the rest of the process.
    // Invisible while you are on the screen - it only bites after you leave.
    const glow = Animated.loop(Animated.sequence([
      Animated.timing(glowAnim,{toValue:1,duration:1800,easing:Easing.inOut(Easing.ease),useNativeDriver:false}),
      Animated.timing(glowAnim,{toValue:0,duration:1800,easing:Easing.inOut(Easing.ease),useNativeDriver:false}),
    ]));
    glow.start();
    return () => { alive.current = false; glow.stop(); };
  },[fadeIn, glowAnim]);

  const fireSOS = useCallback(async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const pos = await sosPosition();   // never throws, waits a few seconds at most
      const r = await sendSOS(pos.lat, pos.lng, false, undefined, pos.ageMs);
      const sentTo = Number(r?.contactsNotified) || 0;
      const total = Math.max(sentTo, Number(r?.contactsTotal) || 0);
      if (sentTo > 0) {
        Alert.alert('Emergency alert sent',
          (total > sentTo
            ? `Sent to ${sentTo} of ${total} trusted contacts. The others have no phone that can receive alerts right now.`
            : `Sent to ${sentTo} trusted contact${sentTo === 1 ? '' : 's'}.`) + `\n\n${sosLocationLine(pos)}`,
          pos.noPermission ? [{ text: 'Open settings', onPress: () => { Linking.openSettings(); } }, { text: 'OK' }] : undefined);
      } else {
        Alert.alert('Nobody was alerted', (total > 0
          ? 'None of your trusted contacts has a phone that can receive alerts right now.'
          : 'You have no trusted contacts, so the alert reached no one.')
          + ' If you are in danger, call your local emergency number.');
      }
      loadSos();
    } catch (e: any) {
      Alert.alert('Could not send alert',
        `${friendlyError(e, "The alert couldn't be sent.")}\n\nWe could not confirm that anyone was alerted. If you are in danger, call your local emergency number.`,
        [{ text: 'Cancel', style: 'cancel' }, { text: 'Try again', onPress: () => { fireRef.current(); } }]);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  }, [loadSos]);
  const fireRef = useRef(fireSOS);
  fireRef.current = fireSOS;

  // Counts 3 · 2 · 1 a full second each, then sends.
  useEffect(()=>{
    if(panicCountdown<=0)return;
    const t=setTimeout(()=>{
      if(panicCountdown===1){ setPanicCountdown(0); setPanicArmed(false); fireSOS(); }
      else setPanicCountdown(c=>c-1);
    },1000);
    return()=>clearTimeout(t);
  },[panicCountdown, fireSOS]);

  // An armed countdown must stay in sight. Leaving the PANIC tab or the screen
  // cancels it — it used to keep running and send from behind another screen.
  const disarm = useCallback(()=>{ setPanicArmed(false); setPanicCountdown(0); },[]);
  useEffect(()=>{ if(activeTab!=='panic') disarm(); },[activeTab, disarm]);
  useFocusEffect(useCallback(()=>()=>{ disarm(); },[disarm]));

  const startPanicCountdown=()=>{
    // Ask now (not awaited), so the alert itself never waits on a permission dialog.
    Location.requestForegroundPermissionsAsync().catch(()=>{});
    setPanicArmed(true); setPanicCountdown(3);
    Animated.sequence([Animated.timing(panicAnim,{toValue:0.94,duration:100,useNativeDriver:true}),Animated.timing(panicAnim,{toValue:1,duration:300,useNativeDriver:true})]).start();
  };
  const armPanic=()=>{
    if(sending) return;
    if(panicArmed){ disarm(); return; }
    // Refuse only when the server has actually said there are none. A failed (or
    // still running) request is not "no contacts": the server holds the real list
    // and alerts it, so an emergency must not be blocked by it.
    if(contacts.length === 0 && contactsConfirmed){ Alert.alert('No trusted contacts', 'Add at least one trusted contact before using the panic button.'); return; }
    startPanicCountdown();
  };

  const toggleSetting = async (key: keyof UserSettings) => {
    if (!settings) return;
    const was = settings[key];
    setSettings({ ...settings, [key]: !was }); // optimistic
    try {
      await updateSettings({ [key]: !was } as Partial<UserSettings>);
      // The saved copy is painted on the next open: keep it in step.
      const cached = await readCache<AlertsCache>('alerts');
      if (cached?.settings) writeCache<AlertsCache>('alerts', { ...cached, settings: { ...cached.settings, [key]: !was } });
    }
    // Put back only this switch: another one may have been saved meanwhile.
    catch { setSettings(cur => (cur ? { ...cur, [key]: was } : cur)); Alert.alert('Could not save', 'Setting was not updated.'); }
  };

  const handleNav=(item:typeof NAV[0])=>{ if(item.id!=='alerts')router.push(item.route as any); };
  const panicBorderColor=glowAnim.interpolate({inputRange:[0,1],outputRange:['rgba(239,68,68,0.3)','rgba(239,68,68,0.8)']});

  return (
    <View style={S.container}>
      <AuroraBackground />
      <Animated.View style={{flex:1,opacity:fadeIn}}>
        <View style={S.header}>
          <TouchableOpacity hitSlop={4} accessibilityRole="button" accessibilityLabel="Back" onPress={()=>router.back()} style={S.backBtn}><Ionicons name="arrow-back" size={20} color={colors.primary} /></TouchableOpacity>
          <View style={{flex:1}}>
            <Text style={S.title}>Alerts & Safety</Text>
            <Text style={{color:colors.textFaint,fontSize:9,letterSpacing:2}}>EMERGENCY & PRIVACY CENTER</Text>
          </View>
        </View>

        <View style={S.tabs}>
          {[{id:'alerts',label:'SOS HISTORY'},{id:'settings',label:'PRIVACY'},{id:'panic',label:'PANIC'}].map(tab=>(
            <TouchableOpacity key={tab.id} onPress={()=>setActiveTab(tab.id as any)} style={[S.tab,activeTab===tab.id&&S.tabActive]} accessibilityRole="tab" accessibilityState={{ selected: activeTab === tab.id }}>
              <Text style={[S.tabText,{color:activeTab===tab.id?(tab.id==='panic'?colors.danger:colors.primary):colors.textFaint}]}>{tab.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <ScrollView contentContainerStyle={{paddingHorizontal:18,paddingBottom:110+SCREEN_BOTTOM}} showsVerticalScrollIndicator={false}>
          {loading && <ActivityIndicator color={colors.primary} style={{marginTop:30}}/>}

          {!loading && activeTab==='alerts' && (sos.length===0
            ? loadErr.sos ? <LoadError error={loadErr.sos} fallback="Couldn't load your SOS history." onRetry={load} />
            : <Text style={{color:colors.textFaint,textAlign:'center',marginTop:36,fontSize:13}}>No emergency alerts sent yet.{'\n'}Your SOS history will appear here.</Text>
            : sos.map((a)=>{
                const col = a.type==='emergency' ? colors.danger : colors.accent;
                return (
                  <View key={a.id} style={[S.alertRow,{borderLeftColor:col}]}>
                    <View style={{flex:1}}>
                      <View style={{flexDirection:'row',alignItems:'center',gap:8,marginBottom:4}}>
                        <View style={{backgroundColor:col+'18',borderRadius:5,paddingHorizontal:5,paddingVertical:2,borderWidth:1,borderColor:col}}><Text style={{color:col,fontSize:7,fontWeight:'800',letterSpacing:1}}>{a.type==='emergency'?'EMERGENCY':'TEST'}</Text></View>
                        <Text style={{color:colors.text,fontSize:12,fontWeight:'800'}}>SOS alert sent</Text>
                      </View>
                      <Text style={{color:colors.textDim,fontSize:12,lineHeight:17}}>Notified {a.contactsNotified} trusted contact{a.contactsNotified===1?'':'s'}{a.latitude!=null?' with your location':''}.</Text>
                      <Text style={{color:colors.textFaint,fontSize:9,marginTop:6}}>{fmtTime(a.createdAt)}</Text>
                    </View>
                  </View>
                );
              }))}

          {!loading && activeTab==='settings' && !settings && (
            <LoadError error={loadErr.settings} fallback="Couldn't load your privacy settings." onRetry={load} />
          )}

          {!loading && activeTab==='settings' && settings && (
            <View style={{marginTop:4}}>
              <Text style={{color:colors.textFaint,fontSize:9,fontWeight:'800',letterSpacing:2,marginBottom:10}}>PRIVACY</Text>
              {SETTING_DEFS.map((d)=>(
                <View key={d.key} style={S.settingRow}>
                  <View style={S.settingIcon}><Ionicons name={d.icon} size={20} color={colors.primary} /></View>
                  <View style={{flex:1}}>
                    <Text numberOfLines={1} style={{color:colors.text,fontSize:13,fontWeight:'700'}}>{d.title}</Text>
                    <Text style={{color:colors.textFaint,fontSize:10,marginTop:2}}>{d.desc}</Text>
                  </View>
                  <Switch value={!!settings[d.key]} onValueChange={()=>toggleSetting(d.key)} trackColor={{false:colors.border,true:colors.primary}} thumbColor={colors.card}/>
                </View>
              ))}

              {/* Notification preview. There is no "show message text" option:
                  the push carries no text to show — see lib/privacyPrefs.ts. */}
              <Text style={{color:colors.textFaint,fontSize:9,fontWeight:'800',letterSpacing:2,marginTop:18,marginBottom:10}}>NOTIFICATION PREVIEW</Text>
              {NOTIF_PREVIEW_OPTIONS.map((o)=>{
                const on = notifPreview === o.value;
                return (
                  <TouchableOpacity
                    key={o.value}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: on }}
                    style={[S.settingRow, on && {borderColor:colors.primary}]}
                    onPress={()=>{ setNotifPreviewState(o.value); setNotifPreview(o.value); }}
                  >
                    <View style={{flex:1}}>
                      <Text numberOfLines={1} style={{color:colors.text,fontSize:13,fontWeight:'700'}}>{o.title}</Text>
                      <Text style={{color:colors.textFaint,fontSize:10,marginTop:2}}>{o.desc}</Text>
                    </View>
                    {on && <Ionicons name="checkmark-circle" size={20} color={colors.primary} />}
                  </TouchableOpacity>
                );
              })}
              <Text style={{color:colors.textFaint,fontSize:10,lineHeight:15,marginTop:2}}>
                Message text never appears in the tray on any setting — notifications are delivered without it.
              </Text>

              {/* Recipient-side link previews. OFF = the server never learns a
                  URL that arrived inside an encrypted message. */}
              <Text style={{color:colors.textFaint,fontSize:9,fontWeight:'800',letterSpacing:2,marginTop:18,marginBottom:10}}>LINK PREVIEWS</Text>
              <View style={S.settingRow}>
                <View style={S.settingIcon}><Ionicons name="link-outline" size={20} color={colors.primary} /></View>
                <View style={{flex:1}}>
                  <Text numberOfLines={1} style={{color:colors.text,fontSize:13,fontWeight:'700'}}>Fetch previews for received links</Text>
                  <Text style={{color:colors.textFaint,fontSize:10,marginTop:2}}>Off: crazzychat&apos;s server never sees links people send you. Previews the sender attached still show.</Text>
                </View>
                <Switch value={remoteLinks} onValueChange={(v)=>{ setRemoteLinksState(v); setRemoteLinkPreviews(v); }} trackColor={{false:colors.border,true:colors.primary}} thumbColor={colors.card}/>
              </View>
            </View>
          )}

          {!loading && activeTab==='panic' && (
            <View style={{gap:16}}>
              <View style={{backgroundColor:'rgba(239,68,68,0.08)',borderRadius:16,padding:16,borderWidth:1,borderColor:'rgba(239,68,68,0.25)'}}>
                <Text style={{color:colors.danger,fontSize:12,fontWeight:'800',marginBottom:6}}>EMERGENCY PANIC BUTTON</Text>
                <Text style={{color:colors.textDim,fontSize:12,lineHeight:18}}>Sends an emergency alert to your trusted contacts, with your location when it can be found within a few seconds.</Text>
              </View>
              <Animated.View style={{borderRadius:22,borderWidth:2,borderColor:panicBorderColor,overflow:'hidden'}}>
                <TouchableOpacity onPress={armPanic} activeOpacity={0.85} disabled={sending} accessibilityRole="button" accessibilityLabel="Panic alert">
                  <LinearGradient colors={panicArmed?[colors.danger,colors.danger]:[colors.glass,colors.glassSoft]} style={{padding:28,alignItems:'center',gap:8}}>
                    <Animated.View style={{transform:[{scale:panicAnim}]}}><Ionicons name="warning-outline" size={52} color={colors.danger} /></Animated.View>
                    <Text style={{color:panicArmed?'#FFFFFF':colors.danger,fontSize:17,fontWeight:'900',letterSpacing:2}}>{sending?'SENDING…':panicArmed?'SENDING IN '+panicCountdown+'...':'PANIC ALERT'}</Text>
                    <Text style={{color:panicArmed?'#FFFFFF':colors.textDim,fontSize:11}}>{panicArmed?'Tap again to cancel':'Tap to arm — auto-sends in 3 seconds'}</Text>
                  </LinearGradient>
                </TouchableOpacity>
              </Animated.View>
              <Text style={{color:colors.textFaint,fontSize:9,fontWeight:'800',letterSpacing:2}}>TRUSTED CONTACTS{contacts.length>0||contactsConfirmed?` (${contacts.length})`:''}</Text>
              {contacts.length===0
                ? loadErr.contacts ? (
                    <>
                      <LoadError compact error={loadErr.contacts} fallback="Couldn't load your trusted contacts." onRetry={load} />
                      <Text style={{color:colors.textFaint,fontSize:12}}>An alert sent now still goes to all of them.</Text>
                    </>
                  )
                : <Text style={{color:colors.textFaint,fontSize:12}}>No trusted contacts yet. Add them on the Trusted Contacts screen so they’re alerted in an emergency.</Text>
                : contacts.map((c)=>(
                    <View key={c.userId} style={[S.settingRow,{borderColor:'rgba(239,68,68,0.15)'}]}>
                      <Ionicons name="people-circle-outline" size={30} color={colors.danger} />
                      <View style={{flex:1}}>
                        <Text numberOfLines={1} style={{color:colors.text,fontSize:13,fontWeight:'700'}}>{c.name || c.vaultId || 'Contact'}</Text>
                        {c.vaultId && <Text style={{color:colors.textFaint,fontSize:11,marginTop:2}}>@{c.vaultId}</Text>}
                      </View>
                      <View style={{backgroundColor:(c.online?colors.accent:colors.textFaint)+'18',borderRadius:8,paddingHorizontal:8,paddingVertical:4,borderWidth:1,borderColor:c.online?colors.accent:colors.textFaint}}><Text style={{color:c.online?colors.accent:colors.textFaint,fontSize:9,fontWeight:'700'}}>{c.online?'ONLINE':'OFFLINE'}</Text></View>
                    </View>
                  ))}
            </View>
          )}
        </ScrollView>
      </Animated.View>

      <View style={S.navBar}>
        {NAV.map(item=>(
          <TouchableOpacity key={item.id} onPress={()=>handleNav(item)} style={[S.navItem,navTab===item.id&&S.navItemActive]} accessibilityRole="button" accessibilityState={{ selected: navTab === item.id }}>
            <Ionicons name={item.icon} size={20} color={navTab===item.id?colors.primary:colors.textFaint} />
            <Text style={[S.navLabel,{color:navTab===item.id?colors.primary:colors.textFaint}]}>{item.label}</Text>
          </TouchableOpacity>
        ))}
      </View>
    </View>
  );
}

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function NotificationsScreen() {
  const { colors } = useTheme();
  const S = useS();
  return (<ErrorBoundary fallbackTitle="Notifications Error" fallbackMessage="Notifications had a problem."><NotificationsContent/></ErrorBoundary>);
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container:{flex:1,backgroundColor: 'transparent'},
  header:{flexDirection:'row',alignItems:'center',paddingHorizontal:18,paddingTop:HEADER_TOP,paddingBottom:14,gap:10},
  title:{color:c.text,fontSize:20,fontWeight:'900'},
  backBtn:{width:36,height:36,borderRadius:18,backgroundColor:c.glass,justifyContent:'center',alignItems:'center',borderWidth:1,borderColor:c.glassStroke},
  tabs:{flexDirection:'row',marginHorizontal:18,backgroundColor:c.glass,borderRadius:14,padding:4,marginBottom:14,borderWidth:1,borderColor:c.glassStroke},
  tab:{flex:1,paddingVertical:9,alignItems:'center',borderRadius:10},
  tabActive:{backgroundColor:brandAlpha(0.12),borderWidth:1,borderColor:c.primary},
  tabText:{fontSize:10,fontWeight:'800',letterSpacing:0.5},
  alertRow:{backgroundColor:c.glass,borderRadius:16,padding:14,marginBottom:8,borderWidth:1,borderColor:c.glassStroke,borderLeftWidth:3},
  settingRow:{flexDirection:'row',alignItems:'center',backgroundColor:c.glass,borderRadius:16,padding:14,marginBottom:8,borderWidth:1,borderColor:c.glassStroke,gap:12},
  settingIcon:{width:40,height:40,borderRadius:20,backgroundColor:c.glassSoft,justifyContent:'center',alignItems:'center',borderWidth:1,borderColor:c.glassStroke},
  navBar:{position:'absolute',bottom:18+SCREEN_BOTTOM,left:14,right:14,backgroundColor:c.glass,borderRadius:28,borderWidth:1,borderColor:c.glassStroke,paddingVertical:10,paddingHorizontal:6,flexDirection:'row',justifyContent:'space-around',alignItems:'center'},
  navItem:{alignItems:'center',gap:4,paddingVertical:6,paddingHorizontal:12,borderRadius:20,borderWidth:1,borderColor:'transparent'},
  navItemActive:{backgroundColor:brandAlpha(0.12),borderColor:c.primary},
  navLabel:{fontSize:9,letterSpacing:0.5,fontWeight:'600'},
});
