import { app, safeStorage } from 'electron';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { Workspace } from './bridge';

const writes = new Map<string, Promise<void>>();

function location(fingerprint: string, workspace: Workspace, key: string) {
    if (!fingerprint || typeof workspace?.address !== 'string' || !workspace.address
        || (workspace.scope !== undefined && typeof workspace.scope !== 'string')
        || typeof key !== 'string' || !key || key.length > 4096) throw new Error('invalid storage identity');
    const id = createHash('sha256').update(JSON.stringify([fingerprint, workspace.address, workspace.scope, key])).digest('hex');
    return join(app.getPath('userData'), 'workspace-data', id);
}

export async function localGet(fingerprint: string, workspace: Workspace, key: string) {
    const file = location(fingerprint, workspace, key);
    await writes.get(file);
    try {
        return (await safeStorage.decryptStringAsync(await readFile(file))).result;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw new Error('storage read failed');
    }
}

export async function localSet(fingerprint: string, workspace: Workspace, key: string, value: string | null) {
    const file = location(fingerprint, workspace, key);
    if (value !== null && (typeof value !== 'string' || Buffer.byteLength(value) > 100 * 1024 * 1024)) {
        throw new Error('invalid storage data');
    }
    const write = async () => {
        if (value === null) return rm(file, { force: true });
        await mkdir(join(app.getPath('userData'), 'workspace-data'), { recursive: true, mode: 0o700 });
        const temp = file + '.' + randomUUID();
        try {
            await writeFile(temp, await safeStorage.encryptStringAsync(value), { flag: 'wx', mode: 0o600 });
            await rename(temp, file);
        } finally { await rm(temp, { force: true }); }
    };
    const task = (writes.get(file) ?? Promise.resolve()).then(write, write);
    writes.set(file, task);
    try { await task; } finally { if (writes.get(file) === task) writes.delete(file); }
}
