import {
    Client, InsufficientScopeError, ProtocolError, SdkError, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { GoogleWorkspaceConnector } from './googleWorkspaceConnector.js';
import type { ApprovalChoice, ApprovalDecision } from './protocol.js';
import {
    GOOGLE_WORKSPACE_TOOLS, MAX_WORKSPACE_ARGUMENT_BYTES, normalizeWorkspaceArguments, workspaceRecord,
    type WorkspaceToolProduct,
} from './googleWorkspaceToolPolicy.js';

const REQUEST_TIMEOUT_MS = 20_000;
const APPROVAL_WINDOW_MS = 6 * 60_000;
const DESCRIBE_CACHE_TTL_MS = 60_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_RESULT_BYTES = 192 * 1024;
const MAX_APPROVAL_PREVIEW_BYTES = 16_000;
const PERSISTENT_APPROVALS = new Set([
    'ALLOW_TOOL_ALWAYS', 'ALLOW_RESOURCE_ALWAYS', 'ALLOW_OWNER_ALWAYS', 'ALLOW_AUDIENCE_ALWAYS',
]);

export interface WorkspaceToolCall {
    product: WorkspaceToolProduct;
    name: string;
    arguments: Record<string, unknown>;
}

export interface WorkspaceApprovalMeta {
    toolName: string;
    params: Record<string, unknown>;
}

export type WorkspaceApproval = (
    prompt: string,
    signal: AbortSignal,
    choices?: ApprovalChoice[],
    meta?: WorkspaceApprovalMeta,
) => Promise<ApprovalDecision>;

interface CachedDescription {
    authorization: AbortSignal;
    expiresAt: number;
    value: string;
}

class WorkspaceRateLimitError extends Error {}

function failure(error: string, cause?: string): string {
    return JSON.stringify({ error, cause });
}

function workspaceErrorCode(error: unknown): string | undefined {
    for (let current = error; current instanceof Error; current = current.cause) {
        if (current instanceof InsufficientScopeError) return 'workspace_google_insufficient_scope';
        if (current instanceof WorkspaceRateLimitError) return 'workspace_google_rate_limited';
        if (current instanceof SdkHttpError) {
            if (current.status === 401) return 'workspace_google_authentication_failed';
            if (current.status === 403) return 'workspace_google_access_denied';
            if (current.status >= 500) return 'workspace_google_server_error';
        }
        if (current.name === 'TimeoutError' || (current instanceof SdkError && current.code === SdkErrorCode.RequestTimeout)) {
            return 'workspace_google_timeout';
        }
        if (current instanceof ProtocolError) return 'workspace_google_protocol_error';
    }
}

function limitedResponse(response: Response): Response {
    if (!response.body) return response;
    let bytes = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            bytes += chunk.byteLength;
            if (bytes > MAX_RESPONSE_BYTES) throw new Error('workspace_response_too_large');
            controller.enqueue(chunk);
        },
    }));
    return new Response(body, { status: response.status, headers: response.headers });
}

export class GoogleWorkspaceTools {
    private readonly descriptions = new Map<WorkspaceToolProduct, CachedDescription>();

    constructor(private readonly connector: Pick<GoogleWorkspaceConnector, 'accessProduct'>, private readonly fetcher = fetch) {}

