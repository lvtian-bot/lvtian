import 'react-native-get-random-values';
import './src/i18n';
import React, { useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { ChatScreen } from './src/screens/ChatScreen';
import { AssistantClient } from './src/services/AssistantClient';
import { useAssistantStore } from './src/store/useAssistantStore';

AssistantClient.getInstance().connect = async () => {};
AssistantClient.getInstance().loadEarlierChat = async () => {};
const fixture = [
    '| FIRST | SECOND | THIRD | FOURTH | FIFTH | LASTCOL |',
    '| --- | --- | --- | --- | --- | --- |',
    '| ONE | TWO | THREE | FOUR | FIVE | ENDVAL |',
    '| RED | GOLD | GREEN | BLACK | WHITE | FINAL |',
].join('\n');
const now = Date.now();
function select(version) {
    const messages = Array.from({ length: 20 }, (_, i) => ({ id: 'older-' + i, seq: i + 1, role: 'user',
        status: 'done', timestamp: now - 360000 + 6000 * i, content: 'OLDER-' + String(i) }));
    messages.push({id: version, seq: 21, role: 'assistant', status: 'done', timestamp: now, content: fixture});
    useAssistantStore.setState({ credentialsStatus: 'ready', connectionState: 'connected', taskState: 'idle',
        serverUrl: 'http://127.0.0.1:19999', serverToken: 'synthetic-fixture-only', messages });
}
select('baseline');
const Stack = createNativeStackNavigator();
export default function App() {
    const [mode, setMode] = useState('baseline');
    return <GestureHandlerRootView style={{ flex: 1 }}><KeyboardProvider><SafeAreaProvider>
        <SafeAreaView style={{ flex: 1 }}>
            <View style={{ flexDirection: 'row', height: 54, justifyContent: 'space-around', alignItems: 'center' }}>
                {['baseline', 'candidate'].map(version => <Pressable key={version} testID={'mode-' + version}
                    onPress={() => { select(version); setMode(version); }}><Text style={{padding:8}}>{version.toUpperCase()}</Text></Pressable>)}
                <Text testID="active-mode">{mode}</Text>
            </View>
            <NavigationContainer key={mode}><Stack.Navigator screenOptions={{headerShown: false}}>
                <Stack.Screen name="ChatScreen" component={ChatScreen} />
            </Stack.Navigator></NavigationContainer>
        </SafeAreaView>
    </SafeAreaProvider></KeyboardProvider></GestureHandlerRootView>;
}
