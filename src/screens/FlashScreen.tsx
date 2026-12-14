import { useAppColors } from '../utils/appearance';
import React, { useState, useCallback, useRef } from 'react';
import { View, StyleSheet, FlatList, Alert, BackHandler, Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useNavigation, useFocusEffect, useScrollToTop } from '@react-navigation/native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { FlashNoteCard } from '../components/FlashNoteCard';
import { TabFeedHeader } from '../components/TabFeedHeader';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../types/navigation';
import { useTranslation } from 'react-i18next';
import { getFlashLocationKey } from '../services/flashNoteLocation';
import { useSettingsStore } from '../store/useSettingsStore';
import { useFileMetadataStore } from '../store/useFileMetadataStore';
import { flashNoteService, FlashNote } from '../services/FlashNoteService';
import { ActionSheetModal, ActionItem } from '../components/ActionSheetModal';

// Shared Components & Hooks
import { useFlashNoteList } from '../hooks/useFlashNoteList';
import { NoteListContainer, ListFooter } from '../components/NoteListContainer';
import { feedCardStyles, tabFeedTopSpacing, useTabFeedListStyle } from '../components/feedCardStyles';
import { StatusBannerContainer } from '../components/StatusBannerContainer';
import { FabButton } from '../components/FabButton';
import { HeaderSyncStatus } from '../components/HeaderSyncStatus';
import { useTabRefreshControl } from '../components/TabRefreshIndicator';

type FlashScreenNavigationProp = NativeStackNavigationProp<RootStackParamList>;

export const FlashScreen = () => {
    const location = useSettingsStore(getFlashLocationKey);
    return <FlashTimeline key={location} />;
};

const FlashTimeline = () => {
    const colors = useAppColors();
    const listStyle = useTabFeedListStyle();
    const listRef = useRef<FlatList<FlashNote>>(null);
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
        refreshLoadedData,
        removeLocalItem,
        syncStatus,
        conflictType,
        checkSync,
        retryUpload,
        resolveConflict,
        conflictedFiles,
        uploadErrorFiles
    } = useFlashNoteList<FlashNote>({
        parser: (content, filePath) => flashNoteService.parseNotes(content, filePath),
        // enableAutoCheck: true, // Removed
        sorter: (a, b) => b.timestamp.localeCompare(a.timestamp)
    });

    // ActionSheet state
    const [isActionSheetVisible, setIsActionSheetVisible] = useState(false);
    const [selectedNote, setSelectedNote] = useState<FlashNote | null>(null);

    // Get metadata for upload status check (simplistic check on first/current file could be improved)
    // For general status banner, we might check if ANY file failed.
    const fileMetadataStore = useFileMetadataStore();
    // Simple check: do we have any failed uploads in the store?
    const hasFailedUpload = Object.values(fileMetadataStore.metadata).some(m => m.uploadState === 'failed' || m.uploadState === 'conflict-failed');

    const { refreshControl, indicator } = useTabRefreshControl(refreshing, handleRefresh);

    useFocusEffect(useCallback(() => {
        const onBackPress = () => {
            BackHandler.exitApp();
            return true;
        };
        const subscription = BackHandler.addEventListener('hardwareBackPress', onBackPress);

        // Check sync on focus (with service-level cooldown)
        checkSync();

        return () => subscription.remove();
    }, [checkSync]));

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
                        removeLocalItem(item =>
                            item.id === noteToDelete.id &&
                            item.filePath === noteToDelete.filePath &&
                            item.content === noteToDelete.content
                        );
                        try {
                            await flashNoteService.deleteNote(noteToDelete.id, noteToDelete.filePath, noteToDelete.content);
                        } catch (error) {
                            console.error('Failed to delete flash note:', error);
                            Alert.alert(t('common.error'), t('timeline.deleteError'));
                            refreshLoadedData();
                        }
                    },
                },
            ]
        );
    };

    const handleNoteLongPress = (item: FlashNote) => {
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
                data={notes}
                renderItem={renderItem}
                keyExtractor={(item, index) => `${item.id}-${index}`}
                contentContainerStyle={[listStyle, styles.list]}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                ListHeaderComponent={<View>
                    <TabFeedHeader label={t('tabs.timeline')}
                        leading={<>{indicator}<HeaderSyncStatus syncStatus={syncStatus} /></>}
                        onSearch={() => navigation.navigate('FlashSearch')}
                        settingsLabel={t('settings.flashNoteConfig')}
                        onSettings={() => navigation.navigate('FlashNoteConfig')} />
                    <StatusBannerContainer
                        syncStatus={syncStatus}
                        conflictType={conflictType}
                        checkSync={checkSync}
                        hasFailedUpload={hasFailedUpload}
                        conflictedFiles={conflictedFiles}
                        uploadErrorFiles={uploadErrorFiles}
                        onRetryUpload={filePath => retryUpload(filePath).then(handleRefresh)}
                        onResolveUseCloud={filePath => resolveConflict('useCloud', filePath).then(handleRefresh)}
                        onResolveUseLocal={filePath => resolveConflict('useLocal', filePath).then(handleRefresh)}
                        onResolveSaveCopy={filePath => resolveConflict('saveCopy', filePath).then(handleRefresh)}
                    />
                </View>}
                onEndReached={handleLoadMore}
                onEndReachedThreshold={0.5}
                ListFooterComponent={<ListFooter loading={loading} hasMore={hasMore} textEnd="-- End of Timeline --" />}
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
