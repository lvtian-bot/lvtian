import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import * as Clipboard from 'expo-clipboard';
import { SettingsFieldInput, SettingsRow } from '../src/components/settings';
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
    const pressRow = async (label: string, insideSheet = false) => {
        const scope = insideSheet ? sheet() : renderer.root;
        const row = scope.findAllByType(SettingsRow).find(item => item.props.title === i18n.t(label));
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

        expect(input(label).props.secure).toBe(secure);
        expect(sheet().findAllByType(SettingsRow)).toHaveLength(0);
    });

    it('修改访问令牌时使用已保存的服务地址进行验证', async () => {
        await render();
        await pressRow('assistant.token');
        await enter('assistant.token', 'replacement-token');
        await confirm();

        expect(AssistantClient.testConnection).toHaveBeenCalledWith(agentAddress, 'replacement-token');
        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, 'replacement-token');
        expect(connect).toHaveBeenCalledWith(true);
    });

    it('第一次手动设置服务端时逐项填写，填写完毕才验证保存', async () => {
        useAssistantStore.setState({ serverUrl: '', serverToken: '' });
        await render();
        await pressRow('assistant.serverUrl');
        await enter('assistant.serverUrl', agentAddress);
        await confirm();

        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        await enter('assistant.token', agentToken);
        await confirm();

        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, agentToken);
    });

    it('粘贴完整配置链接后只显示一个输入框，确认时同时验证地址和令牌', async () => {
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue(`${agentAddress}?token=${agentToken}`);
        useAssistantStore.setState({ serverUrl: '', serverToken: '' });
        await render();
        await pressRow('assistant.pasteConfigBar');

        expect(input('assistant.serverUrl').props.value).toBe(agentAddress);
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        await confirm();

        expect(setServerConfig).toHaveBeenCalledWith(agentAddress, agentToken);
    });

    it('第一次设置云端同步时逐项填写，填写完毕才验证保存', async () => {
        useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
        jest.mocked(readWebDavPassword).mockResolvedValue(null);
        await render();
        await pressRow('settings.cloudProvider.webdav.username');
        await enter('settings.cloudProvider.webdav.username', 'test-account');
        await confirm();
        await enter('settings.cloudProvider.webdav.serverAddress', cloudAddress);
        await confirm();

        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();
        await enter('settings.cloudProvider.webdav.password', cloudPassword);
        await confirm();

        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(saveWebDavConnection).toHaveBeenCalledWith({ server: cloudAddress, username: 'test-account' }, cloudPassword);
    });

    it('云端验证失败后可继续修改其他字段，切换服务仍需二次确认', async () => {
        const nextAddress = 'https://cloud.example.test/other-dav/';
        jest.mocked(WebDavProvider.prototype.listFiles).mockRejectedValueOnce(
            Object.assign(new Error('Unauthorized'), { status: 401 }),
        );
        await render();
        await pressRow('settings.cloudProvider.webdav.serverAddress');
        await enter('settings.cloudProvider.webdav.serverAddress', nextAddress);
        await confirm();

        expect(sheet().props.error).toBe(i18n.t('assistant.authFailed'));
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        await pressRow('settings.cloudProvider.webdav.password', true);
        await enter('settings.cloudProvider.webdav.password', 'replacement-password');
        await confirm();

        expect(sheet().findAllByType(SettingsFieldInput)).toHaveLength(0);
        expect(syncService.clearCache).not.toHaveBeenCalled();
        await confirm();

        expect(syncService.clearCache).toHaveBeenCalledWith({ includeUnsynced: true });
        expect(saveWebDavConnection).toHaveBeenCalledWith({ server: nextAddress, username: 'test-account' }, 'replacement-password');
    });
});
