import { useAppColors, themedStyles } from '../utils/appearance';
import React, { useEffect, useState, useRef, useCallback, type ComponentRef } from 'react';
import { View, StyleSheet, ActivityIndicator, Alert, TouchableOpacity, Text, BackHandler } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { PageTopBar } from '../components/PageTopBar';
import { useRoute, useNavigation, usePreventRemove, RouteProp } from '@react-navigation/native';
import { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';
import type { EnrichedMarkdownTextInputInstance } from 'react-native-enriched-markdown';
import { FlashNoteRichInput } from '../components/FlashNoteRichInput';
import AsyncStorage from '@react-native-async-storage/async-storage';
// import { Asset } from 'expo-asset'; // Removed
// import { File } from 'expo-file-system/next'; // Removed
import { RootStackParamList } from '../types/navigation';
import { fsService } from '../services/FileSystemService';
import { useFileMetadataStore } from '../store/useFileMetadataStore';
import { theme } from '../utils/theme';
import { useSettingsFont } from '../components/settings';
import { normalizePath } from '../utils/pathUtils';
import { stableHash } from '../utils/identityHash';
import { syncService } from '../services/SyncService';
import { getFlashLocationKey } from '../services/flashNoteLocation';
import { flashNoteService } from '../services/FlashNoteService';
import { readOnlineFile, saveOnlineFile, type OnlineSaveAction } from '../services/onlineFiles';
import { useAssistantStore } from '../store/useAssistantStore';
import { useSettingsStore } from '../store/useSettingsStore';
import { markdownAppearance } from '../utils/markdownTypography';

type EditorScreenRouteProp = RouteProp<RootStackParamList, 'Editor' | 'FlashNoteEditor'>;
type FlashEditorMode = 'checking' | 'rich' | 'source';

// 正文与保存基线一起写入草稿，恢复时使用原有版本。
interface DraftPayload {
    c: string;
    m: number;
    e?: string;
}

const parseDraft = (raw: string | null): { content: string; baselineMtime: number; baselineEtag?: string } | null => {
    if (raw === null) return null;
    try {
        const parsed = JSON.parse(raw) as DraftPayload;
        // 内容与基线字段同时齐备才按新格式解析，避免旧纯文本草稿恰好是 JSON 对象时被误读
        if (typeof parsed.c === 'string' && typeof parsed.m === 'number') {
            return {
                content: parsed.c,
                baselineMtime: parsed.m > 0 ? parsed.m : 0,
                baselineEtag: typeof parsed.e === 'string' ? parsed.e : undefined,
            };
        }
    } catch {
        // 旧版以纯文本存储内容：可用但缺少基线
    }
    return { content: raw, baselineMtime: 0 };
};

// Helper Component for Header Button
const HeaderBackButton = ({ onPress, text }: { onPress: () => void, text: string }) => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    return (
        <TouchableOpacity onPress={onPress} style={styles.headerButton}>
            <Text style={[styles.headerButtonText, { fontSize: font.chatBody }]}>{text}</Text>
        </TouchableOpacity>
    );
};

