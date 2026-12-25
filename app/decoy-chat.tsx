// app/decoy-chat.tsx — Ghost Protocol Decoy Conversation
// Pixel-perfect clone of real chat.tsx but with fake messages
// Even allows "typing" fake messages that disappear on reload

import { Ionicons } from '@expo/vector-icons';
import React, { useState, useRef, useEffect , useMemo} from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, FlatList,
  TextInput,
} from 'react-native';
import { useTheme } from '../lib/theme';
import { type Palette } from '../constants/theme';
import { useLocalSearchParams, Stack } from 'expo-router';
import {
  appendDecoyMessage, getDecoyMessages, markDecoyDelivered, type DecoyMessage,
} from '../lib/ghostProtocol';

import KeyboardAvoid from '../components/ui/KeyboardAvoid';
import { useKeyboardInset } from '../lib/useKeyboardInset';
function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function DecoyChatScreen() {
  const { colors } = useTheme();
  const kb = useKeyboardInset();
  const s = useS();
  const { chatId, name } = useLocalSearchParams();
  const [messages, setMessages] = useState<DecoyMessage[]>([]);
  const [input, setInput] = useState('');
  const flatRef = useRef<FlatList>(null);
  const sendingRef = useRef(false);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  useEffect(() => () => { timers.current.forEach(clearTimeout); }, []);

  // Load the persistent decoy thread (seeds on first open).
  useEffect(() => {
    let alive = true;
    getDecoyMessages(chatId as string).then((m) => { if (alive) setMessages(m); }).catch(() => {});
    return () => { alive = false; };
  }, [chatId]);

  const send = async () => {
    const text = input.trim();
    if (!text || sendingRef.current) return;   // a double tap sent the text twice
    sendingRef.current = true;
    setInput('');
    try {
      // Persist the sent message so it survives reload (real account behaviour).
      const newMsg = await appendDecoyMessage(chatId as string, text);
      setMessages(prev => [...prev, newMsg]);
      timers.current.push(setTimeout(() => {
        markDecoyDelivered(chatId as string, newMsg.id).catch(() => {});
        setMessages(prev => prev.map(m => m.id === newMsg.id ? { ...m, delivered: true } : m));
      }, 1000));
    } catch {
      setInput(text);   // could not be saved — give the text back
    } finally {
      sendingRef.current = false;
    }
  };

  const renderMsg = ({ item }: any) => (
    <View style={[s.row, item.sent ? s.rowR : s.rowL]}>
      <View style={[s.bubble, item.sent ? s.bMe : s.bPeer]}>
        <Text style={[s.msgTxt, { color: item.sent ? colors.bubbleOutText : colors.bubbleInText }]}>{item.text}</Text>
        <View style={s.meta}>
          <Text style={[s.time, { color: item.sent ? colors.bubbleMetaOut : colors.bubbleMetaIn }]}>{item.time}</Text>
          {item.sent && <Text style={[s.tick, { color: colors.bubbleMetaOut }, item.delivered && { color: colors.tickRead }]}>{item.delivered ? '\u2713\u2713' : '\u2713'}</Text>}
        </View>
      </View>
    </View>
  );

  return (
    <>
      <Stack.Screen options={{
        title: (name as string) || 'Chat',
        headerShown: true,
        headerStyle: { backgroundColor: colors.headerBar },
        headerTintColor: colors.text,
        headerShadowVisible: false,
        headerRight: () => (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 16, marginRight: 12 }}>
            <TouchableOpacity><Ionicons name="call" size={20} color={colors.primary} /></TouchableOpacity>
            <TouchableOpacity><Ionicons name="videocam" size={20} color={colors.primary} /></TouchableOpacity>
          </View>
        ),
      }} />
      <KeyboardAvoid style={s.screen} keyboardVerticalOffset={90}>
        <FlatList
          ref={flatRef}
          data={messages}
          keyExtractor={m => m.id}
          renderItem={renderMsg}
          contentContainerStyle={s.list}
          onContentSizeChange={() => flatRef.current?.scrollToEnd({ animated: false })}
        />
        <View style={[s.bar, { paddingBottom: kb.keyboard > 0 ? 8 : 8 + kb.bottom }]}>
          <TouchableOpacity style={s.attachBtn}><Ionicons name="add" size={22} color={colors.text} /></TouchableOpacity>
          <TextInput
            style={s.input}
            value={input}
            onChangeText={setInput}
            placeholder="Type a message..."
            placeholderTextColor={colors.textFaint}
            multiline
          />
          <TouchableOpacity style={[s.sendBtn, !input.trim() && s.sendOff]} onPress={send} disabled={!input.trim()}>
            <Ionicons name="arrow-up" size={18} color="#fff" />
          </TouchableOpacity>
        </View>
      </KeyboardAvoid>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  screen: { flex: 1, backgroundColor: c.chatBg },
  list: { padding: 12, paddingBottom: 8 },
  row: { marginBottom: 6 },
  rowR: { alignItems: 'flex-end' },
  rowL: { alignItems: 'flex-start' },
  bubble: { maxWidth: '80%', borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8 },
  bMe: { backgroundColor: c.bubbleOut, borderBottomRightRadius: 2 },
  bPeer: { backgroundColor: c.bubbleIn, borderBottomLeftRadius: 2 },
  msgTxt: { color: c.bubbleInText, fontSize: 15, lineHeight: 21 },
  meta: { flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', marginTop: 3 },
  time: { color: c.textDim, fontSize: 11, marginRight: 3 },
  tick: { color: c.textDim, fontSize: 12 },
  bar: { flexDirection: 'row', alignItems: 'flex-end', backgroundColor: c.bg, paddingHorizontal: 10, paddingVertical: 8, borderTopWidth: 1, borderTopColor: c.border },
  attachBtn: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  input: { flex: 1, backgroundColor: c.surfaceSolid, color: c.text, borderRadius: 22, paddingHorizontal: 16, paddingVertical: 10, fontSize: 15, maxHeight: 120, marginHorizontal: 6 },
  sendBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: c.primary, alignItems: 'center', justifyContent: 'center' },
  sendOff: { backgroundColor: c.textFaint },
  sendIco: { color: '#000', fontSize: 18, fontWeight: 'bold' },
});
