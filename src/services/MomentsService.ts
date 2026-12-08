import { requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';
import { startHttpReadDiagnostic } from './operationDiagnostics';

export interface Moment {
    id: string;
    filePath?: string;
    title: string;
    sourceUrl?: string;
    clippedAt: number;
    summary: string;
    revision: string;
    rating?: number;
}

export type RatingDirection = 'up' | 'down';
type UploadResult = 'uploaded' | 'upload_failed';

export interface MomentsPage {
    items: Moment[];
    nextCursor: string | null;
    canEditSummary: boolean;
}

export type MomentsConnection = AssistantHttpConnection;

function isMoment(value: unknown): value is Moment {
    return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
        && 'title' in value && typeof value.title === 'string' && 'summary' in value && typeof value.summary === 'string'
        && 'clippedAt' in value && typeof value.clippedAt === 'number' && Number.isFinite(value.clippedAt)
        && (!('sourceUrl' in value) || (typeof value.sourceUrl === 'string' && /^https?:\/\//i.test(value.sourceUrl)))
        && (!('filePath' in value) || (typeof value.filePath === 'string' && value.filePath.length > 0))
        && (!('rating' in value) || (typeof value.rating === 'number' && Number.isFinite(value.rating)))
        && 'revision' in value && typeof value.revision === 'string';
}

export function isMomentsPage(data: unknown): data is MomentsPage {
    return !!data && typeof data === 'object' && 'items' in data && Array.isArray(data.items) && data.items.every(isMoment)
        && 'nextCursor' in data && (data.nextCursor === null || typeof data.nextCursor === 'string')
        && 'canEditSummary' in data && typeof data.canEditSummary === 'boolean';
}

export const momentsService = {
    list(connection: MomentsConnection, cursor: string | null, signal: AbortSignal): Promise<MomentsPage> {
        const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
        return requestAssistantJson(connection, {
            path: '/api/moments' + query, signal, timeoutMs: 15_000, stalledHeadersRetryMs: 5_000, allowHttp: true,
            diagnostic: startHttpReadDiagnostic(cursor ? 'moments_next_page' : 'moments_first_page', true),
            decode(data) {
                if (!isMomentsPage(data)) throw new Error('moments_invalid_response');
                return data;
            },
        });
    },

    read(connection: MomentsConnection, id: string): Promise<{ content: string }> {
        return requestAssistantJson(connection, {
            path: `/api/moments/content?id=${encodeURIComponent(id)}`, timeoutMs: 15_000, allowHttp: true,
            decode(data) {
                if (!data || typeof data !== 'object' || !('content' in data) || typeof data.content !== 'string') {
                    throw new Error('moments_invalid_response');
                }
                return { content: data.content };
            },
        });
    },

    rewrite(connection: MomentsConnection, item: Moment, signal: AbortSignal): Promise<{
        item: Moment; status: UploadResult;
    }> {
        return requestAssistantJson(connection, {
            path: '/api/moments/summary', method: 'POST', signal, timeoutMs: 190_000, allowHttp: true,
            payload: { id: item.id, revision: item.revision, action: 'regenerate' },
            decode(data) {
                if (!data || typeof data !== 'object' || !('item' in data) || !isMoment(data.item) || data.item.id !== item.id
                    || !('status' in data) || (data.status !== 'uploaded' && data.status !== 'upload_failed')) throw new Error('moments_invalid_response');
                return { item: data.item, status: data.status };
            },
        });
    },

    rate(connection: MomentsConnection, item: Moment, direction: RatingDirection, signal: AbortSignal): Promise<{
        item: Moment; status: UploadResult | 'saved';
    }> {
        return requestAssistantJson(connection, {
            path: '/api/moments/rating', method: 'POST', signal, timeoutMs: 190_000, allowHttp: true,
            payload: { id: item.id, revision: item.revision, direction },
            decode(data) {
                if (!data || typeof data !== 'object' || !('item' in data) || !isMoment(data.item) || data.item.id !== item.id
                    || data.item.rating === undefined || !('status' in data)
                    || (data.status !== 'uploaded' && data.status !== 'upload_failed' && data.status !== 'saved')) {
                    throw new Error('moments_invalid_response');
                }
                return { item: data.item, status: data.status };
            },
        });
    },

    delete(connection: MomentsConnection, item: Moment, signal: AbortSignal): Promise<'deleted' | 'delete_failed'> {
        return requestAssistantJson(connection, {
            path: '/api/moments/delete', method: 'POST', signal, timeoutMs: 190_000, allowHttp: true,
            payload: { id: item.id, revision: item.revision },
            decode(data) {
                if (!data || typeof data !== 'object' || !('status' in data)
                    || (data.status !== 'deleted' && data.status !== 'delete_failed')) throw new Error('moments_invalid_response');
                return data.status;
            },
        });
    },
};
