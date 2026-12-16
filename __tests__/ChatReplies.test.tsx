import React from 'react';
import Renderer from 'react-test-renderer';
import type { QuestionRequest } from '../src/types/assistantProtocol';
import { ChatQuestionBubble, type QuestionDraft } from '../src/components/ChatReplies';
import { FONT_SIZE_METRICS } from '../src/utils/fontSize';
import '../src/i18n';

const single = { id: 'a', question: '哪个？', options: [{ label: '一 (Recommended)' }, { label: '二' }] };

async function mountQuestions(questions: QuestionRequest['questions'], initialOnline = true) {
    const request = { requestId: 'q1', messageId: 'm', questions };
    const drafts = new Map<string, QuestionDraft>();
    const onAnswer = jest.fn(() => true);
    const render = (online: boolean) => <ChatQuestionBubble request={request} metrics={FONT_SIZE_METRICS.standard}
        drafts={drafts} online={online} onAnswer={onAnswer} />;
    let row!: Renderer.ReactTestRenderer;
    await Renderer.act(async () => { row = Renderer.create(render(initialOnline)); });
    const control = (id: string) => row.root.findByProps({ testID: 'question-' + id }).props;
    const click = (id: string) => Renderer.act(async () => { control(id).onPress(); });
    const hasSubmit = () => row.root.findAllByProps({ testID: 'question-submit' }).length > 0;
    return { row, render, control, click, hasSubmit, onAnswer };
}

test('单选直接提交本次选择，连续点按只发送一次', async () => {
    const { row, control, hasSubmit, onAnswer } = await mountQuestions([single]);
    expect(hasSubmit()).toBe(false);
    await Renderer.act(async () => {
        control('option-0').onPress();
        control('option-1').onPress();
    });
    expect(onAnswer).toHaveBeenCalledTimes(1);
    expect(onAnswer).toHaveBeenCalledWith('q1', [{ id: 'a', selected: ['一'] }]);
    expect(control('option-0').disabled).toBe(true);
    await Renderer.act(async () => row.unmount());
});

test('离线单选保留草稿，重连不补发，发送失败仍可改选', async () => {
    const { row, render, control, click, onAnswer } = await mountQuestions([single], false);
    await click('option-0');
    expect(control('submit').disabled).toBe(true);
    await Renderer.act(async () => row.update(render(true)));
    expect(onAnswer).not.toHaveBeenCalled();
    onAnswer.mockReturnValueOnce(false);
    await click('submit');
    expect(control('submit').disabled).toBe(false);
    await click('option-1');
    expect(onAnswer).toHaveBeenLastCalledWith('q1', [{ id: 'a', selected: ['二'] }]);
    await Renderer.act(async () => row.unmount());
});

test('单选题自己填写时保留提交按钮，填写过程中不发送', async () => {
    const { row, control, click, onAnswer } = await mountQuestions([single]);
    await click('other');
    expect(control('submit').disabled).toBe(true);
    await Renderer.act(async () => control('input').onChangeText('  自填  '));
    expect(onAnswer).not.toHaveBeenCalled();
    await click('submit');
    expect(onAnswer).toHaveBeenCalledWith('q1', [{ id: 'a', selected: [], custom: '自填' }]);
    await Renderer.act(async () => row.unmount());
});

test('多选勾选和取消都不发送，点提交才发送保留的选项', async () => {
    const { row, control, click, onAnswer } = await mountQuestions([{ ...single, multiSelect: true }]);
    expect(control('submit').disabled).toBe(true);
    await click('option-0');
    await click('option-1');
    await click('option-0');
    expect(onAnswer).not.toHaveBeenCalled();
    await click('submit');
    expect(onAnswer).toHaveBeenCalledWith('q1', [{ id: 'a', selected: ['二'] }]);
    await Renderer.act(async () => row.unmount());
});

test('多题单选自动翻页，可返回改选，末题单选一次提交整组', async () => {
    const { row, click, hasSubmit, onAnswer } = await mountQuestions([single, { ...single, id: 'b' }]);
    await click('option-0');
    await click('previous');
    await click('option-1');
    expect(hasSubmit()).toBe(false);
    expect(onAnswer).not.toHaveBeenCalled();
    await click('option-0');
    expect(onAnswer).toHaveBeenCalledWith('q1', [{ id: 'a', selected: ['二'] }, { id: 'b', selected: ['一'] }]);
    await Renderer.act(async () => row.unmount());
});

test('多题在同一请求提交，断线保留多选与补充，显式跳过不会带入旧值', async () => {
    const { row, render, control, click, hasSubmit, onAnswer } = await mountQuestions([
        single,
        { id: 'b', question: '内容？', options: [{ label: '进度' }, { label: '风险' }], multiSelect: true },
        { id: 'c', question: '其他？' },
    ]);
    expect(hasSubmit()).toBe(false);
    await click('option-0');
    expect(control('submit').disabled).toBe(true);
    await click('option-0');
    await click('option-1');
    expect(onAnswer).not.toHaveBeenCalled();
    await click('other');
    await Renderer.act(async () => control('input').onChangeText('  计划  '));
    await Renderer.act(async () => row.update(<></>));
    await Renderer.act(async () => row.update(render(false)));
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
