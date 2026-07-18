import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Ionicons } from '@expo/vector-icons';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../constants/theme';

// One-time contextual hint. Shows once per `id`, then stays dismissed —
// same AsyncStorage-flag pattern as snitch_onboarded / snitch_consented.
export function FirstTimeHint({
  id,
  text,
  icon = 'bulb-outline',
}: {
  id: string;
  text: string;
  icon?: keyof typeof Ionicons.glyphMap;
}) {
  const storageKey = `snitch_hint_seen_${id}`;
  const [show, setShow] = useState(false);

  useEffect(() => {
    let active = true;
    AsyncStorage.getItem(storageKey).then((seen) => {
      if (active && !seen) setShow(true);
    });
    return () => {
      active = false;
    };
  }, [storageKey]);

  if (!show) return null;

  const dismiss = () => {
    setShow(false);
    AsyncStorage.setItem(storageKey, '1');
  };

  return (
    <View style={styles.card} testID={`hint-${id}`}>
      <Ionicons name={icon} size={16} color={COLORS.accent.primary} style={styles.icon} />
      <Text style={styles.text}>{text}</Text>
      <TouchableOpacity onPress={dismiss} hitSlop={8} testID={`hint-${id}-dismiss`}>
        <Ionicons name="close" size={16} color={COLORS.text.tertiary} />
      </TouchableOpacity>
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 8,
    backgroundColor: COLORS.accent.dim,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.accent.primary + '33',
    padding: SIZES.sm,
    marginBottom: SIZES.md,
  },
  icon: { marginTop: 1 },
  text: {
    flex: 1,
    fontSize: FONT_SIZES.xs,
    color: COLORS.text.primary,
    lineHeight: 17,
  },
});
