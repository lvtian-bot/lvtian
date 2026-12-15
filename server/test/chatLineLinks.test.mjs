import assert from 'node:assert/strict';
import { test } from 'node:test';
import { relocateLinks, workspaceLinks } from '../dist/chatArchive.js';

test('迁移只替换文件路径，新投递路径去掉行号，旧链接从原文区分行号与编码的文件名', () => {
    const content = '[a](</old/.lvtian/chat/outbox/a%23L5.md#L31-L32>) [b](/old/file%23L32) [c](/old/file#L32)';
    const links = workspaceLinks(content, '/old');
    assert.deepEqual(links.map(link => link.relative), ['.lvtian/chat/outbox/a#L5.md', 'file#L32', 'file']);
    const legacy = links.map((link, index) => {
        const suffix = ['#L31-L32', '', '#L32'][index];
        return { ...link, end: link.end + suffix.length, relative: link.relative + suffix };
    });
    for (const rows of [links, legacy]) {
        const message = { content, toolCallPositions: [{ textOffset: content.length }] };
        relocateLinks(message, rows, '/new root');
        assert.equal(message.content, content.replaceAll('/old', '/new%20root'));
        assert.equal(message.toolCallPositions[0].textOffset, message.content.length);
    }
});
