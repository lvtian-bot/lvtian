import { StyleSheet } from 'react-native';
import { theme } from '../utils/theme';
import { pageCardStyles } from './pageCardStyles';

export const feedCardStyles = StyleSheet.create({
    page: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    list: {
        ...pageCardStyles.pageInset,
        paddingTop: theme.spacing.sm,
    },
    card: {
        ...pageCardStyles.surface,
        ...pageCardStyles.contentInset,
        paddingVertical: theme.spacing.md,
        marginBottom: theme.spacing.sm,
    },
});
