export type EndpointValidationReason = 'invalid_url' | 'insecure_public_url' | 'https_required';

export type AssistantEndpointValidation =
    | {
        ok: true;
        httpUrl: string;
        wsUrl: string;
        normalizedUrl: string;
        isPrivateOrLocal: boolean;
    }
    | { ok: false; reason: EndpointValidationReason };

export interface ParsedConnectionUrl {
    url: string;
    token: string;
    error?: EndpointValidationReason;
}

const DNS_LABEL_PATTERN = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const LOCALHOST_SUBDOMAIN_RE = new RegExp(`^(?:${DNS_LABEL_PATTERN}\\.)+localhost$`);
const LOCAL_MDNS_RE = new RegExp(`^(?:${DNS_LABEL_PATTERN}\\.)+local$`);
const IPV4_STRICT_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HEXTET_RE = /^[0-9a-f]{1,4}$/;
const EXPLICIT_SCHEME_RE = /^([a-z][a-z\d+.-]*):\/\//i;
const ALLOWED_SCHEMES = new Set(['http', 'https', 'ws', 'wss']);

function isPrivateOrLocalIpv4Octets(a: number, b: number): boolean {
    if (a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
}

function parseStrictIpv4Octets(host: string): [number, number, number, number] | null {
    if (!IPV4_STRICT_RE.test(host)) return null;
    const [a, b, c, d] = host.split('.').map(Number);
    return [a, b, c, d];
}

function parseIpv6Side(side: string, allowTrailingIpv4: boolean): number[] | null {
    if (!side) return [];
    const groups = side.split(':');
    const hextets: number[] = [];
    for (let i = 0; i < groups.length; i += 1) {
        const group = groups[i];
        if (!group) return null;
        if (group.includes('.')) {
            if (!allowTrailingIpv4 || i !== groups.length - 1) return null;
            const octets = parseStrictIpv4Octets(group);
            if (!octets) return null;
            hextets.push(octets[0] * 256 + octets[1], octets[2] * 256 + octets[3]);
        } else {
            if (!HEXTET_RE.test(group)) return null;
            hextets.push(Number.parseInt(group, 16));
        }
    }
    return hextets;
}

function parseIpv6Hextets(host: string): number[] | null {
    if (!host || host.includes('%') || !/^[0-9a-f:.]+$/.test(host)) return null;
    const parts = host.split('::');
    if (parts.length > 2) return null;

    if (parts.length === 1) {
        const hextets = parseIpv6Side(parts[0], true);
        return hextets && hextets.length === 8 ? hextets : null;
    }

    const [leftRaw, rightRaw] = parts;
    if (leftRaw.includes('.')) return null;
    const left = parseIpv6Side(leftRaw, false);
    const right = parseIpv6Side(rightRaw, true);
    if (!left || !right) return null;

    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * 判断主机名是否属于本地回环、RFC 1918 私有局域网、Tailscale/CGNAT 内网或 .local 局域网主机。
 */
export function isPrivateOrLocalHost(rawHostname: string): boolean {
    let host = rawHostname.trim().toLowerCase();
    if (!host) return false;

    const bracketed = /^\[(.*)\]$/.exec(host);
    if (bracketed) {
        if (!bracketed[1].includes(':')) return false;
        host = bracketed[1];
    }

    if (host.includes(':')) {
        const hextets = parseIpv6Hextets(host);
        if (!hextets) return false;
        const isLoopback = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0
            && hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1;
        if (isLoopback) return true;
        if (hextets[0] >= 0xfc00 && hextets[0] <= 0xfdff) return true;
        if (hextets[0] >= 0xfe80 && hextets[0] <= 0xfebf) return true;

        const isIpv4Mapped = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0
            && hextets[4] === 0 && hextets[5] === 0xffff;
        if (isIpv4Mapped) {
            return isPrivateOrLocalIpv4Octets(Math.floor(hextets[6] / 256), hextets[6] % 256);
        }
        return false;
    }

    if (host.endsWith('.')) {
        if (host === '.' || host.endsWith('..')) return false;
        host = host.slice(0, -1);
    }

    if (host === 'localhost' || LOCALHOST_SUBDOMAIN_RE.test(host) || LOCAL_MDNS_RE.test(host)) {
        return true;
    }

    const ipv4 = parseStrictIpv4Octets(host);
    return ipv4 !== null && isPrivateOrLocalIpv4Octets(ipv4[0], ipv4[1]);
}

function hasControlOrSpaceOrBackslash(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 32 || code === 127) return true;
    }
    return /[\s\\]/.test(value) || value.startsWith('//');
}

