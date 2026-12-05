import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, Text } from 'react-native';
import i18n from '../src/i18n';
import { SettingsRow, SettingsSheet } from '../src/components/settings';
import type { GoogleConnectorView } from '../src/hooks/useGoogleConnector';
import { ConnectorsScreen } from '../src/screens/ConnectorsScreen';

let mockWorkspaceView: GoogleConnectorView;

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('../src/hooks/useGoogleConnector', () => ({ useGoogleConnector: () => mockWorkspaceView }));

test('each service has a direct connection action and its own status', async () => {
    await i18n.changeLanguage('zh');
    const connect = jest.fn();
    const services = { gmail: 'connected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' } as const;
    mockWorkspaceView = {
        availability: 'ready',
        snapshot: { status: 'connected', account: 'workspace@example.com', services },
        connect,
    };
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ConnectorsScreen />); });
        const root = renderer!.root;
        const rows = () => root.findAllByType(SettingsRow);
        expect(rows().map(row => row.props.title)).toEqual(['Gmail', 'Google 云端硬盘', 'Google 日历', 'Google 待办事项']);
        expect(rows()[0].props.value).toBe('workspace@example.com');
        expect(rows()[2].props.value).toBe('未连接');
        await ReactTestRenderer.act(async () => { rows()[2].props.onPress(); });
        expect(connect).toHaveBeenCalledWith('calendar');
        expect(root.findAllByType(SettingsSheet)).toHaveLength(0);

        mockWorkspaceView = {
            ...mockWorkspaceView,
            snapshot: { status: 'authorizing', account: 'workspace@example.com', services: { ...services, calendar: 'authorizing' } },
        };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        expect(rows()[0].props.value).toBe('workspace@example.com');
        expect(rows()[2].props.value).toBe('授权中');
    } finally {
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
    }
});

test('an unavailable connection shows the short failure message without a retry prompt', async () => {
    await i18n.changeLanguage('zh');
    const connect = jest.fn();
    mockWorkspaceView = { availability: 'ready', connect };
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ConnectorsScreen />); });
        const row = renderer!.root.findAllByType(SettingsRow)[0];
        await ReactTestRenderer.act(async () => { row.props.onPress(); });
        expect(connect).toHaveBeenCalledWith('gmail');

        mockWorkspaceView = { ...mockWorkspaceView, failure: 'unavailable' };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        const notices = renderer!.root.findAllByType(Text).filter(node => node.props.accessibilityLiveRegion === 'polite');
        expect(notices.map(node => node.props.children)).toEqual(['暂不可用']);
    } finally {
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
    }
});

test('an expired or temporarily unverified service can still be disconnected directly', async () => {
    await i18n.changeLanguage('zh');
    const disconnect = jest.fn();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    mockWorkspaceView = {
        availability: 'ready',
        snapshot: {
            status: 'needs_reauth',
            account: 'workspace@example.com',
            services: { gmail: 'needs_reauth', drive: 'verification_unavailable', calendar: 'disconnected', tasks: 'disconnected' },
        },
        connect: jest.fn(),
        disconnect,
    };
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ConnectorsScreen />); });
        const [gmail, drive] = renderer!.root.findAllByType(SettingsRow);
        for (const row of [gmail, drive]) {
            alert.mockClear();
            await ReactTestRenderer.act(async () => { row.props.onPress(); });
            const buttons = alert.mock.calls[0]?.[2] ?? [];
            expect(buttons.map(button => button.text)).toEqual(['取消', '重新授权', '断开连接']);
        }
        alert.mockClear();
        await ReactTestRenderer.act(async () => { gmail.props.onPress(); });
        const confirm = alert.mock.calls[0]?.[2]?.find(button => button.style === 'destructive');
        await ReactTestRenderer.act(async () => { confirm?.onPress?.(); });
        expect(disconnect).toHaveBeenCalledWith('gmail');
    } finally {
        alert.mockRestore();
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
    }
});
