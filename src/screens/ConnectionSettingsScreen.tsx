import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState } from 'react';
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
import { FlashSwitchSheet, flashSwitchErrorKey } from '../components/settings/FlashSwitchSheet';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';
import { AssistantClient } from '../services/AssistantClient';
import { ConnectionConfigError } from '../services/connectionConfig';
import { formatShortFingerprint } from '../services/deviceKeyCrypto';
import { flashNoteService } from '../services/FlashNoteService';
import { needsFlashSwitch } from '../services/flashNoteLocation';
import { readWebDavPassword } from '../services/webDavCredentials';
import { WebDavProvider } from '../services/WebDavProvider';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { validateAssistantServerUrl } from '../utils/assistantEndpointPolicy';
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { auxFontSizes } from '../utils/fontSize';
import { pageCardStyles } from '../components/pageCardStyles';
import { webDavOrigin } from '../utils/webDavPaths';

interface CloudConnection {
    server: string;
    username: string;
    password: string;
}

type ConnectionGroup = 'server' | 'cloud';
type ConnectionEdit = { value: string } & (
    | { group: 'server'; field: 'url' }
    | { group: 'cloud'; field: keyof CloudConnection }
);
const maskedCredential = '••••••••';

function sameAddress(first: string, second: string): boolean {
    return first.trim().replace(/\/+$/, '') === second.trim().replace(/\/+$/, '');
}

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
    const webDavConfig = useSettingsStore(state => state.webDavConfig);
    const displayName = useSettingsStore(state => state.assistantDisplayName);
    const setDisplayName = useSettingsStore(state => state.setAssistantDisplayName);
    const [draftName, setDraftName] = useState<string | null>(null);
    const [storedPassword, setStoredPassword] = useState<string | null>(null);
    const [edit, setEdit] = useState<ConnectionEdit>();
    const [showPublicKeySheet, setShowPublicKeySheet] = useState(false);
    const [regeneratingKey, setRegeneratingKey] = useState(false);
    const [verifying, setVerifying] = useState<ConnectionGroup>();
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState('');
    const [switchWarning, setSwitchWarning] = useState(false);
    const [errors, setErrors] = useState<Partial<Record<ConnectionGroup, string>>>({});

    const cloudConnection = { server: webDavConfig.server, username: webDavConfig.username, password: storedPassword ?? '' };
    const blocked = saving || !!verifying || regeneratingKey;
    const defaultName = t('about.appName');

    useEffect(() => {
        let active = true;
        const load = async () => {
            try {
                const password = await readWebDavPassword();
                if (active) setStoredPassword(password ?? '');
            } catch {
                if (active) setStoredPassword('');
            }
        };
        void load();
        return () => { active = false; };
    }, []);

    const setGroupError = (group: ConnectionGroup, message = '') => {
        setErrors(current => ({ ...current, [group]: message }));
    };

    const openServerUrlEdit = () => {
        if (blocked || credentialsStatus === 'loading') return;
        setSaveError('');
        setEdit({ group: 'server', field: 'url', value: serverUrl });
    };

    const openCloudEdit = (field: keyof CloudConnection) => {
        if (blocked || storedPassword === null) return;
        setSaveError('');
        setEdit({ group: 'cloud', field, value: cloudConnection[field] });
    };

    const confirmEdit = async () => {
        if (!edit || blocked) return;
        setSaving(true);
        setSaveError('');

        try {
            if (edit.group === 'server') {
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
            } else {
                const { webDavConfig: saved } = useSettingsStore.getState();
                const server = edit.field === 'server' ? edit.value.trim() : saved.server;
                const username = edit.field === 'username' ? edit.value.trim() : saved.username;
                const addressChanged = !sameAddress(server, saved.server);
                if (addressChanged && server && saved.recordingFolder && !webDavOrigin(server)) {
                    setSaveError(t('settings.error.validation'));
                    return;
                }
                const switchingCloud = needsFlashSwitch({ server, username });
                if (switchingCloud && !switchWarning) {
                    setSwitchWarning(true);
                    return;
                }
                const savedPassword = await readWebDavPassword() ?? '';
                const password = edit.field === 'password' ? edit.value
                    : addressChanged && saved.server.trim() ? '' : savedPassword;
                if (server !== saved.server || username !== saved.username || password !== savedPassword) {
                    await flashNoteService.changeLocation({ server, username }, password);
                    setStoredPassword(password);
                }
            }
            setGroupError(edit.group);
            setSwitchWarning(false);
            setEdit(undefined);
        } catch (err) {
            const key = err instanceof ConnectionConfigError ? connectionErrorKey(err.code)
                : switchWarning ? flashSwitchErrorKey(err) : 'settings.failure';
            setSaveError(t(key));
        } finally {
            setSaving(false);
        }
    };

    const copyPublicKey = async () => {
        if (!devicePublicKey.trim()) {
            setGroupError('server', t('assistant.keyRequired'));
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
        setGroupError('server');
        try {
            await regenerateDeviceKey();
            if (useAssistantStore.getState().serverUrl) {
                void AssistantClient.getInstance().connect(true);
            }
            showToast(t('assistant.regenerateKeySuccess'));
        } catch (err) {
            const key = err instanceof ConnectionConfigError ? connectionErrorKey(err.code) : 'assistant.saveFailed';
            setGroupError('server', t(key));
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
            setGroupError('server', t('assistant.urlRequired'));
            return;
        }
        if (!deviceKeyFingerprint.trim()) {
            setGroupError('server', t('assistant.keyRequired'));
            return;
        }

        setVerifying('server');
        setGroupError('server');
        try {
            const result = await AssistantClient.testConnection(serverUrl, deviceKeyFingerprint);
            if (!result.success) {
                setGroupError('server', result.message);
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
            setGroupError('server', t('settings.error.validation'));
        } finally {
            setVerifying(undefined);
        }
    };

    const verifyCloud = async () => {
        if (blocked || storedPassword === null) return;
        const { server, username, password } = cloudConnection;
        if (!server.trim() || !username.trim() || !password) {
            setGroupError('cloud', t('settings.error.notEmpty'));
            return;
        }

        setVerifying('cloud');
        setGroupError('cloud');
        try {
            const { webDavConfig: current } = useSettingsStore.getState();
            if (current.recordingFolder && !webDavOrigin(server)) {
                setGroupError('cloud', t('settings.error.validation'));
                return;
            }
            await new WebDavProvider({ server, username, password }).listFiles('');
            showToast(t('assistant.testSuccess'));
        } catch (err) {
            if (err instanceof Error && 'status' in err && (err.status === 401 || err.status === 403)) {
                setGroupError('cloud', t('assistant.authFailed'));
            } else if (err instanceof Error && err.message.includes('Network request failed')) {
                setGroupError('cloud', t('settings.error.network'));
            } else {
                setGroupError('cloud', t('settings.error.validation'));
            }
        } finally {
            setVerifying(undefined);
        }
    };

    const serverUrlField = {
        label: t('assistant.serverUrl'),
        placeholder: t('assistant.serverUrlPlaceholder'),
    };
    const cloudFields = {
        server: { label: t('settings.cloudProvider.webdav.serverAddress'), placeholder: 'https://dav.jianguoyun.com/dav/' },
        username: { label: t('settings.cloudProvider.webdav.username'), placeholder: 'email@example.com' },
        password: { label: t('settings.cloudProvider.webdav.password'), secure: true },
    };
    const field = edit && (edit.group === 'server' ? serverUrlField : cloudFields[edit.field]);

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
                            onPress={verifyServer} disabled={blocked || credentialsStatus === 'loading'} loading={verifying === 'server'} />
                    </SettingsGroup>
                    {errors.server ? <Text accessibilityRole="alert" style={styles.error}>{errors.server}</Text> : null}
                </View>
                <View style={styles.section}>
                    <SettingsGroupLabel plain>{t('settings.cloudRepoConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow icon="web" title={cloudFields.server.label} value={cloudConnection.server}
                            onPress={() => openCloudEdit('server')} />
                        <SettingsRow icon="account-outline" title={cloudFields.username.label} value={cloudConnection.username}
                            onPress={() => openCloudEdit('username')} />
                        <SettingsRow icon="lock-outline" title={cloudFields.password.label} value={cloudConnection.password ? maskedCredential : undefined}
                            busy={storedPassword === null} onPress={() => openCloudEdit('password')} />
                        <SettingsPrimaryButton appearance="row" icon="check-circle-outline" label={t('settings.verifyConnection')}
                            onPress={verifyCloud} disabled={blocked || storedPassword === null} loading={verifying === 'cloud'} />
                    </SettingsGroup>
                    {errors.cloud ? <Text accessibilityRole="alert" style={styles.error}>{errors.cloud}</Text> : null}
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
            {edit && field && !switchWarning ? (
                <SettingsEditSheet title={t(edit.group === 'server' ? 'settings.serverConfig' : 'settings.cloudRepoConfig')}
                    onClose={() => setEdit(undefined)} onConfirm={confirmEdit} busy={saving} error={saveError}>
                    <SettingsFieldInput {...field} value={edit.value} editable={!saving} autoFocus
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
            {switchWarning ? (
                <FlashSwitchSheet onConfirm={confirmEdit}
                    onClose={() => { setSwitchWarning(false); setSaveError(''); }}
                    busy={saving} error={saveError} />
            ) : null}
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
