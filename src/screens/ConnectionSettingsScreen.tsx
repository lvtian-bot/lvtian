import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import * as Clipboard from 'expo-clipboard';
import { SettingsFieldInput, SettingsGroup, SettingsGroupLabel, SettingsRow, SettingsToast, useSettingsToast } from '../components/settings';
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

type ServerField = 'url' | 'token';
type CloudField = 'server' | 'username' | 'password';
const maskedCredential = '••••••••';

export function ConnectionSettingsScreen() {
    const { t } = useTranslation();
    const { toast, showToast } = useSettingsToast();
    const { serverUrl, serverToken, credentialsStatus, credentialsError, loadSavedCredentials, setServerConfig } = useAssistantStore();
    const webDavConfig = useSettingsStore(state => state.webDavConfig);
    const [storedPassword, setStoredPassword] = useState<string | null>(null);
    const [serverEdit, setServerEdit] = useState<{ field: ServerField; url: string; token: string }>();
    const [cloudEdit, setCloudEdit] = useState<{ field: CloudField; server: string; username: string; password: string }>();
    const [busy, setBusy] = useState(false);
    const [readingClipboard, setReadingClipboard] = useState(false);
    const [switchWarning, setSwitchWarning] = useState(false);
    const [error, setError] = useState('');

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

    const close = () => {
        setServerEdit(undefined);
        setCloudEdit(undefined);
        setSwitchWarning(false);
        setError('');
    };

    const openServerEdit = (field: ServerField) => {
        if (readingClipboard) return;
        setError('');
        setServerEdit({ field, url: serverUrl, token: serverToken });
    };

    const pasteConnection = async () => {
        if (readingClipboard) return;
        setReadingClipboard(true);
        try {
            const text = await Clipboard.getStringAsync();
            if (!text.trim()) {
                showToast(t('assistant.clipboardEmpty'));
                return;
            }

            const parsed = AssistantClient.parseConnectionUrl(text);
            const current = useAssistantStore.getState();
            setError('');
            setServerEdit({
                field: parsed.token ? 'url' : 'token',
                url: parsed.url || current.serverUrl,
                token: parsed.token || current.serverToken,
            });
        } catch {
            showToast(t('assistant.clipboardFail'));
        } finally {
            setReadingClipboard(false);
        }
    };

    const saveServer = async () => {
        if (!serverEdit || busy) return;
        const { url, token } = serverEdit;
        if (!url.trim() || !token.trim()) {
            setError(t(url.trim() ? 'assistant.tokenRequired' : 'assistant.urlRequired'));
            return;
        }

        setBusy(true);
        setError('');
        try {
            const result = await AssistantClient.testConnection(url, token);
            if (!result.success) {
                setError(result.message);
                return;
            }
            await setServerConfig(url, token);
            AssistantClient.getInstance().connect(true);
            close();
            showToast(t('assistant.testAndSaveSuccess'));
        } catch (err) {
            setError(t(err instanceof ConnectionConfigError ? connectionErrorKey(err.code) : 'assistant.saveFailed'));
        } finally {
            setBusy(false);
        }
    };

    const openCloudEdit = (field: CloudField) => {
        if (readingClipboard || storedPassword === null) return;
        setError('');
        setCloudEdit({ field, server: webDavConfig.server, username: webDavConfig.username, password: storedPassword });
    };

    const saveCloud = async () => {
        if (!cloudEdit || busy) return;
        const { server, username, password } = cloudEdit;
        if (!server || !username || !password) {
            setError(t('settings.error.notEmpty'));
            return;
        }

        setBusy(true);
        setError('');
        try {
            if (switchWarning) {
                await syncService.clearCache({ includeUnsynced: true });
            } else {
                const { webDavConfig: current } = useSettingsStore.getState();
                if (current.recordingFolder && !webDavOrigin(server)) {
                    setError(t('settings.error.validation'));
                    return;
                }
                await new WebDavProvider({ server, username, password }).listFiles('');
                const { cloudProvider, webDavConfig: saved } = useSettingsStore.getState();
                if (cloudProvider === 'webdav' && server !== saved.server) {
                    setSwitchWarning(true);
                    return;
                }
            }
            await saveWebDavConnection({ server, username }, password);
            await cloudService.initProvider();
            setStoredPassword(password);
            close();
            showToast(t('settings.cloudSaveSuccess'));
        } catch (err) {
            if (switchWarning) {
                setError(t('settings.switchFailed'));
            } else if (err instanceof Error && 'status' in err && (err.status === 401 || err.status === 403)) {
                setError(t('assistant.authFailed'));
            } else if (err instanceof Error && err.message.includes('Network request failed')) {
                setError(t('settings.error.network'));
            } else {
                setError(t('settings.error.validation'));
            }
        } finally {
            setBusy(false);
        }
    };

    const serverUrlLabel = t('assistant.serverUrl');
    const tokenLabel = t('assistant.token');
    const cloudServerLabel = t('settings.cloudProvider.webdav.serverAddress');
    const usernameLabel = t('settings.cloudProvider.webdav.username');
    const passwordLabel = t('settings.cloudProvider.webdav.password');

    return (
        <View style={styles.container}>
            <ScrollView contentContainerStyle={styles.content}>
                <View>
                    <SettingsGroupLabel>{t('settings.serverConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        {credentialsStatus === 'error' ? (
                            <SettingsRow icon="alert-circle-outline" title={t(connectionErrorKey(credentialsError))}
                                value={t('browser.retry')} onPress={() => { void loadSavedCredentials().catch(() => undefined); }} />
                        ) : null}
                        <SettingsRow icon="server" title={serverUrlLabel} value={serverUrl}
                            onPress={() => openServerEdit('url')} />
                        <SettingsRow icon="key-outline" title={tokenLabel} value={serverToken ? maskedCredential : undefined}
                            onPress={() => openServerEdit('token')} />
                        <SettingsRow icon="content-paste" title={t('assistant.pasteConfigBar')} busy={readingClipboard} onPress={pasteConnection} last />
                    </SettingsGroup>
                </View>
                <View>
                    <SettingsGroupLabel>{t('settings.cloudRepoConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow icon="web" title={cloudServerLabel} value={webDavConfig.server}
                            onPress={() => openCloudEdit('server')} />
                        <SettingsRow icon="account-outline" title={usernameLabel} value={webDavConfig.username}
                            onPress={() => openCloudEdit('username')} />
                        <SettingsRow icon="lock-outline" title={passwordLabel} value={storedPassword ? maskedCredential : undefined} busy={storedPassword === null}
                            onPress={() => openCloudEdit('password')} last />
                    </SettingsGroup>
                </View>
            </ScrollView>

            {serverEdit ? (
                <SettingsEditSheet title={t('settings.serverConfig')} onClose={close} onConfirm={saveServer} busy={busy} error={error}>
                    <SettingsFieldInput label={serverUrlLabel} value={serverEdit.url} autoFocus={serverEdit.field === 'url'}
                        placeholder={t('assistant.serverUrlPlaceholder')} editable={!busy}
                        onChangeText={url => { setServerEdit({ ...serverEdit, url }); setError(''); }} />
                    <SettingsFieldInput label={tokenLabel} value={serverEdit.token} autoFocus={serverEdit.field === 'token'}
                        placeholder={t('assistant.tokenPlaceholder')} editable={!busy} secure
                        onChangeText={token => { setServerEdit({ ...serverEdit, token }); setError(''); }} />
                </SettingsEditSheet>
            ) : null}
            {cloudEdit ? (
                <SettingsEditSheet title={t(switchWarning ? 'settings.warning' : 'settings.cloudRepoConfig')}
                    onClose={switchWarning ? () => { setSwitchWarning(false); setError(''); } : close}
                    onConfirm={saveCloud} busy={busy} error={error}>
                    {switchWarning ? <Text style={styles.warning}>{t('settings.switchCloudWarning')}</Text> : (
                        <>
                            <SettingsFieldInput label={cloudServerLabel} value={cloudEdit.server} autoFocus={cloudEdit.field === 'server'}
                                placeholder="https://dav.jianguoyun.com/dav/" editable={!busy}
                                onChangeText={server => { setCloudEdit({ ...cloudEdit, server }); setError(''); }} />
                            <SettingsFieldInput label={usernameLabel} value={cloudEdit.username} autoFocus={cloudEdit.field === 'username'}
                                placeholder="email@example.com" editable={!busy}
                                onChangeText={username => { setCloudEdit({ ...cloudEdit, username }); setError(''); }} />
                            <SettingsFieldInput label={passwordLabel} value={cloudEdit.password} autoFocus={cloudEdit.field === 'password'}
                                editable={!busy} secure
                                onChangeText={password => { setCloudEdit({ ...cloudEdit, password }); setError(''); }} />
                        </>
                    )}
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
});
