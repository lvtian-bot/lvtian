import { normalizePath } from './pathUtils';

export function isSafeWebDavPath(path: string): boolean {
    return !path.includes('\\') && !Array.from(path).some(character => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
    }) && !path.split('/').some(segment => segment === '.' || segment === '..');
}

export function parseWebDavFolder(value: string): string | undefined {
    const path = value.trim();
    if (path.startsWith('/') || /^[a-z][a-z\d+.-]*:/i.test(path)
        || /[%?#]/.test(path) || !isSafeWebDavPath(path)) {
        return undefined;
    }
    return normalizePath(path);
}

export function webDavOrigin(server: string): string | undefined {
    // A DAV base is an HTTP endpoint followed by a path. Credentials are stored separately.
    return /^(https?:\/\/[^\s/@?#\\]+)(?:\/[^\s?#\\]*)?$/i.exec(server)?.[1].toLowerCase();
}
