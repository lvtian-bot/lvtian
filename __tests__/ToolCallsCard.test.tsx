import { AssistantClient } from '../src/services/AssistantClient';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, type TextStyle } from 'react-native';
import ReactTestRenderer from 'react-test-renderer';
import type { TFunction } from 'i18next';
import i18n from '../src/i18n';
import { GroupedToolCallsCard, ToolCallsCard, formatToolSummaryLocalized } from '../src/components/ToolCallsCard';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { ToolCallState } from '../src/types/assistantProtocol';
import { getFontSizeMetrics } from '../src/utils/fontSize';

const translations: Record<string, string> = {
    'assistant.toolActionRead': 'Read',
    'assistant.toolActionWrite': 'Write',
    'assistant.toolActionEdit': 'Edit',
    'assistant.toolActionSearch': 'Search',
    'assistant.toolActionFetch': 'Fetch',
};
const translate = ((key: string, options?: { defaultValue?: string }) =>
    translations[key] || options?.defaultValue || key) as unknown as TFunction;
const command: ToolCallState = {
    id: 'command', name: 'bash', status: 'running', summary: '$ git status -s',
    input: { description: 'Check repository changes', command: 'git status -s' },
    output: 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\n',
};
const read: ToolCallState = {
    id: 'read', name: 'read', status: 'done', summary: 'read: old path',
    input: { file_path: '/home/ubuntu/project/docs/architecture.md', offset: 1, limit: 200 },
    output: 'read result',
};

