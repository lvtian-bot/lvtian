import { createHash } from 'node:crypto';
import { displayKey } from '../src/services/displayCache';
import { stableHash } from '../src/utils/identityHash';

describe('历史存储键兼容性', () => {
    it.each(['', 'team-a', 'team_a', '录音/🌱.m4a', 'e\u0301\0é', '\uFEFF路径', '\uFFFD'])('保留短键和完整展示键：%s', value => {
        const digest = (text: string) => createHash('sha256').update(text).digest('hex');
        expect(stableHash(value)).toBe(digest(value).slice(0, 16));
        expect(displayKey('目录', value)).toBe(digest(JSON.stringify(['目录', value])));
    });

    it.each(['\uD800', 'a\uDFFF', '🌱\uD800b'])('拒绝无法编码的孤立代理项', value => {
        expect(() => stableHash(value)).toThrow(URIError);
    });
});
