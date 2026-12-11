import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
    buildWorkRecordTools,
    formatWorkRecordReplyExcerpt,
    parseWorkRecordResponse,
    resolveToolGroups,
    WORK_REPLY_LIMIT,
    WORK_TOOL_INPUT_MAX,
} from '../dist/workRecordTitle.js';

function makeTool(index, patch = {}) {
    return {
        id: `t${index}`,
        name: 'read',
        status: 'done',
        summary: `read: file-${index}.ts`,
        input: { file_path: `src/file-${index}.ts`, content: `RAW_INPUT_${index}` },
        output: `SECRET_OUTPUT_${index}`,
        ...patch,
    };
}

test('formatWorkRecordReplyExcerpt preserves short replies and keeps head+tail within budget', () => {
    assert.equal(formatWorkRecordReplyExcerpt('  正常结论  ', '  正常结论  ', 8), '正常结论');

    const head = '开头说明' + 'A'.repeat(500);
    const tail = 'B'.repeat(500) + '结尾结论';
    const excerpt = formatWorkRecordReplyExcerpt(head, tail, 1020);
    assert.ok(excerpt.length <= WORK_REPLY_LIMIT);
    assert.ok(excerpt.startsWith('开头说明'));
    assert.ok(excerpt.includes('\n…\n'));
    assert.ok(excerpt.endsWith('结尾结论'));

    // Emoji right at slice boundary does not produce broken UTF-16 surrogates.
    const emojiHead = '头'.repeat(397) + '😀' + '余'.repeat(50);
    const emojiTail = '余'.repeat(50) + '😀' + '尾'.repeat(398);
    const emojiExcerpt = formatWorkRecordReplyExcerpt(emojiHead, emojiTail, 1000);
    assert.ok(emojiExcerpt.length <= WORK_REPLY_LIMIT);
    assert.equal(emojiExcerpt.isWellFormed(), true);
});

test('buildWorkRecordTools orders by anchor, prefers shell description, strips outputs, and samples > 80 tools', () => {
    const tools = [
        makeTool(1, { name: 'bash', summary: '$ npm test', input: { description: '运行单元测试', command: 'npm test' } }),
        makeTool(2, { status: 'failed' }),
        makeTool(3),
        makeTool(4),
        makeTool(5),
    ];
    const positions = [
        { toolCallId: 't2', textOffset: 0 },
        { toolCallId: 't1', textOffset: 10 },
        { toolCallId: 't3', textOffset: 20 },
    ];
    const underThreshold = buildWorkRecordTools(tools, positions);
    assert.equal(underThreshold.groupTools, false);
    assert.deepEqual(underThreshold.orderedToolIds, ['t2', 't1', 't3', 't4', 't5']);
    assert.equal(underThreshold.tools[0].index, 1);
    assert.equal(underThreshold.tools[0].status, 'failed');
    assert.equal(underThreshold.tools[1].summary, '运行单元测试');
    assert.ok(!JSON.stringify(underThreshold.tools).includes('SECRET_OUTPUT'));
    assert.ok(!JSON.stringify(underThreshold.tools).includes('RAW_INPUT'));
    assert.ok(!JSON.stringify(underThreshold.tools).includes('npm test'));

    const sixTools = [...tools, makeTool(6)];
    const atThreshold = buildWorkRecordTools(sixTools);
    assert.equal(atThreshold.groupTools, true);
    assert.equal(atThreshold.tools.length, 6);
    assert.deepEqual(atThreshold.tools.map((item) => item.index), [1, 2, 3, 4, 5, 6]);

    const manyTools = Array.from({ length: 85 }, (_, i) => makeTool(i + 1));
    const sampled = buildWorkRecordTools(manyTools);
    assert.equal(sampled.orderedToolIds.length, 85);
    assert.equal(sampled.tools.length, WORK_TOOL_INPUT_MAX);
    assert.equal(sampled.groupTools, false);
    assert.equal(sampled.tools[0].index, 1);
    assert.equal(sampled.tools[39].index, 40);
    assert.equal(sampled.tools[40].index, 46);
    assert.equal(sampled.tools[79].index, 85);
});

