import React from 'react';
import { Switch } from 'react-native';
import Renderer from 'react-test-renderer';
import i18n from '../src/i18n';
import { AppSettingsScreen } from '../src/screens/AppSettingsScreen';
import { useAssistantStore } from '../src/store/useAssistantStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'zh' }] }));
jest.mock('../src/services/locationSync', () => ({
    locationAvailable: false, locationSettingsKey: () => 'test-scope',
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
