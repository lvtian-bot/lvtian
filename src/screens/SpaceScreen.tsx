import React, { useRef } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useNavigation, useScrollToTop } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { TabHomeTitle } from '../components/TabHomeTitle';
import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { SettingsGroup, SettingsRow } from '../components/settings';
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

export function SpaceScreen() {
    const { t } = useTranslation();
    const colors = useAppColors();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const listStyle = useTabFeedListStyle();
    const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
    useScrollToTop(scroll);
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
                            onPress={() => navigation.navigate('ServerFileList', { folder: 'workspace' })} />
                        <SettingsRow title={t('browser.cloudFiles')} icon="cloud-outline"
                            onPress={() => navigation.navigate('CloudFileList')} />
                        <SettingsRow title={t('space.permanentNotes')} icon="notebook-outline" last
                            onPress={() => navigation.navigate('ServerFileList', {
                                folder: 'permanentNotes', initialPath: '~/nascence/8-永久笔记',
                            })} />
                    </SettingsGroup>
                    <SettingsGroup>
                        {documents.map(({ label, icon, file }, index) => (
                            <SettingsRow key={file} title={t(`space.${label}`)} icon={icon}
                                last={index === documents.length - 1} onPress={() => navigation.navigate('Preview', {
                                    source: 'server', filePath: file, title: file, workspace: true,
                                })} />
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