test('parseWorkRecordResponse parses JSON, fences, legacy text, and rejects invalid payloads safely', () => {
    const grouped = parseWorkRecordResponse(
        JSON.stringify({
            title: '修复工作记录分组',
            summary: '排查工具归属逻辑后新增多工具步骤分组并补充测试。\n通过校验。',
            groups: [
                { title: '查阅现有代码', from: 1, to: 3 },
                { title: '修改并运行验证', from: 4, to: 6 },
            ],
        }),
        6,
        true,
    );
    assert.deepEqual(grouped, {
        title: '修复工作记录分组',
        summary: '排查工具归属逻辑后新增多工具步骤分组并补充测试。 通过校验。',
        toolGroupRanges: [
            { title: '查阅现有代码', from: 1, to: 3 },
            { title: '修改并运行验证', from: 4, to: 6 },
        ],
    });

    // Single group for 6 repetitive tools is valid because 1 < 6.
    const singleGroup = parseWorkRecordResponse(
        '```json\n{"title":"批量读取日志","summary":"读取 6 份日志文件并确认无异常。","groups":[{"title":"批量读取日志文件","from":1,"to":6}]}\n```',
        6,
        true,
    );
    assert.equal(singleGroup?.toolGroupRanges?.length, 1);

    // Legacy plain-text fallback.
    assert.deepEqual(parseWorkRecordResponse('核对绿竹定案', 0, false), { title: '核对绿竹定案' });

    // Malformed or truncated JSON / unclosed fences must never leak as plain-text titles.
    assert.equal(parseWorkRecordResponse('{"title":"被截断的标题', 0, false), undefined);
    assert.equal(parseWorkRecordResponse('```json\n{"title":"未闭合围栏"}', 0, false), undefined);
    assert.equal(parseWorkRecordResponse('["array"]', 0, false), undefined);
    assert.equal(parseWorkRecordResponse('{"summary":"缺少标题"}', 0, false), undefined);

    // Bad summary drops only summary; bad groups drop only groups.
    const badSummaryAndGroups = parseWorkRecordResponse(
        JSON.stringify({
            title: '保留有效标题',
            summary: 'bad\u0007control',
            groups: [
                { title: '缺少第3条', from: 1, to: 2 },
                { title: '后半段', from: 4, to: 6 },
            ],
        }),
        6,
        true,
    );
    assert.deepEqual(badSummaryAndGroups, { title: '保留有效标题' });

    // Overlapping or non-collapsing groups are discarded while keeping title + summary.
    for (const badGroups of [
        [{ title: 'a', from: 1, to: 4 }, { title: 'b', from: 4, to: 6 }],
        [{ title: 'a', from: 4, to: 6 }, { title: 'b', from: 1, to: 3 }],
        [{ title: 'a', from: 1, to: 5 }],
        Array.from({ length: 6 }, (_, i) => ({ title: `step-${i + 1}`, from: i + 1, to: i + 1 })),
        [{ title: 'not int', from: 1.5, to: 6 }],
    ]) {
        const result = parseWorkRecordResponse(
            JSON.stringify({ title: '任务标题', summary: '有效概览内容。', groups: badGroups }),
            6,
            true,
        );
        assert.deepEqual(result, { title: '任务标题', summary: '有效概览内容。' });
    }

    // Even if model emits groups when groupTools is false (< 6 tools), ignore groups.
    const belowMin = parseWorkRecordResponse(
        JSON.stringify({
            title: '两步操作',
            summary: '读取两份文件后确认无误。',
            groups: [{ title: '全部', from: 1, to: 2 }],
        }),
        2,
        false,
    );
    assert.deepEqual(belowMin, { title: '两步操作', summary: '读取两份文件后确认无误。' });
});

test('resolveToolGroups maps continuous ranges to exact ordered tool IDs', () => {
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    assert.deepEqual(
        resolveToolGroups(
            [{ title: '第一阶段', from: 1, to: 2 }, { title: '第二阶段', from: 3, to: 6 }],
            ids,
        ),
        [
            { title: '第一阶段', toolCallIds: ['a', 'b'] },
            { title: '第二阶段', toolCallIds: ['c', 'd', 'e', 'f'] },
        ],
    );

    assert.equal(resolveToolGroups([{ title: 'too few', from: 1, to: 5 }], ['a', 'b', 'c', 'd', 'e']), undefined);
    assert.equal(resolveToolGroups([{ title: 'dup ids', from: 1, to: 6 }], ['a', 'a', 'c', 'd', 'e', 'f']), undefined);
    assert.equal(resolveToolGroups([{ title: 'gap', from: 1, to: 5 }], ids), undefined);
});
