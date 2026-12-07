import { StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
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

const tabFeedStyles = StyleSheet.create({
    list: { flexGrow: 1, paddingBottom: theme.spacing.md },
});

export const tabFeedTopSpacing = theme.spacing.md + theme.spacing.xs;

export function useTabFeedListStyle() {
    const { top } = useSafeAreaInsets();
    return [feedCardStyles.list, tabFeedStyles.list, { paddingTop: top + tabFeedTopSpacing }];
}
