// app/file-preview.tsx — File Preview with Syntax Highlighting
// Opens code files, text, JSON, markdown with colored syntax
// Supports: JS, TS, Python, Java, C, Go, Rust, SQL, HTML, CSS, JSON, YAML, MD, TXT
// Dark theme with line numbers

import React, { useState, useEffect, useRef, useMemo } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, ScrollView, ActivityIndicator, Share, Alert } from 'react-native';
import { type Palette } from '../constants/theme';
import { useTheme } from '../lib/theme';
import { useLocalSearchParams, Stack } from 'expo-router';
import * as FileSystem from 'expo-file-system/legacy';
import { copyAndAutoClear } from '../lib/clipboardSafe';
import { friendlyError } from '../lib/friendlyError';

// Every line is its own row of views; a very long file froze the screen while
// it was laid out. Copy and Share still carry the whole file.
const MAX_LINES = 3000;
// Prose is shown as written: run through the tokenizer, an apostrophe turned
// the rest of the line into a "string".
const PLAIN = ['text', 'markdown'];
const SLASH_COMMENTS = ['javascript', 'typescript', 'java', 'c', 'cpp', 'csharp', 'go', 'rust', 'php', 'swift', 'kotlin', 'dart', 'css'];
const HASH_COMMENTS = ['python', 'bash', 'ruby', 'yaml', 'ini', 'toml', 'powershell', 'r', 'perl'];

// Syntax color themes per token type
const TOKEN_COLORS = {
  keyword: '#FF7B72',
  string: '#A5D6FF',
  comment: '#8B949E',
  number: '#79C0FF',
  function: '#D2A8FF',
  type: '#FFA657',
  operator: '#FF7B72',
  property: '#79C0FF',
  tag: '#7EE787',
  attribute: '#79C0FF',
  punctuation: '#C9D1D9',
  default: '#C9D1D9',
};

// Language detection from extension
const LANG_MAP = {
  js: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript',
  py: 'python', java: 'java', c: 'c', cpp: 'cpp', h: 'c',
  cs: 'csharp', go: 'go', rs: 'rust', rb: 'ruby', php: 'php',
  swift: 'swift', kt: 'kotlin', dart: 'dart', sql: 'sql',
  html: 'html', htm: 'html', css: 'css', scss: 'css',
  json: 'json', yaml: 'yaml', yml: 'yaml', xml: 'xml',
  md: 'markdown', txt: 'text', sh: 'bash', bat: 'bash',
  ps1: 'powershell', r: 'r', lua: 'lua', pl: 'perl',
  toml: 'toml', ini: 'ini', env: 'ini', csv: 'text',
};

// Keywords per language
const KEYWORDS = {
  javascript: ['const','let','var','function','return','if','else','for','while','switch','case','break','continue','new','this','class','extends','import','export','from','default','async','await','try','catch','throw','typeof','instanceof','null','undefined','true','false','of','in'],
  typescript: ['const','let','var','function','return','if','else','for','while','switch','case','break','continue','new','this','class','extends','import','export','from','default','async','await','try','catch','throw','typeof','instanceof','null','undefined','true','false','interface','type','enum','implements','readonly','as','keyof','never','void','any','string','number','boolean','of','in'],
  python: ['def','class','if','elif','else','for','while','return','import','from','as','try','except','finally','raise','with','yield','lambda','pass','break','continue','and','or','not','in','is','None','True','False','self','print','global','nonlocal','assert','del'],
  java: ['public','private','protected','static','final','void','class','interface','extends','implements','new','return','if','else','for','while','switch','case','break','continue','try','catch','throw','throws','import','package','this','super','null','true','false','int','long','double','float','boolean','String','char','byte'],
  go: ['func','package','import','return','if','else','for','range','switch','case','break','continue','var','const','type','struct','interface','map','chan','go','defer','select','default','nil','true','false','string','int','bool','error','fmt'],
  rust: ['fn','let','mut','if','else','for','while','loop','match','return','use','mod','pub','struct','enum','impl','trait','where','self','Self','true','false','String','Vec','Option','Result','Some','None','Ok','Err','async','await','move','ref','as','in'],
  sql: ['SELECT','FROM','WHERE','INSERT','INTO','VALUES','UPDATE','SET','DELETE','CREATE','TABLE','ALTER','DROP','INDEX','JOIN','LEFT','RIGHT','INNER','OUTER','ON','AND','OR','NOT','NULL','AS','ORDER','BY','GROUP','HAVING','LIMIT','OFFSET','DISTINCT','COUNT','SUM','AVG','MAX','MIN','LIKE','IN','BETWEEN','EXISTS','UNION','ALL','PRIMARY','KEY','FOREIGN','REFERENCES'],
  html: ['html','head','body','div','span','p','a','img','ul','ol','li','table','tr','td','th','form','input','button','script','style','link','meta','title','header','footer','nav','section','article','main','h1','h2','h3','h4','h5','h6','class','id','href','src','type','name','value'],
  css: ['color','background','margin','padding','border','font','display','position','width','height','flex','grid','align','justify','text','overflow','opacity','transform','transition','animation','z-index','box-shadow','border-radius','cursor','content','@media','@import','@keyframes','!important'],
  json: [],
  markdown: [],
  text: [],
  bash: ['echo','if','then','else','fi','for','do','done','while','case','esac','function','return','exit','export','source','cd','ls','mkdir','rm','cp','mv','cat','grep','sed','awk','chmod','chown','sudo','apt','npm','node','git','docker'],
  powershell: ['function','param','if','else','elseif','foreach','for','while','switch','return','try','catch','finally','throw','Write-Host','Write-Output','Get-Content','Set-Content','Get-ChildItem','Copy-Item','Remove-Item','New-Item','Select-Object','Where-Object','ForEach-Object','Import-Module','Install-Module'],
};

