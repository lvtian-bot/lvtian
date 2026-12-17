import React from 'react';
import { SectionList, StyleSheet, Text, type TextStyle } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';

import { WorkRecordDetail, WorkRecordsScreen } from '../src/screens/WorkRecordsScreen';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import type { AssistantMessage } from '../src/types/assistantProtocol';
import { buildChatTurns } from '../src/utils/chatTurns';
import { getFontSizeMetrics } from '../src/utils/fontSize';
import i18n from '../src/i18n';

jest.mock('react-native-safe-area-context', () => ({
    SafeAreaView: jest.requireActual('react-native').View,
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

const message = (patch: Partial<AssistantMessage> & { id: string; role: AssistantMessage['role'] }): AssistantMessage => ({
    seq: 0,
    content: '',
    timestamp: 0,
    status: 'done',
    ...patch,
});

const texts = (target: ReactTestRenderer.ReactTestRenderer | ReactTestRenderer.ReactTestInstance) =>
    ('root' in target ? target.root : target).findAllByType(Text).map((node) => node.props.children).flat(Infinity);

describe('工作记录页面', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    beforeEach(() => {
        useSettingsStore.setState({ fontSize: 'standard' });
        const now = Date.now();
        useAssistantStore.setState({
            messages: [
                message({ id: 'u1', role: 'user', seq: 1, content: '整理发票', timestamp: now - 4000 }),
                message({
                    id: 'a1', role: 'assistant', seq: 2, timestamp: now - 3000,
                    completedAt: now - 1000, content: '已整理 3 张发票，合计 286 元。',
                    toolCalls: [{ id: 't1', name: 'bash', status: 'done', summary: '整理交通发票' }],
                }),
                message({ id: 'u2', role: 'user', seq: 3, content: '查一下磁盘', timestamp: now - 500, status: 'sent' }),
                message({
                    id: 'a2', role: 'assistant', seq: 4, timestamp: now, status: 'processing',
                    toolCalls: [{ id: 't2', name: 'bash', status: 'running', summary: 'df -h' }],
                }),
            ],
        } as never);
    });

    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
        renderer = undefined;
        jest.restoreAllMocks();
    });

    it('按轮次倒序聚合并给出标题、结果摘要和时间', async () => {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<WorkRecordsScreen />); });
        const list = renderer!.root.findByType(SectionList);
        const sections = list.props.sections;
        expect(sections).toHaveLength(1);
        expect(sections[0].data.map((turn: { id: string }) => turn.id)).toEqual(['u2', 'u1']);

        const running = sections[0].data[0];
        const done = sections[0].data[1];
        let row: ReactTestRenderer.ReactTestRenderer | undefined;
        await ReactTestRenderer.act(async () => {
            row = ReactTestRenderer.create(list.props.renderItem({ item: running }));
        });
        expect(texts(row!)).toContain('查一下磁盘');
        expect(texts(row!).some((value) => typeof value === 'string' && value.includes(i18n.t('workRecords.running')))).toBe(true);
        expect(texts(row!)).toContain(i18n.t('workRecords.toolCount', { count: 1 }));
        await ReactTestRenderer.act(async () => {
            row!.update(list.props.renderItem({ item: done }));
        });
        expect(texts(row!)).toContain('整理发票');
        expect(texts(row!)).toContain('已整理 3 张发票，合计 286 元。');
        await ReactTestRenderer.act(async () => { row?.unmount(); });
    });

    it('字号变化时同步调整工作记录列表和详情的主要文字', async () => {
        const longQuestion = '请帮我核对十月份所有差旅电子发票和行程单金额是否一致。';
        const turn = buildChatTurns([
            message({ id: 'u-font', role: 'user', seq: 1, content: longQuestion, timestamp: Date.now() - 2000 }),
            message({
                id: 'a-font',
                role: 'assistant',
                seq: 2,
                replyTo: 'u-font',
                content: '好的，我先帮您看看。\n已核对完成，发现 1 张缺行程单。',
                workRecordTitle: '核对差旅发票',
                workRecordSummary: '比对发票与行程单后发现 1 张缺失。',
                timestamp: Date.now() - 1000,
                completedAt: Date.now(),
            }),
        ])[0];
        useAssistantStore.setState({
            messages: [
                message({ id: 'u-font', role: 'user', seq: 1, content: longQuestion, timestamp: Date.now() - 2000 }),
                message({
                    id: 'a-font',
                    role: 'assistant',
                    seq: 2,
                    replyTo: 'u-font',
                    content: '好的，我先帮您看看。\n已核对完成，发现 1 张缺行程单。',
                    workRecordTitle: '核对差旅发票',
                    workRecordSummary: '比对发票与行程单后发现 1 张缺失。',
                    timestamp: Date.now() - 1000,
                    completedAt: Date.now(),
                }),
            ],
        } as never);
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<>
                <WorkRecordsScreen />
                <WorkRecordDetail turn={turn} onClose={jest.fn()} />
            </>);
        });

        const renderedSize = (root: ReactTestRenderer.ReactTestInstance, value: string) => {
            const node = root.findAllByType(Text).find(text => text.props.children === value);
            return StyleSheet.flatten<TextStyle>(node?.props.style)?.fontSize;
        };
        const detail = () => renderer!.root.findByType(WorkRecordDetail);
        const list = () => renderer!.root.findByType(SectionList);
        const summary = '比对发票与行程单后发现 1 张缺失。';
        const assertDetailSizes = (fontSize: 'standard' | 'large') => {
            const metrics = getFontSizeMetrics(fontSize);
            expect(renderedSize(detail(), '核对差旅发票')).toBe(metrics.chatHeading1);
            expect(renderedSize(detail(), longQuestion)).toBe(metrics.chatBody);
            expect(renderedSize(detail(), i18n.t('workRecords.steps'))).toBe(metrics.chatHeading3);
        };
        assertDetailSizes('standard');
        // 详情页在提问与工作过程之间不再重复渲染列表概览摘要。
        expect(texts(detail())).not.toContain(summary);

        let row: ReactTestRenderer.ReactTestRenderer | undefined;
        try {
            await ReactTestRenderer.act(async () => {
                row = ReactTestRenderer.create(list().props.renderItem({ item: turn }));
            });
            expect(renderedSize(row!.root, '核对差旅发票')).toBe(getFontSizeMetrics('standard').chatHeading3);
            expect(renderedSize(row!.root, summary)).toBe(getFontSizeMetrics('standard').chatBody);
            await ReactTestRenderer.act(async () => { useSettingsStore.setState({ fontSize: 'large' }); });
            await ReactTestRenderer.act(async () => { row!.update(list().props.renderItem({ item: turn })); });
            assertDetailSizes('large');
            expect(renderedSize(row!.root, '核对差旅发票')).toBe(getFontSizeMetrics('large').chatHeading3);
            expect(renderedSize(row!.root, summary)).toBe(getFontSizeMetrics('large').chatBody);
        } finally {
            await ReactTestRenderer.act(async () => row?.unmount());
        }
    });

    it('详情依次给出工作过程、工具流水和完整结论', async () => {
        const turn = buildChatTurns(useAssistantStore.getState().messages)[1];
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<WorkRecordDetail turn={turn} onClose={jest.fn()} />);
        });
        expect(renderer!.root.findAllByProps({ testID: 'work-record-detail' }).length).toBeGreaterThan(0);
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-t1' }).length).toBeGreaterThan(0);
        expect(renderer!.root.findAllByProps({ testID: 'work-record-conclusion' }).length).toBeGreaterThan(0);
        expect(texts(renderer!)).toContain(i18n.t('workRecords.steps'));
        expect(texts(renderer!)).toContain(i18n.t('workRecords.conclusion'));
        expect(JSON.stringify(renderer!.toJSON())).toContain('已整理 3 张发票，合计 286 元。');
    });

    it('详情展示完整请求，不只给列表用的截断标题，且不夹带重复摘要', async () => {
        const question = '把上季度的销售发票按客户拆分，并核对每一笔的税额是否一致。\n第二行补充：差异超过一元的单独列出来。';
        const turn = buildChatTurns([
            message({ id: 'u9', role: 'user', seq: 9, content: question, timestamp: Date.now() }),
            message({
                id: 'a9',
                role: 'assistant',
                seq: 10,
                replyTo: 'u9',
                content: '完整结论正文在此。',
                workRecordSummary: '列表专用的概览文案。',
                timestamp: Date.now(),
            }),
        ])[0];
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<WorkRecordDetail turn={turn} onClose={jest.fn()} />);
        });
        expect(turn.title).not.toBe(question);
        expect(texts(renderer!)).toContain(question);
        expect(texts(renderer!)).not.toContain('列表专用的概览文案。');
        expect(JSON.stringify(renderer!.toJSON())).toContain('完整结论正文在此。');
    });

    it('6 次及以上工具带分组时默认折叠为步骤卡片并可逐层展开全部原始工具，5 次工具保持平铺', async () => {
        const sixTools = Array.from({ length: 6 }, (_, i) => ({
            id: `tool-${i + 1}`,
            name: 'read',
            status: 'done' as const,
            summary: `read: docs/file-${i + 1}.md`,
        }));
        const groupedTurn = buildChatTurns([
            message({ id: 'u6', role: 'user', seq: 1, content: '检查六份文件', timestamp: 10 }),
            message({
                id: 'a6',
                role: 'assistant',
                seq: 2,
                replyTo: 'u6',
                content: '六份文件已核对完成。',
                workRecordTitle: '核对六份文件',
                toolCalls: sixTools,
                workRecordToolGroups: [
                    { title: '读取基础文件', toolCallIds: ['tool-1', 'tool-2', 'tool-3'] },
                    { title: '核对业务文件', toolCallIds: ['tool-4', 'tool-5', 'tool-6'] },
                ],
                timestamp: 20,
                completedAt: 30,
            }),
        ])[0];

        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<WorkRecordDetail turn={groupedTurn} onClose={jest.fn()} />);
        });
        expect(renderer!.root.findAllByProps({ testID: 'grouped-tool-calls' }).length).toBeGreaterThan(0);
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-tool-1' })).toHaveLength(0);
        expect(texts(renderer!)).toContain('读取基础文件');
        expect(texts(renderer!)).toContain('核对业务文件');

        const findPressTarget = (testID: string) => renderer!.root
            .findAllByProps({ testID })
            .find((node) => typeof node.props.onPress === 'function')!;
        const firstGroup = findPressTarget(`tool-group-${groupedTurn.toolGroups![0].id}`);
        const secondGroup = findPressTarget(`tool-group-${groupedTurn.toolGroups![1].id}`);
        await ReactTestRenderer.act(async () => firstGroup.props.onPress());
        await ReactTestRenderer.act(async () => secondGroup.props.onPress());
        for (const tool of sixTools) {
            expect(renderer!.root.findAllByProps({ testID: `tool-card-${tool.id}` }).length).toBeGreaterThan(0);
        }
        expect(JSON.stringify(renderer!.toJSON())).toContain('六份文件已核对完成。');

        const fiveTurn = buildChatTurns([
            message({ id: 'u5', role: 'user', seq: 3, content: '检查五份文件', timestamp: 40 }),
            message({
                id: 'a5',
                role: 'assistant',
                seq: 4,
                replyTo: 'u5',
                content: '五份文件完成。',
                toolCalls: sixTools.slice(0, 5),
                timestamp: 50,
                completedAt: 60,
            }),
        ])[0];
        await ReactTestRenderer.act(async () => {
            renderer!.update(<WorkRecordDetail turn={fiveTurn} onClose={jest.fn()} />);
        });
        expect(renderer!.root.findAllByProps({ testID: 'grouped-tool-calls' })).toHaveLength(0);
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-tool-1' }).length).toBeGreaterThan(0);
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-tool-5' }).length).toBeGreaterThan(0);
    });
});
