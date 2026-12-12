import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { StyleSheet, TouchableOpacity } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { theme } from '../utils/theme';

interface FabButtonProps {
    onPress: () => void;
    onLongPress?: () => void;
    icon?: keyof typeof Icon.glyphMap;
    renderIcon?: (props: { size: number; color: string }) => React.ReactNode;
    iconSize?: number;
    color?: string;
    backgroundColor?: string;
    bottomOffset?: number;
    accessibilityLabel?: string;
}

export const FabButton: React.FC<FabButtonProps> = ({
    onPress,
    onLongPress,
    icon = 'add',
    renderIcon,
    iconSize = 24,
    color,
    backgroundColor,
    bottomOffset = 0,
    accessibilityLabel,
}) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    return (
        <TouchableOpacity
            style={[styles.fab, { backgroundColor: backgroundColor ?? colors.primary, bottom: theme.spacing.lg + bottomOffset }]}
            accessibilityLabel={accessibilityLabel}
            accessibilityRole="button"
            onPress={onPress}
            onLongPress={onLongPress}
        >
            {renderIcon ? renderIcon({ size: iconSize, color: color ?? colors.onPrimary }) : <Icon name={icon} size={iconSize} color={color ?? colors.onPrimary} />}
        </TouchableOpacity>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    fab: {
        position: 'absolute',
        right: theme.spacing.lg,
        width: 56,
        height: 56,
        borderRadius: 28,
        justifyContent: 'center',
        alignItems: 'center',
        elevation: 4,
        shadowColor: colors.black,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.25,
        shadowRadius: 4,
    },
}));
