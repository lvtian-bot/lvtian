import { useAppColors } from '../utils/appearance';
import React, { useState, useCallback, useContext, useRef } from 'react';
import { View, StyleSheet, FlatList, Alert, Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useNavigation, useFocusEffect, useScrollToTop } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { FlashNoteCard } from '../components/FlashNoteCard';
import { TabFeedHeader } from '../components/TabFeedHeader';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { ReserveTabSwipe } from '../navigation/MainTabSwipe';
import { RootStackParamList } from '../types/navigation';
import { useTranslation } from 'react-i18next';
import { flashSettings, getFlashLocationKey, useFlashLocation } from '../services/flashNoteLocation';
import { flashNoteService, FlashNote } from '../services/FlashNoteService';
import { ActionSheetModal, ActionItem } from '../components/ActionSheetModal';

// Shared Components & Hooks
import { useFlashNoteList } from '../hooks/useFlashNoteList';
import { NoteListContainer, ListFooter } from '../components/NoteListContainer';
import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { StatusBannerContainer } from '../components/StatusBannerContainer';
import { FabButton } from '../components/FabButton';
import { usePageNetwork } from '../hooks/usePageRefresh';
import { usePageFeedback } from '../components/TabRefreshIndicator';

type FlashScreenNavigationProp = NativeStackNavigationProp<RootStackParamList>;
const newestFirst = (a: FlashNote, b: FlashNote) => b.timestamp.localeCompare(a.timestamp);

export const FlashScreen = () => {
    const location = useFlashLocation();
    return <FlashTimeline key={location} location={location} />;
};

