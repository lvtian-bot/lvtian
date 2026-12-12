import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { auxFontSizes } from '../utils/fontSize';
import { View, StyleSheet, ActivityIndicator } from 'react-native';
import { feedCardStyles } from './feedCardStyles';

interface NoteListContainerProps {
    children: React.ReactNode;
}

export const NoteListContainer: React.FC<NoteListContainerProps> = ({ children }) => {
    const colors = useAppColors();
    return (
        <View style={feedCardStyles(colors).page}>
            {children}
        </View>
    );
};

interface ListFooterProps {
    loading: boolean;
    hasMore: boolean;
    textEnd?: string;
    onLoadMore?: () => void; // Optional if we want to make the text clickable or just visual
}

export const ListFooter: React.FC<ListFooterProps> = ({ loading, hasMore, textEnd = '-- End --' }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    if (!loading && !hasMore) {
        return (
            <View style={styles.footer}>
                <Text style={styles.footerText}>{textEnd}</Text>
            </View>
        );
    }
    if (loading) {
        return (
            <View style={styles.footer}>
                <ActivityIndicator size="small" color={colors.primary} />
            </View>
        );
    }
    return null;
};

import { Text } from 'react-native';

const getStyles = themedStyles(colors => StyleSheet.create({
    footer: {
        paddingVertical: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    footerText: {
        color: colors.textSecondary,
        fontSize: auxFontSizes.secondary,
    },
}));
