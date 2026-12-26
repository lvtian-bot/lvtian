import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, Text } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import i18n from '../src/i18n';
import { SettingsRow, SettingsSheet } from '../src/components/settings';
import type { GoogleConnectorView } from '../src/hooks/useGoogleConnector';
import { ConnectorsScreen } from '../src/screens/ConnectorsScreen';
import { GoogleWorkspaceConnectorSection } from '../src/components/connectors/GoogleWorkspaceConnectorSection';
import { googleWorkspaceConnector, type GoogleWorkspaceSnapshot } from '../src/services/GoogleConnectorService';
import { displayCacheIdentity } from '../src/services/serverDisplayCache';
import { useAssistantStore } from '../src/store/useAssistantStore';

let mockWorkspaceView: GoogleConnectorView;

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@react-navigation/native', () => ({
    useFocusEffect: (effect: React.EffectCallback) => jest.requireActual<typeof React>('react').useEffect(effect, [effect]),
}));
jest.mock('../src/hooks/useGoogleConnector', () => ({ useGoogleConnector: () => mockWorkspaceView }));

test('each service has a direct connection action and its own status', async () => {
    await i18n.changeLanguage('zh');
    const connect = jest.fn();
    const disconnect = jest.fn();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const account = 'workspace@example.com';
    const services = { gmail: 'connected', calendar: 'disconnected', drive: 'disconnected', tasks: 'disconnected' } as const;
    mockWorkspaceView = {
        availability: 'ready',
        snapshot: { status: 'connected', account, services },
        connect,
        disconnect,
    };
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<ConnectorsScreen />); });
        const root = renderer!.root;
        const rows = () => root.findAllByType(SettingsRow);
        expect(rows().map(row => row.props.title)).toEqual(['Gmail', 'Google 日历', 'Google 云端硬盘', 'Google 待办事项']);
        expect(rows()[0].props.value).toBe('已授权');
        expect(rows()[1].props.value).toBe('连接');
        await ReactTestRenderer.act(async () => { rows()[0].props.onPress(); });
        expect(alert.mock.calls[0]?.[1]).toContain(account);
        expect(alert.mock.calls[0]?.[1]).toContain(i18n.t('connectors.workspace.disconnectDescription'));
        expect(disconnect).not.toHaveBeenCalled();
        const confirm = alert.mock.calls[0]?.[2]?.find(button => button.style === 'destructive');
        await ReactTestRenderer.act(async () => { confirm?.onPress?.(); });
        expect(disconnect).toHaveBeenCalledWith('gmail');
        await ReactTestRenderer.act(async () => { rows()[1].props.onPress(); });
        expect(connect).toHaveBeenCalledWith('calendar');
        expect(root.findAllByType(SettingsSheet)).toHaveLength(0);

        mockWorkspaceView = {
            ...mockWorkspaceView,
            snapshot: { status: 'authorizing', account, services: { ...services, calendar: 'authorizing' } },
        };
        await ReactTestRenderer.act(async () => { renderer!.update(<ConnectorsScreen />); });
        expect(rows()[0].props.value).toBe('已授权');
        expect(rows()[1].props.value).toBe('授权中');
    } finally {
        alert.mockRestore();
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
        const [gmail, , drive] = renderer!.root.findAllByType(SettingsRow);
        for (const row of [gmail, drive]) {
            alert.mockClear();
            await ReactTestRenderer.act(async () => { row.props.onPress(); });
            expect(alert.mock.calls[0]?.[1]).toBe('workspace@example.com');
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


test('连接器离线保留已知状态，重新联网核对后才恢复连接与断开操作', async () => {
    await i18n.changeLanguage('zh');
    const initial = useAssistantStore.getState();
    const url = 'https://workspace.example.com';
    const token = 'connector-fixture';
    const identity = displayCacheIdentity(url, token);
    const services = { gmail: 'connected', drive: 'disconnected', calendar: 'disconnected', tasks: 'disconnected' } as const;
    await AsyncStorage.setItem('lvtian-google-connector-display-v1', JSON.stringify({
        identity, value: { status: 'connected', services },
    }));
    let complete!: (snapshot: GoogleWorkspaceSnapshot) => void;
    const getStatus = jest.spyOn(googleWorkspaceConnector, 'getStatus').mockImplementation(
        () => new Promise(resolve => { complete = resolve; }),
    );
    const { useGoogleConnector } = jest.requireActual<typeof import('../src/hooks/useGoogleConnector')>('../src/hooks/useGoogleConnector');
    const Probe = () => <GoogleWorkspaceConnectorSection view={useGoogleConnector()} />;
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    try {
        useAssistantStore.setState({
            serverUrl: url, deviceKeyFingerprint: token, credentialsStatus: 'ready', connectionState: 'disconnected',
        });
        await ReactTestRenderer.act(async () => { renderer = ReactTestRenderer.create(<Probe />); });
        const gmail = () => renderer!.root.findAllByType(SettingsRow)[0];
        const chevrons = () => gmail().findAllByType(Text).filter(node => node.props.name === 'chevron-right');
        expect(gmail().props.value).toBe(i18n.t('connectors.workspace.authorized'));
        expect(gmail().props.onPress).toBeUndefined();
        expect(chevrons()).toHaveLength(1);
        expect(getStatus).not.toHaveBeenCalled();

        await ReactTestRenderer.act(async () => { useAssistantStore.setState({ connectionState: 'connected' }); });
        expect(getStatus).toHaveBeenCalledTimes(1);
        expect(gmail().props.value).toBe(i18n.t('connectors.workspace.authorized'));
        expect(gmail().props.onPress).toBeUndefined();
        expect(chevrons()).toHaveLength(1);

        const account = 'workspace@example.com';
        await ReactTestRenderer.act(async () => { complete({ status: 'connected', account, services }); });
        expect(gmail().props.value).toBe(i18n.t('connectors.workspace.authorized'));
        expect(gmail().props.onPress).toEqual(expect.any(Function));
        expect(chevrons()).toHaveLength(1);
        const stored = await AsyncStorage.getItem('lvtian-google-connector-display-v1');
        expect(stored).not.toContain(account);

        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({ connectionState: 'disconnected', deviceKeyFingerprint: 'other-fixture' });
        });
        expect(gmail().props.value).toBe(i18n.t('connectors.connect'));
        expect(gmail().props.onPress).toBeUndefined();
    } finally {
        await ReactTestRenderer.act(async () => { renderer?.unmount(); });
        useAssistantStore.setState(initial);
        getStatus.mockRestore();
    }
});
