import type { Workspace } from './bridge';

export async function request<T>(workspace: Workspace, path: string, body?: unknown): Promise<T> {
    const { status, data } = await window.lvtian.request(workspace, path, body);
    if (status >= 200 && status < 300) return data as T;
    const result = data as { code?: string; error?: string } | null;
    throw Object.assign(new Error('request failed'), { status, data, code: result?.code ?? result?.error ?? 'UNAVAILABLE' });
}

export async function localGet<T>(workspace: Workspace, key: string): Promise<T | null> {
    if (!window.lvtian.localGet) return null;
    const text = await window.lvtian.localGet(workspace, key);
    return text == null ? null : JSON.parse(text) as T;
}

export async function localSet(workspace: Workspace, key: string, value: unknown): Promise<void> {
    await window.lvtian.localSet(workspace, key, value == null ? null : JSON.stringify(value));
}
