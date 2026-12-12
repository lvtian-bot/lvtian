import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chatSelectionDocument } from '../src/utils/chatSelectionDocument';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';

const source = '**巡检摘要 20:00**\n\n- **收件箱：**还有三份记录。\n- **后台：**' + '已经核对本次更新。'.repeat(14) + '尾。';
const page = (text = source) => chatSelectionDocument({ id: 'm', rowKey: 'r', key: 'b', user: false, markdown: true, text },
    FONT_SIZE_METRICS.standard, 1, '复制', { viewport: { left: 0, top: 56, width: 390, height: 600 },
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
    }, FONT_SIZE_METRICS.standard, 1, '复制', {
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

browserTest('长按跨格式选句、代码按行选择，单击退出，滑动及取消触摸保留选区', () => {
    const text = ['开头。中间，**重要**、保留 `a.b`；下句！', '换行前', '再来一句？末尾。',
        '', '```js', 'first();', '  run(); next();', '```'].join('\n');
    verifyInBrowser(page(text), `<script>
    window.addEventListener('load', () => {
        const result = document.body.appendChild(document.createElement('output'));
        try {
            const events = [];
            window.ReactNativeWebView = { postMessage: msg => events.push(JSON.parse(msg)) };
            if (toolbar.children.length !== 1 || toolbar.firstChild !== copy || !copiedText().startsWith('开头。'))
                throw new Error('initial selection or toolbar');
            const pointer = (type, x, y) => article.dispatchEvent(new PointerEvent(type, {
                bubbles: true, isPrimary: true, pointerId: 42, clientX: x, clientY: y
            }));
            const checkHold = (word, expected) => {
                const node = textNodes.find(n => n.data.includes(word));
                const pos = node.data.indexOf(word);
                const glyph = document.createRange();
                glyph.setStart(node,pos); glyph.setEnd(node,pos+1);
                const rect = glyph.getBoundingClientRect();
                const x = rect.left + rect.width * 0.75, y = rect.top + rect.height / 2;
                let fire;
                const original = window.setTimeout;
                window.setTimeout = callback => { fire = callback; };
                pointer('pointerdown',x,y);
                window.setTimeout = original;
                fire();
                pointer('pointerup',x,y);
                if (events.length || copiedText() !== expected || !window.getSelection().isCollapsed)
                    throw new Error(word + ' yielded ' + copiedText());
            };
            checkHold('重要', '中间，重要、保留 a.b；');
            checkHold('；', '中间，重要、保留 a.b；');
            checkHold('下句', '下句！');
            checkHold('换行前', '换行前');
            checkHold('再来', '再来一句？');
            checkHold('next', '  run(); next();');
            for (const type of ['pointermove','pointercancel','scroll']) {
                pointer('pointerdown',130,210);
                pointer(type,130,240);
                pointer('pointerup',130,210);
                if (events.length || press || copiedText() !== '  run(); next();')
                    throw new Error('unexpected dismissal on ' + type);
            }
            copy.click();
            pointer('pointerdown',130,210);
            pointer('pointerup',130,210);
            if (events.length !== 2 || events[0].text !== '  run(); next();' || events[1].action !== 'close')
                throw new Error('copy or tap');
            result.textContent = 'pass';
        } catch (e) { result.textContent = e.message; }
    });
    </script>`);
}, 25000);

browserTest('普通文本按真实换行分句，自动折行保留，手柄靠近边缘时滚动加快', () => {
    const line = '版本 1.2，保留顿号、逗号和所有折行'.repeat(3) + '。';
    const markup = chatSelectionDocument({
        id: 'm', rowKey: 'r', key: 'b', user: true, markdown: false,
        text: '上一行\n' + line + '下一句！\n' + '更多内容\n'.repeat(60),
    }, FONT_SIZE_METRICS.standard, 1, '复制', {
        viewport: { left: 0, top: 40, width: 390, height: 560 },
        bubble: { left: 40, top: 100, width: 330, height: 1800 }, x: 100, y: 410,
    });
    verifyInBrowser(markup, `<script>
    window.addEventListener('load', () => {
        const result = document.body.appendChild(document.createElement('output'));
        try {
            const node = article.firstChild, probe = document.createRange();
            const index = node.data.indexOf('顿号');
            probe.setStart(node, index); probe.setEnd(node, index + 1);
            const box = probe.getBoundingClientRect();
            selectAt(box.left + 2, box.top + 5);
            if (copiedText() !== ${JSON.stringify(line)}) throw new Error('soft wrap or decimal split');
            selectAll();
            const bottom = viewport.getBoundingClientRect().bottom;
            const speed = distance => {
                const before = viewport.scrollTop;
                drag = { start: false, x: 150, y: bottom - distance };
                moveEdge(); cancelAnimationFrame(frame); drag = null;
                return viewport.scrollTop - before;
            };
            if (speed(60) !== 0 || speed(28) <= 0 || speed(2) <= speed(20))
                throw new Error('edge scroll speed');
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
