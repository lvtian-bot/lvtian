import { readFileSync, writeFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Invalid lvtian-server package version');
}
writeFileSync(new URL('../dist/build-version.json', import.meta.url), JSON.stringify({ version }) + '\n');
