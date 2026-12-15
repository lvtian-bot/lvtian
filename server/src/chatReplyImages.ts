import { ChatArchive, regularFile } from './chatArchive.js';
import fs from 'node:fs';
import type { ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { FileManager } from './fileManager.js';

export interface ChatReplyImage {
    data: string;
    mimeType: string;
}

function detectImageType(bytes: Buffer): string | undefined {
    if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
    if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
    const gif = bytes.toString('ascii', 0, 6);
    if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
    return undefined;
}

export class ChatReplyImages {
    private readonly archive: ChatArchive;

    constructor(workspace: string, private readonly files: FileManager,
        private readonly outgoing?: (path: string) => string | undefined) {
        this.archive = new ChatArchive(workspace);
    }

    public save({ data, mimeType }: ChatReplyImage): string {
        const bytes = Buffer.from(data, 'base64');
        if (detectImageType(bytes) !== mimeType) throw new Error('invalid_reply_image');

        return this.archive.save(bytes);
    }

    /** Uses the existing authenticated file boundary for Markdown workspace references. */
    public async serve(res: ServerResponse, query: URLSearchParams): Promise<void> {
        const id = query.get('id');
        const reference = query.get('path') ?? '';
        if (id !== null ? !/^[a-f0-9]{64}$/.test(id) || query.has('path') : !reference || reference.includes('\0')) {
            res.writeHead(400).end();
            return;
        }

        try {
            const file = path.resolve(this.files.getSystemInfo().workspaceDir, reference);
            const target = id !== null ? this.archive.file(id)
                : await this.files.resolveAndValidatePath(this.outgoing?.(file) ?? file);
            if (id !== null) regularFile(target);
            // Opening with O_NONBLOCK avoids a wait if a path is replaced with a FIFO.
            const handle = await fs.promises.open(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
            try {
                const stat = await handle.stat();
                const header = Buffer.alloc(12);
                const { bytesRead } = stat.isFile()
                    ? await handle.read(header, 0, header.length, 0)
                    : { bytesRead: 0 };
                const mimeType = detectImageType(header.subarray(0, bytesRead));
                if (!mimeType) {
                    res.writeHead(415).end();
                    return;
                }
                res.writeHead(200, {
                    'Content-Type': mimeType,
                    'Content-Length': stat.size,
                    'Cache-Control': 'private, no-store',
                    'X-Content-Type-Options': 'nosniff',
                });
                await pipeline(handle.createReadStream({ autoClose: false, start: 0, end: stat.size - 1 }), res);
            } finally {
                await handle.close();
            }
        } catch (error: unknown) {
            if (res.headersSent || res.destroyed) return;
            const code = (error as NodeJS.ErrnoException).code;
            res.writeHead(code === 'EACCES' || code === 'EPERM' || code === 'OUT_OF_BOUNDS' || code === 'SYMLINK_ESCAPE'
                ? 403 : code === 'ENOENT' || code === 'ENOTDIR' ? 404 : 500).end();
        }
    }
}
