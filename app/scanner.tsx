/**
 * VaultChat — Document Scanner
 * Step 1: Scan (camera / gallery)
 * Step 2: Review the page
 * Step 3: Export (PDF / JPG / PNG) — into the chat it was opened from, or
 *         through the system share sheet
 *
 * Everything on this screen does what it says. It used to carry filter and
 * brightness sliders, a page counter and a row of tools that changed nothing in
 * the exported file, six "share via" apps that all opened the same system
 * sheet, a "VaultChat" target that reported "Sent Successfully" without
 * sending, and an "AES-256 · Zero Server Storage" badge with nothing behind it.
 */
import React, { useMemo, useRef, useState } from "react";
import {
  View, Text, TouchableOpacity, StyleSheet,
  ScrollView, Alert, ActivityIndicator,
  Image, Platform,
} from "react-native";
import { useRouter, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { LinearGradient } from "expo-linear-gradient";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as ImagePicker from "expo-image-picker";
import * as ImageManipulator from "expo-image-manipulator";
import * as Print from "expo-print";
// The legacy entry point: in SDK 54 the root "expo-file-system" module no longer
// has cacheDirectory, and its copyAsync is a stub that always throws — which is
// why Export failed every time.
import * as FileSystem from "expo-file-system/legacy";
import * as Sharing from "expo-sharing";
import { type Palette } from "../constants/theme";
import { useTheme } from "../lib/theme";
import { friendlyError } from "../lib/friendlyError";
import { sendMediaMessage } from "../lib/sendMedia";

type IconName = React.ComponentProps<typeof Ionicons>["name"];

// -----------------------------------------------------------------------------
// Only formats this screen can really write. DOCX, XLSX, TXT, TIFF and ZIP were
// listed too, but nothing installed can produce them from a photo — export just
// copied the JPEG under that extension, giving a file no app could open.
const FORMATS: { ext: "PDF" | "JPG" | "PNG"; icon: IconName; color: string; desc: string; mime: string }[] = [
  { ext: "PDF", icon: "document-text-outline", color: "#EF4444", desc: "Document", mime: "application/pdf" },
  { ext: "JPG", icon: "image-outline",         color: "#3B82F6", desc: "Image",    mime: "image/jpeg" },
  { ext: "PNG", icon: "image-outline",         color: "#8B5CF6", desc: "Lossless", mime: "image/png" },
];

const STEPS = ["Scan", "Review", "Export"];

type Target = "chat" | "share";

const pad2 = (n: number) => String(n).padStart(2, "0");
const fmtSize = (bytes: number) =>
  bytes >= 1048576 ? (bytes / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(bytes / 1024)) + " KB";

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

// -- Step Bar ------------------------------------------------------------------
const StepBar = ({ step }: { step: number }) => {
  const { colors } = useTheme();
  const s = useS();
  return (
    <View style={s.stepBar}>
      {STEPS.map((name, i) => (
        <React.Fragment key={name}>
          <View style={s.stepItem}>
            <View style={[
              s.stepCircle,
              step > i && { backgroundColor: colors.success, borderColor: colors.success },
              step === i && { backgroundColor: colors.primary, borderColor: colors.primary },
            ]}>
              {step > i
                ? <Ionicons name="checkmark" size={13} color="#fff" />
                : <Text style={[s.stepNum, step === i && { color: "#fff" }]}>{i + 1}</Text>}
            </View>
            <Text style={[s.stepLabel, step >= i && { color: colors.text }]}>{name}</Text>
          </View>
          {i < STEPS.length - 1 && (
            <View style={[s.stepLine, step > i && { backgroundColor: colors.success }]} />
          )}
        </React.Fragment>
      ))}
    </View>
  );
};

// -- Main Screen ---------------------------------------------------------------
export default function ScannerScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { colors } = useTheme();
  const s = useS();
  const params = useLocalSearchParams<{ chatId?: string; name?: string }>();
  const chatId = params.chatId ? String(params.chatId) : "";
  const chatName = params.name ? String(params.name) : "the chat";

  const [step,        setStep]        = useState(0);
  const [imageUri,    setImageUri]    = useState<string | null>(null);
  const [selectedFmt, setSelectedFmt] = useState(0);
  // "Send in chat" exists only when the scanner was opened from a chat; without
  // one there is nothing to send to, so the only target is the share sheet.
  const [target,      setTarget]      = useState<Target>(chatId ? "chat" : "share");
  const [processing,  setProcessing]  = useState(false);
  const [done,        setDone]        = useState<{ target: Target; name: string; bytes: number } | null>(null);
  const busyRef = useRef(false);

  const fmt = FORMATS[selectedFmt];
  const fileName = useMemo(() => {
    const d = new Date();
    return `VaultScan_${pad2(d.getDate())}-${pad2(d.getMonth() + 1)}-${d.getFullYear()}_${pad2(d.getHours())}${pad2(d.getMinutes())}.${fmt.ext.toLowerCase()}`;
  // A new name for each scan (imageUri), not for each render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fmt.ext, imageUri]);

  const acceptPicked = (result: ImagePicker.ImagePickerResult) => {
    if (!result.canceled && result.assets?.[0]) {
      setImageUri(result.assets[0].uri);
      setDone(null);
      setStep(1);
    }
  };

  // -- Camera ------------------------------------------------------------------
  const openCamera = async () => {
    try {
      if (Platform.OS === "web") { acceptPicked(await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1 })); return; }
      const { status } = await ImagePicker.requestCameraPermissionsAsync();
      if (status !== "granted") {
        Alert.alert("Permission needed", "Allow camera access to scan a document.");
        return;
      }
      acceptPicked(await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1, allowsEditing: true }));
    } catch (e) {
      Alert.alert("Camera", friendlyError(e, "Couldn't open the camera."));
    }
  };

  // -- Gallery -----------------------------------------------------------------
  const openGallery = async () => {
    try {
      acceptPicked(await ImagePicker.launchImageLibraryAsync({ mediaTypes: ["images"], quality: 1, allowsEditing: true }));
    } catch (e) {
      Alert.alert("Gallery", friendlyError(e, "Couldn't open your photos."));
    }
  };

  // -- Export ------------------------------------------------------------------
  const handleExport = async () => {
    if (!imageUri || busyRef.current) return;
    busyRef.current = true;
    setProcessing(true);
    try {
      const dest = `${FileSystem.cacheDirectory}${fileName}`;

      // Write the chosen format for real, rather than the picked photo's bytes
      // under a different extension.
      let built: string;
      if (fmt.ext === "PDF") {
        const page = await ImageManipulator.manipulateAsync(
          imageUri,
          [{ resize: { width: 1240 } }],
          { compress: 0.8, format: ImageManipulator.SaveFormat.JPEG, base64: true },
        );
        const html = `<html><head><meta name="viewport" content="width=device-width"/></head><body style="margin:0;padding:0;"><img src="data:image/jpeg;base64,${page.base64}" style="width:100%;height:auto;"/></body></html>`;
        built = (await Print.printToFileAsync({ html })).uri;
      } else {
        built = (await ImageManipulator.manipulateAsync(imageUri, [], {
          compress: 0.9,
          format: fmt.ext === "PNG" ? ImageManipulator.SaveFormat.PNG : ImageManipulator.SaveFormat.JPEG,
        })).uri;
      }
      await FileSystem.deleteAsync(dest, { idempotent: true });
      await FileSystem.copyAsync({ from: built, to: dest });
      const info = await FileSystem.getInfoAsync(dest);
      const bytes = info.exists ? ((info as any).size ?? 0) : 0;

      if (target === "chat" && chatId) {
        // The same path the Doc Scanner and the chat's own attach button use:
        // it resolves only once the message has been accepted.
        await sendMediaMessage(chatId, fmt.ext === "PDF" ? "file" : "image", { uri: dest, filename: fileName, mime: fmt.mime });
      } else {
        if (!(await Sharing.isAvailableAsync())) {
          Alert.alert("Sharing unavailable", "This device can't share files.");
          return;
        }
        await Sharing.shareAsync(dest, { mimeType: fmt.mime, dialogTitle: fileName });
      }
      setDone({ target: target === "chat" && chatId ? "chat" : "share", name: fileName, bytes });
    } catch (e) {
      Alert.alert(
        target === "chat" && chatId ? "Couldn't send" : "Couldn't export",
        friendlyError(e, "Something went wrong with this document. Please try again."),
      );
    } finally {
      busyRef.current = false;
      setProcessing(false);
    }
  };

  const reset = () => {
    setStep(0); setImageUri(null); setDone(null); setProcessing(false);
  };

  // -- Render ------------------------------------------------------------------
  return (
    <View style={s.root}>

      {/* Header */}
      <View style={[s.header, { paddingTop: insets.top + 10 }]}>
        <TouchableOpacity onPress={() => router.back()} style={s.backBtn} hitSlop={8} accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={22} color={colors.text} />
        </TouchableOpacity>
        <View style={s.headerTitleWrap}>
          <LinearGradient colors={[colors.primary, colors.purple]} style={s.headerIcon}>
            <Ionicons name="scan-outline" size={18} color="#fff" />
          </LinearGradient>
          <View>
            <Text style={s.headerTitle}>VaultScan</Text>
            <Text style={s.headerSub}>Document Scanner</Text>
          </View>
        </View>
      </View>

      {/* Step bar */}
      <StepBar step={done ? STEPS.length : step} />

      <ScrollView
        contentContainerStyle={[s.scroll, { paddingBottom: 32 + insets.bottom }]}
        showsVerticalScrollIndicator={false}>

        {/* -- STEP 0: SCAN ----------------------------------------------- */}
        {step === 0 && !done && (
          <View>
            <View style={s.viewfinder}>
              <Ionicons name="document-outline" size={52} color={colors.textDim} />
              <Text style={s.vfTitle}>Scan a document</Text>
              <Text style={s.vfSub}>Lay it flat in good light, then take a photo</Text>
            </View>

            <View style={s.captureRow}>
              <TouchableOpacity onPress={openGallery} style={s.galleryBtn}>
                <Ionicons name="images-outline" size={22} color={colors.text} />
                <Text style={s.galleryBtnText}>Gallery</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={openCamera} style={s.cameraBtn}>
                <LinearGradient colors={[colors.primary, colors.purple]} style={s.cameraBtnInner}>
                  <Ionicons name="camera-outline" size={24} color="#fff" />
                  <Text style={s.cameraBtnText}>Scan Document</Text>
                </LinearGradient>
              </TouchableOpacity>
            </View>

            <View style={s.infoBox}>
              <Text style={s.infoText}>One page per scan. You choose PDF, JPG or PNG before exporting.</Text>
            </View>
          </View>
        )}

        {/* -- STEP 1: REVIEW --------------------------------------------- */}
        {step === 1 && !done && (
          <View>
            <View style={s.previewBox}>
              {imageUri ? <Image source={{ uri: imageUri }} style={s.previewImg} resizeMode="contain" /> : null}
            </View>

            <View style={s.rowBtns}>
              <TouchableOpacity onPress={() => { setStep(0); setImageUri(null); }} style={s.backStepBtn}>
                <Ionicons name="refresh" size={16} color={colors.textDim} />
                <Text style={s.backStepText}>Rescan</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => setStep(2)} style={{ flex: 2 }}>
                <LinearGradient colors={[colors.primary, colors.purple]} style={s.nextBtn}>
                  <Text style={s.nextBtnText}>Use this scan</Text>
                  <Ionicons name="arrow-forward" size={16} color="#fff" />
                </LinearGradient>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* -- STEP 2: EXPORT --------------------------------------------- */}
        {step === 2 && !done && (
          <View>
            <View style={s.exportPreview}>
              {imageUri ? <Image source={{ uri: imageUri }} style={s.previewImg} resizeMode="cover" /> : null}
            </View>

            <Text style={s.sectionLabel}>Format</Text>
            <View style={s.fmtGrid}>
              {FORMATS.map((f, i) => {
                const active = selectedFmt === i;
                return (
                  <TouchableOpacity key={f.ext} onPress={() => setSelectedFmt(i)} disabled={processing} style={[
                    s.fmtGridItem,
                    active && { borderColor: f.color, backgroundColor: `${f.color}18` },
                  ]}>
                    <Ionicons name={f.icon} size={20} color={active ? f.color : colors.textDim} />
                    <View style={{ flex: 1 }}>
                      <Text style={[s.fmtGridExt, active && { color: f.color }]}>.{f.ext}</Text>
                      <Text style={s.fmtGridDesc}>{f.desc}</Text>
                    </View>
                    {active && <Ionicons name="checkmark-circle" size={16} color={f.color} />}
                  </TouchableOpacity>
                );
              })}
            </View>

            <View style={s.fileCard}>
              <View style={[s.fileCardIcon, { backgroundColor: `${fmt.color}22` }]}>
                <Ionicons name={fmt.icon} size={22} color={fmt.color} />
              </View>
              <Text style={s.fileCardName} numberOfLines={1}>{fileName}</Text>
            </View>

            {!!chatId && (
              <>
                <Text style={s.sectionLabel}>Send to</Text>
                <View style={s.targetRow}>
                  {([
                    { id: "chat" as Target, icon: "chatbubble-ellipses-outline" as IconName, label: "Send in chat" },
                    { id: "share" as Target, icon: "share-outline" as IconName, label: "Share…" },
                  ]).map(t => {
                    const active = target === t.id;
                    return (
                      <TouchableOpacity key={t.id} onPress={() => setTarget(t.id)} disabled={processing} style={[
                        s.targetItem, active && { borderColor: colors.primary, backgroundColor: colors.primary + "18" },
                      ]}>
                        <Ionicons name={t.icon} size={20} color={active ? colors.primary : colors.textDim} />
                        <Text style={[s.targetName, active && { color: colors.primary }]}>{t.label}</Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>
              </>
            )}

            <View style={s.rowBtns}>
              <TouchableOpacity onPress={() => setStep(1)} disabled={processing} style={s.backStepBtn}>
                <Ionicons name="arrow-back" size={16} color={colors.textDim} />
                <Text style={s.backStepText}>Back</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={handleExport} disabled={processing} style={{ flex: 2 }}>
                <LinearGradient
                  colors={[colors.primary, colors.purple]}
                  style={[s.nextBtn, processing && { opacity: 0.6 }]}>
                  {processing
                    ? <ActivityIndicator color="#fff" />
                    : <Text style={s.nextBtnText}>{target === "chat" && chatId ? `Send ${fmt.ext}` : `Export ${fmt.ext}`}</Text>
                  }
                </LinearGradient>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* -- DONE -------------------------------------------------------- */}
        {done && (
          <View style={s.doneWrap}>
            <Ionicons name="checkmark-circle" size={60} color={colors.success} style={{ marginBottom: 16 }} />
            {/* "Sent" is shown only after the send call has resolved. A share
                sheet does not report whether anything was sent from it, so that
                case claims no more than that the file was made. */}
            <Text style={s.doneTitle}>{done.target === "chat" ? "Sent" : "Export ready"}</Text>
            <Text style={s.doneSub}>
              {done.target === "chat"
                ? `${done.name} was sent to ${chatName}.`
                : `${done.name}${done.bytes ? ` (${fmtSize(done.bytes)})` : ""} was passed to the share sheet.`}
            </Text>
            <View style={s.rowBtns}>
              <TouchableOpacity onPress={reset} style={{ flex: 1 }}>
                <LinearGradient colors={[colors.primary, colors.purple]} style={s.nextBtn}>
                  <Text style={s.nextBtnText}>Scan more</Text>
                </LinearGradient>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => router.back()} style={[s.backStepBtn, { flex: 1 }]}>
                <Text style={s.backStepText}>Done</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

      </ScrollView>
    </View>
  );
}

// -- Styles --------------------------------------------------------------------
// From the theme. The screen was painted for a dark background only — white
// text everywhere — under a gradient whose first stop was white, which left a
// pale band with unreadable labels at the top in dark mode and an unreadable
// screen in light mode.
const makeStyles = (c: Palette) => StyleSheet.create({
  root:              { flex: 1, backgroundColor: c.bg },
  header:            { flexDirection: "row", alignItems: "center", gap: 10,
                       paddingBottom: 14, paddingHorizontal: 18,
                       backgroundColor: c.headerBar, borderBottomWidth: 1,
                       borderBottomColor: c.border },
  backBtn:           { width: 36, height: 36, justifyContent: "center", alignItems: "center" },
  headerTitleWrap:   { flex: 1, flexDirection: "row", alignItems: "center", gap: 10 },
  headerIcon:        { width: 36, height: 36, borderRadius: 10, justifyContent: "center", alignItems: "center" },
  headerTitle:       { color: c.text, fontSize: 15, fontWeight: "900" },
  headerSub:         { color: c.textDim, fontSize: 11 },
  stepBar:           { flexDirection: "row", alignItems: "center", paddingHorizontal: 18,
                       paddingVertical: 12, borderBottomWidth: 1,
                       borderBottomColor: c.separator },
  stepItem:          { flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 },
  stepCircle:        { width: 22, height: 22, borderRadius: 11, borderWidth: 1, borderColor: c.border,
                       justifyContent: "center", alignItems: "center" },
  stepNum:           { color: c.textDim, fontSize: 10, fontWeight: "900" },
  stepLabel:         { color: c.textDim, fontSize: 11, fontWeight: "700" },
  stepLine:          { flex: 1, height: 1.5, backgroundColor: c.border,
                       marginHorizontal: 6, borderRadius: 1 },
  scroll:            { padding: 16 },
  sectionLabel:      { color: c.textDim, fontSize: 10, fontWeight: "700",
                       textTransform: "uppercase", letterSpacing: 0.8, marginBottom: 8 },
  viewfinder:        { borderRadius: 16, marginBottom: 14, height: 200,
                       justifyContent: "center", alignItems: "center", gap: 4, paddingHorizontal: 16,
                       backgroundColor: c.card, borderWidth: 1, borderColor: c.border },
  vfTitle:           { color: c.text, fontSize: 15, fontWeight: "800", marginTop: 8 },
  vfSub:             { color: c.textDim, fontSize: 12, textAlign: "center" },
  captureRow:        { flexDirection: "row", alignItems: "stretch", gap: 10, marginBottom: 12 },
  galleryBtn:        { alignItems: "center", justifyContent: "center", gap: 4, backgroundColor: c.card,
                       borderRadius: 14, paddingHorizontal: 14, paddingVertical: 10, borderWidth: 1,
                       borderColor: c.border },
  galleryBtnText:    { color: c.textDim, fontSize: 10, fontWeight: "700" },
  cameraBtn:         { flex: 1, borderRadius: 14, overflow: "hidden" },
  cameraBtnInner:    { flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center",
                       gap: 10, paddingVertical: 14 },
  cameraBtnText:     { color: "#fff", fontSize: 14, fontWeight: "900" },
  infoBox:           { backgroundColor: c.surface, borderRadius: 10,
                       padding: 10, borderWidth: 1, borderColor: c.border },
  infoText:          { color: c.textDim, fontSize: 11, textAlign: "center" },
  previewBox:        { height: 320, borderRadius: 16, overflow: "hidden", marginBottom: 14,
                       backgroundColor: c.surfaceSolid, borderWidth: 1, borderColor: c.border },
  previewImg:        { width: "100%", height: "100%" },
  exportPreview:     { height: 120, borderRadius: 14, overflow: "hidden", marginBottom: 14,
                       backgroundColor: c.surfaceSolid },
  fmtGrid:           { flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 14 },
  fmtGridItem:       { flexGrow: 1, flexBasis: "30%", flexDirection: "row", alignItems: "center", gap: 8,
                       padding: 10, borderRadius: 12, backgroundColor: c.card,
                       borderWidth: 1.5, borderColor: c.border },
  fmtGridExt:        { color: c.text, fontSize: 13, fontWeight: "800" },
  fmtGridDesc:       { color: c.textDim, fontSize: 10, marginTop: 1 },
  fileCard:          { flexDirection: "row", alignItems: "center", gap: 12,
                       backgroundColor: c.card, borderRadius: 14,
                       padding: 12, marginBottom: 14, borderWidth: 1,
                       borderColor: c.border },
  fileCardIcon:      { width: 42, height: 42, borderRadius: 10, justifyContent: "center",
                       alignItems: "center", flexShrink: 0 },
  fileCardName:      { flex: 1, color: c.text, fontSize: 12, fontWeight: "800" },
  targetRow:         { flexDirection: "row", gap: 8, marginBottom: 14 },
  targetItem:        { flex: 1, alignItems: "center", gap: 5, padding: 12,
                       borderRadius: 12, backgroundColor: c.card,
                       borderWidth: 1.5, borderColor: c.border },
  targetName:        { color: c.textDim, fontSize: 11, fontWeight: "700" },
  rowBtns:           { flexDirection: "row", gap: 10, marginTop: 4 },
  backStepBtn:       { flexDirection: "row", gap: 6, justifyContent: "center", alignItems: "center",
                       backgroundColor: c.card, borderRadius: 14,
                       paddingHorizontal: 16, paddingVertical: 14, borderWidth: 1,
                       borderColor: c.border },
  backStepText:      { color: c.textDim, fontWeight: "800", fontSize: 13 },
  nextBtn:           { flexDirection: "row", gap: 8, paddingVertical: 14, alignItems: "center",
                       justifyContent: "center", borderRadius: 14 },
  nextBtnText:       { color: "#fff", fontSize: 14, fontWeight: "900" },
  doneWrap:          { alignItems: "center", paddingVertical: 24 },
  doneTitle:         { color: c.text, fontSize: 20, fontWeight: "900", marginBottom: 8 },
  doneSub:           { color: c.textDim, fontSize: 13, textAlign: "center",
                       lineHeight: 20, marginBottom: 20, paddingHorizontal: 10 },
});
