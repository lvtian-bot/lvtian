import type { Preview } from './bridge';
import { ImageTooLarge, type ChatFile, type ChatResources, type FileReference, type ImageFile } from './chatResources';
import { previewMode, TEXT_PREVIEW_LIMIT } from '../../src/utils/filePreview';

const imageLimit = 24 * 1024 * 1024;

export function webAddress(value: string) {
    if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\p{Cc}\\]/u.test(value)) return;
    try {
        const url = new URL(value);
        if (!url.username && !url.password) return url.href;
    } catch { return; }
}

export function downloadName(name: string) {
    const safe = name.replace(/[<>:"/\\|?*\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '_').trim().replace(/[ .]+$/, '');
    if (!safe) return 'download';
    return /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(safe) ? '_' + safe : safe;
}

// 原始路径、已预览的字节和保存位置均留在主进程。一次只处理当前查看器的文件。
export class Delivery {
    readonly request: string;
    private readonly resources: ChatResources;
    private readonly controller = new AbortController();
    private source?: ChatFile | ImageFile | Buffer;
    private name?: string;
    private saving = false;
    private destination?: string;

    constructor(request: string, resources: ChatResources) {
        this.request = request;
        this.resources = resources;
        resources.signal.addEventListener('abort', this.close, { once: true });
    }

    close = () => {
        this.resources.signal.removeEventListener('abort', this.close);
        this.controller.abort();
        this.source = undefined;
        this.destination = undefined;
    };

    async open(reference: FileReference): Promise<Preview> {
        const signal = this.controller.signal;
        const file = 'path' in reference ? await this.resources.resolve(reference, signal) : undefined;
        signal.throwIfAborted();
        let preview: Preview;
        if (!file || (/\.(png|jpe?g|webp|gif)$/i.test(file.name) && file.size <= imageLimit)) {
            try {
                const image = await this.resources.image(file ? { path: file.path } : reference, imageLimit, signal);
                const name = file?.name ?? 'image.' + image.extension;
                this.source = image.bytes;
                preview = { kind: 'image', name, body: 'data:' + image.mime + ';base64,' + image.bytes.toString('base64') };
            } catch (error) {
                // 原生图片只有归档编号，超出预览上限时在用户选好位置后按编号下载。
                if (!(error instanceof ImageTooLarge)) throw error;
                this.source = error.file;
                preview = { kind: 'download', name: 'image.' + error.extension };
            }
        } else if (previewMode(file) === 'text') {
            this.source = await this.resources.preview(file, TEXT_PREVIEW_LIMIT, signal);
            preview = { kind: 'text', name: file.name, body: this.source.toString('utf8') };
        } else {
            this.source = file;
            preview = { kind: 'download', name: file.name };
        }
        signal.throwIfAborted();
        this.name = downloadName(preview.name);
        return preview;
    }

    async save(choose: (name: string) => Promise<string | undefined>) {
        if (this.saving || !this.name || !this.source) return 'failed';
        this.saving = true;
        try {
            const destination = await choose(this.name);
            if (!destination || this.controller.signal.aborted) return 'cancelled';
            await this.resources.save(this.source, destination, this.controller.signal);
            if (this.controller.signal.aborted) return 'cancelled';
            this.destination = destination;
            return 'saved';
        } catch {
            return 'failed';
        } finally {
            this.saving = false;
        }
    }

    get savedPath() { return this.destination; }
}
