import { useAppColors } from '../utils/appearance';
import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ViewStyle } from 'react-native';
import { auxFontSizes } from '../utils/fontSize';

interface StatusBannerProps {
    visible: boolean;
    message: string;
    type?: 'warning' | 'info' | 'error';
    onPress?: () => void;
    style?: ViewStyle;
    actions?: Array<{
        label: string;
        onPress: () => void;
    }>;
}

export const StatusBanner: React.FC<StatusBannerProps> = ({
    visible,
    message,
    type = 'warning',
    onPress,
    style,
    actions
}) => {
    const palette = useAppColors();
    if (!visible) return null;

    const getColors = () => {
        switch (type) {
            case 'info':
                return { bg: palette.primaryLight, text: palette.text, border: palette.userBubble };
            case 'error':
                return { bg: palette.dangerBg, text: palette.dangerText, border: palette.border };
            case 'warning':
            default:
                return { bg: palette.warnBg, text: palette.warnText, border: palette.warnBorder };
        }
    };

    const colors = getColors();

    const Content = (
        <View style={[
            styles.container,
            {
                backgroundColor: colors.bg,
                borderBottomColor: colors.border
            },
            style
        ]}>
            <Text style={[styles.text, { color: colors.text }]}>
                {message}
            </Text>
            {actions && actions.length > 0 && (
                <View style={styles.actionsContainer}>
                    {actions.map((action, index) => (
                        <TouchableOpacity
                            key={index}
                            style={[styles.actionButton, { backgroundColor: colors.border }]}
                            onPress={action.onPress}
                        >
                            <Text style={[styles.actionText, { color: colors.text }]}>{action.label}</Text>
                        </TouchableOpacity>
                    ))}
                </View>
            )}
        </View>
    );

    if (onPress && (!actions || actions.length === 0)) {
        return (
            <TouchableOpacity onPress={onPress}>
                {Content}
            </TouchableOpacity>
        );
    }

    return Content;
};

const styles = StyleSheet.create({
    container: {
        padding: 8, // Matching NoteScreen padding
        alignItems: 'center', // Matching NoteScreen alignment
        borderBottomWidth: 1,
        width: '100%',
    },
    text: {
        fontSize: auxFontSizes.caption, // Matching NoteScreen fontSize
        textAlign: 'center',
    },
    actionsContainer: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'center',
        marginTop: 8,
    },
    actionButton: {
        paddingHorizontal: 12,
        paddingVertical: 4,
        borderRadius: 4,
        marginHorizontal: 4,
        marginBottom: 4,
    },
    actionText: {
        fontSize: auxFontSizes.caption,
        fontWeight: 'bold',
    }
});
