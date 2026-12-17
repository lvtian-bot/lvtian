import React from 'react';
import { Platform } from 'react-native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { MomentsScreen } from '../screens/MomentsScreen';
import { TabNavigator } from './TabNavigator';
import { PreviewScreen } from '../screens/PreviewScreen';
import { EditorScreen } from '../screens/EditorScreen';
import { ServerFileScreen } from '../screens/ServerFileScreen';
import { CloudNoteScreen } from '../screens/CloudNoteScreen';
import { FlashSearchScreen } from '../screens/FlashSearchScreen';
import { FlashNoteConfigScreen } from '../screens/FlashNoteConfigScreen';
import { AboutScreen } from '../screens/AboutScreen';
import { PermissionInfoScreen } from '../screens/PermissionInfoScreen';
import { ConnectionSettingsScreen } from '../screens/ConnectionSettingsScreen';
import { AgentConfigScreen } from '../screens/AgentConfigScreen';
import { AppSettingsScreen } from '../screens/AppSettingsScreen';
import { ConnectorsScreen } from '../screens/ConnectorsScreen';
import { TaskDetailScreen } from '../screens/TaskDetailScreen';
import { AutomaticTaskCatalogProvider } from '../components/AutomaticTaskCatalogProvider';
import { RootStackParamList } from '../types/navigation';
import { useTranslation } from 'react-i18next';
import { usePageHeaderOptions } from './pageHeaderOptions';

const Stack = createNativeStackNavigator<RootStackParamList>();

export const AppNavigator = () => {
    const { t } = useTranslation();
    const pageHeaderOptions = usePageHeaderOptions();

    return (
        <Stack.Navigator screenOptions={pageHeaderOptions} layout={AutomaticTaskCatalogProvider}>
            <Stack.Screen name="MainTabs" component={TabNavigator} options={{ headerShown: false }} />
            <Stack.Screen name="Moments" component={MomentsScreen} options={{ headerShown: false }} />
            <Stack.Screen name="TaskDetail" component={TaskDetailScreen}
                options={{ headerShown: false, presentation: 'fullScreenModal', animation: 'slide_from_bottom' }} />
            {Platform.OS === 'android' && (
                <Stack.Group>
                    <Stack.Screen
                        name="RecordMeeting"
                        getComponent={() => require('../screens/RecordMeetingScreen').RecordMeetingScreen}
                        options={{ headerShown: false }}
                    />
                    <Stack.Screen
                        name="RecordingSettings"
                        getComponent={() => require('../screens/RecordingSettingsScreen').RecordingSettingsScreen}
                        options={{ title: t('recordings.settings') }}
                    />
                    <Stack.Screen
                        name="RecordingDetail"
                        getComponent={() => require('../screens/RecordingDetailScreen').RecordingDetailScreen}
                        options={{ headerShown: false }}
                    />
                </Stack.Group>
            )}
            <Stack.Screen name="Preview" component={PreviewScreen} options={{ headerShown: false }} />
            <Stack.Screen name="Editor" component={EditorScreen} options={{ headerShown: false }} />
            <Stack.Screen name="FlashSearch" component={FlashSearchScreen} options={{ headerShown: false }} />
            <Stack.Screen name="FlashNoteEditor" component={EditorScreen} options={{ headerShown: false }} />
            {/* 闪念笔记设置二级页面 */}
            <Stack.Screen
                name="FlashNoteConfig"
                component={FlashNoteConfigScreen}
                options={{
                    headerShown: true,
                    title: t('settings.flashNoteConfig')
                }}
            />
            <Stack.Screen
                name="AppSettings"
                component={AppSettingsScreen}
                options={{
                    headerShown: true,
                    title: t('settings.appSettings', 'APP 设置')
                }}
            />
            {/* 关于页面 */}
            <Stack.Screen
                name="About"
                component={AboutScreen}
                options={{
                    headerShown: true,
                    title: t('about.title')
                }}
            />
            {/* 权限说明页面 */}
            <Stack.Screen
                name="PermissionInfo"
                component={PermissionInfoScreen}
                options={{
                    headerShown: true,
                    title: t('about.permissions.title')
                }}
            />
            {/* 系统文件页面 */}
            <Stack.Screen
                name="ServerFileList"
                component={ServerFileScreen}
                options={({ route }) => ({
                    title: route.params ? t(`space.${route.params.folder}`) : t('tabs.files'),
                })}
            />
            {/* 云盘文件页面 */}
            <Stack.Screen
                name="CloudFileList"
                component={CloudNoteScreen}
                options={{
                    headerShown: true,
                    title: t('browser.cloudFiles', { defaultValue: '云盘文件' })
                }}
            />
            <Stack.Screen
                name="ConnectionSettings"
                component={ConnectionSettingsScreen}
                options={{ title: t('about.appName') }}
            />
            {/* AI 智能体配置页面 */}
            <Stack.Screen
                name="AgentConfig"
                component={AgentConfigScreen}
                options={{
                    headerShown: true,
                    title: t('settings.agentConfig', 'AI 智能体配置')
                }}
            />
            <Stack.Screen
                name="Connectors"
                component={ConnectorsScreen}
                options={{ headerShown: true, title: t('connectors.title') }}
            />
        </Stack.Navigator>
    );
};
