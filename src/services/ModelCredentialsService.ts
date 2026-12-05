import { requestAssistantJson, type AssistantHttpConnection } from './assistantHttpClient';

const path = '/api/model-credentials';
const devicePage = 'https://auth.openai.com/codex/device';

export interface ModelCredentialsStatus {
    chatgptConfigured: boolean;
    deepseekConfigured: boolean;
}

export type ChatGptAuthorization =
    | { id: string; status: 'starting' | 'authorized' | 'failed' | 'expired' | 'cancelled' }
    | { id: string; status: 'waiting'; url: string; code: string };

export type SaveDeepSeekResult = 'saved' | 'invalid_key' | 'validation_failed' | 'busy';

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function decodeStatus(value: unknown): ModelCredentialsStatus {
    if (!isRecord(value) || typeof value.chatgptConfigured !== 'boolean' || typeof value.deepseekConfigured !== 'boolean') {
        throw new Error('invalid_credentials_status');
    }
    return { chatgptConfigured: value.chatgptConfigured, deepseekConfigured: value.deepseekConfigured };
}

function decodeAuthorization(value: unknown): ChatGptAuthorization {
    if (isRecord(value) && typeof value.id === 'string' && /^[\da-f-]{36}$/i.test(value.id)) {
        const { id, status } = value;
        if (status === 'waiting' && value.url === devicePage && typeof value.code === 'string'
            && /^[A-Z0-9-]{4,24}$/i.test(value.code)) {
            return { id, status, url: value.url, code: value.code };
        }
        if (status === 'starting' || status === 'authorized' || status === 'failed'
            || status === 'expired' || status === 'cancelled') return { id, status };
    }
    throw new Error('invalid_chatgpt_authorization');
}

function decodeDeepSeekResult(value: unknown): SaveDeepSeekResult {
    if (isRecord(value)) {
        const { result } = value;
        if (result === 'saved' || result === 'invalid_key' || result === 'validation_failed' || result === 'busy') {
            return result;
        }
    }
    throw new Error('invalid_deepseek_save_result');
}

export const modelCredentialsService = {
    getStatus(connection: AssistantHttpConnection, signal?: AbortSignal) {
        return requestAssistantJson(connection, { path, timeoutMs: 6000, signal, decode: decodeStatus });
    },
    startChatGpt(connection: AssistantHttpConnection, signal?: AbortSignal) {
        return requestAssistantJson(connection, {
            path: path + '/chatgpt', method: 'POST', timeoutMs: 6000, signal, decode: decodeAuthorization,
        });
    },
    getChatGpt(connection: AssistantHttpConnection, id: string, signal?: AbortSignal) {
        return requestAssistantJson(connection, {
            path: path + '/chatgpt?id=' + encodeURIComponent(id), timeoutMs: 6000, signal, decode: decodeAuthorization,
        });
    },
    cancelChatGpt(connection: AssistantHttpConnection, id: string, signal?: AbortSignal) {
        return requestAssistantJson(connection, {
            path: path + '/chatgpt/cancel?id=' + encodeURIComponent(id), method: 'POST',
            timeoutMs: 6000, signal, decode: decodeAuthorization,
        });
    },
    saveDeepSeek(connection: AssistantHttpConnection, apiKey: string, signal?: AbortSignal) {
        return requestAssistantJson(connection, {
            path: path + '/deepseek', method: 'POST', payload: { apiKey },
            timeoutMs: 15000, signal, decode: decodeDeepSeekResult,
        });
    },
};
