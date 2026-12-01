import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import i18n from '../src/i18n';
import { SettingsPrimaryButton, SettingsRow, SettingsStatusCard } from '../src/components/settings';
import type { GoogleConnectorView } from '../src/hooks/useGoogleConnector';
import { ConnectorsScreen } from '../src/screens/ConnectorsScreen';
import type { ConnectorSnapshot, GoogleWorkspaceProduct, GoogleWorkspaceSnapshot } from '../src/services/GoogleConnectorService';

let mockWorkspaceView: GoogleConnectorView<GoogleWorkspaceSnapshot, readonly GoogleWorkspaceProduct[]>;
const mockCalendarView: GoogleConnectorView<ConnectorSnapshot, void> = {
    availability: 'ready',
    snapshot: { status: 'connected', account: 'calendar@example.com' },
    connect: jest.fn(),
};

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../src/hooks/useGoogleConnector', () => ({
    useGoogleConnector: (connector: unknown) =>
        connector === jest.requireActual('../src/services/GoogleConnectorService').googleWorkspaceConnector
            ? mockWorkspaceView : mockCalendarView,
}));

test('the connectors page authorizes selected Workspace services alongside the calendar connector', async () => {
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
        expect(root.findAllByType(SettingsStatusCard).map(card => card.props.title)).toEqual(['Google Workspace', 'Google 日历']);
        const entry = root.findAllByType(SettingsRow).find(row => row.props.title === '连接');
        await ReactTestRenderer.act(async () => { entry?.props.onPress(); });
        const services = root.findAllByType(SettingsRow).filter(row => row.props.toggle);
        expect(services.map(row => row.props.title)).toEqual(['Gmail', 'Google 日历', 'Google 云端硬盘', 'Google 待办事项']);
        expect(root.findByType(SettingsPrimaryButton).props.disabled).toBe(true);
        await ReactTestRenderer.act(async () => {
            services[0].props.toggle.onChange(true);
            services[3].props.toggle.onChange(true);
        });
        await ReactTestRenderer.act(async () => { root.findByType(SettingsPrimaryButton).props.onPress(); });
        expect(connect).toHaveBeenCalledWith(['gmail', 'tasks']);
        expect(mockCalendarView.connect).not.toHaveBeenCalled();

        mockWorkspaceView = {
            ...mockWorkspaceView,
            snapshot: { status: 'connected', account: 'workspace@example.com', products: ['tasks'] },
        };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        const authorized = root.findAllByType(SettingsRow).filter(row => row.props.value === '已授权');
        expect(authorized.map(row => row.props.title)).toEqual(['Google 待办事项']);
    } finally {
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
    }
});
