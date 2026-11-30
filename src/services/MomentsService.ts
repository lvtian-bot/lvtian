import { fetch } from 'expo/fetch';
import { AssistantClient } from './AssistantClient';
import { startHttpReadDiagnostic, type HttpReadOutcome } from './operationDiagnostics';

export interface Moment {
    id: string;
    title: string;
    sourceUrl?: string;
    clippedAt: number;
    summary: string;
    revision: string;
}

export interface MomentsPage {
    items: Moment[];
    nextCursor: string | null;
    canEditSummary: boolean;
}

export interface MomentsConnection {
    serverUrl: string;
    serverToken: string;
}

function isMoment(value: unknown): value is Moment {
    return !!value && typeof value === 'object' && 'id' in value && typeof value.id === 'string'
        && 'title' in value && typeof value.title === 'string' && 'summary' in value && typeof value.summary === 'string'
        && 'clippedAt' in value && typeof value.clippedAt === 'number' && Number.isFinite(value.clippedAt)
        && (!('sourceUrl' in value) || (typeof value.sourceUrl === 'string' && /^https?:\/\//i.test(value.sourceUrl)))
        && 'revision' in value && typeof value.revision === 'string';
}

export function isMomentsPage(data: unknown): data is MomentsPage {
    return !!data && typeof data === 'object' && 'items' in data && Array.isArray(data.items) && data.items.every(isMoment)
        && 'nextCursor' in data && (data.nextCursor === null || typeof data.nextCursor === 'string')
        && 'canEditSummary' in data && typeof data.canEditSummary === 'boolean';
}

async function request(connection: MomentsConnection, endpoint: string, signal: AbortSignal, body?: object,
    diagnostic?: ReturnType<typeof startHttpReadDiagnostic>): Promise<unknown> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort);
    // 摘要需要等待生成及上传。读取目录使用较短的超时。
    let timedOut = false;
    const timeout = setTimeout(() => {
        timedOut = !controller.signal.aborted;
        abort();
    }, body ? 190_000 : 15_000);
    let failure: HttpReadOutcome = 'network';
    try {
        diagnostic?.mark('response_headers');
        const response = await fetch(`${AssistantClient.toHttpUrl(connection.serverUrl)}/api/moments${endpoint}`, {
            method: body ? 'POST' : 'GET', redirect: 'error', signal: controller.signal,
            headers: { Authorization: `Bearer ${connection.serverToken}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
            body: body ? JSON.stringify(body) : undefined,
        });
        diagnostic?.mark('response_headers', response.status);
        if (!response.ok || response.redirected) {
            failure = response.redirected || (response.status >= 300 && response.status < 400) ? 'redirect_blocked'
                : response.status === 401 ? 'unauthorized' : 'http_error';
            throw new Error('moments_request_failed');
        }
        diagnostic?.mark('response_body');
        failure = 'invalid_response';
        return await response.json();
    } catch (error: unknown) {
        if (timedOut || !signal.aborted) diagnostic?.fail(timedOut ? 'timeout' : failure, error);
        throw error;
    } finally {
        signal.removeEventListener('abort', abort);
        clearTimeout(timeout);
    }
}

export const momentsService = {
    async list(connection: MomentsConnection, cursor: string | null, signal: AbortSignal): Promise<MomentsPage> {
        const diagnostic = startHttpReadDiagnostic(cursor ? 'moments_next_page' : 'moments_first_page');
        const data = await request(connection, cursor ? `?cursor=${encodeURIComponent(cursor)}` : '', signal, undefined, diagnostic);
        diagnostic.mark('validate_response');
        if (!isMomentsPage(data)) {
            if (!signal.aborted) diagnostic.fail('invalid_response');
            throw new Error('moments_invalid_response');
        }
        if (!signal.aborted) diagnostic.succeed();
        return data;
    },

    async rewrite(connection: MomentsConnection, item: Moment, signal: AbortSignal): Promise<{
        item: Moment; status: 'uploaded' | 'upload_failed';
    }> {
        const data = await request(connection, '/summary', signal, { id: item.id, revision: item.revision, action: 'regenerate' });
        if (!data || typeof data !== 'object' || !('item' in data) || !isMoment(data.item) || data.item.id !== item.id
            || !('status' in data) || (data.status !== 'uploaded' && data.status !== 'upload_failed')) throw new Error('moments_invalid_response');
        return { item: data.item, status: data.status };
    },

    async delete(connection: MomentsConnection, item: Moment, signal: AbortSignal): Promise<'deleted' | 'delete_failed'> {
        const data = await request(connection, '/delete', signal, { id: item.id, revision: item.revision });
        if (!data || typeof data !== 'object' || !('status' in data)
            || (data.status !== 'deleted' && data.status !== 'delete_failed')) throw new Error('moments_invalid_response');
        return data.status;
    },
};