// Simple tokenizer
const tokenize = (line, lang) => {
  const tokens = [];
  const kw = KEYWORDS[lang] || KEYWORDS.javascript || [];
  let i = 0;

  while (i < line.length) {
    // Comments
    // `//` only where it is a comment: in JSON, YAML or HTML it is usually the
    // middle of a URL, and everything after it was greyed out.
    if ((line.slice(i, i + 2) === '//' && SLASH_COMMENTS.includes(lang)) || (line[i] === '#' && HASH_COMMENTS.includes(lang))) {
      tokens.push({ text: line.slice(i), type: 'comment' });
      break;
    }

    // Strings
    if (line[i] === '"' || line[i] === "'" || line[i] === '`') {
      const quote = line[i];
      let j = i + 1;
      while (j < line.length && line[j] !== quote) { if (line[j] === '\\') j++; j++; }
      tokens.push({ text: line.slice(i, j + 1), type: 'string' });
      i = j + 1;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(line[i]) && (i === 0 || /[^a-zA-Z_]/.test(line[i - 1]))) {
      let j = i;
      while (j < line.length && /[0-9.xXa-fA-F]/.test(line[j])) j++;
      tokens.push({ text: line.slice(i, j), type: 'number' });
      i = j;
      continue;
    }

    // Words (keywords, functions, identifiers)
    if (/[a-zA-Z_$@]/.test(line[i])) {
      let j = i;
      while (j < line.length && /[a-zA-Z0-9_$]/.test(line[j])) j++;
      const word = line.slice(i, j);
      let type = 'default';
      if (kw.includes(word) || kw.includes(word.toLowerCase())) type = 'keyword';
      else if (j < line.length && line[j] === '(') type = 'function';
      else if (/^[A-Z]/.test(word) && word.length > 1) type = 'type';
      tokens.push({ text: word, type });
      i = j;
      continue;
    }

    // Operators
    if (/[+\-*/%=<>!&|^~?:]/.test(line[i])) {
      tokens.push({ text: line[i], type: 'operator' });
      i++;
      continue;
    }

    // Punctuation
    if (/[{}()\[\],.;]/.test(line[i])) {
      tokens.push({ text: line[i], type: 'punctuation' });
      i++;
      continue;
    }

    // Default
    tokens.push({ text: line[i], type: 'default' });
    i++;
  }

  return tokens;
};

function useS() {
  const { colors } = useTheme();
  return useMemo(() => makeStyles(colors), [colors]);
}

