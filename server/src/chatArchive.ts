import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { AssistantMessage, ChatAttachment } from './protocol.js';

export function digest(bytes: Buffer): string {
    return createHash('sha256').update(bytes).digest('hex');
}

export function syncDirectory(dir: string): void {
    if (process.platform === 'win32') return;
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

export function privateDirectory(parent: string, name: string): string {
    const dir = path.join(parent, name);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { mode: 0o700 });
        syncDirectory(parent);
    }
    if (!fs.lstatSync(dir).isDirectory()) throw new Error('unsafe_chat_directory');
    return dir;
}

export function regularFile(file: string): void {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafe_chat_file');
}

export function publishFile(file: string, content: Buffer | string): void {
    const dir = path.dirname(file);
    const tmp = path.join(dir, randomUUID() + '.tmp');
    try {
        fs.writeFileSync(tmp, content, { mode: 0o600, flag: 'wx', flush: true });
        fs.renameSync(tmp, file);
        syncDirectory(dir);
    } finally { fs.rmSync(tmp, { force: true }); }
}

export interface ArchivedAttachment extends Omit<ChatAttachment, 'content' | 'data'> {
    textId?: string;
    binaryId?: string;
    byteLength?: number;
}

export class ChatArchive {
    readonly directory: string;
    readonly attachments: string;

    constructor(readonly workspace: string) {
        fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
        this.directory = privateDirectory(privateDirectory(workspace, '.lvtian'), 'chat');
        this.attachments = privateDirectory(this.directory, 'attachments');
    }

    file(id: string): string {
        if (!/^[a-f0-9]{64}$/.test(id) || !fs.lstatSync(this.attachments).isDirectory()) throw new Error('invalid_chat_asset');
        return path.join(this.attachments, id);
    }

    read(id: string): Buffer {
        const target = this.file(id);
        regularFile(target);
        const bytes = fs.readFileSync(target);
        if (digest(bytes) !== id) throw new Error('damaged_chat_asset');
        return bytes;
    }

    save(bytes: Buffer): string {
        const id = digest(bytes);
        const target = this.file(id);
        if (fs.existsSync(target)) this.read(id);
        else publishFile(target, bytes);
        return id;
    }

    storeAttachment({ name, type, mimeType, size, data, content }: ChatAttachment): ArchivedAttachment {
        const result: ArchivedAttachment = { name, type, mimeType, size };
        if (data !== undefined) {
            const bytes = Buffer.from(data, 'base64');
            if (bytes.toString('base64').replace(/=+$/, '') !== data.replace(/=+$/, '')) throw new Error('invalid_chat_attachment');
            result.binaryId = this.save(bytes);
            result.byteLength = bytes.length;
        }
        if (content !== undefined) {
            const bytes = Buffer.from(content);
            result.textId = this.save(bytes);
            result.byteLength ??= bytes.length;
        }
        return result;
    }

    restoreAttachment({ textId, binaryId, byteLength: _length, ...metadata }: ArchivedAttachment, strict: boolean): ChatAttachment {
        try {
            return { ...metadata, ...(textId && { content: this.read(textId).toString() }),
                ...(binaryId && { data: this.read(binaryId).toString('base64') }) };
        } catch (error) {
            if (strict) throw error;
            // 文件缺失不能使同一页的文字记录也无法读取。
            return metadata;
        }
    }
}

// 只登记交付协议中的绝对路径。保留原文与 UTF-16 锚点，换机时仅投影变动的目标。
function sourceLine(raw: string) {
    const match = /#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(raw);
    if (!match) return '';
    const end = Number(match[2] ?? match[1]);
    return Number.isSafeInteger(end) && end >= Number(match[1]) ? match[0] : '';
}
export interface WorkspaceLink { start: number; end: number; relative: string }
export function workspaceLinks(content: string, workspace: string): WorkspaceLink[] {
    const links: WorkspaceLink[] = [];
    for (const match of content.matchAll(/\]\(\s*(?:<([^>\r\n]+)>|([^\s)]+))\s*\)/g)) {
        // Keep line references outside the path span, including for archived outbox files.
        const href = match[1] ?? match[2];
        const raw = href.slice(0, href.length - sourceLine(href).length);
        let target: string;
        try { target = decodeURIComponent(raw.replace(/^(?:file:\/\/(?:localhost)?|sandbox:)(?=\/)/i, '')); }
        catch { continue; }
        if (process.platform === 'win32') target = target.replace(/^\/(?=[A-Za-z]:\/)/, '');
        if (!path.isAbsolute(target) || /[\0\r\n]/.test(target) || /^[\\/]{2}/.test(target)) continue;
        const relative = path.relative(workspace, target);
        if (!relative || path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep)) continue;
        const start = match.index + match[0].indexOf(raw);
        links.push({ start, end: start + raw.length, relative: relative.split(path.sep).join('/') });
    }
    return links;
}

export function relocateLinks(message: AssistantMessage, links: WorkspaceLink[], workspace: string): void {
    if (!links.length) return;
    let content = '';
    let last = 0;
    const offsets: { end: number; shift: number }[] = [];
    for (const { start, end, relative } of links) {
        if (relative.split('/').includes('..') || path.isAbsolute(relative)) continue;
        const target = path.join(workspace, relative).split(path.sep).join('/');
        const original = message.content.slice(start, end);
        try { if (decodeURIComponent(original) === target) continue; } catch { continue; }
        // Existing rows include the decoded fragment in relative. Only the original distinguishes #L32 from %23L32.
        const suffix = sourceLine(original);
        if (!target.endsWith(suffix)) continue;
        const file = target.slice(0, target.length - suffix.length);
        const url = file.split('/').map((part, i) => !i && /^[A-Za-z]:$/.test(part) ? part : encodeURIComponent(part)).join('/') + suffix;
        content += message.content.slice(last, start) + url;
        last = end;
        offsets.push({ end, shift: url.length - original.length });
    }
    if (!last) return;
    message.content = content + message.content.slice(last);
    for (const list of [message.replyImages, message.toolCallPositions, message.supplementBoundaries]) {
        for (const anchor of list ?? []) {
            anchor.textOffset += offsets.reduce((n, change) => n + (change.end <= anchor.textOffset ? change.shift : 0), 0);
        }
    }
}
