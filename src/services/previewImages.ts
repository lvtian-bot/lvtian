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
const MARKDOWN_IMAGE_REGEX = /!\[([^\]]*)\]\(\s*(?:<([^>\r\n]+)>|([^\s)\r\n]+))(?:\s+("(?:\\"|[^"\r\n])*"|'(?:\\'|[^'\r\n])*'))?\s*\)/g;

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

    const candidates = new Map<string, string>();
    for (const match of rawText.matchAll(MARKDOWN_IMAGE_REGEX)) {
        const rawSrc = match[2] ?? match[3] ?? '';
        if (!rawSrc || candidates.has(rawSrc)) continue;
        const resolvedPath = resolveRelativeDocumentPath(filePath, rawSrc, source);
        if (resolvedPath !== null) {
            candidates.set(rawSrc, resolvedPath);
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

    return rawText.replace(
        MARKDOWN_IMAGE_REGEX,
        (full, alt: string, bracketedSrc?: string, plainSrc?: string, title?: string) => {
            const rawSrc = bracketedSrc ?? plainSrc ?? '';
            const replacement = replacements.get(rawSrc);
            if (!replacement) return full;
            const formattedDest = replacement.includes(' ') ? `<${replacement}>` : replacement;
            return `![${alt}](${formattedDest}${title ? ` ${title}` : ''})`;
        },
    );
}
