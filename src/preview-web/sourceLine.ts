import type { Token } from 'markdown-it';

// markdown-it uses zero-based, end-exclusive source ranges. Mark just one rendered
// element, not every line of a potentially multi-megabyte file.
export function markSourceLine(tokens: Token[], line: number) {
    let block: Token | undefined;
    for (const token of tokens) {
        if (!token.map || token.hidden) continue;
        const [start, end] = token.map;
        if (token.type === 'inline') {
            // Plain text and multi-line paragraphs render each hard/soft break as a br.
            if (start < line && line < end) {
                let row = start;
                for (const child of token.children ?? []) {
                    if (child.type !== 'softbreak' && child.type !== 'hardbreak') continue;
                    if (++row !== line) continue;
                    child.type = 'html_inline';
                    child.content = '<br data-line-target>\n';
                    return;
                }
            }
            continue;
        }
        if (start > line) {
            // Blank lines have no element; prefer the next block.
            if (!block?.map || block.map[1] <= line) block = token;
            break;
        }
        // Later matches at the same line are more specific (list item, table row…).
        block = token;
    }
    if (!block?.map) return;
    const offset = line - block.map[0];
    const codeRow = block.type === 'fence' ? offset - 1 : block.type === 'code_block' ? offset : 0;
    block.attrSet('data-line-target', String(Math.max(0, codeRow)));
}

// Highlighting can split a code line across multiple styled spans. Count real
// newlines in text nodes without changing the highlighting or copy payload.
function codeLine(code: Element, row: number) {
    const walker = document.createTreeWalker(code, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent ?? '';
        let start = 0;
        while (row > 0) {
            const end = text.indexOf('\n', start);
            if (end === -1) break;
            start = end + 1;
            row--;
        }
        if (!row && start < text.length) {
            const range = document.createRange();
            range.setStart(node, start);
            range.collapse(true);
            return range;
        }
    }
}

let moved = false;
let frame = 0;
export function followSourceLine(container: HTMLElement) {
    if (moved) return;
    const target = container.querySelector('[data-line-target]');
    if (!target) return;
    const row = Number(target.getAttribute('data-line-target'));
    const range = row > 0 && codeLine(target.querySelector('pre code') ?? target, row);
    const align = () => {
        if (moved || !target.isConnected) return;
        cancelAnimationFrame(frame);
        frame = requestAnimationFrame(() => {
            if (moved || !target.isConnected) return;
            const rect = (range || target).getBoundingClientRect();
            window.scrollBy(0, (target.tagName === 'BR' ? rect.bottom : rect.top) - 16);
        });
    };
    // Re-align after images above the target settle, but never pull the reader back.
    container.querySelectorAll('img').forEach(image => {
        if (!image.complete) image.onload = image.onerror = align;
    });
    align();
}

export function stopFollowingSourceLine() { moved = true; }
