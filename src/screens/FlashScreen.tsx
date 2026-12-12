import { useAppColors } from '../utils/appearance';
import React, { useState, useCallback } from 'react';
import { View, StyleSheet, FlatList, Pressable, Platform, Text, Alert, BackHandler, Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Icon from '@expo/vector-icons/MaterialIcons';
import Ionicons from '@expo/vector-icons/Ionicons';
import { HomeStatusBarShade } from '../components/HomeStatusBarShade';
import { FlashNoteCard } from '../components/FlashNoteCard';
import { flashSearchStyles } from '../components/flashSearchStyles';
import { theme } from '../utils/theme';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { RootStackParamList } from '../types/navigation';
import { useTranslation } from 'react-i18next';
import { useFileMetadataStore } from '../store/useFileMetadataStore';
import { recordingAccent } from '../utils/recordingPresentation';
import { flashNoteService, FlashNote } from '../services/FlashNoteService';
import { ActionSheetModal, ActionItem } from '../components/ActionSheetModal';

// Shared Components & Hooks
import { useFlashNoteList } from '../hooks/useFlashNoteList';
import { NoteListContainer, ListFooter } from '../components/NoteListContainer';
import { feedCardStyles } from '../components/feedCardStyles';
import { StatusBannerContainer } from '../components/StatusBannerContainer';
import { FabButton } from '../components/FabButton';
import { HeaderSyncStatus } from '../components/HeaderSyncStatus';
import { useTabRefreshControl } from '../components/TabRefreshIndicator';

type FlashScreenNavigationProp = NativeStackNavigationProp<RootStackParamList>;

export const FlashScreen = () => {
    const colors = useAppColors();
    const { top } = useSafeAreaInsets();
    const [toolsHeight, setToolsHeight] = useState(56);
    const listTopSpacing = toolsHeight + theme.spacing.sm;
    const navigation = useNavigation<FlashScreenNavigationProp>();
    const { t } = useTranslation();

    // Hook: Data & Sync Management
    const {
        data: notes,
        loading,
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

    const { refreshControl } = useTabRefreshControl(false, handleRefresh);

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
                style={feedCardStyles(colors).page}
                data={notes}
                renderItem={renderItem}
                keyExtractor={(item, index) => `${item.id}-${index}`}
                contentContainerStyle={[feedCardStyles(colors).list, styles.list, { paddingTop: top + listTopSpacing }]}
                automaticallyAdjustContentInsets={false}
                contentInsetAdjustmentBehavior="never"
                onEndReached={handleLoadMore}
                onEndReachedThreshold={0.5}
                ListFooterComponent={<ListFooter loading={loading} hasMore={hasMore} textEnd="-- End of Timeline --" />}
                refreshControl={refreshControl}
            />
            <HomeStatusBarShade fadeHeight={listTopSpacing} />
            <View pointerEvents="box-none" style={[styles.tools, { top }]}
                onLayout={event => setToolsHeight(event.nativeEvent.layout.height)}>
                <View style={flashSearchStyles(colors).row} pointerEvents="box-none">
                    <Pressable accessibilityRole="button" accessibilityLabel={t('timeline.search')}
                        onPress={() => navigation.navigate('FlashSearch')} style={flashSearchStyles(colors).pill}>
                        <Icon name="search" size={20} color={colors.mutedText} />
                        <Text style={flashSearchStyles(colors).placeholder}>{t('timeline.search')}</Text>
                    </Pressable>
                    <HeaderSyncStatus syncStatus={syncStatus} />
                </View>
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
            </View>
            {Platform.OS === 'android' && (
                <FabButton
                    icon="mic"
                    iconSize={30}
                    color={colors.white}
                    backgroundColor={recordingAccent}
                    bottomOffset={68}
                    accessibilityLabel={t('recordings.start')}
                    onPress={() => navigation.navigate('RecordMeeting', { autoStart: true })}
                    onLongPress={() => navigation.navigate('RecordMeeting', { autoStart: false })}
                />
            )}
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
    tools: { position: 'absolute', left: 0, right: 0, zIndex: 2 },
});