describe('ToolCallsCard', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    const texts = () => renderer!.root.findAllByType(Text).map((node) => node.props.children).flat();
    const buttons = () => renderer!.root.findAllByType(TouchableOpacity);
    afterEach(async () => {
        await ReactTestRenderer.act(async () => renderer?.unmount());
        jest.restoreAllMocks();
    });

    it('preserves localized legacy summary formatting and unknown fallbacks', () => {
        expect(formatToolSummaryLocalized({ summary: 'read: docs/tech.md' }, translate)).toBe('Read docs/tech.md');
        expect(formatToolSummaryLocalized({ summary: 'write: src/index.ts' }, translate)).toBe('Write src/index.ts');
        expect(formatToolSummaryLocalized({ summary: 'search: "Expo"' }, translate)).toBe('Search "Expo"');
        expect(formatToolSummaryLocalized({ summary: 'fetch: https://example.com' }, translate)).toBe('Fetch https://example.com');
        expect(formatToolSummaryLocalized({ summary: '$ git pull' }, translate)).toBe('$ git pull');
        expect(formatToolSummaryLocalized({ name: 'custom', summary: 'Custom summary' }, translate)).toBe('Custom summary');
        expect(formatToolSummaryLocalized({ name: 'custom' }, translate)).toBe('custom');
    });

    it('prefers command descriptions and read paths from structured input', () => {
        expect(formatToolSummaryLocalized(command, translate)).toBe('Check repository changes');
        expect(formatToolSummaryLocalized({ ...command, name: 'functions.bash' }, translate)).toBe('Check repository changes');
        expect(formatToolSummaryLocalized({ ...command, input: { description: ' ', command: 'git diff' } }, translate)).toBe('$ git diff');
        expect(formatToolSummaryLocalized(read, translate)).toBe('Read /home/ubuntu/project/docs/architecture.md');
        expect(formatToolSummaryLocalized({ ...command, name: 'EXECUTE' }, translate)).toBe('Check repository changes');
        expect(formatToolSummaryLocalized({ ...read, name: 'READ_FILE', input: { filePath: 'docs/guide.md' } }, translate)).toBe('Read docs/guide.md');
        expect(formatToolSummaryLocalized({ ...command, input: { cmd: '$ git diff' } }, translate)).toBe('$ git diff');
        expect(formatToolSummaryLocalized({ ...command, input: { description: 5 } }, translate)).toBe('$ git status -s');
    });

    it('starts even a single tool collapsed; expands raw summary, input and untruncated output', async () => {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ToolCallsCard toolCalls={[command]} />); });
        expect(buttons()[0].props.accessibilityState).toEqual({ expanded: false });
        expect(texts()).toContain('Check repository changes');
        expect(texts()).not.toContain(command.summary);
        expect(texts()).not.toContain(command.output);
        await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
        expect(texts()).toContain(command.summary);
        expect(texts()).toContain(JSON.stringify(command.input, null, 2));
        expect(texts()).toContain(command.output);
        const output = renderer!.root.findAllByType(Text).find((node) => node.props.children === command.output)!;
        expect(output.props.selectable).toBe(true);
        expect(output.props.numberOfLines).toBeUndefined();
        const title = renderer!.root.findAllByType(Text).find((node) => node.props.children === 'Check repository changes')!;
        expect(title.props.numberOfLines).toBe(2);
        await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
        expect(texts()).not.toContain(command.output);
    });

    it('keeps disclosures independent across streaming appends, status updates and reordering', async () => {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ToolCallsCard toolCalls={[command, read]} isProcessing />); });
        expect(buttons().map((button) => button.props.accessibilityState.expanded)).toEqual([false, false]);
        await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
        expect(texts()).toContain(command.output);
        expect(texts()).not.toContain(read.output);
        const failed = { ...command, status: 'failed' as const };
        await ReactTestRenderer.act(async () => renderer!.update(<ToolCallsCard toolCalls={[read, failed, { ...read, id: 'new' }]} />));
        expect(buttons().map((button) => button.props.accessibilityState.expanded)).toEqual([false, true, false]);
        expect(texts()).toContain(command.output);
        expect(buttons()[1].props.accessibilityLabel).toMatch(/失败|Failed/);
        expect(buttons()[0].props.accessibilityLabel).toMatch(/已完成|Completed/);
    });

    it('loads remote tool fields only after disclosure and keeps the resolved fields across a collapse', async () => {
        const fetchDetail = jest.spyOn(AssistantClient.getInstance(), 'loadToolDetail')
            .mockResolvedValue({ input: command.input, output: command.output });
        const compact: ToolCallState = { id: command.id, name: command.name, status: 'done', summary: command.summary };
        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<ToolCallsCard toolCalls={[{ ...compact, detailMessageId: 'reply' }]} />);
        });
        expect(fetchDetail).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
        expect(fetchDetail).toHaveBeenCalledWith('reply', command.id);
        expect(texts()).toContain(command.output);
        await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
        await ReactTestRenderer.act(async () => buttons()[0].props.onPress());
        expect(fetchDetail).toHaveBeenCalledTimes(1);
    });

    it('renders empty tool lists safely', async () => {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ToolCallsCard toolCalls={[]} />); });
        expect(buttons()).toHaveLength(0);
    });

    it('renders grouped tool steps collapsed by default, supports 3-level disclosure, failure hint, and font scaling', async () => {
        useSettingsStore.setState({ fontSize: 'standard' });
        const fetchDetail = jest.spyOn(AssistantClient.getInstance(), 'loadToolDetail')
            .mockResolvedValue({ input: command.input, output: command.output });
        const group1Tools: ToolCallState[] = [
            { id: 'g1-t1', name: 'read', status: 'done', summary: 'read: docs/a.md', input: { file_path: 'docs/a.md' }, output: 'content A' },
            { id: 'g1-t2', name: 'read', status: 'done', summary: 'read: docs/b.md', input: { file_path: 'docs/b.md' }, output: 'content B' },
            { id: 'g1-t3', name: 'bash', status: 'done', summary: '$ ls', input: { description: '列出目录' }, output: 'dir listing' },
        ];
        const group2Tools: ToolCallState[] = [
            { id: 'g2-t1', name: 'bash', status: 'failed', summary: '$ npm test', input: { description: '运行校验', command: 'npm test' }, output: 'failed log' },
            { id: 'g2-t2', name: 'read', status: 'done', summary: 'read: docs/c.md', detailMessageId: 'reply-id' },
            { id: 'g2-t3', name: 'read', status: 'done', summary: 'read: docs/d.md', output: 'content D' },
        ];
        const groups = [
            { id: 'turn:group:0:g1-t1', title: '查阅相关文档', tools: group1Tools },
            { id: 'turn:group:1:g2-t1', title: '运行检查并排查报错', tools: group2Tools },
        ];

        await ReactTestRenderer.act(async () => {
            renderer = ReactTestRenderer.create(<GroupedToolCallsCard groups={groups} />);
        });

        // Level 1: both groups collapsed by default, failure indicator shown only on group 2.
        const findPressTarget = (testID: string) => renderer!.root
            .findAllByProps({ testID })
            .find((node) => typeof node.props.onPress === 'function')!;
        const g1Btn = findPressTarget('tool-group-turn:group:0:g1-t1');
        const g2Btn = findPressTarget('tool-group-turn:group:1:g2-t1');
        expect(g1Btn.props.accessibilityState).toEqual({ expanded: false });
        expect(g2Btn.props.accessibilityState).toEqual({ expanded: false });
        expect(texts()).toContain('查阅相关文档');
        expect(texts()).toContain('运行检查并排查报错');
        expect(texts().some((text) => typeof text === 'string' && text.includes(i18n.t('workRecords.groupHasFailure')))).toBe(true);
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-g1-t1' })).toHaveLength(0);

        // Font size scaling applies to group title.
        const groupTitleFontSize = (title: string) => {
            const node = renderer!.root.findAllByType(Text).find((item) => item.props.children === title);
            return StyleSheet.flatten<TextStyle>(node?.props.style)?.fontSize;
        };
        expect(groupTitleFontSize('查阅相关文档')).toBe(getFontSizeMetrics('standard').chatBody);
        await ReactTestRenderer.act(async () => { useSettingsStore.setState({ fontSize: 'large' }); });
        expect(groupTitleFontSize('查阅相关文档')).toBe(getFontSizeMetrics('large').chatBody);

        // Expand group 1 -> Level 2 shows group 1 tools, group 2 stays collapsed.
        await ReactTestRenderer.act(async () => g1Btn.props.onPress());
        expect(g1Btn.props.accessibilityState).toEqual({ expanded: true });
        expect(g2Btn.props.accessibilityState).toEqual({ expanded: false });
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-g1-t1' }).length).toBeGreaterThan(0);
        expect(renderer!.root.findAllByProps({ testID: 'tool-card-g2-t2' })).toHaveLength(0);

        // Expand group 2 -> Level 2 shows group 2 tools; click compact tool g2-t2 -> Level 3 fetches detail.
        await ReactTestRenderer.act(async () => g2Btn.props.onPress());
        const g2ToolCard = renderer!.root.findAllByProps({ testID: 'tool-card-g2-t2' })[0];
        const g2ToolBtn = g2ToolCard.findByType(TouchableOpacity);
        expect(fetchDetail).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => g2ToolBtn.props.onPress());
        expect(fetchDetail).toHaveBeenCalledWith('reply-id', 'g2-t2');
        expect(texts()).toContain(command.output);
    });

});
