import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import React, { useState } from 'react';
import { View, Text, StyleSheet, Platform, Pressable, ScrollView, Alert } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useNavigation } from '@react-navigation/native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import * as ImagePicker from 'expo-image-picker';

import { fsService } from '../services/FileSystemService';
import { useSettingsStore } from '../store/useSettingsStore';
import { useAssistantStore } from '../store/useAssistantStore';
import { AssistantAvatar } from '../components/AssistantAvatar';
import { pageCardStyles } from '../components/pageCardStyles';
import { theme } from '../utils/theme';
import { auxFontSizes } from '../utils/fontSize';
import { RootStackParamList } from '../types/navigation';
import { SettingsFieldInput, SettingsGroup, SettingsRow, useSettingsFont } from '../components/settings';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';

type SettingsScreenNavigationProp = NativeStackNavigationProp<RootStackParamList>;

export const MeScreen = () => {
    const font = useSettingsFont();
    const { t } = useTranslation();
    const navigation = useNavigation<SettingsScreenNavigationProp>();

    const { userAvatar, setUserAvatar, assistantDisplayName, setAssistantDisplayName } = useSettingsStore();
    const { serverUrl, connectionState } = useAssistantStore();
    const [draftName, setDraftName] = useState<string | null>(null);
    const defaultName = t('about.appName');
    const name = assistantDisplayName ?? defaultName;

    const isConnected = connectionState === 'connected';

    const pickAvatarAsync = async (): Promise<void> => {
        try {
            const result = await ImagePicker.launchImageLibraryAsync({
                mediaTypes: ['images'],
                allowsEditing: true,
                aspect: [1, 1],
                quality: 0.8,
            });

            if (!result.canceled && result.assets && result.assets.length > 0) {
                const previous = userAvatar;
                const filename = await fsService.persistAvatar(result.assets[0].uri);
                setUserAvatar(filename);
                if (previous && previous !== filename) {
                    await fsService.deleteAvatar(previous);
                }
            }
        } catch (error) {
            Alert.alert(t('me.avatar.pickFailed', '头像选择失败'), String(error));
        }
    };

    const clearAvatarAsync = async (): Promise<void> => {
        try {
            const current = userAvatar;
            setUserAvatar(undefined);
            await fsService.deleteAvatar(current);
        } catch (error) {
            Alert.alert(t('me.avatar.clearFailed', '清除头像失败'), String(error));
        }
    };

    const handleAvatarPress = async () => {
        if (userAvatar) {
            Alert.alert(
                t('me.avatar.title', '绿天助理形象'),
                undefined,
                [
                    { text: t('common.cancel'), style: 'cancel' },
                    { text: t('me.avatar.change', '从相册更换'), onPress: () => { pickAvatarAsync(); } },
                    { text: t('me.avatar.clear', '恢复默认形象'), style: 'destructive', onPress: () => { clearAvatarAsync(); } },
                ]
            );
        } else {
            await pickAvatarAsync();
        }
    };

    const statusText = isConnected
        ? `${t('settings.assistantConnected', '已连接')}${serverUrl ? ` · ${serverUrl}` : ''}`
        : connectionState === 'connecting' || connectionState === 'reconnecting'
        ? t('settings.assistantConnecting', '连接中...')
        : serverUrl
        ? `${t('settings.assistantDisconnected', '未连接')} · ${serverUrl}`
        : t('settings.serverSubtitle', '未配置 · 点击连接服务端');

    return (
        <View style={styles.container}>
            <ScrollView
                style={styles.scroll}
                contentContainerStyle={styles.contentContainer}
                showsVerticalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
            >
                {/* 顶部：AI 助理专属形象卡片 */}
                <SafeAreaView edges={['top']} style={styles.safeArea}>
                    <View style={styles.userProfileCard} testID="me-profile-card">
                        <Pressable
                            onPress={handleAvatarPress}
                            style={({ pressed }) => [
                                styles.avatarPressable,
                                pressed && { opacity: 0.8 },
                            ]}
                        >
                            <View style={styles.avatarContainer}>
                                <View style={styles.avatar}>
                                    <AssistantAvatar filename={userAvatar} style={styles.avatarImage} />
                                </View>
                            </View>
                        </Pressable>

                        <View style={styles.userInfo}>
                            <Pressable
                                style={({ pressed }) => [styles.profileRow, pressed && styles.userInfoPressed]}
                                accessibilityRole="button"
                                accessibilityLabel={name}
                                accessibilityHint={t('common.rename')}
                                onPress={() => setDraftName(assistantDisplayName ?? '')}
                                testID="me-assistant-name"
                            >
                                <Text style={[styles.userName, { fontSize: font.chatHeading2 }]} numberOfLines={1}>{name}</Text>
                                <MaterialCommunityIcons name="pencil-outline" size={16} color={theme.colors.textSecondary} />
                            </Pressable>
                            <Pressable
                                style={({ pressed }) => [styles.profileRow, pressed && styles.userInfoPressed]}
                                accessibilityRole="button"
                                accessibilityLabel={t('settings.serverConfig')}
                                accessibilityValue={{ text: statusText }}
                                onPress={() => navigation.navigate('ConnectionSettings')}
                                testID="me-connection-settings"
                            >
                                <View style={styles.statusRow}>
                                    <View style={[styles.statusDot, isConnected && styles.connectedDot]} />
                                    <Text style={styles.userSyncStatus} numberOfLines={1}>
                                        {statusText}
                                    </Text>
                                </View>
                                <MaterialCommunityIcons name="chevron-right" size={20} color={theme.colors.chevron} />
                            </Pressable>
                        </View>
                    </View>
                </SafeAreaView>

                {/* 卡片一：智能体与文件 */}
                <View style={styles.cardWrapper}>
                    <SettingsGroup>
                        <SettingsRow
                            title={t('settings.agentConfig', 'AI 智能体')}
                            icon="robot-outline"
                            onPress={() => navigation.navigate('AgentConfig')}
                        />
                        <SettingsRow
                            title={t('connectors.title')}
                            icon="connection"
                            onPress={() => navigation.navigate('Connectors')}
                        />
                        <SettingsRow
                            title={t('tabs.files', '系统文件')}
                            icon="folder-outline"
                            onPress={() => navigation.navigate('ServerFileList')}
                            last
                        />
                    </SettingsGroup>
                </View>

                {/* 卡片二：云端、闪念与录音 */}
                <View style={styles.cardWrapper}>
                    <SettingsGroup>
                        <SettingsRow
                            title={t('browser.cloudFiles', '云盘文件')}
                            icon="cloud-outline"
                            onPress={() => navigation.navigate('CloudFileList')}
                        />
                        <SettingsRow
                            title={t('settings.flashNoteConfig', '闪念设置')}
                            icon="lightning-bolt-outline"
                            onPress={() => navigation.navigate('FlashNoteConfig')}
                            last={Platform.OS !== 'android'}
                        />
                        {Platform.OS === 'android' && (
                            <SettingsRow
                                title={t('recordings.filesTitle')}
                                icon="microphone-outline"
                                onPress={() => navigation.navigate('Recordings')}
                                last
                            />
                        )}
                    </SettingsGroup>
                </View>

                {/* 卡片三：设置与关于 */}
                <View style={styles.cardWrapper}>
                    <SettingsGroup>
                        <SettingsRow
                            title={t('settings.appSettings', 'App 设置')}
                            icon="tune"
                            onPress={() => navigation.navigate('AppSettings')}
                        />
                        <SettingsRow
                            title={t('about.title', '关于')}
                            icon="information-outline"
                            onPress={() => navigation.navigate('About')}
                            last
                        />
                    </SettingsGroup>
                </View>
            </ScrollView>
            <HomeStatusBarShade />
            {draftName !== null && (
                <SettingsEditSheet
                    title={t('common.rename')}
                    onClose={() => setDraftName(null)}
                    onConfirm={() => {
                        setAssistantDisplayName(draftName);
                        setDraftName(null);
                    }}
                    confirmLabel={t('common.save')}
                >
                    <SettingsFieldInput label={t('common.enterNewName')} placeholder={defaultName}
                        autoFocus maxLength={20} value={draftName} onChangeText={setDraftName} />
                </SettingsEditSheet>
            )}
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    scroll: {
        flex: 1,
    },
    contentContainer: {
        paddingTop: 0,
        paddingBottom: theme.spacing.xl,
    },
    safeArea: {
        backgroundColor: theme.colors.background,
    },
    userProfileCard: {
        backgroundColor: theme.colors.background,
        paddingHorizontal: theme.spacing.m,
        paddingTop: theme.spacing.l,
        paddingBottom: theme.spacing.m,
        flexDirection: 'row',
        alignItems: 'center',
    },
    avatarPressable: {
        borderRadius: 12,
    },
    avatarContainer: {
        marginRight: theme.spacing.m,
    },
    avatar: {
        width: 64,
        height: 64,
        borderRadius: 12,
        backgroundColor: theme.colors.surface,
        justifyContent: 'center',
        alignItems: 'center',
        shadowColor: '#000',
        shadowOpacity: 0.08,
        shadowOffset: { width: 0, height: 2 },
        shadowRadius: 4,
        elevation: 2,
        overflow: 'hidden',
    },
    avatarImage: {
        width: '100%',
        height: '100%',
        borderRadius: 12,
    },
    userInfo: {
        flex: 1,
    },
    profileRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: theme.spacing.s,
        minHeight: 44,
        paddingHorizontal: 8,
        borderRadius: 8,
    },
    userInfoPressed: {
        backgroundColor: theme.colors.inputBg,
    },
    userName: {
        flexShrink: 1,
        fontWeight: '700',
        color: theme.colors.text,
    },
    statusRow: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
    },
    statusDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.textTertiary,
        marginRight: 6,
    },
    connectedDot: {
        backgroundColor: theme.colors.success,
    },
    userSyncStatus: {
        fontSize: auxFontSizes.secondary,
        color: theme.colors.textSecondary,
        flexShrink: 1,
    },
    cardWrapper: {
        ...pageCardStyles.pageInset,
        marginBottom: theme.spacing.s,
    },
});
