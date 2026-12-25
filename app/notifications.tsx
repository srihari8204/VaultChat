import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState, useCallback , useMemo} from 'react';
import { Alert, Animated, Easing, ActivityIndicator, ScrollView, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { readCache, writeCache } from '../lib/localCache';
import * as Location from 'expo-location';
import { ErrorBoundary } from '../components/ErrorBoundary';
import { friendlyError } from '../lib/friendlyError';
import { LoadError } from '../components/ui/LoadError';
import {
  sendSOS, listSOSHistory, listTrustedContacts, getSettings, updateSettings,
  type SOSHistoryItem, type TrustedContact, type UserSettings,
} from '../lib/chatService';

import { useSafeAreaInsets } from 'react-native-safe-area-context';
const NAV = [{id:'chats',icon:'💬',label:'Chats',route:'/(tabs)/chats'},{id:'shield',icon:'🛡️',label:'Shield',route:'/dashboard'},{id:'community',icon:'🌐',label:'Community',route:'/communities'},{id:'vault',icon:'📦',label:'Vault',route:'/filevault'},{id:'alerts',icon:'🔔',label:'Alerts',route:'/notifications'}];

const SETTING_DEFS: { key: keyof UserSettings; title: string; desc: string; icon: string }[] = [
  { key:'discoverable',        title:'Discoverable',  desc:'Let others find you by phone or handle', icon:'🔍' },
  { key:'lastSeenVisible',     title:'Last Seen',     desc:'Show your last-seen time to contacts',   icon:'👁️' },
  { key:'readReceipts',        title:'Read Receipts', desc:'Send read receipts in your chats',       icon:'✓' },
  { key:'profilePhotoVisible', title:'Profile Photo', desc:'Show your profile photo to others',      icon:'🖼️' },
];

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
  const insets = useSafeAreaInsets();
  const S = useS();
  const { colors } = useTheme();
  const router=useRouter();
  const [activeTab,setActiveTab]=useState<'alerts'|'settings'|'panic'>('alerts');
  const [navTab,setNavTab]=useState('alerts');
  const [sos,setSos]=useState<SOSHistoryItem[]>([]);
  const [contacts,setContacts]=useState<TrustedContact[]>([]);
  const [settings,setSettings]=useState<UserSettings|null>(null);
  const [loading,setLoading]=useState(true);
  // What could not be loaded and is not covered by a saved copy either.
  const [loadErr,setLoadErr]=useState<{ sos?: unknown; contacts?: unknown; settings?: unknown }>({});
  const [retrying,setRetrying]=useState(false);
  // True once the server itself has answered the contacts request this session.
  // Only then does an empty list really mean "no trusted contacts".
  const [contactsConfirmed,setContactsConfirmed]=useState(false);
  const [panicArmed,setPanicArmed]=useState(false);
  const [panicCountdown,setPanicCountdown]=useState(0);
  const [sending,setSending]=useState(false);
  const fadeIn=useRef(new Animated.Value(0)).current;
  const panicAnim=useRef(new Animated.Value(1)).current;
  const glowAnim=useRef(new Animated.Value(0)).current;

  const loadSos = useCallback(async () => { try { setSos(await listSOSHistory()); } catch {} }, []);

  const alive = useRef(true);
  const load = useCallback(async () => {
    type AlertsCache = { sos?: SOSHistoryItem[]; contacts?: TrustedContact[]; settings?: UserSettings | null };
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
      // A failed request is only covered by the saved copy when that copy holds
      // something: an empty list after a failure must never read as "none".
      setLoadErr({
        sos: h || sosV.length ? undefined : err.sos,
        contacts: c || contactsV.length ? undefined : err.contacts,
        settings: settingsV ? undefined : err.settings,
      });
      // Save only what a server actually returned (now or earlier) — never an
      // empty placeholder for a request that failed.
      writeCache<AlertsCache>('alerts', { sos: h ?? cached?.sos, contacts: c ?? cached?.contacts, settings: s ?? cached?.settings });
    } finally { if (alive.current) { setLoading(false); setRetrying(false); } }
  }, []);
  const retryLoad = useCallback(() => { setRetrying(true); load(); }, [load]);

  useEffect(()=>{
    alive.current = true;
    load();
    Animated.timing(fadeIn,{toValue:1,duration:500,useNativeDriver:true}).start();
    Animated.loop(Animated.sequence([
      Animated.timing(glowAnim,{toValue:1,duration:1800,easing:Easing.inOut(Easing.ease),useNativeDriver:false}),
      Animated.timing(glowAnim,{toValue:0,duration:1800,easing:Easing.inOut(Easing.ease),useNativeDriver:false}),
    ])).start();
    return () => { alive.current = false; };
  },[fadeIn, glowAnim, load]);

  const fireSOS = useCallback(async () => {
    setSending(true);
    try {
      let lat: number | null = null, lng: number | null = null;
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status === 'granted') {
          // Location is best-effort and must never hold the alert back: give a
          // fresh fix a few seconds, then use the last known one, else send without.
          const fresh = Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced }).catch(() => null);
          const timeout = new Promise<null>(r => setTimeout(() => r(null), 6000));
          const pos = (await Promise.race([fresh, timeout]))
            ?? (await Location.getLastKnownPositionAsync().catch(() => null));
          if (pos?.coords) { lat = pos.coords.latitude; lng = pos.coords.longitude; }
        }
      } catch {}
      const r = await sendSOS(lat, lng, false);
      Alert.alert('Emergency alert sent', `Notified ${r.contactsNotified} trusted contact${r.contactsNotified === 1 ? '' : 's'}${lat != null ? ' with your location' : ' (location unavailable)'}.`);
      loadSos();
    } catch (e: any) {
      Alert.alert('Could not send alert', friendlyError(e, "Your emergency alert wasn't sent. Please try again."));
    } finally {
      setSending(false);
    }
  }, [loadSos]);

  useEffect(()=>{
    if(panicCountdown<=0)return;
    if(panicCountdown===1){ setPanicCountdown(0); setPanicArmed(false); fireSOS(); return; }
    const t=setTimeout(()=>setPanicCountdown(c=>c-1),1000);
    return()=>clearTimeout(t);
  },[panicCountdown, fireSOS]);

  const startPanicCountdown=()=>{
    setPanicArmed(true); setPanicCountdown(3);
    Animated.sequence([Animated.timing(panicAnim,{toValue:0.94,duration:100,useNativeDriver:true}),Animated.timing(panicAnim,{toValue:1,duration:300,useNativeDriver:true})]).start();
  };
  const armPanic=()=>{
    if(sending) return;
    if(panicArmed){ setPanicArmed(false); setPanicCountdown(0); return; }
    if(contacts.length === 0){
      // Refuse only when the server has actually said there are none. A failed
      // (or still running) request is not "no contacts" — the server holds the
      // real list and alerts it, so an emergency must not be blocked by it.
      if(contactsConfirmed){ Alert.alert('No trusted contacts', 'Add at least one trusted contact before using the panic button.'); return; }
      if(loadErr.contacts){
        Alert.alert(
          "Couldn't load your trusted contacts",
          friendlyError(loadErr.contacts, "We couldn't check who will be alerted.") + '\n\nYou can try loading them again, or send the alert anyway.',
          [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Retry', onPress: retryLoad },
            { text: 'Send anyway', style: 'destructive', onPress: startPanicCountdown },
          ],
        );
        return;
      }
    }
    startPanicCountdown();
  };

  const toggleSetting = async (key: keyof UserSettings) => {
    if (!settings) return;
    const next = { ...settings, [key]: !settings[key] };
    setSettings(next); // optimistic
    try { await updateSettings({ [key]: next[key] } as Partial<UserSettings>); }
    catch (e) { setSettings(settings); Alert.alert('Could not save', friendlyError(e, 'Setting was not updated.')); }
  };

  const handleNav=(item:typeof NAV[0])=>{ setNavTab(item.id); if(item.id!=='alerts')router.push(item.route as any); };
  const panicBorderColor=glowAnim.interpolate({inputRange:[0,1],outputRange:['rgba(239,68,68,0.3)','rgba(239,68,68,0.8)']});

  return (
    <View style={S.container}>
      <Animated.View style={{flex:1,opacity:fadeIn}}>
        <View style={S.header}>
          <TouchableOpacity onPress={()=>router.back()} style={S.backBtn}><Ionicons name="arrow-back" size={20} color={colors.primary} /></TouchableOpacity>
          <View style={{flex:1}}>
            <Text style={S.title}>🔔 Alerts & Safety</Text>
            <Text style={{color:colors.textFaint,fontSize:9,letterSpacing:2}}>EMERGENCY & PRIVACY CENTER</Text>
          </View>
        </View>

        <View style={S.tabs}>
          {[{id:'alerts',label:'SOS HISTORY'},{id:'settings',label:'PRIVACY'},{id:'panic',label:'🆘 PANIC'}].map(tab=>(
            <TouchableOpacity key={tab.id} onPress={()=>setActiveTab(tab.id as any)} style={[S.tab,activeTab===tab.id&&S.tabActive]}>
              <Text style={[S.tabText,{color:activeTab===tab.id?(tab.id==='panic'?colors.danger:colors.primary):colors.textFaint}]}>{tab.label}</Text>
            </TouchableOpacity>
          ))}
        </View>

        <ScrollView contentContainerStyle={{paddingHorizontal:18,paddingBottom:110}} showsVerticalScrollIndicator={false}>
          {loading && <ActivityIndicator color={colors.primary} style={{marginTop:30}}/>}

          {!loading && activeTab==='alerts' && (sos.length===0
            ? (loadErr.sos
              ? <LoadError error={loadErr.sos} fallback="Couldn't load your SOS history." onRetry={retryLoad} retrying={retrying} />
              : <Text style={{color:colors.textFaint,textAlign:'center',marginTop:36,fontSize:13}}>No emergency alerts sent yet.{'\n'}Your SOS history will appear here.</Text>)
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
            <LoadError error={loadErr.settings} fallback="Couldn't load your privacy settings." onRetry={retryLoad} retrying={retrying} />
          )}

          {!loading && activeTab==='settings' && settings && (
            <View style={{marginTop:4}}>
              <Text style={{color:colors.textFaint,fontSize:9,fontWeight:'800',letterSpacing:2,marginBottom:10}}>PRIVACY</Text>
              {SETTING_DEFS.map((d)=>(
                <View key={d.key} style={S.settingRow}>
                  <View style={{width:40,height:40,borderRadius:20,backgroundColor:colors.surfaceSolid,justifyContent:'center',alignItems:'center',borderWidth:1,borderColor:colors.border}}><Text style={{fontSize:20}}>{d.icon}</Text></View>
                  <View style={{flex:1}}>
                    <Text style={{color:colors.text,fontSize:13,fontWeight:'700'}}>{d.title}</Text>
                    <Text style={{color:colors.textFaint,fontSize:10,marginTop:2}}>{d.desc}</Text>
                  </View>
                  <Switch value={!!settings[d.key]} onValueChange={()=>toggleSetting(d.key)} trackColor={{false:colors.border,true:colors.primary+'66'}} thumbColor={settings[d.key]?colors.primary:colors.textFaint}/>
                </View>
              ))}
            </View>
          )}

          {!loading && activeTab==='panic' && (
            <View style={{gap:16}}>
              <View style={{backgroundColor:'rgba(239,68,68,0.08)',borderRadius:16,padding:16,borderWidth:1,borderColor:'rgba(239,68,68,0.25)'}}>
                <Text style={{color:colors.danger,fontSize:12,fontWeight:'800',marginBottom:6}}>🆘 EMERGENCY PANIC BUTTON</Text>
                <Text style={{color:colors.textDim,fontSize:12,lineHeight:18}}>Sends an emergency alert with your current location to your trusted contacts.</Text>
              </View>
              <Animated.View style={{borderRadius:22,borderWidth:2,borderColor:panicBorderColor,overflow:'hidden'}}>
                <TouchableOpacity onPress={armPanic} activeOpacity={0.85} disabled={sending}>
                  <LinearGradient colors={panicArmed?[colors.danger+'55',colors.danger+'77']:[colors.danger+'14',colors.danger+'26']} style={{padding:28,alignItems:'center',gap:8}}>
                    <Animated.Text style={{fontSize:52,transform:[{scale:panicAnim}]}}>🆘</Animated.Text>
                    <Text style={{color:colors.danger,fontSize:17,fontWeight:'900',letterSpacing:2}}>{sending?'SENDING…':panicArmed?'SENDING IN '+panicCountdown+'...':'PANIC ALERT'}</Text>
                    <Text style={{color:colors.textDim,fontSize:11}}>{panicArmed?'Tap again to cancel':'Tap to arm — auto-sends in 3 seconds'}</Text>
                  </LinearGradient>
                </TouchableOpacity>
              </Animated.View>
              <Text style={{color:colors.textFaint,fontSize:9,fontWeight:'800',letterSpacing:2}}>TRUSTED CONTACTS{contacts.length>0 || contactsConfirmed ? ` (${contacts.length})` : ''}</Text>
              {contacts.length===0
                ? (loadErr.contacts
                  ? <LoadError compact error={loadErr.contacts} fallback="Couldn't load your trusted contacts." onRetry={retryLoad} retrying={retrying} />
                  : contactsConfirmed
                    ? <Text style={{color:colors.textFaint,fontSize:12}}>No trusted contacts yet. Add them from a contact’s profile so they’re alerted in an emergency.</Text>
                    : <ActivityIndicator color={colors.textFaint} style={{alignSelf:'flex-start'}}/>)
                : contacts.map((c)=>(
                    <View key={c.userId} style={[S.settingRow,{borderColor:'rgba(239,68,68,0.15)'}]}>
                      <Text style={{fontSize:28}}>🛟</Text>
                      <View style={{flex:1}}>
                        <Text style={{color:colors.text,fontSize:13,fontWeight:'700'}}>{c.name || c.vaultId || 'Contact'}</Text>
                        {c.vaultId && <Text style={{color:colors.textFaint,fontSize:11,marginTop:2}}>@{c.vaultId}</Text>}
                      </View>
                      <View style={{backgroundColor:(c.online?colors.accent:colors.textFaint)+'18',borderRadius:8,paddingHorizontal:8,paddingVertical:4,borderWidth:1,borderColor:c.online?colors.accent:colors.textFaint}}><Text style={{color:c.online?colors.accent:colors.textFaint,fontSize:9,fontWeight:'700'}}>{c.online?'ONLINE':'OFFLINE'}</Text></View>
                    </View>
                  ))}
            </View>
          )}
        </ScrollView>
      </Animated.View>

      <View style={[S.navBar, { bottom: 18 + insets.bottom }]}>
        {NAV.map(item=>(
          <TouchableOpacity key={item.id} onPress={()=>handleNav(item)} style={[S.navItem,navTab===item.id&&S.navItemActive]}>
            <Text style={{fontSize:20,lineHeight:22}}>{item.icon}</Text>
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
  container:{flex:1,backgroundColor:c.bg},
  header:{flexDirection:'row',alignItems:'center',paddingHorizontal:18,paddingTop:50,paddingBottom:14,gap:10},
  title:{color:c.text,fontSize:20,fontWeight:'900'},
  backBtn:{width:36,height:36,borderRadius:18,backgroundColor:c.card,justifyContent:'center',alignItems:'center',borderWidth:1,borderColor:c.border},
  tabs:{flexDirection:'row',marginHorizontal:18,backgroundColor:c.surfaceSolid,borderRadius:14,padding:4,marginBottom:14},
  tab:{flex:1,paddingVertical:9,alignItems:'center',borderRadius:10},
  tabActive:{backgroundColor:c.card,borderWidth:1,borderColor:'rgba(74,159,255,0.15)'},
  tabText:{fontSize:10,fontWeight:'800',letterSpacing:0.5},
  alertRow:{backgroundColor:c.card,borderRadius:16,padding:14,marginBottom:8,borderWidth:1,borderColor:c.border,borderLeftWidth:3},
  settingRow:{flexDirection:'row',alignItems:'center',backgroundColor:c.card,borderRadius:16,padding:14,marginBottom:8,borderWidth:1,borderColor:c.border,gap:12},
  navBar:{position:'absolute',bottom:18,left:14,right:14,backgroundColor:c.card,borderRadius:28,borderWidth:1,borderColor:c.border,paddingVertical:10,paddingHorizontal:6,flexDirection:'row',justifyContent:'space-around',alignItems:'center'},
  navItem:{alignItems:'center',gap:4,paddingVertical:6,paddingHorizontal:12,borderRadius:20,borderWidth:1,borderColor:'transparent'},
  navItemActive:{backgroundColor:'rgba(74,159,255,0.12)',borderColor:'rgba(74,159,255,0.25)'},
  navLabel:{fontSize:9,letterSpacing:0.5,fontWeight:'600'},
});
