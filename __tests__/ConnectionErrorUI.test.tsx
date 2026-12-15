import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, Text, TextInput } from 'react-native';
import { ConnectionConfigError } from '../src/services/connectionConfig';
import { ChatScreen } from '../src/screens/ChatScreen';
import { ConnectionSettingsScreen } from '../src/screens/ConnectionSettingsScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { connectionErrorKey } from '../src/utils/connectionErrorPresentation';
import i18n from '../src/i18n';

jest.mock('expo-secure-store', () => ({ getItemAsync: jest.fn(), setItemAsync: jest.fn(), deleteItemAsync: jest.fn() }));
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
    ...jest.requireActual('@react-navigation/native'),
    useNavigation: () => ({ setOptions: jest.fn(), navigate: mockNavigate }),
}));

const realLoad = useAssistantStore.getState().loadSavedCredentials;
const realSave = useAssistantStore.getState().setServerUrl;
const connectionMessage = '读取连接配置失败，请重试；已保存的配置未被清除。';
const tokenMessage = '读取设备凭据失败，请重试；已保存的配置未被清除。';

describe('connection storage failure presentation', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer | undefined;
    let connect: jest.SpyInstance;
    const texts = () => renderer!.root.findAllByType(Text).map(node => node.props.children);
    const press = async (label: string) => {
        const button = renderer!.root.findAll(node => typeof node.props.onPress === 'function'
            && node.findAllByType(Text).some(text => text.props.children === label)).at(-1);
        expect(button).toBeDefined();
        await act(async () => { await button!.props.onPress(); });
    };
    beforeEach(async () => {
        jest.clearAllMocks();
        await i18n.changeLanguage('zh');
        // Let the independent module-level initialization settle before each fixture.
        await Promise.resolve(); await Promise.resolve();
        connect = jest.spyOn(AssistantClient.getInstance(), 'connect').mockResolvedValue(undefined);
        useAssistantStore.setState({ serverUrl: '', deviceKeyFingerprint: '', credentialsStatus: 'ready', credentialsError: null,
            messages: [], pendingApprovals: [],
            connectionState: 'disconnected', connectionError: null, taskState: 'idle', loadSavedCredentials: realLoad });
    });
    afterEach(async () => {
        if (renderer) await act(async () => { renderer!.unmount(); });
        renderer = undefined;
        jest.restoreAllMocks();
        useAssistantStore.setState({ loadSavedCredentials: realLoad, setServerUrl: realSave });
    });

    it.each([
        ['connection_config_read_failed', connectionMessage],
        ['credentials_read_failed', tokenMessage],
    ] as const)('shows %s distinctly from unconfigured and retries without exposing errors', async (code, message) => {
        const load = jest.fn(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', credentialsError: null,
                serverUrl: 'https://saved.test', devicePublicKey: 'ssh-ed25519 SAVED', deviceKeyFingerprint: 'SHA256:saved' });
            return { url: 'https://saved.test', publicKey: 'ssh-ed25519 SAVED', fingerprint: 'SHA256:saved' };
        });
        useAssistantStore.setState({ credentialsStatus: 'error', credentialsError: code, loadSavedCredentials: load });
        await act(async () => { renderer = ReactTestRenderer.create(<ChatScreen />); });
        expect(texts()).toContain(message);
        expect(texts()).not.toContain('尚未连接绿天助理服务');
        expect(renderer!.root.findAllByType(TextInput)).toHaveLength(0);
        expect(connect).not.toHaveBeenCalled();
        await press('重试');
        expect(load).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalled();
        expect(texts()).not.toContain(message);
    });

    it('credential loading shows a spinner, not an empty configuration guide', async () => {
        useAssistantStore.setState({ credentialsStatus: 'loading' });
        await act(async () => { renderer = ReactTestRenderer.create(<ChatScreen />); });
        expect(renderer!.root.findAllByType(ActivityIndicator)).toHaveLength(1);
        expect(renderer!.root.findAllByType(TextInput)).toHaveLength(0);
        expect(texts()).not.toContain('尚未连接绿天助理服务');
        expect(connect).not.toHaveBeenCalled();
    });

    it('successful loading with genuinely absent settings shows the configuration guide', async () => {
        await act(async () => { renderer = ReactTestRenderer.create(<ChatScreen />); });
        expect(texts()).toContain('尚未连接绿天助理服务');
        expect(texts()).toContain('前往配置服务');
        expect(texts()).not.toContain(connectionMessage);
        expect(renderer!.root.findAllByType(ActivityIndicator)).toHaveLength(0);
        expect(connect).not.toHaveBeenCalled();
    });

    it('failed credential retry remains an explicit error without an automatic retry loop', async () => {
        const load = jest.fn(async () => {
            useAssistantStore.setState({ credentialsStatus: 'error', credentialsError: 'credentials_read_failed' });
            throw new ConnectionConfigError('credentials_read_failed');
        });
        useAssistantStore.setState({ credentialsStatus: 'error', credentialsError: 'credentials_read_failed', loadSavedCredentials: load });
        await act(async () => { renderer = ReactTestRenderer.create(<ChatScreen />); });
        expect(load).not.toHaveBeenCalled();
        await press('重试');
        expect(load).toHaveBeenCalledTimes(1);
        expect(texts()).toContain(tokenMessage);
        expect(renderer!.root.findAllByType(TextInput)).toHaveLength(0);
        expect(connect).not.toHaveBeenCalled();
    });

    it.each([
        ['connection_config_read_failed', connectionMessage],
        ['credentials_read_failed', tokenMessage],
    ] as const)('settings shows %s and does not claim the configuration is absent', async (code, message) => {
        const load = jest.fn(async () => {
            useAssistantStore.setState({ credentialsStatus: 'ready', credentialsError: null,
                serverUrl: 'https://saved.test', devicePublicKey: 'ssh-ed25519 SAVED', deviceKeyFingerprint: 'SHA256:saved' });
            return { url: 'https://saved.test', publicKey: 'ssh-ed25519 SAVED', fingerprint: 'SHA256:saved' };
        });
        useAssistantStore.setState({ credentialsStatus: 'error', credentialsError: code, loadSavedCredentials: load });
        await act(async () => { renderer = ReactTestRenderer.create(<ConnectionSettingsScreen />); });
        expect(texts()).toContain(message);
        expect(texts()).not.toContain('未配置服务地址');
        await press('重试');
        expect(load).toHaveBeenCalledTimes(1);
        expect(texts()).not.toContain(message);
    });

    it('reports save failure when storing updated server URL or regenerating device key fails', async () => {
        const save = jest.fn().mockRejectedValue(new ConnectionConfigError('credentials_write_failed'));
        useAssistantStore.setState({
            serverUrl: 'https://saved.test',
            devicePublicKey: 'ssh-ed25519 SAVED',
            deviceKeyFingerprint: 'SHA256:saved',
            setServerUrl: save,
        });
        await act(async () => { renderer = ReactTestRenderer.create(<ConnectionSettingsScreen />); });
        await press('https://saved.test');
        const input = renderer!.root.findByType(TextInput);
        await act(async () => { input.props.onChangeText('https://next.saved.test'); });
        await press('确定');
        expect(save).toHaveBeenCalledWith('https://next.saved.test');
        expect(texts()).toContain('保存配置失败');
        expect(connect).not.toHaveBeenCalled();
    });

    it('does not mislabel failed writes or rollback as read failures', () => {
        expect(connectionErrorKey('credentials_rollback_failed')).toBe('assistant.saveFailed');
        expect(connectionErrorKey('connection_config_write_failed')).toBe('assistant.saveFailed');
        expect(connectionErrorKey('credentials_write_failed')).toBe('assistant.saveFailed');
    });
});
