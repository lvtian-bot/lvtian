import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, BackHandler, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { RecordingPlayback } from '../components/RecordingPlayback';
import { SettingsFieldInput, SettingsPrimaryButton, SettingsRow, SettingsSheet } from '../components/settings';
import { fsService, isValidRecordingTitle, type LocalRecording } from '../services/FileSystemService';
import { forgetRecordingDuration } from '../services/recordingDuration';
import { deleteRecordingFromApp } from '../services/recordingWebDav';
import type { RootStackParamList } from '../types/navigation';
import { recordingToolbarTitle } from '../utils/recordingPresentation';
import { theme } from '../utils/theme';

type Props = NativeStackScreenProps<RootStackParamList, 'RecordingDetail'>;
const toolbarHeight = 56;

export function RecordingDetailScreen({ navigation, route }: Props) {
    const { t, i18n } = useTranslation();
    const { top, bottom } = useSafeAreaInsets();
    const isFocused = useIsFocused();
    const { recordingId } = route.params;
    const [recording, setRecording] = useState<LocalRecording | null>();
    const [title, setTitle] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [menuOpen, setMenuOpen] = useState(false);
    const busyRef = useRef(false);
    const request = useRef(0);

    const reload = useCallback(async () => {
        const current = ++request.current;
        try {
            const result = await fsService.getRecording(recordingId);
            if (request.current === current) setRecording(result ?? null);
        } catch (error) {
            console.warn('[recording detail]', error);
            if (request.current === current) setRecording(null);
        }
    }, [recordingId]);

    useFocusEffect(useCallback(() => {
        reload();
        return () => {
            request.current += 1;
            setMenuOpen(false);
        };
    }, [reload]));

    useEffect(() => {
        if (!isFocused || !menuOpen) return;
        const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
            setMenuOpen(false);
            return true;
        });
        return () => subscription.remove();
    }, [isFocused, menuOpen]);

    const rename = async (current: LocalRecording) => {
        if (busyRef.current) return;
        const name = title?.trim() ?? '';
        if (!isValidRecordingTitle(name)) {
            Alert.alert(t('recordings.invalidTitle'));
            return;
        }
        busyRef.current = true;
        try {
            await fsService.renameRecording(current, name);
            await reload();
            setTitle(undefined);
        } catch (error) {
            console.warn('[recording rename]', error);
            Alert.alert(t('recordings.renameFailed'));
        } finally {
            busyRef.current = false;
        }
    };

    const exportFile = async (current: LocalRecording) => {
        if (busyRef.current) return;
        busyRef.current = true;
        setBusy(true);
        try {
            if ((await fsService.exportRecording(current)).status === 'saved') {
                Alert.alert(t('recordings.exported'));
            }
        } catch (error) {
            console.warn('[recording export]', error);
            Alert.alert(t('recordings.exportFailed'));
        } finally {
            busyRef.current = false;
            setBusy(false);
        }
    };

    const confirmDelete = (current: LocalRecording) => {
        Alert.alert(
            t('recordings.confirmDelete'),
            t('recordings.confirmDeleteMessage', { title: current.title }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('common.delete'),
                    style: 'destructive',
                    onPress: async () => {
                        if (busyRef.current) return;
                        busyRef.current = true;
                        try {
                            await deleteRecordingFromApp(current);
                            await forgetRecordingDuration(current.id).catch(() => undefined);
                            if (navigation.isFocused()) navigation.goBack();
                        } catch (error) {
                            console.warn('[recording delete]', error);
                            Alert.alert(t('recordings.deleteFailed'));
                        } finally {
                            busyRef.current = false;
                        }
                    },
                },
            ],
        );
    };

    const menuItem = (label: string, action: () => void, destructive = false) => (
        <Pressable
            accessibilityRole="button"
            onPress={() => { setMenuOpen(false); action(); }}
            style={({ pressed }) => [styles.menuItem, pressed && styles.pressed]}
        >
            <Text style={[styles.menuLabel, destructive && styles.destructive]}>{label}</Text>
        </Pressable>
    );
    const closeRename = () => {
        if (!busyRef.current) setTitle(undefined);
    };

    return (
        <View style={[styles.screen, { paddingTop: top }]}>
            <View style={styles.body} importantForAccessibility={menuOpen ? 'no-hide-descendants' : 'auto'}>
                <View style={styles.toolbar}>
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('common.back')}
                        onPress={navigation.goBack}
                        style={({ pressed }) => [styles.toolbarButton, pressed && styles.pressed]}
                    >
                        <Icon name="arrow-back" size={24} color={theme.colors.text} />
                    </Pressable>
                    <View style={styles.heading}>
                        <Text numberOfLines={1} style={styles.title}>{recording?.title ?? t('recordings.play')}</Text>
                        {recording && (
                            <Text numberOfLines={1} style={styles.date}>
                                {new Date(recording.startedAt).toLocaleString(
                                    i18n.resolvedLanguage ?? i18n.language, { dateStyle: 'medium', timeStyle: 'short' },
                                )}
                            </Text>
                        )}
                    </View>
                    {recording && (
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('recordings.options')}
                            accessibilityState={{ expanded: menuOpen, disabled: busy || title !== undefined }}
                            disabled={busy || title !== undefined}
                            onPress={() => setMenuOpen(true)}
                            style={({ pressed }) => [styles.toolbarButton, pressed && styles.pressed]}
                        >
                            <Icon name="more-vert" size={24} color={theme.colors.text} />
                        </Pressable>
                    )}
                </View>
                <ScrollView
                    contentContainerStyle={[styles.content, { paddingBottom: Math.max(bottom, 16) }]}
                    keyboardShouldPersistTaps="handled"
                >
                    {recording ? (
                        <>
                            <RecordingPlayback
                                key={recording.uri}
                                uri={recording.uri}
                                enabled={isFocused && !busy && title === undefined}
                                layout="screen"
                            />
                            {busy && <Text style={styles.message}>{t('recordings.exporting')}</Text>}
                        </>
                    ) : recording === null && (
                        <Text accessibilityRole="alert" style={styles.message}>{t('recordings.playbackFailed')}</Text>
                    )}
                </ScrollView>
            </View>
            {recording && menuOpen && (
                <View pointerEvents="box-none" style={StyleSheet.absoluteFill}>
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={t('common.cancel')}
                        onPress={() => setMenuOpen(false)}
                        style={StyleSheet.absoluteFill}
                    />
                    <View style={[styles.menu, { top: top + toolbarHeight }]}>
                        {menuItem(t('recordings.rename'), () => setTitle(recording.title))}
                        {recording.uri.startsWith('file:') && menuItem(t('recordings.export'), () => exportFile(recording))}
                        {menuItem(t('common.delete'), () => confirmDelete(recording), true)}
                    </View>
                </View>
            )}
            {recording && title !== undefined && (
                <SettingsSheet visible title={t('recordings.rename')} onClose={closeRename}>
                    <SettingsFieldInput label={t('recordings.rename')} value={title} onChangeText={setTitle} />
                    <SettingsPrimaryButton label={t('common.save')} onPress={() => rename(recording)} />
                    <SettingsRow icon="close" title={t('common.cancel')} onPress={closeRename} last />
                </SettingsSheet>
            )}
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1, backgroundColor: theme.colors.background },
    body: { flex: 1 },
    toolbar: {
        height: toolbarHeight, paddingHorizontal: 4, flexDirection: 'row', alignItems: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border,
    },
    toolbarButton: { width: 48, height: 48, justifyContent: 'center', alignItems: 'center', borderRadius: 24 },
    heading: { flex: 1, paddingLeft: 4 },
    title: { ...recordingToolbarTitle, color: theme.colors.text },
    date: { fontSize: 11, color: theme.colors.textSecondary },
    content: { flexGrow: 1 },
    menu: {
        position: 'absolute', right: 10, minWidth: 132, borderRadius: 12, paddingVertical: 4,
        backgroundColor: theme.colors.surface, elevation: 8, zIndex: 1,
    },
    menuItem: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 16 },
    menuLabel: { fontSize: 15, color: theme.colors.text },
    destructive: { color: theme.colors.dangerText },
    pressed: { backgroundColor: theme.colors.bgPressed },
    message: { color: theme.colors.textSecondary, textAlign: 'center', padding: theme.spacing.md },
});
