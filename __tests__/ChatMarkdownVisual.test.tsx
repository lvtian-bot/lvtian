import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';
import { AppColorsContext } from '../src/utils/appearance';
import { darkColors, theme } from '../src/utils/theme';

// 校验传给原生控件的内容和配置，触控及实际排版需用设备验证。
it.each(['small', 'standard', 'large'] as const)('只读正文按 %s 字号显示并保留代码原文', async size => {
    const metrics = FONT_SIZE_METRICS[size];
    const text = '# 标题\n\n> 引用\n\n- [x] 已完成\n\n```ts\n  **原文**\n\n```\n\n| 列一 | 列二 |\n| --- | --- |\n| a | b |';
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => {
        renderer = ReactTestRenderer.create(<ChatMarkdownBubble text={text} metrics={metrics} plain />);
    });
    const { props } = renderer.root.findByType(EnrichedMarkdownText);
    expect(props).toMatchObject({
        flavor: 'github', markdown: text, selectable: true, enableTaskListItemToggle: false,
        md4cFlags: { hardSoftBreaks: true, latexMath: false },
        markdownStyle: {
            paragraph: { fontSize: metrics.chatBody, lineHeight: metrics.chatLineHeight },
            h1: { fontSize: { small: 23, standard: 26, large: 29 }[size] }, list: { fontSize: metrics.chatBody },
            table: { fontSize: metrics.chatBody, borderColor: theme.colors.border },
            codeBlock: { fontSize: metrics.chatCode }, code: { fontSize: metrics.chatCode },
            link: { color: theme.colors.primaryDark },
        },
    });
    expect(props.renderers).toBeUndefined();
    await ReactTestRenderer.act(async () => renderer.unmount());
});

it('明暗切换只改变配色，六级标题、正文和间距遵循同一规范', async () => {
    const render = (palette: typeof darkColors) => (
        <AppColorsContext.Provider value={palette}>
            <ChatMarkdownBubble text="# 标题" metrics={FONT_SIZE_METRICS.standard} />
        </AppColorsContext.Provider>
    );
    let renderer!: ReactTestRenderer.ReactTestRenderer;
    await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(render(theme.colors)); });
    for (const palette of [theme.colors, darkColors]) {
        await ReactTestRenderer.act(async () => { renderer.update(render(palette)); });
        const style = renderer.root.findByType(EnrichedMarkdownText).props.markdownStyle;
        expect(style.paragraph).toMatchObject({ fontSize: 16, lineHeight: 24, marginBottom: 10, color: palette.text });
        expect(style.h1).toMatchObject({ marginTop: 16, marginBottom: 8, color: palette.text });
        expect(style.h6.color).toBe(palette.textSecondary);
        expect(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(key => style[key].fontSize)).toEqual([26, 22, 19, 16, 14, 14]);
    }
    await ReactTestRenderer.act(async () => renderer.unmount());
});
