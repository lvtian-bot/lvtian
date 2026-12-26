import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState } from 'react';
import { Alert, Platform, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import * as Clipboard from 'expo-clipboard';
import {
    SettingsFieldInput,
    SettingsGroup,
    SettingsGroupLabel,
    SettingsPrimaryButton,
    SettingsRow,
    SettingsSheet,
    SettingsToast,
    useSettingsFont,
    useSettingsToast,
} from '../components/settings';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';
import { AssistantClient } from '../services/AssistantClient';
import { ConnectionConfigError } from '../services/connectionConfig';
import { formatShortFingerprint } from '../services/deviceKeyCrypto';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { validateAssistantServerUrl } from '../utils/assistantEndpointPolicy';
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { auxFontSizes } from '../utils/fontSize';
import { pageCardStyles } from '../components/pageCardStyles';

export function ConnectionSettingsScreen() {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const { t } = useTranslation();
    const { toast, showToast } = useSettingsToast();
    const {
        serverUrl,
        devicePublicKey,
        deviceKeyFingerprint,
        credentialsStatus,
        credentialsError,
        loadSavedCredentials,
        setServerUrl,
        regenerateDeviceKey,
    } = useAssistantStore();
    const displayName = useSettingsStore(state => state.assistantDisplayName);
    const setDisplayName = useSettingsStore(state => state.setAssistantDisplayName);
    const [draftName, setDraftName] = useState<string | null>(null);
    const [edit, setEdit] = useState<{ value: string }>();
    const [showPublicKeySheet, setShowPublicKeySheet] = useState(false);
    const [regeneratingKey, setRegeneratingKey] = useState(false);
    const [verifying, setVerifying] = useState(false);
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState('');
    const [error, setError] = useState('');

    const blocked = saving || !!verifying || regeneratingKey;
    const defaultName = t('about.appName');

    const openServerUrlEdit = () => {
        if (blocked || credentialsStatus === 'loading') return;
        setSaveError('');
        setEdit({ value: serverUrl });
    };

    const confirmEdit = async () => {
        if (!edit || blocked) return;
        setSaving(true);
        setSaveError('');

        try {
            const trimmedUrl = edit.value.trim();
            let url = '';
            if (trimmedUrl) {
                const validated = validateAssistantServerUrl(trimmedUrl, {
                    allowDefaultScheme: true,
                    allowPrivateHttp: true,
                });
                if (!validated.ok) {
                    setSaveError(t(validated.reason === 'insecure_public_url'
                        ? 'assistant.publicHttpsRequired'
                        : 'assistant.invalidServerUrl'));
                    return;
                }
                url = validated.normalizedUrl;
            }
            if (url !== serverUrl || credentialsStatus === 'error') {
                await setServerUrl(url);
                void AssistantClient.getInstance().connect(true);
            }
            setError('');
            setEdit(undefined);
        } catch (err) {
            const key = err instanceof ConnectionConfigError ? connectionErrorKey(err.code)
                : 'settings.failure';
            setSaveError(t(key));
        } finally {
            setSaving(false);
        }
    };

    const copyPublicKey = async () => {
        if (!devicePublicKey.trim()) {
            setError(t('assistant.keyRequired'));
            return;
        }
        try {
            await Clipboard.setStringAsync(devicePublicKey);
            showToast(t('assistant.publicKeyCopied'));
        } catch {
            showToast(t('assistant.clipboardFail'));
        }
    };

    const executeRegenerateKey = async () => {
        if (blocked || credentialsStatus === 'loading') return;
        setRegeneratingKey(true);
        setError('');
        try {
            await regenerateDeviceKey();
            if (useAssistantStore.getState().serverUrl) {
                void AssistantClient.getInstance().connect(true);
            }
            showToast(t('assistant.regenerateKeySuccess'));
        } catch (err) {
            const key = err instanceof ConnectionConfigError ? connectionErrorKey(err.code) : 'assistant.saveFailed';
            setError(t(key));
        } finally {
            setRegeneratingKey(false);
        }
    };

    const confirmRegenerateKey = () => {
        if (blocked || credentialsStatus === 'loading') return;
        Alert.alert(
            t('assistant.regenerateKeyTitle'),
            t('assistant.regenerateKeyDesc'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('assistant.regenerateKey'),
                    style: 'destructive',
                    onPress: () => { void executeRegenerateKey(); },
                },
            ],
        );
    };

    const verifyServer = async () => {
        if (blocked || credentialsStatus === 'loading') return;
        if (!serverUrl.trim()) {
            setError(t('assistant.urlRequired'));
            return;
        }
        if (!deviceKeyFingerprint.trim()) {
            setError(t('assistant.keyRequired'));
            return;
        }

        setVerifying(true);
        setError('');
        try {
            const result = await AssistantClient.testConnection(serverUrl, deviceKeyFingerprint);
            if (!result.success) {
                setError(result.message);
                return;
            }
            const current = useAssistantStore.getState();
            if (
                current.serverUrl === serverUrl
                && current.deviceKeyFingerprint === deviceKeyFingerprint
                && (current.connectionState === 'error' || current.connectionState === 'disconnected')
            ) {
                void AssistantClient.getInstance().connect(true);
            }
            showToast(t('assistant.testSuccess'));
        } catch {
            setError(t('settings.error.validation'));
        } finally {
            setVerifying(false);
        }
    };

    const serverUrlField = {
        label: t('assistant.serverUrl'),
        placeholder: t('assistant.serverUrlPlaceholder'),
    };

    return (
        <View style={styles.container}>
            <ScrollView contentContainerStyle={styles.content}>
                <SettingsGroup>
                    <SettingsRow icon="account-edit-outline" title={t('common.rename')}
                        value={displayName ?? defaultName} onPress={() => setDraftName(displayName ?? '')} last />
                </SettingsGroup>
                <View style={styles.section}>
                    <SettingsGroupLabel plain>{t('settings.serverConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        {credentialsStatus === 'error' ? (
                            <SettingsRow icon="alert-circle-outline" title={t(connectionErrorKey(credentialsError))}
                                value={t('browser.retry')} onPress={blocked ? undefined : () => { void loadSavedCredentials().catch(() => undefined); }} />
                        ) : null}
                        <SettingsRow icon="server" title={serverUrlField.label} value={serverUrl}
                            onPress={openServerUrlEdit} />
                        <SettingsRow
                            icon="key-outline"
                            title={t('assistant.devicePublicKey')}
                            value={deviceKeyFingerprint ? formatShortFingerprint(deviceKeyFingerprint) : undefined}
                            onPress={() => { if (!blocked && credentialsStatus !== 'loading') setShowPublicKeySheet(true); }}
                        />
                        <SettingsRow
                            icon="content-copy"
                            title={t('assistant.copyPublicKey')}
                            onPress={() => { void copyPublicKey(); }}
                        />
                        <SettingsPrimaryButton appearance="row" icon="check-circle-outline" label={t('settings.verifyConnection')}
                            onPress={verifyServer} disabled={blocked || credentialsStatus === 'loading'} loading={verifying} />
                    </SettingsGroup>
                    {error ? <Text accessibilityRole="alert" style={styles.error}>{error}</Text> : null}
                </View>
            </ScrollView>
            {draftName !== null && (
                <SettingsEditSheet title={t('common.rename')} onClose={() => setDraftName(null)}
                    onConfirm={() => {
                        setDisplayName(draftName);
                        setDraftName(null);
                    }} confirmLabel={t('common.save')}>
                    <SettingsFieldInput label={t('common.enterNewName')} placeholder={defaultName}
                        autoFocus maxLength={20} value={draftName} onChangeText={setDraftName} />
                </SettingsEditSheet>
            )}
            {edit ? (
                <SettingsEditSheet title={t('settings.serverConfig')}
                    onClose={() => setEdit(undefined)} onConfirm={confirmEdit} busy={saving} error={saveError}>
                    <SettingsFieldInput {...serverUrlField} value={edit.value} editable={!saving} autoFocus
                        onChangeText={value => { setEdit({ ...edit, value }); setSaveError(''); }} />
                </SettingsEditSheet>
            ) : null}
            <SettingsSheet
                visible={showPublicKeySheet}
                title={t('assistant.devicePublicKey')}
                onClose={() => { if (!regeneratingKey) setShowPublicKeySheet(false); }}
                dismissable={!regeneratingKey}
                closeLabel={t('common.close')}
                maxHeight="80%"
                footer={(
                    <View style={styles.sheetActions}>
                        <SettingsPrimaryButton
                            label={t('assistant.copyPublicKey')}
                            icon="content-copy"
                            onPress={() => { void copyPublicKey(); }}
                            disabled={regeneratingKey || !devicePublicKey}
                        />
                        <TouchableOpacity
                            accessibilityRole="button"
                            accessibilityLabel={t('assistant.regenerateKey')}
                            style={[styles.secondaryActionBtn, (regeneratingKey || blocked) && styles.actionDisabled]}
                            onPress={confirmRegenerateKey}
                            disabled={regeneratingKey || blocked}
                            activeOpacity={0.7}
                        >
                            <Text style={[styles.secondaryActionText, { fontSize: font.chatBody }]}>
                                {t('assistant.regenerateKey')}
                            </Text>
                        </TouchableOpacity>
                    </View>
                )}
            >
                <Text style={styles.publicKeyHint}>{t('assistant.publicKeyHint')}</Text>
                <View style={styles.publicKeyBox}>
                    <Text selectable style={styles.publicKeyText}>
                        {devicePublicKey || t('assistant.keyRequired')}
                    </Text>
                </View>
            </SettingsSheet>
            <SettingsToast message={toast} />
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 20, gap: 20 },
    section: { gap: 8 },
    error: { color: colors.dangerText, fontSize: auxFontSizes.secondary },
    publicKeyHint: { color: colors.textSecondary, fontSize: auxFontSizes.secondary, marginBottom: 10 },
    publicKeyBox: {
        backgroundColor: colors.inputBg,
        borderColor: colors.border,
        borderWidth: 1,
        borderRadius: 10,
        padding: 12,
    },
    publicKeyText: {
        color: colors.text,
        fontSize: auxFontSizes.secondary,
        fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace',
    },
    sheetActions: { gap: 10, paddingTop: 6 },
    secondaryActionBtn: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingVertical: 11,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: colors.border,
    },
    secondaryActionText: { color: colors.dangerText, fontWeight: '600' },
    actionDisabled: { opacity: 0.5 },
}));
