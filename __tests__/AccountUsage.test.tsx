import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { Alert, ScrollView, Text, TextInput } from 'react-native';
import { fetch } from 'expo/fetch';
import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from '../src/i18n';
import {
    AccountUsageError,
    accountUsageService,
    formatPlanName,
} from '../src/services/AccountUsageService';
import { SettingsChoice, SettingsFieldInput, SettingsPrimaryButton, SettingsRow, SettingsSheet } from '../src/components/settings';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { AccountUsageGroups } from '../src/components/settings/AccountUsageGroups';
import type { AccountUsageSnapshot } from '../src/types/accountUsage';
import { AgentConfigScreen } from '../src/screens/AgentConfigScreen';
import * as agentRemoteSettings from '../src/services/agentRemoteSettings';
import { accountUsageIdentity, useAccountUsageStore } from '../src/store/useAccountUsageStore';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { cacheSessionToken, clearAllAuthSessions } from '../src/services/assistantAuthSession';
import { heartbeatDisplayCache } from '../src/services/agentSettingsDisplayCache';
import { displayCacheIdentity } from '../src/services/serverDisplayCache';
import { readOperationReports, resetOperationDiagnosticsState } from '../src/services/operationDiagnostics';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
const mockNavigation = { setOptions: jest.fn() };
jest.mock('@react-navigation/native', () => ({
    useNavigation: () => mockNavigation,
    useFocusEffect: (effect: React.EffectCallback) => jest.requireActual<typeof React>('react').useEffect(effect, [effect]),
}));

