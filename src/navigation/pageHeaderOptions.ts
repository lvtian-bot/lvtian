import type { NativeStackNavigationOptions } from '@react-navigation/native-stack';
import { themedStyles, useAppColors } from '../utils/appearance';

const pageHeaderOptions = themedStyles(colors => ({
    headerStyle: { backgroundColor: colors.background },
    headerShadowVisible: false,
} satisfies NativeStackNavigationOptions));

export function usePageHeaderOptions() {
    return pageHeaderOptions(useAppColors());
}
