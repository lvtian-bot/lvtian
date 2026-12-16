import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { Alert, Text, TouchableOpacity } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { fetch } from 'expo/fetch';
import { SettingsFieldInput, SettingsGroup, SettingsGroupLabel, SettingsPrimaryButton, SettingsRow, SettingsSheet } from '../src/components/settings';
import { SettingsEditSheet } from '../src/components/settings/SettingsEditSheet';
import { ChatHeader } from '../src/components/ChatHeader';
import i18n from '../src/i18n';
import { ConnectionSettingsScreen } from '../src/screens/ConnectionSettingsScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { cloudService } from '../src/services/CloudService';
import { ConnectionConfigError } from '../src/services/connectionConfig';
import { formatShortFingerprint } from '../src/services/deviceKeyCrypto';
import { flashNoteService } from '../src/services/FlashNoteService';
import { fsService } from '../src/services/FileSystemService';
import { shadowFileService } from '../src/services/ShadowFileService';
import { syncService } from '../src/services/SyncService';
import { WebDavProvider } from '../src/services/WebDavProvider';
import { readWebDavPassword, saveWebDavConnection } from '../src/services/webDavCredentials';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { useSettingsStore } from '../src/store/useSettingsStore';

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-clipboard', () => ({ getStringAsync: jest.fn(), setStringAsync: jest.fn() }));
jest.mock('../src/services/webDavCredentials', () => ({
    readWebDavPassword: jest.fn(),
    saveWebDavConnection: jest.fn(),
}));

const agentAddress = 'https://agent.example.test';
const cloudAddress = 'https://cloud.example.test/dav/';
const agentPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleTestKeyMaterial0000000000000000000 lvtian-mobile';
const agentFingerprint = 'SHA256:examplefingerprint0123456789abcdefghijklmno';
const nextPublicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINextRegeneratedKeyMaterial1111111111111111 lvtian-mobile';
const nextFingerprint = 'SHA256:nextfingerprint0123456789abcdefghijklmnop';
const cloudPassword = 'test-password';

