import { useEffect, useRef } from 'react';
import { Animated, Easing, Platform, StyleSheet, View } from 'react-native';

import { m3 } from './theme';

/**
 * A small turning ring that marks something as working right now: a chat
 * mid-reply, a background task, or a project with a job running in it.
 * Looks the same on the phone and in the desktop app, at any size.
 */
export function Spinner({ size = 14, color = m3.primary, label }: { size?: number; color?: string; label?: string }) {
  const turn = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(
      Animated.timing(turn, {
        toValue: 1,
        duration: 900,
        easing: Easing.linear,
        useNativeDriver: Platform.OS !== 'web',
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [turn]);
  const rotate = turn.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] });
  const stroke = Math.max(2, Math.round(size / 7));
  return (
    <View
      style={{ width: size, height: size }}
      accessible={!!label}
      accessibilityRole={label ? 'progressbar' : undefined}
      accessibilityLabel={label}
    >
      <View style={[StyleSheet.absoluteFill, styles.ring, { borderRadius: size / 2, borderWidth: stroke, borderColor: color }]} />
      <Animated.View
        style={[
          StyleSheet.absoluteFill,
          {
            borderRadius: size / 2,
            borderWidth: stroke,
            borderColor: 'transparent',
            borderTopColor: color,
            borderRightColor: color,
            transform: [{ rotate }],
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  ring: { opacity: 0.22 },
});
