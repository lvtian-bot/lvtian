import { requireOptionalNativeModule } from 'expo';
import { fetch } from 'expo/fetch';
import type { AssistantHttpFetch } from './assistantHttpClient';

interface Exchange {
    start(url: string, method: string, headers: Record<string, string>, body: string | null): Promise<{
        status: number;
        headers: Record<string, string>;
    }>;
    text(): Promise<string>;
    cancel(timedOut: boolean): void;
    release(): void;
}

const native = requireOptionalNativeModule<{ Exchange: new () => Exchange }>('LvtianHttp');

export const assistantTransport: AssistantHttpFetch = !native?.Exchange ? (url, request) => fetch(url, request) : async (url, request) => {
    const { signal, method, headers, body } = request;
    if (signal.aborted) throw new Error('cancelled');

    const exchange = new native.Exchange();
    const abort = () => exchange.cancel(signal.reason === 'timeout');
    const release = () => {
        signal.removeEventListener('abort', abort);
        exchange.release();
    };
    signal.addEventListener('abort', abort, { once: true });

    try {
        const response = await exchange.start(url, method, headers, body ?? null);
        const fields = new Headers(response.headers);
        // 收到响应头就停止重试计时。即使调用方只读状态码，也要读完并释放响应。
        const text = exchange.text().finally(release);
        text.catch(() => undefined);
        return {
            ok: response.status >= 200 && response.status < 300,
            status: response.status,
            redirected: false,
            headers: fields,
            json: async (): Promise<unknown> => JSON.parse(await text),
        };
    } catch (error) {
        release();
        throw error;
    }
};
