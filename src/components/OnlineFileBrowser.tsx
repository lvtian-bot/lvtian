import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useState, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, FlatList, AppState, ActivityIndicator, TouchableOpacity, Alert, BackHandler } from 'react-native';
import { useNavigation, useFocusEffect } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import Icon from '@expo/vector-icons/MaterialIcons';
import { auxFontSizes } from '../utils/fontSize';
import { RootStackParamList } from '../types/navigation';
import { useSettingsFont } from './settings';
import { usePageFeedback, useRefreshTitle } from './TabRefreshIndicator';
import { usePageNetwork } from '../hooks/usePageRefresh';
import { needsPageRefresh } from '../services/pageRefresh';
import { onlineSaveRevision, deleteOnlineFile, downloadOnlineFile, listOnlineDirectory, missingFile, previewMode, renameOnlineFile, type OnlineFileItem, type OnlineSource } from '../services/onlineFiles';
import { ActionSheetModal, type ActionItem } from './ActionSheetModal';
import { RenameDialog } from './RenameDialog';

interface Props {
    source: OnlineSource;
    isConfigured: boolean;
    initialPath?: string;
    workspace?: boolean;
}

export function OnlineFileBrowser({ source, isConfigured, initialPath, workspace = false }: Props) {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const { t } = useTranslation();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const font = useSettingsFont();
    const [directory, setDirectory] = useState<Awaited<ReturnType<typeof listOnlineDirectory>>>();
    const { currentPath, parentPath = null, items = [], truncated: listingTruncated } = directory ?? {};
    const current = useRef(directory);
    const entryDirectory = useRef<string>(undefined);
    const requestedPath = useRef(initialPath);
    const requestId = useRef(0);
    const focused = useRef(false);
    const actionInProgress = useRef(false);
    const focusGeneration = useRef(0);
    const [openingChild, setOpeningChild] = useState<string>();
    const [provisional, setProvisional] = useState(false);
    const [loading, setLoading] = useState(false);
    const lastSuccess = useRef<number>(undefined);
    const saved = useRef(0);
    const pending = useRef(false);
    const [reading, setReading] = useState(false);
    const [failed, setFailed] = useState(false);
    const [accessError, setAccessError] = useState<string>();
    const [busyItem, setBusyItem] = useState<string | null>(null);
    const [menuItem, setMenuItem] = useState<OnlineFileItem>();
    const [renameItem, setRenameItem] = useState<OnlineFileItem>();

    const loadDirectory = useCallback(async (path?: string, refresh = false) => {
        if (!isConfigured) return;
        if (pending.current && requestedPath.current === path) return;
        pending.current = true;
        lastSuccess.current = undefined;
        const revision = onlineSaveRevision();
        requestedPath.current = path;
        setOpeningChild(current.current?.items.some(item => item.isDirectory && item.path === path) ? path : undefined);
        const id = ++requestId.current;
        const retain = current.current !== undefined && current.current.currentPath === path;
        setLoading(!refresh && !retain);
        setReading(true);
        setFailed(false);
        setAccessError(undefined);
        const atEntry = path === initialPath || path === entryDirectory.current;
        const show = (next: NonNullable<typeof directory>, cached: boolean) => {
            if (id !== requestId.current) return;
            if (atEntry) entryDirectory.current = next.currentPath;
            current.current = next;
            setDirectory(next);
            setProvisional(cached);
            setLoading(false);
            setOpeningChild(undefined);
        };
        try {
            const result = await listOnlineDirectory(source, atEntry ? initialPath ?? '' : path ?? '', {
                workspace: workspace && atEntry,
                current: () => id === requestId.current,
                preview: listing => {
                    if (!refresh && !retain) show(listing, true);
                },
            });
            if (id !== requestId.current) return;
            show(result, false);
            saved.current = revision;
            lastSuccess.current = performance.now();
        } catch (error) {
            if (id !== requestId.current) return;
            const code = (error as { code?: string })?.code;
            const refused = code === 'UNAUTHORIZED' || code === 'EACCES' || code === 'INSECURE_ENDPOINT';
            if (refused) setAccessError(code);
            if ((refused || missingFile(error)) && (atEntry || path === current.current?.currentPath)) {
                current.current = undefined;
                setDirectory(undefined);
                setProvisional(false);
            }
            setFailed(true);
        } finally {
            if (id === requestId.current) {
                setOpeningChild(undefined);
                setLoading(false);
                setReading(false);
                pending.current = false;
            }
        }
    }, [initialPath, isConfigured, source, workspace]);

    useFocusEffect(useCallback(() => {
        focused.current = true;
        setMenuItem(undefined);
        setRenameItem(undefined);
        const enter = () => {
            if (needsPageRefresh(lastSuccess.current) || saved.current !== onlineSaveRevision()) {
                loadDirectory(current.current?.currentPath ?? initialPath);
            }
        };
        let active = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';
        if (active) enter();
        const app = AppState.addEventListener('change', state => {
            if (!active && state === 'active') enter();
            active = state === 'active';
        });
        return () => {
            app.remove();
            pending.current = false;
            setReading(false);
            focused.current = false;
            focusGeneration.current++;
            requestId.current++;
        };
    }, [initialPath, loadDirectory]));

    const goToParent = useCallback(() => {
        if (openingChild !== undefined) {
            // 用户已经看到子目录的加载状态。返回应撤销这次进入，并保留原目录。
            requestId.current++;
            pending.current = false;
            setReading(false);
            requestedPath.current = current.current?.currentPath;
            setOpeningChild(undefined);
            setLoading(false);
            return true;
        }
        if (parentPath === null) return false;
        loadDirectory(parentPath);
        return true;
    }, [loadDirectory, openingChild, parentPath]);

    useFocusEffect(useCallback(() => {
        // 快捷入口的起始目录按系统返回键回到空间，路径栏仍可主动访问上一级。
        const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
            if ((workspace || initialPath) && openingChild === undefined && entryDirectory.current && currentPath === entryDirectory.current) return false;
            return goToParent();
        });
        return () => subscription.remove();
    }, [currentPath, goToParent, initialPath, openingChild, workspace]));

    const canGoUp = openingChild !== undefined || parentPath !== null;
    const visiblePath = openingChild ?? currentPath;

    /**
     * 点击单个文件或文件夹
     */
    const handleItemPress = (item: OnlineFileItem) => {
        if (item.isDirectory) {
            loadDirectory(item.path);
            return;
        }

        const mode = previewMode(item);
        if (mode === 'text') {
            navigation.navigate('Preview', {
                filePath: item.path,
                source,
                title: item.name,
            });
        } else {
            const generation = focusGeneration.current;
            const promptMessage = t(mode === 'oversized' ? 'browser.oversizedPreviewPrompt' : 'browser.unsupportedPreviewPrompt');
            Alert.alert(
                item.name,
                promptMessage,
                [
                    { text: t('common.cancel', { defaultValue: '取消' }), style: 'cancel' },
                    { text: t('common.download'), onPress: () => {
                        if (generation === focusGeneration.current) runFileAction(item, 'download');
                    } },
                ]
            );
        }
    };

    const runFileAction = async (item: OnlineFileItem, action: 'download' | 'delete' | 'rename', newName = '') => {
        if (!focused.current || actionInProgress.current) return;
        const generation = focusGeneration.current;
        const folder = current.current?.currentPath;
        const refreshFolder = () => {
            if (current.current?.currentPath !== folder) return;
            // 变更前发出的列表可能仍包含旧文件名。不能复用该请求或其刷新时间。
            lastSuccess.current = undefined;
            if (!focused.current || (pending.current && requestedPath.current !== undefined && requestedPath.current !== folder)) return;
            pending.current = false;
            loadDirectory(folder, true);
        };
        actionInProgress.current = true;
        setBusyItem(item.path);
        try {
            if (action === 'download') {
                const result = await downloadOnlineFile(source, item);
                if (result.status === 'saved' && generation === focusGeneration.current) {
                    Alert.alert(t('common.tip'), t('browser.savedToSelectedFolder'));
                }
            } else {
                if (action === 'delete') await deleteOnlineFile(source, item);
                else await renameOnlineFile(source, item, newName);
                refreshFolder();
            }
        } catch (error: unknown) {
            const code = (error as { code?: string } | null)?.code;
            if (action !== 'download' && (code === 'PRECONDITION_FAILED' || code === 'ENOENT')) refreshFolder();
            if (generation !== focusGeneration.current) return;
            const fallback = t(action === 'download' ? 'browser.error.DOWNLOAD_FAILED'
                : action === 'delete' ? 'browser.deleteFailed' : 'browser.renameFailed');
            const message = code === 'PRECONDITION_FAILED' ? t('browser.fileChanged')
                : code ? t(`browser.error.${code}`, { defaultValue: fallback }) : fallback;
            Alert.alert(t('common.error'), message);
        } finally {
            actionInProgress.current = false;
            setBusyItem(null);
        }
    };

    const confirmDelete = (item: OnlineFileItem) => {
        const generation = focusGeneration.current;
        Alert.alert(t('common.delete'), t('browser.confirmDeleteOriginal', { fileName: item.name }), [
            { text: t('common.cancel'), style: 'cancel' },
            { text: t('common.delete'), style: 'destructive', onPress: () => {
                if (generation === focusGeneration.current) runFileAction(item, 'delete');
            } },
        ]);
    };

    const menuGeneration = focusGeneration.current;
    const fileMenuActions = (item: OnlineFileItem): ActionItem[] => [
        { label: t('common.download'), icon: 'file-download', onPress: () => {
            if (menuGeneration === focusGeneration.current) runFileAction(item, 'download');
        } },
        { label: t('common.rename'), icon: 'edit', onPress: () => {
            if (menuGeneration === focusGeneration.current) setRenameItem(item);
        } },
        { label: t('common.delete'), icon: 'delete-outline', destructive: true, onPress: () => {
            if (menuGeneration === focusGeneration.current) confirmDelete(item);
        } },
    ];

    /**
     * 格式化文件修改时间
     */
    const formatTime = (timestamp: number) => {
        if (!timestamp) return '-';
        const d = new Date(timestamp);
        if (isNaN(d.getTime())) return '-';
        const pad = (n: number) => n.toString().padStart(2, '0');
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    /**
     * 渲染单行条目
     */
    const renderItem = ({ item }: { item: OnlineFileItem }) => {
        const isDir = item.isDirectory;
        const iconName = isDir ? 'folder' : 'description';
        const iconColor = isDir ? colors.primary : colors.textSecondary;
        const isBusy = busyItem === item.path;

        return (
            <TouchableOpacity
                style={styles.itemContainer}
                onPress={() => handleItemPress(item)}
                onLongPress={isDir || provisional ? undefined : () => {
                    if (!actionInProgress.current) setMenuItem(item);
                }}
                activeOpacity={0.65}
            >
                <View style={styles.iconContainer}>
                    {isBusy ? (
                        <ActivityIndicator size="small" color={colors.primary} />
                    ) : (
                        <Icon name={iconName} size={28} color={iconColor} />
                    )}
                </View>
                <View style={styles.contentContainer}>
                    <Text style={[styles.itemName, { fontSize: font.chatBody }]} numberOfLines={1}>
                        {item.name}
                    </Text>
                    <Text style={styles.itemDetails}>
                        {isDir ? t('fileItem.folder', { defaultValue: '文件夹' }) : `${(item.size / 1024).toFixed(1)} KB`}{' '}
                        • {formatTime(item.mtime)}
                    </Text>
                </View>
                <Icon name="chevron-right" size={20} color={colors.border} />
            </TouchableOpacity>
        );
    };

    const offline = usePageNetwork(() => {
        lastSuccess.current = undefined;
        if (focused.current && AppState.currentState !== 'background' && AppState.currentState !== 'inactive') {
            loadDirectory(current.current?.currentPath ?? initialPath);
        }
    });
    const { indicator, emptyError, refreshControl } = usePageFeedback({
        busy: reading, hasData: !!items.length && !loading, offline: isConfigured && offline,
        failed, message: accessError ? t(`browser.error.${accessError}`) : undefined,
        onRefresh: () => loadDirectory(failed ? requestedPath.current : currentPath ?? initialPath, true),
    });
    useRefreshTitle(navigation, indicator);

    // 未配置状态
    if (!isConfigured) {
        return (
            <View style={styles.centerContainer}>
                <Icon name={'dns'} size={48} color={colors.textSecondary} />
                <Text style={[styles.messageTitle, { fontSize: font.chatHeading2 }]}>{t('assistant.unconfiguredTitle')}</Text>
                <Text style={[styles.messageText, { fontSize: font.chatBody }]}>
                    {t('assistant.unconfiguredDesc')}
                </Text>
                <TouchableOpacity
                    style={styles.primaryButton}
                    onPress={() => navigation.navigate('ConnectionSettings')}
                    activeOpacity={0.7}
                >
                    <Text style={[styles.primaryButtonText, { fontSize: font.chatBody }]}>{t('assistant.goToConfig')}</Text>
                </TouchableOpacity>
            </View>
        );
    }

    return (
        <View style={styles.container}>
            {/* 顶部路径条与返回上级操作 */}
            <View style={styles.pathBar}>
                <TouchableOpacity
                    style={[styles.backParentButton, !canGoUp && styles.disabledButton]}
                    onPress={goToParent}
                    disabled={!canGoUp}
                >
                    <Icon name="arrow-upward" size={20} color={canGoUp ? colors.primary : colors.border} />
                    <Text style={[styles.backParentText, !canGoUp && styles.disabledText]}>
                        {t('browser.parentDir', { defaultValue: '上一级' })}
                    </Text>
                </TouchableOpacity>
                <View style={styles.pathTextWrapper}>
                    <Text style={styles.pathText} numberOfLines={1} ellipsizeMode="middle">
                        {visiblePath || '/'}
                    </Text>
                </View>
            </View>

            {loading ? <View style={styles.centerContainer} /> : (
                <FlatList
                    data={items}
                    keyExtractor={(item) => item.path}
                    renderItem={renderItem}
                    contentContainerStyle={items.length === 0 ? styles.emptyListContent : styles.listContent}
                    refreshControl={refreshControl}
                    ListEmptyComponent={emptyError ?? (directory && !failed ? (
                            <View style={styles.emptyContainer}>
                                <Icon name="folder-open" size={48} color={colors.border} />
                                <Text style={[styles.emptyText, { fontSize: font.chatBody }]}>{t('browser.emptyDirectory', { defaultValue: '此目录下暂无文件' })}</Text>
                            </View>
                        ) : undefined)}
                    ListFooterComponent={
                        listingTruncated ? (
                            <View style={styles.truncatedFooter}>
                                <Text style={styles.truncatedText}>{t('browser.directoryTruncated', { defaultValue: '目录内容过多，仅显示部分条目' })}</Text>
                            </View>
                        ) : undefined
                    }
                />
            )}
            {menuItem && <ActionSheetModal visible title={menuItem.name} actions={fileMenuActions(menuItem)}
                onCancel={() => setMenuItem(undefined)} />}
            {renameItem && <RenameDialog visible currentName={renameItem.name}
                onConfirm={name => { runFileAction(renameItem, 'rename', name); }} onCancel={() => setRenameItem(undefined)} />}
        </View>
    );
}

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.background,
    },
    pathBar: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 12,
        paddingVertical: 10,
        backgroundColor: colors.surface,
        borderBottomWidth: 1,
        borderBottomColor: colors.skeleton,
        gap: 8,
    },
    backParentButton: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: colors.skeleton,
        gap: 2,
    },
    disabledButton: {
        backgroundColor: colors.skeleton,
    },
    backParentText: {
        fontSize: auxFontSizes.caption,
        color: colors.primary,
        fontWeight: '500',
    },
    disabledText: {
        color: colors.border,
    },
    pathTextWrapper: {
        flex: 1,
    },
    pathText: {
        fontSize: auxFontSizes.caption,
        color: colors.textSecondary,
        fontFamily: 'monospace',
    },
    listContent: {
        paddingVertical: 4,
    },
    emptyListContent: {
        flex: 1,
    },
    itemContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 12,
        backgroundColor: colors.surface,
        borderBottomWidth: 1,
        borderBottomColor: colors.skeleton,
    },
    iconContainer: {
        marginRight: 12,
        width: 32,
        alignItems: 'center',
    },
    contentContainer: {
        flex: 1,
    },
    itemName: {
        fontWeight: '500',
        color: colors.text,
        marginBottom: 2,
    },
    itemDetails: {
        fontSize: auxFontSizes.caption,
        color: colors.textSecondary,
    },
    centerContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 24,
    },
    emptyContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
        paddingTop: 80,
    },
    emptyText: {
        marginTop: 12,
        color: colors.textSecondary,
    },
    truncatedFooter: {
        paddingVertical: 16,
        alignItems: 'center',
    },
    truncatedText: {
        fontSize: auxFontSizes.secondary,
        color: colors.textSecondary,
    },
    messageTitle: {
        fontWeight: 'bold',
        color: colors.text,
        marginTop: 16,
        marginBottom: 8,
    },
    messageText: {
        color: colors.textSecondary,
        textAlign: 'center',
        lineHeight: 20,
        marginBottom: 24,
    },
    primaryButton: {
        backgroundColor: colors.primary,
        paddingHorizontal: 20,
        paddingVertical: 10,
        borderRadius: 8,
    },
    primaryButtonText: {
        color: colors.onPrimary,
        fontWeight: '600',
    },
}));
