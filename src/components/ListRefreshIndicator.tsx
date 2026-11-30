import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { theme } from '../utils/theme';

export function ListRefreshIndicator({ hasSnapshot, label }: { hasSnapshot: boolean; label: string }) {
    const [slow, setSlow] = useState(false);
    useEffect(() => {
        if (!hasSnapshot) return;
        const timer = setTimeout(() => setSlow(true), 1000);
        return () => clearTimeout(timer);
    }, [hasSnapshot]);

    if (hasSnapshot && !slow) return null;
    return (
        <View pointerEvents="none" style={[styles.overlay, hasSnapshot ? styles.top : styles.center]}>
            <ActivityIndicator
                testID="list-refresh-indicator"
                size="small"
                accessibilityLabel={label}
                color={hasSnapshot ? theme.colors.textSecondary : theme.colors.primaryDark}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    overlay: { ...StyleSheet.absoluteFillObject, alignItems: 'center' },
    top: { paddingTop: theme.spacing.xs },
    center: { justifyContent: 'center' },
});