const mockFetch = jest.mocked(fetch);
const connection = { serverUrl: 'https://agent.example.com', keyFingerprint: 'SHA256:test-token' };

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
        clearAllAuthSessions();
        cacheSessionToken('https://agent.example.com', 'SHA256:test-token', 'test-token', Date.now() + 3600_000);
    });

    it('HTTP 200 仍记录各提供商的失败和恢复，屏蔽账号详情', async () => {
        await resetOperationDiagnosticsState();
        await AsyncStorage.clear();
        mockFetchResponse(makeSnapshot({
            chatgpt: { status: 'auth_expired', planType: 'prolite', windows: [], credits: null, errorCode: 'private-detail' },
        }));
        await accountUsageService.fetchUsage(connection);
        mockFetchResponse(makeSnapshot());
        await accountUsageService.fetchUsage(connection);
        const rows = await readOperationReports();
        expect(rows.map(line => JSON.parse(line))).toMatchObject([
            { outcome: 'recovered', chatgptStatus: 'ok', deepseekStatus: 'ok' },
            { outcome: 'provider_error', httpStatus: 200, chatgptStatus: 'auth_expired', deepseekStatus: 'ok' },
        ]);
        expect(rows.join('')).not.toMatch(/prolite|private-detail|agent.example.com|test-token|29\.73/);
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
                headers: { Authorization: 'Bearer test-token', 'X-Lvtian-Trace': expect.any(String) },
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
            mockFetch.mockReturnValueOnce(new Promise(() => undefined))
                .mockReturnValueOnce(new Promise(() => undefined));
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
        clearAllAuthSessions();
        cacheSessionToken('https://agent.example.com', 'SHA256:test-token', 'test-token', Date.now() + 3600_000);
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

    const render = async (props: Omit<React.ComponentProps<typeof AccountUsageGroups>, 'onCredentialsSaved'>, onSaved = jest.fn()) => {
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                    <AccountUsageGroups {...props} onCredentialsSaved={onSaved} />
                </SafeAreaInsetsContext.Provider>
            );
        });
        return renderer!.root
            .findAllByType(Text)
            .map(node => node.props.children)
            .flat()
            .filter((item): item is string => typeof item === 'string');
    };

    it('正常数据按分组展示额度与余额，不含说明文字', async () => {
        const texts = await render({ snapshot: makeSnapshot() });
        expect(texts).toContain('ChatGPT');
        expect(texts).toContain('ChatGPT 账号');
        expect(texts).toContain('已登录 · Pro Lite');
        expect(texts).toContain('7 天额度');
        expect(texts).toContain('剩余 63%');
        expect(texts).toContain('DeepSeek API');
        expect(texts).toContain('¥29.73');
        expect(texts.some(line => line.startsWith('上次更新'))).toBe(false);
        expect(texts.some(line => line.startsWith('充值'))).toBe(false);
    });

    it('已配置但授权被拒绝时，账号与额度都提示重新登录，点击账号进入授权', async () => {
        mockFetchResponse({ chatgptConfigured: true, deepseekConfigured: true });
        const texts = await render({
            snapshot: makeSnapshot({ chatgpt: { status: 'auth_expired', planType: 'prolite', windows: [], credits: null } }),
            connection,
        });
        expect(texts).toEqual(expect.arrayContaining(['授权已失效', '需重新登录', '¥29.73']));
        expect(texts).not.toContain('已登录 · Pro Lite');
        expect(texts).not.toContain('待刷新');
        await act(async () => {
            renderer!.root.findAllByType(SettingsRow).find(row => row.props.title === 'ChatGPT 账号')!.props.onPress();
        });
        expect(renderer!.root.findByType(SettingsPrimaryButton).props.label).toBe('重新登录 ChatGPT');
        expect(renderer!.root.findAllByType(Text).map(node => node.props.children))
            .toContain('请重新登录 ChatGPT，恢复聊天和额度查询。');
    });

    it('异常状态只显示短标签', async () => {
        const texts = await render({
            snapshot: makeSnapshot({
                chatgpt: { status: 'rate_limited', planType: 'prolite', windows: [], credits: null },
                deepseek: { status: 'ok', isAvailable: false, balances: [] },
            }),
        });
        expect(texts).toContain('已暂停');
        expect(texts).toContain('余额不足');
    });

    it('密钥无效仍保留业务提示', async () => {
        const texts = await render({ snapshot: makeSnapshot({ deepseek: { status: 'auth_invalid', isAvailable: null, balances: [] } }) });
        expect(texts).toContain('密钥无效');
    });

    it('英文下额度窗口有译文', async () => {
        await i18n.changeLanguage('en');
        const texts = await render({ snapshot: makeSnapshot() });
        expect(texts).toContain('7 days quota');
    });

    it('余额未加载时可以填写密钥，居中表单验证保存后清除输入', async () => {
        const onSaved = jest.fn();
        mockFetchResponse({ chatgptConfigured: false, deepseekConfigured: false });
        const texts = await render({ snapshot: null, connection }, onSaved);
        expect(texts).not.toContain('正在读取订阅与余额…');
        expect(texts).toContain('未登录');
        expect(texts).toContain('未配置');
        await act(async () => {
            renderer!.root.findAllByType(SettingsRow).find(row => row.props.title === 'API Key')!.props.onPress();
        });
        const modal = renderer!.root.findByType(SettingsSheet);
        expect(modal.props.title).toBe('填写 DeepSeek API Key');
        expect(modal.props.placement ?? 'center').toBe('center');
        const input = renderer!.root.findByType(SettingsFieldInput);
        expect(input.props.secure).toBe(true);
        expect(input.props.allowReveal).toBe(false);
        await act(async () => { input.props.onChangeText('fixture-key'); });
        mockFetchResponse({ result: 'saved' });
        await act(async () => { renderer!.root.findByType(SettingsPrimaryButton).props.onPress(); });
        expect(mockFetch).toHaveBeenLastCalledWith(
            'https://agent.example.com/api/model-credentials/deepseek',
            expect.objectContaining({ method: 'POST', body: JSON.stringify({ apiKey: 'fixture-key' }) }),
        );
        expect(renderer!.root.findAllByType(SettingsFieldInput)).toHaveLength(0);
        expect(onSaved).toHaveBeenCalledTimes(1);
    });
});