export default function FilePreviewScreen() {
  const { colors } = useTheme();
  const s = useS();
  const { uri, filename, mediaUrl } = useLocalSearchParams();
  const [content, setContent] = useState('');
  const [loading, setLoading] = useState(true);
  // Kept apart from `content`: stored as the file's text, the error was what
  // Copy and Share sent on.
  const [error, setError] = useState('');
  const [lang, setLang] = useState('text');
  const [wordWrap, setWordWrap] = useState(true);

  useEffect(() => {
    let cancel = false;
    const loadFile = async () => {
      try {
        const name = ((filename || uri || '') + '').split(/[?#]/)[0];
        const ext = name.includes('.') ? name.split('.').pop()?.toLowerCase() || 'txt' : 'txt';
        setLang(LANG_MAP[ext] || 'text');

        const fileUri = (uri || mediaUrl || '') + '';
        if (!fileUri) throw new Error('no file');
        let text;
        if (fileUri.startsWith('http')) {
          // The download is only a way to read the text; it is not kept. An
          // error page (expired link, no access) is not shown as the file.
          const localPath = FileSystem.cacheDirectory + 'preview_' + Date.now();
          try {
            const res = await FileSystem.downloadAsync(fileUri, localPath);
            if (res.status >= 400) throw new Error('download failed (' + res.status + ')');
            text = await FileSystem.readAsStringAsync(localPath);
          } finally {
            FileSystem.deleteAsync(localPath, { idempotent: true }).catch(() => {});
          }
        } else {
          text = await FileSystem.readAsStringAsync(fileUri);
        }
        if (!cancel) { setContent(text); setError(''); }
      } catch (e) {
        if (!cancel) setError(friendlyError(e, 'Could not open this file.'));
      }
      if (!cancel) setLoading(false);
    };
    loadFile();
    return () => { cancel = true; };
  }, [filename, uri, mediaUrl]);

  // The header buttons keep the closure they were rendered with.
  const contentRef = useRef('');
  contentRef.current = error ? '' : content;

  const copyAll = async () => {
    if (!contentRef.current) return;
    try {
      await copyAndAutoClear(contentRef.current);
      Alert.alert('Copied!', 'File content copied to clipboard');
    } catch (e) {
      Alert.alert('Copy failed', friendlyError(e, 'Could not copy this file.'));
    }
  };

  const shareFile = async () => {
    if (!contentRef.current) return;
    try {
      await Share.share({ message: contentRef.current, title: (filename || 'file') + '' });
    } catch (e) {
      Alert.alert('Share failed', friendlyError(e, 'Could not share this file.'));
    }
  };

  const allLines = useMemo(() => content.split('\n'), [content]);
  const lines = allLines.length > MAX_LINES ? allLines.slice(0, MAX_LINES) : allLines;
  const lineNumWidth = String(lines.length).length * 9 + 16;
  const plain = PLAIN.includes(lang);

  return (
    <>
      <Stack.Screen options={{
        headerShown: true, /* the root Stack sets headerShown:false app-wide, so the options below were inert and this screen had no back control at all */ 
        title: (filename || 'Preview') + '',
        headerStyle: { backgroundColor: colors.surfaceSolid },
        headerTintColor: colors.text,
        headerRight: () => (
          <View style={{ flexDirection: 'row', gap: 12, marginRight: 8 }}>
            <TouchableOpacity style={{ minHeight: 44, justifyContent: 'center' }} onPress={() => setWordWrap(!wordWrap)}>
              <Text style={{ color: wordWrap ? colors.accent : colors.textDim, fontSize: 12, fontWeight: '700' }}>Wrap</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ minHeight: 44, justifyContent: 'center' }} onPress={copyAll}>
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: '700' }}>Copy</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ minHeight: 44, justifyContent: 'center' }} onPress={shareFile}>
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: '700' }}>Share</Text>
            </TouchableOpacity>
          </View>
        ),
      }} />
      <View style={s.container}>

        {/* File info bar */}
        <View style={s.infoBar}>
          <Text style={s.langBadge}>{lang.toUpperCase()}</Text>
          {!loading && !error && <Text style={s.lineCount}>{allLines.length} lines</Text>}
          {!loading && !error && <Text style={s.sizeInfo}>{(content.length / 1024).toFixed(1)} KB</Text>}
        </View>

        {loading ? (
          <ActivityIndicator color={colors.accent} style={{ marginTop: 40 }} />
        ) : error ? (
          <Text style={s.errorTxt}>{error}</Text>
        ) : (
          <ScrollView style={s.codeScroll} horizontal={!wordWrap}>
            <ScrollView nestedScrollEnabled>
              {lines.map((line, idx) => {
                const tokens = plain ? [{ text: line, type: 'default' }] : tokenize(line, lang);
                return (
                  <View key={idx} style={s.lineRow}>
                    <Text style={[s.lineNum, { width: lineNumWidth }]}>{idx + 1}</Text>
                    <Text style={[s.codeLine, wordWrap && { flexWrap: 'wrap', flex: 1 }]}>
                      {tokens.map((t, ti) => (
                        <Text key={ti} style={{ color: TOKEN_COLORS[t.type] || TOKEN_COLORS.default }}>{t.text}</Text>
                      ))}
                    </Text>
                  </View>
                );
              })}
              {allLines.length > MAX_LINES && (
                <Text style={s.moreTxt}>
                  Showing the first {MAX_LINES} of {allLines.length} lines. Copy and Share include the whole file.
                </Text>
              )}
              <View style={{ height: 100 }} />
            </ScrollView>
          </ScrollView>
        )}
      </View>
    </>
  );
}

const makeStyles = (c: Palette) => StyleSheet.create({
  container: { flex: 1, backgroundColor: c.bg },
  infoBar: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, backgroundColor: c.surfaceSolid, borderBottomWidth: 1, borderBottomColor: c.glassStroke, gap: 12 },
  langBadge: { backgroundColor: '#4A9FFF22', color: c.accent, fontSize: 12, fontWeight: '800', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4 },
  lineCount: { color: c.textDim, fontSize: 11 },
  sizeInfo: { color: c.textDim, fontSize: 11 },
  // Syntax tokens use a fixed dark canvas; chrome follows the app theme.
  codeScroll: { flex: 1, backgroundColor: '#0D1117' },
  lineRow: { flexDirection: 'row', minHeight: 22 },
  lineNum: { color: '#8B949E', fontSize: 12, fontFamily: 'monospace', textAlign: 'right', paddingRight: 12, paddingTop: 2, backgroundColor: '#161B22', borderRightWidth: 1, borderRightColor: '#21262D' },
  codeLine: { fontSize: 12, fontFamily: 'monospace', paddingLeft: 12, paddingTop: 2, color: '#C9D1D9' },
  moreTxt: { color: '#8B949E', fontSize: 12, textAlign: 'center', padding: 20 },
  errorTxt: { color: c.textDim, fontSize: 14, textAlign: 'center', padding: 32 },
});
