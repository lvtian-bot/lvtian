import { cloudService } from './CloudService';
import { serverFileService } from './ServerFileService';
import { checkAccount, missingFile, onlineAccount, type OnlineSource } from './onlineFiles';
import { propertyEtag } from './WebDavProvider';
import { cachedCopy, cachedImage, displayKey, newImageCopy, openDisplayCopy, retainDisplayCopy, retireImage } from './displayCache';

const SAFE_IMAGE_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.avif', '.ico',
]);

interface MarkdownImageMatch {
    start: number;
    end: number;
    alt: string;
    rawSrc: string;
    title: string;
}

function isEscapedAt(text: string, index: number): boolean {
    let backslashes = 0;
    for (let k = index - 1; k >= 0 && text[k] === '\\'; k -= 1) {
        backslashes += 1;
    }
    return backslashes % 2 === 1;
}

function isBlankLineAt(text: string, index: number): boolean {
    if (text[index] !== '\r' && text[index] !== '\n') return false;
    let pos = index;
    if (text[pos] === '\r' && text[pos + 1] === '\n') pos += 2;
    else pos += 1;
    while (pos < text.length && (text[pos] === ' ' || text[pos] === '\t')) pos += 1;
    return text[pos] === '\n' || text[pos] === '\r';
}

function findMarkdownImages(text: string): MarkdownImageMatch[] {
    const matches: MarkdownImageMatch[] = [];
    let i = 0;

    while (i < text.length - 3) {
        if (text[i] !== '!' || text[i + 1] !== '[' || isEscapedAt(text, i)) {
            i += 1;
            continue;
        }

        const altStart = i + 2;
        let pos = altStart;
        let bracketDepth = 1;
        let aborted = false;

        while (pos < text.length && bracketDepth > 0) {
            const ch = text[pos];
            if (ch === '\\' && pos + 1 < text.length) {
                pos += 2;
                continue;
            }
            if (isBlankLineAt(text, pos)) {
                aborted = true;
                break;
            }
            if (ch === '[') {
                bracketDepth += 1;
            } else if (ch === ']') {
                bracketDepth -= 1;
                if (bracketDepth === 0) break;
            }
            pos += 1;
        }

        if (aborted || bracketDepth !== 0 || text[pos + 1] !== '(') {
            i += 2;
            continue;
        }

        const alt = text.slice(altStart, pos);
        pos += 2; // 跳过 `](`

        while (pos < text.length && /[ \t\r\n]/.test(text[pos]) && !isBlankLineAt(text, pos)) {
            pos += 1;
        }

        let rawSrc = '';
        if (text[pos] === '<') {
            pos += 1;
            const srcStart = pos;
            while (pos < text.length) {
                const ch = text[pos];
                if (ch === '\r' || ch === '\n' || ch === '<') {
                    aborted = true;
                    break;
                }
                if (ch === '\\' && pos + 1 < text.length) {
                    pos += 2;
                    continue;
                }
                if (ch === '>') break;
                pos += 1;
            }
            if (aborted || text[pos] !== '>') {
                i += 2;
                continue;
            }
            rawSrc = text.slice(srcStart, pos);
            pos += 1;
        } else {
            const srcStart = pos;
            let parenDepth = 0;
            while (pos < text.length) {
                const ch = text[pos];
                if (ch === '\\' && pos + 1 < text.length) {
                    pos += 2;
                    continue;
                }
                if (ch === '(') {
                    parenDepth += 1;
                    pos += 1;
                    continue;
                }
                if (ch === ')') {
                    if (parenDepth === 0) break;
                    parenDepth -= 1;
                    pos += 1;
                    continue;
                }
                if (/\s/.test(ch)) break;
                pos += 1;
            }
            if (parenDepth !== 0 || pos === srcStart) {
                i += 2;
                continue;
            }
            rawSrc = text.slice(srcStart, pos);
        }

        const wsStart = pos;
        while (pos < text.length && /[ \t\r\n]/.test(text[pos]) && !isBlankLineAt(text, pos)) {
            pos += 1;
        }

        let title = '';
        if (pos > wsStart && (text[pos] === '"' || text[pos] === "'")) {
            const quote = text[pos];
            const titleStart = pos;
            pos += 1;
            while (pos < text.length) {
                const ch = text[pos];
                if (ch === '\r' || ch === '\n') {
                    aborted = true;
                    break;
                }
                if (ch === '\\' && pos + 1 < text.length) {
                    pos += 2;
                    continue;
                }
                if (ch === quote) {
                    pos += 1;
                    title = text.slice(titleStart, pos);
                    break;
                }
                pos += 1;
            }
            if (aborted || !title) {
                i += 2;
                continue;
            }
            while (pos < text.length && /[ \t\r\n]/.test(text[pos]) && !isBlankLineAt(text, pos)) {
                pos += 1;
            }
        }

        if (text[pos] !== ')') {
            i += 2;
            continue;
        }

        const end = pos + 1;
        if (rawSrc) {
            matches.push({ start: i, end, alt, rawSrc, title });
        }
        i = end;
    }

    return matches;
}

