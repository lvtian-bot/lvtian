import { cloudService } from './CloudService';
import { fsService } from './FileSystemService';
import { serverFileService } from './ServerFileService';
import { type OnlineSource } from './onlineFiles';
import { stableHash } from '../utils/identityHash';

export const PREVIEW_IMAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PREVIEW_IMAGE_CACHE_MAX_ENTRIES = 100;
export const PREVIEW_IMAGE_CACHE_PREFIXES = ['img_server_', 'img_webdav_'] as const;

const CACHE_PRUNE_INTERVAL_MS = 30 * 60 * 1000;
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

let lastPrunedAt = 0;

/** 仅供测试重置缓存清理节流计时。 */
export function resetPreviewImageCachePruneThrottle(): void {
    lastPrunedAt = 0;
}

function pruneImageCacheIfNeeded(): void {
    const now = Date.now();
    if (now - lastPrunedAt < CACHE_PRUNE_INTERVAL_MS) return;
    lastPrunedAt = now;
    fsService.pruneCacheFiles(
        PREVIEW_IMAGE_CACHE_PREFIXES,
        PREVIEW_IMAGE_CACHE_TTL_MS,
        PREVIEW_IMAGE_CACHE_MAX_ENTRIES,
    );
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
    serverUrl?: string;
    serverToken?: string;
    webDavServer?: string;
    webDavUsername?: string;
    shouldCancel?: () => boolean;
}

function isCacheUsable(info: { exists: boolean; modificationTime: number | null }): boolean {
    return info.exists
        && info.modificationTime !== null
        && Date.now() - info.modificationTime < PREVIEW_IMAGE_CACHE_TTL_MS;
}

/**
 * 解析 Markdown 正文中的在线相对图片引用并下载至本地缓存，返回替换后的正文。
 * 下载失败或被取消时安全降级保留原始引用。
 */
export async function resolveOnlineMarkdownImages(
    options: ResolveOnlineMarkdownImagesOptions,
): Promise<string> {
    const {
        rawText,
        filePath,
        source,
        serverUrl = '',
        serverToken = '',
        webDavServer = '',
        webDavUsername = '',
        shouldCancel,
    } = options;
    if (!rawText || shouldCancel?.()) return rawText;

    const matches = findMarkdownImages(rawText);
    if (matches.length === 0) return rawText;

    const candidates = new Map<string, string>();
    for (const match of matches) {
        if (candidates.has(match.rawSrc)) continue;
        const resolvedPath = resolveRelativeDocumentPath(filePath, match.rawSrc, source);
        if (resolvedPath !== null) {
            candidates.set(match.rawSrc, resolvedPath);
        }
    }

    if (candidates.size === 0) return rawText;
    if (source === 'webdav' && !cloudService.isConfigured()) return rawText;

    pruneImageCacheIfNeeded();

    const replacements = new Map<string, string>();
    const localUriByResolvedPath = new Map<string, string | null>();
    const accountDigest = source === 'webdav' ? stableHash(`${webDavServer}|${webDavUsername}`) : '';

    for (const [rawSrc, resolvedPath] of candidates.entries()) {
        if (shouldCancel?.()) return rawText;

        if (localUriByResolvedPath.has(resolvedPath)) {
            const cachedUri = localUriByResolvedPath.get(resolvedPath);
            if (cachedUri) replacements.set(rawSrc, cachedUri);
            continue;
        }

        const ext = getSafeImageExtension(resolvedPath);
        const localUri = source === 'server'
            ? fsService.getCacheFileUri(`img_server_${stableHash(`${serverUrl}|${serverToken}|${resolvedPath}`)}${ext}`)
            : fsService.getCacheFileUri(`img_webdav_${stableHash(`${accountDigest}|${resolvedPath}`)}${ext}`);

        let cacheInfo = fsService.getCacheFileInfo(localUri);
        if (!isCacheUsable(cacheInfo)) {
            try {
                if (source === 'server') {
                    await serverFileService.downloadFile(resolvedPath, localUri);
                } else {
                    await cloudService.downloadFileBytes(resolvedPath, localUri);
                }
            } catch (error) {
                console.warn(`Failed to download ${source} image:`, resolvedPath, error);
            }
            cacheInfo = fsService.getCacheFileInfo(localUri);
        }

        if (shouldCancel?.()) return rawText;

        if (cacheInfo.exists) {
            localUriByResolvedPath.set(resolvedPath, localUri);
            replacements.set(rawSrc, localUri);
        } else {
            localUriByResolvedPath.set(resolvedPath, null);
        }
    }

    if (replacements.size === 0 || shouldCancel?.()) return rawText;

    const chunks: string[] = [];
    let cursor = 0;
    for (const match of matches) {
        chunks.push(rawText.slice(cursor, match.start));
        const replacement = replacements.get(match.rawSrc);
        if (replacement) {
            const formattedDest = replacement.includes(' ') ? `<${replacement}>` : replacement;
            chunks.push(`![${match.alt}](${formattedDest}${match.title ? ` ${match.title}` : ''})`);
        } else {
            chunks.push(rawText.slice(match.start, match.end));
        }
        cursor = match.end;
    }
    chunks.push(rawText.slice(cursor));
    return chunks.join('');
}
