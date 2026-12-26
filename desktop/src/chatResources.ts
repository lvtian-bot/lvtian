import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ToolCallState } from '../../shared/chatProtocol';

export type FileReference = { path: string } | { id: string };
export type ToolDetail = Pick<ToolCallState, 'input' | 'output'>;
export type ChatFile = { path: string; name: string; size: number };

export type ImageFile = { id: string; mime: string; size: number };

export class ImageTooLarge extends Error {
    readonly file: ImageFile;
    readonly extension: string;

    constructor(file: ImageFile, extension: string) {
        super('image exceeds preview limit');
        this.file = file;
        this.extension = extension;
    }
}

type Resource = '/api/recordings/audio' | '/api/chat/tool-detail' | '/api/chat/file' | '/api/chat/image' | '/api/files/download';
const imageTypes = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif']]);

function validText(value: unknown): value is string {
    return typeof value === 'string' && !!value.trim() && !/[\0\r\n]/.test(value);
}

function timeout(ms: number, cancel?: AbortSignal) {
    const deadline = AbortSignal.timeout(ms);
    return cancel ? AbortSignal.any([deadline, cancel]) : deadline;
}

function contentLength(response: Response) {
    const raw = response.headers.get('content-length');
    const encoding = response.headers.get('content-encoding');
    if ((encoding && encoding !== 'identity') || !raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
        response.body?.cancel().catch(() => {});
        throw new Error('invalid size');
    }
    return Number(raw);
}

// 每个已完成同步的连接独享一个实例。切换服务或工作区时，连同正在读取的响应体一起取消。
export class ChatResources {
    private readonly lifetime = new AbortController();
    readonly signal = this.lifetime.signal;
    private readonly base: string;
    private readonly token: string;
    private readonly refresh: () => void;

    constructor(base: string, token: string, refresh: () => void) {
        this.base = base;
        this.token = token;
        this.refresh = refresh;
    }

    close() { this.lifetime.abort(); }

    private async get(route: Resource, params: Record<string, string>, signal: AbortSignal) {
        this.signal.throwIfAborted();
        const response = await fetch(this.base + route + '?' + new URLSearchParams(params), {
            headers: { Authorization: 'Bearer ' + this.token, 'Accept-Encoding': 'identity' }, redirect: 'error',
            signal: AbortSignal.any([this.signal, signal]),
        });
        if (response.status !== 200) {
            await response.body?.cancel();
            if (response.status === 401 && !this.signal.aborted) this.refresh();
            throw new Error('resource unavailable');
        }
        return response;
    }

    async audio(id: string, size: number) {
        if (typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id) || !Number.isSafeInteger(size)
            || size <= 0 || size > 256 * 1024 * 1024) throw new Error('invalid audio');
        const response = await this.get('/api/recordings/audio', { id }, AbortSignal.timeout(300000));
        if (contentLength(response) !== size) {
            await response.body?.cancel();
            throw new Error('audio changed');
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        this.signal.throwIfAborted();
        if (bytes.length !== size) throw new Error('incomplete audio');
        return bytes;
    }

    async tool(messageId: string, toolId: string): Promise<ToolDetail> {
        if (!validText(messageId) || !validText(toolId)) throw new Error('invalid reference');
        const response = await this.get('/api/chat/tool-detail', { messageId, toolId }, AbortSignal.timeout(15000));
        const { input, output } = await response.json() as ToolDetail;
        this.signal.throwIfAborted();
        if ((input !== undefined && (!input || typeof input !== 'object' || Array.isArray(input)))
            || (output !== undefined && typeof output !== 'string')) throw new Error('invalid tool detail');
        return { input, output };
    }

    async image(reference: FileReference, limit: number, cancel?: AbortSignal) {
        const query: Record<string, string> = {};
        if ('id' in reference) {
            if (typeof reference.id !== 'string' || !/^[a-f0-9]{64}$/.test(reference.id)) throw new Error('invalid image');
            query.id = reference.id;
        } else {
            if (!validText(reference.path)) throw new Error('invalid reference');
            query.path = reference.path;
        }
        const response = await this.get('/api/chat/image', query, timeout(30000, cancel));
        const mime = response.headers.get('content-type') ?? '';
        const extension = imageTypes.get(mime);
        const size = contentLength(response);
        if (!extension || size > limit) {
            await response.body?.cancel();
            if (extension && 'id' in reference) {
                throw new ImageTooLarge({ id: reference.id, mime, size }, extension);
            }
            throw new Error('invalid image');
        }
        const bytes = Buffer.from(await response.arrayBuffer());
        this.signal.throwIfAborted();
        if (bytes.length !== size) throw new Error('incomplete image');
        return { mime, extension, bytes };
    }

    async resolve(reference: { path: string }, cancel?: AbortSignal): Promise<ChatFile> {
        if (!validText(reference.path)) throw new Error('invalid reference');
        const response = await this.get('/api/chat/file', { path: reference.path }, timeout(15000, cancel));
        const { name, path, size } = await response.json() as ChatFile;
        this.signal.throwIfAborted();
        if (!validText(name) || !validText(path) || !Number.isSafeInteger(size) || size < 0) throw new Error('invalid file');
        return { name, path, size };
    }

    private async read(file: ChatFile | ImageFile, signal: AbortSignal) {
        const response = 'id' in file
            ? await this.get('/api/chat/image', { id: file.id }, signal)
            : await this.get('/api/files/download', { path: file.path }, signal);
        if (!response.body || contentLength(response) !== file.size
            || ('id' in file && response.headers.get('content-type') !== file.mime)) {
            await response.body?.cancel();
            throw new Error('file changed');
        }
        return response;
    }

    async preview(file: ChatFile, limit: number, cancel?: AbortSignal) {
        if (file.size > limit) throw new Error('preview too large');
        const response = await this.read(file, timeout(30000, cancel));
        const bytes = Buffer.from(await response.arrayBuffer());
        this.signal.throwIfAborted();
        if (bytes.length !== file.size) throw new Error('incomplete file');
        return bytes;
    }

    async save(file: ChatFile | ImageFile | Buffer, destination: string, cancel: AbortSignal) {
        const signal = AbortSignal.any([this.signal, cancel, AbortSignal.timeout(10 * 60_000)]);
        const size = Buffer.isBuffer(file) ? file.length : file.size;
        const source = Buffer.isBuffer(file) ? Readable.from([file]) : (await this.read(file, signal)).body!;
        await saveStream(destination, source, size, signal);
    }
}

export function saveBytes(destination: string, bytes: Buffer) {
    return saveStream(destination, Readable.from([bytes]), bytes.length, AbortSignal.timeout(60000));
}

async function saveStream(destination: string, source: Readable | NonNullable<Response['body']>, size: number, signal: AbortSignal) {
    // 只有完整写入后才替换用户选定的文件，失败或取消不触碰原件。
    const part = join(dirname(destination), '.lvtian-' + randomUUID() + '.part');
    try {
        const output = createWriteStream(part, { flags: 'wx', mode: 0o600 });
        await pipeline(source, output, { signal });
        signal.throwIfAborted();
        if (output.bytesWritten !== size) throw new Error('incomplete file');
        await rename(part, destination);
    } finally {
        await rm(part, { force: true });
    }
}
