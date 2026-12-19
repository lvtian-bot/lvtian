import type { RecordingInfo } from '../../shared/recordingProtocol';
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

export function localItem(local: LocalRecording): RecordingItem {
    return { id: local.id, title: local.title, startedAt: local.startedAt, local };
}

export function mergeRecordingLibrary(locals: LocalRecording[], rows: RecordingInfo[], bindings: Map<string, string>,
    scope: string): RecordingItem[] {
    const remaining = new Map(rows.map(row => [row.id, row]));
    const result = locals.map(local => {
        const item = localItem(local);
        const row = remaining.get(bindings.get(local.id) ?? '');
        if (row) {
            item.serverRecording = row;
            remaining.delete(row.id);
        } else {
            item.upload = { server: scope };
        }
        return item;
    });
    for (const row of remaining.values()) {
        const id = String(row.startedAt).padStart(13, '0') + '-' + row.id.slice(0, 16);
        result.push({ id, title: row.title, startedAt: row.startedAt, download: { server: scope, recording: row } });
    }
    return result.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
}

// 清单按内容寻址。同一 ID 的音频信息固定，处理完成后总结标题可以变化。
export function sameRecordingList(before: RecordingItem[], after: RecordingItem[]) {
    return before.length === after.length && before.every((item, index) => {
        const next = after[index];
        return item.id === next.id && item.startedAt === next.startedAt && item.title === next.title
            && item.local?.uri === next.local?.uri && item.upload?.server === next.upload?.server
            && item.serverRecording?.id === next.serverRecording?.id
            && item.serverRecording?.summaryTitle === next.serverRecording?.summaryTitle
            && item.download?.recording.id === next.download?.recording.id
            && item.download?.recording.summaryTitle === next.download?.recording.summaryTitle;
    });
}
