import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chatSelectionDocument } from '../src/utils/chatSelectionDocument';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';

const source = '**巡检摘要 20:00**\n\n- **收件箱：**还有三份记录。\n- **后台：**' + '已经核对本次更新。'.repeat(14) + '尾。';
const page = (text = source) => chatSelectionDocument({ id: 'm', rowKey: 'r', key: 'b', user: false, markdown: true, text },
    FONT_SIZE_METRICS.standard, 1, '复制', '关闭', { viewport: { left: 0, top: 56, width: 390, height: 600 },
        bubble: { left: 16, top: 164, width: 320, height: 370 }, x: 82, y: 208 });

// jsdom cannot measure a wrapped line. Linux CI has Chrome; other hosts can set CHROME_BIN.
const chrome = [process.env.CHROME_BIN, '/usr/bin/google-chrome', '/usr/bin/chromium'].find(path => path && existsSync(path));

const browserTest = chrome ? it : it.skip;
function verifyInBrowser(markup: string, check: string) {
    const directory = mkdtempSync(join(tmpdir(), 'chat-selection-'));
    try {
        const html = join(directory, 'geometry.html');
        for (const legacy of [false, true]) {
            const markupForMode = legacy ? markup.replace('<script>', '<script>window.Highlight = undefined;</script><script>') : markup;
            writeFileSync(html, markupForMode.replace('</body>', check + '</body>'));
            const dom = execFileSync(chrome!, ['--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
                '--no-first-run', '--user-data-dir=' + join(directory, 'profile'), '--window-size=390,760', '--dump-dom',
                pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
            expect(dom.match(/<output>([^<]*)<\/output>/)?.[1]).toBe('pass');
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

browserTest('聊天全选及拖动只使用一对蓝色手柄，普通与兼容高亮均按实际范围复制', () => {
    const check = `<script>
        function verify() {
            const result = document.createElement('output');
            document.body.append(result);
            const checkNear = (handle, x, y) => {
                const node = document.getElementById(handle);
                const r = node.getBoundingClientRect(), grip = getComputedStyle(node, '::after');
                const tip = r.left + parseFloat(grip.left) + (handle === 'start' ? parseFloat(grip.width) : 0);
                if (Math.abs(tip - x) > 2 || Math.abs(r.top + parseFloat(grip.top) - y) > 2)
                    throw new Error(handle + ' handle missed selected glyph');
            };
            try {
                const root = document.querySelector('article');
                let copied;
                window.ReactNativeWebView = { postMessage: data => { copied = JSON.parse(data).text; } };
                const copyText = () => { document.getElementById('copy').click(); return copied; };
                const initial = copyText();
                const native = window.getSelection();
                const assertSelection = () => {
                    if (!native.isCollapsed || getComputedStyle(root).userSelect !== 'none' ||
                        document.dispatchEvent(new Event('selectstart', {cancelable:true})))
                        throw new Error('system selection active');
                    if (!document.querySelector('#range-paint i') && !window.CSS?.highlights?.get('chat-selection')?.size)
                        throw new Error('missing painted range');
                };
                assertSelection();
                if (!initial.includes('\\n') || !initial.includes('• 收件箱：')) throw new Error('lost formatting');
                if (!initial.startsWith('巡检摘要 20:00') || !initial.endsWith('尾。') || initial.includes('**'))
                    throw new Error('initial selection');
                const panel = document.getElementById('spotlight'), bar = document.querySelector('nav');
                const panelRect = panel.getBoundingClientRect(), barRect = bar.getBoundingClientRect();
                if (panelRect.left !== 16 || panelRect.top !== 164 || panelRect.width !== 320 || barRect.bottom > panelRect.top)
                    throw new Error('bubble or floating menu moved');
                if (document.querySelector('time'))
                    throw new Error('clock in copy range');
                const startGrip = getComputedStyle(document.getElementById('start'),'::after');
                const endGrip = getComputedStyle(document.getElementById('end'),'::after');
                if (startGrip.borderTopRightRadius !== '0px' || endGrip.borderTopLeftRadius !== '0px' ||
                    startGrip.borderTopLeftRadius !== '50%' || endGrip.borderTopRightRadius !== '50%')
                    throw new Error('handle silhouette');
                const last = root.querySelector('li:last-child').lastChild;
                const glyph = document.createRange();
                const box = (node, offset) => {
                    glyph.setStart(node, offset); glyph.setEnd(node, offset + 1);
                    return glyph.getBoundingClientRect();
                };
                const firstBox = box(root.querySelector('strong').firstChild, 0);
                const lastBox = box(last, last.length - 1);
                checkNear('start', firstBox.left, firstBox.bottom);
                checkNear('end', lastBox.right, lastBox.bottom);
                // The caret at a soft wrap is shared by the previous line and the next one.
                let offset = 1;
                while (offset < last.length && box(last, offset).top === box(last, 0).top) offset++;
                if (offset === last.length) throw new Error('fixture did not wrap');
                const nextLine = box(last, offset);
                drag = { start: true, x: nextLine.left+1, y: (nextLine.top+nextLine.bottom)/2 };
                moveEdge();
                drag = null; updateHandles();
                checkNear('start', nextLine.left, nextLine.bottom);
                checkNear('end', lastBox.right, lastBox.bottom);
                assertSelection();
                if (copyText() !== last.data.slice(offset)) throw new Error('copied different text');
                document.dispatchEvent(new KeyboardEvent('keydown', {key:'a', ctrlKey:true, cancelable:true}));
                if (copyText() !== initial) throw new Error('keyboard select all');
                const clipboard = new DataTransfer();
                document.dispatchEvent(new ClipboardEvent('copy', {clipboardData:clipboard, cancelable:true}));
                if (clipboard.getData('text/plain') !== initial) throw new Error('keyboard copy');
                assertSelection();
                result.textContent = 'pass';
            } catch (e) { result.textContent = e.message; }
        }
        window.addEventListener('load', verify);
        </script>`;
    verifyInBrowser(page(), check);
}, 25000);

browserTest('长消息从中段打开，手柄和菜单避开状态栏，回到首行后两端都可操作', () => {
    const markup = chatSelectionDocument({
        id: 'm', rowKey: 'r', key: 'b', user: false, markdown: true, text: '第一行\n\n' + source.repeat(30),
    }, FONT_SIZE_METRICS.standard, 1, '复制', '关闭', {
        viewport: { left: 0, top: 56, width: 390, height: 540 },
        bubble: { left: 12, top: -500, width: 340, height: 2000 }, x: 28, y: 58,
    });
    verifyInBrowser(markup, `<script>
    window.addEventListener('load', () => {
        const result = document.body.appendChild(document.createElement('output'));
        try {
            const start = document.getElementById('start'), end = document.getElementById('end');
            const hit = start.getBoundingClientRect(), grip = getComputedStyle(start, '::after');
            if (hit.top < 40 || hit.left < 0 || hit.width !== 56 || hit.height !== 56 ||
                grip.width !== '24px' || grip.height !== '24px' || viewport.getBoundingClientRect().top !== 56)
                throw new Error('unsafe grip');
            if (viewport.scrollTop <= 0 || viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight)
                throw new Error('lost reading position');
            if (toolbar.getBoundingClientRect().top < hit.bottom ||
                document.elementFromPoint(hit.right - 2, hit.bottom - 2) !== start)
                throw new Error('covered touch area');
            viewport.scrollTop = 0;
            const first = article.querySelector('p').firstChild;
            range.setStart(first, 0); range.setEnd(first, 1); refreshLayout();
            if (copiedText() !== '第' || start.getBoundingClientRect().top < 40)
                throw new Error('cannot select first character');
            for (const [index, handle] of [start, end].entries()) {
                const rect = handle.getBoundingClientRect(), style = getComputedStyle(handle, '::after');
                const x = rect.left + parseFloat(style.left) + 12, y = rect.top + parseFloat(style.top) + 12;
                const target = document.elementFromPoint(x, y);
                target.setPointerCapture = () => {};
                target.dispatchEvent(new PointerEvent('pointerdown', {clientX:x,clientY:y,pointerId:1}));
                if (drag?.start !== (index === 0)) throw new Error('wrong grip');
                target.dispatchEvent(new PointerEvent('lostpointercapture'));
            }
            result.textContent = 'pass';
        } catch (e) { result.textContent = e.message; }
    });
    </script>`);
}, 25000);

browserTest('宽表仅在表格内横向滚动，末端手柄和复制不丢失屏外列', () => {
    const table = '| 地区 | 项目 | 预算 | 状态 |\n| --- | --- | --- | --- |\n| 华南 | 建设 | 一百 | 已通过 |';
    verifyInBrowser(page(table), `<script>
    window.addEventListener('load', () => {
        const result = document.body.appendChild(document.createElement('output'));
        try {
            const viewport = document.querySelector('main');
            const clip = document.querySelector('.table-scroll');
            const right = clip.getBoundingClientRect().right;
            const last = clip.querySelector('tbody td:last-child');
            const handle = document.getElementById('end');
            if (clip.scrollWidth <= clip.clientWidth || viewport.scrollWidth !== viewport.clientWidth ||
                last.getBoundingClientRect().right < right + 10)
                throw new Error('expected horizontal overflow confined to the table');
            if (handle.getBoundingClientRect().left + parseFloat(getComputedStyle(handle, '::after').left) > right + 2)
                throw new Error('end handle escaped the table viewport');
            const checkPaint = () => {
                for (const box of document.querySelectorAll('#range-paint i')) {
                    const rect = box.getBoundingClientRect(), frame = clip.getBoundingClientRect();
                    if (rect.width && (rect.left < frame.left - 1 || rect.right > frame.right + 1))
                        throw new Error('fallback highlight escaped the table');
                }
            };
            checkPaint();
            clip.scrollLeft = clip.scrollWidth;
            clip.dispatchEvent(new Event('scroll'));
            if (clip.scrollLeft === 0 || last.getBoundingClientRect().right > right + 2)
                throw new Error('final column cannot be brought into view');
            checkPaint();
            let copied;
            window.ReactNativeWebView = { postMessage: data => { copied = JSON.parse(data).text; } };
            document.getElementById('copy').click();
            if (!copied?.includes('华南') || !copied.includes('已通过'))
                throw new Error('selection lost the offscreen columns');
            result.textContent = 'pass';
        } catch (e) { result.textContent = e.message; }
    });
    </script>`);
}, 25000);
