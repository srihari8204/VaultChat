import { Camera } from "expo-camera";
import * as Contacts from "expo-contacts";
import * as Location from "expo-location";
import * as Notifications from "expo-notifications";
import { Pedometer } from "expo-sensors";
import { router } from "expo-router";
import { useMemo, useRef, useState } from "react";
import { Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { type Palette, brandAlpha } from "../constants/theme";
import { useTheme } from "../lib/theme";

const PERMS = [
  {key:"camera",   icon:"📷",label:"Camera",       sub:"Face scan and photo sharing"},
  {key:"mic",      icon:"🎙️",label:"Microphone",   sub:"Voice and video calls"},
  {key:"contacts", icon:"👥",label:"Contacts",     sub:"Find friends on VaultChat"},
  {key:"location", icon:"📍",label:"Location",     sub:"Secure location sharing"},
  {key:"background",icon:"🛰️",label:"Background Access",sub:"Keep Family Space sharing when the app is closed"},
  {key:"motion",   icon:"🏃",label:"Motion & Fitness",sub:"Detect driving so location updates adapt"},
  {key:"notifs",   icon:"🔔",label:"Notifications",sub:"New messages and calls"},
];

export default function PermissionsScreen() {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const S = useMemo(() => makeStyles(colors), [colors]);
  const [granted,setGranted] = useState<Record<string,boolean>>({});
  const [loading,setLoading] = useState(false);
  const busy = useRef(false);

  const requestAll = async () => {
    if (busy.current) return;
    busy.current = true;
    setLoading(true);
    const r: Record<string,boolean> = {};
    // Each permission is asked for on its own: one that fails (a module missing
    // on this build, a dialog the system refused to show) must not skip the rest.
    const ask = async (key: string, fn: () => Promise<{ granted: boolean }>) => {
      try { r[key] = (await fn()).granted; } catch { r[key] = false; }
    };
    await ask("camera", () => Camera.requestCameraPermissionsAsync());
    await ask("mic", () => Camera.requestMicrophonePermissionsAsync());
    if (Platform.OS === 'web') r.contacts = true; else await ask("contacts", () => Contacts.requestPermissionsAsync());
    await ask("location", () => Location.requestForegroundPermissionsAsync());
    // Background location MUST follow a granted foreground grant — both
    // platforms reject the always-on prompt otherwise. Family Space only keeps
    // sharing while the app is closed if this one lands.
    if (r.location) await ask("background", () => Location.requestBackgroundPermissionsAsync());
    // Motion is an iOS-only prompt; Android resolves granted with no dialog.
    await ask("motion", () => Pedometer.requestPermissionsAsync());
    await ask("notifs", () => Notifications.requestPermissionsAsync());
    setGranted(r);
    busy.current = false;
    setLoading(false);
    router.push("/setup-complete");
  };

  return (
    <View style={S.screen}>
      <ScrollView contentContainerStyle={[S.container,{ paddingTop: insets.top + 36, paddingBottom: insets.bottom + 24 }]}>
        <View style={S.header}>
          <View style={S.badge}><Text style={{fontSize:36}}>🔑</Text></View>
          <Text style={S.title}>App Permissions</Text>
          <Text style={S.sub}>Grant access so all VaultChat features work correctly</Text>
        </View>
        <View style={S.steps}>{[1,2,3,4,5,6,7,8].map(n=><View key={n} style={[S.dot,n<7&&S.dotDone,n===7&&S.dotActive]}/>)}</View>
        <Text style={S.stepLbl}>Step 7 of 8 — Permissions</Text>
        <View style={S.list}>
          {PERMS.map(p=>(
            <View key={p.key} style={S.row}>
              <Text style={{fontSize:22,width:34}}>{p.icon}</Text>
              <View style={{flex:1}}>
                <Text style={S.label}>{p.label}</Text>
                <Text style={S.psub}>{p.sub}</Text>
              </View>
              <View style={[S.status,granted[p.key]&&S.statusOk]}>
                <Text style={{fontSize:12,color:granted[p.key]?colors.success:colors.textFaint}}>{granted[p.key]?"✓":"○"}</Text>
              </View>
            </View>
          ))}
        </View>
        <TouchableOpacity style={[S.btn,loading&&S.btnOff]} onPress={requestAll} disabled={loading} activeOpacity={0.85}>
          <Text style={S.btnTxt}>{loading?"Requesting...":"Grant Permissions"}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={S.skip} onPress={()=>router.push("/setup-complete")} disabled={loading}>
          <Text style={S.skipTxt}>Skip — grant later in settings</Text>
        </TouchableOpacity>
      </ScrollView>
    </View>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen:   { flex:1,backgroundColor:c.bg },
  container:{ flexGrow:1,padding:24 },
  header:   { alignItems:"center",marginBottom:24,gap:10 },
  badge:    { width:80,height:80,borderRadius:40,backgroundColor:brandAlpha(0.12),borderWidth:1.5,borderColor:brandAlpha(0.3),justifyContent:"center",alignItems:"center" },
  title:    { color:c.text,fontSize:24,fontWeight:"900" },
  sub:      { color:c.textDim,fontSize:13,textAlign:"center" },
  steps:    { flexDirection:"row",gap:6,justifyContent:"center",marginBottom:6 },
  dot:      { width:24,height:4,borderRadius:2,backgroundColor:c.border },
  dotActive:{ backgroundColor:c.primary,width:32 },
  dotDone:  { backgroundColor:c.success },
  stepLbl:  { color:c.primary,fontSize:11,textAlign:"center",marginBottom:24 },
  list:     { backgroundColor:c.card,borderWidth:1,borderColor:c.border,borderRadius:16,padding:8,marginBottom:28,gap:4 },
  row:      { flexDirection:"row",alignItems:"center",gap:12,padding:12,borderRadius:12 },
  label:    { color:c.text,fontSize:14,fontWeight:"600" },
  psub:     { color:c.textDim,fontSize:12,marginTop:2 },
  status:   { width:28,height:28,borderRadius:14,borderWidth:1,borderColor:c.border,justifyContent:"center",alignItems:"center" },
  statusOk: { borderColor:c.success,backgroundColor:c.success+"1A" },
  btn:      { backgroundColor:c.primary,borderRadius:14,paddingVertical:16,alignItems:"center",marginBottom:12 },
  btnOff:   { opacity:0.5 },
  btnTxt:   { color:"#fff",fontSize:16,fontWeight:"800" },
  skip:     { padding:10,alignItems:"center" },
  skipTxt:  { color:c.textDim,fontSize:12 },
});
