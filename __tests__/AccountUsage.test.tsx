import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, RefreshControl, ScrollView, Text, TouchableOpacity } from 'react-native';
import { fetch } from 'expo/fetch';
import i18n from '../src/i18n';
import {
    AccountUsageError,
    accountUsageService,
    formatPlanName,
    pickPrimaryBalance,
    pickWeeklyWindow,
    selectMeRowHeadline,
} from '../src/services/AccountUsageService';
import { useAccountUsageStore } from '../src/store/useAccountUsageStore';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { AccountUsageScreen } from '../src/screens/AccountUsageScreen';
import type { AccountUsageSnapshot } from '../src/types/accountUsage';

const mockNavigate = jest.fn();
const mockSetOptions = jest.fn();

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-navigation/native', () => {
    const actual = jest.requireActual('@react-navigation/native');
    return {
        ...actual,
        useNavigation: () => ({
            navigate: mockNavigate,
            goBack: jest.fn(),
            setOptions: mockSetOptions,
        }),
        useFocusEffect: (callback: () => void | (() => void)) => {
            require('react').useEffect(() => callback(), [callback]);
        },
    };
});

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

    it('格式化套餐名称、主币种、窗口选择与「我」页行尾摘要（含 null 与熔断态）', async () => {
        await i18n.changeLanguage('zh');
        const t = i18n.t.bind(i18n);

        expect(formatPlanName('prolite')).toBe('Pro Lite');
        expect(formatPlanName('plus')).toBe('Plus');
        expect(formatPlanName('customtier')).toBe('Customtier');
        expect(formatPlanName(null)).toBeNull();

        expect(pickPrimaryBalance([
            { currency: 'USD', totalBalance: '5.00', grantedBalance: '0.00', toppedUpBalance: '5.00' },
            { currency: 'CNY', totalBalance: '29.73', grantedBalance: '0.00', toppedUpBalance: '29.73' },
        ])?.currency).toBe('CNY');

        const plusSnapshot = makeSnapshot({
            chatgpt: {
                status: 'ok',
                planType: 'plus',
                windows: [
                    { limitWindowSeconds: 18000, usedPercent: 10, remainingPercent: 90, resetAt: null, resetAfterSeconds: 3600 },
                    { limitWindowSeconds: 604800, usedPercent: 40, remainingPercent: 60, resetAt: null, resetAfterSeconds: 86400 },
                ],
                credits: null,
            },
        });
        expect(pickWeeklyWindow(plusSnapshot.chatgpt!.windows)?.isWeekly).toBe(true);
        expect(selectMeRowHeadline(plusSnapshot, 'openai-codex', t)).toBe('周剩余 60%');

        const shortOnlySnapshot = makeSnapshot({
            chatgpt: {
                status: 'ok',
                planType: 'plus',
                windows: [
                    { limitWindowSeconds: 18000, usedPercent: 25, remainingPercent: 75, resetAt: null, resetAfterSeconds: 3600 },
                ],
                credits: null,
            },
        });
        expect(selectMeRowHeadline(shortOnlySnapshot, 'openai-codex', t)).toBe('剩余 75%');

        expect(selectMeRowHeadline(plusSnapshot, 'deepseek-official', t)).toBe('¥29.73');
        const depleted = makeSnapshot({
            deepseek: { status: 'ok', isAvailable: false, balances: [] },
        });
        expect(selectMeRowHeadline(depleted, 'deepseek-official', t)).toBe('余额不足');

        const expired = makeSnapshot({
            chatgpt: { status: 'auth_expired', planType: 'prolite', windows: [], credits: null },
        });
        expect(selectMeRowHeadline(expired, 'openai-codex', t)).toBe('待刷新');

        const rateLimited = makeSnapshot({
            chatgpt: { status: 'rate_limited', planType: 'prolite', windows: [], credits: null, retryAfterAt: 1_800_000_000_000 },
        });
        expect(selectMeRowHeadline(rateLimited, 'openai-codex', t)).toBeUndefined();

        const partial = makeSnapshot({ chatgpt: null });
        expect(selectMeRowHeadline(partial, 'openai-codex', t)).toBeUndefined();
    });
});

