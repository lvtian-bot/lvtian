import { createChatMarkdown } from './chatMarkdown';
import type { BubbleBody } from '../components/ChatBubbleSurface';
import type { FontSizeMetrics } from './fontSize';
import { chatSelectionColor } from './chatSelection';
import { colors } from './theme';

const markdown = createChatMarkdown();
const escape = markdown.utils.escapeHtml;
// This document only selects text. No message can navigate, run markup or load remote media.
markdown.renderer.rules.link_open = () => '<span class="link">';
markdown.renderer.rules.link_close = () => '</span>';
markdown.renderer.rules.image = (tokens, index) => escape(tokens[index].content);

export function chatSelectionDocument(body: BubbleBody, metrics: FontSizeMetrics, fontScale: number,
    scrollFraction: number, copy: string, close: string) {
    const markup = body.markdown ? markdown.render(body.text).trimEnd() : escape(body.text);
    return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%}body{display:flex;flex-direction:column;background:${body.user ? '#D9EAFD' : colors.background};color:${colors.text};font-family:system-ui,sans-serif}
main{position:relative;min-height:0;flex:1;overflow:auto;overscroll-behavior:contain}article{padding:12px 16px 18px;overflow-wrap:anywhere;font-size:${metrics.chatBody * fontScale}px;line-height:${metrics.chatLineHeight * fontScale}px}
.literal,pre{white-space:pre-wrap}p,ul,ol{margin:0 0 8px}ul,ol{padding-left:1.6em}li>span:first-child+p{display:inline}
h1,h2,h3,h4,h5,h6{line-height:1.3;margin:12px 0 8px}h1{font-size:${metrics.chatHeading1 * fontScale}px}h2{font-size:${metrics.chatHeading2 * fontScale}px}h3{font-size:${metrics.chatHeading3 * fontScale}px}
article>:first-child{margin-top:0}article>:last-child{margin-bottom:0}pre{padding:10px;border-radius:8px;background:#8080800d}code{background:#1f293314;font:0.9em monospace}pre code{background:transparent}
blockquote{margin:8px 0;padding-left:12px;border-left:4px solid ${colors.border}}table{width:100%;border-collapse:collapse}td,th{padding:5px;border:1px solid ${colors.border}}
.link{color:${colors.primaryDark};text-decoration:underline}::selection{background:${chatSelectionColor};color:${colors.text}}
footer{flex:none;display:flex;justify-content:flex-end;background:${colors.surface};border-top:1px solid ${colors.border};user-select:none}button{border:0;background:transparent;color:${colors.primaryDark};font:inherit;min-height:44px;padding:0 14px}button:disabled{opacity:.4}
.handle{position:fixed;z-index:1;width:32px;height:32px;touch-action:none;user-select:none;cursor:grab;transform:translate(-50%,-50%);border-radius:50%}
.handle::after{content:'';position:absolute;inset:9px;border-radius:50%;background:${colors.primaryDark};box-shadow:0 0 0 1px white}
</style></head><body><main><article class="${body.markdown ? '' : 'literal'}">${markup}</article></main>
<div class="handle" id="start" aria-hidden="true"></div><div class="handle" id="end" aria-hidden="true"></div>
<footer><button id="copy">${escape(copy)}</button><button id="close">${escape(close)}</button></footer>
<script>
const article = document.querySelector('article'), viewport = document.querySelector('main');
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
const selection = window.getSelection();
const copy = document.getElementById('copy');
const handles = [document.getElementById('start'), document.getElementById('end')];
function send(payload) {
    const data = JSON.stringify(payload);
    if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(data);
    else window.parent.postMessage(data, '*');
}
function selected() {
    if (!selection.rangeCount || selection.isCollapsed) return null;
    const range = selection.getRangeAt(0);
    return article.contains(range.commonAncestorContainer) ? range : null;
}
function clamp(value, low, high) { return Math.max(low, Math.min(value, high)); }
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
        return { x, top: rect.top, bottom: rect.bottom };
    }
    return null;
}
function updateHandles() {
    const range = selected(), bounds = viewport.getBoundingClientRect();
    copy.disabled = !range;
    handles.forEach((handle, index) => {
        const start = index === 0;
        const edge = range && selectedEdge(range, start);
        handle.hidden = !edge;
        if (!edge) return;
        const x = edge.bottom <= bounds.top ? 16 : edge.top >= bounds.bottom ? bounds.right - 16 : edge.x;
        const y = start ? edge.top - 5 : edge.bottom + 5;
        handle.style.left = clamp(x, 16, bounds.right - 16) + 'px';
        handle.style.top = clamp(y, bounds.top + 10, bounds.bottom - 10) + 'px';
    });
}
let drag = null, frame = 0;
function moveEdge() {
    const range = selected();
    if (!drag || !range) return;
    const bounds = viewport.getBoundingClientRect();
    const speed = drag.y < bounds.top + 24 ? -8 : drag.y > bounds.bottom - 24 ? 8 : 0;
    const before = viewport.scrollTop;
    viewport.scrollTop += speed;
    const x = clamp(drag.x, 16, bounds.right - 16), y = clamp(drag.y, bounds.top + 2, bounds.bottom - 2);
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
    if (caret && article.contains(caret.startContainer)) {
        const order = range.comparePoint(caret.startContainer, caret.startOffset);
        if (drag.start ? order <= 0 : order >= 0) {
            const next = range.cloneRange();
            if (drag.start) next.setStart(caret.startContainer, caret.startOffset);
            else next.setEnd(caret.startContainer, caret.startOffset);
            if (!next.collapsed) { selection.removeAllRanges(); selection.addRange(next); }
        }
    }
    updateHandles();
    if (before !== viewport.scrollTop) frame = requestAnimationFrame(moveEdge);
}
handles.forEach((handle, index) => {
    handle.onpointerdown = e => {
        e.preventDefault(); handle.setPointerCapture(e.pointerId);
        drag = { start: index === 0, x: e.clientX, y: e.clientY };
    };
    handle.onpointermove = e => {
        if (!drag || !handle.hasPointerCapture(e.pointerId)) return;
        drag.x = e.clientX; drag.y = e.clientY;
        cancelAnimationFrame(frame); moveEdge();
    };
    handle.onlostpointercapture = () => { drag = null; cancelAnimationFrame(frame); };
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
actionButton(copy, () => { if (selected()) send({ action: 'copy', text: selection.toString() }); });
actionButton(document.getElementById('close'), () => send({ action: 'close' }));
document.addEventListener('selectionchange', updateHandles);
viewport.addEventListener('scroll', updateHandles);
window.addEventListener('resize', updateHandles);
if (window.ResizeObserver) {
    const layout = new ResizeObserver(updateHandles);
    layout.observe(article);
    layout.observe(viewport);
}
document.fonts?.ready.then(updateHandles);
if (textNodes.length) {
    const last = textNodes[textNodes.length - 1];
    const range = document.createRange();
    range.setStart(textNodes[0], 0); range.setEnd(last, last.length);
    selection.removeAllRanges(); selection.addRange(range);
}
viewport.scrollTop = (viewport.scrollHeight - viewport.clientHeight) * ${scrollFraction};
updateHandles();
</script></body></html>`;
}
