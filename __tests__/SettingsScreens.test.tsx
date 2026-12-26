import React from 'react';
import ReactTestRenderer from 'react-test-renderer';
import { Alert, ScrollView, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getLocales } from 'expo-localization';
import i18n, { refreshAppLanguage } from '../src/i18n';
import * as diagnosticLog from '../src/services/diagnosticLog';
import { SettingsChoice, SettingsFieldInput, SettingsGroup, SettingsGroupLabel, SettingsRow, SettingsToast } from '../src/components/settings';
import { SettingsEditSheet } from '../src/components/settings/SettingsEditSheet';
import { AboutScreen } from '../src/screens/AboutScreen';
import { PermissionInfoScreen } from '../src/screens/PermissionInfoScreen';
import { MeScreen } from '../src/screens/MeScreen';
import { AppSettingsScreen } from '../src/screens/AppSettingsScreen';
import { FlashNoteConfigScreen } from '../src/screens/FlashNoteConfigScreen';
import { setChatNotificationPermission } from '../src/services/chatNotifications';
import { FlashSyncPendingError } from '../src/services/flashNoteLocation';
import { flashNoteService } from '../src/services/FlashNoteService';
import { useAccountUsageStore } from '../src/store/useAccountUsageStore';
import { useSettingsStore } from '../src/store/useSettingsStore';
import { useAssistantStore } from '../src/store/useAssistantStore';
import { theme } from '../src/utils/theme';

const mockNavigate = jest.fn();
let mockLocationAvailable = false;
const mockLocationChange = jest.fn();
const mockLocationRead = jest.fn();
jest.mock('../src/services/locationSync', () => ({
    get locationAvailable() { return mockLocationAvailable; },
    locationSettingsKey: (state: { workspaceScope?: string }) => state.workspaceScope,
    isLocationEnabled: () => mockLocationRead(),
    setLocationEnabled: (enabled: boolean) => mockLocationChange(enabled),
}));
let mockChatNotificationsAvailable = true;

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo-localization', () => ({
    getLocales: jest.fn(() => [{ languageCode: 'zh' }]),
}));

jest.mock('@react-navigation/native', () => {
    const actual = jest.requireActual('@react-navigation/native');
    return {
        ...actual,
        useNavigation: () => ({
            navigate: mockNavigate,
            goBack: jest.fn(),
            setOptions: jest.fn(),
        }),
        useFocusEffect: (callback: () => void | (() => void)) => {
            require('react').useEffect(() => callback(), [callback]);
        },
    };
});

jest.mock('../src/services/chatNotifications', () => ({
    get chatNotificationsAvailable() { return mockChatNotificationsAvailable; },
    setChatNotificationPermission: jest.fn(),
}));

