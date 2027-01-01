import { createHash } from 'node:crypto';
import path from 'node:path';
import { parse } from 'yaml';

// eslint-disable-next-line no-control-regex -- 各层均拒绝隐藏项、路径分隔符和控制字符。
const segmentPattern = /^(?!\.)[^/\\:\u0000-\u001f\u007f\ud800-\udfff]+$/u;

export function isMomentFolder(name: string): boolean {
    return segmentPattern.test(name) && Buffer.byteLength(name) <= 255 && name.toLowerCase() !== 'weread';
}

export function isMomentId(value: unknown): value is string {
    if (typeof value !== 'string' || !value.endsWith('.md') || Buffer.byteLength(value) > 4095) return false;
    return value.split('/').every(isMomentFolder);
}

// 递归发现只用于阅读；Web Clipper 的写入契约仍限根目录和合法季度/周次。
export function isClipperId(value: unknown): value is string {
    if (!isMomentId(value)) return false;
    const parts = value.split('/');
    if (parts.length === 1) return true;
    const [quarter, week] = parts;
    if (parts.length !== 3 || !/^\d{4}Q[1-4]$/.test(quarter) || !/^\d{8}$/.test(week) || week.startsWith('0000')) return false;
    const date = `${week.slice(0, 4)}-${week.slice(4, 6)}-${week.slice(6)}`;
    const time = Date.parse(date);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date
        && quarter === `${week.slice(0, 4)}Q${Math.ceil(Number(week.slice(4, 6)) / 3)}`;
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

// 统一为北京时间的可排序字符串。日精度只保留日期，排在当日有具体时刻的文献之后。
export function publication(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const text = value.trim().replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日/,
        (_, year: string, month: string, day: string) => `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`);
    const match = /^(\d{4}-\d{2}-\d{2})(?:[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(\.\d{1,9})?)?(Z|[+-](?:0\d|1[0-4]):?[0-5]\d)?)?$/i.exec(text);
    if (!match) return null;
    const [, date, hour, minute, second = '00', fraction = '', zone = '+08:00'] = match;
    const day = Date.parse(date);
    if (date.startsWith('0000') || !Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== date) return null;
    if (hour === undefined) return date;
    if (/^[+-]14/.test(zone) && !zone.endsWith('00')) return null;
    const instant = Date.parse(`${date}T${hour}:${minute}:${second}${zone.toUpperCase()}`);
    if (!Number.isFinite(instant)) return null;
    const local = new Date(instant + 8 * 3600_000).toISOString();
    if (local.startsWith('0000') || local.startsWith('+')) return null;
    return local.slice(0, 19) + fraction.replace(/0+$/, '').replace(/\.$/, '');
}

// 只匹配第一段文件头；不可回溯到正文中的另一份模板。
const frontMatter = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/;
export function hasClipHeader(text: string): boolean {
    return frontMatter.test(text);
}

export function clipHeader(text: string) {
    const header = frontMatter.exec(text);
    if (!header) return null;
    const raw = header[1];
    let metadata: unknown;
    try { metadata = parse(raw, { maxAliasCount: 0 }); } catch { return null; }
    if (!metadata || typeof metadata !== 'object' || !('note_type' in metadata)
        || metadata.note_type !== '文献笔记' || !('published' in metadata)) return null;
    const published = publication(metadata.published);
    if (!published) return null;
    const sourceUrl = 'source' in metadata && typeof metadata.source === 'string' ? publicSource(metadata.source) : undefined;
    const rawRating = 'rating' in metadata ? metadata.rating : undefined;
    const rating = typeof rawRating === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(rawRating)
        ? Number(rawRating) : rawRating;
    return {
        offset: header[0].length,
        standard: !!sourceUrl && /^note_type: "文献笔记"[ \t]*\r?$/m.test(raw)
            && /^source: "https?:\/\/[^\s"]+"[ \t]*\r?$/im.test(raw)
            && /^content_type: "(新闻报道|观点视角|知识教程)"[ \t]*\r?$/m.test(raw),
        sourceUrl, published,
        ...(typeof rating === 'number' && Number.isFinite(rating) ? { rating } : {}),
    };
}

export function parseMoment(id: string, filePath: string, fileKey: string, content: string) {
    const header = clipHeader(content);
    if (!header) return null;
    const { offset, standard, ...fields } = header;
    const body = content.slice(offset);
    const heading = /^(?:[ \t]*\r?\n)*#[ \t]+总结提炼[ \t]*\r?\n/.exec(body);
    const section = heading ? body.slice(heading[0].length) : '';
    // 模板在分隔线前留两个空行、后留一个。缺模板的旧文献只读，不能把正文当摘要。
    const separator = /(?:^|\r?\n)(?:[ \t]*\r?\n){2}---[ \t]*\r?\n[ \t]*\r?\n/;
    const boundary = separator.exec(section);
    const editable = isClipperId(id) && standard && !!boundary && !!section.slice(boundary.index + boundary[0].length).trim();
    const canRewrite = editable && !!boundary && !separator.test(section.slice(boundary.index + boundary[0].indexOf('---') + 3));
    // 长字符串的切片可能引用整篇原文；缓存卡片只持有摘要本身。
    const summary = boundary ? Buffer.from(section.slice(0, boundary.index).trim()).toString('utf8') : '';
    return {
        id, filePath, fileKey, ...fields, editable, canRewrite, summary,
        // 只供旧客户端通过数字字段校验；新版展示及排序不使用此兼容值。
        clippedAt: Date.parse((fields.published.length === 10 ? fields.published + 'T00:00' : fields.published) + '+08:00'),
        title: path.posix.basename(id, '.md'),
        revision: createHash('sha256').update(content).digest('hex'),
    };
}

export type Moment = NonNullable<ReturnType<typeof parseMoment>>;
