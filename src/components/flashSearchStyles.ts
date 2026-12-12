import { themedStyles } from '../utils/appearance';
import { StyleSheet } from 'react-native';

export const flashSearchStyles = themedStyles(colors => StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 },
    pill: { flex: 1, minHeight: 44, borderRadius: 22, flexDirection: 'row', alignItems: 'center', gap: 8,
        paddingHorizontal: 16, backgroundColor: colors.border },
    placeholder: { flexShrink: 1, fontSize: 16, color: colors.mutedText },
}));
