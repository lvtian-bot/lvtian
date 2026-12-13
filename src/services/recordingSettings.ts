import * as SecureStore from 'expo-secure-store';

export const summaryModels = [
    { id: 'qwen3.8-flash', title: 'Qwen3.8-Flash' },
    { id: 'qwen3.7-plus', title: 'Qwen3.7-Plus' },
    { id: 'qwen3.8-max', title: 'Qwen3.8-Max' },
    { id: 'qwen4-max', title: 'Qwen4-Max' },
] as const;

interface RecordingSettings {
    apiKey: string;
    transcriptionModel: string;
    summaryModel: string;
}

export const recordingDefaults: RecordingSettings = {
    apiKey: '',
    transcriptionModel: 'qwen-audio-3.1-asr-flash-filetrans',
    summaryModel: summaryModels[0].id,
};
export type RecordingField = keyof typeof recordingDefaults;

export async function readRecordingSettings() {
    const values = { ...recordingDefaults };
    for (const field of Object.keys(values) as RecordingField[]) {
        values[field] = await SecureStore.getItemAsync('recording.' + field) || values[field];
    }
    return values;
}

export async function saveRecordingField(field: RecordingField, input: string) {
    const value = input.trim();
    const name = 'recording.' + field;
    if (!value || value === recordingDefaults[field]) await SecureStore.deleteItemAsync(name);
    else await SecureStore.setItemAsync(name, value);
    return value || recordingDefaults[field];
}
