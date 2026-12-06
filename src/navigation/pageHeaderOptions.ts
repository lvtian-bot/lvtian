import type { NativeStackNavigationOptions } from '@react-navigation/native-stack';
import { theme } from '../utils/theme';

export const pageHeaderOptions = {
    headerShadowVisible: false,
    headerStyle: { backgroundColor: theme.colors.background },
} satisfies NativeStackNavigationOptions;