describe('AccountUsageScreen 页面渲染与交互', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;

    beforeEach(async () => {
        jest.clearAllMocks();
        mockFetch.mockReset();
        renderer = undefined;
        await i18n.changeLanguage('zh');
        await act(async () => {
            useAccountUsageStore.getState().clear();
            useAssistantStore.setState({
                serverUrl: 'https://agent.example.com',
                serverToken: 'test-token',
                connectionState: 'connected',
            });
        });
    });

    afterEach(async () => {
        if (renderer) {
            await act(async () => {
                renderer?.unmount();
            });
            renderer = undefined;
        }
    });

    const getTexts = () =>
        renderer!.root
            .findAllByType(Text)
            .map(node => node.props.children)
            .flat()
            .filter((item): item is string => typeof item === 'string');

    const makeHeader = () => {
        const { headerRight } = mockSetOptions.mock.lastCall![0] as { headerRight: () => React.ReactElement };
        return headerRight();
    };

    it('渲染双卡片与更新时间，不使用下拉刷新 RefreshControl，点击顶栏刷新触发 ?refresh=1', async () => {
        const snapshot = makeSnapshot();
        mockFetchResponse(snapshot);

        await act(async () => {
            renderer = ReactTestRenderer.create(<AccountUsageScreen />);
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });

        const texts = getTexts();
        expect(texts).toContain('ChatGPT 订阅');
        expect(texts).toContain('Pro Lite');
        expect(texts).toContain('7 天额度');
        expect(texts).toContain('剩余 63%');
        expect(texts).toContain('DeepSeek API');
        expect(texts).toContain('可用');
        expect(texts).toContain('¥29.73');
        expect(texts).toContain('充值 ¥29.73 · 赠送 ¥0.00');
        expect(texts.some(line => line.startsWith('上次更新 '))).toBe(true);

        expect(renderer!.root.findAllByType(RefreshControl)).toHaveLength(0);
        const scrollView = renderer!.root.findByType(ScrollView);
        expect(scrollView.props.refreshControl).toBeUndefined();

        let headerRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
        await act(async () => {
            headerRenderer = ReactTestRenderer.create(makeHeader());
        });
        const refreshButton = headerRenderer!.root.findByType(TouchableOpacity);
        expect(refreshButton.props.accessibilityLabel).toBe('刷新');

        mockFetch.mockClear();
        const refreshResponse = {
            ok: true, status: 200, redirected: false, json: async () => snapshot,
        } as Awaited<ReturnType<typeof fetch>>;
        let finishRefresh!: (value: Awaited<ReturnType<typeof fetch>>) => void;
        mockFetch.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve; }));
        await act(async () => {
            refreshButton.props.onPress();
        });
        await act(async () => {
            headerRenderer!.update(makeHeader());
        });
        expect(headerRenderer!.root.findAllByType(ActivityIndicator)).toHaveLength(1);
        expect(renderer!.root.findAllByType(ActivityIndicator)).toHaveLength(0);
        expect(getTexts()).toContain('¥29.73');
        expect(mockFetch).toHaveBeenCalledWith(
            'https://agent.example.com/api/account-usage?refresh=1',
            expect.objectContaining({ method: 'GET' }),
        );
        await act(async () => {
            finishRefresh(refreshResponse);
            headerRenderer?.unmount();
        });
    });

    it('未连接、加载中、保护熔断态与独立异常提示正确', async () => {
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'disconnected' });
            renderer = ReactTestRenderer.create(<AccountUsageScreen />);
        });
        expect(getTexts()).toContain('请先连接服务端后查看');
        expect(mockFetch).not.toHaveBeenCalled();

        let resolveFirst!: (value: Awaited<ReturnType<typeof fetch>>) => void;
        mockFetch.mockReturnValueOnce(new Promise(resolve => { resolveFirst = resolve; }));
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'connected' });
        });
        expect(renderer!.root.findAllByType(ActivityIndicator)).toHaveLength(1);
        expect(getTexts()).toContain('读取中…');
        let initialHeader!: ReactTestRenderer.ReactTestRenderer;
        await act(async () => { initialHeader = ReactTestRenderer.create(makeHeader()); });
        expect(initialHeader.root.findAllByType(ActivityIndicator)).toHaveLength(0);
        await act(async () => { initialHeader.unmount(); });

        await act(async () => {
            resolveFirst({
                ok: true,
                status: 200,
                redirected: false,
                json: async () => makeSnapshot({
                    chatgpt: {
                        status: 'rate_limited',
                        planType: 'prolite',
                        windows: [],
                        credits: null,
                        retryAfterAt: 1_800_000_000_000,
                    },
                    deepseek: {
                        status: 'unconfigured',
                        isAvailable: null,
                        balances: [],
                    },
                }),
            } as Awaited<ReturnType<typeof fetch>>);
        });
        await act(async () => {
            await new Promise(resolve => setTimeout(resolve, 0));
        });

        const stateTexts = getTexts();
        expect(stateTexts).toContain('已暂停');
        expect(stateTexts).toContain('查询受限，已暂停请求以保护账号，请稍后再试');
        expect(stateTexts).toContain('未配置 DeepSeek API 密钥');
    });
});
