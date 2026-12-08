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
    color = theme.colors.white,
    backgroundColor = theme.colors.primary,
    bottomOffset = 0,
    accessibilityLabel,
}) => {
    return (
        <TouchableOpacity
            style={[styles.fab, { backgroundColor, bottom: theme.spacing.lg + bottomOffset }]}
            accessibilityLabel={accessibilityLabel}
            accessibilityRole="button"
            onPress={onPress}
            onLongPress={onLongPress}
        >
            {renderIcon ? renderIcon({ size: iconSize, color }) : <Icon name={icon} size={iconSize} color={color} />}
        </TouchableOpacity>
    );
};

const styles = StyleSheet.create({
    fab: {
        position: 'absolute',
        right: theme.spacing.lg,
        width: 56,
        height: 56,
        borderRadius: 28,
        justifyContent: 'center',
        alignItems: 'center',
        elevation: 4,
        shadowColor: theme.colors.black,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.25,
        shadowRadius: 4,
    },
});
