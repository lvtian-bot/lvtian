import React from 'react';
import Renderer from 'react-test-renderer';
import { ChatQuestionBubble } from '../src/components/ChatReplies';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';
import '../src/i18n';

test('多题在同一请求提交，断线保留多选与补充，显式跳过不会带入旧值', async () => {
    const request = { requestId: 'q1', messageId: 'm', questions: [
        { id: 'a', question: '哪个？', options: [{ label: '一 (Recommended)' }] },
        { id: 'b', question: '内容？', options: [{ label: '进度' }, { label: '风险' }], multiSelect: true },
        { id: 'c', question: '其他？' },
    ] };
    const drafts = new Map();
    const onAnswer = jest.fn(() => true);
    const render = (online: boolean) => <ChatQuestionBubble request={request} metrics={FONT_SIZE_METRICS.standard}
        drafts={drafts} online={online} onAnswer={onAnswer} />;
    let row!: Renderer.ReactTestRenderer;
    await Renderer.act(async () => { row = Renderer.create(render(true)); });
    const control = (id: string) => row.root.findByProps({ testID: 'question-' + id }).props;
    const click = (id: string) => Renderer.act(async () => { control(id).onPress(); });
    expect(control('submit').disabled).toBe(true);
    await click('option-0');
    await click('submit');
    await click('option-0');
    await click('option-1');
    await click('other');
    await Renderer.act(async () => control('input').onChangeText('  计划  '));
    await Renderer.act(async () => row.unmount());
    await Renderer.act(async () => { row = Renderer.create(render(false)); });
    expect(control('input').value).toBe('  计划  ');
    await click('submit');
    await Renderer.act(async () => control('input').onChangeText('临时文字'));
    await click('skip');
    expect(control('submit').disabled).toBe(true);
    await Renderer.act(async () => row.update(render(true)));
    await click('submit');
    expect(onAnswer).toHaveBeenCalledWith('q1', [
        { id: 'a', selected: ['一'] }, { id: 'b', selected: ['进度', '风险'], custom: '计划' }, { id: 'c', selected: [] },
    ]);
    expect(control('submit').disabled).toBe(true);
    await Renderer.act(async () => row.unmount());
});
