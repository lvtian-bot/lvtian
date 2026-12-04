import { mergeUtils } from '../src/utils/mergeUtils';

describe('MergeUtils 闪念三路合并', () => {
    it('单端删除条目时同步删除且不复活', () => {
        const base = '## 2026-12-03 10:00:00\n条目一\n\n## 2026-12-03 11:00:00\n条目二';
        const localDeleted = '## 2026-12-03 11:00:00\n条目二';
        const cloudAdded = '## 2026-12-03 10:00:00\n条目一\n\n## 2026-12-03 11:00:00\n条目二\n\n## 2026-12-03 12:00:00\n云端新增';

        const res1 = mergeUtils.threeWayMerge(base, localDeleted, cloudAdded);
        expect(res1.hasConflict).toBe(false);
        expect(res1.mergedContent).toBe('## 2026-12-03 11:00:00\n条目二\n\n## 2026-12-03 12:00:00\n云端新增');

        const localAdded = '## 2026-12-03 10:00:00\n条目一\n\n## 2026-12-03 11:00:00\n条目二\n\n## 2026-12-03 13:00:00\n本地新增';
        const cloudDeleted = '## 2026-12-03 10:00:00\n条目一';

        const res2 = mergeUtils.threeWayMerge(base, localAdded, cloudDeleted);
        expect(res2.hasConflict).toBe(false);
        expect(res2.mergedContent).toBe('## 2026-12-03 10:00:00\n条目一\n\n## 2026-12-03 13:00:00\n本地新增');
    });

    it('一端删除而另一端修改同一条时保留修改版，不丢字', () => {
        const base = '## 2026-12-03 10:00:00\n原始内容';
        const localDeleted = '';
        const cloudEdited = '## 2026-12-03 10:00:00\n云端补充的内容';

        const res1 = mergeUtils.threeWayMerge(base, localDeleted, cloudEdited);
        expect(res1.hasConflict).toBe(false);
        expect(res1.mergedContent).toBe('## 2026-12-03 10:00:00\n云端补充的内容');

        const res2 = mergeUtils.threeWayMerge(base, cloudEdited, localDeleted);
        expect(res2.hasConflict).toBe(false);
        expect(res2.mergedContent).toBe('## 2026-12-03 10:00:00\n云端补充的内容');
    });

    it('双端同时修改同一时间戳条目时自动保留两份副本且不报冲突', () => {
        const base = '## 2026-12-03 10:00:00\n初始想法';
        const local = '## 2026-12-03 10:00:00\n手机上补充的细节';
        const cloud = '## 2026-12-03 10:00:00\n电脑上整理的结论';

        const res = mergeUtils.threeWayMerge(base, local, cloud);
        expect(res.hasConflict).toBe(false);
        expect(res.mergedContent).toBe(
            '## 2026-12-03 10:00:00\n手机上补充的细节\n\n## 2026-12-03 10:00:00\n电脑上整理的结论'
        );
    });

    it('已有双份同时间戳副本后再次单端删除其中一份时精确删除且不复活', () => {
        const base = '## 2026-12-03 10:00:00\n手机补充\n\n## 2026-12-03 10:00:00\n电脑结论';
        const localRemovedFirst = '## 2026-12-03 10:00:00\n电脑结论';
        const cloudEditedSecond = '## 2026-12-03 10:00:00\n手机补充\n\n## 2026-12-03 10:00:00\n电脑结论v2';

        const res = mergeUtils.threeWayMerge(base, localRemovedFirst, cloudEditedSecond);
        expect(res.hasConflict).toBe(false);
        expect(res.mergedContent).toBe('## 2026-12-03 10:00:00\n电脑结论v2');
    });

    it('保留正文内普通二级标题与缩进，并在块间使用空行分隔不粘行', () => {
        const base = '导言\n\n# 2026/11/25 09:00\n原文\n## 小节\n旧内容';
        const local = '导言\n\n# 2026/11/25 09:00\n    缩进代码\n## 小节\n本地改\n\n## 2026-12-03 10:00:00\n新增1';
        const cloud = '导言\n\n# 2026/11/25 09:00\n原文\n## 小节\n旧内容\n\n## 2026-12-03 09:30:00\n新增2';

        const res = mergeUtils.threeWayMerge(base, local, cloud);
        expect(res.hasConflict).toBe(false);
        expect(res.mergedContent).toBe(
            '导言\n\n# 2026/11/25 09:00\n    缩进代码\n## 小节\n本地改\n\n## 2026-12-03 09:30:00\n新增2\n\n## 2026-12-03 10:00:00\n新增1'
        );
    });

    it('支持空基线双端各自新增与 CRLF 换行', () => {
        const base = '';
        const local = '## 2026-12-03 10:00:00\r\n本地第一条\r\n';
        const cloud = '## 2026-12-03 09:00:00\r\n云端第一条\r\n';

        const res = mergeUtils.threeWayMerge(base, local, cloud);
        expect(res.hasConflict).toBe(false);
        expect(res.mergedContent).toBe(
            '## 2026-12-03 09:00:00\n云端第一条\n\n## 2026-12-03 10:00:00\n本地第一条'
        );
    });

    it('普通非闪念 Markdown 仍走 jsdiff 三路合并并在同段冲突时返回 hasConflict', () => {
        const base = '标题\n\n第一行内容';
        const local = '标题\n\n本地修改第一行';
        const cloud = '标题\n\n云端修改第一行';

        const res = mergeUtils.threeWayMerge(base, local, cloud);
        expect(res.hasConflict).toBe(true);
        expect(res.mergedContent).toBe(local);
    });
});
