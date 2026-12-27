import { useEffect, useRef, useState } from 'react';
import type { Workspace } from '../bridge';
import { request } from '../client';
import type { Row } from './library';

function readDuration(blob: Blob, signal: AbortSignal) {
    return new Promise<number>(resolve => {
        const audio = new Audio();
        const url = URL.createObjectURL(blob);
        const finish = () => {
            const ms = audio.duration * 1000;
            clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            audio.onloadedmetadata = audio.onerror = null;
            audio.removeAttribute('src');
            audio.load();
            URL.revokeObjectURL(url);
            resolve(Number.isFinite(ms) ? ms : 0);
        };
        const timer = setTimeout(finish, 5000);
        signal.addEventListener('abort', finish);
        audio.preload = 'metadata';
        audio.onloadedmetadata = audio.onerror = finish;
        audio.src = url;
    });
}

// 本机与云端分别串行补齐，云端只读取时长，不为列表下载音频。
export function useDurations(rows: [string, Row][], target: Workspace, visible: boolean, online: boolean) {
    const known = useRef(new Map<string, number>());
    const [values, setValues] = useState(known.current);
    useEffect(() => {
        if (!visible) return;
        const controller = new AbortController();
        const load = async (local: boolean) => {
            for (const [id, row] of rows) {
                if (controller.signal.aborted) return;
                if (!!row.local !== local || known.current.has(id)) continue;
                let ms = 0;
                if (row.local) ms = await readDuration(row.local.blob, controller.signal);
                else {
                    const result = await request<{ id: string; duration: number }>(target,
                        '/api/recordings/duration?id=' + id).catch(() => undefined);
                    if (result?.id === id && Number.isSafeInteger(result.duration)) ms = result.duration;
                }
                if (!controller.signal.aborted && ms > 0) {
                    known.current.set(id, ms);
                    setValues(new Map(known.current));
                }
            }
        };
        load(true);
        if (online) load(false);
        return () => controller.abort();
    }, [rows, target, visible, online]);
    return values;
}
