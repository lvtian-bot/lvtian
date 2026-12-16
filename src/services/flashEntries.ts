export interface FlashNote {
    id: string;
    timestamp: string;
    content: string;
    filePath: string;
}

// 新增只有 after，删除只有 before，编辑两者都有。原文用来区分同一秒的多条闪念。
export interface FlashChange {
    path: string;
    id: string;
    before?: string;
    after?: string;
    copies?: number;
}

export const normalizeNoteBody = (body: string) => body.replace(/\r\n?/g, '\n').trimEnd();
export const trimBlankLines = (markdown: string) =>
    markdown.replace(/^(?:[^\S\n]*\n)+|(?:\n[^\S\n]*)+$/g, '');

export function timestamp(now = new Date()) {
    const pad = (n: number) => n.toString().padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
}

function split(text: string) {
    const headers = [...text.matchAll(/^#{1,2}[ \t]+(20\d{2}[-/]\d{1,2}[-/]\d{1,2}[^\r\n]*)/gm)];
    const blocks = headers.map((match, i) => {
        const raw = text.slice(match.index, headers[i + 1]?.index);
        const body = raw.slice(match[0].length).replace(/^\r?\n/, '');
        return { id: match[1].trim(), header: match[0], raw, body: normalizeNoteBody(body) };
    });
    return { prefix: text.slice(0, headers[0]?.index ?? text.length), blocks };
}

export function parseNotes(text: string, filePath = ''): FlashNote[] {
    return split(text).blocks.map(({ id, body }) => ({ id, timestamp: id, content: body, filePath }))
        .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

// 始终在传入的正文上按条操作。未命中的删除不影响其他版本，未命中的编辑保留为新条目。
export function applyChanges(text: string, changes: FlashChange[]): string {
    if (!changes.length) return text;
    const { prefix, blocks } = split(text);
    let changed = false;
    for (const { id, before, after, copies = 1 } of changes) {
        const index = before === undefined ? -1 : blocks.findIndex(b => b.id === id && b.body === before);
        if (after === undefined) {
            if (index >= 0) {
                blocks.splice(index, 1);
                changed = true;
            }
            continue;
        }
        const body = normalizeNoteBody(after);
        if (index >= 0) {
            changed = true;
            const block = blocks[index];
            const eol = block.raw.includes('\r\n') ? '\r\n' : '\n';
            const tail = block.raw.match(/(?:\r?\n[ \t]*)+$/)?.[0] ?? '';
            block.raw = block.header + eol + after + tail;
            block.body = body;
        } else if (blocks.filter(b => b.id === id && b.body === body).length < copies) {
            changed = true;
            const header = '## ' + id;
            blocks.push({ id, header, body, raw: header + '\n' + after });
        }
    }
    if (!changed) return text;
    if (!blocks.length && !prefix.trim()) return '';
    let result = prefix;
    for (const block of blocks) {
        if (result && !result.endsWith('\n')) result += '\n\n';
        result += block.raw;
    }
    return result;
}

// 只折叠还没有发出的连续编辑。已经在途的操作必须等网盘确认。
export function enqueue(pending: FlashChange[], change: FlashChange) {
    const { path, id, before, after } = change;
    if (before !== undefined) {
        for (let index = pending.length - 1; index >= 0; index--) {
            const previous = pending[index];
            if (previous.path !== path || previous.id !== id || previous.after === undefined
                || normalizeNoteBody(previous.after) !== before) continue;
            if (previous.before === after) pending.splice(index, 1);
            else pending[index] = { ...previous, after };
            return;
        }
    }
    if (before !== after) pending.push(change);
}
