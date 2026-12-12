import { useAppColors, themedStyles } from '../utils/appearance';
import { StyleSheet } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { theme } from '../utils/theme';
import { pageCardStyles } from './pageCardStyles';

export const feedCardStyles = themedStyles(colors => StyleSheet.create({
    page: {
        flex: 1,
        backgroundColor: colors.background,
    },
    list: {
        ...pageCardStyles(colors).pageInset,
        paddingTop: theme.spacing.sm,
    },
    card: {
        ...pageCardStyles(colors).surface,
        ...pageCardStyles(colors).contentInset,
        paddingVertical: theme.spacing.md,
        marginBottom: theme.spacing.sm,
    },
}));

const tabFeedStyles = StyleSheet.create({
    list: { flexGrow: 1, paddingBottom: theme.spacing.md },
});

export const tabFeedTopSpacing = theme.spacing.md + theme.spacing.xs;

export function useTabFeedListStyle() {
    const colors = useAppColors();
    const { top } = useSafeAreaInsets();
    return [feedCardStyles(colors).list, tabFeedStyles.list, { paddingTop: top + tabFeedTopSpacing }];
}
