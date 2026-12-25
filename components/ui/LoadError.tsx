// components/ui/LoadError.tsx
// What a screen shows when its data could not be loaded.
//
// Many lists used to treat a failed request as an empty result and showed
// "Nothing here yet" (or spun forever), with no way to try again. Render this
// instead of the empty state whenever the load itself failed.
import React from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View, type StyleProp, type ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useTheme } from '../../lib/theme';
import { friendlyError } from '../../lib/friendlyError';

export interface LoadErrorProps {
  /** The thrown error, or a ready sentence. */
  error?: unknown;
  /** Said when `error` carries nothing readable, e.g. "Couldn't load your bookmarks." */
  fallback?: string;
  onRetry?: () => void;
  retrying?: boolean;
  /** Smaller, inline variant for use inside a card or list header. */
  compact?: boolean;
  style?: StyleProp<ViewStyle>;
}

export function LoadError({ error, fallback = "Couldn't load this.", onRetry, retrying, compact, style }: LoadErrorProps) {
  const { colors } = useTheme();
  const message = typeof error === 'string' && error.trim() ? error : friendlyError(error, fallback);
  return (
    <View style={[compact ? s.compact : s.wrap, style]} accessibilityRole="alert">
      {!compact && <Ionicons name="cloud-offline-outline" size={40} color={colors.textDim} />}
      <Text style={[s.msg, compact && s.msgCompact, { color: colors.textDim }]}>{message}</Text>
      {!!onRetry && (
        <TouchableOpacity
          onPress={onRetry}
          disabled={!!retrying}
          activeOpacity={0.8}
          style={[s.btn, { borderColor: colors.primary }]}
          accessibilityRole="button"
          accessibilityLabel="Try again"
        >
          {retrying
            ? <ActivityIndicator size="small" color={colors.primary} />
            : <Text style={[s.btnTxt, { color: colors.primary }]}>Try again</Text>}
        </TouchableOpacity>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  wrap:       { alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, paddingVertical: 48, gap: 12 },
  compact:    { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10 },
  msg:        { fontSize: 14, lineHeight: 20, textAlign: 'center' },
  msgCompact: { flex: 1, textAlign: 'left', fontSize: 13 },
  btn:        { minWidth: 110, minHeight: 40, paddingHorizontal: 18, borderRadius: 20, borderWidth: 1, alignItems: 'center', justifyContent: 'center' },
  btnTxt:     { fontSize: 14, fontWeight: '700' },
});

export default LoadError;
