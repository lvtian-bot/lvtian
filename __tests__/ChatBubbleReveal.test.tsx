import React from 'react';
import { StyleSheet, Text, View } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import { ChatBubbleReveal } from '../src/components/ChatBubbleReveal';

describe('聊天消息行', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer;
    afterEach(async () => { await ReactTestRenderer.act(async () => renderer?.unmount()); });

    it('历史消息直接占据自然高度，正文不等待时间或布局回调', async () => {
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(
                <ChatBubbleReveal style={{ marginBottom: 12 }} dateSeparator={<Text>14:36</Text>}>
                    <Text>正文</Text>
                </ChatBubbleReveal>,
            );
        });
        const views = renderer.root.findAllByType(View);
        expect(views.every(view => !view.props.onLayout && StyleSheet.flatten(view.props.style)?.height === undefined)).toBe(true);
        expect(renderer.root.findAllByType(Text).map(node => node.props.children)).toEqual(['14:36', '正文']);
    });

    it('本机发送时连同时间分隔整行滑入，忽略零高度和重复回调，显现时保留正文节点', async () => {
        const ready = jest.fn();
        const render = (pending: boolean) => (
            <ChatBubbleReveal style={{ marginBottom: 12 }} entrancePending={pending}
                dateSeparator={<Text>14:36</Text>} onEntranceReady={pending ? ready : undefined}>
                <Text>消息</Text>
            </ChatBubbleReveal>
        );
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(render(true)); });
        const [row, inner] = renderer.root.findAllByType(View);
        const body = row.findAllByType(Text)[1];
        expect(StyleSheet.flatten(row.props.style)).toMatchObject({ height: 0, overflow: 'scroll', opacity: 0 });
        expect(row.props.pointerEvents).toBe('none');
        expect(row.props.accessibilityElementsHidden).toBe(true);
        const measure = (height: number) => inner.props.onLayout({ nativeEvent: { layout: { height } } });
        measure(0);
        expect(ready).not.toHaveBeenCalled();
        measure(48);
        measure(50);
        expect(ready).toHaveBeenCalledTimes(1);
        await ReactTestRenderer.act(async () => renderer.update(render(false)));
        expect(row.props.pointerEvents).toBe('auto');
        expect(StyleSheet.flatten(row.props.style)?.height).toBeUndefined();
        expect(row.findAllByType(Text)[1]).toBe(body);
        expect(inner.props.onLayout).toBeUndefined();
    });
});