/**
 * 解析在线文档内的相对路径（图片或站内文档链接）。
 * 跳过带协议头的 URL（http/https/data/file 等）以及纯锚点/纯查询串。
 */
export function resolveRelativeDocumentPath(
    currentFilePath: string,
    rawTarget: string,
    source: OnlineSource,
): string | null {
    const trimmed = rawTarget.trim();
    if (!trimmed || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
        return null;
    }

    const hashIdx = trimmed.indexOf('#');
    const withoutHash = hashIdx !== -1 ? trimmed.slice(0, hashIdx) : trimmed;
    const queryIdx = withoutHash.indexOf('?');
    const pathOnly = queryIdx !== -1 ? withoutHash.slice(0, queryIdx) : withoutHash;
    if (!pathOnly) return null;

    let decoded = pathOnly;
    try {
        decoded = decodeURIComponent(pathOnly);
    } catch {
        // 无效编码序列时保留原路径
    }

    const isRootAbsolute = decoded.startsWith('/');
    const normalizedCurrent = currentFilePath.replace(/\\/g, '/');
    const lastSlash = normalizedCurrent.lastIndexOf('/');
    const currentDir = (!isRootAbsolute && lastSlash >= 0) ? normalizedCurrent.slice(0, lastSlash) : '';
    const combined = isRootAbsolute ? decoded : (currentDir ? `${currentDir}/${decoded}` : decoded);

    const stack: string[] = [];
    for (const part of combined.split('/')) {
        if (part === '..') {
            stack.pop();
        } else if (part !== '.' && part !== '') {
            stack.push(part);
        }
    }
    if (stack.length === 0) return null;

    if (source === 'webdav') {
        return stack.join('/');
    }
    const needsLeadingSlash = isRootAbsolute || normalizedCurrent.startsWith('/');
    return (needsLeadingSlash ? '/' : '') + stack.join('/');
}

/** 从图片路径提取白名单内的安全小写扩展名，缺失或不在白名单时返回空字符串。 */
export function getSafeImageExtension(path: string): string {
    const cleanPath = path.split('#', 1)[0].split('?', 1)[0].trim();
    const lastSlash = Math.max(cleanPath.lastIndexOf('/'), cleanPath.lastIndexOf('\\'));
    const fileName = lastSlash >= 0 ? cleanPath.slice(lastSlash + 1) : cleanPath;
    const dotIndex = fileName.lastIndexOf('.');
    if (dotIndex <= 0) return '';
    const ext = fileName.slice(dotIndex).toLowerCase();
    return SAFE_IMAGE_EXTENSIONS.has(ext) ? ext : '';
}

export interface ResolveOnlineMarkdownImagesOptions {
    rawText: string;
    filePath: string;
    source: OnlineSource;
    shouldCancel?: () => boolean;
    cacheOnly?: boolean;
    showCached?: (text: string) => void;
    retain?: (release: () => void) => void;
}

