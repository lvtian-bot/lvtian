import { StyleSheet } from 'react-native';
import { theme } from '../utils/theme';

export const pageCardStyles = StyleSheet.create({
    pageInset: { paddingHorizontal: 12 },
    contentInset: { paddingHorizontal: 12 },
    surface: {
        backgroundColor: theme.colors.surface,
        borderRadius: 12,
        shadowColor: theme.colors.black,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
    },
});
