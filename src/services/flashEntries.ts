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
    header?: string; // 粘贴旧版日期标题时保留原有写法
    copies?: number;
    remaining?: number; // 删除或编辑后至少还应保留的相同原文份数
    outcome?: [original: number, replacement: number]; // 整批完成后，同一时间戳下原文、新正文各有几份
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

// 正文中的日期标题在下次读取时也会成为条目边界。入队时按相同规则拆分，
// 让局部编辑、删除以及丢失回执后的重试都使用文件中实际可定位的原文。
function entryChanges(change: FlashChange): FlashChange[] {
    if (!change.after) return [change];
    const { prefix, blocks } = split(change.after);
    if (!blocks.length) return [change];
    const parts = [{ ...change, after: prefix }, ...blocks.map(block => ({
        path: change.path, id: block.id, header: block.header,
        after: block.raw.slice(block.header.length).replace(/^\r?\n/, ''),
    }))];
    const counts = new Map<string, number>();
    return parts.map(part => {
        const key = JSON.stringify([part.id, normalizeNoteBody(part.after)]);
        const copies = (counts.get(key) ?? 0) + 1;
        counts.set(key, copies);
        return copies > 1 ? { ...part, copies } : part;
    });
}

// 始终在传入的正文上按条操作。未命中的删除不影响其他版本，未命中的编辑保留为新条目。
export function applyChanges(text: string, changes: FlashChange[]): string {
    return changes.length ? planChanges(text, changes.flatMap(entryChanges), { recordOutcome: false }).content : text;
}

// 同秒操作可能再次引入先前的原文。用整批最终份数判断是否已执行，
// 避免把后来写入的同名条目当成旧操作的目标。无关正文和其他时间戳单独处理。
function countOutcomes(blocks: { id: string; body: string }[], changes: FlashChange[]) {
    const ids = new Set(changes.map(change => change.id));
    const groups = new Map<string, Map<string, number>>();
    for (const { id, body } of blocks) {
        if (!ids.has(id)) continue;
        const counts = groups.get(id) ?? new Map<string, number>();
        counts.set(body, (counts.get(body) ?? 0) + 1);
        groups.set(id, counts);
    }
    return ({ id, before, after }: FlashChange): [number, number] => {
        const counts = groups.get(id);
        return [before === undefined ? 0 : counts?.get(before) ?? 0,
            after === undefined ? 0 : counts?.get(normalizeNoteBody(after)) ?? 0];
    };
}

export function planChanges(text: string, changes: FlashChange[], { recordOutcome = true } = {}) {
    const { prefix, blocks } = split(text);
    const incomplete = new Set<string>();
    if (changes.some(change => change.outcome)) {
        const current = countOutcomes(blocks, changes);
        for (const change of changes) {
            if (!change.outcome) continue;
            const [before, after] = current(change);
            if (change.outcome[0] !== before || change.outcome[1] !== after) incomplete.add(change.id);
        }
    }
    let prepared = changes;
    let changed = false;
    for (const [position, change] of changes.entries()) {
        const { id, before, after, copies = 1, remaining = 0 } = change;
        // 展示时在途批次后还可能有新保存的操作，新操作没有旧批次的结果。
        if (change.outcome && !incomplete.has(id)) continue;
        let index = -1;
        if (before !== undefined) {
            const matches = blocks.filter(b => b.id === id && b.body === before);
            if (matches.length > remaining) index = blocks.indexOf(matches[0]);
            // 原文完全相同的副本没有独立标识。写入前记住保留数量，重试只消耗超出的份数。
            if (matches.length - 1 > remaining) {
                if (prepared === changes) prepared = changes.slice();
                prepared[position] = { ...change, remaining: matches.length - 1 };
            }
        }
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
            block.raw = block.header + eol + after + (after.endsWith('\n') ? '' : tail);
            block.body = body;
        } else if (blocks.filter(b => b.id === id && b.body === body).length < copies) {
            changed = true;
            const header = change.header ?? '## ' + id;
            blocks.push({ id, header, body, raw: header + '\n' + after });
        }
    }
    if (!changed) return { content: text, prepared };
    if (recordOutcome && changes.length > 1) {
        const final = countOutcomes(blocks, changes);
        prepared = prepared.map(change => ({ ...change, outcome: final(change) }));
    }
    if (!blocks.length && !prefix.trim()) return { content: '', prepared };
    let result = prefix;
    for (const block of blocks) {
        if (result && !result.endsWith('\n')) result += '\n\n';
        result += block.raw;
    }
    return { content: result, prepared };
}

// 只折叠还没有发出的连续编辑。已经在途的操作必须等服务器确认。
export function enqueue(pending: FlashChange[], change: FlashChange) {
    for (const part of entryChanges(change)) enqueueEntry(pending, part);
}

function enqueueEntry(pending: FlashChange[], change: FlashChange) {
    const { path, id, before, after } = change;
    if (before !== undefined) {
        for (let index = pending.length - 1; index >= 0; index--) {
            const previous = pending[index];
            if (previous.path !== path || previous.id !== id || previous.after === undefined
                || normalizeNoteBody(previous.after) !== before) continue;
            if (previous.before === after) pending.splice(index, 1);
            else pending[index] = { ...previous, after, copies: undefined };
            return;
        }
    }
    if (before !== after) pending.push(change);
}
