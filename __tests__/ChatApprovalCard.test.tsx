import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { ChatApprovalCard } from '../src/components/ChatApprovalCard';
import { floatingSurfaceShadow } from '../src/components/surfaceShadows';
import type { ApprovalRequest } from '../src/types/assistantProtocol';
import { getFontSizeMetrics } from '../src/utils/fontSize';
import { theme } from '../src/utils/theme';
import i18n from '../src/i18n';

describe('ChatApprovalCard 人工审批浮卡', () => {
    const defaultLanguage = i18n.language;
    const metrics = getFontSizeMetrics('standard');
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;

    const allTexts = () =>
        renderer!.root.findAllByType(Text).map((node) => node.props.children);
    const findText = (testID: string) =>
        renderer!.root.findAllByType(Text).find((node) => node.props.testID === testID);
    const findButton = (testID: string) =>
        renderer!.root.findAllByType(TouchableOpacity).find((node) => node.props.testID === testID);

    const mount = async (approvals: ApprovalRequest[], onRespond = jest.fn()) => {
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <ChatApprovalCard approvals={approvals} metrics={metrics} onRespond={onRespond} />,
            );
        });
        return onRespond;
    };

    beforeEach(async () => {
        await i18n.changeLanguage('zh');
    });

    afterEach(async () => {
        if (renderer) {
            await act(async () => {
                renderer?.unmount();
            });
            renderer = undefined;
        }
        await i18n.changeLanguage(defaultLanguage);
    });

    it('待审批列表为空时不渲染卡片', async () => {
        await mount([]);
        expect(renderer!.toJSON()).toBeNull();
        expect(renderer!.root.findAllByProps({ testID: 'chat-approval-card' })).toHaveLength(0);
    });

    it('普通单条审批展示白色浮卡、工具标签与拒绝/允许按钮', async () => {
        const approval: ApprovalRequest = {
            approvalId: 'apr-1',
            prompt: '允许读取 workspace/notes.md',
            toolName: 'read_file',
            status: 'pending',
        };
        const onRespond = await mount([approval]);

        const card = renderer!.root.findAllByProps({ testID: 'chat-approval-card' })[0];
        expect(StyleSheet.flatten(card.props.style)).toMatchObject({
            backgroundColor: theme.colors.surface,
            ...floatingSurfaceShadow,
        });
        expect(findText('approval-queue-counter')).toBeUndefined();
        expect(findText('approval-prompt-text')?.props.children).toBe(approval.prompt);
        expect(allTexts()).toEqual(expect.arrayContaining(['请求确认', 'read_file', '拒绝', '允许']));
        expect(allTexts().some((t) => typeof t === 'string' && t.includes('请求调用的工具'))).toBe(false);

        await act(async () => {
            findButton('approval-reject-btn')!.props.onPress();
        });
        expect(onRespond).toHaveBeenNthCalledWith(1, 'apr-1', false);

        await act(async () => {
            findButton('approval-approve-btn')!.props.onPress();
        });
        expect(onRespond).toHaveBeenNthCalledWith(2, 'apr-1', true);
    });

    it('带长期授权选项时主按钮显示允许本次，长期选项以显著全宽按钮展示', async () => {
        const approval: ApprovalRequest = {
            approvalId: 'apr-gmail',
            prompt: 'Send email via Gmail',
            choices: [{ id: 'ALLOW_TOOL_ALWAYS', label: '始终允许此工具' }],
            status: 'pending',
        };
        const onRespond = await mount([approval]);

        const approveTexts = findButton('approval-approve-btn')!
            .findAllByType(Text)
            .map((node) => node.props.children);
        expect(approveTexts).toEqual(['允许本次']);
        expect(allTexts()).not.toContain('允许');

        const choiceBtn = findButton('approval-choice-ALLOW_TOOL_ALWAYS')!;
        expect(choiceBtn).toBeDefined();
        expect(StyleSheet.flatten(choiceBtn.props.style)).toMatchObject({
            minHeight: 42,
            backgroundColor: theme.colors.primaryLight,
            borderWidth: 1,
            borderColor: theme.colors.primary,
        });
        expect(choiceBtn.findAllByType(Text).map((node) => node.props.children)).toEqual([
            'done-all',
            '始终允许此工具',
        ]);

        await act(async () => {
            choiceBtn.props.onPress();
        });
        expect(onRespond).toHaveBeenNthCalledWith(1, 'apr-gmail', true, 'ALLOW_TOOL_ALWAYS');

        await act(async () => {
            findButton('approval-approve-btn')!.props.onPress();
        });
        expect(onRespond).toHaveBeenNthCalledWith(2, 'apr-gmail', true);
    });

    it('多条并发审批按 1 / N 单卡切换并在前置项移除时锚定原审批，当前项移除时回退首项', async () => {
        const apr1: ApprovalRequest = { approvalId: 'apr-1', prompt: 'Prompt 1', status: 'pending' };
        const apr2: ApprovalRequest = { approvalId: 'apr-2', prompt: 'Prompt 2', status: 'pending' };
        const apr3: ApprovalRequest = { approvalId: 'apr-3', prompt: 'Prompt 3', status: 'pending' };
        const onRespond = await mount([apr1, apr2, apr3]);

        // 每次仅展示 1 张卡片
        expect(renderer!.root.findAllByType(View).filter((v) => v.props.testID === 'chat-approval-card')).toHaveLength(1);
        const promptScroll1 = renderer!.root.findByType(ScrollView);
        expect(findText('approval-queue-counter')?.props.children).toBe('1 / 3');
        expect(findText('approval-prompt-text')?.props.children).toBe('Prompt 1');
        expect(findButton('approval-prev-btn')!.props.disabled).toBe(true);
        expect(findButton('approval-next-btn')!.props.disabled).toBe(false);

        await act(async () => {
            findButton('approval-next-btn')!.props.onPress();
        });
        const promptScroll2 = renderer!.root.findByType(ScrollView);
        expect(promptScroll2).not.toBe(promptScroll1);
        expect(findText('approval-queue-counter')?.props.children).toBe('2 / 3');
        expect(findText('approval-prompt-text')?.props.children).toBe('Prompt 2');
        expect(findButton('approval-prev-btn')!.props.disabled).toBe(false);
        expect(findButton('approval-next-btn')!.props.disabled).toBe(false);

        await act(async () => {
            findButton('approval-next-btn')!.props.onPress();
        });
        expect(findText('approval-queue-counter')?.props.children).toBe('3 / 3');
        expect(findText('approval-prompt-text')?.props.children).toBe('Prompt 3');
        expect(findButton('approval-next-btn')!.props.disabled).toBe(true);

        await act(async () => {
            findButton('approval-prev-btn')!.props.onPress();
        });
        const promptScroll2Again = renderer!.root.findByType(ScrollView);
        expect(findText('approval-queue-counter')?.props.children).toBe('2 / 3');
        expect(findText('approval-prompt-text')?.props.children).toBe('Prompt 2');

        // 第 1 条从队列移除时，仍锚定在 apr-2，保持同实例
        await act(async () => {
            renderer!.update(
                <ChatApprovalCard approvals={[apr2, apr3]} metrics={metrics} onRespond={onRespond} />,
            );
        });
        expect(renderer!.root.findByType(ScrollView)).toBe(promptScroll2Again);
        expect(findText('approval-queue-counter')?.props.children).toBe('1 / 2');
        expect(findText('approval-prompt-text')?.props.children).toBe('Prompt 2');

        // 当前选中的 apr-2 被移除后，安全回退到剩余首项 apr-3 并重新挂载滚动视图
        await act(async () => {
            renderer!.update(
                <ChatApprovalCard approvals={[apr3]} metrics={metrics} onRespond={onRespond} />,
            );
        });
        expect(renderer!.root.findByType(ScrollView)).not.toBe(promptScroll2Again);
        expect(findText('approval-queue-counter')).toBeUndefined();
        expect(findText('approval-prompt-text')?.props.children).toBe('Prompt 3');
    });

    it('英文环境下使用对应英文确认与按钮文案', async () => {
        await act(async () => {
            await i18n.changeLanguage('en');
        });
        const plain: ApprovalRequest = { approvalId: 'apr-en-1', prompt: 'Read file', status: 'pending' };
        const withChoice: ApprovalRequest = {
            approvalId: 'apr-en-2',
            prompt: 'Write email',
            choices: [{ id: 'ALLOW_TOOL_ALWAYS', label: 'Always allow' }],
            status: 'pending',
        };
        const onRespond = await mount([plain]);
        expect(allTexts()).toEqual(expect.arrayContaining(['Permission Request', 'Deny', 'Allow']));

        await act(async () => {
            renderer!.update(
                <ChatApprovalCard approvals={[withChoice]} metrics={metrics} onRespond={onRespond} />,
            );
        });
        expect(allTexts()).toEqual(expect.arrayContaining(['Permission Request', 'Deny', 'Allow Once', 'Always allow']));
    });
});
