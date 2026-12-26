import { lstat, open, readdir } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { optionalRecordingExtension, recordingFileName, splitRecordingFileName } from './recordingFormat.js';

export async function inspect(file: string) {
    try { return await lstat(file, { bigint: true }); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
}

export function version(info: NonNullable<Awaited<ReturnType<typeof inspect>>>) {
    return [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs].join(':');
}

export interface DirectoryRecording {
    title: string;
    month: string;
    startedAt: number;
    size: number;
    version: string;
    extension?: string;
    transcript?: string;
    summary?: string;
}

function recordingDate(title: string, month: string, modifiedAt: number) {
    const [year, m] = month.split('/').map(Number);
    const matches = (date: Date) => date.getFullYear() === year && date.getMonth() + 1 === m;
    if (/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/.test(title)) {
        const date = new Date(title.slice(0, 10) + 'T' + title.slice(11).replace(/-/g, ':'));
        if (matches(date)) return date.getTime();
    }
    return matches(new Date(modifiedAt)) ? modifiedAt : new Date(year, m - 1, 1).getTime();
}

// 原文优先按全名匹配。再从末尾逐个去掉连字符后缀，最长的录音名优先。
export async function readMonth(dir: string, month: string) {
    const rows = new Map<string, DirectoryRecording>();
    const byStem = new Map<string, DirectoryRecording[]>();
    const notes: string[] = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        if (/^.+\.md$/.test(entry.name)) {
            notes.push(entry.name);
            continue;
        }
        const parsed = splitRecordingFileName(entry.name);
        if (!parsed || !validTitle(parsed.title)) continue;
        const info = await inspect(path.join(dir, entry.name));
        if (!info?.isFile() || info.nlink !== 1n || info.size <= 0n) continue;
        const startedAt = recordingDate(parsed.title, month, Number(info.mtimeMs));
        if (startedAt <= 0 || startedAt >= 1e13) continue;
        const extension = optionalRecordingExtension(parsed.extension);
        const row: DirectoryRecording = {
            title: parsed.title, month, size: Number(info.size), startedAt, version: version(info),
            ...(extension ? { extension } : {}),
        };
        rows.set(entry.name, row);
        const owners = byStem.get(parsed.title);
        if (owners) owners.push(row);
        else byStem.set(parsed.title, [row]);
    }
    const ambiguous = new Set<string>();
    for (const name of notes) {
        const stem = name.slice(0, -3);
        for (let end = stem.length; end > 0; end = stem.lastIndexOf('-', end - 1)) {
            const owners = byStem.get(stem.slice(0, end));
            if (!owners) continue;
            // 同月存在同名但不同格式的录音时，不猜选共享文稿归属。
            if (owners.length > 1) break;
            const owner = owners[0];
            if (end === stem.length) owner.transcript = name;
            else if (owner.summary) ambiguous.add(recordingFileName(owner));
            else owner.summary = name;
            break;
        }
    }
    for (const fileName of ambiguous) delete rows.get(fileName)!.summary;
    return rows;
}

export function validTitle(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= 80 && value !== '.' && value !== '..'
        && !/[/\\:*?"<>|%#\x00-\x1f]/.test(value);
}

export async function* directoryRecordings(root: string) {
    if (!(await inspect(root))?.isDirectory()) return;
    for (const year of await readdir(root, { withFileTypes: true })) {
        if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) continue;
        const yearDir = path.join(root, year.name);
        for (const month of await readdir(yearDir, { withFileTypes: true })) {
            if (!month.isDirectory() || !/^(0[1-9]|1[0-2])$/.test(month.name)) continue;
            const dir = path.join(yearDir, month.name);
            const rows = await readMonth(dir, year.name + '/' + month.name);
            for (const row of rows.values()) yield { dir, row };
        }
    }
}

export async function readDocument(dir: string, name?: string) {
    if (!name) return;
    const file = path.join(dir, name);
    const info = await inspect(file);
    if (!info?.isFile() || info.nlink !== 1n || info.size > 12 * 1024 * 1024) return;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
        if (version(await handle.stat({ bigint: true })) !== version(info)) return;
        return await handle.readFile('utf8');
    } finally { await handle.close(); }
}