describe('AI 智能体页离线快照', () => {
    const usage = useAccountUsageStore.getState();
    const initialConnection = useAssistantStore.getInitialState();
    const accountUsageRequests = () => mockFetch.mock.calls.filter(([url]) => String(url).includes('/api/account-usage'));
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;

    beforeEach(async () => {
        mockNavigation.setOptions.mockClear();
        usage.invalidate();
        await usage.loadCached(accountUsageIdentity(connection));
        usage.clear();
        mockFetch.mockReset();
        jest.spyOn(agentRemoteSettings, 'fetchPermissionMode').mockResolvedValue(null);
        jest.spyOn(agentRemoteSettings, 'fetchModelSelection').mockResolvedValue(null);
        clearAllAuthSessions();
        cacheSessionToken('https://agent.example.com', 'SHA256:test-token', 'test-token', Date.now() + 3600_000);
        await i18n.changeLanguage('zh');
    });

    afterEach(async () => {
        await act(async () => { renderer?.unmount(); });
        renderer = undefined;
        usage.clear();
        useAssistantStore.setState({
            serverUrl: initialConnection.serverUrl,
            deviceKeyFingerprint: initialConnection.deviceKeyFingerprint,
            connectionState: initialConnection.connectionState,
        });
        jest.restoreAllMocks();
    });

    const mountSettings = async (fingerprint: string, online = true) => {
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: fingerprint,
            connectionState: online ? 'connected' : 'disconnected' });
        await act(async () => {
            renderer = ReactTestRenderer.create(<SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                <AgentConfigScreen />
            </SafeAreaInsetsContext.Provider>);
        });
    };
    const heartbeatRow = () => renderer!.root.findAllByType(SettingsRow).find(item => item.props.title === '心跳间隔（分钟）')!;
    const pull = () => act(async () => { renderer!.root.findByType(ScrollView).props.refreshControl.props.onRefresh(); });
    const headerIndicator = () => mockNavigation.setOptions.mock.lastCall?.[0].headerTitle?.({ children: 'AI 智能体' }).props.children[1];

    it('心跳先显示本机值，联网确认后立即更新，不等订阅与余额', async () => {
        const fingerprint = 'fast-heartbeat';
        const identity = displayCacheIdentity(connection.serverUrl, fingerprint);
        await AsyncStorage.setItem('lvtian-agent-heartbeat-display-v1', JSON.stringify({ identity, value: 15 }));
        const heartbeat = Promise.withResolvers<number>();
        const balance = Promise.withResolvers<AccountUsageSnapshot>();
        jest.spyOn(agentRemoteSettings, 'heartbeatMinutes').mockReturnValue(heartbeat.promise);
        jest.spyOn(accountUsageService, 'fetchUsage').mockReturnValue(balance.promise);
        await mountSettings(fingerprint);
        expect(heartbeatRow().props.value).toBe('15');
        await act(async () => { heartbeat.resolve(45); });
        expect(heartbeatRow().props.value).toBe('45');
        expect(heartbeatDisplayCache.peek(identity)).toBe(45);
        expect(renderer!.root.findAllByType(Text).map(n => n.props.children)).not.toContain('正在读取订阅与余额…');
        await act(async () => { balance.resolve(makeSnapshot()); });
        expect(heartbeatRow().props.value).toBe('45');
    });

    it('下拉刷新所有设置并合并在途请求，余额失败只在标题旁重试', async () => {
        jest.mocked(agentRemoteSettings.fetchPermissionMode).mockResolvedValue('workspace-write');
        jest.mocked(agentRemoteSettings.fetchModelSelection).mockResolvedValue({ provider: 'custom', model: 'model' });
        const heartbeat = jest.spyOn(agentRemoteSettings, 'heartbeatMinutes').mockResolvedValue(12);
        const balance = jest.spyOn(accountUsageService, 'fetchUsage').mockResolvedValue(makeSnapshot());
        await mountSettings('pull-settings');
        expect(mockNavigation.setOptions.mock.calls.some(([options]) => 'headerRight' in options)).toBe(false);
        const deferred = Promise.withResolvers<AccountUsageSnapshot>();
        balance.mockReturnValueOnce(deferred.promise);
        await pull();
        await pull();
        expect(heartbeat).toHaveBeenCalledTimes(2);
        expect(agentRemoteSettings.fetchPermissionMode).toHaveBeenCalledTimes(2);
        expect(agentRemoteSettings.fetchModelSelection).toHaveBeenCalledTimes(2);
        expect(balance).toHaveBeenCalledTimes(2);
        expect(balance.mock.lastCall?.[1]?.forceRefresh).toBe(true);
        expect(headerIndicator().props.label).toBe('读取中…');
        await act(async () => { deferred.reject(new Error('offline')); });
        const labels = renderer!.root.findAllByType(Text).flatMap(n => n.props.children);
        expect(labels).toContain('¥29.73');
        expect(labels).not.toContain('订阅与余额读取失败');
        expect(labels).not.toContain('重试');
        expect(headerIndicator().props.accessibilityLabel).toBe('刷新失败');
        await act(async () => { headerIndicator().props.onPress(); });
        expect(balance).toHaveBeenCalledTimes(3);
        expect(headerIndicator()).toBeUndefined();
    });

    it('离线重开可直接显示零值，换设备或服务地址不能串用旧缓存', async () => {
        const identity = displayCacheIdentity(connection.serverUrl, 'offline-heartbeat');
        await AsyncStorage.setItem('lvtian-agent-heartbeat-display-v1', JSON.stringify({ identity, value: 0 }));
        const read = jest.spyOn(agentRemoteSettings, 'heartbeatMinutes');
        await mountSettings('offline-heartbeat', false);
        expect(heartbeatRow().props.value).toBe('0');
        expect(heartbeatRow().props.onPress).toBeUndefined();
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'new-device' }); });
        expect(heartbeatRow().props.value).toBeUndefined();
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'offline-heartbeat', serverUrl: 'https://other.example.com' }); });
        expect(heartbeatRow().props.value).toBeUndefined();
        expect(read).not.toHaveBeenCalled();
    });

    it('尚无任何设置时读取失败可在页面重试，成功后显示心跳间隔', async () => {
        const read = jest.spyOn(agentRemoteSettings, 'heartbeatMinutes').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(20);
        jest.spyOn(accountUsageService, 'fetchUsage').mockRejectedValueOnce(new Error('offline')).mockResolvedValue(makeSnapshot());
        await mountSettings('empty-settings');
        expect(renderer!.root.findAllByType(Text).map(n => n.props.children)).toContain('加载失败');
        const button = renderer!.root.findAllByProps({ accessibilityLabel: '重试' }).find(node => node.props.onPress);
        await act(async () => { button!.props.onPress(); });
        expect(read).toHaveBeenCalledTimes(2);
        expect(heartbeatRow().props.value).toBe('20');
    });

    it('旧设备迟到的心跳结果不能覆盖新设备的数值或缓存', async () => {
        const old = Promise.withResolvers<number>();
        jest.spyOn(agentRemoteSettings, 'heartbeatMinutes').mockReturnValueOnce(old.promise).mockResolvedValue(10);
        jest.spyOn(accountUsageService, 'fetchUsage').mockResolvedValue(makeSnapshot());
        await mountSettings('old-heartbeat');
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'new-heartbeat' }); });
        await act(async () => { old.resolve(99); });
        expect(heartbeatRow().props.value).toBe('10');
        expect(heartbeatDisplayCache.peek(displayCacheIdentity(connection.serverUrl, 'new-heartbeat'))).toBe(10);
    });

    it('连接断开、离线重新进入以及恢复连接时保留可用结果', async () => {
        let response = makeSnapshot();
        mockFetch.mockImplementation(async url => ({
            ok: true,
            status: 200,
            json: async () => String(url).includes('/api/account-usage')
                ? response
                : { chatgptConfigured: true, deepseekConfigured: true },
        } as Awaited<ReturnType<typeof fetch>>));
        const mount = async () => {
            await act(async () => {
                renderer = ReactTestRenderer.create(
                    <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                        <AgentConfigScreen />
                    </SafeAreaInsetsContext.Provider>,
                );
            });
        };
        const texts = () => renderer!.root.findAllByType(Text).flatMap(node => node.props.children);

        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: connection.keyFingerprint, connectionState: 'connected' });
        await mount();
        expect(texts()).toEqual(expect.arrayContaining(['剩余 63%', '¥29.73']));
        expect(accountUsageRequests()).toHaveLength(1);

        await act(async () => { useAssistantStore.setState({ connectionState: 'disconnected' }); });
        expect(texts()).toEqual(expect.arrayContaining(['剩余 63%', '¥29.73']));

        await act(async () => { renderer!.unmount(); });
        usage.clear(); // 模拟 App 重启后内存快照丢失。
        await mount();
        expect(texts()).toEqual(expect.arrayContaining(['剩余 63%', '¥29.73']));
        expect(accountUsageRequests()).toHaveLength(1);

        response = makeSnapshot({ deepseek: { status: 'ok', isAvailable: true, balances: [
            { currency: 'CNY', totalBalance: '12.34', grantedBalance: '0.00', toppedUpBalance: '12.34' },
        ] } });
        await act(async () => { useAssistantStore.setState({ connectionState: 'connected' }); });
        expect(texts()).toContain('¥12.34');
        expect(texts()).not.toContain('待刷新');
        expect(accountUsageRequests()).toHaveLength(2);
    });

    it('心跳读服务端分钟数，拒绝非法输入，允许保存 0', async () => {
        const stale = Promise.withResolvers<number>();
        const remote = jest.spyOn(agentRemoteSettings, 'heartbeatMinutes').mockResolvedValueOnce(30)
            .mockReturnValueOnce(stale.promise).mockResolvedValueOnce(0);
        mockFetchResponse(makeSnapshot());
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: connection.keyFingerprint, connectionState: 'connected' });
        await act(async () => {
            renderer = ReactTestRenderer.create(<SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                <AgentConfigScreen />
            </SafeAreaInsetsContext.Provider>);
        });
        const row = () => renderer!.root.findAllByType(SettingsRow).find(item => item.props.title === '心跳间隔（分钟）')!;
        expect(row().props.value).toBe('30');
        await pull();
        await act(async () => row().props.onPress());
        const save = () => renderer!.root.findAllByType(SettingsPrimaryButton).find(item => item.props.label === '保存')!;
        const edit = (value: string) => act(async () => renderer!.root.findByType(SettingsFieldInput).props.onChangeText(value));
        await edit('-1');
        expect(save().props.disabled).toBe(true);
        await edit('0');
        await act(async () => save().props.onPress());
        expect(remote).toHaveBeenLastCalledWith(connection.serverUrl, connection.keyFingerprint, 0);
        expect(row().props.value).toBe('0');
        await act(async () => { stale.resolve(30); });
        expect(row().props.value).toBe('0');
        expect(heartbeatDisplayCache.peek(accountUsageIdentity(connection))).toBe(0);
        await act(async () => { renderer!.unmount(); });
        await mountSettings(connection.keyFingerprint, false);
        expect(heartbeatRow().props.value).toBe('0');
        expect(remote).toHaveBeenCalledTimes(3);
    });

    it('模型列表居中显示，点选一次即切换，成功后只给轻提示', async () => {
        const current = { provider: 'custom', model: 'one', name: 'One' };
        const next = { provider: 'custom', model: 'two', name: 'Two' };
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
        const update = jest.spyOn(agentRemoteSettings, 'updateModelSelection').mockResolvedValue({ success: true });
        jest.mocked(agentRemoteSettings.fetchModelSelection).mockResolvedValue({
            provider: current.provider, model: current.model, options: [current, next],
        });
        mockFetchResponse(makeSnapshot());
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: 'SHA256:one-tap', connectionState: 'connected' });
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                    <AgentConfigScreen />
                </SafeAreaInsetsContext.Provider>,
            );
        });
        const row = () => renderer!.root.findAllByType(SettingsRow).find(node => node.props.title === '模型')!;
        await act(async () => { row().props.onPress(); });
        const sheet = renderer!.root.findAllByType(SettingsSheet).find(node => node.props.title === '模型')!;
        expect(sheet.props.placement ?? 'center').toBe('center');
        expect(sheet.findAllByType(TextInput)).toHaveLength(0);
        const choices = sheet.findAllByType(SettingsChoice);
        expect(choices[0].props).toMatchObject({ indicator: 'check', selected: true });
        await act(async () => { choices[1].props.onPress(); });
        expect(update).toHaveBeenCalledTimes(1);
        expect(update).toHaveBeenCalledWith(connection.serverUrl, 'SHA256:one-tap', 'custom', 'two');
        expect(sheet.props.visible).toBe(false);
        expect(row().props.value).toBe('Two');
        expect(alert).not.toHaveBeenCalled();
        expect(renderer!.root.findAllByType(Text).flatMap(node => node.props.children)).toContain('已切换模型');
    });

    it('按当前模型显示推理强度，更新后用服务端确认值，不支持的模型隐藏设置', async () => {
        const first = { provider: 'custom', model: 'first' };
        const second = { provider: 'custom', model: 'second' };
        const options = [first, second];
        const reasoning = { selected: null, options: [{ id: 'deep', name: 'Deep' }] };
        const read = jest.mocked(agentRemoteSettings.fetchModelSelection);
        read.mockResolvedValue({ ...first, options, reasoning });
        const update = jest.spyOn(agentRemoteSettings, 'updateModelSelection')
            .mockResolvedValueOnce({ success: true, reasoning: { ...reasoning, selected: 'deep' } })
            .mockResolvedValueOnce({ success: true })
            .mockResolvedValueOnce({ success: true, reasoning: { ...reasoning, selected: 'deep' } });
        mockFetchResponse(makeSnapshot());
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: 'SHA256:efforts', connectionState: 'connected' });
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                    <AgentConfigScreen />
                </SafeAreaInsetsContext.Provider>,
            );
        });
        const row = (title: string) => renderer!.root.findAllByType(SettingsRow).find(n => n.props.title === title);
        const open = async (title: string) => {
            await act(async () => { row(title)!.props.onPress(); });
            return renderer!.root.findAllByType(SettingsSheet).find(n => n.props.title === title)!;
        };
        expect(row('推理强度')?.props.value).toBe('默认');
        const sheet = await open('推理强度');
        const choices = sheet.findAllByType(SettingsChoice);
        expect(choices.map(n => [n.props.title, n.props.selected])).toEqual([['默认', true], ['Deep', false]]);
        await act(async () => { choices[1].props.onPress(); });
        expect(update).toHaveBeenCalledWith(connection.serverUrl, 'SHA256:efforts', 'custom', 'first', 'deep');
        expect(row('推理强度')?.props.value).toBe('Deep');
        expect(sheet.props.visible).toBe(false);
        expect(renderer!.root.findAllByType(Text).flatMap(n => n.props.children)).toContain('已切换推理强度');
        const models = await open('模型');
        await act(async () => { models.findAllByType(SettingsChoice)[1].props.onPress(); });
        expect(row('推理强度')).toBeUndefined();
        read.mockResolvedValue({ ...second, options });
        const again = await open('模型');
        await act(async () => { again.findAllByType(SettingsChoice)[0].props.onPress(); });
        expect(row('推理强度')?.props.value).toBe('Deep');
    });

    it('按提供商显示原生模型名，重试保留失败组，成功返回空列表时清除缓存', async () => {
        const route = { provider: 'openai-codex', model: 'new-id' };
        const other = { provider: 'custom', providerName: 'Other', model: 'new-id', name: 'Other Model' };
        const selected = { ...route, name: 'Native Name' };
        mockFetchResponse(makeSnapshot());
        const read = jest.mocked(agentRemoteSettings.fetchModelSelection);
        read.mockResolvedValueOnce({ ...route, options: [selected, other] })
            .mockResolvedValueOnce({ ...route, options: [other], failedProviders: [route.provider] })
            .mockResolvedValueOnce(null)
            .mockResolvedValueOnce({ ...route, options: [] });
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: 'SHA256:catalog-test', connectionState: 'connected' });
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                    <AgentConfigScreen />
                </SafeAreaInsetsContext.Provider>,
            );
        });
        const row = () => renderer!.root.findAllByType(SettingsRow).find(node => node.props.title === '模型')!;
        const open = () => act(async () => { row().props.onPress(); });
        const sheet = () => renderer!.root.findAllByType(SettingsSheet).find(node => node.props.title === '模型')!;
        const choices = () => sheet().findAllByType(SettingsChoice).map(node => [node.props.title, node.props.selected]);
        expect(row().props.value).toBe('Native Name');
        await open();
        expect(sheet().findAllByType(Text).flatMap(node => node.props.children)).toEqual(
            expect.arrayContaining(['ChatGPT', 'Other']),
        );
        expect(choices()).toEqual([['Other Model', false], ['Native Name', true]]);
        await open();
        expect(choices()).toHaveLength(2);
        const texts = () => sheet().findAllByType(Text).flatMap(node => node.props.children);
        expect(texts()).toContain('读取失败，点按重试');
        await open();
        expect(choices()).toEqual([]);
        expect(texts()).toContain('暂无可选模型，点按重试');
        expect(read).toHaveBeenCalledTimes(4);
    });

    it('离线重开显示上次确认的执行权限与模型，重连后更新', async () => {
        const settingsConnection = { serverUrl: connection.serverUrl, keyFingerprint: 'SHA256:settings-cache-test' };
        const identity = displayCacheIdentity(settingsConnection.serverUrl, settingsConnection.keyFingerprint);
        await AsyncStorage.setItem('lvtian-agent-permission-display-v1', JSON.stringify({
            identity, value: 'danger-full-access',
        }));
        await AsyncStorage.setItem('lvtian-agent-model-display-v1', JSON.stringify({
            identity, value: { provider: 'openai-codex', model: 'gpt-6.2-sol' },
        }));
        mockFetchResponse(makeSnapshot());
        jest.mocked(agentRemoteSettings.fetchPermissionMode).mockResolvedValue('workspace-write');
        jest.mocked(agentRemoteSettings.fetchModelSelection).mockResolvedValue({
            provider: 'deepseek-official', model: 'deepseek-flash', options: [],
        });
        useAssistantStore.setState({ serverUrl: settingsConnection.serverUrl, deviceKeyFingerprint: settingsConnection.keyFingerprint, connectionState: 'disconnected' });
        await act(async () => {
            renderer = ReactTestRenderer.create(
                <SafeAreaInsetsContext.Provider value={{ top: 0, right: 0, bottom: 0, left: 0 }}>
                    <AgentConfigScreen />
                </SafeAreaInsetsContext.Provider>,
            );
        });
        const values = () => renderer!.root.findAllByType(SettingsRow).slice(0, 2).map(row => row.props.value);
        expect(values()).toEqual(['完全权限模式', 'GPT-6.2-Sol']);
        expect(agentRemoteSettings.fetchPermissionMode).not.toHaveBeenCalled();

        await act(async () => { useAssistantStore.setState({ connectionState: 'connected' }); });
        expect(values()).toEqual(['安全工作区模式', 'DeepSeek V4.1-Flash']);

        await act(async () => {
            useAssistantStore.setState({ deviceKeyFingerprint: 'SHA256:different-settings-identity', connectionState: 'disconnected' });
        });
        expect(values()).toEqual([undefined, '—']);
    });

    it('单家服务读取失败时保留该家的缓存，并刷新另一家的数据', async () => {
        const snapshot = makeSnapshot();
        mockFetchResponse(snapshot);
        await usage.refresh(connection);
        usage.clear();

        const updated = makeSnapshot({
            chatgpt: { status: 'error', planType: 'prolite', windows: [], credits: null },
            deepseek: { status: 'ok', isAvailable: false, balances: [] },
        });
        mockFetchResponse(updated);
        await usage.refresh(connection);
        expect(useAccountUsageStore.getState()).toMatchObject({
            snapshot: { chatgpt: snapshot.chatgpt, deepseek: updated.deepseek },
            errorCode: 'request_failed',
        });

        mockFetch.mockRejectedValueOnce(new Error('offline'));
        await usage.refresh(connection);
        expect(useAccountUsageStore.getState().snapshot).toMatchObject({
            chatgpt: snapshot.chatgpt, deepseek: updated.deepseek,
        });
    });

    it('磁盘快照按连接身份隔离，更新模型凭据后清除旧快照', async () => {
        const snapshot = makeSnapshot();
        mockFetchResponse({ ...snapshot, keyFingerprint: connection.keyFingerprint, chatgpt: {
            ...snapshot.chatgpt, accessToken: 'fixture-access',
        } });
        await usage.refresh(connection);
        usage.clear();

        await usage.loadCached(accountUsageIdentity({ ...connection, keyFingerprint: 'SHA256:second-test-token' }));
        expect(useAccountUsageStore.getState().snapshot).toBeNull();
        await usage.loadCached(accountUsageIdentity(connection));
        expect(useAccountUsageStore.getState().snapshot).toEqual(snapshot);
        const cached = jest.mocked(AsyncStorage.setItem).mock.calls.filter(([key]) => key.includes('account-usage')).at(-1);
        expect(cached?.[1]).not.toContain(connection.keyFingerprint);
        expect(cached?.[1]).not.toContain('fixture-access');

        usage.invalidate();
        await usage.loadCached(accountUsageIdentity(connection));
        expect(useAccountUsageStore.getState().snapshot).toBeNull();
    });
});
