import React, { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useTranslation } from 'react-i18next';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { pageCardStyles } from '../components/pageCardStyles';
import { theme } from '../utils/theme';
import { auxFontSizes } from '../utils/fontSize';
import { useAssistantStore } from '../store/useAssistantStore';
import { AssistantClient } from '../services/AssistantClient';
import { modelDisplayCache, permissionDisplayCache } from '../services/agentSettingsDisplayCache';
import { type AgentModelOption } from '../types/assistantProtocol';
import { RootStackParamList } from '../types/navigation';
import { useAgentRemoteSetting } from '../hooks/useAgentRemoteSetting';
import {
    SettingsChoice,
    SettingsGroup,
    SettingsGroupLabel,
    SettingsRow,
    SettingsSheet,
} from '../components/settings';
import { AccountUsageGroups } from '../components/settings/AccountUsageGroups';
import { accountUsageIdentity, useAccountUsageStore } from '../store/useAccountUsageStore';

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;
type PermissionMode = 'workspace-write' | 'danger-full-access';
type ModelSelection = { provider: string; model: string };

const PERMISSION_MODES: PermissionMode[] = ['workspace-write', 'danger-full-access'];

export const AgentConfigScreen = () => {
    const { t } = useTranslation();
    const navigation = useNavigation<NavigationProp>();
    const {
        serverUrl,
        serverToken,
        connectionState,
        setPermissionMode,
        agentModelOptions,
    } = useAssistantStore();

    const isConnected = connectionState === 'connected' && Boolean(serverUrl && serverToken);

    const {
        serverIdentity: usageIdentity,
        snapshot: usageSnapshot,
        snapshotFromCache: usageFromCache,
        refreshing: usageRefreshing,
        errorCode: usageErrorCode,
        loadCached: loadCachedUsage,
        refresh: refreshUsage,
    } = useAccountUsageStore();
    const expectedUsageIdentity = serverUrl && serverToken ? accountUsageIdentity({ serverUrl, serverToken }) : '';
    const usageMatches = Boolean(expectedUsageIdentity && usageIdentity === expectedUsageIdentity);
    const usageLoading = isConnected && usageMatches && usageRefreshing !== null;
    const usageManualRefreshing = usageLoading && usageRefreshing === 'manual';

    const credentialsConnection = useMemo(
        () => serverUrl && serverToken ? { serverUrl, serverToken } : undefined,
        [serverUrl, serverToken],
    );
    const onCredentialsSaved = useCallback(() => {
        if (!credentialsConnection) return;
        const current = useAssistantStore.getState();
        if (current.serverUrl !== credentialsConnection.serverUrl || current.serverToken !== credentialsConnection.serverToken) return;
        useAccountUsageStore.getState().invalidate();
        refreshUsage(credentialsConnection, { forceRefresh: true, scope: 'all' }).catch(() => undefined);
    }, [credentialsConnection, refreshUsage]);

    const handleUsageRefresh = useCallback(() => {
        if (!isConnected) return;
        refreshUsage({ serverUrl, serverToken }, { forceRefresh: true, scope: 'all' }).catch(() => undefined);
    }, [isConnected, refreshUsage, serverToken, serverUrl]);

    const headerRight = useCallback(() => (
                <TouchableOpacity
                    accessibilityRole="button"
                    accessibilityLabel={t('accountUsage.refresh')}
                    disabled={!isConnected || usageLoading}
                    onPress={handleUsageRefresh}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                    style={styles.headerButton}
                    activeOpacity={0.7}
                >
                    {usageManualRefreshing ? (
                        <ActivityIndicator size="small" color={theme.colors.primaryDark} />
                    ) : (
                        <MaterialCommunityIcons
                            name="refresh"
                            size={22}
                            color={isConnected ? theme.colors.text : theme.colors.textTertiary}
                        />
                    )}
                </TouchableOpacity>
    ), [t, isConnected, usageLoading, usageManualRefreshing, handleUsageRefresh]);

    useLayoutEffect(() => {
        navigation.setOptions({ headerRight });
    }, [navigation, headerRight]);

    useFocusEffect(
        useCallback(() => {
            loadCachedUsage(expectedUsageIdentity);
            if (isConnected) {
                refreshUsage({ serverUrl, serverToken }, { forceRefresh: false, scope: 'all' }).catch(() => undefined);
            }
        }, [expectedUsageIdentity, isConnected, loadCachedUsage, refreshUsage, serverToken, serverUrl]),
    );

    const permissionLabel = (mode: PermissionMode): string =>
        mode === 'danger-full-access'
            ? t('assistant.permissionDanger', { defaultValue: '完全权限模式' })
            : t('assistant.permissionWorkspace', { defaultValue: '安全工作区模式' });

    const modelLabel = (selection: ModelSelection): string => {
        if (selection.provider === 'deepseek-official' && selection.model === 'deepseek-flash') {
            return t('assistant.modelDeepseekFlashName', { defaultValue: 'DeepSeek V4.1-Flash' });
        }
        if (selection.provider === 'openai-codex' && selection.model === 'gpt-6.2-sol') {
            return t('assistant.modelGpt62SolName');
        }
        if (selection.provider === 'openai-codex' && selection.model === 'gpt-6.1-sol') {
            return t('assistant.modelGptSolName');
        }
        return selection.model;
    };

    const permissionSetting = useAgentRemoteSetting<PermissionMode>({
        cache: permissionDisplayCache,
        writeLocal: setPermissionMode,
        fetchRemote: AssistantClient.fetchPermissionMode,
        applyRemote: (url, token, mode) => AssistantClient.updatePermissionMode(url, token, mode),
        isSameValue: (a, b) => a === b,
        confirmBeforeApply: (mode) =>
            mode === 'danger-full-access'
                ? {
                      title: t('assistant.permissionDangerAlertTitle', { defaultValue: '确认切换至完全权限？' }),
                      content: t('assistant.permissionDangerAlertContent', {
                          defaultValue:
                              '切换后助理将拥有当前服务器用户的所有执行权限，并为您即时生成当前对话的心智备忘录以接力新会话。是否继续？',
                      }),
                      confirmText: t('common.confirm', { defaultValue: '确认切换' }),
                      cancelText: t('common.cancel', { defaultValue: '取消' }),
                  }
                : null,
        texts: {
            valueLabel: permissionLabel,
            noticeTitle: t('common.notice'),
            successTitle: t('settings.success', { defaultValue: '成功' }),
            unconfiguredNotice: t('assistant.remoteUnconfigured', {
                defaultValue: '请先配置并连接服务，再调整服务端设置',
            }),
            taskRunning: t('assistant.remoteTaskRunning', {
                defaultValue: '当前有正在执行的任务，请先停止任务后再切换设置',
            }),
            applySuccess: t('assistant.remoteApplySuccess', { defaultValue: '已切换并完成会话交接' }),
            applyFailed: t('assistant.remoteApplyFailed', { defaultValue: '切换失败，请检查服务连接' }),
            applyUnconfirmed: t('assistant.remoteUnconfirmed', {
                defaultValue: '切换请求超时，结果未确认；请稍后重新查看实际生效值',
            }),
            applySettledDifferent: (actual) =>
                t('assistant.remoteSettledDifferent', {
                    defaultValue: '切换请求超时，服务端当前实际生效为「{{label}}」，已按服务端状态刷新',
                    label: actual,
                }),
        },
    });

    const modelSetting = useAgentRemoteSetting<ModelSelection>({
        cache: modelDisplayCache,
        writeLocal: (selection) => useAssistantStore.getState().setAgentModelSelection(selection),
        fetchRemote: async (url, token) => {
            const data = await AssistantClient.fetchModelSelection(url, token);
            const current = useAssistantStore.getState();
            if (!data || current.serverUrl !== url || current.serverToken !== token) return null;
            current.setAgentModelOptions(data.options);
            return { provider: data.provider, model: data.model };
        },
        applyRemote: (url, token, selection) =>
            AssistantClient.updateModelSelection(url, token, selection.provider, selection.model),
        isSameValue: (a, b) => a.provider === b.provider && a.model === b.model,
        allowWhileTaskRunning: true,
        confirmBeforeApply: (selection) => ({
            title: t('assistant.modelSwitchConfirmTitle', { defaultValue: '确认切换模型？' }),
            content: t('assistant.modelSwitchConfirmContent', {
                defaultValue: '确认切换到『{{model}}』？新一轮对话将使用所选模型。',
                model: modelLabel(selection),
            }),
            confirmText: t('common.confirm', { defaultValue: '确认' }),
            cancelText: t('common.cancel', { defaultValue: '取消' }),
        }),
        texts: {
            valueLabel: modelLabel,
            noticeTitle: t('common.notice'),
            successTitle: t('settings.success', { defaultValue: '成功' }),
            unconfiguredNotice: t('assistant.remoteUnconfigured', {
                defaultValue: '请先配置并连接服务，再调整服务端设置',
            }),
            taskRunning: t('assistant.remoteTaskRunning', {
                defaultValue: '当前有正在执行的任务，请先停止任务后再切换设置',
            }),
            applySuccess: t('assistant.modelApplySuccess', { defaultValue: '已切换助理模型' }),
            applyFailed: t('assistant.remoteApplyFailed', { defaultValue: '切换失败，请检查服务连接' }),
            applyUnconfirmed: t('assistant.remoteUnconfirmed', {
                defaultValue: '切换请求超时，结果未确认；请稍后重新查看实际生效值',
            }),
            applySettledDifferent: (actual) =>
                t('assistant.remoteSettledDifferent', {
                    defaultValue: '切换请求超时，服务端当前实际生效为「{{label}}」，已按服务端状态刷新',
                    label: actual,
                }),
        },
    });

    const [activePicker, setActivePicker] = useState<'permission' | 'model' | null>(null);

    const openPicker = (picker: 'permission' | 'model') => {
        if (!serverUrl || !serverToken) {
            // 未配置服务：借 switchTo 的统一凭据检查给出提示，不打开弹层
            permissionSetting.switchTo('workspace-write');
            return;
        }
        // 打开弹层前重查服务端：选中标记立即对齐实际生效值，上次核对失败时此处即为重试入口
        (picker === 'permission' ? permissionSetting : modelSetting).refresh();
        setActivePicker(picker);
    };

    const modelValueText = modelSetting.value
        ? modelLabel(modelSetting.value)
        : isConnected && agentModelOptions.length === 0
            ? t('assistant.remoteValuePending', { defaultValue: '读取中…' })
            : '—';

    return (
        <ScrollView style={styles.container} contentContainerStyle={styles.content}>
            <View style={styles.section}>
                <SettingsGroupLabel plain>{t('settings.agentExecGroup', '助理执行')}</SettingsGroupLabel>
                <SettingsGroup>
                    <SettingsRow
                        icon="shield-check-outline"
                        title={t('assistant.permissionRow', '执行权限')}
                        value={permissionSetting.value ? permissionLabel(permissionSetting.value) : undefined}
                        busy={permissionSetting.switching}
                        onPress={() => openPicker('permission')}
                    />
                    <SettingsRow
                        icon="chip"
                        title={t('assistant.modelTitle', '助理模型')}
                        value={modelValueText}
                        busy={modelSetting.switching}
                        onPress={() => openPicker('model')}
                        last
                    />
                </SettingsGroup>
            </View>

            <AccountUsageGroups
                key={expectedUsageIdentity}
                connection={credentialsConnection}
                onCredentialsSaved={onCredentialsSaved}
                snapshot={usageMatches ? usageSnapshot : null}
                loading={usageLoading}
                pendingRefresh={!isConnected || usageFromCache}
                errorCode={usageMatches ? usageErrorCode : null}
                onRetry={isConnected ? handleUsageRefresh : undefined}
            />

            <SettingsSheet
                visible={activePicker === 'permission'}
                title={t('assistant.permissionRow', '执行权限')}
                onClose={() => setActivePicker(null)}
            >
                <View style={styles.choices}>
                    {PERMISSION_MODES.map((mode) => (
                        <SettingsChoice
                            key={mode}
                            title={permissionLabel(mode)}
                            badge={mode === 'workspace-write' ? t('common.recommended') : undefined}
                            danger={mode === 'danger-full-access'}
                            selected={permissionSetting.value === mode}
                            onPress={() => {
                                setActivePicker(null);
                                permissionSetting.switchTo(mode);
                            }}
                        />
                    ))}
                </View>
            </SettingsSheet>

            <SettingsSheet
                visible={activePicker === 'model'}
                title={t('assistant.modelTitle', '助理模型')}
                onClose={() => setActivePicker(null)}
            >
                <View style={styles.choices}>
                    {agentModelOptions.length === 0 ? (
                        <TouchableOpacity
                            style={styles.loadingButton}
                            onPress={() => modelSetting.refresh()}
                            activeOpacity={0.7}
                        >
                            <Text style={styles.loadingText}>
                                {t('assistant.remoteValuePending', { defaultValue: '读取中…' })}
                            </Text>
                            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                        </TouchableOpacity>
                    ) : (
                        agentModelOptions.map((option: AgentModelOption) => {
                            return (
                                <SettingsChoice
                                    key={`${option.provider}/${option.model}`}
                                    title={modelLabel(option)}
                                    selected={Boolean(
                                        modelSetting.value
                                            && modelSetting.value.provider === option.provider
                                            && modelSetting.value.model === option.model
                                    )}
                                    onPress={() => {
                                        setActivePicker(null);
                                        modelSetting.switchTo({
                                            provider: option.provider,
                                            model: option.model,
                                        });
                                    }}
                                />
                            );
                        })
                    )}
                </View>
            </SettingsSheet>
        </ScrollView>
    );
};

const styles = StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: theme.colors.background,
    },
    content: { ...pageCardStyles.pageInset, paddingVertical: 20, gap: 20 },
    section: { gap: 8 },
    headerButton: {
        width: 34,
        height: 32,
        alignItems: 'center',
        justifyContent: 'center',
    },
    choices: {
        paddingHorizontal: 12,
        paddingBottom: 8,
    },
    loadingButton: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        paddingVertical: 10,
    },
    loadingText: {
        fontSize: auxFontSizes.caption,
        color: theme.colors.textSecondary,
        fontStyle: 'italic',
    },
});
