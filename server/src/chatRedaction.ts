import type { ToolCallState } from './protocol.js';

const hidden = '[REDACTED]';
const sensitive = /(?:password|passwd|passphrase|pwd|secret|token(?!s\b)|authorization|cookie|api[_-]?key|private[_-]?key|access[_-]?key|credential|密码|密钥|口令)/i;

// 工具的摘要也可能直接来自参数。处理 JSON、命令行、环境变量、HTTP 头和常见凭据格式。
function redactText(text: string): string {
    return text
        .replace(/([?&](?:key|signature|sig|access_token|auth|code)=)[^&\s"']+/gi, '$1' + hidden)
        .replace(/(\b(?:curl\s+.*?\s+)?(?:--user|--password|-u)\s+)(?:"[^"]*"|'[^']*'|\S+)/g, '$1' + hidden)
        .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, hidden)
        .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1' + hidden + '@')
        .replace(/\b(?:Bearer|Basic)\s+[^\s"',;]+/gi, hidden)
        .replace(/((?:authorization|(?:set-)?cookie)\s*:\s*)[^\r\n]+/gi, '$1' + hidden)
        .replace(/((?:password|passwd|passphrase|pwd|secret|token(?!s\b)|authorization|cookie|api[_-]?key|private[_-]?key|access[_-]?key|credential|密码|密钥|口令)["']?\s*(?:[:=]\s*|\s+))(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;&"'}]+)/gi, '$1' + hidden)
        .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w]{15,}|github_pat_[\w]{15,}|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, hidden);
}

export function redact<T>(value: T): T {
    return JSON.parse(JSON.stringify(value, (key, item: unknown) => {
        if (key && sensitive.test(key)) return hidden;
        return typeof item === 'string' ? redactText(item) : item;
    })) as T;
}

export function safeTool(tool: ToolCallState): ToolCallState {
    const { id, status, ...fields } = tool;
    return { id, status, ...redact(fields) };
}
