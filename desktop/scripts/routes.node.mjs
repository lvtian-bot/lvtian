import test from 'node:test';
import assert from 'node:assert/strict';
import { requestRoute } from '../src/routes.ts';

test('桌面请求只允许既定方法和路径', () => {
    assert(requestRoute('/api/tasks/daily/history?before=test', false, false));
    assert(requestRoute('/api/files/conditional', true, false));
    for (const url of ['https://example.org/api/model', '//example.org/api/model', '/api/other', '/api/../api/files/list',
        '/api/files/list#fragment', '/api/files/delete', '/api/context/notifications']) {
        assert.equal(requestRoute(url, false, true), undefined);
    }
    assert.equal(requestRoute('/api/skills', true, true), undefined);
});

test('凭据与授权仅走加密连接，解除授权须指明单个产品', () => {
    for (const path of ['model-credentials', 'model-credentials/chatgpt?id=1', 'connectors/google-workspace', 'recordings/settings']) {
        assert.equal(requestRoute('/api/' + path, false, false), undefined);
        assert(requestRoute('/api/' + path, false, true));
    }
    const endpoint = '/api/connectors/google-workspace/disconnect';
    assert.equal(requestRoute(endpoint, true, true), undefined);
    assert.equal(requestRoute(endpoint + '?product=gmail&product=drive', true, true), undefined);
    assert(requestRoute(endpoint + '?product=drive', true, true));
    assert.equal(requestRoute(endpoint + '?product=drive', true, false), undefined);
    assert.equal(requestRoute('/api/model-credentials/deepseek', true, false), undefined);
});

test('内网 HTTP 仅允许启动录音转写，不可读取或写入录音设置', () => {
    assert(requestRoute('/api/recordings/start', true, false));
    assert.equal(requestRoute('/api/recordings/settings', false, false), undefined);
    assert.equal(requestRoute('/api/recordings/settings', true, false), undefined);
    assert(requestRoute('/api/recordings/settings', true, true));
});
