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
import { connectionErrorKey } from '../utils/connectionErrorPresentation';
import { auxFontSizes } from '../utils/fontSize';
import { theme } from '../utils/theme';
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
    | { group: 'cloud'; field: keyof CloudConnection; config: CloudConnection }
);
const maskedCredential = '••••••••';

function sameAddress(first: string, second: string): boolean {
    return first.trim().replace(/\/+$/, '') === second.trim().replace(/\/+$/, '');
}

export function ConnectionSettingsScreen() {
    const { t } = useTranslation();
    const { toast, showToast } = useSettingsToast();
    const { serverUrl, serverToken, credentialsStatus, credentialsError, loadSavedCredentials, setServerConfig } = useAssistantStore();
    const cloudProvider = useSettingsStore(state => state.cloudProvider);
    const webDavConfig = useSettingsStore(state => state.webDavConfig);
    const [storedPassword, setStoredPassword] = useState<string | null>(null);
    const [serverDraft, setServerDraft] = useState<ServerConnection>();
    const [cloudDraft, setCloudDraft] = useState<CloudConnection>();
    const [edit, setEdit] = useState<ConnectionEdit>();
    const [verifying, setVerifying] = useState<ConnectionGroup>();
    const [readingClipboard, setReadingClipboard] = useState(false);
    const [switchWarning, setSwitchWarning] = useState(false);
    const [errors, setErrors] = useState<Partial<Record<ConnectionGroup, string>>>({});

    const serverConnection = serverDraft ?? { url: serverUrl, token: serverToken };
    const cloudConnection = cloudDraft ?? { server: webDavConfig.server, username: webDavConfig.username, password: storedPassword ?? '' };
    const blocked = !!verifying || readingClipboard;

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
        setEdit({ group: 'server', field, config: serverConnection, value: serverConnection[field] });
    };

    const openCloudEdit = (field: keyof CloudConnection) => {
        if (blocked || storedPassword === null) return;
        setEdit({ group: 'cloud', field, config: cloudConnection, value: cloudConnection[field] });
    };

    const confirmEdit = () => {
        if (!edit) return;
        const { value } = edit;
        if (edit.group === 'server') {
            const draft = { ...edit.config, [edit.field]: value };
            if (edit.field === 'url' && !sameAddress(draft.url, edit.config.url)
                && (edit.config.url.trim() || edit.config.token === serverToken)) {
                draft.token = '';
            }
            setServerDraft(draft);
        } else {
            const draft = { ...edit.config, [edit.field]: value };
            if (edit.field === 'server' && !sameAddress(draft.server, edit.config.server)
                && (edit.config.server.trim() || edit.config.password === storedPassword)) {
                draft.password = '';
            }
            setCloudDraft(draft);
        }
        setGroupError(edit.group);
        setEdit(undefined);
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
            const url = parsed.url || serverConnection.url;
            const token = parsed.token || (sameAddress(url, serverConnection.url) ? serverConnection.token : '');
            const field = token ? 'url' : 'token';
            const config = { url, token };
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
            if (url !== serverUrl || token !== serverToken) {
                await setServerConfig(url, token);
                AssistantClient.getInstance().connect(true);
                showToast(t('assistant.testAndSaveSuccess'));
            } else {
                showToast(t('assistant.testSuccess'));
            }
            setServerDraft(undefined);
        } catch (err) {
            setGroupError('server', t(err instanceof ConnectionConfigError ? connectionErrorKey(err.code) : 'assistant.saveFailed'));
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
            if (switchWarning) {
                await syncService.clearCache({ includeUnsynced: true });
            } else {
                const { webDavConfig: current } = useSettingsStore.getState();
                if (current.recordingFolder && !webDavOrigin(server)) {
                    setGroupError('cloud', t('settings.error.validation'));
                    return;
                }
                await new WebDavProvider({ server, username, password }).listFiles('');
                const { cloudProvider: provider, webDavConfig: saved } = useSettingsStore.getState();
                if (provider === 'webdav' && !sameAddress(server, saved.server)) {
                    setSwitchWarning(true);
                    return;
                }
            }

            if (cloudProvider !== 'webdav' || server !== webDavConfig.server || username !== webDavConfig.username || password !== storedPassword) {
                await saveWebDavConnection({ server, username }, password);
                await cloudService.initProvider();
                setStoredPassword(password);
                showToast(t('settings.cloudSaveSuccess'));
            } else {
                showToast(t('assistant.testSuccess'));
            }
            setCloudDraft(undefined);
            setSwitchWarning(false);
        } catch (err) {
            if (switchWarning) {
                setGroupError('cloud', t('settings.switchFailed'));
            } else if (err instanceof Error && 'status' in err && (err.status === 401 || err.status === 403)) {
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
                <View>
                    <SettingsGroupLabel>{t('settings.serverConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        {credentialsStatus === 'error' ? (
                            <SettingsRow icon="alert-circle-outline" title={t(connectionErrorKey(credentialsError))}
                                value={t('browser.retry')} onPress={blocked ? undefined : () => { void loadSavedCredentials().catch(() => undefined); }} />
                        ) : null}
                        <SettingsRow icon="server" title={serverFields.url.label} value={serverConnection.url}
                            onPress={() => openServerEdit('url')} />
                        <SettingsRow icon="key-outline" title={serverFields.token.label} value={serverConnection.token ? maskedCredential : undefined}
                            onPress={() => openServerEdit('token')} />
                        <SettingsRow icon="content-paste" title={t('assistant.pasteConfigBar')} busy={readingClipboard} onPress={pasteConnection} last />
                    </SettingsGroup>
                    <SettingsPrimaryButton label={t('settings.verifyConnection')} onPress={verifyServer}
                        disabled={blocked || credentialsStatus === 'loading'} loading={verifying === 'server'} />
                    {errors.server ? <Text accessibilityRole="alert" style={styles.error}>{errors.server}</Text> : null}
                </View>
                <View>
                    <SettingsGroupLabel>{t('settings.cloudRepoConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow icon="web" title={cloudFields.server.label} value={cloudConnection.server}
                            onPress={() => openCloudEdit('server')} />
                        <SettingsRow icon="account-outline" title={cloudFields.username.label} value={cloudConnection.username}
                            onPress={() => openCloudEdit('username')} />
                        <SettingsRow icon="lock-outline" title={cloudFields.password.label} value={cloudConnection.password ? maskedCredential : undefined}
                            busy={storedPassword === null} onPress={() => openCloudEdit('password')} last />
                    </SettingsGroup>
                    <SettingsPrimaryButton label={t('settings.verifyConnection')} onPress={verifyCloud}
                        disabled={blocked || storedPassword === null} loading={verifying === 'cloud'} />
                    {errors.cloud && !switchWarning ? <Text accessibilityRole="alert" style={styles.error}>{errors.cloud}</Text> : null}
                </View>
            </ScrollView>
            {edit && field ? (
                <SettingsEditSheet title={t(edit.group === 'server' ? 'settings.serverConfig' : 'settings.cloudRepoConfig')}
                    onClose={() => setEdit(undefined)} onConfirm={confirmEdit}>
                    <SettingsFieldInput {...field} value={edit.value} autoFocus
                        onChangeText={value => setEdit({ ...edit, value })} />
                </SettingsEditSheet>
            ) : null}
            {switchWarning ? (
                <SettingsEditSheet title={t('settings.warning')} onConfirm={verifyCloud}
                    onClose={() => { setSwitchWarning(false); setGroupError('cloud'); }}
                    busy={verifying === 'cloud'} error={errors.cloud}>
                    <Text style={styles.warning}>{t('settings.switchCloudWarning')}</Text>
                </SettingsEditSheet>
            ) : null}
            <SettingsToast message={toast} />
        </View>
    );
}

const styles = StyleSheet.create({
    container: { flex: 1, backgroundColor: theme.colors.background },
    content: { padding: 16, gap: 16 },
    warning: { color: theme.colors.text, fontSize: auxFontSizes.secondary },
    error: { color: theme.colors.dangerText, fontSize: auxFontSizes.secondary, marginTop: 8 },
});
