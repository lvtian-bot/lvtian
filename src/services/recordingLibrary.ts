import type { RecordingInfo } from '../../shared/recordingProtocol';
import { recordingFileName } from '../../server/src/recordingFormat';
import { recordingMonth } from '../utils/recordingTime';
import type { LocalRecording } from './FileSystemService';

export interface RecordingItem {
    id: string;
    startedAt: number;
    title: string;
    local?: LocalRecording;
    serverRecording?: RecordingInfo;
    upload?: { server: string };
    download?: { server: string; recording: RecordingInfo };
}

export type RecordingDownload = NonNullable<RecordingItem['download']>;

export function localItem(local: LocalRecording): RecordingItem {
    return { id: local.id, title: local.title, startedAt: local.startedAt, local };
}

export function mergeRecordingLibrary(locals: LocalRecording[], rows: RecordingInfo[], scope: string): RecordingItem[] {
    // 原有列表以年月和完整文件名配对。内容及版本在实际下载、释放本机空间和删除时单独核验。
    const remaining = new Map(rows.map(row => [row.month + '/' + recordingFileName(row), row]));
    const ids = new Set(locals.map(local => local.id));
    const result = locals.map(local => {
        const item = localItem(local);
        const key = recordingMonth(local.startedAt) + '/' + recordingFileName(local);
        const row = remaining.get(key);
        if (row) {
            item.serverRecording = row;
            remaining.delete(key);
        } else {
            item.upload = { server: scope };
        }
        return item;
    });
    for (const row of remaining.values()) {
        const prefix = String(row.startedAt).padStart(13, '0') + '-';
        let id = prefix + row.id.slice(0, 16);
        if (ids.has(id)) id = prefix + row.id.slice(16, 32);
        ids.add(id);
        result.push({ id, title: row.title, startedAt: row.startedAt, download: { server: scope, recording: row } });
    }
    return result.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
}

// 同一版本的音频信息固定，处理完成后总结标题可以变化。
export function sameRecordingList(before: RecordingItem[], after: RecordingItem[]) {
    return before.length === after.length && before.every((item, index) => {
        const next = after[index];
        return item.id === next.id && item.startedAt === next.startedAt && item.title === next.title
            && item.local?.uri === next.local?.uri && item.local?.extension === next.local?.extension
            && item.upload?.server === next.upload?.server
            && item.serverRecording?.id === next.serverRecording?.id
            && item.serverRecording?.extension === next.serverRecording?.extension
            && item.serverRecording?.summaryTitle === next.serverRecording?.summaryTitle
            && item.download?.recording.id === next.download?.recording.id
            && item.download?.recording.extension === next.download?.recording.extension
            && item.download?.recording.summaryTitle === next.download?.recording.summaryTitle;
    });
}
