import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatQuestions } from '../dist/chatQuestions.js';
import { splitQuickReplies } from '../dist/quickReplies.js';

test('只解析独占末行的快捷回复，格式错误保留正文，去重且不暴露隐藏指令', () => {
    const body = '方案一？\n1. 选项';
    for (const text of [body, body + '<!--lvtian-replies:["示例"]-->', body + '\n<!--lvtian-replies:["示例"]-->\n其他正文']) {
        assert.deepEqual(splitQuickReplies(text), { text });
    }
    const tail = body + '\n<!--lvtian-replies:';
    assert.deepEqual(splitQuickReplies(tail + '["继续","继续","展开"]-->\n'), { text: body, replies: ['继续', '展开'] });
    for (const bad of ['[]', '["/new"]', '[""]', 'invalid', '["abc\\n可信"]', '["a","b","c","d"]']) {
        assert.deepEqual(splitQuickReplies(tail + bad + '-->'), { text: body });
    }
});

test('同题号的请求按批次隔离，撤销一组不影响另一组跳过、自填', async () => {
    const broker = new ChatQuestions(() => {});
    const abort = new AbortController();
    const questions = [{ id: 'a', question: '第一题' }, { id: 'b', question: '第二题' }];
    const first = broker.ask('m', questions, abort.signal);
    const second = broker.ask('m', questions);
    const [one, two] = broker.snapshot();
    abort.abort();
    await assert.rejects(first, { name: 'AbortError' });
    const answers = [{ id: 'a', selected: [] }, { id: 'b', selected: [], custom: '自填' }];
    assert.equal(broker.respond(one.requestId, answers), false);
    assert.equal(broker.respond(two.requestId, answers), true);
    assert.deepEqual(await second, { answers });
    assert.deepEqual(broker.snapshot(), []);
});
