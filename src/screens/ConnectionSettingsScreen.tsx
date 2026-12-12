import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import * as Clipboard from 'expo-clipboard';
import { SettingsFieldInput, SettingsGroup, SettingsGroupLabel, SettingsPrimaryButton, SettingsRow, SettingsToast, useSettingsToast } from '../components/settings';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';
import { AssistantClient } from '../services/AssistantClient';
import { ConnectionConfigError } from '../services/connectionConfig';
import { cloudService } from '../services/CloudService';
import { syncService } from '../services/SyncService';
import { readWebDavPassword, saveWebDavConnection } from '../services/webDavCredentials';
import { WebDavProvider } from '../services/WebDavProvider';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { validateAssistantServerUrl } from '../utils/assistantEndpointPolicy';
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { auxFontSizes } from '../utils/fontSize';
import { pageCardStyles } from '../components/pageCardStyles';
import { webDavOrigin } from '../utils/webDavPaths';

interface ServerConnection {
    url: string;
    token: string;
}

interface CloudConnection {
    server: string;
    username: string;
    password: string;
}

type ConnectionGroup = 'server' | 'cloud';
type ConnectionEdit = { value: string } & (
    | { group: 'server'; field: keyof ServerConnection; config: ServerConnection }
    | { group: 'cloud'; field: keyof CloudConnection }
);
const maskedCredential = '••••••••';

function sameAddress(first: string, second: string): boolean {
    return first.trim().replace(/\/+$/, '') === second.trim().replace(/\/+$/, '');
}

function normalizeServerAddress(value: string): string {
    const trimmed = value.trim();
    if (!trimmed) return '';
    const validated = validateAssistantServerUrl(trimmed, {
        allowDefaultScheme: true,
        allowPrivateHttp: true,
    });
    return validated.ok ? validated.normalizedUrl : trimmed.replace(/\/+$/, '');
}

function sameServerAddress(first: string, second: string): boolean {
    return normalizeServerAddress(first) === normalizeServerAddress(second);
}

