import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useTranslation } from 'react-i18next';
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { usePageRefresh } from '../hooks/usePageRefresh';
import { usePageFeedback, useRefreshTitle } from '../components/TabRefreshIndicator';
import { pageCardStyles } from '../components/pageCardStyles';
import { auxFontSizes } from '../utils/fontSize';
import { useAssistantStore } from '../store/useAssistantStore';
import {
    heartbeatMinutes,
    fetchModelSelection, fetchPermissionMode, updateModelSelection, updatePermissionMode, type PermissionMode,
} from '../services/agentRemoteSettings';
import { modelDisplayCache, permissionDisplayCache } from '../services/agentSettingsDisplayCache';
import { displayCacheIdentity } from '../services/serverDisplayCache';
import { groupModels } from '../utils/modelCatalog';
import type { AgentModelOption, ModelSelectionSnapshot } from '../types/assistantProtocol';
import { RootStackParamList } from '../types/navigation';
import { useAgentRemoteSetting } from '../hooks/useAgentRemoteSetting';
import {
    SettingsChoice,
    SettingsFieldInput,
    SettingsPrimaryButton,
    SettingsGroup,
    SettingsGroupLabel,
    SettingsRow,
    SettingsSheet,
    SettingsToast,
    useSettingsToast,
} from '../components/settings';
import { AccountUsageGroups } from '../components/settings/AccountUsageGroups';
import { accountUsageIdentity, useAccountUsageStore } from '../store/useAccountUsageStore';

type NavigationProp = NativeStackNavigationProp<RootStackParamList>;

const PERMISSION_MODES: PermissionMode[] = ['workspace-write', 'danger-full-access'];

interface HeartbeatProps {
    connection?: { serverUrl: string; keyFingerprint: string };
    minutes?: number;
    onSave: (minutes: number) => void;
}

function HeartbeatSetting({ connection, minutes, onSave }: HeartbeatProps) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState<string>();
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);
    const title = t('settings.heartbeatMinutes');
    const valid = /^\d+$/.test(draft ?? '') && Number.isSafeInteger(Number(draft));
    const save = async () => {
        if (!connection || saving || !valid) return;
        setSaving(true);
        try {
            onSave(await heartbeatMinutes(connection.serverUrl, connection.keyFingerprint, Number(draft)));
            setDraft(undefined);
        } catch { setFailed(true); }
        finally { setSaving(false); }
    };
    return <>
        <SettingsRow last icon="heart-pulse" title={title} value={minutes?.toString()}
            onPress={minutes === undefined || !connection ? undefined : () => {
                setFailed(false);
                setDraft(String(minutes));
            }} />
        {draft !== undefined && <SettingsSheet visible title={title} dismissable={!saving} onClose={() => setDraft(undefined)}
            footer={<SettingsPrimaryButton label={t('common.save')} loading={saving} disabled={!valid} onPress={save} />}>
            <SettingsFieldInput numeric autoFocus editable={!saving} label={title} value={draft}
                onChangeText={text => { setDraft(text); setFailed(false); }}
                hint={failed ? t('assistant.saveFailed') : t('settings.heartbeatHint')} />
        </SettingsSheet>}
    </>;
}

