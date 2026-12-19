import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';

export const defaults = { apiKey: '', transcriptionModel: 'qwen-audio-3.1-asr-flash-filetrans', summaryModel: 'qwen3.8-flash' };
export type Settings = typeof defaults;

export class RecordingSettings {
    constructor(private readonly dir: string) {}

    private async master(create: boolean) {
        const file = path.join(this.dir, 'master');
        if (create) {
            const handle = await open(file, 'wx', 0o600).catch((e: NodeJS.ErrnoException) => {
                if (e.code !== 'EEXIST') throw e;
            });
            if (handle) {
                try { await handle.writeFile(randomBytes(32)); await handle.sync(); }
                finally { await handle.close(); }
            }
        }
        return readFile(file);
    }

    async read(): Promise<Settings> {
        const data = await readFile(path.join(this.dir, 'settings')).catch((e: NodeJS.ErrnoException) => {
            if (e.code !== 'ENOENT') throw e;
        });
        if (!data) return { ...defaults };
        const decipher = createDecipheriv('aes-256-gcm', await this.master(false), data.subarray(0, 12));
        decipher.setAuthTag(data.subarray(12, 28));
        return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
    }

    async update(field: unknown, input: unknown) {
        if ((field !== 'apiKey' && field !== 'transcriptionModel' && field !== 'summaryModel') ||
            typeof input !== 'string' || !(field === 'apiKey' ? /^[!-~]{0,1024}$/ : /^[\w.-]{0,160}$/).test(input)) {
            throw new Error('invalid_settings');
        }
        const file = path.join(this.dir, 'settings');
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        return withFileLock(file, async () => {
            const settings = await this.read();
            settings[field] = input || defaults[field];
            const iv = randomBytes(12);
            const cipher = createCipheriv('aes-256-gcm', await this.master(true), iv);
            const encrypted = Buffer.concat([cipher.update(JSON.stringify(settings)), cipher.final()]);
            await writeFileAtomic(file, Buffer.concat([iv, cipher.getAuthTag(), encrypted]), { mode: 0o600 });
            return settings;
        });
    }
}
