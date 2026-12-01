import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, Text } from 'react-native';
import i18n from '../src/i18n';
import { SettingsSheet, SettingsStatusCard } from '../src/components/settings';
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
        const cards = root.findAllByType(SettingsStatusCard);
        expect(cards.map(card => card.props.title)).toEqual(['Gmail', 'Google 云端硬盘', 'Google 日历', 'Google 待办事项']);
        expect(cards[0].props.badge).toBe('已授权');
        expect(cards[2].props.badge).toBe('未连接');
        expect(cards[2].props.action.label).toBe('连接');
        await ReactTestRenderer.act(async () => { cards[2].props.action.onPress(); });
        expect(connect).toHaveBeenCalledWith('calendar');
        expect(root.findAllByType(SettingsSheet)).toHaveLength(0);

        mockWorkspaceView = {
            ...mockWorkspaceView,
            snapshot: { status: 'authorizing', account: 'workspace@example.com', services: { ...services, calendar: 'authorizing' } },
        };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        expect(cards[0].props.badge).toBe('已授权');
        expect(cards[2].props.badge).toBe('授权中');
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
        const card = renderer!.root.findAllByType(SettingsStatusCard)[0];
        expect(card.props.action.label).toBe('连接');
        await ReactTestRenderer.act(async () => { card.props.action.onPress(); });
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
        const [gmail, drive, calendar] = renderer!.root.findAllByType(SettingsStatusCard);
        for (const card of [gmail, drive]) {
            expect(card.props.action.label).toBe('重新授权');
            expect(card.props.secondaryAction.label).toBe('断开连接');
        }
        expect(calendar.props.secondaryAction).toBeUndefined();
        await ReactTestRenderer.act(async () => { gmail.props.secondaryAction.onPress(); });
        const confirm = alert.mock.calls[0]?.[2]?.find(button => button.style === 'destructive');
        expect(confirm?.text).toBe('断开连接');
        await ReactTestRenderer.act(async () => { confirm?.onPress?.(); });
        expect(disconnect).toHaveBeenCalledWith('gmail');
    } finally {
        alert.mockRestore();
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
    }
});