describe('设置页面', () => {
    let currentRenderer: ReactTestRenderer.ReactTestRenderer | undefined;
    const renderMeScreen = () => ReactTestRenderer.create(
        <SafeAreaProvider initialMetrics={{
            frame: { x: 0, y: 0, width: 400, height: 800 },
            insets: { top: 28, right: 0, bottom: 0, left: 0 },
        }}>
            <MeScreen />
        </SafeAreaProvider>
    );

    beforeEach(async () => {
        jest.clearAllMocks();
        mockChatNotificationsAvailable = true;
        mockLocationAvailable = false;
        currentRenderer = undefined;
        await i18n.changeLanguage('zh');
        await ReactTestRenderer.act(async () => {
            useAccountUsageStore.getState().clear();
            useSettingsStore.setState({
                fontSize: 'standard',
                chatAvatarSize: 60,
                assistantDisplayName: undefined,
                themeMode: 'system',
                cloudProvider: 'none',
                webDavConfig: { server: '', username: '' },
            });
            useAssistantStore.setState({
                serverUrl: 'http://192.168.1.100:3000',
                deviceKeyFingerprint: '',
                connectionState: 'connected',
                permissionMode: 'workspace-write',
                agentModelSelection: null,
            });
        });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        if (currentRenderer) {
            await ReactTestRenderer.act(async () => {
                currentRenderer?.unmount();
            });
            currentRenderer = undefined;
        }
    });

    it('闪念设置将三个存储项放在同一组，格式单独成组', async () => {
        await ReactTestRenderer.act(async () => {
            useSettingsStore.getState().setFlashNoteConfig({
                path: 'notes',
                filename: 'flash_notes.md',
                historyFolderPath: 'archive',
                suffix: '',
            });
            useSettingsStore.getState().setWebDavConfig({ flashNoteFolder: 'cloud/flash' });
            currentRenderer = ReactTestRenderer.create(<FlashNoteConfigScreen />);
        });

        const root = currentRenderer!.root;
        const labels = root.findAllByType(SettingsGroupLabel);
        expect(labels.map(label => label.props.children)).toEqual(['存储', '格式']);
        expect(labels.every(label => label.props.plain)).toBe(true);
        const [storageGroup, formatGroup] = root.findAllByType(SettingsGroup);
        expect(StyleSheet.flatten(root.findByType(ScrollView).props.contentContainerStyle)).toMatchObject({ paddingHorizontal: 12 });
        expect(StyleSheet.flatten(storageGroup.findAllByType(View)[0].props.style)).toMatchObject({ borderRadius: 12 });
        const firstSetting = storageGroup.findAllByType(SettingsRow)[0];
        expect(StyleSheet.flatten(firstSetting.findAllByType(View)[0].props.style)).toMatchObject({ paddingHorizontal: 12 });
        expect(storageGroup.findAllByType(SettingsRow).map(row => [row.props.title, row.props.value])).toEqual([
            ['存储位置', 'notes/flash_notes.md'],
            ['归档目录', 'archive'],
            ['闪念笔记文件夹', 'cloud/flash'],
        ]);
        expect(formatGroup.findByType(SettingsRow).props.title).toBe('结尾后缀');
        expect(root.findAllByType(SettingsFieldInput)).toHaveLength(0);
    });

    it.each([
        ['闪念笔记文件夹', 'next'],
        ['归档目录', 'another-history'],
        ['存储位置', 'next.md'],
    ])('已有网盘修改%s需确认，切换失败仍保留原设置', async (title, next) => {
        useSettingsStore.setState({
            cloudProvider: 'webdav', webDavConfig: { server: 'https://cloud.example.test/', username: 'A' },
        });
        const original = useSettingsStore.getState();
        const change = jest.spyOn(flashNoteService, 'changeLocation').mockRejectedValue(new FlashSyncPendingError());
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<FlashNoteConfigScreen />);
        });
        const root = currentRenderer!.root;
        const row = root.findAllByType(SettingsRow).find(item => item.props.title === title)!;
        const sheet = () => root.findByType(SettingsEditSheet);
        await ReactTestRenderer.act(async () => row.props.onPress());
        await ReactTestRenderer.act(async () => sheet().findByType(SettingsFieldInput).props.onChangeText(next));
        await ReactTestRenderer.act(async () => sheet().props.onConfirm());
        expect(change).not.toHaveBeenCalled();
        expect(sheet().findAllByType(SettingsFieldInput)).toHaveLength(0);
        await ReactTestRenderer.act(async () => sheet().props.onConfirm());
        expect(change).toHaveBeenCalledTimes(1);
        expect(sheet().props.error).toBe(i18n.t('settings.switchSyncPending'));
        change.mockRejectedValueOnce(new Error('storage'));
        await ReactTestRenderer.act(async () => sheet().props.onConfirm());
        expect(sheet().props.error).toBe(i18n.t('settings.switchFailed'));
        expect(useSettingsStore.getState().webDavConfig).toEqual(original.webDavConfig);
        expect(useSettingsStore.getState().flashNoteConfig).toEqual(original.flashNoteConfig);
    });

    it('闪念路径弹窗预填当前设置，取消丢弃草稿，保存更新对应设置并触发同步', async () => {
        const sync = jest.spyOn(flashNoteService, 'syncAll').mockResolvedValue(undefined);
        await ReactTestRenderer.act(async () => {
            useSettingsStore.getState().setFlashNoteConfig({
                path: 'notes',
                filename: 'flash_notes.md',
                historyFolderPath: 'archive',
                suffix: 'ending',
            });
            currentRenderer = ReactTestRenderer.create(<FlashNoteConfigScreen />);
        });

        const root = currentRenderer!.root;
        const row = (title: string) => root.findAllByType(SettingsRow).find(item => item.props.title === title)!;
        const editor = () => root.findByType(SettingsEditSheet);
        const input = () => editor().findByType(SettingsFieldInput);
        await ReactTestRenderer.act(async () => row('存储位置').props.onPress());
        expect(input().props.value).toBe('notes/flash_notes.md');
        await ReactTestRenderer.act(async () => input().props.onChangeText('discarded.md'));
        await ReactTestRenderer.act(async () => editor().props.onClose());
        expect(row('存储位置').props.value).toBe('notes/flash_notes.md');
        expect(sync).not.toHaveBeenCalled();

        await ReactTestRenderer.act(async () => row('存储位置').props.onPress());
        expect(input().props.value).toBe('notes/flash_notes.md');
        await ReactTestRenderer.act(async () => input().props.onChangeText('new/main.md'));
        await ReactTestRenderer.act(async () => editor().props.onConfirm());
        expect(root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(row('存储位置').props.value).toBe('new/main.md');
        expect(row('归档目录').props.value).toBe('archive');

        await ReactTestRenderer.act(async () => row('归档目录').props.onPress());
        expect(input().props.value).toBe('archive');
        await ReactTestRenderer.act(async () => input().props.onChangeText('/old//notes/'));
        await ReactTestRenderer.act(async () => editor().props.onConfirm());
        expect(row('归档目录').props.value).toBe('old/notes');
        expect(row('存储位置').props.value).toBe('new/main.md');
        expect(row('结尾后缀').props.value).toBe('ending');
        expect(sync).toHaveBeenCalledTimes(2);
    });

    it('「我」页在头像下方展示三组卡片，云盘文件独立居中，不渲染缓存管理', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = renderMeScreen();
        });

        const root = currentRenderer!.root;
        const allTexts = root.findAllByType(Text).map((node) => node.props.children).flat();

        // 验证主页面核心结构
        expect(allTexts).toContain('绿天');
        const groups = root.findAllByType(SettingsGroup);
        expect(groups.map(group => group.findAllByType(SettingsRow).map(row => row.props.title))).toEqual([
            ['AI 智能体', '连接器'], ['云盘文件'], ['App 设置', '关于'],
        ]);
        expect(groups[1].findByType(SettingsRow).props).toMatchObject({ icon: 'cloud-outline', last: true });
        for (const group of groups) {
            expect(StyleSheet.flatten(group.parent?.props.style).marginBottom).toBe(theme.spacing.s);
        }
        expect(allTexts).not.toContain('云端同步');

        // 验证缓存管理已被彻底移除
        expect(allTexts).not.toContain('本地缓存管理');
        expect(allTexts).not.toContain('缓存管理');
    });

    it('位置开关按工作区恢复，授权拒绝后保持关闭，切换工作区不沿用原开关', async () => {
        mockLocationAvailable = true;
        mockLocationRead.mockResolvedValue(false);
        useAssistantStore.setState({ workspaceScope: 'main' });
        await ReactTestRenderer.act(async () => { currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />); });
        const toggle = () => currentRenderer!.root.findAllByType(Switch)
            .find(row => row.props.accessibilityLabel === '同步位置')!.props;
        expect(toggle().value).toBe(false);
        expect(mockLocationChange).not.toHaveBeenCalled();
        await ReactTestRenderer.act(async () => toggle().onValueChange(true));
        expect(mockLocationChange).toHaveBeenCalledWith(true);
        expect(toggle().value).toBe(false);
        mockLocationRead.mockResolvedValueOnce(true);
        await ReactTestRenderer.act(async () => toggle().onValueChange(true));
        expect(toggle().value).toBe(true);
        await ReactTestRenderer.act(async () => { useAssistantStore.setState({ workspaceScope: 'other' }); });
        expect(toggle().value).toBe(false);
        await ReactTestRenderer.act(async () => { useAssistantStore.setState({ workspaceScope: undefined }); });
        expect(currentRenderer!.root.findAllByType(SettingsRow).some(row => row.props.title === '同步位置')).toBe(false);
    });

    it('头像大小只提供 50、60、70 dp，点选任意档位后立刻收起弹窗', async () => {
        await ReactTestRenderer.act(async () => { currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />); });
        const root = currentRenderer!.root;
        const avatarRow = () => root.findAllByType(SettingsRow).find(node => node.props.title === '主聊天头像大小')!;
        const choices = () => root.findAllByType(SettingsChoice);
        for (const size of [60, 70, 50]) {
            await ReactTestRenderer.act(async () => avatarRow().props.onPress());
            expect(choices().map(node => node.props.title)).toEqual(['50 dp', '60 dp', '70 dp']);
            expect(choices().find(node => node.props.selected)?.props.title).toBe(avatarRow().props.value);
            await ReactTestRenderer.act(async () => choices().find(node => node.props.title === `${size} dp`)!.props.onPress());
            expect(choices()).toHaveLength(0);
            expect(avatarRow().props.value).toBe(`${size} dp`);
        }
    });

    it('语言设置立即切换界面，重新读取本机设置时仍恢复手动选择', async () => {
        await ReactTestRenderer.act(async () => {
            useSettingsStore.getState().setAppLanguage('system');
            currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />);
        });
        const root = currentRenderer!.root;
        const languageRow = (title: string) => root.findAllByType(SettingsRow).find(node => node.props.title === title)!;
        const choices = () => root.findAllByType(SettingsChoice);
        expect(languageRow('界面语言').props.value).toBe('跟随系统');
        await ReactTestRenderer.act(async () => languageRow('界面语言').props.onPress());
        expect(choices().map(node => node.props.title)).toEqual(['跟随系统', '简体中文', 'English']);
        await ReactTestRenderer.act(async () => choices().find(node => node.props.title === 'English')!.props.onPress());
        expect(languageRow('App Language').props.value).toBe('English');
        expect(choices()).toHaveLength(0);
        const saved = await AsyncStorage.getItem('settings-storage');
        expect(JSON.parse(saved ?? '{}').state.appLanguage).toBe('en');
        await ReactTestRenderer.act(async () => {
            useSettingsStore.getState().setAppLanguage('system');
            await AsyncStorage.setItem('settings-storage', saved!);
            await useSettingsStore.persist.rehydrate();
        });
        expect(languageRow('App Language').props.value).toBe('English');

        await ReactTestRenderer.act(async () => languageRow('App Language').props.onPress());
        expect(choices().find(node => node.props.selected)?.props.title).toBe('English');
        await ReactTestRenderer.act(async () => choices().find(node => node.props.title === 'Follow System')!.props.onPress());
        expect(languageRow('界面语言').props.value).toBe('跟随系统');
        jest.mocked(getLocales).mockReturnValueOnce([{ ...getLocales()[0], languageCode: 'en' }]);
        await ReactTestRenderer.act(async () => refreshAppLanguage());
        expect(languageRow('App Language').props.value).toBe('Follow System');
    });

    it('在 App 设置中直接显示两个通知开关，使用与其他设置页一致的深色分组标题', async () => {
        await ReactTestRenderer.act(async () => {
            useSettingsStore.setState({ chatNotificationsEnabled: false, chatNotificationPreview: true });
            currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />);
        });

        const root = currentRenderer!.root;
        const labels = root.findAllByType(SettingsGroupLabel);
        expect(labels.map(label => label.props.children)).toEqual(['阅读与显示', '通知']);
        expect(labels.every(label => label.props.plain)).toBe(true);
        const [, notificationGroup] = root.findAllByType(SettingsGroup);
        const [enabled, preview] = notificationGroup.findAllByType(Switch);
        expect([enabled.props.accessibilityLabel, preview.props.accessibilityLabel]).toEqual(['消息通知', '显示消息预览']);
        expect([enabled.props.value, preview.props.value]).toEqual([false, true]);
        const switchColors = { false: theme.colors.border, true: theme.colors.primary };
        expect([enabled.props.trackColor, preview.props.trackColor]).toEqual([switchColors, switchColors]);
        await ReactTestRenderer.act(async () => enabled.props.onValueChange(true));
        expect(setChatNotificationPermission).toHaveBeenCalledWith(true);
        await ReactTestRenderer.act(async () => preview.props.onValueChange(false));
        expect(useSettingsStore.getState().chatNotificationPreview).toBe(false);
        expect(preview.props.value).toBe(false);
    });

    it('推送模块不可用时，App 设置不显示通知分组或开关', async () => {
        mockChatNotificationsAvailable = false;
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />);
        });
        const root = currentRenderer!.root;
        expect(root.findByType(SettingsGroupLabel).props.children).toBe('阅读与显示');
        expect(root.findAllByType(Switch)).toHaveLength(0);
    });

    it('MeScreen 不再显示日志导出入口，关于保持为卡片最后一行', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = renderMeScreen();
        });
        const rows = currentRenderer!.root.findAllByType(SettingsRow);
        expect(rows.some(row => row.props.title === '导出连接日志' || row.props.title === '导出诊断日志')).toBe(false);
        const about = rows.find(row => row.props.title === '关于');
        expect(about).toBeDefined();
        expect(about!.props.last).toBe(true);
    });

    it.each([
        { language: 'zh', titles: ['网络访问', '本地文件', '麦克风', '通知'], retired: /缓存管理/ },
        { language: 'en', titles: ['Network access', 'Local files', 'Microphone', 'Notifications'], retired: /Cache Manager/ },
    ])('权限说明以 $language 显示现有用途和 Android 定位频率', async ({ language, titles, retired }) => {
        mockLocationAvailable = true;
        await i18n.changeLanguage(language);
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<PermissionInfoScreen />);
        });

        const texts = currentRenderer!.root.findAllByType(Text).map(node => node.props.children);
        expect(texts.filter(text => titles.includes(text))).toEqual(titles);
        expect(texts).toContain(i18n.t('phoneContext.location'));
        expect(texts).toContain(i18n.t('phoneContext.locationHint'));
        for (const key of ['network', 'files', 'microphone', 'notifications']) {
            const descriptionKey = `about.permissions.${key}.description`;
            expect(i18n.exists(descriptionKey, { lng: language, fallbackLng: false })).toBe(true);
            expect(texts).toContain(i18n.t(descriptionKey));
        }
        expect(texts.join(' ')).not.toMatch(retired);
    });

    it('AboutScreen 在应用信息下方提供导出诊断日志，直接保存本地存储并展示反馈', async () => {
        jest.useFakeTimers();
        try {
            useAssistantStore.setState({ connectionState: 'disconnected', serverUrl: '' });
            const exportSpy = jest.spyOn(diagnosticLog, 'exportDiagnosticLogToFile');
            const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});

            await ReactTestRenderer.act(async () => {
                currentRenderer = ReactTestRenderer.create(<AboutScreen />);
            });

            const root = currentRenderer!.root;
            const exportRow = root
                .findAllByType(TouchableOpacity)
                .find(node => node.findAllByType(Text).some(text => text.props.children === '导出诊断日志'));
            expect(exportRow).toBeDefined();

            exportSpy.mockResolvedValueOnce({
                status: 'saved',
                fileName: 'lvtian-diagnostics-20261122-173000.txt',
                uri: 'content://saved/log.txt',
            });
            await ReactTestRenderer.act(async () => {
                await exportRow!.props.onPress();
            });
            expect(alertSpy).not.toHaveBeenCalled();
            const toastComp = root.findByType(SettingsToast);
            expect(toastComp.props.message).toBe('文件已保存为：lvtian-diagnostics-20261122-173000.txt');

            exportSpy.mockResolvedValueOnce({ status: 'cancelled' });
            await ReactTestRenderer.act(async () => {
                await exportRow!.props.onPress();
            });
            expect(alertSpy).not.toHaveBeenCalled();

            exportSpy.mockResolvedValueOnce({ status: 'error', code: 'DOWNLOADS_FOLDER_RESTRICTED' });
            await ReactTestRenderer.act(async () => {
                await exportRow!.props.onPress();
            });
            expect(alertSpy).toHaveBeenLastCalledWith(
                '导出诊断日志失败',
                expect.stringContaining('新建子文件夹'),
            );

            exportSpy.mockResolvedValueOnce({ status: 'error', code: 'EXPORT_FAILED' });
            await ReactTestRenderer.act(async () => {
                await exportRow!.props.onPress();
            });
            expect(alertSpy).toHaveBeenLastCalledWith('导出诊断日志失败', '诊断日志导出失败，请重试');
        } finally {
            await ReactTestRenderer.act(async () => {
                jest.runOnlyPendingTimers();
            });
            jest.useRealTimers();
        }
    });

    it('MeScreen 点击各选项能正确导航至对应二级页面', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = renderMeScreen();
        });

        const root = currentRenderer!.root;
        const pressables = root.findAll((node) => typeof node.props.onPress === 'function');

        // 点击 App 设置条目
        const appSettingsItem = pressables.find((p) => {
            const texts = p.findAllByType(Text).flatMap((n) => n.props.children);
            return texts.some((t) => typeof t === 'string' && t.includes('App 设置'));
        });
        expect(appSettingsItem).toBeDefined();

        await ReactTestRenderer.act(async () => {
            appSettingsItem!.props.onPress();
        });
        expect(mockNavigate).toHaveBeenCalledWith('AppSettings');

        // 点击 AI 智能体条目
        const agentConfigItem = pressables.find((p) => {
            const texts = p.findAllByType(Text).flatMap((n) => n.props.children);
            return texts.some((t) => typeof t === 'string' && t.includes('AI 智能体'));
        });
        expect(agentConfigItem).toBeDefined();

        await ReactTestRenderer.act(async () => {
            agentConfigItem!.props.onPress();
        });
        expect(mockNavigate).toHaveBeenCalledWith('AgentConfig');

        // 「我」页保持整块名称与状态一起进入绿天详情，不在本页弹出改名。
        const serverConfigItem = pressables.find(p => p.findAllByType(Text).some(node => node.props.children === '绿天'));
        expect(root.findAllByType(SettingsEditSheet)).toHaveLength(0);
        expect(serverConfigItem).toBeDefined();

        await ReactTestRenderer.act(async () => {
            serverConfigItem!.props.onPress();
        });
        expect(mockNavigate).toHaveBeenCalledWith('ConnectionSettings');
        expect(root.findAllByType(SettingsEditSheet)).toHaveLength(0);
    });

    it('MeScreen 不再单列「订阅与余额」，也不在进入时请求用量', async () => {
        const { fetch: mockExpoFetch } = require('expo/fetch') as { fetch: jest.Mock };
        await ReactTestRenderer.act(async () => {
            useAssistantStore.setState({
                serverUrl: 'https://agent.example.com',
                deviceKeyFingerprint: 'SHA256:test-key',
                connectionState: 'connected',
            });
            currentRenderer = renderMeScreen();
        });
        expect(mockExpoFetch).not.toHaveBeenCalled();
        const titles = currentRenderer!.root.findAllByType(SettingsRow).map(row => row.props.title);
        expect(titles).not.toContain('订阅与余额');
        expect(titles).toContain('AI 智能体');
    });

    it('外观默认跟随系统，手动选择深色后可以恢复跟随系统', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />);
        });
        const root = currentRenderer!.root;
        const row = () => root.findAllByType(SettingsRow).find(node => node.props.title === '外观')!;
        expect(row().props.value).toBe('跟随系统');
        await ReactTestRenderer.act(async () => { row().props.onPress(); });
        const choices = () => root.findAllByType(SettingsChoice);
        expect(choices().map(item => item.props.title)).toEqual(['跟随系统', '浅色', '深色']);
        await ReactTestRenderer.act(async () => { choices()[2].props.onPress(); });
        expect(useSettingsStore.getState().themeMode).toBe('dark');
        expect(row().props.value).toBe('深色');
        await ReactTestRenderer.act(async () => { choices()[0].props.onPress(); });
        expect(useSettingsStore.getState().themeMode).toBe('system');
    });

    it('AppSettingsScreen 提供小/默认/大三档调节并联动 store', async () => {
        await ReactTestRenderer.act(async () => {
            currentRenderer = ReactTestRenderer.create(<AppSettingsScreen />);
        });

        const root = currentRenderer!.root;
        const allTexts = root.findAllByType(Text).map((node) => node.props.children).flat();

        expect(allTexts).toContain('阅读与显示');
        expect(allTexts).toContain('字体大小');
        expect(allTexts).toContain('外观');
        expect(allTexts).not.toContain('Markdown样式');

        // 点击「字体大小」行打开底部选择弹层
        const fontRow = root
            .findAll((node) => typeof node.props.onPress === 'function')
            .find((p) => {
                const texts = p.findAllByType(Text).flatMap((n) => n.props.children);
                return texts.some((t) => typeof t === 'string' && t.includes('字体大小'));
            });
        expect(fontRow).toBeDefined();

        await ReactTestRenderer.act(async () => {
            fontRow!.props.onPress();
        });

        // 弹层内点击「大」字号选项（遮罩层同样包含选项文本，须以首文本精确匹配）
        const touchables = root.findAllByType(TouchableOpacity);
        const largeButton = touchables.find((t) => {
            const texts = t.findAllByType(Text).map((n) => n.props.children);
            return texts[0] === '大';
        });
        expect(largeButton).toBeDefined();

        await ReactTestRenderer.act(async () => {
            largeButton!.props.onPress();
        });
        expect(useSettingsStore.getState().fontSize).toBe('large');
    });
});
