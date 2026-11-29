import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { weixinOrigin, type WeixinBinding } from './weixinIlink.js';

export function privateWeixinDir(dir: string, roots: string[]): string {
    if (!process.getuid || !path.isAbsolute(dir)) throw new Error('WeChat requires an absolute private directory on POSIX');
    const realDir = fs.realpathSync(dir);
    const stat = fs.lstatSync(realDir);
    if (path.resolve(dir) !== realDir || !stat.isDirectory() || stat.uid !== process.getuid()
        || (stat.mode & 0o777) !== 0o700) throw new Error('WeChat directory must be owned by the service user and mode 0700');
    for (const root of roots) {
        const realRoot = fs.realpathSync(root);
        if (contains(realRoot, realDir) || contains(realDir, realRoot)) {
            throw new Error('WeChat directory must be outside the server file roots');
        }
    }
    return realDir;
}

function contains(parent: string, child: string): boolean {
    const relative = path.relative(parent, child);
    return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

export function parseWeixinBinding(raw: unknown): WeixinBinding {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid WeChat binding');
    const { id, origin, botId, ownerId, token } = raw as Record<string, unknown>;
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || typeof origin !== 'string'
        || typeof botId !== 'string' || !botId || typeof ownerId !== 'string' || !ownerId
        || typeof token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(token)) throw new Error('Invalid WeChat binding');
    return { id, origin: weixinOrigin(origin), botId, ownerId, token };
}

export function loadWeixinBinding(dir: string): WeixinBinding {
    const filename = path.join(dir, 'binding.json');
    const stat = fs.lstatSync(filename);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600
        || stat.size > 16_384) throw new Error('Invalid WeChat binding file');
    return parseWeixinBinding(JSON.parse(fs.readFileSync(filename, 'utf8')));
}

export function saveNewWeixinBinding(dir: string, binding: WeixinBinding): void {
    const temporary = path.join(dir, `binding-${randomUUID()}.tmp`);
    fs.writeFileSync(temporary, JSON.stringify(binding), { mode: 0o600, flag: 'wx', flush: true });
    try {
        fs.linkSync(temporary, path.join(dir, 'binding.json'));
    } finally {
        fs.unlinkSync(temporary);
    }
}
