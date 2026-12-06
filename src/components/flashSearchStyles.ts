import { StyleSheet } from 'react-native';
import { theme } from '../utils/theme';

export const flashSearchStyles = StyleSheet.create({
    row: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4 },
    pill: { flex: 1, minHeight: 44, borderRadius: 22, flexDirection: 'row', alignItems: 'center', gap: 8,
        paddingHorizontal: 16, backgroundColor: theme.colors.border },
    placeholder: { flexShrink: 1, fontSize: 16, color: theme.colors.mutedText },
});
