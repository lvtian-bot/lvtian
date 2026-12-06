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

const serverFieldOrder = ['url', 'token'] as const;
const cloudFieldOrder = ['server', 'username', 'password'] as const;
type ServerField = typeof serverFieldOrder[number];
type CloudField = typeof cloudFieldOrder[number];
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
    const [showOtherFields, setShowOtherFields] = useState(false);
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
        setShowOtherFields(false);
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
            setShowOtherFields(!!parsed.token);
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
        const { field, url, token } = serverEdit;
        if (!serverEdit[field].trim()) {
            setError(t(field === 'url' ? 'assistant.urlRequired' : 'assistant.tokenRequired'));
            return;
        }
        const missingField = serverFieldOrder.find(key => !serverEdit[key].trim());
        if (missingField) {
            selectServerField(missingField);
            return;
        }

        setBusy(true);
        setError('');
        try {
            const result = await AssistantClient.testConnection(url, token);
            if (!result.success) {
                setShowOtherFields(true);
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
        const { field, server, username, password } = cloudEdit;
        if (!cloudEdit[field]) {
            setError(t('settings.error.notEmpty'));
            return;
        }
        const missingField = cloudFieldOrder.find(key => !cloudEdit[key]);
        if (missingField) {
            selectCloudField(missingField);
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
            } else {
                setShowOtherFields(true);
                if (err instanceof Error && 'status' in err && (err.status === 401 || err.status === 403)) {
                    setError(t('assistant.authFailed'));
                } else if (err instanceof Error && err.message.includes('Network request failed')) {
                    setError(t('settings.error.network'));
                } else {
                    setError(t('settings.error.validation'));
                }
            }
        } finally {
            setBusy(false);
        }
    };

    const selectServerField = (field: ServerField) => {
        setServerEdit(edit => edit && { ...edit, field });
        setError('');
    };

    const selectCloudField = (field: CloudField) => {
        setCloudEdit(edit => edit && { ...edit, field });
        setError('');
    };

    const serverFields = {
        url: { label: t('assistant.serverUrl'), icon: 'server', placeholder: t('assistant.serverUrlPlaceholder'), secure: false },
        token: { label: t('assistant.token'), icon: 'key-outline', placeholder: t('assistant.tokenPlaceholder'), secure: true },
    } as const;
    const cloudFields = {
        server: { label: t('settings.cloudProvider.webdav.serverAddress'), icon: 'web', placeholder: 'https://dav.jianguoyun.com/dav/', secure: false },
        username: { label: t('settings.cloudProvider.webdav.username'), icon: 'account-outline', placeholder: 'email@example.com', secure: false },
        password: { label: t('settings.cloudProvider.webdav.password'), icon: 'lock-outline', placeholder: undefined, secure: true },
    } as const;
    const serverField = serverEdit && serverFields[serverEdit.field];
    const cloudField = cloudEdit && cloudFields[cloudEdit.field];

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
                        <SettingsRow icon={serverFields.url.icon} title={serverFields.url.label} value={serverUrl}
                            onPress={() => openServerEdit('url')} />
                        <SettingsRow icon={serverFields.token.icon} title={serverFields.token.label} value={serverToken ? maskedCredential : undefined}
                            onPress={() => openServerEdit('token')} />
                        <SettingsRow icon="content-paste" title={t('assistant.pasteConfigBar')} busy={readingClipboard} onPress={pasteConnection} last />
                    </SettingsGroup>
                </View>
                <View>
                    <SettingsGroupLabel>{t('settings.cloudRepoConfig')}</SettingsGroupLabel>
                    <SettingsGroup>
                        <SettingsRow icon={cloudFields.server.icon} title={cloudFields.server.label} value={webDavConfig.server}
                            onPress={() => openCloudEdit('server')} />
                        <SettingsRow icon={cloudFields.username.icon} title={cloudFields.username.label} value={webDavConfig.username}
                            onPress={() => openCloudEdit('username')} />
                        <SettingsRow icon={cloudFields.password.icon} title={cloudFields.password.label} value={storedPassword ? maskedCredential : undefined} busy={storedPassword === null}
                            onPress={() => openCloudEdit('password')} last />
                    </SettingsGroup>
                </View>
            </ScrollView>

            {serverEdit && serverField ? (
                <SettingsEditSheet title={t('settings.serverConfig')} onClose={close} onConfirm={saveServer} busy={busy} error={error}>
                    <SettingsFieldInput key={serverEdit.field} label={serverField.label} value={serverEdit[serverEdit.field]}
                        placeholder={serverField.placeholder} secure={serverField.secure} editable={!busy} autoFocus
                        onChangeText={value => { setServerEdit({ ...serverEdit, [serverEdit.field]: value }); setError(''); }} />
                    {showOtherFields && serverFieldOrder.filter(field => field !== serverEdit.field).map(field => (
                        <SettingsRow key={field} icon={serverFields[field].icon} title={serverFields[field].label}
                            onPress={busy ? undefined : () => selectServerField(field)} />
                    ))}
                </SettingsEditSheet>
            ) : null}
            {cloudEdit && cloudField ? (
                <SettingsEditSheet title={t(switchWarning ? 'settings.warning' : 'settings.cloudRepoConfig')}
                    onClose={switchWarning ? () => { setSwitchWarning(false); setError(''); } : close}
                    onConfirm={saveCloud} busy={busy} error={error}>
                    {switchWarning ? <Text style={styles.warning}>{t('settings.switchCloudWarning')}</Text> : (
                        <>
                            <SettingsFieldInput key={cloudEdit.field} label={cloudField.label} value={cloudEdit[cloudEdit.field]}
                                placeholder={cloudField.placeholder} secure={cloudField.secure} editable={!busy} autoFocus
                                onChangeText={value => { setCloudEdit({ ...cloudEdit, [cloudEdit.field]: value }); setError(''); }} />
                            {showOtherFields && cloudFieldOrder.filter(field => field !== cloudEdit.field).map(field => (
                                <SettingsRow key={field} icon={cloudFields[field].icon} title={cloudFields[field].label}
                                    onPress={busy ? undefined : () => selectCloudField(field)} />
                            ))}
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
