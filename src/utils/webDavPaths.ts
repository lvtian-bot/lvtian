import { normalizePath } from './pathUtils';

export function isSafeWebDavPath(path: string): boolean {
    let localPath = path;
    try {
        // Local storage decodes URI escapes before joining the path.
        localPath = decodeURI(path);
    } catch {
        // A literal percent sign is valid in an existing file name.
    }
    return !localPath.includes('\\') && !Array.from(localPath).some(character => {
        const code = character.charCodeAt(0);
        return code < 32 || code === 127;
    }) && !localPath.split('/').some(segment => segment === '.' || segment === '..');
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
