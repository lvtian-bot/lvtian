import type http from 'node:http';
import { sendJson } from './httpJson.js';
import { isClipperId, isMomentId } from './momentClip.js';
import { ClipperMomentsClient, MomentsArchive } from './moments.js';

function json(req: http.IncomingMessage, res: http.ServerResponse, status: number, value: unknown): Promise<void> {
    return sendJson(req, res, status, value, { 'Cache-Control': 'no-store' });
}

export async function handleMomentsHttp(
    req: http.IncomingMessage, res: http.ServerResponse, url: URL,
    archive: MomentsArchive, clipper: ClipperMomentsClient, readBody: () => Promise<unknown>, draining: boolean,
): Promise<void> {
    const invalid = () => json(req, res, 400, { code: 'invalid_input' });
    const missing = () => json(req, res, 404, { code: 'clip_not_found' });
    const changed = () => json(req, res, 409, { code: 'clip_changed' });
    try {
        if (url.pathname === '/api/moments' && req.method === 'GET') {
            const page = await archive.list(url.searchParams.get('cursor'));
            if (!page) return invalid();
            // 旧版共用一个总开关，不能提示将删除笔记仓库唯一正文，也不能识别重写成功。
            await json(req, res, 200, { ...page, canEditSummary: false, canEditClips: clipper.configured });
            return;
        }
        if (url.pathname === '/api/moments/content' && req.method === 'GET') {
            const id = url.searchParams.get('id');
            if (!isMomentId(id)) return invalid();
            const clip = await archive.read(id);
            if (!clip) return missing();
            const key = url.searchParams.get('fileKey');
            if (key !== null && key !== clip.moment.fileKey) return changed();
            await json(req, res, 200, { content: clip.content });
            return;
        }
        const endpoint = url.pathname;
        if (req.method === 'POST' && (endpoint === '/api/moments/summary' || endpoint === '/api/moments/rating'
            || endpoint === '/api/moments/delete')) {
            if (draining || !clipper.configured) { await json(req, res, 503, { code: 'moments_unavailable' }); return; }
            const body = await readBody().catch(() => null);
            if (!body || typeof body !== 'object' || !('id' in body) || !isClipperId(body.id)
                || !('revision' in body) || typeof body.revision !== 'string' || !/^[a-f0-9]{64}$/.test(body.revision)
                || !('fileKey' in body) || typeof body.fileKey !== 'string' || !/^[a-f0-9]{64}$/.test(body.fileKey)) return invalid();
            const { id, revision, fileKey } = body;
            const rewrite = endpoint === '/api/moments/summary';
            const rating = endpoint === '/api/moments/rating';
            const direction = 'direction' in body ? body.direction : undefined;
            if ((rewrite && (!('action' in body) || body.action !== 'regenerate'))
                || (rating && direction !== 'up' && direction !== 'down')
                || (!rewrite && !rating && (!('confirmDelete' in body) || body.confirmDelete !== true))) return invalid();
            const current = (await archive.read(id))?.moment;
            if (!current) return missing();
            if (current.fileKey !== fileKey || current.revision !== revision) return changed();
            if (!current.editable || (rewrite && !current.canRewrite)) {
                await json(req, res, 422, { code: 'invalid_clip' }); return;
            }
            const status = await clipper.request(endpoint, {
                id, revision, ...(rating ? { direction } : rewrite ? { action: 'regenerate' } : {}),
            });
            archive.invalidate(id);
            if (status === 'changed') return changed();
            if (!status) {
                await json(req, res, 502, { code: rating ? 'rating_failed' : rewrite ? 'summary_failed' : 'delete_failed' });
                return;
            }
            if (status === 'deleted') {
                await json(req, res, 200, { status });
                return;
            }
            const item = (await archive.read(id))?.moment;
            if (!item) return missing();
            await json(req, res, 200, { item, status });
            return;
        }
        await json(req, res, 405, { code: 'method_not_allowed' });
    } catch {
        await json(req, res, 503, { code: 'moments_unavailable' });
    }
}
