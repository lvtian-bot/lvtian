import { chatFileLink } from '../src/utils/chatMarkdown';

jest.mock('github-markdown-css/github-markdown-light.css?inline', () => '', { virtual: true });
jest.mock('github-markdown-css/github-markdown-dark.css?inline', () => '', { virtual: true });
jest.mock('highlight.js/styles/github.css?inline', () => '', { virtual: true });
jest.mock('highlight.js/styles/github-dark.css?inline', () => '', { virtual: true });

it.each([
    ['file:///workspace/a%2520b.md#L7', '/workspace/a%20b.md', 7],
    ['sandbox:/workspace/a.md#L3-L5', '/workspace/a.md', 3],
    ['C:/work/a.md#L9', 'C:/work/a.md', 9],
    ['a.md%23L32', 'a.md#L32', undefined],
    ['a#b?.md', 'a#b?.md', undefined],
    ['a.md#L0', 'a.md#L0', undefined],
    ['a.md#L5-L4', 'a.md#L5-L4', undefined],
    ['a.md#L2extra', 'a.md#L2extra', undefined],
] as const)('按原始目标区分行号和文件名：%s', (href, path, initialLine) => {
    expect(chatFileLink(href)).toEqual({ path, initialLine });
});

it('忽略纯锚点、网络路径和网页', () => {
    for (const url of ['#L2', '//share/a.md#L2', 'https://example.org/a#L2']) expect(chatFileLink(url)).toBeUndefined();
});

describe('预览源行定位', () => {
    // jest-expo owns the test environment; use an isolated WebView-like DOM.
    const { JSDOM } = jest.requireActual<{ JSDOM: new () => { window: Window & typeof globalThis } }>('jsdom');
    const dom = new JSDOM().window;
    const render = (content: string, initialLine?: number) => {
        window.dispatchEvent(new dom.MessageEvent('message', { data: { type: 'SET_CONTENT', payload: { content, initialLine } } }));
        return document.querySelector('[data-line-target]');
    };
    beforeAll(() => {
        Object.assign(globalThis, { window: dom, document: dom.document, NodeFilter: dom.NodeFilter });
        document.body.innerHTML = '<div id="preview"></div>';
        jest.spyOn(window, 'scrollBy').mockImplementation(() => {});
        jest.spyOn(globalThis, 'requestAnimationFrame').mockImplementation(callback => { callback(0); return 1; });
        require('../src/preview-web/index');
    });
    afterAll(() => { jest.restoreAllMocks(); dom.close(); });

    it('不带行号时保留原渲染，不触发滚动', () => {
        expect(render('# 普通预览')).toBeNull();
        expect(document.querySelector('h1')?.textContent).toBe('普通预览');
        expect(window.scrollBy).not.toHaveBeenCalled();
    });

    it('识别元数据偏移、空行、紧凑列表、连续正文及表格行', () => {
        const source = '---\r\ntitle: example\r\n---\r\n\r\n# 标题\r\n\r\n- 一\r\n- 二';
        expect(render(source, 5)?.tagName).toBe('H1');
        expect(render(source, 6)?.tagName).toBe('UL');
        expect(render(source, 8)?.textContent).toBe('二');
        expect(render('首行\n第二行  \n目标\n末行', 3)?.nextSibling?.textContent).toContain('目标');
        expect(render('|a|b|\n|-|-|\n|1|2|\n|3|4|', 4)?.tagName).toBe('TR');
        expect(window.scrollBy).toHaveBeenCalled();
    });

    it('长纯文本按实际换行定位，高亮代码按文本节点定位', () => {
        const lines = Array.from({ length: 50 }, (_, i) => `row${i + 1}`);
        expect(render(lines.join('\n'), 32)?.nextSibling?.textContent).toContain('row32');
        const rect = jest.fn(function (this: Range) {
            expect(this.startContainer.textContent?.slice(this.startOffset)).toMatch(/^const/);
            return { top: 116 };
        });
        Object.defineProperty(dom.Range.prototype, 'getBoundingClientRect', { configurable: true, value: rect });
        render('```js\nlet a = 1;\nconst b = 2;\n```', 3);
        expect(rect).toHaveBeenCalled();
        expect(window.scrollBy).toHaveBeenLastCalledWith(0, 100);
    });

    it('用户滑动后，迟到的内容不再拉回目标行', () => {
        window.dispatchEvent(new dom.Event('touchmove'));
        jest.mocked(window.scrollBy).mockClear();
        render('a\nb', 2);
        expect(window.scrollBy).not.toHaveBeenCalled();
    });

    it('全文渲染中文文件链接，只有点击才向原生侧发送原始链接和行号', () => {
        const postMessage = jest.fn();
        window.ReactNativeWebView = { postMessage };
        render('[报告](</workspace/报告 %2520.md#L31-L32>)\n\n[图片](图.png)\n\n[下载](sandbox:/表.xlsx)');
        expect(postMessage).not.toHaveBeenCalled();
        document.querySelectorAll('a').forEach(link => link.click());
        expect(postMessage.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
            { type: 'LINK_CLICK', payload: '/workspace/%E6%8A%A5%E5%91%8A%20%2520.md#L31-L32' },
            { type: 'LINK_CLICK', payload: '%E5%9B%BE.png' },
            { type: 'LINK_CLICK', payload: 'sandbox:/%E8%A1%A8.xlsx' },
        ]);
    });
});
