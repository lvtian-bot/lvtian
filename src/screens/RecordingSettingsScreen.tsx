import React, { useState } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { useTranslation } from 'react-i18next';
import { SettingsChoice, SettingsFieldInput, SettingsGroup, SettingsRow } from '../components/settings';
import { SettingsEditSheet } from '../components/settings/SettingsEditSheet';
import { pageCardStyles } from '../components/pageCardStyles';
import { readRecordingSettings, recordingDefaults, saveRecordingField, summaryModels, type RecordingField } from '../services/recordingSettings';
import { useAssistantStore } from '../store/useAssistantStore';
import { recordingScope, recordingServer } from '../services/recordingServer';
import { useAppColors, themedStyles } from '../utils/appearance';
import { usePageRefresh } from '../hooks/usePageRefresh';
import { usePageFeedback, useRefreshTitle } from '../components/TabRefreshIndicator';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../types/navigation';

interface Props { navigation: NativeStackNavigationProp<RootStackParamList, 'RecordingSettings'> }

export function RecordingSettingsScreen({ navigation }: Props) {
    const scope = useAssistantStore(recordingScope);
    return <Settings key={scope} navigation={navigation} />;
}

function Settings({ navigation }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const [target] = useState(recordingServer);
    const [values, setValues] = useState<typeof recordingDefaults>();
    const [field, setField] = useState<RecordingField>();
    const [draft, setDraft] = useState('');
    const [preset, setPreset] = useState<string>();
    const input = field === 'summaryModel' && preset ? preset : draft;
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState('');
    const page = usePageRefresh(target?.scope ?? '', async signal => {
        const next = await readRecordingSettings(target);
        if (!signal.aborted) setValues(next);
    }, !saving);
    const busy = saving || page.busy;
    const feedback = usePageFeedback({ ...page, offline: !!target && page.offline, hasData: !!values, onRefresh: () => page.refresh() });
    useRefreshTitle(navigation, feedback.indicator);

    const close = () => { setField(undefined); setPreset(undefined); setDraft(''); setError(''); };
    const save = async () => {
        if (!field || busy) return;
        if (field !== 'apiKey' && input.trim() && !/^[\w.-]+$/.test(input.trim())) {
            setError(t('settings.error.validation'));
            return;
        }
        setSaving(true);
        try {
            if (!target || target.scope !== recordingServer()?.scope) throw new Error('missing_server');
            const value = await saveRecordingField(field, input, target);
            setValues(previous => previous && ({ ...previous, [field]: value }));
            close();
        } catch {
            setError(t('settings.failure'));
        } finally {
            setSaving(false);
        }
    };
    if (!values) return feedback.emptyError;
    return (
        <ScrollView style={styles.screen} contentContainerStyle={[pageCardStyles(colors).pageInset, styles.content]}>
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
            {field && (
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
        </ScrollView>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    screen: { flex: 1, backgroundColor: colors.background },
    content: { paddingVertical: 16, gap: 16 },
}));
