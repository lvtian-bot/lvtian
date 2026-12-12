import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { ChatMarkdownBubble } from '../src/components/ChatMarkdownBubble';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';
import { theme } from '../src/utils/theme';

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
            h1: { fontSize: metrics.chatHeading1 }, list: { fontSize: metrics.chatBody },
            table: { fontSize: metrics.chatBody, borderColor: theme.colors.border },
            codeBlock: { fontSize: metrics.chatCode }, code: { fontSize: metrics.chatCode },
            link: { color: theme.colors.primaryDark },
        },
    });
    expect(props.renderers).toBeUndefined();
    expect(renderer.root.findAllByProps({ testID: 'markdown-bubble-time' })).toHaveLength(0);
    await ReactTestRenderer.act(async () => renderer.unmount());
});
