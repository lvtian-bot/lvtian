import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = file => JSON.parse(readFileSync(new URL(file, root), 'utf8'));
const app = read('package.json').version;
const server = read('server/package.json').version;
const lock = read('server/package-lock.json');
const tag = process.argv[2];

if (typeof app !== 'string' || !/^\d+\.\d+\.\d+$/.test(app)) {
    throw new Error('App package.json must declare a numeric product version');
}
if (server !== app || lock.version !== app || lock.packages?.['']?.version !== app) {
    throw new Error(`Product version mismatch: App=${app}, server=${server}, server lockfile=${lock.version}/${lock.packages?.['']?.version}`);
}
if (tag !== undefined && tag !== `v${app}`) {
    throw new Error(`Release tag ${tag} does not match product version v${app}`);
}
console.log(app);
