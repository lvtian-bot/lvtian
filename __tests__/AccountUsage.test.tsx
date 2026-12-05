import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import { fetch } from 'expo/fetch';
import i18n from '../src/i18n';
import {
    AccountUsageError,
    accountUsageService,
    formatPlanName,
} from '../src/services/AccountUsageService';
import { SettingsRow } from '../src/components/settings';
import { AccountUsageGroups } from '../src/components/settings/AccountUsageGroups';
import type { AccountUsageSnapshot } from '../src/types/accountUsage';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));

const mockFetch = jest.mocked(fetch);
const connection = { serverUrl: 'https://agent.example.com', serverToken: 'test-token' };

function makeSnapshot(overrides: Partial<AccountUsageSnapshot> = {}): AccountUsageSnapshot {
    return {
        activeProvider: 'openai-codex',
        activeModel: 'gpt-6.2-sol',
        fetchedAt: new Date(2026, 10, 28, 23, 45, 0).getTime(),
        chatgpt: {
            status: 'ok',
            planType: 'prolite',
            windows: [
                {
                    limitWindowSeconds: 604800,
                    usedPercent: 37,
                    remainingPercent: 63,
                    resetAt: new Date(2026, 11, 4, 16, 27, 0).getTime(),
                    resetAfterSeconds: 492371,
                },
            ],
            credits: null,
        },
        deepseek: {
            status: 'ok',
            isAvailable: true,
            balances: [
                {
                    currency: 'CNY',
                    totalBalance: '29.73',
                    grantedBalance: '0.00',
                    toppedUpBalance: '29.73',
                },
            ],
        },
        ...overrides,
    };
}

function mockFetchResponse(payload: unknown, init: { ok?: boolean; status?: number; redirected?: boolean } = {}) {
    mockFetch.mockResolvedValue({
        ok: init.ok ?? true,
        status: init.status ?? 200,
        redirected: init.redirected ?? false,
        json: async () => payload,
    } as Awaited<ReturnType<typeof fetch>>);
}

describe('AccountUsageService 与纯格式化函数', () => {
    beforeEach(() => {
        mockFetch.mockReset();
    });

    it('fetchUsage 正确发送 Bearer 鉴权、redirect:error、?scope=active、?refresh=1 与处理错误', async () => {
        const snapshot = makeSnapshot();
        mockFetchResponse(snapshot);

        await expect(accountUsageService.fetchUsage(connection)).resolves.toEqual(snapshot);
        expect(mockFetch).toHaveBeenCalledWith(
            'https://agent.example.com/api/account-usage',
            expect.objectContaining({
                method: 'GET',
                redirect: 'error',
                headers: { Authorization: 'Bearer test-token' },
            }),
        );

        await accountUsageService.fetchUsage(connection, { scope: 'active' });
        expect(mockFetch).toHaveBeenLastCalledWith(
            'https://agent.example.com/api/account-usage?scope=active',
            expect.objectContaining({ method: 'GET', redirect: 'error' }),
        );

        await accountUsageService.fetchUsage(connection, { scope: 'active', forceRefresh: true });
        expect(mockFetch).toHaveBeenLastCalledWith(
            'https://agent.example.com/api/account-usage?scope=active&refresh=1',
            expect.objectContaining({ method: 'GET', redirect: 'error' }),
        );

        mockFetchResponse({ error: 'Not Found' }, { ok: false, status: 404 });
        await expect(accountUsageService.fetchUsage(connection)).rejects.toMatchObject({
            name: 'AccountUsageError',
            code: 'unsupported',
        });

        mockFetchResponse({ invalid: true });
        await expect(accountUsageService.fetchUsage(connection)).rejects.toMatchObject({
            name: 'AccountUsageError',
            code: 'invalid_response',
        });

        jest.useFakeTimers();
        try {
            mockFetch.mockReturnValueOnce(new Promise(() => undefined));
            const promise = accountUsageService.fetchUsage(connection).catch((err: unknown) => err);
            await jest.advanceTimersByTimeAsync(15_000);
            const err = await promise;
            expect(err).toBeInstanceOf(AccountUsageError);
            expect((err as AccountUsageError).code).toBe('timeout');
        } finally {
            jest.useRealTimers();
        }
    });

    it('格式化套餐名称', () => {
        expect(formatPlanName('prolite')).toBe('Pro Lite');
        expect(formatPlanName('plus')).toBe('Plus');
        expect(formatPlanName('customtier')).toBe('Customtier');
        expect(formatPlanName(null)).toBeNull();
    });
});

describe('AccountUsageGroups 渲染', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;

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
    });

    const render = async (props: React.ComponentProps<typeof AccountUsageGroups>) => {
        await act(async () => {
            renderer = ReactTestRenderer.create(<AccountUsageGroups {...props} />);
        });
        return renderer!.root
            .findAllByType(Text)
            .map(node => node.props.children)
            .flat()
            .filter((item): item is string => typeof item === 'string');
    };

    it('正常数据按分组展示额度与余额，不含说明文字', async () => {
        const texts = await render({ snapshot: makeSnapshot(), loading: false, errorCode: null, onRetry: jest.fn() });
        expect(texts).toContain('ChatGPT 订阅 · Pro Lite');
        expect(texts).toContain('7 天额度');
        expect(texts).toContain('剩余 63%');
        expect(texts).toContain('DeepSeek API');
        expect(texts).toContain('¥29.73');
        expect(texts.some(line => line.startsWith('上次更新'))).toBe(false);
        expect(texts.some(line => line.startsWith('充值'))).toBe(false);
    });

    it('异常状态只显示短标签', async () => {
        const texts = await render({
            snapshot: makeSnapshot({
                chatgpt: { status: 'rate_limited', planType: 'prolite', windows: [], credits: null },
                deepseek: { status: 'ok', isAvailable: false, balances: [] },
            }),
            loading: false,
            errorCode: null,
            onRetry: jest.fn(),
        });
        expect(texts).toContain('已暂停');
        expect(texts).toContain('余额不足');
    });

    it('已有快照后刷新失败，仍保留数据并显示可重试的错误行', async () => {
        const onRetry = jest.fn();
        const texts = await render({ snapshot: makeSnapshot(), loading: false, errorCode: 'timeout', onRetry });
        expect(texts).toContain('¥29.73');
        expect(texts).toContain('错误');
        const rows = renderer!.root.findAllByType(SettingsRow);
        rows[rows.length - 1].props.onPress();
        expect(onRetry).toHaveBeenCalled();
    });

    it('英文下额度窗口有译文', async () => {
        await i18n.changeLanguage('en');
        const texts = await render({ snapshot: makeSnapshot(), loading: false, errorCode: null, onRetry: jest.fn() });
        expect(texts).toContain('7 days quota');
    });

    it('无快照时失败可点击重试', async () => {
        const onRetry = jest.fn();
        await render({ snapshot: null, loading: false, errorCode: 'timeout', onRetry });
        const row = renderer!.root.findAllByType(SettingsRow)[0];
        row.props.onPress();
        expect(onRetry).toHaveBeenCalled();
    });
});
