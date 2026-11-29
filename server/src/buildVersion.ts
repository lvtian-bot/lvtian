import { readFileSync } from 'node:fs';

const { version }: { version?: unknown } = JSON.parse(readFileSync(new URL('./build-version.json', import.meta.url), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Invalid lvtian-server build version; run npm run build');
}
export const SERVER_VERSION = version;
