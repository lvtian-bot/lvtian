import AsyncStorage from '@react-native-async-storage/async-storage';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { GestureDetector, type PanGesture } from 'react-native-gesture-handler';
import { createGestureController } from 'react-native-gesture-handler/jest-utils';
import React from 'react';
import { EnrichedMarkdownText } from 'react-native-enriched-markdown';
import { Alert, AppState, FlatList, StyleSheet, Text, View } from 'react-native';
import Renderer, { act } from 'react-test-renderer';
import type { SubagentSummary } from '../shared/subagentProtocol';
import { SubagentsScreen } from '../src/screens/SubagentsScreen';
import { cacheSubagents, getSubagent, listSubagents, readCachedSubagents, refreshSubagent, stopSubagent } from '../src/services/SubagentService';
import { useAssistantStore } from '../src/store/useAssistantStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../src/services/SubagentService', () => ({
    ...jest.requireActual('../src/services/SubagentService'), getSubagent: jest.fn(), listSubagents: jest.fn(), refreshSubagent: jest.fn(), stopSubagent: jest.fn(),
}));
jest.mock('react-i18next', () => {
    const i18n = require('i18next').createInstance();
    i18n.init({ lng: 'zh-CN', fallbackLng: 'zh', initImmediate: false,
        resources: { zh: { translation: require('../src/locales/zh.json') } } });
    return { useTranslation: () => ({ t: i18n.t.bind(i18n), i18n }) };
});

const connection = { serverUrl: 'http://server-a', keyFingerprint: 'device-a' };
const cached: SubagentSummary = { id: 'a', title: '上次执行', status: 'running', updatedAt: 100 };
const fresh: SubagentSummary = { ...cached, title: '本次执行', status: 'completed' };
const storageKey = 'subagent-list-v1';
const list = jest.mocked(listSubagents);
function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