export const AgentConfigScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { toast, showToast } = useSettingsToast();
    const navigation = useNavigation<NavigationProp>();
    const {
        serverUrl,
        deviceKeyFingerprint,
        connectionState,
        setPermissionMode,
    } = useAssistantStore();

    const isConnected = connectionState === 'connected' && Boolean(serverUrl && deviceKeyFingerprint);

    const {
        serverIdentity: usageIdentity,
        snapshot: usageSnapshot,
        refreshing: usageRefreshing,
        errorCode: usageErrorCode,
        loadCached: loadCachedUsage,
        refresh: refreshUsage,
    } = useAccountUsageStore();
    const expectedUsageIdentity = serverUrl && deviceKeyFingerprint ? accountUsageIdentity({ serverUrl, keyFingerprint: deviceKeyFingerprint }) : '';
    const usageMatches = Boolean(expectedUsageIdentity && usageIdentity === expectedUsageIdentity);
    const usageLoading = isConnected && usageMatches && usageRefreshing !== null;
    const usageManualRefreshing = usageLoading && usageRefreshing === 'manual';

    const credentialsConnection = useMemo(
        () => serverUrl && deviceKeyFingerprint ? { serverUrl, keyFingerprint: deviceKeyFingerprint } : undefined,
        [serverUrl, deviceKeyFingerprint],
    );
    const onCredentialsSaved = useCallback(() => {
        if (!credentialsConnection) return;
        const current = useAssistantStore.getState();
        if (current.serverUrl !== credentialsConnection.serverUrl || current.deviceKeyFingerprint !== credentialsConnection.keyFingerprint) return;
        useAccountUsageStore.getState().invalidate();
        refreshUsage(credentialsConnection, { forceRefresh: true, scope: 'all' }).catch(() => undefined);
    }, [credentialsConnection, refreshUsage]);

    useFocusEffect(useCallback(() => {
        loadCachedUsage(expectedUsageIdentity);
    }, [expectedUsageIdentity, loadCachedUsage]));

    const permissionLabel = (mode: PermissionMode): string =>
        mode === 'danger-full-access'
            ? t('assistant.permissionDanger', { defaultValue: '完全权限模式' })
            : t('assistant.permissionWorkspace', { defaultValue: '安全工作区模式' });

    const modelLabel = (selection: AgentModelOption): string => {
        if (selection.name) return selection.name;
        // 旧服务和旧缓存只有模型 ID。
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
        fetchRemote: fetchPermissionMode,
        applyRemote: updatePermissionMode,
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
    }, false);

    const selectionLabel = (selection: ModelSelectionSnapshot) => modelLabel(
        selection.options?.find(option => option.provider === selection.provider && option.model === selection.model)
            ?? selection,
    );

    const reasoningLabel = (selection: ModelSelectionSnapshot) =>
        selection.reasoning?.options.find(option => option.id === selection.reasoning?.selected)?.name
            ?? t('assistant.reasoningDefault');

    const modelSetting = useAgentRemoteSetting<ModelSelectionSnapshot>({
        cache: modelDisplayCache,
        writeLocal: ({ provider, model }) => useAssistantStore.getState().setAgentModelSelection({ provider, model }),
        fetchRemote: async (url, token) => {
            const data = await fetchModelSelection(url, token);
            if (!data?.failedProviders?.length) return data;
            // 仅沿用读取出错的提供商。正常返回空目录时清除旧选项。
            const cached = await modelDisplayCache.read(displayCacheIdentity(url, token));
            const failed = new Set(data.failedProviders);
            const retained = cached?.options?.filter(option => failed.has(option.provider)) ?? [];
            return { ...data, options: [...(data.options ?? []), ...retained] };
        },
        applyRemote: async (url, token, selection) => {
            const { provider, model, reasoning } = selection;
            const result = reasoning
                ? await updateModelSelection(url, token, provider, model, reasoning.selected)
                : await updateModelSelection(url, token, provider, model);
            return { ...result, confirmedValue: { ...selection, reasoning: result.reasoning } };
        },
        isSameValue: (actual, target) => actual.provider === target.provider && actual.model === target.model
            && (!target.reasoning || actual.reasoning?.selected === target.reasoning.selected),
        allowWhileTaskRunning: true,
        showSuccess: showToast,
        texts: {
            valueLabel: (actual, target) => target.reasoning && actual.reasoning && actual.model === target.model
                && actual.provider === target.provider ? reasoningLabel(actual) : selectionLabel(actual),
            noticeTitle: t('common.notice'),
            successTitle: t('settings.success', { defaultValue: '成功' }),
            unconfiguredNotice: t('assistant.remoteUnconfigured', {
                defaultValue: '请先配置并连接服务，再调整服务端设置',
            }),
            taskRunning: t('assistant.remoteTaskRunning', {
                defaultValue: '当前有正在执行的任务，请先停止任务后再切换设置',
            }),
            applySuccess: target => target.reasoning ? t('assistant.reasoningApplySuccess') : t('assistant.modelApplySuccess'),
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
    }, false);

    const [heartbeat, setHeartbeat] = useState<{ identity: string; minutes: number }>();
    const heartbeatRevision = useRef(0);
    const [heartbeatFailed, setHeartbeatFailed] = useState(false);
    const page = usePageRefresh(expectedUsageIdentity, async (signal, trigger) => {
        const revision = heartbeatRevision.current;
        const [model, permission, minutes] = await Promise.all([
            modelSetting.refresh(), permissionSetting.refresh(),
            heartbeatMinutes(serverUrl, deviceKeyFingerprint).catch(() => undefined),
            refreshUsage({ serverUrl, keyFingerprint: deviceKeyFingerprint }, { forceRefresh: trigger === 'manual', scope: 'all' }),
        ]);
        if (signal.aborted) return false;
        if (revision === heartbeatRevision.current) {
            setHeartbeatFailed(minutes === undefined);
            if (minutes !== undefined) setHeartbeat({ identity: expectedUsageIdentity, minutes });
        }
        return model && permission && minutes !== undefined && !useAccountUsageStore.getState().errorCode;
    }, isConnected);
    const feedback = usePageFeedback({
        busy: page.busy || usageLoading, manual: usageManualRefreshing,
        hasData: !!((usageMatches && usageSnapshot) || modelSetting.value || permissionSetting.value
            || heartbeat?.identity === expectedUsageIdentity),
        offline: !!expectedUsageIdentity && (page.offline || !isConnected),
        failed: isConnected && (heartbeatFailed || permissionSetting.readState === 'error' || modelSetting.readState === 'error'
            || !!modelSetting.value?.failedProviders?.length || (usageMatches && !!usageErrorCode)),
        onRefresh: () => page.refresh(),
    });
    useRefreshTitle(navigation, feedback.indicator);
    const retry = feedback.retry;
    const headerRight = useCallback(() => (
        <TouchableOpacity accessibilityRole="button" accessibilityLabel={t('accountUsage.refresh')}
            disabled={!isConnected || usageLoading || page.busy} onPress={retry} hitSlop={8} style={styles.headerButton}>
            <MaterialCommunityIcons name="refresh" size={22} color={isConnected ? colors.text : colors.textTertiary} />
        </TouchableOpacity>
    ), [t, isConnected, usageLoading, page.busy, retry, styles, colors]);
    useLayoutEffect(() => { navigation.setOptions({ headerRight }); }, [navigation, headerRight]);

    const [activePicker, setActivePicker] = useState<'permission' | 'model' | 'reasoning' | null>(null);

    const openPicker = (picker: 'permission' | 'model') => {
        if (!serverUrl || !deviceKeyFingerprint) {
            // 未配置服务：借 switchTo 的统一凭据检查给出提示，不打开弹层
            permissionSetting.switchTo('workspace-write');
            return;
        }
        // 打开弹层前重查服务端：选中标记立即对齐实际生效值，上次核对失败时此处即为重试入口
        (picker === 'permission' ? permissionSetting : modelSetting).refresh();
        setActivePicker(picker);
    };

    const modelGroups = useMemo(() => groupModels(modelSetting.value?.options ?? []), [modelSetting.value]);
    const loadingModels = modelSetting.readState === 'loading';
    const catalogFailed = modelSetting.readState === 'error' || Boolean(modelSetting.value?.failedProviders?.length);
    const modelValueText = modelSetting.value
        ? selectionLabel(modelSetting.value)
        : loadingModels
            ? t('assistant.remoteValuePending', { defaultValue: '读取中…' })
            : '—';

    const current = modelSetting.value;
    const reasoning = current?.reasoning;
    const effortFailed = reasoning === null || modelSetting.readState === 'error';
    const content = feedback.emptyError ?? (
        <ScrollView style={styles.container} contentContainerStyle={styles.content}>
            <View style={styles.section}>
                <SettingsGroupLabel plain>{t('settings.agentExecGroup')}</SettingsGroupLabel>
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
                        title={t('assistant.modelTitle')}
                        value={modelValueText}
                        busy={modelSetting.switching}
                        onPress={() => openPicker('model')}
                    />
                    {current && reasoning !== undefined && (
                        <SettingsRow
                            icon="brain"
                            title={t('assistant.reasoningTitle')}
                            value={effortFailed ? t('assistant.modelReadFailed') : reasoningLabel(current)}
                            onPress={modelSetting.switching ? undefined : () => {
                                if (effortFailed) modelSetting.refresh();
                                else setActivePicker('reasoning');
                            }}
                        />
                    )}
                    <HeartbeatSetting key={expectedUsageIdentity} connection={isConnected ? credentialsConnection : undefined}
                        minutes={heartbeat?.identity === expectedUsageIdentity ? heartbeat.minutes : undefined}
                        onSave={minutes => {
                            heartbeatRevision.current++;
                            setHeartbeatFailed(false);
                            setHeartbeat({ identity: expectedUsageIdentity, minutes });
                        }} />
                </SettingsGroup>
            </View>

            <AccountUsageGroups
                key={expectedUsageIdentity}
                connection={credentialsConnection}
                onCredentialsSaved={onCredentialsSaved}
                snapshot={usageMatches ? usageSnapshot : null}
                loading={usageLoading}
                errorCode={usageMatches ? usageErrorCode : null}
                onRetry={isConnected ? retry : undefined}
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
                title={t('assistant.modelTitle')}
                closeLabel={t('common.close')}
                maxHeight="80%"
                onClose={() => setActivePicker(null)}
            >
                <View>
                    {Array.from(modelGroups, ([provider, options], index) => (
                        <View key={provider} style={index > 0 && styles.modelGroup}>
                            <Text style={styles.providerName}>
                                {provider === 'openai-codex' ? t('assistant.providerChatGPT')
                                    : provider === 'deepseek-official' ? t('assistant.providerDeepSeek')
                                        : options[0].providerName ?? provider}
                            </Text>
                            {options.map(option => (
                                <SettingsChoice
                                    key={option.model}
                                    indicator="check"
                                    title={modelLabel(option)}
                                    selected={modelSetting.value?.provider === provider && modelSetting.value.model === option.model}
                                    onPress={() => {
                                        setActivePicker(null);
                                        modelSetting.switchTo({
                                            provider, model: option.model, options: current?.options,
                                            failedProviders: current?.failedProviders,
                                        });
                                    }}
                                />
                            ))}
                        </View>
                    ))}
                    {(modelGroups.size === 0 || catalogFailed) && (
                        <TouchableOpacity
                            style={styles.loadingButton}
                            onPress={modelSetting.refresh}
                            disabled={loadingModels}
                            activeOpacity={0.7}
                        >
                            <Text style={styles.loadingText}>
                                {loadingModels ? t('assistant.remoteValuePending')
                                    : catalogFailed ? t('assistant.modelReadFailed') : t('assistant.modelEmpty')}
                            </Text>
                            {loadingModels && <ActivityIndicator size="small" color={colors.textSecondary} />}
                        </TouchableOpacity>
                    )}
                </View>
            </SettingsSheet>
            {current && reasoning && (
                <SettingsSheet
                    visible={activePicker === 'reasoning'}
                    title={t('assistant.reasoningTitle')}
                    closeLabel={t('common.close')}
                    maxHeight="80%"
                    onClose={() => setActivePicker(null)}
                >
                    <View style={styles.choices}>
                        {[{ id: null, name: t('assistant.reasoningDefault') }, ...reasoning.options].map(option => (
                            <SettingsChoice
                                key={JSON.stringify(option.id)}
                                indicator="check"
                                title={option.name}
                                selected={reasoning.selected === option.id}
                                onPress={() => {
                                    setActivePicker(null);
                                    modelSetting.switchTo({ ...current, reasoning: { ...reasoning, selected: option.id } });
                                }}
                            />
                        ))}
                    </View>
                </SettingsSheet>
            )}
        </ScrollView>
    );

    return (
        <>
            {content}
            <SettingsToast message={toast} />
        </>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.background,
    },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 20, gap: 20 },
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
    modelGroup: {
        marginTop: 6,
        paddingTop: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: colors.divider,
    },
    providerName: {
        fontSize: auxFontSizes.secondary,
        fontWeight: '600',
        color: colors.textSecondary,
        marginHorizontal: 12,
        marginBottom: 4,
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
        color: colors.textSecondary,
    },
}));
