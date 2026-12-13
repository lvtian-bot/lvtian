// 仅在模拟器构建的临时检出目录里作为入口，使用与 App 相同的手势根节点和列表方向。
import 'react-native-get-random-values';
import './src/i18n';
import React, { useState } from 'react';
import { FlatList, Pressable, SectionList, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { registerRootComponent } from 'expo';
import { ChatMarkdownBubble, ChatTableViewport } from './src/components/ChatMarkdownBubble';
import { RecordingCard } from './src/screens/RecordingsScreen';
import { FONT_SIZE_METRICS } from './src/utils/fontSize';

const text = [
    '| FIRST | SECOND | THIRD | FOURTH | FIFTH | SIXTH | LAST |',
    '|---|---|---|---|---|---|---|',
    '| 111111 | 222222 | 333333 | 444444 | 555555 | 666666 | 777777 |',
    '| Apple | Banana | Orange | Mango | Lemon | Cherry | Plum |',
    '', 'Swipe this paragraph to quote.',
].join('\n');
const rows = Array.from({ length: 24 }, (_, i) => ({ id: String(i), title: 'Row-' + i }));
const sections = [{ data: rows }];
const styles = StyleSheet.create({
    page: { flex: 1 },
    frame: { flex: 1, paddingHorizontal: 16, paddingVertical: 60, backgroundColor: 'white' },
    header: { height: 50, alignItems: 'center', justifyContent: 'center' },
    row: { height: 52 },
});

function Fixture() {
    const [chat, setChat] = useState(true);
    const [status, setStatus] = useState('Ready');
    const [openId, setOpenId] = useState();
    const actions = {
        body: { id: '0', rowKey: '0', key: '0', text, markdown: true, user: false },
        onQuote: () => setStatus('Quoted'),
        open: () => setStatus('Menu'),
    };
    return (
        <GestureHandlerRootView style={styles.frame}>
            <Pressable style={styles.header} onPress={() => { setChat(false); setStatus('List'); }}>
                <Text>{openId === undefined ? status : 'Open-' + openId}</Text>
            </Pressable>
            {chat ? (
                <ChatTableViewport style={styles.page}>
                    <FlatList inverted data={rows} renderItem={({ index }) => index === 0 ? (
                        <View>
                            <Text>Above</Text>
                            <ChatMarkdownBubble text={text} actions={actions} metrics={FONT_SIZE_METRICS.standard} />
                            <Text>Below</Text>
                        </View>
                    ) : <Text style={styles.row}>{'Older-' + index}</Text>} />
                </ChatTableViewport>
            ) : (
                <SectionList sections={sections} extraData={openId} onScrollBeginDrag={() => setOpenId(undefined)}
                    renderItem={({ item }) => (
                        <RecordingCard recording={item} open={openId === item.id} setOpenId={setOpenId}
                            disabled={false} onDelete={() => setStatus('Delete')}>
                            <Text style={styles.row}>{item.title}</Text>
                        </RecordingCard>
                    )} />
            )}
        </GestureHandlerRootView>
    );
}
registerRootComponent(Fixture);
