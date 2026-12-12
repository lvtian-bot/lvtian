import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, DeviceEventEmitter, FlatList, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import Icon from '@expo/vector-icons/MaterialIcons';
import { useTranslation } from 'react-i18next';
import { FlashNoteCard } from '../components/FlashNoteCard';
import { feedCardStyles } from '../components/feedCardStyles';
import { flashSearchStyles } from '../components/flashSearchStyles';
import { FLASH_NOTES_UPDATED_EVENT, flashNoteService, getFlashNoteFolder, type FlashNote } from '../services/FlashNoteService';
import { useSettingsStore } from '../store/useSettingsStore';
import type { RootStackParamList } from '../types/navigation';
import { textInputColors } from '../utils/theme';

export function FlashSearchScreen({ navigation }: NativeStackScreenProps<RootStackParamList, 'FlashSearch'>) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const [query, setQuery] = useState('');
    const [notes, setNotes] = useState<FlashNote[]>();
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const folder = useSettingsStore(getFlashNoteFolder);
    const config = useSettingsStore(state => state.flashNoteConfig);
    const keyword = query.trim().toLowerCase();
    const active = !!keyword;

    const focused = useIsFocused();
    useEffect(() => {
        setNotes(undefined);
        setFailed(false);
        if (!active || !focused) return;
        let controller: AbortController;
        const load = () => {
            controller?.abort();
            const request = new AbortController();
            controller = request;
            setFailed(false);
            flashNoteService.readLocalNotesForSearch(request.signal).then(snapshot => {
                if (!request.signal.aborted) setNotes(snapshot);
            }).catch(() => {
                if (!request.signal.aborted) {
                    setNotes(undefined);
                    setFailed(true);
                }
            });
        };
        load();
        const sub = DeviceEventEmitter.addListener(FLASH_NOTES_UPDATED_EVENT, load);
        return () => { sub.remove(); controller.abort(); };
    }, [active, focused, folder, config, attempt]);

    const results = useMemo(() => keyword ? notes?.filter(note => note.content.toLowerCase().includes(keyword)) : undefined,
        [keyword, notes]);
    const openNote = (note: FlashNote) => navigation.navigate('FlashNoteEditor', {
        flashNoteId: note.id, noteFilePath: note.filePath, initialContent: note.content,
    });

    return <SafeAreaView edges={['top', 'bottom', 'left', 'right']} style={feedCardStyles(colors).page}>
        <View style={flashSearchStyles(colors).row}>
            <View style={flashSearchStyles(colors).pill}>
                <Icon name="search" size={20} color={colors.mutedText} />
                <TextInput autoFocus value={query} onChangeText={setQuery} returnKeyType="search"
                    placeholder={t('timeline.search')} accessibilityLabel={t('timeline.search')}
                    placeholderTextColor={colors.mutedText} {...textInputColors} style={styles.input} />
                {query.length > 0 && <Pressable accessibilityRole="button" accessibilityLabel={t('timeline.clearSearch')}
                    style={styles.action} onPress={() => setQuery('')}>
                    <Icon name="cancel" size={20} color={colors.mutedText} />
                </Pressable>}
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel={t('common.close')} style={styles.close}
                onPress={() => navigation.goBack()}>
                <Icon name="close" color={colors.text} size={21} />
            </Pressable>
        </View>
        <FlatList data={results} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
            contentContainerStyle={feedCardStyles(colors).list} keyExtractor={(note, index) => note.filePath + note.id + index}
            renderItem={({ item }) => <FlashNoteCard item={item} onPress={openNote} />}
            ListEmptyComponent={!keyword ? undefined : failed ? <View style={styles.notice}>
                <Text style={styles.hint}>{t('browser.loadingFailedTitle')}</Text>
                <Pressable accessibilityRole="button" style={styles.action} onPress={() => setAttempt(value => value + 1)}>
                    <Text style={styles.retry}>{t('common.retry')}</Text>
                </Pressable>
            </View> : !notes ? <ActivityIndicator color={colors.primaryDark} /> :
                <Text style={[styles.notice, styles.hint]}>{t('timeline.noSearchResults')}</Text>} />
    </SafeAreaView>;
}

const getStyles = themedStyles(colors => StyleSheet.create({
    input: { flex: 1, minWidth: 0, minHeight: 44, paddingVertical: 0, color: colors.text, fontSize: 16 },
    action: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
    close: { width: 44, height: 44, borderRadius: 22, backgroundColor: colors.border, alignItems: 'center', justifyContent: 'center' },
    notice: { marginTop: 48, alignItems: 'center' },
    hint: { textAlign: 'center', color: colors.textSecondary },
    retry: { color: colors.primaryDark },
}));