    async call(call: WorkspaceToolCall, approve: WorkspaceApproval | undefined, callerSignal: AbortSignal): Promise<string> {
        const { product, name } = call;
        const definition = GOOGLE_WORKSPACE_TOOLS[product];
        const written = definition.write.some(tool => tool === name);
        const allowed: readonly string[] = [...definition.read, ...definition.write];
        if (name !== 'describe' && !allowed.includes(name)) return failure('workspace_tool_unavailable');
        if (callerSignal.aborted) return failure('workspace_cancelled');
        const args = normalizeWorkspaceArguments(product, name, call.arguments);
        if (!args || Buffer.byteLength(JSON.stringify(args)) > MAX_WORKSPACE_ARGUMENT_BYTES) {
            return failure('workspace_invalid_arguments');
        }
        const access = await this.connector.accessProduct(product);
        if (callerSignal.aborted) return failure('workspace_cancelled');
        if (!access || access.signal.aborted) return failure('workspace_not_authorized');
        if (name === 'describe') {
            const cached = this.descriptions.get(product);
            if (cached?.authorization === access.signal && cached.expiresAt > Date.now()) return cached.value;
            this.descriptions.delete(product);
        }
        const signal = AbortSignal.any([callerSignal, access.signal, AbortSignal.timeout(APPROVAL_WINDOW_MS)]);
        const client = new Client({ name: '绿天', version: '1.0.0' }, {
            versionNegotiation: { mode: 'auto', probe: { timeoutMs: REQUEST_TIMEOUT_MS } },
            capabilities: { elicitation: { form: {} } },
            inputRequired: { maxRounds: 1 },
        });
        const endpoint = new URL(definition.endpoint);
        const transport = new StreamableHTTPClientTransport(endpoint, {
            requestInit: { redirect: 'error', headers: { authorization: `Bearer ${access.token}` } },
            onInsufficientScope: 'throw',
            fetch: async (input, init) => {
                if (new URL(input instanceof Request ? input.url : input).href !== endpoint.href) {
                    throw new Error('workspace_unexpected_endpoint');
                }
                const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
                const requestSignal = AbortSignal.any(init?.signal ? [init.signal, signal, timeout] : [signal, timeout]);
                const response = await this.fetcher(input, { ...init, signal: requestSignal, redirect: 'error' });
                // The SDK otherwise treats a 429 discovery response as grounds for another handshake.
                if (response.status === 429) {
                    void response.body?.cancel().catch(() => undefined);
                    throw new WorkspaceRateLimitError();
                }
                return limitedResponse(response);
            },
        });

        let approvalError: string | undefined;
        client.setRequestHandler('elicitation/create', async ({ params }) => {
            if (!approve) {
                approvalError = 'workspace_google_approval_required';
                return { action: 'cancel' };
            }
            const schema = params.mode === 'form' ? params.requestedSchema : undefined;
            const choiceSchema = workspaceRecord(schema?.properties.approval_choice);
            const offered = choiceSchema?.enum;
            if (!Array.isArray(offered) || !offered.includes('ALLOW_ONCE')
                || Object.keys(schema?.properties ?? {}).length !== 1
                || Buffer.byteLength(params.message) > MAX_APPROVAL_PREVIEW_BYTES || signal.aborted) {
                approvalError = 'workspace_google_approval_unavailable';
                return { action: 'cancel' };
            }
            const names = Array.isArray(choiceSchema?.enumNames) ? choiceSchema.enumNames : [];
            const choices = offered.flatMap((id, index) => {
                const label = names[index];
                return typeof id === 'string' && PERSISTENT_APPROVALS.has(id)
                    && offered.indexOf(id) === index && typeof label === 'string'
                    && label.trim() && Buffer.byteLength(label) <= 512 ? [{ id, label }] : [];
            });
            const decision = await approve(
                `${definition.label} · Google\n${params.message}`,
                signal,
                choices.length ? choices : undefined,
                { toolName: `google_${product}:${name}`, params: args },
            );
            const selected = typeof decision === 'object' ? choices.find(choice => choice.id === decision.choiceId)?.id : 'ALLOW_ONCE';
            if (decision === false || !selected || signal.aborted) {
                approvalError = 'workspace_action_declined';
                return { action: 'cancel' };
            }
            return { action: 'accept', content: { approval_choice: selected } };
        });
        let dispatched = false;
        try {
            signal.throwIfAborted();
            const options = { signal, timeout: REQUEST_TIMEOUT_MS };
            await client.connect(transport, options);
            if (name === 'describe') {
                const result = await client.listTools({}, options);
                signal.throwIfAborted();
                const tools = result.tools.filter(tool => allowed.includes(tool.name)).map(tool => ({
                    name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
                }));
                const value = JSON.stringify({ data: { tools } });
                if (Buffer.byteLength(value) > MAX_MODEL_RESULT_BYTES) return failure('workspace_result_too_large');
                const ttl = typeof result.ttlMs === 'number' ? Math.min(result.ttlMs, DESCRIBE_CACHE_TTL_MS) : DESCRIBE_CACHE_TTL_MS;
                if (ttl > 0) this.descriptions.set(product, { authorization: access.signal, expiresAt: Date.now() + ttl, value });
                return value;
            }
            dispatched = true;
            const result = await client.callTool({ name, arguments: args }, { signal, timeout: APPROVAL_WINDOW_MS });
            if (approvalError) return failure(approvalError);
            signal.throwIfAborted();
            if (result.isError) return failure(written ? 'workspace_write_not_confirmed' : 'workspace_operation_refused');
            return this.render(result.structuredContent ?? result.content, written);
        } catch (error: unknown) {
            if (approvalError) return failure(approvalError);
            const cause = callerSignal.aborted ? 'workspace_cancelled' : access.signal.aborted ? 'workspace_not_authorized'
                : workspaceErrorCode(error);
            if (written && dispatched) return failure('workspace_write_outcome_unknown', cause);
            return failure(cause ?? 'workspace_unavailable');
        } finally {
            await client.close().catch(() => undefined);
        }
    }

    private render(value: unknown, written = false): string {
        const serialized = JSON.stringify({ data: value });
        if (Buffer.byteLength(serialized) <= MAX_MODEL_RESULT_BYTES) return serialized;
        return failure(written ? 'workspace_write_outcome_unknown' : 'workspace_result_too_large');
    }
}