export function ConnectionSettingsScreen() {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { toast, showToast } = useSettingsToast();
    const { serverUrl, serverToken, credentialsStatus, credentialsError, loadSavedCredentials, setServerConfig } = useAssistantStore();
    const webDavConfig = useSettingsStore(state => state.webDavConfig);
    const displayName = useSettingsStore(state => state.assistantDisplayName);
    const setDisplayName = useSettingsStore(state => state.setAssistantDisplayName);
    const [draftName, setDraftName] = useState<string | null>(null);
    const [storedPassword, setStoredPassword] = useState<string | null>(null);
    const [edit, setEdit] = useState<ConnectionEdit>();
    const [verifying, setVerifying] = useState<ConnectionGroup>();
    const [saving, setSaving] = useState(false);
    const [saveError, setSaveError] = useState('');
    const [readingClipboard, setReadingClipboard] = useState(false);
    const [switchWarning, setSwitchWarning] = useState(false);
    const [errors, setErrors] = useState<Partial<Record<ConnectionGroup, string>>>({});

    const serverConnection = { url: serverUrl, token: serverToken };
    const cloudConnection = { server: webDavConfig.server, username: webDavConfig.username, password: storedPassword ?? '' };
    const blocked = saving || !!verifying || readingClipboard;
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

    const openServerEdit = (field: keyof ServerConnection) => {
        if (blocked || credentialsStatus === 'loading') return;
        setSaveError('');
        setEdit({ group: 'server', field, config: serverConnection, value: serverConnection[field] });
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
                const rawUrl = edit.field === 'url' ? edit.value : edit.config.url;
                const trimmedUrl = rawUrl.trim();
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
                const token = edit.field === 'token' ? edit.value : edit.config.token;
                const addressChanged = !sameServerAddress(url, edit.config.url);
                const nextToken = addressChanged && edit.config.url.trim() ? '' : token;
                if (url !== serverUrl || nextToken !== serverToken || credentialsStatus === 'error') {
                    await setServerConfig(url, nextToken);
                    void AssistantClient.getInstance().connect(true);
                }
            } else {
                const { cloudProvider, webDavConfig: saved } = useSettingsStore.getState();
                const server = edit.field === 'server' ? edit.value.trim() : saved.server;
                const username = edit.field === 'username' ? edit.value.trim() : saved.username;
                const addressChanged = !sameAddress(server, saved.server);
                if (addressChanged && server && saved.recordingFolder && !webDavOrigin(server)) {
                    setSaveError(t('settings.error.validation'));
                    return;
                }
                const switchingCloud = cloudProvider === 'webdav' && !!saved.server.trim() && addressChanged;
                if (switchingCloud && !switchWarning) {
                    setSwitchWarning(true);
                    return;
                }
                const savedPassword = await readWebDavPassword() ?? '';
                const password = edit.field === 'password' ? edit.value
                    : addressChanged && saved.server.trim() ? '' : savedPassword;
                if (server !== saved.server || username !== saved.username || password !== savedPassword) {
                    if (switchingCloud) await syncService.clearCache({ includeUnsynced: true });
                    await saveWebDavConnection({ server, username }, password);
                    setStoredPassword(password);
                    await cloudService.initProvider();
                }
            }
            setGroupError(edit.group);
            setSwitchWarning(false);
            setEdit(undefined);
        } catch (err) {
            const key = err instanceof ConnectionConfigError ? connectionErrorKey(err.code)
                : switchWarning ? 'settings.switchFailed' : 'settings.failure';
            setSaveError(t(key));
        } finally {
            setSaving(false);
        }
    };

    const pasteConnection = async () => {
        if (blocked || credentialsStatus === 'loading') return;
        setReadingClipboard(true);
        try {
            const text = await Clipboard.getStringAsync();
            if (!text.trim()) {
                showToast(t('assistant.clipboardEmpty'));
                return;
            }

            const parsed = AssistantClient.parseConnectionUrl(text);
            if (parsed.error) {
                setGroupError('server', t(parsed.error === 'insecure_public_url'
                    ? 'assistant.publicHttpsRequired'
                    : 'assistant.configInvalid'));
                return;
            }
            const url = parsed.url || serverConnection.url;
            const token = parsed.token || (sameServerAddress(url, serverConnection.url) ? serverConnection.token : '');
            const field = token ? 'url' : 'token';
            const config = { url, token };
            setGroupError('server');
            setSaveError('');
            setEdit({ group: 'server', field, config, value: config[field] });
        } catch {
            showToast(t('assistant.clipboardFail'));
        } finally {
            setReadingClipboard(false);
        }
    };

    const verifyServer = async () => {
        if (blocked || credentialsStatus === 'loading') return;
        const { url, token } = serverConnection;
        if (!url.trim() || !token.trim()) {
            setGroupError('server', t(url.trim() ? 'assistant.tokenRequired' : 'assistant.urlRequired'));
            return;
        }

        setVerifying('server');
        setGroupError('server');
        try {
            const result = await AssistantClient.testConnection(url, token);
            if (!result.success) {
                setGroupError('server', result.message);
                return;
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

    const serverFields = {
        url: { label: t('assistant.serverUrl'), placeholder: t('assistant.serverUrlPlaceholder') },
        token: { label: t('assistant.token'), placeholder: t('assistant.tokenPlaceholder'), secure: true },
    };
    const cloudFields = {
        server: { label: t('settings.cloudProvider.webdav.serverAddress'), placeholder: 'https://dav.jianguoyun.com/dav/' },
        username: { label: t('settings.cloudProvider.webdav.username'), placeholder: 'email@example.com' },
        password: { label: t('settings.cloudProvider.webdav.password'), secure: true },
    };
    const field = edit && (edit.group === 'server' ? serverFields[edit.field] : cloudFields[edit.field]);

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
                        <SettingsRow icon="server" title={serverFields.url.label} value={serverConnection.url}
                            onPress={() => openServerEdit('url')} />
                        <SettingsRow icon="key-outline" title={serverFields.token.label} value={serverConnection.token ? maskedCredential : undefined}
                            onPress={() => openServerEdit('token')} />
                        <SettingsRow icon="content-paste" title={t('assistant.pasteConfigBar')} busy={readingClipboard} onPress={pasteConnection} />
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
            {switchWarning ? (
                <SettingsEditSheet title={t('settings.warning')} onConfirm={confirmEdit}
                    onClose={() => { setSwitchWarning(false); setSaveError(''); }}
                    busy={saving} error={saveError}>
                    <Text style={styles.warning}>{t('settings.switchCloudWarning')}</Text>
                </SettingsEditSheet>
            ) : null}
            <SettingsToast message={toast} />
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: { flex: 1, backgroundColor: colors.background },
    content: { ...pageCardStyles(colors).pageInset, paddingVertical: 20, gap: 20 },
    section: { gap: 8 },
    warning: { color: colors.text, fontSize: auxFontSizes.secondary },
    error: { color: colors.dangerText, fontSize: auxFontSizes.secondary },
}));