const FlashTimeline = ({ location }: { location: string }) => {
    const colors = useAppColors();
    const reserveSwipe = useContext(ReserveTabSwipe);
    const listStyle = useTabFeedListStyle();
    const listRef = useRef<FlatList<FlashNote>>(null);
    const endVisible = useRef(false);
    useScrollToTop(listRef);
    const navigation = useNavigation<FlashScreenNavigationProp>();
    const { t } = useTranslation();

    // Hook: Data & Sync Management
    const {
        data: notes,
        loading,
        refreshing,
        hasMore,
        handleLoadMore,
        handleRefresh,
        retryArchiveAtEnd,
        syncStatus,
        uploadErrorFiles
    } = useFlashNoteList<FlashNote>({
        parser: flashNoteService.parseNotes,
        sorter: newestFirst,
    });

    // ActionSheet state
    const [isActionSheetVisible, setIsActionSheetVisible] = useState(false);
    const [selectedNote, setSelectedNote] = useState<FlashNote | null>(null);

    const offline = usePageNetwork();
    const { refreshControl, indicator, emptyError } = usePageFeedback({
        busy: refreshing || syncStatus === 'checking', manual: refreshing, hasData: notes.length > 0 || uploadErrorFiles.length > 0,
        failed: syncStatus === 'error' || syncStatus === 'offline', syncFailed: uploadErrorFiles.length > 0,
        offline: syncStatus !== 'not-configured' && (offline || syncStatus === 'offline'), onRefresh: handleRefresh,
    });
    const shouldLoadArchive = () => endVisible.current && navigation.isFocused();

    useFocusEffect(useCallback(() => {
        const blur = flashNoteService.focus();
        return () => { endVisible.current = false; blur(); };
    }, []));

    // -- Action Handlers --

    const handleEditNote = (note: FlashNote) => {
        navigation.navigate('FlashNoteEditor', {
            flashNoteId: note.id,
            noteFilePath: note.filePath,
            initialContent: note.content,
        });
    };

    const handleDeleteFlashNote = async (noteToDelete: FlashNote) => {
        Alert.alert(
            t('common.confirm'),
            t('browser.confirmDelete', { fileName: noteToDelete.id }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('common.confirm'),
                    onPress: async () => {
                        try {
                            if (location !== getFlashLocationKey(flashSettings())) throw new Error('Flash location changed');
                            await flashNoteService.deleteNote(noteToDelete.id, noteToDelete.filePath, noteToDelete.content);
                        } catch (error) {
                            console.error('Failed to delete flash note:', error);
                            Alert.alert(t('common.error'), t('timeline.deleteError'));
                        }
                    },
                },
            ]
        );
    };

    const handleNoteLongPress = (item: FlashNote) => {
        reserveSwipe();
        setSelectedNote(item);
        setIsActionSheetVisible(true);
    };

    const getActionSheetActions = (): ActionItem[] => {
        if (!selectedNote) return [];
        return [
            {
                label: t('common.copy'),
                icon: 'content-copy',
                onPress: async () => {
                    const copied = await Clipboard.setStringAsync(selectedNote.content.trim()).catch(() => false);
                    if (copied) Alert.alert(t('common.notice'), t('common.copiedToClipboard'));
                    else Alert.alert(t('common.error'), t('chat.copyError'));
                },
            },
            {
                label: t('common.share'),
                icon: 'share',
                onPress: async () => {
                    try {
                        await Share.share({
                            message: selectedNote.content,
                        });
                    } catch (error) {
                        Alert.alert(t('common.error'), String(error));
                    }
                },
            },
            {
                label: t('common.edit'),
                icon: 'edit',
                onPress: () => handleEditNote(selectedNote),
            },
            {
                label: t('common.delete'),
                icon: 'delete',
                onPress: () => handleDeleteFlashNote(selectedNote),
                destructive: true,
            },
        ];
    };

    // -- Render --

    const renderItem = ({ item }: { item: FlashNote }) => (
        <FlashNoteCard item={item} onPress={handleEditNote} onLongPress={handleNoteLongPress} />
    );

    return (
        <NoteListContainer>
            <FlatList
                ref={listRef}
                style={feedCardStyles(colors).page}
                maintainVisibleContentPosition={{ minIndexForVisible: 0 }}
                data={notes}
                renderItem={renderItem}
                keyExtractor={(item, index) => `${item.id}-${index}`}
                contentContainerStyle={[listStyle, styles.list]}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                ListHeaderComponent={<View>
                    <TabFeedHeader label={t('tabs.timeline')}
                        leading={indicator}
                        onSearch={() => navigation.navigate('FlashSearch')} />
                    <StatusBannerContainer syncStatus={syncStatus} />
                </View>}
                onEndReached={() => {
                    endVisible.current = true;
                    if (shouldLoadArchive()) handleLoadMore(shouldLoadArchive);
                }}
                onEndReachedThreshold={0}
                onScroll={({ nativeEvent: { contentSize, layoutMeasurement, contentOffset } }) => {
                    endVisible.current = contentSize.height <= layoutMeasurement.height + contentOffset.y;
                }}
                onScrollBeginDrag={() => retryArchiveAtEnd(shouldLoadArchive)}
                ListEmptyComponent={emptyError ?? undefined}
                ListFooterComponent={notes.length > 0 ? <ListFooter loading={loading} hasMore={hasMore} textEnd="-- End of Timeline --" /> : undefined}
                refreshControl={refreshControl}
            />
            <HomeStatusBarShade fadeHeight={tabFeedTopSpacing} />
            <FabButton
                renderIcon={props => <Ionicons name="flash-outline" {...props} />}
                onPress={() => navigation.navigate('FlashNoteEditor', { flashNoteId: 'new' })}
            />

            <ActionSheetModal
                visible={isActionSheetVisible}
                title={selectedNote?.content ? (selectedNote.content.length > 30 ? selectedNote.content.substring(0, 30) + '...' : selectedNote.content) : undefined}
                actions={getActionSheetActions()}
                onCancel={() => {
                    setIsActionSheetVisible(false);
                    setSelectedNote(null);
                }}
            />
        </NoteListContainer >
    );
};

const styles = StyleSheet.create({
    list: {
        paddingBottom: 80, // Space for FAB
    },
});
