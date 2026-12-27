import React, { useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useStore } from 'zustand';
import { androidUpdateStore, checkAndroidUpdate, dismissAndroidUpdate, installAndroidUpdate, updateBusy } from '../../services/androidUpdates';
import { themedStyles, useAppColors } from '../../utils/appearance';
import { theme } from '../../utils/theme';
import { useSettingsFont } from './useSettingsFont';

export function AndroidUpdateDialog({ renderEntry }: {
    renderEntry: (title: string, open: () => void) => React.ReactNode;
}) {
    const [visible, setVisible] = useState(false);
    const state = useStore(androidUpdateStore);
    const { t } = useTranslation();
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const body = { fontSize: font.chatBody, lineHeight: font.chatLineHeight };
    const close = () => {
        setVisible(false);
        dismissAndroidUpdate();
    };
    const open = () => {
        setVisible(true);
        if (state.status === 'idle') checkAndroidUpdate();
    };
    const busy = updateBusy(state);
    const release = 'release' in state ? state.release : undefined;
    const showNotes = state.status === 'available' || state.status === 'ready';
    const title = state.status === 'idle' ? t('appUpdate.check')
        : showNotes ? t('appUpdate.available', { version: release?.version })
        : state.status === 'downloading' ? t('appUpdate.downloading', { percent: state.percent })
        : state.status === 'waiting' || state.status === 'opening' ? t('appUpdate.continue')
        : t(`appUpdate.${state.status}`);
    const primary = state.status === 'available' ? t('appUpdate.install')
        : state.status === 'ready' ? t('appUpdate.continue') : t('common.retry');
    const secondary = busy ? t('appUpdate.collapse')
        : showNotes ? t('appUpdate.later') : t('appUpdate.close');

    const entry = state.status === 'ready' ? t('appUpdate.continue') : busy ? title : t('appUpdate.check');
    return (
        <>
            {renderEntry(entry, open)}
            {visible && (
                <Modal transparent animationType="fade" onRequestClose={close}>
                    <View style={styles.overlay}>
                        <View style={styles.panel}>
                            <Text accessibilityRole="header" style={[styles.title, { fontSize: font.chatHeading2 }]}>
                                {title}
                            </Text>
                            {showNotes && release && (
                                <ScrollView style={styles.notes}>
                                    <Text style={[styles.detail, body]}>{(release.size / 1024 ** 2).toFixed(1)} MB</Text>
                                    {!!release.notes && (
                                        <>
                                            <Text style={[styles.label, body]}>{t('appUpdate.notes')}</Text>
                                            <Text style={[styles.detail, body]}>{release.notes}</Text>
                                        </>
                                    )}
                                </ScrollView>
                            )}
                            {state.status === 'downloading' ? (
                                <View style={styles.track} accessibilityRole="progressbar"
                                    accessibilityValue={{ min: 0, max: 100, now: state.percent }}>
                                    <View style={[styles.fill, { width: `${state.percent}%` }]} />
                                </View>
                            ) : busy && <ActivityIndicator color={colors.primary} style={styles.spinner} />}
                            <View style={styles.actions}>
                                <Pressable accessibilityRole="button" onPress={close} style={styles.button}>
                                    <Text style={[styles.detail, body]}>{secondary}</Text>
                                </Pressable>
                                {!busy && state.status !== 'latest' && (
                                    <Pressable accessibilityRole="button" style={[styles.button, styles.primary]}
                                        onPress={state.status === 'checkFailed' ? checkAndroidUpdate : installAndroidUpdate}>
                                        <Text style={[styles.primaryText, body]}>{primary}</Text>
                                    </Pressable>
                                )}
                            </View>
                        </View>
                    </View>
                </Modal>
            )}
        </>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    overlay: {
        flex: 1, alignItems: 'center', justifyContent: 'center',
        backgroundColor: 'rgba(0,0,0,0.45)', padding: theme.spacing.l,
    },
    panel: {
        width: '100%', maxWidth: 420, maxHeight: '90%', padding: theme.spacing.m,
        backgroundColor: colors.surface, borderRadius: theme.radius.md,
    },
    title: { color: colors.text, fontWeight: '600' },
    notes: { marginTop: theme.spacing.s, flexShrink: 1 },
    label: { color: colors.text, fontWeight: '600', marginVertical: theme.spacing.s },
    detail: { color: colors.textSecondary },
    spinner: { marginTop: theme.spacing.m },
    track: {
        marginTop: theme.spacing.m, height: 6, backgroundColor: colors.border,
        borderRadius: 3, overflow: 'hidden',
    },
    fill: { height: '100%', backgroundColor: colors.primary },
    actions: { marginTop: theme.spacing.m, flexDirection: 'row', justifyContent: 'flex-end', flexWrap: 'wrap' },
    button: { paddingHorizontal: theme.spacing.m, minHeight: 44, justifyContent: 'center' },
    primary: { backgroundColor: colors.primary, borderRadius: theme.radius.sm },
    primaryText: { color: colors.onPrimary, fontWeight: '600' },
}));
