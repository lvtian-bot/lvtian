import { requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';
import { startHttpReadDiagnostic } from './operationDiagnostics';
import {
    decodeMomentDeleteResult,
    decodeMomentRatingResult,
    decodeMomentRewriteResult,
    isMomentsPage,
    type Moment,
    type MomentDeleteStatus,
    type MomentRatingStatus,
    type MomentsPage,
    type MomentUploadStatus,
    type RatingDirection,
} from '../utils/moments';

export { isMomentsPage, type Moment, type MomentsPage, type RatingDirection };

export type MomentsConnection = AssistantHttpConnection;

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
        item: Moment; status: MomentUploadStatus;
    }> {
        return requestAssistantJson(connection, {
            path: '/api/moments/summary', method: 'POST', signal, timeoutMs: 190_000, allowHttp: true,
            payload: { id: item.id, revision: item.revision, action: 'regenerate' },
            decode(data) {
                const decoded = decodeMomentRewriteResult(data, item.id);
                if (!decoded) throw new Error('moments_invalid_response');
                return decoded;
            },
        });
    },

    rate(connection: MomentsConnection, item: Moment, direction: RatingDirection, signal: AbortSignal): Promise<{
        item: Moment; status: MomentRatingStatus;
    }> {
        return requestAssistantJson(connection, {
            path: '/api/moments/rating', method: 'POST', signal, timeoutMs: 190_000, allowHttp: true,
            payload: { id: item.id, revision: item.revision, direction },
            decode(data) {
                const decoded = decodeMomentRatingResult(data, item.id);
                if (!decoded) throw new Error('moments_invalid_response');
                return decoded;
            },
        });
    },

    delete(connection: MomentsConnection, item: Moment, signal: AbortSignal): Promise<MomentDeleteStatus> {
        return requestAssistantJson(connection, {
            path: '/api/moments/delete', method: 'POST', signal, timeoutMs: 190_000, allowHttp: true,
            payload: { id: item.id, revision: item.revision },
            decode(data) {
                const decoded = decodeMomentDeleteResult(data);
                if (!decoded) throw new Error('moments_invalid_response');
                return decoded;
            },
        });
    },
};
