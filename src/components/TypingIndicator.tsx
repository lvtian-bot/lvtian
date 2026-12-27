import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useRef, useState } from 'react';
import { Animated, StyleSheet, View } from 'react-native';

const TYPING_INDICATOR_DELAY_MS = 1500;

export function useTypingIndicator(running: boolean, hasQuestions: boolean) {
    const [ready, setReady] = useState(false);
    useEffect(() => {
        if (!running) {
            setReady(false);
            return;
        }
        const timer = setTimeout(() => setReady(true), TYPING_INDICATOR_DELAY_MS);
        return () => clearTimeout(timer);
    }, [running]);
    return running && ready && !hasQuestions;
}

/**
 * 列表末尾的“正在工作”指示：三个点循环闪动。
 * 它跟随列表滚动，始终位于最新消息之下，不是悬浮层，也不进入消息数据。
 */
export const TypingIndicator: React.FC<{ testID?: string }> = ({ testID = 'chat-typing-indicator' }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const dots = useRef([new Animated.Value(0.25), new Animated.Value(0.25), new Animated.Value(0.25)]).current;

    useEffect(() => {
        const loop = Animated.loop(
            Animated.stagger(
                150,
                dots.map((dot) => Animated.sequence([
                    Animated.timing(dot, { toValue: 1, duration: 300, useNativeDriver: true }),
                    Animated.timing(dot, { toValue: 0.25, duration: 300, useNativeDriver: true }),
                ])),
            ),
        );
        loop.start();
        return () => loop.stop();
    }, [dots]);

    return (
        <View style={styles.row} testID={testID} pointerEvents="none">
            <View style={styles.bubble} testID={`${testID}-bubble`}>
                {dots.map((dot, index) => (
                    <Animated.View key={index} style={[styles.dot, { opacity: dot }]} />
                ))}
            </View>
        </View>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    row: { flexDirection: 'row', justifyContent: 'flex-start', marginVertical: 6 },
    bubble: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: colors.surface,
        borderRadius: 20,
        minHeight: 48,
        paddingHorizontal: 16,
        paddingVertical: 12,
        gap: 5,
    },
    dot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: colors.textSecondary },
}));
