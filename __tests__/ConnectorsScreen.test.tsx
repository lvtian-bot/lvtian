import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import i18n from '../src/i18n';
import { SettingsPrimaryButton, SettingsRow, SettingsStatusCard } from '../src/components/settings';
import type { GoogleConnectorView } from '../src/hooks/useGoogleConnector';
import { ConnectorsScreen } from '../src/screens/ConnectorsScreen';

let mockWorkspaceView: GoogleConnectorView;

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../src/hooks/useGoogleConnector', () => ({ useGoogleConnector: () => mockWorkspaceView }));

test('the Workspace card provides connection and authorization status in one place', async () => {
    await i18n.changeLanguage('zh');
    const connect = jest.fn();
    mockWorkspaceView = {
        availability: 'ready',
        scopeId: Symbol(),
        snapshot: { status: 'disconnected', products: [] },
        connect,
    };
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ConnectorsScreen />); });
        const root = renderer!.root;
        const card = root.findByType(SettingsStatusCard);
        expect(card.props.title).toBe('Google Workspace');
        expect(card.props.badge).toBe('未连接');
        expect(card.props.action.label).toBe('连接');
        expect(root.findAllByType(SettingsRow).some(row => row.props.title === '连接')).toBe(false);
        await ReactTestRenderer.act(async () => { card.props.action.onPress(); });
        const services = root.findAllByType(SettingsRow).filter(row => row.props.toggle);
        expect(services.map(row => row.props.title)).toEqual(['Gmail', 'Google 日历', 'Google 云端硬盘', 'Google 待办事项']);
        expect(root.findByType(SettingsPrimaryButton).props.disabled).toBe(true);
        await ReactTestRenderer.act(async () => {
            services[0].props.toggle.onChange(true);
            services[1].props.toggle.onChange(true);
        });
        await ReactTestRenderer.act(async () => { root.findByType(SettingsPrimaryButton).props.onPress(); });
        expect(connect).toHaveBeenCalledWith(['gmail', 'calendar']);

        mockWorkspaceView = {
            ...mockWorkspaceView,
            snapshot: { status: 'connected', account: 'workspace@example.com', products: ['calendar'] },
        };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        const authorized = root.findAllByType(SettingsRow).filter(row => row.props.value === '已授权');
        expect(authorized.map(row => row.props.title)).toEqual(['Google 日历']);
        expect(root.findByType(SettingsStatusCard).props.action.label).toBe('重新授权');

        mockWorkspaceView = {
            availability: 'ready',
            snapshot: { status: 'unavailable', products: [] },
        };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        expect(root.findByType(SettingsStatusCard).props.action).toBeUndefined();
    } finally {
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
    }
});
