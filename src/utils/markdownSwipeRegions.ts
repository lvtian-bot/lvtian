import MarkdownIt, { type Env, type Token } from 'markdown-it';

interface SwipeRegion {
    markdown: string;
    protected: boolean;
}

let parser: InstanceType<typeof MarkdownIt> | undefined;

/**
 * 只在完整的顶层块之间划分手势区域。列表或引用里的横滚内容由整个外层块保护。
 * 不重写 Markdown，复制、选字和引用始终用原消息。返回 undefined 时沿用整条气泡的手势。
 */
export function markdownSwipeRegions(text: string): SwipeRegion[] | undefined {
    if (!/\||`{3}|~{3}| {4}|\t/.test(text)) return;
    const md = parser ??= new MarkdownIt({ html: false });
    const tokens: Token[] = [];
    const env: Env = {};
    const normalized = text.replace(/\r\n?/g, '\n');
    md.block.parse(normalized, md, env, tokens);
    const ranges: [number, number][] = [];
    let parent: [number, number] | null = null;
    for (const token of tokens) {
        if (token.level === 0) parent = token.map;
        if (!parent || !['table_open', 'fence', 'code_block'].includes(token.type)) continue;
        if (ranges.at(-1) !== parent) ranges.push(parent);
    }
    if (!ranges.length) return;
    // 引用式链接定义的作用域覆盖全文，拆开会让其他段落找不到定义。
    if (env.references) return [{ markdown: text, protected: true }];
    const lines = normalized.split('\n');
    const regions: SwipeRegion[] = [];
    const append = (from: number, to: number, protect: boolean) => {
        const markdown = lines.slice(from, to).join('\n');
        if (markdown.trim()) regions.push({ markdown, protected: protect });
    };
    let cursor = 0;
    for (const [start, end] of ranges) {
        append(cursor, start, false);
        append(start, end, true);
        cursor = end;
    }
    append(cursor, lines.length, false);
    return regions.length <= 1 ? [{ markdown: text, protected: true }] : regions;
}
