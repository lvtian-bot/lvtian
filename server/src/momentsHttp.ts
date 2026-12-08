import type http from 'node:http';
import { sendJson } from './httpJson.js';
import { ClipperMomentsClient, isMomentId, MomentsArchive } from './moments.js';

function json(req: http.IncomingMessage, res: http.ServerResponse, status: number, value: unknown): Promise<void> {
    return sendJson(req, res, status, value, { 'Cache-Control': 'no-store' });
}

export async function handleMomentsHttp(
    req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    archive: MomentsArchive, clipper: ClipperMomentsClient, readBody: () => Promise<unknown>, draining: boolean,
): Promise<void> {
    try {
        if (url.pathname === '/api/moments' && req.method === 'GET') {
            const page = await archive.list(url.searchParams.get('cursor'));
            if (!page) { await json(req, res, 400, { code: 'invalid_input' }); return; }
            await json(req, res, 200, { ...page, canEditSummary: clipper.configured });
            return;
        }
        if (url.pathname === '/api/moments/content' && req.method === 'GET') {
            const id = url.searchParams.get('id');
            if (!isMomentId(id)) { await json(req, res, 400, { code: 'invalid_input' }); return; }
            const content = await archive.readContent(id);
            if (content === null) { await json(req, res, 404, { code: 'clip_not_found' }); return; }
            await json(req, res, 200, { content });
            return;
        }
        const rewrite = url.pathname === '/api/moments/summary';
        const rating = url.pathname === '/api/moments/rating';
        if ((rewrite || rating || url.pathname === '/api/moments/delete') && req.method === 'POST') {
            if (draining || !clipper.configured) { await json(req, res, 503, { code: 'moments_unavailable' }); return; }
            const body = await readBody().catch(() => null);
            if (!body || typeof body !== 'object' || !('id' in body) || !isMomentId(body.id)
                || !('revision' in body) || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)
                || (rewrite && (!('action' in body) || body.action !== 'regenerate'))) {
                await json(req, res, 400, { code: 'invalid_input' }); return;
            }
            const direction = 'direction' in body && (body.direction === 'up' || body.direction === 'down')
                ? body.direction : undefined;
            if (rating && !direction) {
                await json(req, res, 400, { code: 'invalid_input' }); return;
            }
            const current = await archive.read(body.id);
            if (!current) { await json(req, res, 404, { code: 'clip_not_found' }); return; }
            if (current.revision !== body.revision) { await json(req, res, 409, { code: 'clip_changed' }); return; }
            if (!rewrite && !rating) {
                const status = await clipper.delete(body.id, body.revision);
                if (!status) { await json(req, res, 502, { code: 'delete_failed' }); return; }
                archive.invalidate(body.id);
                await json(req, res, 200, { status });
                return;
            }
            const status = rating && direction
                ? await clipper.rate(body.id, body.revision, direction)
                : await clipper.rewrite(body.id, body.revision);
            if (!status) { await json(req, res, 502, { code: rating ? 'rating_failed' : 'summary_failed' }); return; }
            archive.invalidate(body.id);
            const item = await archive.read(body.id);
            if (!item) { await json(req, res, 404, { code: 'clip_not_found' }); return; }
            await json(req, res, 200, { item, status });
            return;
        }
        await json(req, res, 405, { code: 'method_not_allowed' });
    } catch {
        await json(req, res, 503, { code: 'moments_unavailable' });
    }
}
