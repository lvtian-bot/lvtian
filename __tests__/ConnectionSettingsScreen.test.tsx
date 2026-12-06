import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import * as Clipboard from 'expo-clipboard';
import { SettingsFieldInput, SettingsPrimaryButton, SettingsRow } from '../src/components/settings';
import { SettingsEditSheet } from '../src/components/settings/SettingsEditSheet';
import i18n from '../src/i18n';
import { ConnectionSettingsScreen } from '../src/screens/ConnectionSettingsScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { cloudService } from '../src/services/CloudService';
import { syncService } from '../src/services/SyncService';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { readWebDavPassword, saveWebDavConnection } from '../src/services/webDavCredentials';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-clipboard', () => ({ getStringAsync: jest.fn() }));
jest.mock('../src/services/webDavCredentials', () => ({
    readWebDavPassword: jest.fn(),
    saveWebDavConnection: jest.fn(),
}));

const agentAddress = 'https://agent.example.test';
const cloudAddress = 'https://cloud.example.test/dav/';
const agentToken = 'test-token';
const cloudPassword = 'test-password';

describe('绿天连接设置', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer;
    const setServerConfig = jest.fn();
    const connect = jest.fn();

    const render = async () => {
        await act(async () => {
            renderer = ReactTestRenderer.create(<ConnectionSettingsScreen />);
        });
    };
    const pressRow = async (label: string) => {
        const row = renderer.root.findAllByType(SettingsRow).find(item => item.props.title === i18n.t(label));
        expect(row?.props.onPress).toBeDefined();
        await act(async () => row?.props.onPress());
    };
    const sheet = () => renderer.root.findByType(SettingsEditSheet);
    const input = (label: string) => {
        const inputs = sheet().findAllByType(SettingsFieldInput);
        expect(inputs).toHaveLength(1);
        expect(inputs[0].props.label).toBe(i18n.t(label));
        return inputs[0];
    };
    const enter = async (label: string, value: string) => {
        await act(async () => input(label).props.onChangeText(value));
    };
    const confirm = async () => {
        await act(async () => sheet().props.onConfirm());
    };

    const editField = async (label: string, value: string) => {
        await pressRow(label);
        await enter(label, value);
        await confirm();
    };
    const verify = async (group: 'server' | 'cloud') => {
        const buttons = renderer.root.findAllByType(SettingsPrimaryButton)
            .filter(button => button.props.label === i18n.t('settings.verifyConnection'));
        expect(buttons).toHaveLength(2);
        const button = buttons[group === 'server' ? 0 : 1];
        expect(button.props.disabled).toBe(false);
        await act(async () => button.props.onPress());
    };

    beforeEach(async () => {
        jest.clearAllMocks();
        await i18n.changeLanguage('zh');
        useAssistantStore.setState({
            credentialsStatus: 'ready',
            serverUrl: agentAddress,
            serverToken: agentToken,
            setServerConfig,
        });
        useSettingsStore.setState({
            cloudProvider: 'webdav',
            webDavConfig: { server: cloudAddress, username: 'test-account' },
        });
        jest.mocked(readWebDavPassword).mockResolvedValue(cloudPassword);
        jest.spyOn(AssistantClient, 'testConnection').mockResolvedValue({ success: true, message: '' });
        jest.spyOn(AssistantClient, 'getInstance').mockReturnValue({ connect } as unknown as AssistantClient);
        jest.spyOn(WebDavProvider.prototype, 'listFiles').mockResolvedValue([]);
        jest.spyOn(cloudService, 'initProvider').mockResolvedValue(undefined);
        jest.spyOn(syncService, 'clearCache').mockResolvedValue(undefined);
    });

    afterEach(async () => {
        if (renderer) await act(async () => renderer.unmount());
        jest.restoreAllMocks();
    });

    it.each([
        ['assistant.serverUrl', false],
        ['assistant.token', true],
        ['settings.cloudProvider.webdav.serverAddress', false],
        ['settings.cloudProvider.webdav.username', false],
        ['settings.cloudProvider.webdav.password', true],
    ])('点击 %s 只显示对应输入框', async (label, secure) => {
        await render();
        await pressRow(label);

        expect(Boolean(input(label).props.secure)).toBe(secure);
        expect(sheet().findAllByType(SettingsRow)).toHaveLength(0);
    });

    it('确认单项修改只保留草稿，点服务端验证才以原地址验证新令牌并保存', async () => {
        await render();
        await editField('assistant.token', 'replacement-token');

        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        expect(setServerConfig).not.toHaveBeenCalled();
        await verify('server');

        expect(AssistantClient.testConnection).toHaveBeenCalledWith(agentAddress, 'replacement-token');
        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, 'replacement-token');
        expect(connect).toHaveBeenCalledWith(true);
    });

    it('已保存的配置可以单独验证，无需重复保存', async () => {
        await render();
        await verify('server');
        await verify('cloud');

        expect(AssistantClient.testConnection).toHaveBeenCalledWith(agentAddress, agentToken);
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(setServerConfig).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
    });

    it('首次手动设置可先填令牌，补齐地址后通过独立按钮验证', async () => {
        useAssistantStore.setState({ serverUrl: '', serverToken: '' });
        await render();
        await editField('assistant.token', agentToken);
        await editField('assistant.serverUrl', agentAddress);

        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        await verify('server');

        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, agentToken);
    });

    it('更换服务端地址后，填写新令牌前不会发起验证', async () => {
        const nextAddress = 'https://new-agent.example.test';
        await render();
        await editField('assistant.serverUrl', nextAddress);
        await verify('server');

        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        await pressRow('assistant.token');
        expect(input('assistant.token').props.value).toBe('');
        await enter('assistant.token', 'replacement-token');
        await confirm();
        await verify('server');

        expect(AssistantClient.testConnection).toHaveBeenCalledWith(nextAddress, 'replacement-token');
        expect(setServerConfig).toHaveBeenCalledWith(nextAddress, 'replacement-token');
    });

    it('粘贴完整配置链接后保留地址和令牌，等独立验证按钮提交', async () => {
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue(`${agentAddress}?token=${agentToken}`);
        useAssistantStore.setState({ serverUrl: '', serverToken: '' });
        await render();
        await pressRow('assistant.pasteConfigBar');

        expect(input('assistant.serverUrl').props.value).toBe(agentAddress);
        await confirm();
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        await verify('server');

        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, agentToken);
    });

    it('粘贴其他服务端的纯地址时，令牌默认留空', async () => {
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue('https://new-agent.example.test');
        await render();
        await pressRow('assistant.pasteConfigBar');

        expect(input('assistant.token').props.value).toBe('');
        await confirm();
        await verify('server');

        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
    });

    it('首次设置云端同步时逐项编辑，点验证才连接并保存', async () => {
        useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
        jest.mocked(readWebDavPassword).mockResolvedValue(null);
        await render();
        await editField('settings.cloudProvider.webdav.username', 'test-account');
        await editField('settings.cloudProvider.webdav.password', cloudPassword);
        await editField('settings.cloudProvider.webdav.serverAddress', cloudAddress);

        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        await verify('cloud');

        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(saveWebDavConnection).toHaveBeenCalledWith({ server: cloudAddress, username: 'test-account' }, cloudPassword);
    });

    it('更换云端地址时需填写密码，验证通过后仍需确认清理缓存', async () => {
        const nextAddress = 'https://new-cloud.example.test/dav/';
        await render();
        await editField('settings.cloudProvider.webdav.serverAddress', nextAddress);
        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();

        await pressRow('settings.cloudProvider.webdav.password');
        expect(input('settings.cloudProvider.webdav.password').props.value).toBe('');
        await enter('settings.cloudProvider.webdav.password', 'replacement-password');
        await confirm();
        await verify('cloud');

        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(sheet().findAllByType(SettingsFieldInput)).toHaveLength(0);
        expect(syncService.clearCache).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        await confirm();

        expect(syncService.clearCache).toHaveBeenCalledWith({ includeUnsynced: true });
        expect(saveWebDavConnection).toHaveBeenCalledWith({ server: nextAddress, username: 'test-account' }, 'replacement-password');
    });

    it('验证失败后可修改其他字段并重新验证', async () => {
        jest.mocked(WebDavProvider.prototype.listFiles).mockRejectedValueOnce(
            Object.assign(new Error('Unauthorized'), { status: 401 }),
        );
        await render();
        await editField('settings.cloudProvider.webdav.username', 'replacement-account');
        await verify('cloud');
        expect(saveWebDavConnection).not.toHaveBeenCalled();

        await editField('settings.cloudProvider.webdav.password', 'replacement-password');
        await verify('cloud');

        expect(saveWebDavConnection).toHaveBeenCalledWith(
            { server: cloudAddress, username: 'replacement-account' },
            'replacement-password',
        );
    });
});
