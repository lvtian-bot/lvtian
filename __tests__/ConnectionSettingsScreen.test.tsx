import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import * as Clipboard from 'expo-clipboard';
import { SettingsFieldInput, SettingsGroup, SettingsGroupLabel, SettingsPrimaryButton, SettingsRow } from '../src/components/settings';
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
    let savedCloudPassword: string | null;
    const setServerConfig = jest.fn(async (url: string, token: string) => {
        useAssistantStore.setState({ serverUrl: url, serverToken: token });
    });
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
        savedCloudPassword = cloudPassword;
        jest.mocked(readWebDavPassword).mockImplementation(async () => savedCloudPassword);
        jest.mocked(saveWebDavConnection).mockImplementation(async (config, nextPassword) => {
            savedCloudPassword = nextPassword;
            useSettingsStore.setState({ webDavConfig: config, cloudProvider: 'webdav' });
        });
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

    it('确认后立即保存该项，重新打开设置仍能读到修改', async () => {
        await render();
        await editField('assistant.token', 'replacement-token');

        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, 'replacement-token');
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        expect(connect).toHaveBeenCalledWith(true);

        await act(async () => renderer.unmount());
        await render();
        await pressRow('assistant.token');
        expect(input('assistant.token').props.value).toBe('replacement-token');
    });

    it('两组各有一个卡片内的验证操作，分组标题采用深色样式', async () => {
        await render();
        const labels = renderer.root.findAllByType(SettingsGroupLabel);
        expect(labels.map(label => [label.props.children, label.props.plain])).toEqual([
            ['服务端连接', true], ['云端同步', true],
        ]);
        const groups = renderer.root.findAllByType(SettingsGroup);
        expect(groups).toHaveLength(2);
        expect(groups.map(group => {
            const action = group.findByType(SettingsPrimaryButton);
            return [action.props.label, action.props.appearance];
        })).toEqual([['验证', 'row'], ['验证', 'row']]);
    });

    it('验证服务端和云端的已保存配置，无需重复保存或重连', async () => {
        await render();
        await verify('server');
        await verify('cloud');

        expect(AssistantClient.testConnection).toHaveBeenCalledWith(agentAddress, agentToken);
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(setServerConfig).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
    });

    it('首次手动设置可以先单独保存令牌，再保存地址', async () => {
        useAssistantStore.setState({ serverUrl: '', serverToken: '' });
        await render();
        await editField('assistant.token', agentToken);
        expect(setServerConfig).toHaveBeenLastCalledWith('', agentToken);

        await editField('assistant.serverUrl', agentAddress);
        expect(setServerConfig).toHaveBeenLastCalledWith(agentAddress, agentToken);
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
    });

    it('更换服务端地址时直接保存新地址并清空旧令牌', async () => {
        const nextAddress = 'https://new-agent.example.test';
        await render();
        await editField('assistant.serverUrl', nextAddress);
        expect(setServerConfig).toHaveBeenLastCalledWith(nextAddress, '');

        await verify('server');
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        await pressRow('assistant.token');
        expect(input('assistant.token').props.value).toBe('');
        await enter('assistant.token', 'replacement-token');
        await confirm();
        expect(setServerConfig).toHaveBeenLastCalledWith(nextAddress, 'replacement-token');
        await verify('server');
        expect(AssistantClient.testConnection).toHaveBeenCalledWith(nextAddress, 'replacement-token');
    });

    it('确认完整配置链接时直接保存链接中的地址和令牌', async () => {
        const nextAddress = 'https://new-agent.example.test';
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue(`${nextAddress}?token=replacement-token`);
        await render();
        await pressRow('assistant.pasteConfigBar');

        expect(input('assistant.serverUrl').props.value).toBe(nextAddress);
        await confirm();

        expect(setServerConfig).toHaveBeenCalledWith(nextAddress, 'replacement-token');
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
    });

    it('粘贴其他服务端的纯地址时，令牌默认留空', async () => {
        const nextAddress = 'https://new-agent.example.test';
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue(nextAddress);
        await render();
        await pressRow('assistant.pasteConfigBar');

        expect(input('assistant.token').props.value).toBe('');
        await confirm();
        expect(setServerConfig).toHaveBeenLastCalledWith(nextAddress, '');
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
    });

    it('首次设置云端同步时账号可先保存，完成其他字段后可单独验证', async () => {
        useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
        savedCloudPassword = null;
        await render();
        await editField('settings.cloudProvider.webdav.username', 'test-account');
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: '', username: 'test-account' }, '');

        await editField('settings.cloudProvider.webdav.password', cloudPassword);
        await editField('settings.cloudProvider.webdav.serverAddress', cloudAddress);
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: cloudAddress, username: 'test-account' }, cloudPassword);
        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();

        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(saveWebDavConnection).toHaveBeenCalledTimes(3);
    });

    it('更换云端地址须确认清理缓存，确认后直接保存新地址并清空旧密码', async () => {
        const nextAddress = 'https://new-cloud.example.test/dav/';
        await render();
        await editField('settings.cloudProvider.webdav.serverAddress', nextAddress);
        expect(sheet().findAllByType(SettingsFieldInput)).toHaveLength(0);
        expect(syncService.clearCache).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        await confirm();

        expect(syncService.clearCache).toHaveBeenCalledWith({ includeUnsynced: true });
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: nextAddress, username: 'test-account' }, '');
        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();

        await editField('settings.cloudProvider.webdav.password', 'replacement-password');
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: nextAddress, username: 'test-account' }, 'replacement-password');
        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
    });

    it('云端验证失败不会回写或恢复保存的设置', async () => {
        jest.mocked(WebDavProvider.prototype.listFiles).mockRejectedValueOnce(
            Object.assign(new Error('Unauthorized'), { status: 401 }),
        );
        await render();
        await editField('settings.cloudProvider.webdav.password', 'replacement-password');
        expect(saveWebDavConnection).toHaveBeenCalledTimes(1);
        await verify('cloud');

        expect(saveWebDavConnection).toHaveBeenCalledTimes(1);
        await pressRow('settings.cloudProvider.webdav.password');
        expect(input('settings.cloudProvider.webdav.password').props.value).toBe('replacement-password');
    });
});
