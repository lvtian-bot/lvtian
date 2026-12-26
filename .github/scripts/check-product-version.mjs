import { readFileSync } from 'node:fs';

const root = new URL('../../', import.meta.url);
const read = file => JSON.parse(readFileSync(new URL(file, root), 'utf8'));
const app = read('package.json').version;
const server = read('server/package.json').version;
const lock = read('server/package-lock.json');
const desktop = read('desktop/package.json');
const desktopLock = read('desktop/package-lock.json');
const tag = process.argv[2];

if (typeof app !== 'string' || !/^\d+\.\d+\.\d+$/.test(app)) {
    throw new Error('App package.json must declare a numeric product version');
}
if (server !== app || lock.version !== app || lock.packages?.['']?.version !== app) {
    throw new Error(`Product version mismatch: App=${app}, server=${server}, server lockfile=${lock.version}/${lock.packages?.['']?.version}`);
}
// Windows 安装包由 electron-builder 的 extraMetadata 注入统一版本，桌面清单不单独维护版本号。
if (desktop.version !== undefined || desktopLock.version !== undefined || desktopLock.packages?.['']?.version !== undefined) {
    throw new Error('Desktop package must use the shared product version');
}
if (tag !== undefined && tag !== `v${app}`) {
    throw new Error(`Release tag ${tag} does not match product version v${app}`);
}
console.log(app);
