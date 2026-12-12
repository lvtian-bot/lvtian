import { createChatMarkdown } from './chatMarkdown';
import type { BubbleBody, BubbleRect } from '../components/ChatBubbleSurface';
import type { FontSizeMetrics } from './fontSize';
import { chatSelectionColor } from './chatSelection';
import { chatTableMinColumnWidth } from './chatTableLayout';
import { markdownHeadings, markdownSpacing } from './markdownTypography';
import { colors as lightColors, textInputColors } from './theme';

const gripSize = 24;
const touchSize = 56;
const markdown = createChatMarkdown();
const escape = markdown.utils.escapeHtml;
// This document only selects text. No message can navigate, run markup or load remote media.
markdown.renderer.rules.link_open = () => '<span class="link">';
markdown.renderer.rules.link_close = () => '</span>';
markdown.renderer.rules.image = (tokens, index) => escape(tokens[index].content);
markdown.renderer.rules.table_open = () => '<div class="table-scroll"><table>';
markdown.renderer.rules.table_close = () => '</table></div>';

const selectionGestures = String.raw`// Restrict the search to a logical paragraph, spanning inline formatting but not
// neighbouring list items, table cells or paragraphs. Soft wraps add no text.
function selectAt(x, y) {
    const caret = caretAt(x, y);
    const node = caret?.startContainer;
    const index = textIndex.get(node);
    if (index === undefined) return;
    const blockFor = n => n.parentElement.closest('p,li,pre,td,th,h1,h2,h3,h4,h5,h6,article');
    const block = blockFor(node);
    const code = block.tagName === 'PRE';
    let first = index, last = index;
    while (first > 0 && blockFor(textNodes[first - 1]) === block) first--;
    while (last + 1 < textNodes.length && blockFor(textNodes[last + 1]) === block) last++;
    // A caret on the right half of a punctuation mark sits after it.
    let hit = caret.startOffset;
    if (hit > 0) {
        const probe = document.createRange();
        probe.setStart(node, hit - 1);
        probe.setEnd(node, hit);
        const box = probe.getBoundingClientRect();
        if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) hit--;
    }
    let text = '';
    for (let i = first; i <= last; i++) {
        if (i < index) hit += textNodes[i].length;
        text += textNodes[i].data;
    }
    hit = Math.min(hit, text.length - 1);
    const breaks = code ? /[\r\n]+/g : /[\r\n]+|(?:[。！？；!?;]+|\.+(?=\s|$|[”’」』"']))[”’」』"']*/g;
    let from = 0, to = text.length;
    for (const boundary of text.matchAll(breaks)) {
        const next = boundary.index + boundary[0].length;
        if (hit < next) {
            to = /[\r\n]/.test(boundary[0]) ? boundary.index : next;
            break;
        }
        from = next;
    }
    if (!code) {
        while (from < to && /\s/.test(text[from])) from++;
        while (from < to && /\s/.test(text[to - 1])) to--;
    }
    if (from >= to) return;
    // Start at the next fragment on a shared boundary, end at the previous one.
    let offset = 0;
    for (let i = first; i <= last; i++) {
        const part = textNodes[i], next = offset + part.length;
        if (from >= offset && from < next) range.setStart(part, from - offset);
        if (to <= next) {
            range.setEnd(part, to - offset);
            break;
        }
        offset = next;
    }
    adjustedHandle = 0;
    refreshLayout();
}

let press = null;
function cancelPress() {
    if (press) clearTimeout(press.timer);
    press = null;
}
viewport.addEventListener('pointerdown', e => {
    cancelPress();
    if (drag || !e.isPrimary || e.button !== 0) return;
    const x = e.clientX, y = e.clientY;
    const timer = setTimeout(() => {
        press = null; // Releasing a long press must not also dismiss the selection.
        selectAt(x, y);
    }, 500);
    press = { id: e.pointerId, x, y, timer };
});
function moved(e) {
    return Math.hypot(e.clientX - press.x, e.clientY - press.y) > 8;
}
document.addEventListener('pointermove', e => {
    if (press && (e.pointerId !== press.id || moved(e))) cancelPress();
});
document.addEventListener('pointerup', e => {
    if (!press) return;
    const tap = e.pointerId === press.id && !moved(e) && viewport.contains(e.target);
    cancelPress();
    if (tap) send({ action: 'close' });
});
document.addEventListener('pointercancel', cancelPress);
document.addEventListener('scroll', cancelPress, true);
window.addEventListener('blur', cancelPress);`;

