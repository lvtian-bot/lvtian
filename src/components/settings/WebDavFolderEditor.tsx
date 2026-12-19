import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { flashNoteService } from '../../services/FlashNoteService';
import { needsFlashSwitch } from '../../services/flashNoteLocation';
import { FlashSwitchSheet, flashSwitchErrorKey } from './FlashSwitchSheet';
import { useSettingsStore } from '../../store/useSettingsStore';
import { parseWebDavFolder } from '../../utils/webDavPaths';
import { SettingsEditSheet } from './SettingsEditSheet';
import { SettingsFieldInput } from './SettingsFieldInput';

interface Props {
    onClose: () => void;
}

export function WebDavFolderEditor({ onClose }: Props) {
    const { t } = useTranslation();
    const [draft, setDraft] = useState(() => useSettingsStore.getState().webDavConfig.flashNoteFolder ?? '');
    const [error, setError] = useState('');
    const [warning, setWarning] = useState(false);
    const [busy, setBusy] = useState(false);
    const label = t('settings.cloudProvider.webdav.flashNoteFolder');

    const save = async () => {
        if (busy) return;
        const path = parseWebDavFolder(draft);
        const { webDavConfig } = useSettingsStore.getState();
        if (path === undefined) {
            setError(t('settings.error.validation'));
            return;
        }

        if (path !== (webDavConfig.flashNoteFolder ?? '')) {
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
