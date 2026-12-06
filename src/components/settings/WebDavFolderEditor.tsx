import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cloudService } from '../../services/CloudService';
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
            setBusy(true);
            setWebDavConfig({ [field]: path });
            if (field === 'flashNoteFolder' && cloudProvider === 'webdav') {
                await cloudService.initProvider();
            }
        }
        onClose();
    };

    return (
        <SettingsEditSheet title={label} onClose={onClose} onConfirm={save} busy={busy} error={error}>
            <SettingsFieldInput label={label} value={draft} editable={!busy} onChangeText={value => {
                setDraft(value);
                setError('');
            }} autoFocus />
        </SettingsEditSheet>
    );
}