function hasUnsafeBaseChars(value: string): boolean {
    return hasControlOrSpaceOrBackslash(value) || /[?#]/.test(value);
}

function isValidParsedHostname(hostname: string): boolean {
    return Boolean(hostname) && hostname !== '.' && !hostname.startsWith('.') && !hostname.includes('..');
}

function isBareHostnameAcceptable(hostname: string): boolean {
    if (isPrivateOrLocalHost(hostname)) return true;
    if (hostname.startsWith('[') && hostname.endsWith(']')) return true;
    const stripped = hostname.endsWith('.') && !hostname.endsWith('..') ? hostname.slice(0, -1) : hostname;
    return stripped.includes('.');
}

function parseHttpEquivalentUrl(rawUrl: string): URL | null {
    try {
        const parsed = new URL(rawUrl);
        if (!isValidParsedHostname(parsed.hostname) || parsed.username || parsed.password || parsed.port === '0') {
            return null;
        }
        return parsed;
    } catch {
        return null;
    }
}

/**
 * 校验助理服务端地址并按安全策略检查公网加密传输要求：
 * 公网地址强制要求 HTTPS/WSS，明文 HTTP/WS 仅限本地回环、私有局域网和虚拟内网。
 */
export function validateAssistantServerUrl(
    rawInput: string,
    options?: { allowDefaultScheme?: boolean; allowPrivateHttp?: boolean },
): AssistantEndpointValidation {
    const allowDefaultScheme = options?.allowDefaultScheme ?? false;
    const allowPrivateHttp = options?.allowPrivateHttp ?? true;
    const trimmed = rawInput.trim();
    if (!trimmed || hasUnsafeBaseChars(trimmed)) {
        return { ok: false, reason: 'invalid_url' };
    }

    const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed);
    let originalScheme: 'http' | 'https' | 'ws' | 'wss';
    let urlForHttpParse: string;

    if (schemeMatch) {
        const candidate = schemeMatch[1].toLowerCase();
        if (!ALLOWED_SCHEMES.has(candidate)) {
            return { ok: false, reason: 'invalid_url' };
        }
        const remainder = trimmed.slice(schemeMatch[0].length);
        if (!/^[^/@]+(?:\/|$)/.test(remainder)) {
            return { ok: false, reason: 'invalid_url' };
        }
        originalScheme = candidate as 'http' | 'https' | 'ws' | 'wss';
        const httpEquivalent = candidate === 'ws' ? 'http' : candidate === 'wss' ? 'https' : candidate;
        urlForHttpParse = `${httpEquivalent}://${remainder}`;
    } else {
        if (!allowDefaultScheme) {
            return { ok: false, reason: 'invalid_url' };
        }
        if (!trimmed.startsWith('[') && /^[a-z][a-z\d+.-]*:(?!\d+(?:\/|$))/i.test(trimmed)) {
            return { ok: false, reason: 'invalid_url' };
        }
        if (!/^[^/@]+(?:\/|$)/.test(trimmed)) {
            return { ok: false, reason: 'invalid_url' };
        }
        const probe = parseHttpEquivalentUrl(`https://${trimmed}`);
        if (!probe || !isBareHostnameAcceptable(probe.hostname)) {
            return { ok: false, reason: 'invalid_url' };
        }
        originalScheme = isPrivateOrLocalHost(probe.hostname) ? 'http' : 'https';
        urlForHttpParse = `${originalScheme}://${trimmed}`;
    }

    const parsed = parseHttpEquivalentUrl(urlForHttpParse);
    if (!parsed) {
        return { ok: false, reason: 'invalid_url' };
    }

    const isEncrypted = originalScheme === 'https' || originalScheme === 'wss';
    const isPrivateOrLocal = isPrivateOrLocalHost(parsed.hostname);
    if (!isEncrypted && !isPrivateOrLocal) {
        return { ok: false, reason: 'insecure_public_url' };
    }
    if (!isEncrypted && !allowPrivateHttp) {
        return { ok: false, reason: 'https_required' };
    }

    const httpUrl = parsed.toString().replace(/\/+$/, '');
    const wsUrl = httpUrl.replace(/^http:\/\//, 'ws://').replace(/^https:\/\//, 'wss://');
    const normalizedUrl = originalScheme === 'ws' || originalScheme === 'wss' ? wsUrl : httpUrl;

    return {
        ok: true,
        httpUrl,
        wsUrl,
        normalizedUrl,
        isPrivateOrLocal,
    };
}

/**
 * 解析一键配置链接，提取服务地址与 Token，并校验公网传输安全性。
 */
export function parseAssistantConnectionInput(rawInput: string): ParsedConnectionUrl {
    const trimmed = rawInput.trim();
    if (!trimmed || hasControlOrSpaceOrBackslash(trimmed)) {
        return { url: '', token: '', error: 'invalid_url' };
    }

    const schemeMatch = EXPLICIT_SCHEME_RE.exec(trimmed);
    let urlForTokenParse: string;
    if (schemeMatch) {
        const candidate = schemeMatch[1].toLowerCase();
        if (!ALLOWED_SCHEMES.has(candidate)) {
            return { url: '', token: '', error: 'invalid_url' };
        }
        const remainder = trimmed.slice(schemeMatch[0].length);
        if (!/^[^/@?#]+(?:[/?#]|$)/.test(remainder)) {
            return { url: '', token: '', error: 'invalid_url' };
        }
        const httpEquivalent = candidate === 'ws' ? 'http' : candidate === 'wss' ? 'https' : candidate;
        urlForTokenParse = `${httpEquivalent}://${remainder}`;
    } else {
        if (!trimmed.startsWith('[') && /^[a-z][a-z\d+.-]*:(?!\d+(?:\/|\?|#|$))/i.test(trimmed)) {
            return { url: '', token: '', error: 'invalid_url' };
        }
        if (!/^[^/@?#]+(?:[/?#]|$)/.test(trimmed)) {
            return { url: '', token: '', error: 'invalid_url' };
        }
        urlForTokenParse = `https://${trimmed}`;
    }

    const parsedForToken = parseHttpEquivalentUrl(urlForTokenParse);
    if (!parsedForToken) {
        return { url: '', token: '', error: 'invalid_url' };
    }

    const rawBase = trimmed.split(/[?#]/, 1)[0];
    const validated = validateAssistantServerUrl(rawBase, {
        allowDefaultScheme: !schemeMatch,
        allowPrivateHttp: true,
    });
    if (!validated.ok) {
        return { url: '', token: '', error: validated.reason };
    }

    const token = parsedForToken.searchParams.get('token')?.trim() || '';
    return { url: validated.normalizedUrl, token };
}
