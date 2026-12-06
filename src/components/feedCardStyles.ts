import { StyleSheet } from 'react-native';
import { theme } from '../utils/theme';

export const feedCardStyles = StyleSheet.create({
    page: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    list: {
        paddingHorizontal: theme.spacing.sm,
        paddingTop: theme.spacing.sm,
    },
    card: {
        backgroundColor: theme.colors.surface,
        borderRadius: theme.radius.sm,
        padding: theme.spacing.md,
        marginBottom: theme.spacing.sm,
        shadowColor: theme.colors.black,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
    },
});