export const EditorScreen = () => {
    const colors = useAppColors();
    const styles = getStyles(colors);
    const font = useSettingsFont();
    const route = useRoute<EditorScreenRouteProp>();
    const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
    const { t } = useTranslation();
    const flashParams = 'flashNoteId' in route.params ? route.params : undefined;
    const { flashNoteId, noteFilePath } = flashParams ?? {};
    const { filePath: rawFilePath = '', source = 'local', title, expectedMtime: paramExpectedMtime, expectedEtag: paramExpectedEtag } =
        'filePath' in route.params ? route.params : {};
    const { initialContent: paramInitialContent } = route.params;
    const filePath = source === 'server' ? rawFilePath : normalizePath(rawFilePath);
    const currentMtimeRef = useRef<number | undefined>(paramExpectedMtime);
    const currentEtagRef = useRef(paramExpectedEtag);
    const onlineContentRef = useRef('');
    const serverUrl = useAssistantStore(state => source === 'server' ? state.serverUrl : undefined);
    const [content, setContent] = useState('');
    const [loading, setLoading] = useState(true);
    const [isDirty, setIsDirty] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const saveInFlightRef = useRef(false);
    const [editorHtml, setEditorHtml] = useState<string | null>(null);
    const webViewRef = useRef<ComponentRef<typeof WebView>>(null);
    const richInputRef = useRef<EnrichedMarkdownTextInputInstance | null>(null);
    const [flashEditorMode, setFlashEditorMode] = useState<FlashEditorMode>('checking');
    const [flashInitialContent, setFlashInitialContent] = useState('');
    const [sourceReady, setSourceReady] = useState(false);
    const [flashExitApproved, setFlashExitApproved] = useState(false);
    const draftWrite = useRef<Promise<void>>(Promise.resolve());
    const restoredLegacyDraftKey = useRef<string | null>(null);
    const saveCommittedRef = useRef(false);
    const isDraftLoaded = useRef(false);
    const initialContentRef = useRef<string>('');

    const { markFileAsModified } = useFileMetadataStore();
    const updateAppearance = useCallback(() => {
        webViewRef.current?.postMessage(JSON.stringify({
            type: 'UPDATE_SETTINGS', payload: markdownAppearance(font, colors),
        }));
    }, [font, colors]);
    useEffect(updateAppearance, [updateAppearance]);

    const isFlashMode = flashParams !== undefined;
    const isNewFlash = flashNoteId === 'new';
    const flashTitle = t(isNewFlash ? 'timeline.newTitle' : 'timeline.editTitle');
    const canSaveFlash = Boolean(content.trim()) && (isNewFlash || isDirty)
        && (flashEditorMode === 'rich' || (flashEditorMode === 'source' && sourceReady));
    const markRichEditorReady = useCallback(() => setFlashEditorMode('rich'), []);
    const showSourceEditor = useCallback(() => setFlashEditorMode('source'), []);
    const { deviceKeyFingerprint } = useAssistantStore.getState();
    // 服务前缀含地址与设备密钥指纹：同地址换密钥（重装、切换设备或反代按身份区分）视为不同服务，草稿互不串用
    const serverPrefix = source === 'server' ? (serverUrl ? stableHash(`${serverUrl}|${deviceKeyFingerprint || ''}`) : 'default') : '';
    const { webDavConfig } = useSettingsStore.getState();
    const webdavPrefix = source === 'webdav'
        ? stableHash(`${webDavConfig?.server || ''}|${webDavConfig?.username || ''}`)
        : '';
    const [flashLocation] = useState(() => isFlashMode ? getFlashLocationKey(useSettingsStore.getState()) : '');
    const [flashDraftKey] = useState(() => isFlashMode ? flashNoteService.getDraftKey({
        flashNoteId: flashNoteId ?? '',
        noteFilePath,
        initialContent: paramInitialContent,
    }) : '');
    const DRAFT_KEY = isFlashMode ? flashDraftKey
        : source === 'server'
            ? `editor_draft_server_${serverPrefix}_${filePath}`
            : source === 'webdav'
                ? `editor_draft_webdav_${webdavPrefix}_${filePath}`
                : `editor_draft_${source}_${filePath}`;

    const queueDraftOperation = useCallback((operation: () => Promise<void>) => {
        const result = draftWrite.current.then(operation);
        draftWrite.current = result.catch(() => {});
        return result;
    }, []);
    const clearFlashDraft = useCallback(() => queueDraftOperation(async () => {
        const legacy = restoredLegacyDraftKey.current;
        await AsyncStorage.multiRemove(legacy ? [DRAFT_KEY, legacy] : [DRAFT_KEY]);
        restoredLegacyDraftKey.current = null;
    }), [DRAFT_KEY, queueDraftOperation]);

    const writeOnlineDraft = useCallback((value: string) => {
        const draft = JSON.stringify({ c: value, m: currentMtimeRef.current ?? 0, e: currentEtagRef.current } satisfies DraftPayload);
        return queueDraftOperation(() => AsyncStorage.setItem(DRAFT_KEY, draft));
    }, [DRAFT_KEY, queueDraftOperation]);
    const clearOnlineDraft = useCallback(() => queueDraftOperation(() =>
        source === 'webdav' ? AsyncStorage.multiRemove([DRAFT_KEY, `editor_draft_webdav_${filePath}`]) : AsyncStorage.removeItem(DRAFT_KEY)
    ), [DRAFT_KEY, filePath, queueDraftOperation, source]);

    const loadFile = useCallback(async () => {
        const openFlashEditor = (original: string, draft?: string) => {
            const initial = draft ?? original;
            initialContentRef.current = original;
            isDraftLoaded.current = true;
            setContent(initial);
            setIsDirty(initial !== original);
            setFlashInitialContent(initial);
            setFlashEditorMode(initial === '' ? 'rich' : 'checking');
            setLoading(false);
        };
        try {
            console.log('[EditorScreen] Loading...', isFlashMode ? `FlashNote: ${flashNoteId}` : `File: ${filePath} (${source})`);

            let fileContent = '';

            if (isFlashMode) {
                const original = paramInitialContent ?? '';
                const recovered = await flashNoteService.findRecoverableDraft({
                    flashNoteId: flashNoteId ?? '',
                    noteFilePath,
                    initialContent: original,
                });
                if (recovered === null || recovered.content === original) {
                    if (recovered !== null && recovered.sourceKey !== DRAFT_KEY) {
                        restoredLegacyDraftKey.current = recovered.sourceKey;
                        await clearFlashDraft().catch(() => undefined);
                    }
                    openFlashEditor(original);
                } else {
                    const restoredDraft = recovered.content;
                    const legacyKey = recovered.sourceKey !== DRAFT_KEY ? recovered.sourceKey : null;
                    const shouldMigrate = recovered.shouldMigrate;
                    restoredLegacyDraftKey.current = legacyKey;
                    Alert.alert(t('common.draftFound'), t('common.restoreDraftPrompt'), [
                        {
                            text: t('common.discard'),
                            style: 'destructive',
                            onPress: () => {
                                clearFlashDraft().then(() => openFlashEditor(original), () => {
                                    Alert.alert(t('common.error'), t('timeline.saveError'));
                                    openFlashEditor(original, restoredDraft);
                                });
                            },
                        },
                        {
                            text: t('common.restore'),
                            onPress: () => {
                                if (legacyKey !== null && shouldMigrate) {
                                    const migratedPayload = JSON.stringify({
                                        c: restoredDraft,
                                        m: currentMtimeRef.current ?? 0,
                                    } as DraftPayload);
                                    void queueDraftOperation(async () => {
                                        await AsyncStorage.setItem(DRAFT_KEY, migratedPayload);
                                        await AsyncStorage.removeItem(legacyKey);
                                        if (restoredLegacyDraftKey.current === legacyKey) {
                                            restoredLegacyDraftKey.current = null;
                                        }
                                    }).catch(() => undefined);
                                }
                                openFlashEditor(original, restoredDraft);
                            },
                        },
                    ], { cancelable: false });
                }
                return;
            }
            if (source !== 'local') {
                const snapshot = paramInitialContent !== undefined
                    ? { content: paramInitialContent, etag: paramExpectedEtag, mtime: paramExpectedMtime }
                    : await readOnlineFile(source, filePath);
                fileContent = snapshot.content;
                currentEtagRef.current = snapshot.etag;
                currentMtimeRef.current = snapshot.mtime;
            } else {
                // 本地文件模式：始终从手机本地沙盒重新读取最新内容，防止覆盖后台同步拉取的最新版本
                const exists = await fsService.exists(filePath);
                if (exists) {
                    fileContent = await fsService.readFile(filePath);
                }
            }

            // 恢复文件草稿并兼容旧键名
            let draft = parseDraft(await AsyncStorage.getItem(DRAFT_KEY));
            if (draft === null) {
                const legacyKey = source === 'server'
                    ? (serverUrl ? `editor_draft_server_${stableHash(serverUrl)}_${filePath}` : null)
                    : source === 'webdav' ? `editor_draft_webdav_${filePath}` : `editor_draft_${filePath}`;
                if (legacyKey) {
                    const legacyDraft = parseDraft(await AsyncStorage.getItem(legacyKey));
                    if (legacyDraft !== null) {
                        // 旧键缺少账号维度，只迁移正文，不能据此覆盖当前账号的原文件。
                        draft = { content: legacyDraft.content, baselineMtime: 0 };
                        await AsyncStorage.setItem(DRAFT_KEY, JSON.stringify({ c: draft.content, m: 0 } satisfies DraftPayload));
                        await AsyncStorage.removeItem(legacyKey);
                    }
                }
            }

            if (draft !== null && draft.content !== fileContent) {
                const discardDraft = async () => {
                    await AsyncStorage.removeItem(DRAFT_KEY);
                    if (source === 'local') {
                        await AsyncStorage.removeItem(`editor_draft_${filePath}`);
                    }
                    if (source === 'webdav') {
                        await AsyncStorage.removeItem(`editor_draft_webdav_${filePath}`);
                    }
                    setContent(fileContent);
                    initialContentRef.current = fileContent;
                    isDraftLoaded.current = true;
                    webViewRef.current?.postMessage(JSON.stringify({
                        type: 'SET_CONTENT',
                        payload: fileContent,
                    }));
                };

                const recovered = draft;
                Alert.alert(
                    t('common.draftFound'),
                    t('common.restoreDraftPrompt'),
                    [
                        {
                            text: t('common.discard'),
                            style: 'destructive',
                            onPress: discardDraft,
                        },
                        {
                            text: t('common.restore'),
                            onPress: () => {
                                currentMtimeRef.current = recovered.baselineMtime || undefined;
                                currentEtagRef.current = recovered.baselineEtag;
                                onlineContentRef.current = recovered.content;
                                setContent(recovered.content);
                                initialContentRef.current = fileContent; // Initial is still origin content
                                setIsDirty(true); // Draft implies dirty
                                isDraftLoaded.current = true;
                                webViewRef.current?.postMessage(JSON.stringify({
                                    type: 'SET_CONTENT',
                                    payload: recovered.content,
                                }));
                            },
                        },
                    ]
                );
            } else {
                setContent(fileContent);
                initialContentRef.current = fileContent;
                isDraftLoaded.current = true;
            }

        } catch (error) {
            console.error('[EditorScreen] Error loading content:', error);
            Alert.alert(t('editor.loadFileFailed'), JSON.stringify(error));
            if (isFlashMode) {
                openFlashEditor(paramInitialContent ?? '');
            } else {
                currentEtagRef.current = undefined;
                currentMtimeRef.current = undefined;
                setContent('');
                initialContentRef.current = '';
                isDraftLoaded.current = true;
            }
        } finally {
            if (!isFlashMode) setLoading(false);
        }
    }, [filePath, DRAFT_KEY, serverUrl, t, isFlashMode, flashNoteId, noteFilePath, paramInitialContent, paramExpectedEtag, paramExpectedMtime, source, clearFlashDraft, queueDraftOperation]);

    useEffect(() => {
        loadFile();
    }, [loadFile]);

    // Load editor HTML from generated TS file (Vite build output)
    useEffect(() => {
        if (isFlashMode && flashEditorMode !== 'source') return;
        const loadEditor = async () => {
            // In the new build system, editorHtml is a string constant import. 
            // We use require to avoid top-level import issues if the file doesn't exist yet (though it should after build).
            try {
                const { editorHtml: htmlContent } = require('../editor-web/editorHtml');
                setEditorHtml(htmlContent);
            } catch (e) {
                console.error('Failed to load editorHtml.ts. Did you run npm run build:editor?', e);
                Alert.alert(t('common.error'), t('editor.buildMissing'));
            }
        };
        loadEditor();
    }, [t, isFlashMode, flashEditorMode]);

    // Debounced Auto-save to Cache
    useEffect(() => {
        if (!isDraftLoaded.current) return;

        const saveDraft = async () => {
            try {
                const draft = JSON.stringify({
                    c: content,
                    m: currentMtimeRef.current ?? 0,
                    e: currentEtagRef.current,
                } satisfies DraftPayload);
                if (isFlashMode) {
                    if (saveInFlightRef.current || saveCommittedRef.current) return;
                    if (!isDirty) {
                        await clearFlashDraft();
                        return;
                    }
                    await queueDraftOperation(() => AsyncStorage.setItem(DRAFT_KEY, draft));
                } else if (isDirty) {
                    if (source !== 'local') {
                        if (!saveInFlightRef.current && !saveCommittedRef.current) await writeOnlineDraft(content);
                    } else {
                        await AsyncStorage.setItem(DRAFT_KEY, draft);
                    }
                }
            } catch (error) {
                console.error('Failed to save draft:', error);
            }
        };

        const timeoutId = setTimeout(saveDraft, 500);
        return () => clearTimeout(timeoutId);
    }, [content, isDirty, isSaving, DRAFT_KEY, isFlashMode, source, clearFlashDraft, queueDraftOperation, writeOnlineDraft]);

    const handleAutoSave = useCallback((newContent: string) => {
        if (source !== 'local') onlineContentRef.current = newContent;
        setContent(newContent);
        setIsDirty(newContent !== initialContentRef.current);
    }, [source]);

    const handleManualSave = useCallback(async function save(contentToSave: string, action: OnlineSaveAction = 'save') {
        // 阻断保存进行中的重复触发（连点保存按钮、WebView 重复回调），避免并发保存与重复成功提示
        if (saveInFlightRef.current || saveCommittedRef.current || (isFlashMode && !contentToSave.trim())) return;
        saveInFlightRef.current = true;
        setIsSaving(true);
        try {
            if (isFlashMode && flashNoteId) {
                if (flashLocation !== getFlashLocationKey(useSettingsStore.getState())) {
                    throw new Error('Flash location changed');
                }
                if (flashNoteId === 'new') {
                    await flashNoteService.addNote(contentToSave);
                } else {
                    await flashNoteService.updateNote(flashNoteId, contentToSave, noteFilePath, initialContentRef.current);
                }
                saveCommittedRef.current = true;
                // 正文已保存，独立处理清草稿失败，避免重试时再次追加相同闪念。
                await clearFlashDraft().catch(error => console.error('[EditorScreen] Failed to clear flash draft:', error));
                setFlashExitApproved(true);
                return;
            } else if (source !== 'local') {
                onlineContentRef.current = contentToSave;
                await writeOnlineDraft(contentToSave).catch(error => console.error('Failed to save online draft:', error));
                await saveOnlineFile(source, filePath, contentToSave, {
                    mtime: currentMtimeRef.current, etag: currentEtagRef.current,
                }, action);
                saveCommittedRef.current = true;
                const latestContent = onlineContentRef.current;
                await (latestContent === contentToSave ? clearOnlineDraft() : writeOnlineDraft(latestContent))
                    .catch(error => console.error('Failed to update online draft after save:', error));
                Alert.alert(t('common.success'), t(action === 'copy' ? 'editor.savedCopy' : 'editor.savedSuccessfully'));
                navigation.goBack();
                return;
            } else {
                // --- Standard File Save Logic ---
                // 手动保存：写本地 + 触发云同步
                await fsService.writeFile(filePath, contentToSave);
                markFileAsModified(filePath);

                // Upload to cloud if configured (wait for upload to complete before navigating back)
                const success = await syncService.uploadFile(filePath, { withLock: true, useShadow: true });
                if (!success) {
                    const metadata = useFileMetadataStore.getState().getMetadata(filePath);
                    if (metadata?.uploadState === 'conflict-failed' || metadata?.uploadState === 'failed') {
                        Alert.alert(t('editor.uploadFailedTitle'), t('editor.uploadFailedMessage'));
                    }
                }
            }

            // Common Post-Save Cleanup
            await AsyncStorage.removeItem(DRAFT_KEY);
            if (source === 'local') {
                await AsyncStorage.removeItem(`editor_draft_${filePath}`);
            }
            setIsDirty(false);
            setContent(contentToSave);
            initialContentRef.current = contentToSave;

            // Navigate back
            navigation.goBack();

        } catch (error: unknown) {
            console.error('Save failed:', error);
            const serverErr = error as { code?: string; message?: string };
            if (isFlashMode) {
                Alert.alert(t('common.error'), t('timeline.saveError'));
            } else if (source !== 'local' && action === 'copy') {
                Alert.alert(t('common.error'), t('editor.saveCopyFailed'));
            } else if (source !== 'local' && (serverErr.code === 'PreconditionFailed' || serverErr.code === 'PRECONDITION_FAILED')) {
                Alert.alert(t('common.conflict'), undefined, [
                    {
                        text: t('editor.overwriteOriginal'),
                        style: 'destructive',
                        onPress: () => save(onlineContentRef.current, 'overwrite'),
                    },
                    { text: t('common.cancel'), style: 'cancel' },
                    {
                        text: t('sync.resolveSaveCopy'),
                        onPress: () => save(onlineContentRef.current, 'copy'),
                    },
                ]);
            } else if (source !== 'local' && (serverErr.code === 'WEBDAV_ETAG_REQUIRED' || serverErr.code === 'FILE_VERSION_REQUIRED')) {
                Alert.alert(t('editor.cloudVersionUnavailableTitle'), t('editor.cloudVersionUnavailableMessage'), [
                    { text: t('common.cancel'), style: 'cancel' },
                    { text: t('sync.resolveSaveCopy'), onPress: () => save(onlineContentRef.current, 'copy') },
                ]);
            } else {
                // 结构化错误码经国际化映射后再提示，避免直接透出服务层硬编码文案
                let message = (error as Error).message || t('editor.saveFailed');
                if (serverErr.code) {
                    message = t(`browser.error.${serverErr.code}`, { defaultValue: message });
                }
                Alert.alert(t('common.error'), message);
            }
        } finally {
            saveInFlightRef.current = false;
            setIsSaving(false);
        }
    }, [filePath, markFileAsModified, DRAFT_KEY, navigation, isFlashMode, flashNoteId, source, t,
        clearFlashDraft, noteFilePath, writeOnlineDraft, clearOnlineDraft, flashLocation]);

    const requestSaveFromWebView = () => {
        webViewRef.current?.postMessage(JSON.stringify({ type: 'GET_CONTENT' }));
    };

    const requestSave = () => {
        if (saveInFlightRef.current || saveCommittedRef.current) return;
        if (!isFlashMode || flashEditorMode === 'source') {
            requestSaveFromWebView();
        } else if (flashEditorMode === 'rich') {
            richInputRef.current?.getMarkdown().then(handleManualSave, () => {
                Alert.alert(t('common.error'), t('timeline.saveError'));
            });
        }
    };

    usePreventRemove(isFlashMode && !flashExitApproved && (isDirty || isSaving), ({ data }) => {
        if (saveInFlightRef.current) return;
        const choices = [
            {
                text: t('common.dontSave'),
                style: 'destructive' as const,
                onPress: () => {
                    saveInFlightRef.current = true;
                    clearFlashDraft().then(() => navigation.dispatch(data.action), () => {
                        saveInFlightRef.current = false;
                        Alert.alert(t('common.error'), t('timeline.saveError'));
                    });
                },
            },
            { text: t('common.cancel'), style: 'cancel' as const },
        ];
        Alert.alert(t('common.confirm'), t('common.saveChangesPrompt'),
            canSaveFlash ? [...choices, { text: t('common.save'), onPress: requestSave }] : choices);
    });

    useEffect(() => {
        if (flashExitApproved) navigation.goBack();
    }, [flashExitApproved, navigation]);

    const handleBackPress = useCallback(() => {
        if (isFlashMode) return false;
        if (source !== 'local' && saveInFlightRef.current) return true;
        if (isDirty) {
            Alert.alert(
                t('common.confirm'),
                t('common.saveChangesPrompt'),
                [
                    {
                        text: t('common.dontSave'),
                        style: 'destructive',
                        onPress: async () => {
                            if (source !== 'local') {
                                saveCommittedRef.current = true;
                                try {
                                    await clearOnlineDraft();
                                } catch {
                                    saveCommittedRef.current = false;
                                    Alert.alert(t('common.error'), t('editor.saveFailed'));
                                    return;
                                }
                            } else {
                                await AsyncStorage.removeItem(DRAFT_KEY);
                                if (source === 'local') {
                                    await AsyncStorage.removeItem(`editor_draft_${filePath}`);
                                }
                            }
                            navigation.goBack();
                        },
                    },
                    {
                        text: t('common.cancel'),
                        style: 'cancel',
                    },
                    {
                        text: t('common.save'),
                        onPress: () => handleManualSave(content),
                    },
                ]
            );
            return true; // Prevent default behavior
        }
        return false; // Allow default behavior
    }, [isDirty, content, DRAFT_KEY, navigation, t, handleManualSave, filePath, isFlashMode, source, clearOnlineDraft]);

    // Handle hardware back button
    useEffect(() => {
        if (isFlashMode) return;
        const backHandler = BackHandler.addEventListener('hardwareBackPress', handleBackPress);
        return () => backHandler.remove();
    }, [handleBackPress, isFlashMode]);

    // Handle header back button
    const headerLeft = useCallback(() => (
        <HeaderBackButton
            onPress={() => {
                if (!handleBackPress()) {
                    navigation.goBack();
                }
            }}
            text={t('common.back')}
        />
    ), [handleBackPress, navigation, t]);

    useEffect(() => {
        navigation.setOptions({
            headerLeft,
            headerTitle: isFlashMode ? flashTitle : undefined
        });
    }, [navigation, headerLeft, isFlashMode, flashTitle]);


    const onWebViewMessage = (event: WebViewMessageEvent) => {
        try {
            const data = JSON.parse(event.nativeEvent.data);
            if (data.type === 'ON_CHANGE') {
                handleAutoSave(data.payload);
            } else if (data.type === 'CONTENT_RESULT') {
                handleManualSave(data.payload);
            } else if (data.type === 'ON_READY') {
                // Editor is ready, send initial content
                if (webViewRef.current) {
                    const payload = {
                        type: 'INITIAL_LOAD_DATA',
                        payload: {
                            content: content,
                            placeholder: t(isFlashMode ? 'timeline.placeholder' : 'editor.placeholder'),
                            autoFocus: isFlashMode,
                            compactSpacing: isFlashMode,
                            theme: markdownAppearance(font, colors).theme,
                        }
                    };
                    webViewRef.current.postMessage(JSON.stringify(payload));
                    if (isFlashMode) setSourceReady(true);
                    updateAppearance();
                }
            } else if (data.type === 'log') {
                console.log('[WebView Log]', data.payload);
            } else if (data.type === 'ERROR') {
                console.error('[WebView Error]', data.payload);
            }
        } catch {
            // Compatible with legacy strings if any (shouldn't happen with new build)
            console.warn('Received non-JSON message from WebView');
        }
    };

    const showRichInput = isFlashMode && flashEditorMode !== 'source';
    const saveDisabled = (isFlashMode ? !canSaveFlash : !isDirty) || isSaving;

    if (loading || (!showRichInput && !editorHtml)) {
        return (
            <View style={styles.container}>
                <PageTopBar />
                <View style={styles.loadingContainer}>
                    <ActivityIndicator size="large" color={colors.primary} />
                </View>
            </View>
        );
    }

    return (
        <SafeAreaView edges={['bottom', 'left', 'right']} style={styles.container}>
            <PageTopBar>
                <TouchableOpacity onPress={() => {
                    if (!handleBackPress()) {
                        navigation.goBack();
                    }
                }} style={styles.headerButton}>
                    <Text style={[styles.headerButtonText, { fontSize: font.chatBody }]}>{t('common.back')}</Text>
                </TouchableOpacity>
                <View style={styles.titleContainer}>
                    <Text style={[styles.title, { fontSize: font.chatBody }]} numberOfLines={2}>
                        {isFlashMode ? flashTitle : (title || filePath.split('/').pop() || filePath)}
                    </Text>
                </View>
                <TouchableOpacity
                    onPress={requestSave}
                    style={styles.headerButton}
                    disabled={saveDisabled}
                >
                    <Text style={[
                        styles.headerButtonText,
                        saveDisabled && styles.headerButtonTextDisabled,
                        { fontSize: font.chatBody },
                    ]}>{t('common.save')}</Text>
                </TouchableOpacity>
            </PageTopBar>

            {showRichInput ? (
                <FlashNoteRichInput
                    editorRef={richInputRef}
                    initialContent={flashInitialContent}
                    onChange={handleAutoSave}
                    onReady={markRichEditorReady}
                    onUnsupported={showSourceEditor}
                />
            ) : (
                <WebView
                    ref={webViewRef}
                    source={{ html: editorHtml ?? '', baseUrl: '' }}
                    originWhitelist={['*']}
                    onMessage={onWebViewMessage}
                    keyboardDisplayRequiresUserAction={!isFlashMode}
                    style={styles.webview}
                />
            )}
        </SafeAreaView>
    );
};

const getStyles = themedStyles(colors => StyleSheet.create({
    container: {
        flex: 1,
        backgroundColor: colors.surface,
    },
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
    },
    headerButton: {
        minHeight: 48,
        justifyContent: 'center',
        padding: theme.spacing.s,
    },
    headerButtonText: {
        color: colors.primary,
        fontWeight: 'bold',
    },
    headerButtonTextDisabled: {
        color: colors.textTertiary,
    },
    titleContainer: {
        flex: 1,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
        marginHorizontal: 10,
    },
    title: {
        marginHorizontal: theme.spacing.s,
        flexShrink: 1,
        textAlign: 'center',
    },
    webview: {
        flex: 1,
    },
}));


