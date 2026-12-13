import React, { useCallback, useRef, useState } from 'react';
import { Alert, ScrollView, StyleSheet, View } from 'react-native';
import { useFocusEffect, useNavigation, useScrollToTop } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { TabHomeTitle } from '../components/TabHomeTitle';
import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { SettingsGroup, SettingsRow } from '../components/settings';
import { serverFileService } from '../services/ServerFileService';
import { useAssistantStore } from '../store/useAssistantStore';
import type { RootStackParamList } from '../types/navigation';
import { useAppColors } from '../utils/appearance';
import { theme } from '../utils/theme';

const documents = [
    { label: 'instructions', icon: 'clipboard-text-outline', file: 'AGENTS.md' },
    { label: 'profile', icon: 'account-outline', file: 'USER.md' },
    { label: 'memory', icon: 'brain', file: 'MEMORY.md' },
    { label: 'identity', icon: 'card-account-details-outline', file: 'IDENTITY.md' },
    { label: 'persona', icon: 'robot-outline', file: 'SOUL.md' },
] as const;

type WorkspaceFile = typeof documents[number]['file'];

export function SpaceScreen() {
    const { t } = useTranslation();
    const colors = useAppColors();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const listStyle = useTabFeedListStyle();
    const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
    useScrollToTop(scroll);
    const [busy, setBusy] = useState<WorkspaceFile | 'workspace'>();
    const request = useRef(0);
    useFocusEffect(useCallback(() => {
        setBusy(undefined);
        return () => { request.current++; };
    }, []));

    const openWorkspace = async (file?: WorkspaceFile) => {
        const target = file ?? 'workspace';
        if (busy === target) return;
        const id = ++request.current;
        const { serverUrl, serverToken, credentialsStatus } = useAssistantStore.getState();
        if (!serverUrl || credentialsStatus !== 'ready') {
            setBusy(undefined);
            Alert.alert(t('assistant.notConnectedTitle'));
            return;
        }
        const current = () => {
            const state = useAssistantStore.getState();
            return id === request.current && state.credentialsStatus === 'ready'
                && state.serverUrl === serverUrl && state.serverToken === serverToken;
        };
        setBusy(target);
        try {
            const path = await serverFileService.getWorkspacePath(file);
            if (!current()) return;
            if (file) navigation.navigate('Preview', { source: 'server', filePath: path, title: file });
            else navigation.navigate('ServerFileList', { initialPath: path, folder: 'workspace' });
        } catch (error) {
            if (!current()) return;
            const code = (error as { code?: string } | null)?.code;
            Alert.alert(t('browser.loadingFailedTitle'), t(`browser.error.${code ?? 'default'}`, {
                defaultValue: t('browser.error.default'),
            }));
        } finally {
            if (id === request.current) setBusy(undefined);
        }
    };

    return (
        <View style={feedCardStyles(colors).page}>
            <ScrollView ref={scroll} contentContainerStyle={listStyle} automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never">
                <TabHomeTitle label={t('tabs.space')} />
                <View style={styles.groups}>
                    <SettingsGroup>
                        <SettingsRow title={t('tabs.moments')} icon="text-box-outline" last
                            onPress={() => navigation.navigate('Moments')} />
                    </SettingsGroup>
                    <SettingsGroup>
                        <SettingsRow title={t('tabs.files')} icon="folder-outline"
                            onPress={() => navigation.navigate('ServerFileList')} />
                        <SettingsRow title={t('space.workspace')} icon="folder-open-outline"
                            busy={busy === 'workspace'} onPress={() => openWorkspace()} />
                        <SettingsRow title={t('browser.cloudFiles')} icon="cloud-outline"
                            onPress={() => navigation.navigate('CloudFileList')} />
                        <SettingsRow title={t('space.permanentNotes')} icon="notebook-outline" last
                            onPress={() => navigation.navigate('ServerFileList', {
                                folder: 'permanentNotes', initialPath: '~/nascence/8-永久笔记',
                            })} />
                    </SettingsGroup>
                    <SettingsGroup>
                        {documents.map(({ label, icon, file }, index) => (
                            <SettingsRow key={file} title={t(`space.${label}`)} icon={icon} busy={busy === file}
                                last={index === documents.length - 1} onPress={() => openWorkspace(file)} />
                        ))}
                    </SettingsGroup>
                </View>
            </ScrollView>
            <HomeStatusBarShade fadeHeight={tabFeedTopSpacing} />
        </View>
    );
}

const styles = StyleSheet.create({
    groups: { gap: theme.spacing.s },
});