describe('子智能体列表的本机快照', () => {
    let renderer: Renderer.ReactTestRenderer | undefined;
    const texts = () => renderer!.root.findAllByType(Text).map(node => node.props.children);
    const press = async (label: string) => {
        const button = renderer!.root.findAllByProps({ accessibilityLabel: label }).find(node => typeof node.props.onPress === 'function');
        expect(button).toBeDefined();
        await act(async () => { button!.props.onPress(); });
    };
    async function mount() {
        await act(async () => { renderer = Renderer.create(<SafeAreaProvider initialMetrics={{
            frame: { x: 0, y: 0, width: 360, height: 800 }, insets: { top: 0, left: 0, bottom: 0, right: 0 },
        }}><SubagentsScreen /></SafeAreaProvider>); });
    }
    async function unmount() {
        await act(async () => { renderer?.unmount(); });
        renderer = undefined;
    }

    beforeEach(async () => {
        await AsyncStorage.clear();
        jest.clearAllMocks();
        list.mockReset();
        useAssistantStore.setState({ serverUrl: connection.serverUrl, deviceKeyFingerprint: connection.keyFingerprint,
            credentialsStatus: 'ready', connectionState: 'connected' });
    });
    afterEach(async () => { await unmount(); jest.useRealTimers(); jest.restoreAllMocks(); });

    it('无快照时延迟显示进度，成功返回空列表才显示空状态，并保存已确认的空快照', async () => {
        const response = deferred<SubagentSummary[]>();
        list.mockReturnValueOnce(response.promise);
        await mount();
        expect(texts()).not.toContain('正在加载');
        expect(texts()).not.toContain('还没有子智能体记录');
        await act(async () => { response.resolve([]); });
        expect(texts()).not.toContain('正在加载');
        expect(texts()).toContain('还没有子智能体记录');
        expect(await readCachedSubagents(connection)).toEqual([]);
    });

    it('先显示磁盘摘要，刷新失败保留旧列表和磁盘；重试成功后更新、重进可快显', async () => {
        await cacheSubagents(connection, [cached]);
        const first = deferred<SubagentSummary[]>();
        list.mockReturnValueOnce(first.promise).mockResolvedValueOnce([fresh]);
        await mount();
        expect(list).toHaveBeenCalledTimes(1);
        expect(texts()).toContain(cached.title);
        expect(texts()).not.toContain('正在加载');
        await act(async () => { first.reject(new Error('offline')); });
        expect(texts()).toContain(cached.title);
        expect(await readCachedSubagents(connection)).toEqual([cached]);
        await press('刷新失败');
        expect(texts()).toContain(fresh.title);
        expect(texts()).not.toContain('重试');
        await unmount();
        list.mockReturnValueOnce(deferred<SubagentSummary[]>().promise);
        await mount();
        expect(texts()).toContain(fresh.title);
        expect(list).toHaveBeenCalledTimes(3);
    });

    it('设备或服务器切换时不显示旧身份数据，也不落盘已作废的响应', async () => {
        await cacheSubagents(connection, [cached]);
        const a = deferred<SubagentSummary[]>();
        const b = deferred<SubagentSummary[]>();
        const c = deferred<SubagentSummary[]>();
        list.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise).mockReturnValueOnce(c.promise);
        await mount();
        expect(texts()).toContain(cached.title);
        const firstSignal = list.mock.calls[0][1];
        await act(async () => { useAssistantStore.setState({ deviceKeyFingerprint: 'device-b' }); });
        expect(firstSignal.aborted).toBe(true);
        expect(texts()).not.toContain(cached.title);
        expect(texts()).not.toContain('正在加载');
        await act(async () => { a.resolve([fresh]); });
        expect(texts()).not.toContain(fresh.title);
        expect(await readCachedSubagents(connection)).toEqual([cached]);
        await act(async () => { b.resolve([]); });
        expect(await readCachedSubagents(connection)).toBeUndefined();
        await act(async () => { useAssistantStore.setState({ serverUrl: 'http://server-b' }); });
        expect(texts()).not.toContain('还没有子智能体记录');
        expect(texts()).not.toContain('正在加载');
        await act(async () => { c.resolve([cached]); });
        expect(await readCachedSubagents({ serverUrl: 'http://server-b', keyFingerprint: 'device-b' })).toEqual([cached]);
    });

    it('身份切换时丢弃迟到的磁盘快照，也不为旧身份发起查询', async () => {
        await cacheSubagents(connection, [cached]);
        const raw = await AsyncStorage.getItem(storageKey);
        const disk = deferred<string | null>();
        jest.mocked(AsyncStorage.getItem).mockReturnValueOnce(disk.promise);
        list.mockResolvedValueOnce([fresh]);
        await mount();
        expect(list).not.toHaveBeenCalled();
        await act(async () => { useAssistantStore.setState({ serverUrl: 'http://server-b' }); });
        expect(texts()).toContain(fresh.title);
        await act(async () => { disk.resolve(raw); });
        expect(texts()).not.toContain(cached.title);
        expect(list).toHaveBeenCalledTimes(1);
    });

    it('仅保存列表协议字段，打开详情不保存执行正文', async () => {
        const overfull = { ...fresh, activity: [{ seq: 1, type: 'reply' as const, text: '详情正文' }] };
        list.mockResolvedValueOnce([overfull]);
        jest.mocked(refreshSubagent).mockResolvedValueOnce({ agent: fresh, activity: overfull.activity });
        await mount();
        await press(fresh.title!);
        expect(texts()).toContain('详情正文');
        await readCachedSubagents(connection);
        const raw = await AsyncStorage.getItem(storageKey);
        expect(JSON.parse(raw!).agents).toEqual([fresh]);
        expect(jest.mocked(AsyncStorage.setItem).mock.calls.filter(([key]) => key === storageKey)).toHaveLength(1);
    });

    it('读取失败后停止定时请求，手动重试成功后恢复进度查询', async () => {
        jest.useFakeTimers();
        list.mockRejectedValueOnce(new Error('network')).mockResolvedValue([fresh]);
        await mount();
        await act(async () => { jest.advanceTimersByTime(60000); });
        expect(list).toHaveBeenCalledTimes(1);
        expect(texts()).toContain('加载失败');
        await press('重试');
        expect(list).toHaveBeenCalledTimes(2);
        await act(async () => { jest.advanceTimersByTime(10000); });
        expect(list).toHaveBeenCalledTimes(3);
    });

    it('保留定时、回前台及重连刷新', async () => {
        jest.useFakeTimers();
        const listeners = jest.spyOn(AppState, 'addEventListener');
        list.mockResolvedValue([fresh]);
        await mount();
        expect(list).toHaveBeenCalledTimes(1);
        await act(async () => { jest.advanceTimersByTime(10000); });
        expect(list).toHaveBeenCalledTimes(2);
        await act(async () => { listeners.mock.calls[0][1]('active'); });
        expect(list).toHaveBeenCalledTimes(2);
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'disconnected' });
            useAssistantStore.setState({ connectionState: 'connected' });
        });
        expect(list).toHaveBeenCalledTimes(3);
    });

    it('仅运行中详情显示停止按钮，确认后加快轮询直到结束，失败支持重试', async () => {
        jest.useFakeTimers();
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        const stop = jest.mocked(stopSubagent);
        const refresh = jest.mocked(refreshSubagent);
        const runningAgent: SubagentSummary = { id: 'run-1', title: '并行任务', status: 'running', updatedAt: 100 };
        const stoppedAgent: SubagentSummary = { ...runningAgent, status: 'interrupted', updatedAt: 200 };

        // 非运行中状态不显示停止按钮
        list.mockResolvedValueOnce([fresh]);
        refresh.mockResolvedValueOnce({ agent: fresh, activity: [] });
        await mount();
        await press(fresh.title!);
        expect(texts()).not.toContain('停止');
        await unmount();

        // 运行中状态：取消弹窗不调用停止
        list.mockResolvedValueOnce([runningAgent]);
        refresh.mockResolvedValueOnce({ agent: runningAgent, activity: [] });
        await mount();
        await press(runningAgent.title!);
        expect(texts()).toContain('停止');
        const stopButton = renderer!.root.findAllByProps({ accessibilityLabel: '停止' })
            .find(node => typeof node.props.onPress === 'function')!;
        expect(StyleSheet.flatten(stopButton.props.style).minHeight).toBe(48);
        const pill = stopButton.findAllByType(View).find(node => StyleSheet.flatten(node.props.style)?.backgroundColor);
        expect(StyleSheet.flatten(pill!.props.style).minHeight).toBe(36);
        await press('停止');
        expect(alert).toHaveBeenCalledTimes(1);
        const buttons = alert.mock.calls[0][2]!;
        await act(async () => { buttons[0].onPress?.(); });
        expect(stop).not.toHaveBeenCalled();

        // 失败显示提示并支持直接重试
        stop.mockRejectedValueOnce(new Error('offline'));
        await act(async () => { buttons[1].onPress?.(); });
        expect(stop).toHaveBeenCalledTimes(1);
        expect(texts()).toContain('未能停止，请重试');
        expect(texts()).toContain('重试');

        // 重试成功：进入「正在停止…」并按 1 秒轮询直到状态离开 running
        const stopDeferred = deferred<{ accepted: true }>();
        stop.mockReturnValueOnce(stopDeferred.promise);
        await press('重试');
        expect(texts()).toContain('正在停止…');
        refresh.mockResolvedValueOnce({ agent: runningAgent, activity: [] })
            .mockResolvedValueOnce({ agent: stoppedAgent, activity: [] });
        await act(async () => { stopDeferred.resolve({ accepted: true }); });
        expect(refresh).toHaveBeenCalledTimes(3);
        await act(async () => { jest.advanceTimersByTime(1000); });
        expect(refresh).toHaveBeenCalledTimes(4);
        expect(texts()).toContain('已中断');
        expect(texts()).not.toContain('停止');
        expect(texts()).not.toContain('正在停止…');
        // 状态离开 running 后恢复 5 秒轮询
        await act(async () => { jest.advanceTimersByTime(1000); });
        expect(refresh).toHaveBeenCalledTimes(4);
    });

    it('子智能体详情穿插回复和工具，按组展开并在原位显示结果', async () => {
        list.mockResolvedValueOnce([fresh]);
        jest.mocked(refreshSubagent).mockResolvedValueOnce({
            agent: fresh,
            activity: [
                { seq: 1, type: 'request', text: '核对资料' },
                { seq: 2, type: 'reply', text: '我先检查目录。' },
                { seq: 3, type: 'tool', text: 'read', callId: 'a', input: JSON.stringify({ path: 'notes.md' }) },
                { seq: 4, type: 'tool', text: 'grep', callId: 'b' },
                { seq: 7, type: 'reply', text: '**核对完成**' },
                { seq: 8, type: 'request', text: '再核对一次' },
                { seq: 9, type: 'tool', text: 'bash' },
            ], toolResults: [
                { seq: 5, callId: 'b', failed: true, output: '找不到文件' },
                { seq: 6, callId: 'a', failed: false, output: '原始内容' },
            ],
        });
        await mount();
        await press(fresh.title!);
        const detail = renderer!.root.findAllByType(FlatList).at(-1)!;
        expect(detail.props.inverted).toBe(true);
        expect(detail.props.data.map((row: { seq: number }) => row.seq)).toEqual([9, 8, 7, 3, 2, 1]);
        expect(detail.findByType(EnrichedMarkdownText).props.markdown).toBe('**核对完成**');
        expect(texts()).toEqual(expect.arrayContaining(['核对资料', '我先检查目录。', '再核对一次', 'bash']));
        expect(texts()).not.toContain('委派内容');
        const scroll = jest.spyOn(detail.instance, 'scrollToOffset').mockImplementation(() => {});
        await act(async () => {
            detail.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
            detail.props.onContentSizeChange(360, 900);
        });
        expect(scroll).not.toHaveBeenCalled();
        await press('2 次工具调用 · read、grep · 含失败');
        await act(async () => { detail.props.onContentSizeChange(360, 1000); });
        expect(scroll).toHaveBeenCalledWith({ offset: 100, animated: false });
        expect(detail.props.maintainVisibleContentPosition).toBeDefined();
        expect(texts()).not.toContain('原始内容');
        await press('读取 notes.md');
        expect(texts()).toContain('原始内容');
        expect(texts()).not.toContain('找不到文件');
        await press('grep · 失败');
        expect(texts()).toContain('找不到文件');
    });

    it('长对话从最新记录开始渲染，首屏、多次排版与追加进展都不执行滚动定位', async () => {
        jest.useFakeTimers();
        list.mockResolvedValueOnce([cached]);
        const detail = (count: number) => ({
            agent: cached, nextBefore: 10,
            activity: Array.from({ length: count }, (_, i) => ({ seq: i + 10, type: 'reply' as const, text: '进展 ' + i })),
        });
        const pending = deferred<ReturnType<typeof detail>>();
        jest.mocked(refreshSubagent).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(detail(31))
            .mockResolvedValueOnce(detail(32));
        await mount();
        await press(cached.title!);
        const messages = renderer!.root.findAllByType(FlatList).at(-1)!;
        const scroll = jest.spyOn(messages.instance, 'scrollToOffset').mockImplementation(() => {});
        const toEnd = jest.spyOn(messages.instance, 'scrollToEnd').mockImplementation(() => {});
        const position = (y: number) => messages.props.onScroll({ nativeEvent: { contentOffset: { y } } });
        expect(messages.props.data).toHaveLength(0);
        await act(async () => { pending.resolve(detail(30)); });
        expect(messages.props.inverted).toBe(true);
        expect(messages.props.data[0].seq).toBe(39);
        expect(texts()).toContain('进展 29');
        expect(texts()).not.toContain('进展 0');
        await act(async () => {
            messages.props.onContentSizeChange(360, 1400);
            messages.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
            messages.props.onContentSizeChange(360, 2200);
        });
        expect(messages.props.maintainVisibleContentPosition).toBeUndefined();
        await act(async () => { messages.props.onScrollBeginDrag(); position(350); });
        await act(async () => { jest.advanceTimersByTime(5000); });
        expect(messages.props.data[0].seq).toBe(40);
        expect(messages.props.maintainVisibleContentPosition).toEqual({ minIndexForVisible: 0 });
        await act(async () => { position(0); });
        await act(async () => { jest.advanceTimersByTime(5000); });
        expect(messages.props.data[0].seq).toBe(41);
        expect(messages.props.maintainVisibleContentPosition).toBeUndefined();
        expect(scroll).not.toHaveBeenCalled();
        expect(toEnd).not.toHaveBeenCalled();
    });

    it('只在对话的可视顶部接受向下刷新，忽略短距离、反向和横向手势', async () => {
        list.mockResolvedValueOnce([fresh]);
        const refresh = jest.mocked(refreshSubagent).mockResolvedValue({ agent: fresh, activity: [] });
        await mount();
        await press(fresh.title!);
        const messages = renderer!.root.findAllByType(FlatList).at(-1)!;
        const pull = () => renderer!.root.findByType(GestureDetector).props.gesture as PanGesture;
        const drag = async (dx: number, dy: number) => {
            const gesture = createGestureController(pull());
            await act(async () => {
                gesture.begin({ absoluteX: 30, absoluteY: 100 });
                gesture.activate();
                gesture.end({ absoluteX: 30 + dx, absoluteY: 100 + dy });
            });
        };
        expect(messages.props.refreshControl).toBeUndefined();
        await act(async () => {
            messages.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
            messages.props.onContentSizeChange(360, 1200);
        });
        expect(pull().config.enabled).toBe(false);
        await act(async () => { messages.props.onScroll({ nativeEvent: { contentOffset: { y: 600 } } }); });
        expect(pull().config.enabled).toBe(true);
        await drag(0, 30);
        await drag(0, -90);
        await drag(100, 70);
        expect(refresh).toHaveBeenCalledTimes(1);
        await drag(2, 85);
        expect(refresh).toHaveBeenCalledTimes(2);
        await act(async () => { messages.props.onScroll({ nativeEvent: { contentOffset: { y: 0 } } }); });
        expect(pull().config.enabled).toBe(false);
    });

    it('已上翻的长对话加载旧页时不移动当前记录', async () => {
        list.mockResolvedValueOnce([cached]);
        jest.mocked(refreshSubagent).mockResolvedValueOnce({
            agent: cached, nextBefore: 20, activity: [{ seq: 20, type: 'reply', text: '最新进展' }],
        });
        jest.mocked(getSubagent).mockResolvedValueOnce({
            agent: cached, activity: [{ seq: 1, type: 'reply', text: '更早的进展' }],
        });
        await mount();
        await press(cached.title!);
        const messages = renderer!.root.findAllByType(FlatList).at(-1)!;
        const scroll = jest.spyOn(messages.instance, 'scrollToOffset').mockImplementation(() => {});
        await act(async () => {
            messages.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
            messages.props.onContentSizeChange(360, 1500);
            messages.props.onScroll({ nativeEvent: { contentOffset: { y: 900 } } });
        });
        const earlier = messages.findAll(node => typeof node.props.onPress === 'function' &&
            node.findAllByType(Text).some(text => text.props.children === '查看更早的执行记录')).at(-1)!;
        await act(async () => { await earlier.props.onPress(); });
        await act(async () => { messages.props.onContentSizeChange(360, 2100); });
        expect(messages.props.data.at(-1).text).toBe('更早的进展');
        expect(messages.props.maintainVisibleContentPosition).toBeDefined();
        expect(scroll).not.toHaveBeenCalled();
    });

    it('不足一屏时直接加载更早记录，从旧记录开头阅读，回到底部后恢复跟随', async () => {
        list.mockResolvedValueOnce([cached]);
        jest.mocked(refreshSubagent).mockResolvedValueOnce({
            agent: cached, nextBefore: 20, activity: [{ seq: 20, type: 'reply', text: '最新进展' }],
        });
        jest.mocked(getSubagent).mockResolvedValueOnce({
            agent: cached, activity: [{ seq: 1, type: 'reply', text: '更早的进展' }],
        });
        await mount();
        await press(cached.title!);
        const messages = renderer!.root.findAllByType(FlatList).at(-1)!;
        const scroll = jest.spyOn(messages.instance, 'scrollToOffset').mockImplementation(() => {});
        await act(async () => {
            messages.props.onLayout({ nativeEvent: { layout: { height: 600 } } });
            messages.props.onContentSizeChange(360, 300);
        });
        const earlier = messages.findAll(node => typeof node.props.onPress === 'function' &&
            node.findAllByType(Text).some(text => text.props.children === '查看更早的执行记录')).at(-1)!;
        await act(async () => { await earlier.props.onPress(); });
        expect(messages.props.data.at(-1).text).toBe('更早的进展');
        await act(async () => { messages.props.onContentSizeChange(360, 1500); });
        expect(scroll).toHaveBeenLastCalledWith({ offset: 900, animated: false });
        await act(async () => { messages.props.onContentSizeChange(360, 1600); });
        expect(scroll).toHaveBeenLastCalledWith({ offset: 1000, animated: false });
        expect(messages.props.maintainVisibleContentPosition).toBeDefined();
        scroll.mockClear();
        await act(async () => {
            messages.props.onScrollBeginDrag();
            messages.props.onScroll({ nativeEvent: { contentOffset: { y: 0 } } });
            messages.props.onContentSizeChange(360, 1700);
        });
        expect(messages.props.maintainVisibleContentPosition).toBeUndefined();
        expect(scroll).not.toHaveBeenCalled();
    });

    it('旧记录只显示已有工具名，连续工具调用合并且可以反复展开', async () => {
        list.mockResolvedValueOnce([fresh]);
        jest.mocked(refreshSubagent).mockResolvedValueOnce({
            agent: fresh,
            activity: [
                { seq: 1, type: 'request', text: '排查问题' },
                { seq: 2, type: 'tool', text: 'read' },
                { seq: 3, type: 'reply', text: '初步结论' },
                { seq: 4, type: 'tool', text: 'read' },
                { seq: 5, type: 'tool', text: 'grep' },
                { seq: 6, type: 'tool', text: 'read' },
                { seq: 7, type: 'tool', text: 'bash' },
                { seq: 8, type: 'tool', text: 'edit' },
                { seq: 9, type: 'reply', text: '最终回复' },
            ],
        });
        await mount();
        await press(fresh.title!);

        expect(texts()).not.toContain('工具调用');
        expect(texts()).toContain('read');
        expect(texts()).toContain('5 次工具调用 · read、grep、bash…');
        expect(texts()).not.toContain('edit');

        // 点击展开显示完整列表，再次点击收起
        await press('5 次工具调用 · read、grep、bash…');
        expect(texts()).toContain('edit');
        expect(texts().filter(text => text === 'read')).toHaveLength(3);
        await press('5 次工具调用 · read、grep、bash…');
        expect(texts()).not.toContain('edit');
    });
});
