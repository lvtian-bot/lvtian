import type { ChatHistoryCursor, ChatHistoryPage, ClientMessage, ServerMessage } from '../../shared/chatProtocol';
import { validChatMessage, validChatSync, validId } from '../../shared/chatValidation';
import { validateAssistantServerUrl } from '../../src/utils/assistantEndpointPolicy';
import { buildSshSigPayload, normalizeAuthHost } from '../../src/services/deviceKeyCrypto';
import { isAttachmentBudgetExceeded, ATTACHMENT_FILE_SIZE_LIMIT } from '../../src/utils/attachmentBudget';
import { requestRoute } from './routes';
import { ChatResources } from './chatResources';
import type { Action, Phase, Update } from './bridge';

type Challenge = { timestamp: number; nonce: string };
type Endpoint = Extract<ReturnType<typeof validateAssistantServerUrl>, { ok: true }>;

export class Connection {
    private socket?: WebSocket;
    private timer?: ReturnType<typeof setTimeout>;
    private attempts = 0;
    private established = false;
    private token?: string;
    private resources?: ChatResources;
    private scope?: string;
    private endpoint?: Endpoint;
    private phase: Phase = 'offline';
    private epoch?: string;
    private lastReceived = 0;
    private readonly notify: (update: Update) => void;
    private readonly seed: string;
    private readonly save: (url: string) => void;

    constructor(seed: string, notify: (update: Update) => void, save: (url: string) => void) {
        this.seed = seed;
        this.notify = notify;
        this.save = save;
    }

    get online() { return this.phase === 'online'; }

    chatResources(address: string, scope?: string) {
        if (this.phase === 'online' && address === this.endpoint?.httpUrl && scope === this.scope) return this.resources;
    }

    private status(phase: Phase) {
        this.phase = phase;
        this.notify({ type: 'connection', phase, address: this.endpoint?.httpUrl ?? '' });
    }

    close() {
        clearTimeout(this.timer);
        const old = this.socket;
        this.socket = undefined;
        this.resources?.close();
        this.resources = undefined;
        this.scope = undefined;
        this.token = undefined;
        this.epoch = undefined;
        this.phase = 'offline';
        old?.close();
    }

    connect(input: string) {
        this.close();
        this.attempts = 0;
        this.established = false;
        const endpoint = validateAssistantServerUrl(input, { allowDefaultScheme: true });
        this.endpoint = endpoint.ok ? endpoint : undefined;
        if (!endpoint.ok) return this.status(endpoint.reason === 'invalid_url' ? 'invalid' : 'insecure');
        this.open(endpoint);
    }

    private retry(endpoint: Endpoint) {
        this.close();
        this.attempts = Math.min(this.attempts + 1, 6);
        if (this.attempts > 5 && !this.established) return this.status('failed');
        this.status('retrying');
        this.timer = setTimeout(() => this.open(endpoint), 1000 * 2 ** (this.attempts - 1));
    }

    private heartbeat(ws: WebSocket, endpoint: Endpoint) {
        this.timer = setTimeout(() => {
            if (this.socket !== ws) return;
            if (Date.now() - this.lastReceived > 25000 || ws.readyState !== WebSocket.OPEN) {
                this.retry(endpoint);
                return;
            }
            this.write({ type: 'ping' });
            this.heartbeat(ws, endpoint);
        }, 10000);
    }

    private write(message: ClientMessage) {
        if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
    }

    send(action: Action) {
        if (this.phase !== 'online' || !action) return;
        if (this.socket?.readyState !== WebSocket.OPEN) {
            if (this.endpoint) this.retry(this.endpoint);
            return;
        }
        switch (action.type) {
            case 'chat':
            case 'chat_quote':
                if (action.sessionId !== 'main' || !validId(action.messageId)
                    || typeof action.content !== 'string' || !action.content.trim()
                    || action.content.length > 5000 || (action.type === 'chat_quote' && !validId(action.quoteId))) return;
                if (action.attachments && (!Array.isArray(action.attachments) || isAttachmentBudgetExceeded(action.attachments)
                    || action.attachments.some(file => !validId(file?.name) || 'uri' in file || !['image','file'].includes(file.type)
                        || (typeof file.data === 'string' ? Buffer.byteLength(file.data, 'base64')
                            : typeof file.content === 'string' ? Buffer.byteLength(file.content) : Infinity) > ATTACHMENT_FILE_SIZE_LIMIT))) return;
                break;
            case 'withdraw_unreceived':
            case 'cancel_queued':
                if (action.sessionId !== 'main' || !validId(action.messageId)) return;
                break;
            case 'stop':
                if (action.sessionId !== 'main') return;
                break;
            case 'approval_response':
                if (!validId(action.approvalId) || typeof action.approved !== 'boolean') return;
                break;
            case 'question_response':
                if (!validId(action.requestId) || !Array.isArray(action.answers)) return;
                break;
            case 'mark_read':
                if (action.sessionId !== 'main' || !validId(action.messageId)) return;
                if (action.contentOffset !== undefined && (typeof action.contentOffset !== 'number' || !Number.isSafeInteger(action.contentOffset) || action.contentOffset < 0)) return;
                if (action.replyImageCount !== undefined && (typeof action.replyImageCount !== 'number' || !Number.isSafeInteger(action.replyImageCount) || action.replyImageCount < 0)) return;
                break;
            default: return;
        }
        this.write(action);
    }

