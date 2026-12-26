import React from 'react';
import { Switch, Text } from 'react-native';
import Renderer from 'react-test-renderer';
import i18n from '../src/i18n';
import { SettingsRow, SettingsSheet } from '../src/components/settings';
import type { NotificationSource } from '../src/services/notificationSync';
import { AppSettingsScreen } from '../src/screens/AppSettingsScreen';
import { useAssistantStore } from '../src/store/useAssistantStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'zh' }] }));
jest.mock('../src/services/locationSync', () => ({
    locationAvailable: false, locationSettingsKey: (state: { workspaceScope?: string }) => state.workspaceScope,
}));
let mockNotificationsAvailable = false;
let mockSyncEnabled = false;
let mockSources: NotificationSource[] = [];
let mockChanged: (() => Promise<void>) | undefined;
const mockSourceChange = jest.fn(async (pkg: string, selected: boolean) => {
    mockSources = mockSources.map(row => row.packageName === pkg ? { ...row, selected } : row);
});
const mockPermission = jest.fn(async () => true);
jest.mock('../src/services/notificationSync', () => ({
    get notificationSyncAvailable() { return mockNotificationsAvailable; },
    notificationSyncEnabled: async () => mockSyncEnabled,
    setNotificationSyncEnabled: async (enabled: boolean) => { mockSyncEnabled = enabled && await mockPermission(); },
    ensureNotificationAccess: () => mockPermission(),
    notificationSources: async () => mockSources,
    observeNotifications: (callback: () => Promise<void>) => {
        mockChanged = callback;
        return { remove: () => { mockChanged = undefined; } };
    },
    selectNotificationSource: (pkg: string, selected: boolean) => mockSourceChange(pkg, selected),
}));
let mockEnabled = false;
jest.mock('../src/services/usageSync', () => ({
    usageAvailable: true,
    usageEnabled: async () => mockEnabled,
    setUsageEnabled: async (enabled: boolean) => { mockEnabled = enabled; },
}));
jest.mock('../src/services/chatNotifications', () => ({ chatNotificationsAvailable: false }));

test('即使未开定位，也可独立开启和关闭每日使用记录', async () => {
    let view: Renderer.ReactTestRenderer;
    await i18n.changeLanguage('zh');
    await Renderer.act(async () => {
        useAssistantStore.setState({ workspaceScope: 'main' });
        view = Renderer.create(<AppSettingsScreen />);
    });
    const toggle = () => view.root.findByType(Switch).props;
    expect(toggle().accessibilityLabel).toBe('同步 App 使用记录');
    expect(toggle().value).toBe(false);
    await Renderer.act(async () => { await toggle().onValueChange(true); });
    expect(toggle().value).toBe(true);
    await Renderer.act(async () => { await toggle().onValueChange(false); });
    expect(toggle().value).toBe(false);
    await Renderer.act(async () => { view.unmount(); });
});

test('授权后选择通知应用，支持空列表、新来源、同名应用和切换工作区', async () => {
    let view: Renderer.ReactTestRenderer;
    mockNotificationsAvailable = true;
    await i18n.changeLanguage('zh');
    await Renderer.act(async () => {
        useAssistantStore.setState({ workspaceScope: 'main' });
        view = Renderer.create(<AppSettingsScreen />);
    });
    const toggle = () => view.root.findAllByType(Switch).find(s => s.props.accessibilityLabel === '同步通知')!.props;
    const picker = () => view.root.findAllByType(SettingsRow).find(s => s.props.title === '选择应用');
    const sheet = () => view.root.findAllByType(SettingsSheet).find(s => s.props.title === '选择应用');
    const source = (pkg: string) => view.root.findAllByType(SettingsRow).find(row => row.props.subtitle === pkg)!.props.toggle;
    expect(toggle().value).toBe(false);
    expect(picker()).toBeUndefined();
    mockPermission.mockResolvedValueOnce(false);
    await Renderer.act(async () => { await toggle().onValueChange(true); });
    expect(picker()).toBeUndefined();
    await Renderer.act(async () => { await toggle().onValueChange(true); });
    expect(toggle().value).toBe(true);
    expect(sheet()?.props.visible).toBe(true);
    expect(view!.root.findAllByType(Text).some(text => text.props.children === '收到通知后，对应应用会出现在这里。')).toBe(true);
    mockSources = ['org.work', 'org.home'].map(packageName => ({ packageName, appName: '日历', selected: false }));
    await Renderer.act(async () => { await mockChanged?.(); });
    expect(source('org.home').value).toBe(false);
    await Renderer.act(async () => { await source('org.work').onChange(true); });
    expect(mockSourceChange).toHaveBeenCalledWith('org.work', true);
    expect(source('org.work').value).toBe(true);
    expect(source('org.home').value).toBe(false);
    await Renderer.act(async () => { sheet()!.props.onClose(); });
    expect(mockChanged).toBeUndefined();
    await Renderer.act(async () => { await picker()!.props.onPress(); });
    expect(source('org.work').value).toBe(true);
    await Renderer.act(async () => { await source('org.work').onChange(false); });
    expect(source('org.work').value).toBe(false);
    mockSyncEnabled = false;
    await Renderer.act(async () => { useAssistantStore.setState({ workspaceScope: 'other' }); });
    expect(mockChanged).toBeUndefined();
    expect(sheet()).toBeUndefined();
    expect(toggle().value).toBe(false);
    await Renderer.act(async () => { await i18n.changeLanguage('en'); });
    expect(view!.root.findAllByType(Switch).some(s => s.props.accessibilityLabel === 'Sync notifications')).toBe(true);
    await Renderer.act(async () => { view.unmount(); });
});
