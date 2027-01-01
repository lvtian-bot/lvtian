import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse } from 'yaml';

export const quarterPattern = /^\d{4}Q[1-4]$/;
// eslint-disable-next-line no-control-regex -- 同 Web Clipper，拒绝隐藏文件、路径分隔符和控制字符。
const filePattern = /^(?!\.)[^/\\:\u0000-\u001f\u007f\ud800-\udfff]+\.md$/u;

export function isClipWeek(quarter: string, week: string): boolean {
    if (!quarterPattern.test(quarter) || !/^\d{8}$/.test(week) || week.startsWith('0000')) return false;
    const date = `${week.slice(0, 4)}-${week.slice(4, 6)}-${week.slice(6)}`;
    const time = Date.parse(date);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date
        && quarter === `${week.slice(0, 4)}Q${Math.ceil(Number(week.slice(4, 6)) / 3)}`;
}

export function isMomentId(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    const folders = value.split('/');
    const file = folders.pop()!;
    return filePattern.test(file) && Buffer.byteLength(file) <= 255
        && (!folders.length || (folders.length === 2 && isClipWeek(folders[0], folders[1])));
}

function publicSource(source: string): string | undefined {
    if (!/^https?:\/\/[^\s]+$/i.test(source)) return;
    try {
        const url = new URL(source);
        if (url.username || url.password) return;
        url.search = '';
        url.hash = '';
        return url.href;
    } catch { return; }
}

function captureTime(created: unknown, fallback: number): number {
    if (typeof created !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(created)) return fallback;
    const calendarDate = Date.parse(created.slice(0, 10));
    const clippedAt = Date.parse(created.length === 10 ? created + 'T00:00:00' : created);
    return Number.isFinite(clippedAt) && Number.isFinite(calendarDate)
        && new Date(calendarDate).toISOString().slice(0, 10) === created.slice(0, 10) ? clippedAt : fallback;
}

// 只匹配第一段文件头；不可回溯到正文中的另一份模板。
const frontMatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/;
export function hasClipHeader(text: string): boolean {
    return frontMatter.test(text);
}

export function clipHeader(text: string, fallback: number) {
    const header = frontMatter.exec(text);
    if (!header) return null;
    const raw = header[1];
    let metadata: unknown;
    try { metadata = parse(raw, { maxAliasCount: 0 }); } catch { return null; }
    if (!metadata || typeof metadata !== 'object' || !('note_type' in metadata)
        || metadata.note_type !== '文献笔记' || !('source' in metadata) || typeof metadata.source !== 'string') return null;
    const sourceUrl = publicSource(metadata.source);
    if (!sourceUrl) return null;
    const rawRating = 'rating' in metadata ? metadata.rating : undefined;
    const rating = typeof rawRating === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(rawRating)
        ? Number(rawRating) : rawRating;
    return {
        offset: header[0].length,
        standard: /^note_type: "文献笔记"[ \t]*\r?$/m.test(raw)
            && /^source: "https?:\/\/[^\s"]+"[ \t]*\r?$/im.test(raw)
            && /^content_type: "(新闻报道|观点视角|知识教程)"[ \t]*\r?$/m.test(raw),
        sourceUrl,
        clippedAt: captureTime('created' in metadata ? metadata.created : undefined, fallback),
        ...(typeof rating === 'number' && Number.isFinite(rating) ? { rating } : {}),
    };
}

export function parseMoment(id: string, filePath: string, fileKey: string, content: string, fallback: number) {
    const header = clipHeader(content, fallback);
    if (!header) return null;
    const { offset, standard, ...fields } = header;
    const body = content.slice(offset);
    const heading = /^(?:[ \t]*\r?\n)*#[ \t]+总结提炼[ \t]*\r?\n/.exec(body);
    const section = heading ? body.slice(heading[0].length) : '';
    // 模板在分隔线前留两个空行、后留一个。缺模板的旧文献只读，不能把正文当摘要。
    const separator = /(?:^|\r?\n)(?:[ \t]*\r?\n){2}---[ \t]*\r?\n[ \t]*\r?\n/;
    const boundary = separator.exec(section);
    const editable = standard && !!boundary && !!section.slice(boundary.index + boundary[0].length).trim();
    const canRewrite = editable && !!boundary && !separator.test(section.slice(boundary.index + boundary[0].indexOf('---') + 3));
    // 长字符串的切片可能引用整篇原文；缓存卡片只持有摘要本身。
    const summary = boundary ? Buffer.from(section.slice(0, boundary.index).trim()).toString('utf8') : '';
    return {
        id, filePath, fileKey, ...fields, editable, canRewrite, summary,
        title: path.posix.basename(id, '.md'),
        revision: createHash('sha256').update(content).digest('hex'),
    };
}

export type Moment = NonNullable<ReturnType<typeof parseMoment>>;