    private open(endpoint: Endpoint, challenge?: Challenge) {
        this.status(this.attempts ? 'retrying' : 'connecting');
        let ws: WebSocket;
        try { ws = new WebSocket(endpoint.wsUrl); }
        catch { return this.status('failed'); }
        this.socket = ws;
        const fail = (reason?: Phase) => {
            if (this.socket !== ws) return;
            if (!reason) return this.retry(endpoint);
            this.close();
            this.status(reason);
        };
        const deadline = (ms: number) => {
            clearTimeout(this.timer);
            this.timer = setTimeout(() => fail(), ms);
        };
        deadline(8000);
        ws.onerror = () => fail();
        ws.onclose = () => fail();
        ws.onopen = () => {
            if (ws !== this.socket) return;
            deadline(8000);
            try {
                this.write({ type: 'auth', ...buildSshSigPayload(this.seed, {
                    host: normalizeAuthHost(endpoint.httpUrl), action: 'ws', ...challenge,
                }) });
            } catch { fail('storage'); }
        };
        ws.onmessage = event => {
            if (this.socket !== ws || typeof event.data !== 'string') return;
            let msg: ServerMessage;
            try { msg = JSON.parse(event.data); } catch { return; }
            if (!msg || typeof msg.type !== 'string' || ('sessionId' in msg && msg.sessionId && msg.sessionId !== 'main')) return;
            this.lastReceived = Date.now();
            if (msg.type === 'auth_result') {
                if (this.phase !== 'connecting' && this.phase !== 'retrying') return;
                if (msg.success !== true) {
                    if (!challenge && msg.code === 'CLOCK_SKEW' && msg.serverTime && msg.challenge) {
                        this.close();
                        this.open(endpoint, { timestamp: msg.serverTime, nonce: msg.challenge });
                        return;
                    }
                    return fail(msg.code === 'UNAUTHORIZED' ? 'unauthorized' : 'failed');
                }
                this.token = msg.sessionToken;
                this.status('syncing');
                deadline(20000);
                this.write({ type: 'sync', sessionId: 'main', lastSeq: 0, historyVersion: 1, questionVersion: 1 });
                return;
            }
            if (msg.type === 'sync_result') {
                if (!validChatSync(msg)) return fail('failed');
                if (this.phase === 'syncing' || this.phase === 'online' && msg.workspaceScope && this.scope !== msg.workspaceScope) {
                    this.resources?.close();
                    this.scope = msg.workspaceScope;
                    this.resources = this.token ? new ChatResources(endpoint.httpUrl, this.token, () => {
                        if (this.socket === ws) this.connect(endpoint.httpUrl);
                    }) : undefined;
                }
                if (this.phase === 'syncing') {
                    try { this.save(endpoint.httpUrl); } catch { return fail('storage'); }
                    this.established = true;
                    this.epoch = msg.syncEpoch;
                    this.attempts = 0;
                    clearTimeout(this.timer);
                    this.heartbeat(ws, endpoint);
                    this.status('online');
                }
            }
            if (this.phase === 'online' && msg.type !== 'pong') this.notify(msg);
        };
    }

    async request(target: { address: string; scope?: string }, path: string, body: unknown) {
        const active = this.chatResources(target?.address, target?.scope);
        const url = this.endpoint?.httpUrl;
        if (!active || !url || !this.token) return { status: 0, data: null };
        const route = requestRoute(path, body !== undefined, url.startsWith('https://'));
        if (!route) return { status: 403, data: { code: 'FORBIDDEN' } };
        try {
            const response = await fetch(url + route.path, {
                method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
                headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' },
                redirect: 'error', signal: AbortSignal.any([active.signal, AbortSignal.timeout(route.timeout)]),
            });
            const data: unknown = await response.json().catch(() => null);
            active.signal.throwIfAborted();
            if (response.status === 401) this.connect(url);
            return { status: response.status, data };
        } catch { return { status: 0, data: null }; }
    }

    async history(cursor: ChatHistoryCursor): Promise<ChatHistoryPage | null> {
        const socket = this.socket;
        if (!this.token || !this.endpoint || this.phase !== 'online' || !cursor
            || !this.epoch || cursor.epoch !== this.epoch || !Number.isSafeInteger(cursor.timestamp)
            || !Number.isSafeInteger(cursor.order) || cursor.order <= 0) return null;
        const query = new URLSearchParams({
            epoch: cursor.epoch, beforeTime: String(cursor.timestamp), beforeOrder: String(cursor.order),
        });
        try {
            const response = await fetch(this.endpoint.httpUrl + '/api/chat/history?' + query, {
                headers: { Authorization: 'Bearer ' + this.token }, redirect: 'error', signal: AbortSignal.timeout(15000),
            });
            if (!response.ok) {
                if (this.socket === socket && [401, 409].includes(response.status)) this.connect(this.endpoint.httpUrl);
                return null;
            }
            const page = await response.json() as ChatHistoryPage;
            if (this.socket !== socket || !Array.isArray(page.messages) || !page.messages.every(validChatMessage)
                || (page.historyBefore && page.historyBefore.epoch !== cursor.epoch)) return null;
            return page;
        } catch { return null; }
    }
}
