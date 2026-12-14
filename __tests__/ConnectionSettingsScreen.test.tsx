import React from 'react';
import ReactTestRenderer, { act } from 'react-test-renderer';
import { Text } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { fetch } from 'expo/fetch';
import { SettingsFieldInput, SettingsGroup, SettingsGroupLabel, SettingsPrimaryButton, SettingsRow } from '../src/components/settings';
import { SettingsEditSheet } from '../src/components/settings/SettingsEditSheet';
import { ChatHeader } from '../src/components/ChatHeader';
import i18n from '../src/i18n';
import { ConnectionSettingsScreen } from '../src/screens/ConnectionSettingsScreen';
import { AssistantClient } from '../src/services/AssistantClient';
import { cloudService } from '../src/services/CloudService';
import { flashNoteService } from '../src/services/FlashNoteService';
import { fsService } from '../src/services/FileSystemService';
import { shadowFileService } from '../src/services/ShadowFileService';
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
            serverToken: agentToken,
            setServerConfig,
        });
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
        expect(setServerConfig).not.toHaveBeenCalled();
        expect(saveWebDavConnection).not.toHaveBeenCalled();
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
            expect(setServerConfig).not.toHaveBeenCalled();
            expect(connect).not.toHaveBeenCalled();
            await act(async () => sheet().props.onClose());
        }
    });

    it('无协议头时公网域名补全 https，内网和 Tailscale 地址补全 http', async () => {
        await render();
        await editField('assistant.serverUrl', 'agent.example.com:8443/gateway/');
        expect(setServerConfig).toHaveBeenLastCalledWith('https://agent.example.com:8443/gateway', '');

        await editField('assistant.serverUrl', '192.168.1.10:1999');
        expect(setServerConfig).toHaveBeenLastCalledWith('http://192.168.1.10:1999', '');

        await editField('assistant.serverUrl', '100.64.0.8:1999');
        expect(setServerConfig).toHaveBeenLastCalledWith('http://100.64.0.8:1999', '');
    });

    it('输入无效服务地址提示错误且允许清空地址', async () => {
        await render();
        await editField('assistant.serverUrl', 'hello');
        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(1);
        expect(sheet().props.error).toBe(i18n.t('assistant.invalidServerUrl'));
        expect(setServerConfig).not.toHaveBeenCalled();

        await enter('assistant.serverUrl', '   ');
        await confirm();
        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(setServerConfig).toHaveBeenLastCalledWith('', '');
    });

    it('粘贴公网明文配置链接在组内报错且不打开编辑弹窗', async () => {
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue('http://agent.example.com?token=leaked');
        await render();
        await pressRow('assistant.pasteConfigBar');

        expect(renderer.root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        const alerts = renderer.root.findAllByType(Text)
            .filter(node => node.props.accessibilityRole === 'alert')
            .map(node => node.props.children);
        expect(alerts).toContain(i18n.t('assistant.publicHttpsRequired'));
        expect(setServerConfig).not.toHaveBeenCalled();
    });

    it('旧公网明文配置点击验证走真实 testConnection 报错且不发出网络请求', async () => {
        jest.mocked(AssistantClient.testConnection).mockRestore();
        useAssistantStore.setState({
            serverUrl: 'http://legacy-public.example.com',
            serverToken: 'saved-token',
        });
        await render();
        await verify('server');

        const alerts = renderer.root.findAllByType(Text)
            .filter(node => node.props.accessibilityRole === 'alert')
            .map(node => node.props.children);
        expect(alerts).toContain(i18n.t('assistant.publicHttpsRequired'));
        expect(fetch).not.toHaveBeenCalled();
    });

    it('已保存地址含大写主机名或默认端口时，仅修改令牌或粘贴等价地址均保留令牌', async () => {
        useAssistantStore.setState({
            serverUrl: 'https://Agent.Example.Test:443/',
            serverToken: agentToken,
        });
        await render();
        await editField('assistant.token', 'replacement-token');
        expect(setServerConfig).toHaveBeenLastCalledWith('https://agent.example.test', 'replacement-token');

        await act(async () => renderer.unmount());
        useAssistantStore.setState({
            serverUrl: 'https://Agent.Example.Test:443/',
            serverToken: agentToken,
        });
        jest.mocked(Clipboard.getStringAsync).mockResolvedValue('https://agent.example.test');
        await render();
        await pressRow('assistant.pasteConfigBar');
        expect(input('assistant.serverUrl').props.value).toBe('https://agent.example.test');
        await confirm();
        expect(setServerConfig).toHaveBeenLastCalledWith('https://agent.example.test', agentToken);
    });
});