describe('绿天连接设置', () => {
    let renderer: ReactTestRenderer.ReactTestRenderer;
    let savedCloudPassword: string | null;
    const setServerUrl = jest.fn(async (url: string) => {
        useAssistantStore.setState({ serverUrl: url });
    });
    const regenerateDeviceKey = jest.fn(async () => {
        useAssistantStore.setState({ devicePublicKey: nextPublicKey, deviceKeyFingerprint: nextFingerprint });
        return { publicKey: nextPublicKey, fingerprint: nextFingerprint };
    });
    const connect = jest.fn();

    const render = async (companion?: React.ReactNode) => {
        await act(async () => {
            renderer = ReactTestRenderer.create(<><ConnectionSettingsScreen />{companion}</>);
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
            devicePublicKey: agentPublicKey,
            deviceKeyFingerprint: agentFingerprint,
            setServerUrl,
            regenerateDeviceKey,
        });
        jest.mocked(Clipboard.setStringAsync).mockResolvedValue(true);
        useSettingsStore.setState({
            assistantDisplayName: undefined,
            cloudProvider: 'webdav',
            webDavConfig: { server: cloudAddress, username: 'test-account' },
        });
        savedCloudPassword = cloudPassword;
        jest.mocked(readWebDavPassword).mockImplementation(async () => savedCloudPassword);
        jest.mocked(saveWebDavConnection).mockImplementation(async (config, nextPassword, beforeCommit) => {
            await beforeCommit?.();
            savedCloudPassword = nextPassword;
            useSettingsStore.setState({ webDavConfig: config, cloudProvider: 'webdav' });
        });
        jest.spyOn(AssistantClient, 'testConnection').mockResolvedValue({ success: true, message: '' });
        jest.spyOn(AssistantClient, 'getInstance').mockReturnValue({ connect } as unknown as AssistantClient);
        jest.spyOn(WebDavProvider.prototype, 'listFiles').mockResolvedValue([]);
        jest.spyOn(cloudService, 'initProvider').mockResolvedValue(undefined);
        jest.spyOn(fsService, 'exists').mockResolvedValue(false);
        jest.spyOn(fsService, 'deleteFile').mockResolvedValue(undefined);
        jest.spyOn(shadowFileService, 'deleteShadow').mockResolvedValue(undefined);
        jest.spyOn(flashNoteService, 'syncAll').mockResolvedValue(undefined);
        jest.spyOn(syncService, 'clearCache').mockResolvedValue(undefined);
    });

    afterEach(async () => {
        if (renderer) await act(async () => renderer.unmount());
        jest.restoreAllMocks();
    });

    it.each([
        ['assistant.serverUrl', false],
        ['settings.cloudProvider.webdav.serverAddress', false],
        ['settings.cloudProvider.webdav.username', false],
        ['settings.cloudProvider.webdav.password', true],
    ])('点击 %s 只显示对应输入框', async (label, secure) => {
        await render();
        await pressRow(label);

        expect(Boolean(input(label).props.secure)).toBe(secure);
        expect(sheet().findAllByType(SettingsRow)).toHaveLength(0);
    });

    it('确认服务地址后立即保存该项并保留设备公钥，重新打开仍能读到修改', async () => {
        const nextAddress = 'https://replacement-agent.example.test';
        await render();
        await editField('assistant.serverUrl', nextAddress);

        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(setServerUrl).toHaveBeenCalledWith(nextAddress);
        expect(regenerateDeviceKey).not.toHaveBeenCalled();
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        expect(connect).toHaveBeenCalledWith(true);

        await act(async () => renderer.unmount());
        await render();
        const urlRow = renderer.root.findAllByType(SettingsRow).find(item => item.props.title === i18n.t('assistant.serverUrl'));
        const keyRow = renderer.root.findAllByType(SettingsRow).find(item => item.props.title === i18n.t('assistant.devicePublicKey'));
        expect(urlRow?.props.value).toBe(nextAddress);
        expect(keyRow?.props.value).toBe(formatShortFingerprint(agentFingerprint));
    });

    it('改名独立成卡片，服务端和云端两组仍各有一个验证操作', async () => {
        await render();
        const labels = renderer.root.findAllByType(SettingsGroupLabel);
        expect(labels.map(label => [label.props.children, label.props.plain])).toEqual([
            ['服务端连接', true], ['云端同步', true],
        ]);
        const [renameGroup, ...groups] = renderer.root.findAllByType(SettingsGroup);
        expect(renameGroup.findByType(SettingsRow).props.title).toBe('重命名');
        expect(groups).toHaveLength(2);
        expect(groups.map(group => {
            const action = group.findByType(SettingsPrimaryButton);
            return [action.props.label, action.props.appearance];
        })).toEqual([['验证', 'row'], ['验证', 'row']]);
    });

    it('详情卡片显示已有名称，取消不改名，保存立即同步主聊天且不会重连', async () => {
        useSettingsStore.getState().setAssistantDisplayName('原来的名字');
        await render(<ChatHeader onOpenWorkRecords={jest.fn()} />);
        const renameRow = () => renderer.root.findAllByType(SettingsRow).find(row => row.props.title === '重命名')!;
        const chatName = () => renderer.root.findAllByProps({ testID: 'chat-work-records-entry' })[0].props.accessibilityLabel;
        expect(renameRow().props.value).toBe('原来的名字');
        await pressRow('common.rename');
        expect(input('common.enterNewName').props.value).toBe('原来的名字');
        await enter('common.enterNewName', '未保存');
        await act(async () => sheet().props.onClose());
        expect(chatName()).toBe('原来的名字');

        await pressRow('common.rename');
        await enter('common.enterNewName', '  青鸟  ');
        await confirm();
        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(renameRow().props.value).toBe('青鸟');
        expect(chatName()).toBe('青鸟');

        await pressRow('common.rename');
        await enter('common.enterNewName', '   ');
        await confirm();
        expect(renameRow().props.value).toBe('绿天');
        expect(chatName()).toBe('绿天');
        expect(connect).not.toHaveBeenCalled();
        expect(setServerUrl).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
    });

    it('验证服务端和云端的已保存配置，无需重复保存或重连', async () => {
        useAssistantStore.setState({ connectionState: 'connected' });
        await render();
        await verify('server');
        await verify('cloud');

        expect(AssistantClient.testConnection).toHaveBeenCalledWith(agentAddress, agentFingerprint);
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(setServerUrl).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
    });

    it('设备公钥获批后验证连接成功会立即触发重连，验证失败时不重连', async () => {
        useAssistantStore.setState({
            connectionState: 'error',
            connectionErrorKind: 'auth',
        });
        jest.mocked(AssistantClient.testConnection).mockResolvedValueOnce({
            success: false,
            message: i18n.t('assistant.keyUnauthorized'),
        });
        await render();
        await verify('server');
        expect(connect).not.toHaveBeenCalled();

        await verify('server');
        expect(connect).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledWith(true);

        connect.mockClear();
        await act(async () => {
            useAssistantStore.setState({ connectionState: 'disconnected', connectionErrorKind: null });
        });
        await verify('server');
        expect(connect).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledWith(true);
    });

    it('服务地址或设备密钥未就绪时验证直接提示错误而不发起连接测试', async () => {
        useAssistantStore.setState({ serverUrl: '' });
        await render();
        await verify('server');
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        expect(renderer.root.findAllByType(Text).some(n => n.props.children === i18n.t('assistant.urlRequired'))).toBe(true);

        await act(async () => {
            useAssistantStore.setState({ serverUrl: agentAddress, devicePublicKey: '', deviceKeyFingerprint: '' });
        });
        await verify('server');
        expect(AssistantClient.testConnection).not.toHaveBeenCalled();
        expect(renderer.root.findAllByType(Text).some(n => n.props.children === i18n.t('assistant.keyRequired'))).toBe(true);
    });

    it('展示与复制设备公钥，并在二次确认后重新生成密钥且提示写失败', async () => {
        const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
        await render();

        await pressRow('assistant.copyPublicKey');
        expect(Clipboard.setStringAsync).toHaveBeenCalledWith(agentPublicKey);

        await pressRow('assistant.devicePublicKey');
        const publicKeySheet = () => renderer.root.findByType(SettingsSheet);
        expect(publicKeySheet().props.visible).toBe(true);
        expect(publicKeySheet().findAllByType(Text).map(n => n.props.children)).toEqual(
            expect.arrayContaining([i18n.t('assistant.publicKeyHint'), agentPublicKey]),
        );

        const regenBtn = publicKeySheet().findAllByType(TouchableOpacity)
            .find(btn => btn.props.accessibilityLabel === i18n.t('assistant.regenerateKey'));
        expect(regenBtn).toBeDefined();
        await act(async () => { regenBtn!.props.onPress(); });
        expect(alert).toHaveBeenCalledWith(
            i18n.t('assistant.regenerateKeyTitle'),
            i18n.t('assistant.regenerateKeyDesc'),
            expect.any(Array),
        );
        expect(regenerateDeviceKey).not.toHaveBeenCalled();

        const buttons = alert.mock.calls[0]?.[2] ?? [];
        const confirmBtn = buttons.find(b => b.style === 'destructive');
        await act(async () => { await confirmBtn?.onPress?.(); });
        expect(regenerateDeviceKey).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledWith(true);

        regenerateDeviceKey.mockRejectedValueOnce(new ConnectionConfigError('credentials_write_failed'));
        await act(async () => { regenBtn!.props.onPress(); });
        const retryConfirmBtn = alert.mock.calls[1]?.[2]?.find(b => b.style === 'destructive');
        await act(async () => { await retryConfirmBtn?.onPress?.(); });
        expect(renderer.root.findAllByType(Text).some(n => n.props.children === i18n.t('assistant.saveFailed'))).toBe(true);
    });

    it('首次设置云端同步时账号可先保存，完成其他字段后可单独验证', async () => {
        useSettingsStore.setState({ cloudProvider: 'none', webDavConfig: { server: '', username: '' } });
        savedCloudPassword = null;
        await render();
        await editField('settings.cloudProvider.webdav.username', 'test-account');
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: '', username: 'test-account' }, '', undefined);

        await editField('settings.cloudProvider.webdav.password', cloudPassword);
        await editField('settings.cloudProvider.webdav.serverAddress', cloudAddress);
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: cloudAddress, username: 'test-account' }, cloudPassword, undefined);
        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();

        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
        expect(saveWebDavConnection).toHaveBeenCalledTimes(3);
    });

    it('更换云端地址须确认清理缓存，确认后直接保存新地址并清空旧密码', async () => {
        const nextAddress = 'https://new-cloud.example.test/dav/';
        await render();
        await editField('settings.cloudProvider.webdav.serverAddress', nextAddress);
        expect(sheet().findAllByType(Text).map(item => item.props.children)).toContain(
            '切换前会先将未同步的闪念上传到原位置，再清除本机的闪念缓存。确认切换吗？',
        );
        expect(sheet().findAllByType(SettingsFieldInput)).toHaveLength(0);
        expect(syncService.clearCache).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        await confirm();

        expect(syncService.clearCache).not.toHaveBeenCalled();
        expect(fsService.deleteFile).toHaveBeenCalledWith('flash_notes.md', { fileOnly: true });
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: nextAddress, username: 'test-account' }, '', expect.any(Function));
        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).not.toHaveBeenCalled();

        await editField('settings.cloudProvider.webdav.password', 'replacement-password');
        expect(saveWebDavConnection).toHaveBeenLastCalledWith({ server: nextAddress, username: 'test-account' }, 'replacement-password', undefined);
        await verify('cloud');
        expect(WebDavProvider.prototype.listFiles).toHaveBeenCalledWith('');
    });

    it('同地址改账号可以取消，确认时同步失败仍保留原账号', async () => {
        await render();
        await editField('settings.cloudProvider.webdav.username', 'another-account');
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        expect(sheet().findAllByType(SettingsFieldInput)).toHaveLength(0);
        await act(async () => sheet().props.onClose());
        expect(input('settings.cloudProvider.webdav.username').props.value).toBe('another-account');
        expect(fsService.deleteFile).not.toHaveBeenCalled();
        await confirm();
        jest.mocked(fsService.exists).mockResolvedValue(true);
        jest.spyOn(shadowFileService, 'getShadow').mockResolvedValue(null);
        await confirm();
        expect(sheet().props.error).toBe('闪念尚未同步，已暂停切换。请先在原位置完成同步。');
        expect(useSettingsStore.getState().webDavConfig.username).toBe('test-account');
        expect(saveWebDavConnection).not.toHaveBeenCalled();
        expect(fsService.deleteFile).not.toHaveBeenCalled();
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

    it('拦截公网明文 HTTP/WS 并保持弹窗打开，不保存也不重连', async () => {
        await render();
        for (const badUrl of ['http://agent.example.com', 'ws://192.0.2.1:1999']) {
            await editField('assistant.serverUrl', badUrl);
            expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(1);
            expect(sheet().props.error).toBe(i18n.t('assistant.publicHttpsRequired'));
            expect(setServerUrl).not.toHaveBeenCalled();
            expect(connect).not.toHaveBeenCalled();
            await act(async () => sheet().props.onClose());
        }
    });

    it('无协议头时公网域名补全 https，内网和 Tailscale 地址补全 http', async () => {
        await render();
        await editField('assistant.serverUrl', 'agent.example.com:8443/gateway/');
        expect(setServerUrl).toHaveBeenLastCalledWith('https://agent.example.com:8443/gateway');

        await editField('assistant.serverUrl', '192.168.1.10:1999');
        expect(setServerUrl).toHaveBeenLastCalledWith('http://192.168.1.10:1999');

        await editField('assistant.serverUrl', '100.64.0.8:1999');
        expect(setServerUrl).toHaveBeenLastCalledWith('http://100.64.0.8:1999');
    });

    it('输入无效服务地址提示错误且允许清空地址', async () => {
        await render();
        await editField('assistant.serverUrl', 'hello');
        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(1);
        expect(sheet().props.error).toBe(i18n.t('assistant.invalidServerUrl'));
        expect(setServerUrl).not.toHaveBeenCalled();

        await enter('assistant.serverUrl', '   ');
        await confirm();
        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(setServerUrl).toHaveBeenLastCalledWith('');
    });

    it('旧公网明文配置点击验证走真实 testConnection 报错且不发出网络请求', async () => {
        jest.mocked(AssistantClient.testConnection).mockRestore();
        useAssistantStore.setState({
            serverUrl: 'http://legacy-public.example.com',
            deviceKeyFingerprint: agentFingerprint,
        });
        await render();
        await verify('server');

        const alerts = renderer.root.findAllByType(Text)
            .filter(node => node.props.accessibilityRole === 'alert')
            .map(node => node.props.children);
        expect(alerts).toContain(i18n.t('assistant.publicHttpsRequired'));
        expect(fetch).not.toHaveBeenCalled();
    });

    it('已保存地址含大写主机名或默认端口时，输入等价地址仍保留设备公钥指纹并保存规范化地址', async () => {
        useAssistantStore.setState({
            serverUrl: 'https://Agent.Example.Test:443/',
            devicePublicKey: agentPublicKey,
            deviceKeyFingerprint: agentFingerprint,
        });
        await render();
        await editField('assistant.serverUrl', 'https://agent.example.test');
        expect(setServerUrl).toHaveBeenLastCalledWith('https://agent.example.test');
        expect(useAssistantStore.getState().deviceKeyFingerprint).toBe(agentFingerprint);
    });
});
