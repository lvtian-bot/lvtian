import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSettingsStore } from '../src/store/useSettingsStore';

const settingsKey = 'settings-storage';

describe('主聊天外观设置持久化', () => {
    it.each([[48, 50], [52, 60], [56, 70], [70, 70], [123, 60]])(
        '读取已保存的头像大小 %i dp 时使用 %i dp',
        async (saved, expected) => {
            await AsyncStorage.setItem(settingsKey, JSON.stringify({ state: { chatAvatarSize: saved }, version: 0 }));
            await useSettingsStore.persist.rehydrate();
            expect(useSettingsStore.getState().chatAvatarSize).toBe(expected);
        },
    );

    it('自定义名称随设备设置保存，清空后恢复默认', async () => {
        useSettingsStore.getState().setAssistantDisplayName('  青鸟  ');
        const saved = (await AsyncStorage.getItem(settingsKey))!;
        expect(JSON.parse(saved).state.assistantDisplayName).toBe('青鸟');
        useSettingsStore.getState().setAssistantDisplayName('');
        await AsyncStorage.setItem(settingsKey, saved);
        await useSettingsStore.persist.rehydrate();
        expect(useSettingsStore.getState().assistantDisplayName).toBe('青鸟');

        useSettingsStore.getState().setAssistantDisplayName('');
        expect(JSON.parse((await AsyncStorage.getItem(settingsKey))!).state.assistantDisplayName).toBeUndefined();
    });
});
