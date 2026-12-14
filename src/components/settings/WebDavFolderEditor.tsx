import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { flashNoteService } from '../../services/FlashNoteService';
import { needsFlashSwitch } from '../../services/flashNoteLocation';
import { FlashSwitchSheet, flashSwitchErrorKey } from './FlashSwitchSheet';
import { useSettingsStore } from '../../store/useSettingsStore';
import { parseWebDavFolder, webDavOrigin } from '../../utils/webDavPaths';
import { SettingsEditSheet } from './SettingsEditSheet';
import { SettingsFieldInput } from './SettingsFieldInput';

interface Props {
    field: 'flashNoteFolder' | 'recordingFolder';
    onClose: () => void;
}

export function WebDavFolderEditor({ field, onClose }: Props) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState(() => useSettingsStore.getState().webDavConfig[field] ?? '');
    const [error, setError] = useState('');
    const [warning, setWarning] = useState(false);
    const [busy, setBusy] = useState(false);
    const label = t(field === 'flashNoteFolder'
        ? 'settings.cloudProvider.webdav.flashNoteFolder' : 'settings.cloudProvider.webdav.recordingFolder');

    const save = async () => {
        if (busy) return;
        const path = parseWebDavFolder(draft);
        const { webDavConfig, cloudProvider, setWebDavConfig } = useSettingsStore.getState();
        const unsupportedRecordingServer = field === 'recordingFolder' && path && cloudProvider === 'webdav'
            && !webDavOrigin(webDavConfig.server);
        if (path === undefined || unsupportedRecordingServer) {
            setError(t('settings.error.validation'));
            return;
        }

        if (path !== (webDavConfig[field] ?? '')) {
            if (field === 'recordingFolder') {
                setWebDavConfig({ recordingFolder: path });
            } else {
                const change = { flashNoteFolder: path };
                if (!warning && needsFlashSwitch(change)) {
                    setWarning(true);
                    return;
                }
                setBusy(true);
                try {
                    await flashNoteService.changeLocation(change);
                } catch (err) {
                    setError(t(flashSwitchErrorKey(err)));
                    return;
                } finally {
                    setBusy(false);
                }
            }
        }
        onClose();
    };

    if (warning) {
        return <FlashSwitchSheet onConfirm={save} busy={busy} error={error}
            onClose={() => { setWarning(false); setError(''); }} />;
    }

    return (
        <SettingsEditSheet title={label} onClose={onClose} onConfirm={save} busy={busy} error={error}>
            <SettingsFieldInput label={label} value={draft} editable={!busy} onChangeText={value => {
                setDraft(value);
                setError('');
            }} autoFocus />
        </SettingsEditSheet>
    );
}
