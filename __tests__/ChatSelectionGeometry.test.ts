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
        writeFileSync(html, markup.replace('</body>', check + '</body>'));
        const dom = execFileSync(chrome!, ['--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
            '--no-first-run', '--user-data-dir=' + join(directory, 'profile'), '--window-size=390,760', '--dump-dom',
            pathToFileURL(html).href], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
        expect(dom.match(/<output>([^<]*)<\/output>/)?.[1]).toBe('pass');
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

browserTest('手柄跟随列表末字和折行后的选区，复制内容与选区一致', () => {
    // Use the shipped document, including its own selectionchange and copy handlers.
    const check = `<script>
        function verify() {
            const result = document.createElement('output');
            document.body.append(result);
            const checkNear = (handle, x, y) => {
                const r = document.getElementById(handle).getBoundingClientRect();
                if (Math.abs((handle === 'start' ? r.right - 4 : r.left + 4) - x) > 2 || Math.abs(r.top + r.height / 2 - y) > 12)
                    throw new Error(handle + ' handle missed selected glyph');
            };
            try {
                const root = document.querySelector('article');
                const initial = window.getSelection().toString();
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
                checkNear('start', firstBox.left, firstBox.top);
                checkNear('end', lastBox.right, lastBox.bottom);
                // The caret at a soft wrap is shared by the previous line and the next one.
                let offset = 1;
                while (offset < last.length && box(last, offset).top === box(last, 0).top) offset++;
                if (offset === last.length) throw new Error('fixture did not wrap');
                const partial = document.createRange();
                partial.setStart(last, offset); partial.setEnd(last, last.length);
                const selection = window.getSelection();
                selection.removeAllRanges(); selection.addRange(partial);
                document.dispatchEvent(new Event('selectionchange'));
                const nextLine = box(last, offset);
                checkNear('start', nextLine.left, nextLine.top);
                checkNear('end', lastBox.right, lastBox.bottom);
                let copied;
                window.ReactNativeWebView = { postMessage: data => { copied = JSON.parse(data).text; } };
                document.getElementById('copy').click();
                if (copied !== last.data.slice(offset)) throw new Error('copied different text');
                result.textContent = 'pass';
            } catch (e) { result.textContent = e.message; }
        }
        window.addEventListener('load', verify);
        </script>`;
    verifyInBrowser(page(), check);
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
            if (handle.getBoundingClientRect().left + 4 > right + 2)
                throw new Error('end handle escaped the table viewport');
            clip.scrollLeft = clip.scrollWidth;
            clip.dispatchEvent(new Event('scroll'));
            if (clip.scrollLeft === 0 || last.getBoundingClientRect().right > right + 2)
                throw new Error('final column cannot be brought into view');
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
