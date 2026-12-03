import { GOOGLE_WORKSPACE_TOOLS, isWorkspaceToolProduct, workspaceRecord, type WorkspaceToolProduct } from './googleWorkspaceToolPolicy.js';

export type NativeWorkspaceReads = Readonly<Partial<Record<WorkspaceToolProduct, readonly string[]>>>;
export type NativeWorkspaceReadGrants = Readonly<Record<string, NativeWorkspaceReads>>;

const SESSION_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const invalid = () => { throw new Error('native_workspace_invalid_read_grants'); };

/** Host-owned configuration only. A task prompt cannot add, expand, or persist a grant. */
export function parseNativeWorkspaceReadGrants(source: string | undefined): NativeWorkspaceReadGrants {
    if (!source) return {};
    if (Buffer.byteLength(source) > 24_000) return invalid();
    let root: Record<string, unknown> | undefined;
    try { root = workspaceRecord(JSON.parse(source)); } catch { return invalid(); }
    if (!root || Object.keys(root).length > 64) return invalid();
    const result: Record<string, NativeWorkspaceReads> = Object.create(null);
    for (const [id, value] of Object.entries(root)) {
        const raw = workspaceRecord(value);
        if (!SESSION_ID.test(id) || !raw || !Object.keys(raw).length) return invalid();
        const operations: Partial<Record<WorkspaceToolProduct, readonly string[]>> = {};
        for (const [product, names] of Object.entries(raw)) {
            if (!isWorkspaceToolProduct(product) || !Array.isArray(names) || !names.length || new Set(names).size !== names.length) return invalid();
            const allowed: readonly string[] = GOOGLE_WORKSPACE_TOOLS[product].read;
            if (!names.every((name: unknown): name is string => typeof name === 'string' && allowed.includes(name))) return invalid();
            operations[product] = Object.freeze([...names]);
        }
        result[id] = Object.freeze(operations);
    }
    return Object.freeze(result);
}