async function imageVersion(source: OnlineSource, path: string) {
    if (source === 'server') return serverFileService.imageVersion(path);
    const metadata = await cloudService.headFile(path).catch(() => undefined);
    if (metadata === null) throw Object.assign(new Error('Missing image'), { code: 'NOT_FOUND' });
    return propertyEtag(metadata?.etag);
}

function replaceImages(text: string, matches: MarkdownImageMatch[], paths: Map<string, string>, uris: Map<string, string>) {
    const chunks: string[] = [];
    let cursor = 0;
    for (const match of matches) {
        chunks.push(text.slice(cursor, match.start));
        const replacement = uris.get(paths.get(match.rawSrc) ?? '');
        if (replacement) {
            const dest = replacement.includes(' ') ? `<${replacement}>` : replacement;
            chunks.push(`![${match.alt}](${dest}${match.title ? ` ${match.title}` : ''})`);
        } else chunks.push(text.slice(match.start, match.end));
        cursor = match.end;
    }
    chunks.push(text.slice(cursor));
    return chunks.join('');
}

export async function resolveOnlineMarkdownImages(options: ResolveOnlineMarkdownImagesOptions): Promise<string> {
    const { rawText, filePath, source, shouldCancel } = options;
    if (!rawText || shouldCancel?.()) return rawText;
    const matches = findMarkdownImages(rawText);
    const paths = new Map<string, string>();
    for (const { rawSrc } of matches) {
        const path = resolveRelativeDocumentPath(filePath, rawSrc, source);
        if (path) paths.set(rawSrc, path);
    }
    const account = onlineAccount(source);
    if (!paths.size || !account || (source === 'webdav' && !cloudService.isConfigured())) return rawText;
    const stale = () => shouldCancel?.() || account !== onlineAccount(source);
    const uris = new Map<string, string>();
    const render = () => replaceImages(rawText, matches, paths, uris);
    const entries = Array.from(new Set(paths.values()), path => {
        const key = displayKey(account, 'image', path);
        return { key, path, request: openDisplayCopy(key) };
    });
    try {
        const images = await Promise.all(entries.map(async entry => {
            const copy = await cachedCopy(entry.key);
            const previous = copy && cachedImage(entry.key, copy.content);
            if (previous) uris.set(entry.path, previous.uri);
            return { ...entry, previous, version: copy?.version };
        }));
        if (stale()) return rawText;
        if (options.cacheOnly) return render();
        if (uris.size) options.showCached?.(render());
        for (const { key, path, request, previous, version } of images) {
            if (stale()) return rawText;
            try {
                checkAccount(source, account);
                const before = await imageVersion(source, path);
                if (stale()) return rawText;
                if (previous && before && version === before) continue;
                checkAccount(source, account);
                const next = newImageCopy(key, getSafeImageExtension(path));
                try {
                    if (source === 'server') await serverFileService.downloadFile(path, next.uri);
                    else await cloudService.downloadFileBytes(path, next.uri);
                    if (stale() || !next.exists) continue;
                    checkAccount(source, account);
                    // 原生下载不返回响应头，只有前后两次版本一致才允许下次跳过正文。
                    const after = before && await imageVersion(source, path);
                    if (stale() || (before && after && before !== after)) continue;
                    const priorDigest = previous?.exists && previous.size === next.size ? previous.md5 : null;
                    const same = previous && priorDigest && priorDigest === next.md5;
                    const image = same ? previous : next;
                    if (await request.save({ content: image.name, version: before === after ? before : undefined })) {
                        if (previous && !same) retireImage(key, previous);
                    }
                    uris.set(path, image.uri);
                    if (previous && !same && !stale()) options.showCached?.(render());
                } finally {
                    if (uris.get(path) !== next.uri) retireImage(key, next);
                }
            } catch (error) {
                if (missingFile(error)) {
                    uris.delete(path);
                    if (previous && !stale()) options.showCached?.(render());
                    if (request.current()) {
                        request.remove();
                        if (previous) retireImage(key, previous);
                    }
                }
            }
        }
        return stale() ? rawText : render();
    } finally {
        for (const { key, path, request } of entries) {
            if (!stale() && uris.has(path) && options.retain) options.retain(retainDisplayCopy(key));
            request.close();
        }
    }
}