interface SelectionLayout {
    viewport: BubbleRect;
    bubble?: BubbleRect;
    x: number;
    y: number;
}

export function chatSelectionDocument(body: BubbleBody, metrics: FontSizeMetrics, fontScale: number,
    copy: string, layout: SelectionLayout, colors = lightColors) {
    const headings = Object.entries(markdownHeadings(metrics.chatBody, colors)).map(([tag, style]) =>
        tag + '{font-size:' + style.fontSize * fontScale + 'px;line-height:' + style.lineHeight * fontScale + 'px;color:' + style.color + '}'
    ).join('');
    const markup = body.markdown ? markdown.render(body.text).trimEnd() : escape(body.text);
    const minColumnWidth = chatTableMinColumnWidth(metrics.chatBody, fontScale);
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;overflow:hidden;background:transparent}body{-webkit-user-select:none;user-select:none;color:${colors.text};font-family:system-ui,sans-serif}
#backdrop{position:fixed;inset:0}#spotlight{position:fixed;overflow:hidden;border-radius:20px;box-shadow:0 0 0 200vmax rgba(0,0,0,.46);pointer-events:none}
main{position:absolute;inset:0;overflow:auto;overscroll-behavior:contain;pointer-events:auto;background:${body.user ? colors.userBubble : colors.surface}}
article{position:relative;padding:12px 16px;overflow-wrap:anywhere;font-size:${metrics.chatBody * fontScale}px;line-height:${metrics.chatLineHeight * fontScale}px}
.literal,pre{white-space:pre-wrap}p,ul,ol{margin:0 0 ${markdownSpacing.paragraph}px}ul,ol{padding-left:1.6em}li>span:first-child+p{display:inline}
h1,h2,h3,h4,h5,h6{margin:${markdownSpacing.headingTop}px 0 ${markdownSpacing.headingBottom}px}${headings}
article>:first-child{margin-top:0}article>:last-child{margin-bottom:0}pre{padding:10px;border-radius:8px;background:${colors.inputBg}}code{background:${colors.code};font:${metrics.chatCode * fontScale}px monospace}pre code{background:transparent}
blockquote{color:${colors.textSecondary};margin:8px 0;padding-left:12px;border-left:4px solid ${colors.border}}
.table-scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;margin:8px 0}
table{width:100%;min-width:calc(${minColumnWidth}px * var(--columns,1) + 2px);table-layout:fixed;border-collapse:collapse}
td,th{padding:8px;border:1px solid ${colors.border}}th{text-align:start;background:${colors.inputBg}}
.link{color:${colors.primaryDark};text-decoration:underline}::highlight(chat-selection){background:${chatSelectionColor};color:${colors.text}}
#range-paint{position:absolute;z-index:1;mix-blend-mode:multiply;top:0;left:0;pointer-events:none}#range-paint i{position:absolute;background:${chatSelectionColor}}
nav{position:fixed;z-index:2;display:flex;align-items:center;max-width:calc(100% - 16px);background:${colors.surface};border-radius:24px;box-shadow:0 3px 12px #0003;user-select:none}
nav[hidden]{display:none}button{border:0;background:transparent;color:${colors.text};font:inherit;min-height:44px;padding:0 16px;cursor:pointer}
button:disabled{opacity:.4}
.handle{position:fixed;z-index:1;width:${touchSize}px;height:${touchSize}px;touch-action:none;user-select:none;cursor:grab}
.handle::after{content:'';position:absolute;left:var(--grip-left);top:${(touchSize - gripSize) / 2}px;width:${gripSize}px;height:${gripSize}px;background:${textInputColors.selectionHandleColor}}
#start::after{border-radius:50% 0 50% 50%}#end::after{border-radius:0 50% 50% 50%}
</style></head><body><div id="backdrop" aria-hidden="true"></div><div id="spotlight"><main><div id="range-paint" aria-hidden="true"></div><article class="${body.markdown ? '' : 'literal'}">${markup}</article></main></div>
<div class="handle" id="start" aria-hidden="true"></div><div class="handle" id="end" aria-hidden="true"></div>
<nav><button id="copy">${escape(copy)}</button></nav>
<script>
const layout = ${JSON.stringify(layout)}, textInset = ${body.textInset ?? 0};
const spotlight = document.getElementById('spotlight'), toolbar = document.querySelector('nav');
const article = document.querySelector('article'), viewport = document.querySelector('main');
for (const table of article.querySelectorAll('table')) {
    table.style.setProperty('--columns', table.rows[0]?.cells.length || 1);
}
// Native list markers are painted outside the DOM range. Keep their visible text copyable.
for (const list of article.querySelectorAll('ol,ul')) {
    let ordinal = Number(list.getAttribute('start') || 1);
    list.style.listStyle = 'none';
    for (const item of list.children) {
        const marker = document.createElement('span');
        marker.textContent = list.tagName === 'OL' ? (ordinal++) + '. ' : '• ';
        item.prepend(marker);
    }
}
// Keep the range independent of the OS selection controller, which adds a second pair of handles.
const range = document.createRange();
const highlight = window.Highlight && window.CSS?.highlights ? new Highlight(range) : null;
if (highlight) CSS.highlights.set('chat-selection', highlight);
document.addEventListener('selectstart', e => e.preventDefault());
document.addEventListener('contextmenu', e => e.preventDefault());
const copy = document.getElementById('copy');
const handles = [document.getElementById('start'), document.getElementById('end')];
function send(payload) {
    const data = JSON.stringify(payload);
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(data);
    else window.parent.postMessage(data, '*');
}
function clamp(value, low, high) { return Math.max(low, Math.min(value, high)); }
// Coordinates are in window pixels, shared by the transparent modal and the measured chat viewport.
function placeBubble() {
    const v = layout.viewport;
    const left = clamp(v.left, 0, innerWidth), top = clamp(v.top, 0, innerHeight);
    const right = clamp(v.width ? v.left + v.width : innerWidth, left, innerWidth);
    const bottom = clamp(v.height ? v.top + v.height : innerHeight, top, innerHeight);
    const measured = layout.bubble;
    const bubble = measured?.width > 0 && measured.height > 0 ? measured : { left: left + 12, top: clamp(layout.y - 60, top, Math.max(top, bottom - 120)),
        width: Math.max(1, right - left - 24), height: Math.min(120, bottom - top) };
    const x = clamp(bubble.left, left, right), y = clamp(bubble.top, top, bottom);
    const w = Math.max(1, Math.min(bubble.left + bubble.width, right) - x);
    // A bubble pressed just below the status bar may have only a sliver left in the safe viewport.
    const minHeight = Math.min(64, bubble.height, bottom - y);
    const h = Math.max(1, minHeight, Math.min(bubble.top + bubble.height, bottom) - y);
    Object.assign(spotlight.style, { left: x+'px', top: y+'px', width: w+'px', height: h+'px' });
    spotlight.style.borderTopLeftRadius = spotlight.style.borderTopRightRadius = bubble.top < top ? '0' : '20px';
    spotlight.style.borderBottomLeftRadius = spotlight.style.borderBottomRightRadius = bubble.top + bubble.height > bottom ? '0' : '20px';
    // Keep original attachments visible through the hole while their caption is selected.
    const textY = bubble.top + textInset;
    const inset = clamp(textY - y, 0, Math.max(0, h - 64));
    viewport.style.top = inset+'px';
    return clamp((y + inset - textY) / Math.max(1, bubble.height - textInset - (h - inset)), 0, 1);
}
let drag = null, frame = 0, adjustedHandle = null;
function placeToolbar(bounds, edge) {
    if (drag) { toolbar.hidden = true; return; }
    toolbar.hidden = false;
    const v = layout.viewport, gap = 10;
    const min = Math.max(8, v.top + 4), max = Math.min(innerHeight - 8, v.height ? v.top + v.height - 4 : innerHeight - 8);
    const h = toolbar.offsetHeight, w = toolbar.offsetWidth;
    const whole = spotlight.getBoundingClientRect();
    const x = edge ? edge.x : clamp(layout.x, bounds.left, bounds.right);
    let above = edge ? clamp(edge.top, bounds.top, bounds.bottom) : whole.top;
    let below = (edge ? clamp(edge.bottom, bounds.top, bounds.bottom) : whole.bottom) + ${gripSize};
    if (!edge && above - gap - h < min && below + gap + h > max) {
        above = below = clamp(layout.y, bounds.top, bounds.bottom);
    }
    const y = above - gap - h >= min ? above - gap - h : below + gap;
    const left = clamp(x - w / 2, 8, Math.max(8, innerWidth - 8 - w));
    let top = clamp(y, min, Math.max(min, max - h));
    // A long bubble can put the touch point right on the pinned start grip.
    for (const handle of handles) {
        if (handle.hidden) continue;
        const hit = handle.getBoundingClientRect();
        if (left >= hit.right || left + w <= hit.left || top >= hit.bottom || top + h <= hit.top) continue;
        if (hit.top - gap - h >= min) top = hit.top - gap - h;
        else if (hit.bottom + gap + h <= max) top = hit.bottom + gap;
    }
    toolbar.style.left = left + 'px';
    toolbar.style.top = top + 'px';
}
// Only text fragments correspond to painted selection. A list can end in an
// invisible formatting newline, and a caret at a soft wrap can lie on either line.
const walker = document.createTreeWalker(article, NodeFilter.SHOW_TEXT);
const textNodes = [], textIndex = new WeakMap();
for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    textIndex.set(node, textNodes.length);
    textNodes.push(node);
}
function selectedEdge(range, start) {
    const boundary = start ? range.startContainer : range.endContainer;
    let index = textIndex.get(boundary) ?? (start ? 0 : textNodes.length - 1);
    const probe = document.createRange();
    for (; index >= 0 && index < textNodes.length; index += start ? 1 : -1) {
        const node = textNodes[index];
        if (!range.intersectsNode(node)) continue;
        const from = node === range.startContainer ? range.startOffset : 0;
        const to = node === range.endContainer ? range.endOffset : node.length;
        if (from >= to) continue;
        probe.setStart(node, start ? from : to - 1);
        probe.setEnd(node, start ? from + 1 : to);
        let rect = probe.getBoundingClientRect();
        if (!rect.width || !rect.height) {
            probe.setStart(node, from);
            probe.setEnd(node, to);
            const fragments = Array.from(probe.getClientRects()).filter(r => r.width && r.height);
            if (!fragments.length) continue;
            rect = fragments[start ? 0 : fragments.length - 1];
        }
        probe.collapse(start);
        const caret = probe.getBoundingClientRect();
        // Keep the browser's bidi caret when it belongs to the selected line.
        const rtl = getComputedStyle(node.parentElement).direction === 'rtl';
        const x = caret.height && Math.abs(caret.top - rect.top) < 1 &&
            (Math.abs(caret.left - rect.left) < 1 || Math.abs(caret.left - rect.right) < 1)
            ? caret.left : start !== rtl ? rect.left : rect.right;
        const clip = node.parentElement.closest('.table-scroll')?.getBoundingClientRect();
        return { x: clip ? clamp(x, clip.left, clip.right) : x, top: rect.top, bottom: rect.bottom };
    }
    return null;
}
// Older WebViews can paint the same text fragments over the rendered content without invoking native selection.
function paintRange() {
    if (highlight) return;
    const layer = document.getElementById('range-paint'), origin = layer.getBoundingClientRect();
    const boxes = document.createDocumentFragment(), fragment = document.createRange();
    for (const node of textNodes) {
        if (!range.intersectsNode(node)) continue;
        fragment.setStart(node, node === range.startContainer ? range.startOffset : 0);
        fragment.setEnd(node, node === range.endContainer ? range.endOffset : node.length);
        const clip = node.parentElement.closest('.table-scroll')?.getBoundingClientRect();
        for (const rect of fragment.getClientRects()) {
            const left = clip ? Math.max(rect.left, clip.left) : rect.left;
            const right = clip ? Math.min(rect.right, clip.right) : rect.right;
            if (right <= left || !rect.height) continue;
            const box = document.createElement('i');
            Object.assign(box.style, { left: (left-origin.left)+'px', top: (rect.top-origin.top)+'px',
                width: (right-left)+'px', height: rect.height+'px' });
            boxes.append(box);
        }
    }
    layer.replaceChildren(boxes);
}
function copiedText() {
    if (!${body.markdown}) return range.toString();
    // innerText retains rendered paragraph breaks, list markers, table tabs and preformatted code.
    const common = range.commonAncestorContainer;
    const parent = common.nodeType === Node.TEXT_NODE ? common.parentElement : common;
    const excerpt = parent.cloneNode(false);
    excerpt.style.whiteSpace = getComputedStyle(parent).whiteSpace;
    const contents = range.cloneContents();
    // Preserve spaces at an inline boundary when measuring the excerpt on its own.
    const leaves = document.createTreeWalker(contents, NodeFilter.SHOW_TEXT);
    const first = leaves.firstChild();
    if (!first) return '';
    leaves.currentNode = contents;
    const last = leaves.lastChild();
    const guardStart = /^[ \t]/.test(first.data), guardEnd = /[ \t]$/.test(last.data);
    if (guardStart) first.insertData(0, '\u200b');
    if (guardEnd) last.appendData('\u200b');
    excerpt.append(contents);
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;left:-100000px;top:0;pointer-events:none';
    host.setAttribute('aria-hidden','true');
    host.append(excerpt);
    document.body.append(host);
    try {
        const text = excerpt.innerText;
        return text.slice(guardStart ? text.indexOf('\u200b') + 1 : 0, guardEnd ? text.lastIndexOf('\u200b') : text.length);
    } finally { host.remove(); }
}
const gripCenters = [];
function updateHandles() {
    const bounds = viewport.getBoundingClientRect();
    copy.disabled = range.collapsed;
    let toolbarEdge;
    handles.forEach((handle, index) => {
        const start = index === 0;
        const edge = !range.collapsed && selectedEdge(range, start);
        handle.hidden = !edge;
        if (!edge) return;
        const x = edge.bottom <= bounds.top ? bounds.left + 16 : edge.top >= bounds.bottom ? bounds.right - 16 : edge.x;
        // Keep the grip on its glyph while moving the touch target inward at screen edges.
        const gripLeft = clamp(x - (start ? ${gripSize} : 0), 0, innerWidth - ${gripSize});
        const gripTop = clamp(edge.bottom, bounds.top, Math.min(bounds.bottom, innerHeight - ${gripSize}));
        const center = { x: gripLeft + ${gripSize / 2}, y: gripTop + ${gripSize / 2} };
        gripCenters[index] = center;
        const left = clamp(center.x - ${touchSize / 2}, 0, innerWidth - ${touchSize});
        handle.style.left = left + 'px';
        handle.style.top = (center.y - ${touchSize / 2}) + 'px';
        handle.style.setProperty('--grip-left', (gripLeft - left) + 'px');
        if (index === adjustedHandle) toolbarEdge = { ...edge, x };
    });
    placeToolbar(bounds, toolbarEdge);
}
function caretAt(x, y) {
    // Hit-test through both handles without releasing pointer capture.
    handles.forEach(h => h.style.pointerEvents = 'none');
    let caret;
    if (document.caretPositionFromPoint) {
        const pos = document.caretPositionFromPoint(x, y);
        if (pos) {
            caret = document.createRange();
            caret.setStart(pos.offsetNode, pos.offset);
            caret.collapse(true);
        }
    } else if (document.caretRangeFromPoint) caret = document.caretRangeFromPoint(x, y);
    handles.forEach(h => h.style.pointerEvents = '');
    return caret;
}
${selectionGestures}

