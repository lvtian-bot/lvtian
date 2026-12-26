import React from 'react';
import { Alert, AppState, type AppStateStatus, RefreshControl, Switch, Text } from 'react-native';
import Renderer from 'react-test-renderer';
import i18n from '../src/i18n';
import { SettingsGroup, SettingsGroupLabel, SettingsRow, SettingsSheet } from '../src/components/settings';
import { AppSettingsScreen } from '../src/screens/AppSettingsScreen';
import { ConnectorsScreen } from '../src/screens/ConnectorsScreen';
import type { NotificationSource } from '../src/services/notificationSync';
import { useAssistantStore } from '../src/store/useAssistantStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'zh' }] }));
jest.mock('@react-navigation/native', () => ({
    useFocusEffect: (effect: React.EffectCallback) => jest.requireActual<typeof React>('react').useEffect(effect, [effect]),
}));
const mockCloudRefresh = jest.fn();
jest.mock('../src/hooks/useGoogleConnector', () => ({
    useGoogleConnector: () => ({ availability: 'ready', refresh: mockCloudRefresh }),
}));
jest.mock('../src/services/chatNotifications', () => ({ chatNotificationsAvailable: false }));

let mockLocation = false;
let mockUsage = false;
let mockNotifications = false;
let mockSources: NotificationSource[] = [];
let mockChanged: (() => Promise<void>) | undefined;
const mockLocationPermission = jest.fn(async () => 'granted');
const mockUsagePermission = jest.fn(async () => true);
const mockNotificationPermission = jest.fn(() => true);
const mockSetLocation = jest.fn(async (value: boolean) => { mockLocation = value; });
const mockSetUsage = jest.fn(async (value: boolean) => { mockUsage = value; });
const mockSetNotifications = jest.fn(async (value: boolean) => { mockNotifications = value && mockNotificationPermission(); });
const mockSourceChange = jest.fn(async (pkg: string, selected: boolean) => {
    mockSources = mockSources.map(row => row.packageName === pkg ? { ...row, selected } : row);
});
jest.mock('../src/services/locationSync', () => ({
    locationAvailable: true,
    isLocationEnabled: async () => mockLocation,
    locationAccess: () => mockLocationPermission(),
    setLocationEnabled: (enabled: boolean) => mockSetLocation(enabled),
}));
jest.mock('../src/services/usageSync', () => ({
    usageAvailable: true,
    usageEnabled: async () => mockUsage,
    usageAccessGranted: () => mockUsagePermission(),
    setUsageEnabled: (enabled: boolean) => mockSetUsage(enabled),
}));
jest.mock('../src/services/notificationSync', () => ({
    notificationSyncAvailable: true,
    notificationSyncEnabled: async () => mockNotifications,
    notificationAccessGranted: () => mockNotificationPermission(),
    setNotificationSyncEnabled: (enabled: boolean) => mockSetNotifications(enabled),
    ensureNotificationAccess: async () => mockNotificationPermission(),
    notificationSources: async () => mockSources,
    observeNotifications: (callback: () => Promise<void>) => {
        mockChanged = callback;
        return { remove: () => { mockChanged = undefined; } };
    },
    selectNotificationSource: (pkg: string, selected: boolean) => mockSourceChange(pkg, selected),
}));

let view: Renderer.ReactTestRenderer;
let alert: jest.SpiedFunction<typeof Alert.alert>;
const stateListeners = new Set<(s: AppStateStatus) => void>();
const row = (title: string) => view.root.findAllByType(SettingsRow).find(item => item.props.title === title)!.props;
const press = async (title: string) => Renderer.act(async () => { await row(title).onPress(); });
const buttons = () => alert.mock.calls.at(-1)?.[2] ?? [];
const choose = async (title: string) => Renderer.act(async () => {
    const action = buttons().find(button => button.text === title);
    expect(action).toBeDefined();
    await action?.onPress?.();
});
const open = async () => Renderer.act(async () => { view = Renderer.create(<ConnectorsScreen />); });

beforeEach(async () => {
    jest.clearAllMocks();
    mockLocation = mockUsage = mockNotifications = false;
    mockSources = [];
    mockLocationPermission.mockResolvedValue('granted');
    mockUsagePermission.mockResolvedValue(true);
    mockNotificationPermission.mockReturnValue(true);
    alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
        const callback = listener as (s: AppStateStatus) => void;
        stateListeners.add(callback);
        return { remove: () => { stateListeners.delete(callback); } };
    });
    await i18n.changeLanguage('zh');
    useAssistantStore.setState({ credentialsStatus: 'ready', serverUrl: 'https://example.org',
        deviceKeyFingerprint: 'one', workspaceScope: 'main' });
});

afterEach(async () => {
    await Renderer.act(async () => { view?.unmount(); });
    stateListeners.clear();
    jest.restoreAllMocks();
});

