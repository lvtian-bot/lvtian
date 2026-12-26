import { refreshAppLanguage } from './src/i18n';
import React, { useCallback, useEffect, useRef } from 'react';
import { DefaultTheme, DarkTheme, NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { AppNavigator } from './src/navigation/AppNavigator';
import { Appearance, AppState, StyleSheet, useColorScheme } from 'react-native';
import { AppColorsContext } from './src/utils/appearance';
import { colors, darkColors, type AppColors } from './src/utils/theme';
import { StatusBar } from 'expo-status-bar';

// Imports for cloud service initialization
import { useSettingsStore } from './src/store/useSettingsStore';
import { flashNoteService } from './src/services/FlashNoteService';
import { cloudService } from './src/services/CloudService';
import { useChatShareStore } from './src/store/useChatShareStore';
import { startAndroidSharing } from './src/services/androidSharing';
import { startNotificationSync } from './src/services/notificationSync';
import { startUsageSync } from './src/services/usageSync';
import { startLocationSync } from './src/services/locationSync';
import { startRecordingUploads } from './src/services/recordingUpload';

import { ChatNotificationTarget, RootStackParamList } from './src/types/navigation';
import { clearVisibleChatNotifications, startChatNotifications } from './src/services/chatNotifications';
import { startChatBackgroundPush } from './src/services/chatBackgroundPush';


// Create navigation ref for programmatic navigation
const navigationRef = createNavigationContainerRef<RootStackParamList>();

function navigationTheme(base: typeof DefaultTheme, palette: AppColors) {
  return {
    ...base,
    colors: {
      ...base.colors, primary: palette.primaryDark, text: palette.text,
      background: palette.background, card: palette.background, border: palette.border,
    },
  };
}
const lightNavigation = navigationTheme(DefaultTheme, colors);
const darkNavigation = navigationTheme(DarkTheme, darkColors);

function App(): React.JSX.Element | null {
  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') refreshAppLanguage();
    });
    return () => subscription.remove();
  }, []);
  useEffect(startChatBackgroundPush, []);
  useEffect(startRecordingUploads, []);
  useEffect(startLocationSync, []);
  useEffect(startUsageSync, []);
  useEffect(startNotificationSync, []);
  const pendingReply = useRef<ChatNotificationTarget>(undefined);
  const openPendingReply = useCallback(() => {
    if (!navigationRef.isReady() || !pendingReply.current) return;
    const notificationTarget = pendingReply.current;
    pendingReply.current = undefined;
    navigationRef.navigate('MainTabs', {
      screen: 'Chat',
      params: { screen: 'ChatScreen', params: { notificationTarget } },
    }, { pop: true });
  }, []);
  useEffect(() => startChatNotifications(
    () => navigationRef.getCurrentRoute()?.name === 'ChatScreen',
    target => { pendingReply.current = target; openPendingReply(); },
  ), [openPendingReply]);

  const pendingShares = useRef<string[]>([]);
  const openPendingShare = useCallback(() => {
    if (!pendingShares.current.length || !navigationRef.isReady()) return;
    const route = navigationRef.getCurrentRoute()?.name;
    // Do not pop an editor that may contain unsaved changes.
    if (route === 'FlashNoteEditor' || route === 'Editor') return;
    useChatShareStore.getState().append(pendingShares.current);
    pendingShares.current = [];
    if (route !== 'ChatScreen') {
      navigationRef.navigate('MainTabs', { screen: 'Chat', params: { screen: 'ChatScreen' } }, { pop: true });
    }
  }, []);
  const handleNavigationReady = useCallback(() => {
    openPendingReply();
    openPendingShare();
    clearVisibleChatNotifications().catch(() => undefined);
  }, [openPendingReply, openPendingShare]);
  const handleNavigationStateChange = useCallback(() => {
    openPendingShare();
    clearVisibleChatNotifications().catch(() => undefined);
  }, [openPendingShare]);

  // Logic to initialize cloud service based on settings
  const { webDavConfig, cloudProvider, hasHydrated, themeMode } = useSettingsStore();
  const scheme = useColorScheme();
  const dark = (themeMode === 'system' ? scheme : themeMode) === 'dark';
  useEffect(() => {
    if (hasHydrated) Appearance.setColorScheme(themeMode === 'system' ? 'auto' : themeMode);
  }, [themeMode, hasHydrated]);

  useEffect(() => {
    const initializeCloud = async () => {
      if (!hasHydrated) {
        console.log('[App] Waiting for settings hydration...');
        return;
      }

      await cloudService.initProvider();
    };

    // Initialize cloud service only, load AI sessions when history page opens
    initializeCloud();
  }, [webDavConfig, cloudProvider, hasHydrated]);

  useEffect(() => {
    if (hasHydrated) return flashNoteService.watchConnectivity();
  }, [hasHydrated]);

  useEffect(() => startAndroidSharing(texts => {
    pendingShares.current.push(...texts);
    openPendingShare();
  }), [openPendingShare]);

  if (!hasHydrated) {
    return null;
  }

  return (
    <GestureHandlerRootView style={styles.container}>
      <KeyboardProvider>
        {/* edge-to-edge 下状态栏透明，底色由各页头部背景透出 */}
        <StatusBar style={dark ? 'light' : 'dark'} />
        <SafeAreaProvider>
          <AppColorsContext.Provider value={dark ? darkColors : colors}>
            <NavigationContainer theme={dark ? darkNavigation : lightNavigation} ref={navigationRef} onReady={handleNavigationReady} onStateChange={handleNavigationStateChange}>
              <AppNavigator />
            </NavigationContainer>
          </AppColorsContext.Provider>
        </SafeAreaProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
});

export default App;
