import type http from 'node:http';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzipAsync = promisify(zlib.gzip);

const GZIP_MIN_BYTES = 1024;
const GZIP_LEVEL = 6;

function parseQuality(parts: string[]): number {
    for (const part of parts) {
        const trimmed = part.trim().toLowerCase();
        if (!trimmed.startsWith('q=')) {
            continue;
        }
        const value = Number(trimmed.slice(2).trim());
        if (!Number.isFinite(value) || value < 0) {
            return 0;
        }
        return value;
    }
    return 1;
}

/**
 * 判断客户端请求头是否接受 gzip 响应压缩。
 */
export function acceptsGzip(req: http.IncomingMessage): boolean {
    const rawHeader = req.headers['accept-encoding'];
    if (!rawHeader) {
        return false;
    }
    const headerValue = Array.isArray(rawHeader) ? rawHeader.join(',') : rawHeader;
    let gzipQ: number | undefined;
    let wildcardQ: number | undefined;

    for (const entry of headerValue.split(',')) {
        const parts = entry.split(';');
        const encoding = parts[0]?.trim().toLowerCase();
        if (!encoding) {
            continue;
        }
        const q = parseQuality(parts.slice(1));
        if (encoding === 'gzip') {
            gzipQ = gzipQ === undefined ? q : Math.max(gzipQ, q);
        } else if (encoding === '*') {
            wildcardQ = wildcardQ === undefined ? q : Math.max(wildcardQ, q);
        }
    }

    if (gzipQ !== undefined) {
        return gzipQ > 0;
    }
    return wildcardQ !== undefined && wildcardQ > 0;
}

/**
 * 序列化并发送 JSON 响应，大于等于 1 KiB 且客户端支持时自动启用 gzip 压缩。
 */
export async function sendJson(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    status: number,
    value: unknown,
    extraHeaders?: http.OutgoingHttpHeaders,
): Promise<void> {
    if (res.headersSent || res.writableEnded || res.destroyed) {
        return;
    }
    const serialized = JSON.stringify(value) ?? 'null';
    const raw = Buffer.from(serialized, 'utf8');
    const headers: http.OutgoingHttpHeaders = {
        ...extraHeaders,
        'Content-Type': 'application/json',
    };

    if (raw.length >= GZIP_MIN_BYTES && acceptsGzip(req)) {
        const compressed = await gzipAsync(raw, { level: GZIP_LEVEL });
        if (res.headersSent || res.writableEnded || res.destroyed) {
            return;
        }
        if (compressed.length < raw.length) {
            headers['Content-Encoding'] = 'gzip';
            headers['Vary'] = 'Accept-Encoding';
            headers['Content-Length'] = String(compressed.length);
            res.writeHead(status, headers);
            res.end(compressed);
            return;
        }
    }

    if (res.headersSent || res.writableEnded || res.destroyed) {
        return;
    }
    headers['Content-Length'] = String(raw.length);
    res.writeHead(status, headers);
    res.end(raw);
}
