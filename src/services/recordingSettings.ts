import * as SecureStore from 'expo-secure-store';

export const recordingDefaults = {
    apiKey: '',
    transcriptionModel: 'qwen-audio-3.1-asr-flash-filetrans',
    summaryModel: 'qwen3.7-plus',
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
