import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { sendJson } from './httpJson.js';
import { RecordingError, validId } from './recordingArchive.js';
import { recordingMimeType } from './recordingFormat.js';
import type { RecordingService } from './recordingService.js';

export async function recordingHttp(req: IncomingMessage, res: ServerResponse, url: URL, service: RecordingService,
    read: (limit: number) => Promise<unknown>, draining: boolean) {
    const send = (status: number, data: object) => sendJson(req, res, status, data, { 'Cache-Control': 'no-store' });
    const route = url.pathname.slice('/api/recordings/'.length);
    const post = req.method === 'POST';
    if (post && draining) return send(503, { error: 'unavailable' });
    if (!post && req.method !== 'GET') return send(405, { error: 'method' });
    try {
        const body = post ? await read(route === 'chunk' || route === 'begin' ? 1024 * 1024 : 4096).catch(() => null) : {};
        if (!body || typeof body !== 'object') throw new RecordingError(400);
        const payload = body as Record<string, unknown>;
        if (route === 'settings') {
            const settings = post ? await service.settings.update(payload.field, payload.input) : await service.settings.read();
            return send(200, { configured: Boolean(settings.apiKey), transcriptionModel: settings.transcriptionModel,
                summaryModel: settings.summaryModel });
        }
        if (route === 'list' && !post) return send(200, await service.archive.list());
        if (route === 'begin' && post) return send(200, await service.archive.begin(payload));
        const id = post ? payload.id : url.searchParams.get('id');
        if (!validId(id)) throw new RecordingError(400);
        if (route === 'chunk' && post) return send(200, await service.archive.chunk(id, payload.offset, payload.data));
        if (route === 'start' && post) return send(200, await service.start(id, payload));
        if (route === 'verify' && !post) return send(200, await service.archive.verify(id));
        if (route === 'duration' && !post) return send(200, { id, duration: await service.archive.duration(id) });
        if (route === 'status' && !post) return send(200, await service.status(id));
        if (route === 'remove' && post) {
            await service.remove(id);
            return send(200, { removed: true });
        }
        if (route === 'audio' && !post) {
            const { size, audioPath, extension } = await service.archive.get(id);
            res.writeHead(200, { 'Content-Type': recordingMimeType(extension), 'Content-Length': size, 'Cache-Control': 'no-store' });
            await pipeline(createReadStream(audioPath), res);
            return;
        }
        return send(404, { error: 'missing' });
    } catch (error) {
        if (!res.headersSent) await send(error instanceof RecordingError ? error.status : 503, { error: 'recording_failed' });
    }
}