test('连接器分为两张无标题卡片，App 设置不再有手机上下文分组', async () => {
    await open();
    const groups = view.root.findAllByType(SettingsGroup);
    expect(groups.map(group => group.findAllByType(SettingsRow).map(item => item.props.title))).toEqual([
        ['Gmail', 'Google 日历', 'Google 云端硬盘', 'Google 待办事项'],
        ['位置', 'App 使用记录', '手机通知'],
    ]);
    expect(view.root.findAllByType(SettingsGroupLabel)).toHaveLength(0);
    expect(view.root.findAllByType(Switch)).toHaveLength(0);
    expect(groups[1].findAllByType(SettingsRow).every(item => item.props.showChevron && item.props.value === '连接')).toBe(true);
    await Renderer.act(async () => { view.update(<AppSettingsScreen />); });
    expect(view.root.findAllByType(SettingsGroupLabel).map(item => item.props.children)).toEqual(['阅读与显示']);
    expect(view.root.findAllByType(Switch)).toHaveLength(0);
});

test('定位授权拒绝后仍可连接，已有使用记录独立断开，取消不改变原授权', async () => {
    mockUsage = true;
    await open();
    expect(row('App 使用记录').value).toBe('已授权');
    expect(mockSetUsage).not.toHaveBeenCalled();
    mockSetLocation.mockResolvedValueOnce(undefined);
    await press('位置');
    expect(row('位置').value).toBe('连接');
    await press('位置');
    expect(row('位置').value).toBe('已授权');
    await press('App 使用记录');
    await choose('取消');
    expect(mockSetUsage).not.toHaveBeenCalled();
    await press('App 使用记录');
    await choose('断开连接');
    expect(row('App 使用记录').value).toBe('连接');
    expect(row('位置').value).toBe('已授权');
    await press('App 使用记录');
    expect(mockSetUsage).toHaveBeenLastCalledWith(true);
    expect(row('App 使用记录').value).toBe('已授权');
});

test('返回前台与下拉刷新均核对系统权限，撤权仍可断开，前台定位可补授权', async () => {
    mockUsage = mockLocation = mockNotifications = true;
    mockLocationPermission.mockResolvedValue('foreground');
    await open();
    expect(row('位置').value).toBe('已授权');
    await press('位置');
    expect(buttons().map(item => item.text)).toEqual(['取消', '重新授权', '断开连接']);
    await choose('重新授权');
    expect(mockSetLocation).toHaveBeenCalledWith(true);
    mockUsagePermission.mockResolvedValue(false);
    mockNotificationPermission.mockReturnValue(false);
    await Renderer.act(async () => { stateListeners.forEach(listener => listener('active')); });
    expect(row('App 使用记录').value).toBe('需要重新授权');
    await press('App 使用记录');
    await choose('断开连接');
    expect(mockSetUsage).toHaveBeenCalledWith(false);
    expect(row('手机通知').value).toBe('需要重新授权');
    mockNotificationPermission.mockReturnValue(true);
    await Renderer.act(async () => { view.root.findByType(RefreshControl).props.onRefresh(); });
    expect(mockCloudRefresh).toHaveBeenCalled();
    expect(row('手机通知').value).toBe('已授权');
});

test('跨工作区的确认按钮失效，无连接身份时隐藏手机卡片', async () => {
    mockLocation = true;
    await open();
    await press('位置');
    mockLocation = false;
    await Renderer.act(async () => { useAssistantStore.setState({ workspaceScope: 'other' }); });
    await choose('断开连接');
    expect(mockSetLocation).not.toHaveBeenCalled();
    expect(row('位置').value).toBe('连接');
    await Renderer.act(async () => { useAssistantStore.setState({ workspaceScope: undefined }); });
    expect(view.root.findAllByType(SettingsGroup)).toHaveLength(1);
});

test('通知授权后打开选择应用，支持空列表、新来源、同名应用、再次管理和断开', async () => {
    await open();
    const sheet = () => view.root.findAllByType(SettingsSheet).find(s => s.props.title === '选择应用');
    const source = (pkg: string) => view.root.findAllByType(SettingsRow).find(item => item.props.subtitle === pkg)!.props.toggle;
    mockNotificationPermission.mockReturnValueOnce(false);
    await press('手机通知');
    expect(row('手机通知').value).toBe('连接');
    expect(sheet()).toBeUndefined();
    await press('手机通知');
    expect(sheet()?.props.visible).toBe(true);
    expect(view.root.findAllByType(Text).some(text => text.props.children === '收到通知后，对应应用会出现在这里。')).toBe(true);
    mockSources = ['org.work', 'org.home'].map(packageName => ({ packageName, appName: '日历', selected: false }));
    await Renderer.act(async () => { await mockChanged?.(); });
    await Renderer.act(async () => { await source('org.work').onChange(true); });
    expect(mockSourceChange).toHaveBeenCalledWith('org.work', true);
    expect(source('org.work').value).toBe(true);
    expect(source('org.home').value).toBe(false);
    await Renderer.act(async () => { sheet()!.props.onClose(); });
    expect(mockChanged).toBeUndefined();
    await press('手机通知');
    await choose('选择应用');
    expect(source('org.work').value).toBe(true);
    await Renderer.act(async () => { await source('org.work').onChange(false); });
    expect(source('org.work').value).toBe(false);
    await Renderer.act(async () => { sheet()!.props.onClose(); });
    await press('手机通知');
    await choose('断开连接');
    expect(row('手机通知').value).toBe('连接');
    expect(mockSetNotifications).toHaveBeenLastCalledWith(false);
    await Renderer.act(async () => { await i18n.changeLanguage('en'); });
    expect(row('Phone notifications').value).toBe('Connect');
});