function moveEdge() {
    if (!drag || range.collapsed) return;
    const bounds = viewport.getBoundingClientRect();
    const edgeBand = Math.min(40, bounds.height / 3);
    const speedAt = distance => Math.ceil(12 * clamp(1 - distance / edgeBand, 0, 1) ** 2);
    const speed = speedAt(bounds.bottom - drag.y) - speedAt(drag.y - bounds.top);
    const before = viewport.scrollTop;
    viewport.scrollTop += speed;
    const x = clamp(drag.x, bounds.left + 16, bounds.right - 16), y = clamp(drag.y, bounds.top + 2, bounds.bottom - 2);
    const caret = caretAt(x, y);
    if (caret && article.contains(caret.startContainer)) {
        const fixed = range.cloneRange();
        fixed.collapse(!drag.start);
        const side = fixed.comparePoint(caret.startContainer, caret.startOffset);
        if (drag.start ? side < 0 : side > 0) {
            if (drag.start) range.setStart(caret.startContainer, caret.startOffset);
            else range.setEnd(caret.startContainer, caret.startOffset);
            paintRange();
        }
    }
    updateHandles();
    if (before !== viewport.scrollTop) frame = requestAnimationFrame(moveEdge);
}
handles.forEach((handle, index) => {
    handle.onpointerdown = e => {
        e.preventDefault();
        cancelPress();
        if (drag) return;
        // Overlapping targets must not give the last painted handle priority.
        const distance = i => Math.hypot(e.clientX - gripCenters[i].x, e.clientY - gripCenters[i].y);
        const other = 1 - index;
        adjustedHandle = !handles[other].hidden && distance(other) < distance(index) ? other : index;
        handle.setPointerCapture(e.pointerId);
        drag = { start: adjustedHandle === 0, x: e.clientX, y: e.clientY };
        toolbar.hidden = true;
    };
    handle.onpointermove = e => {
        if (!drag || !handle.hasPointerCapture(e.pointerId)) return;
        drag.x = e.clientX; drag.y = e.clientY;
        cancelAnimationFrame(frame); moveEdge();
    };
    handle.onlostpointercapture = () => { drag = null; cancelAnimationFrame(frame); updateHandles(); };
});
function actionButton(button, run) {
    let pressed;
    button.onpointerdown = e => { e.preventDefault(); pressed = e.pointerId; };
    button.onpointercancel = () => { pressed = undefined; };
    button.onpointerup = e => {
        const activation = pressed === e.pointerId && e.button === 0;
        pressed = undefined;
        if (activation && document.elementFromPoint(e.clientX, e.clientY) === button) run();
    };
    // Keyboard and assistive technology can activate buttons without a pointer.
    button.onclick = e => { if (e.detail === 0) run(); };
}
actionButton(copy, () => { if (!range.collapsed) send({ action: 'copy', text: copiedText() }); });
actionButton(document.getElementById('backdrop'), () => send({ action: 'close' }));
document.addEventListener('keydown', e => {
    if (e.key === 'Escape') send({ action: 'close' });
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') { e.preventDefault(); selectAll(); }
});
document.addEventListener('copy', e => {
    if (!range.collapsed && e.clipboardData) { e.preventDefault(); e.clipboardData.setData('text/plain', copiedText()); }
});
function refreshLayout() { paintRange(); updateHandles(); }
viewport.addEventListener('scroll', updateHandles);
article.addEventListener('scroll', refreshLayout, true); // Nested table scrolls do not bubble.
window.addEventListener('resize', () => { placeBubble(); refreshLayout(); });
if (window.ResizeObserver) {
    const layout = new ResizeObserver(refreshLayout);
    layout.observe(article);
    layout.observe(viewport);
}
document.fonts?.ready.then(refreshLayout);
function selectAll() {
    if (!textNodes.length) return;
    adjustedHandle = null;
    const last = textNodes[textNodes.length - 1];
    range.setStart(textNodes[0], 0); range.setEnd(last, last.length);
    refreshLayout();
}
const initialFraction = placeBubble();
selectAll();
viewport.scrollTop = (viewport.scrollHeight - viewport.clientHeight) * initialFraction;
updateHandles();
</script></body></html>`;
}
