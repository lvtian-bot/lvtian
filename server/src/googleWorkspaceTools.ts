import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { GoogleWorkspaceConnector } from './googleWorkspaceConnector.js';
import type { ApprovalChoice, ApprovalDecision } from './protocol.js';
import {
    GOOGLE_WORKSPACE_TOOLS, MAX_WORKSPACE_ARGUMENT_BYTES, normalizeWorkspaceArguments, workspaceRecord,
    type WorkspaceToolProduct,
} from './googleWorkspaceToolPolicy.js';

const REQUEST_TIMEOUT_MS = 20_000;
const APPROVAL_WINDOW_MS = 6 * 60_000;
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

export type WorkspaceApproval = (prompt: string, signal: AbortSignal, choices?: ApprovalChoice[]) => Promise<ApprovalDecision>;

/** Supplied by a server-owned adapter after authenticating its caller, never by tool input. */
export type WorkspaceCaller =
    | { kind: 'interactive'; approve: WorkspaceApproval }
    | { kind: 'read-only'; operations: Readonly<Partial<Record<WorkspaceToolProduct, readonly string[]>>> };

function failure(error: string): string {
    return JSON.stringify({ error });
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
    constructor(private readonly connector: Pick<GoogleWorkspaceConnector, 'accessProduct'>, private readonly fetcher = fetch) {}

    call(call: WorkspaceToolCall, approve: WorkspaceApproval, callerSignal: AbortSignal): Promise<string> {
        return this.callFor({ kind: 'interactive', approve }, call, callerSignal);
    }

    async callFor(caller: WorkspaceCaller, call: WorkspaceToolCall, callerSignal: AbortSignal): Promise<string> {
        const { product, name } = call;
        const definition = GOOGLE_WORKSPACE_TOOLS[product];
        const written = definition.write.some(tool => tool === name);
        const allowed: readonly string[] = caller.kind === 'interactive'
            ? [...definition.read, ...definition.write]
            : definition.read.filter(tool => caller.operations[product]?.includes(tool));
        if (caller.kind === 'read-only' && (allowed.length === 0 || (name !== 'describe' && !allowed.includes(name)))) {
            return failure('workspace_caller_not_allowed');
        }
        if (name !== 'describe' && !allowed.includes(name)) return failure('workspace_tool_unavailable');
        if (callerSignal.aborted) return failure('workspace_cancelled');
        const approve: WorkspaceApproval = caller.kind === 'interactive' ? caller.approve : async () => false;
        const args = normalizeWorkspaceArguments(product, name, call.arguments);
        if (!args || Buffer.byteLength(JSON.stringify(args)) > MAX_WORKSPACE_ARGUMENT_BYTES) {
            return failure('workspace_invalid_arguments');
        }
        const access = await this.connector.accessProduct(product);
        if (!access || callerSignal.aborted || access.signal.aborted) return failure('workspace_not_authorized');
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
                return limitedResponse(await this.fetcher(input, { ...init, signal: requestSignal, redirect: 'error' }));
            },
        });

        let approvalUnavailable = false;
        let approvalDeclined = false;
        client.setRequestHandler('elicitation/create', async ({ params }) => {
            const schema = params.mode === 'form' ? params.requestedSchema : undefined;
            const choiceSchema = workspaceRecord(schema?.properties.approval_choice);
            const offered = choiceSchema?.enum;
            if (!Array.isArray(offered) || !offered.includes('ALLOW_ONCE')
                || Object.keys(schema?.properties ?? {}).length !== 1
                || Buffer.byteLength(params.message) > MAX_APPROVAL_PREVIEW_BYTES || signal.aborted) {
                approvalUnavailable = true;
                return { action: 'cancel' };
            }
            const names = Array.isArray(choiceSchema?.enumNames) ? choiceSchema.enumNames : [];
            const choices = offered.flatMap((id, index) => {
                const label = names[index];
                return typeof id === 'string' && PERSISTENT_APPROVALS.has(id)
                    && offered.indexOf(id) === index && typeof label === 'string'
                    && label.trim() && Buffer.byteLength(label) <= 512 ? [{ id, label }] : [];
            });
            const decision = await approve(`${definition.label} · Google\n${params.message}`, signal, choices.length ? choices : undefined);
            const selected = typeof decision === 'object' ? choices.find(choice => choice.id === decision.choiceId)?.id : 'ALLOW_ONCE';
            if (decision === false || !selected || signal.aborted) {
                approvalDeclined = true;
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
                return this.render({ tools: result.tools.filter(tool => allowed.includes(tool.name)).map(tool => ({
                    name: tool.name, description: tool.description, inputSchema: tool.inputSchema,
                })) });
            }
            dispatched = true;
            const result = await client.callTool({ name, arguments: args }, { signal, timeout: APPROVAL_WINDOW_MS });
            if (approvalUnavailable) return failure('workspace_google_approval_unavailable');
            if (approvalDeclined) return failure('workspace_action_declined');
            signal.throwIfAborted();
            if (result.isError) return failure(written ? 'workspace_write_not_confirmed' : 'workspace_operation_refused');
            return this.render(result.structuredContent ?? result.content, written);
        } catch {
            return failure(written && dispatched ? 'workspace_write_outcome_unknown' : 'workspace_unavailable');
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
