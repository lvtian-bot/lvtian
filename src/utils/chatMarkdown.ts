import { MarkdownIt } from 'react-native-markdown-display';

// A report label often ends with a colon and immediately precedes Chinese text.
// CommonMark treats its closing ** as literal punctuation in that position.
export function createChatMarkdown() {
    const parser = MarkdownIt({ html: false, breaks: true, linkify: true, typographer: true });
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
