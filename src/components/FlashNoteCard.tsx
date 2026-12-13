import { useAppColors, themedStyles } from '../utils/appearance';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { FlashNote } from '../services/FlashNoteService';
import { useSettingsFont } from './settings/useSettingsFont';
import { formatNoteTimestamp } from '../utils/formatNoteTime';
import { auxFontSizes } from '../utils/fontSize';
import { theme } from '../utils/theme';
import { feedCardStyles } from './feedCardStyles';

interface FlashNoteCardProps {
    item: FlashNote;
    onPress: (note: FlashNote) => void;
    onLongPress?: (note: FlashNote) => void;
}

export function FlashNoteCard({ item, onPress, onLongPress }: FlashNoteCardProps) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const metrics = useSettingsFont();
    const { t } = useTranslation();
    return (
        <View style={feedCardStyles(colors).card}>
            <TouchableOpacity
                onPress={() => onPress(item)}
                onLongPress={onLongPress && (() => onLongPress(item))}
            >
                <Text style={styles.timestamp}>{formatNoteTimestamp(item.timestamp, t)}</Text>
                <Text
                    style={[
                        styles.content,
                        {
                            fontSize: metrics.flashBody,
                            lineHeight: metrics.flashLineHeight,
                        },
                    ]}
                    numberOfLines={5}
                    ellipsizeMode="tail"
                >
                    {item.content.trim()}
                </Text>
            </TouchableOpacity>
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    timestamp: { fontSize: auxFontSizes.caption, color: colors.textSecondary, marginBottom: theme.spacing.xs },
    content: { color: colors.text },
}));
