import { randomBytes } from 'node:crypto';

// Wire formats and headers follow Tencent/openclaw-weixin's docs/protocol.md.
export const ILINK_ORIGIN = 'https://ilinkai.weixin.qq.com';
const CHANNEL_VERSION = '3.0.0';
const [major, minor, patch] = CHANNEL_VERSION.split('.').map(Number);
const CLIENT_VERSION = String(major * 65536 + minor * 256 + patch);

export interface WeixinBinding {
    id: string;
    origin: string;
    botId: string;
    ownerId: string;
    token: string;
}

export function weixinOrigin(value: string): string {
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname.endsWith('.weixin.qq.com')
        || url.port || url.username || url.password || url.href !== url.origin + '/') {
        throw new Error('Invalid WeChat iLink origin');
    }
    return url.origin;
}

export class IlinkError extends Error {
    constructor(readonly sessionExpired = false) { super('WeChat iLink request failed'); }
}

export class WeixinIlink {
    constructor(private readonly request: typeof fetch = fetch) {}

    private async call(origin: string, api: string, signal: AbortSignal, body?: object, token?: string) {
        const headers: Record<string, string> = {
            'iLink-App-Id': 'bot',
            'iLink-App-ClientVersion': CLIENT_VERSION,
        };
        if (body) {
            headers['Content-Type'] = 'application/json';
            headers.AuthorizationType = 'ilink_bot_token';
            headers['X-WECHAT-UIN'] = Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64');
        }
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await this.request(`${origin}/ilink/bot/${api}`, {
            method: body ? 'POST' : 'GET',
            headers,
            body: body ? JSON.stringify(token ? { ...body,
                base_info: { channel_version: CHANNEL_VERSION, bot_agent: 'Lvtian' },
            } : body) : undefined,
            redirect: 'error',
            signal,
        });
        if (!response.ok) {
            await response.body?.cancel().catch(() => undefined);
            throw new IlinkError(response.status === 401 || response.status === 403);
        }
        const data: unknown = await response.json();
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new IlinkError();
        const result = data as Record<string, unknown>;
        if ((result.ret !== undefined && result.ret !== 0) || (result.errcode !== undefined && result.errcode !== 0)) {
            throw new IlinkError(result.ret === -14 || result.errcode === -14);
        }
        return result;
    }

    getQrCode() {
        return this.call(ILINK_ORIGIN, 'get_bot_qrcode?bot_type=3', AbortSignal.timeout(15_000), { local_token_list: [] });
    }

    getQrStatus(origin: string, code: string, pin?: string) {
        const query = new URLSearchParams({ qrcode: code });
        if (pin) query.set('verify_code', pin);
        return this.call(origin, `get_qrcode_status?${query}`, AbortSignal.timeout(35_000));
    }

    getUpdates(binding: WeixinBinding, cursor: string, timeoutMs: number, signal: AbortSignal) {
        return this.call(binding.origin, 'getupdates', AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
            { get_updates_buf: cursor }, binding.token);
    }

    getConfig(binding: WeixinBinding, context: string, signal: AbortSignal) {
        return this.call(binding.origin, 'getconfig', AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            { ilink_user_id: binding.ownerId, context_token: context }, binding.token);
    }

    sendTyping(binding: WeixinBinding, ticket: string, typing: boolean, signal: AbortSignal) {
        return this.call(binding.origin, 'sendtyping', AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
            { ilink_user_id: binding.ownerId, typing_ticket: ticket, status: typing ? 1 : 2 }, binding.token);
    }

    sendText(binding: WeixinBinding, context: string, clientId: string, text: string, signal: AbortSignal) {
        return this.call(binding.origin, 'sendmessage', AbortSignal.any([signal, AbortSignal.timeout(15_000)]), {
            msg: {
                from_user_id: '', to_user_id: binding.ownerId, client_id: clientId, context_token: context,
                message_type: 2, message_state: 2, item_list: [{ type: 1, text_item: { text } }],
            },
        }, binding.token);
    }
}
