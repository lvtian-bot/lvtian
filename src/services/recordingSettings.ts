import * as SecureStore from 'expo-secure-store';
import { recordingRequest, recordingServer, requireCurrent } from './recordingServer';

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

function decode(value: unknown): RecordingSettings {
    const result = value as { configured: boolean; transcriptionModel: string; summaryModel: string };
    if (!result || typeof result.configured !== 'boolean' || typeof result.transcriptionModel !== 'string'
        || typeof result.summaryModel !== 'string') throw new Error('invalid_settings');
    return { apiKey: result.configured ? 'configured' : '', transcriptionModel: result.transcriptionModel, summaryModel: result.summaryModel };
}

export async function readRecordingSettings(target = recordingServer()) {
    if (!target) return { ...recordingDefaults };
    return recordingRequest(target, 'settings', decode);
}

export async function saveRecordingField(field: RecordingField, input: string, target = recordingServer()) {
    requireCurrent(target);
    const result = await recordingRequest(target, 'settings', decode, { field, input: input.trim() });
    // 旧凭据从不读取或自动转发。明确保存成功后移除对应的旧值。
    await Promise.resolve(SecureStore.deleteItemAsync('recording.' + field)).catch(() => undefined);
    return result[field];
}
