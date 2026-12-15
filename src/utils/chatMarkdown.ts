import MarkdownIt from 'markdown-it';

// A report label often ends with a colon and immediately precedes Chinese text.
// CommonMark treats its closing ** as literal punctuation in that position.
export function createChatMarkdown() {
    const parser = new MarkdownIt({ html: false, breaks: true, linkify: true, typographer: true });
    parser.inline.ruler.before('emphasis', 'chat_report_label', (state, silent) => {
        if (state.pos !== 0 || !state.src.startsWith('**')) return false;
        const label = /^\*\*([A-Za-z0-9\u3400-\u9fff][A-Za-z0-9\u3400-\u9fff .-]*[:：])([ \t]*)\*\*(?=[A-Za-z0-9\u3400-\u9fff])/u.exec(state.src);
        if (!label || label[0].length > state.posMax) return false;
        if (!silent) {
            state.push('strong_open', 'strong', 1).markup = '**';
            state.push('text', '', 0).content = label[1] + label[2];
            state.push('strong_close', 'strong', -1).markup = '**';
        }
        state.pos += label[0].length;
        return true;
    });
    return parser;
}

export function chatFilePath(href: string) {
    return chatFileLink(href)?.path;
}

export function chatFileLink(href: string) {
    if (/^[?#]/.test(href)) return undefined;
    // Only a literal trailing source reference is special. %23L32 belongs to the filename.
    const suffix = /#L([1-9]\d*)(?:-L([1-9]\d*))?$/.exec(href);
    const start = Number(suffix?.[1]);
    const end = Number(suffix?.[2] ?? start);
    const hasLine = suffix && Number.isSafeInteger(start) && Number.isSafeInteger(end) && end >= start;
    // A raw filesystem path can contain characters that delimit URL queries or fragments.
    let target = hasLine ? href.slice(0, suffix.index) : href;
    if (/^file:/i.test(target)) {
        const file = /^file:\/\/(?:localhost)?(\/(?!\/).+)$/i.exec(target.split(/[?#]/, 1)[0]);
        if (!file) return undefined;
        target = file[1].replace(/^\/(?=[a-z]:\/)/i, '');
    } else if (/^sandbox:/i.test(target)) {
        target = target.slice('sandbox:'.length).split(/[?#]/, 1)[0];
        if (!target.startsWith('/')) return undefined;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) {
        return undefined;
    }
    // MD4C leaves literal percent signs untouched. Decode escaped bytes exactly once.
    try {
        target = decodeURIComponent(target.replace(/%(?![0-9a-f]{2})/gi, '%25'));
    } catch {
        return undefined;
    }
    if (!target.trim() || /^[\\/]{2}/.test(target) || /[\0\r\n]/.test(target)) return undefined;
    return { path: target, initialLine: hasLine ? start : undefined };
}
