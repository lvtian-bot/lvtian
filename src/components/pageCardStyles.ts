import { themedStyles } from '../utils/appearance';
import { StyleSheet } from 'react-native';

export const pageCardStyles = themedStyles(colors => StyleSheet.create({
    pageInset: { paddingHorizontal: 12 },
    contentInset: { paddingHorizontal: 12 },
    surface: {
        backgroundColor: colors.surface,
        borderRadius: 12,
        shadowColor: colors.black,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.03,
        shadowRadius: 4,
        elevation: 0.5,
    },
}));
