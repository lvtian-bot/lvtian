import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SettingsChoice, SettingsFieldInput, SettingsGroup, SettingsRow, SettingsToast, useSettingsToast } from '../components/settings';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';
import { WebDavFolderEditor } from '../components/settings/WebDavFolderEditor';
import { pageCardStyles } from '../components/pageCardStyles';
import { readRecordingSettings, recordingDefaults, saveRecordingField, summaryModels, type RecordingField } from '../services/recordingSettings';
import { useAssistantStore } from '../store/useAssistantStore';
import { recordingScope, recordingServer } from '../services/recordingServer';
import { useSettingsStore } from '../store/useSettingsStore';
import { useAppColors, themedStyles } from '../utils/appearance';

export function RecordingSettingsScreen() {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const { toast, showToast } = useSettingsToast();
    const scope = useAssistantStore(recordingScope);
    const [target, setTarget] = useState(recordingServer);
    const folder = useSettingsStore(state => state.webDavConfig.recordingFolder);
    const [values, setValues] = useState(recordingDefaults);
    const [field, setField] = useState<RecordingField | 'folder'>();
    const [draft, setDraft] = useState('');
    const [preset, setPreset] = useState<string>();
    const input = field === 'summaryModel' && preset ? preset : draft;
    const [busy, setBusy] = useState(true);
    const [error, setError] = useState('');
    useEffect(() => {
        let current = true;
        const server = recordingServer();
        setTarget(server);
        setField(undefined);
        setDraft('');
        setValues(recordingDefaults);
        setBusy(true);
        readRecordingSettings(server).then(value => { if (current) setValues(value); },
            () => { if (current) showToast(t('settings.failure')); }).finally(() => { if (current) setBusy(false); });
        return () => { current = false; };
    }, [showToast, t, scope]);

    const close = () => { setField(undefined); setPreset(undefined); setDraft(''); setError(''); };
    const save = async () => {
        if (!field || field === 'folder' || busy) return;
        if (field !== 'apiKey' && input.trim() && !/^[\w.-]+$/.test(input.trim())) {
            setError(t('settings.error.validation'));
            return;
        }
        setBusy(true);
        try {
            if (!target || target.scope !== scope) throw new Error('missing_server');
            const value = await saveRecordingField(field, input, target);
            setValues(previous => ({ ...previous, [field]: value }));
            close();
        } catch {
            setError(t('settings.failure'));
        } finally {
            setBusy(false);
        }
    };
    return (
        <ScrollView style={styles.screen} contentContainerStyle={[pageCardStyles(colors).pageInset, styles.content]}>
            <SettingsGroup>
                <SettingsRow title={t('settings.cloudProvider.webdav.recordingFolder')} icon="folder-outline"
                    value={folder} onPress={() => setField('folder')} last />
            </SettingsGroup>
            <SettingsGroup>
                {(['apiKey', 'transcriptionModel', 'summaryModel'] as const).map(item => (
                    <SettingsRow key={item} title={t(`recordings.${item}`)}
                        icon={item === 'apiKey' ? 'key-outline' : item === 'summaryModel' ? 'text-box-outline' : 'microphone-outline'}
                        value={item === 'apiKey' && values[item] ? t('assistant.valueSet') : values[item]}
                        last={item === 'summaryModel'} onPress={() => {
                            if (busy) return;
                            setField(item);
                            const current = item === 'summaryModel' ? summaryModels.find(model => model.id === values[item]) : undefined;
                            setPreset(current?.id);
                            setDraft(current || item === 'apiKey' ? '' : values[item]);
                        }} />
                ))}
            </SettingsGroup>
            {field === 'folder' ? <WebDavFolderEditor field="recordingFolder" onClose={close} /> : field && (
                <SettingsEditSheet title={t(`recordings.${field}`)} onClose={close} onConfirm={save} busy={busy} error={error}>
                    {field === 'summaryModel' && (
                        <>
                            {summaryModels.map(model => (
                                <SettingsChoice key={model.id} disabled={busy} selected={preset === model.id}
                                    title={model.id === recordingDefaults.summaryModel
                                        ? t('recordings.defaultModel', { model: model.title }) : model.title}
                                    onPress={() => { setPreset(model.id); setError(''); }} />
                            ))}
                            <SettingsChoice title={t('recordings.customModel')} disabled={busy} selected={!preset}
                                onPress={() => { setPreset(undefined); setError(''); }} />
                        </>
                    )}
                    {!preset && (
                        <SettingsFieldInput label={t(`recordings.${field}`)} value={draft} autoFocus editable={!busy}
                            secure={field === 'apiKey'} allowReveal={false} placeholder={recordingDefaults[field]}
                            onChangeText={value => { setDraft(value); setError(''); }} />
                    )}
                </SettingsEditSheet>
            )}
            <SettingsToast message={toast} />
        </ScrollView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { paddingVertical: 16, gap: 16 },
}));
